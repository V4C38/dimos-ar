import type { NavigationMapSnapshot } from "../ClientContracts";

type XY = readonly [number, number];

/** Rim grips move the physical edge. Face pinches only change map coverage. */
export class MapResize {
  private readonly side: number;
  private offset: number;

  constructor(diameter: number, x: number, otherX?: number) {
    this.side = x < 0 ? -1 : 1;
    this.offset = diameter - this.span(x, otherX);
  }

  // With one grip, mirror it across the centre. Two grips supply both edges.
  private span(x: number, otherX = -x): number {
    return this.side * (x - otherX);
  }

  update(x: number, otherX?: number): number {
    const span = this.span(x, otherX);
    const requested = span + this.offset;
    const diameter = Math.max(0.16, Math.min(0.42, requested));
    // Discard overshoot so reversing the grip always moves the rim immediately.
    if (diameter !== requested) this.offset = diameter - span;
    return diameter;
  }
}

/** Portable viewport state, with physical dock and SDK input left to the host. */
export class NavigationMapController {
  centerM: XY = [0, 0];
  radiusM = 4;
  private panCenterM: XY | null = null;

  get followingRobot(): boolean { return this.panCenterM === null; }
  get request(): { center?: XY; radiusM: number } {
    return { center: this.panCenterM ?? undefined, radiusM: this.radiusM };
  }

  follow(robot?: readonly [number, number, number]): void {
    this.panCenterM = null;
    if (robot) this.updateCenter(robot);
  }

  toggleFollow(robot?: readonly [number, number, number]): void {
    if (this.followingRobot) this.panCenterM = this.centerM;
    else this.follow(robot);
  }

  updateCenter(robot: readonly [number, number, number]): void {
    const [x, y] = this.panCenterM ?? robot;
    if (this.centerM[0] !== x || this.centerM[1] !== y) this.centerM = [x, y];
  }

  panTo(center: XY): void { this.centerM = this.panCenterM = center; }

  pan(center: XY, start: XY, end: XY, metersPerUnit: number, dt: number): void {
    // Scale only viewport travel. Taps and goal drops use exact map coordinates.
    const gain = metersPerUnit * 0.65;
    const alpha = gestureResponse(dt);
    this.panTo([
      this.centerM[0] + (center[0] + (start[0] - end[0]) * gain - this.centerM[0]) * alpha,
      this.centerM[1] + (center[1] + (start[1] - end[1]) * gain - this.centerM[1]) * alpha,
    ]);
  }

  pinch(grip: { radius: number; distance: number }, distance: number, dt: number): boolean {
    if (!Number.isFinite(distance)) return false;
    const span = Math.max(distance, 0.015);
    const requested = grip.radius * grip.distance / span;
    const target = Math.max(0.5, Math.min(requested, 20));
    if (target !== requested) {
      grip.radius = target;
      grip.distance = span;
    }
    const step = (target - this.radiusM) * gestureResponse(dt);
    const next = Math.abs(target - this.radiusM) < 0.0001 ? target : this.radiusM + step;
    if (next === this.radiusM) return false;
    this.radiusM = next;
    return true;
  }

  toNative(point: XY, metersPerUnit: number): XY {
    return [this.centerM[0] + point[0] * metersPerUnit, this.centerM[1] + point[1] * metersPerUnit];
  }

  toLocal(point: XY, metersPerUnit: number): XY {
    return [(point[0] - this.centerM[0]) / metersPerUnit, (point[1] - this.centerM[1]) / metersPerUnit];
  }
}

export function navigationMapContains(snapshot: NavigationMapSnapshot, point: XY): boolean {
  const x = (point[0] - snapshot.origin[0]) / snapshot.resolution;
  const y = (point[1] - snapshot.origin[1]) / snapshot.resolution;
  return x >= 0 && y >= 0 && x < snapshot.width && y < snapshot.height;
}

function gestureResponse(dt: number): number {
  return 1 - Math.exp(-12 * Math.max(0, Math.min(dt, 0.1)));
}

export function clipNavigationMapSegment(start: XY, end: XY, radius: number): [number, number, number, number] | null {
  const dx = end[0] - start[0], dy = end[1] - start[1];
  const a = dx * dx + dy * dy;
  if (a < 1e-12) return null;
  const b = start[0] * dx + start[1] * dy;
  const c = start[0] * start[0] + start[1] * start[1] - radius * radius;
  const discriminant = b * b - a * c;
  if (discriminant < 0) return null;
  const near = Math.max(0, (-b - Math.sqrt(discriminant)) / a), far = Math.min(1, (-b + Math.sqrt(discriminant)) / a);
  if (far <= near) return null;
  return [start[0] + near * dx, start[1] + near * dy, start[0] + far * dx, start[1] + far * dy];
}

export type MapRegion = "face" | "sphere" | "resize" | "compass" | "pin" | "recenter";

export function canScaleMap(first: MapRegion, second: MapRegion, firstX: number, secondX: number): boolean {
  return first === "resize" && second === "resize" ? firstX * secondX < 0 :
    first === "face" && second === "face";
}

type Gesture = { owner: string; region: MapRegion; start: XY; center: XY; marker: XY; resize?: MapResize;
  at: number; moved: boolean; motion: boolean; allowFaceTap: boolean; rotation: number; reference: string; generation: number };
type Scale = { owner: string; distance: number; radius: number; angle: number; rotation: number };

/** Map coordinates are local metres; times are monotonic seconds. */
export class NavigationMapGesture {
  readonly viewport = new NavigationMapController();
  diameterM = 0.22;
  compassEnabled = true;
  manualRotation = 0;
  ghost: XY | null = null;
  private gesture: Gesture | null = null;
  private scale: Scale | null = null;
  private snapshot: NavigationMapSnapshot | null = null;
  private source: { reference: string; generation: number } | null = null;
  private canSend = false;
  private clickToWalk = true;

  constructor(private readonly ports: {
    viewport(value: { center?: XY; radiusM: number } | null, immediate?: boolean): void;
    submit(value: XY): void;
    cancelPending(): void;
  }) {}

  rotation(compassYaw: number): number {
    return this.compassEnabled ? this.gesture?.rotation ?? compassYaw : this.manualRotation;
  }

  get active(): boolean { return this.gesture !== null; }
  get owner(): string | null { return this.gesture?.owner ?? null; }
  get region(): MapRegion | null { return this.gesture?.region ?? null; }
  get secondOwner(): string | null { return this.scale?.owner ?? null; }
  get metersPerUnit(): number { return this.viewport.radiusM / (this.diameterM / 2); }

  open(): void { this.ports.viewport(this.viewport.request, true); }
  close(): void {
    this.abort(true);
    this.snapshot = null;
    // Keep the viewport and its reference until the next snapshot can validate them.
    this.ports.viewport(null, true);
  }

  update(snapshot: NavigationMapSnapshot | null, canSend: boolean): void {
    if (!snapshot && this.snapshot) this.abort(true);
    if (snapshot && this.source && (snapshot.odom_reference_id !== this.source.reference ||
        snapshot.source_generation !== this.source.generation)) {
      const changedReference = snapshot.odom_reference_id !== this.source.reference;
      this.abort(true);
      if (changedReference) { this.viewport.follow(snapshot.robot); this.ports.viewport(this.viewport.request, true); }
    }
    if (snapshot) this.source = { reference: snapshot.odom_reference_id, generation: snapshot.source_generation };
    this.snapshot = snapshot;
    this.setMotionAvailable(canSend);
    if (!this.gesture && snapshot) this.viewport.updateCenter(snapshot.robot);
  }

  setMotionAvailable(available: boolean): void {
    this.canSend = available;
    if (!available) this.disallowMotion();
  }

  setClickToWalk(enabled: boolean): boolean {
    if (this.clickToWalk === enabled) return false;
    this.clickToWalk = enabled;
    if (!enabled) {
      this.disallowMotion();
      this.ports.cancelPending();
    }
    return true;
  }

  private disallowMotion(): void {
    if (this.gesture) this.gesture.motion = false;
    this.ghost = null;
  }

  begin(owner: string, region: MapRegion, point: XY, time: number, rotation: number, allowFaceTap = false): boolean {
    if (this.gesture || !point.every(Number.isFinite)) return false;
    const snap = this.snapshot;
    this.gesture = { owner, region, start: point, center: this.viewport.centerM,
      marker: snap ? this.viewport.toLocal([snap.robot[0], snap.robot[1]], this.metersPerUnit) : [0, 0], resize: region === "resize" ? new MapResize(this.diameterM, point[0]) : undefined,
      at: time, moved: false, motion: this.canSend && this.clickToWalk && !!snap, allowFaceTap, rotation,
      reference: snap?.odom_reference_id ?? "", generation: snap?.source_generation ?? -1 };
    return true;
  }

  hold(owner: string, point: XY | null, time: number, deltaS: number, worldScale = 1): void {
    const g = this.gesture;
    if (!g || g.owner !== owner || this.scale) return;
    if (!point || !point.every(Number.isFinite)) {
      this.ghost = null;
      return;
    }
    if (g.resize) {
      this.diameterM = g.resize.update(point[0]);
      return;
    }
    this.observeMovement(g, point, worldScale);
    if (!g.moved || g.region === "face" && time - g.at < 0.18) return;
    if (g.region === "face") {
      this.viewport.pan(g.center, g.start, point, this.metersPerUnit, deltaS);
      this.ports.viewport(this.viewport.request);
    } else if (g.region === "sphere") {
      const drop: XY = [g.marker[0] + point[0] - g.start[0], g.marker[1] + point[1] - g.start[1]];
      this.ghost = g.motion && this.valid(drop) ? drop : null;
    }
  }
  beginScale(owner: string, first: XY | null, second: XY | null, region: MapRegion): boolean {
    const g = this.gesture;
    if (!g || g.owner === owner || this.scale) return false;
    // A second contact cancels goal placement even if the pair cannot scale.
    this.disallowMotion();
    if (!first || !second || !canScaleMap(g.region, region, first[0], second[0])) return false;
    const distance = Math.hypot(second[0] - first[0], second[1] - first[1]);
    if (!Number.isFinite(distance) || distance < 0.015) return false;
    if (g.resize) g.resize = new MapResize(this.diameterM, first[0], second[0]);
    g.moved = true;
    this.scale = { owner, distance, radius: this.viewport.radiusM,
      angle: Math.atan2(second[1] - first[1], second[0] - first[0]), rotation: this.manualRotation };
    return true;
  }
  holdScale(first: XY, second: XY, deltaS: number): void {
    const scale = this.scale;
    if (!scale || !first.every(Number.isFinite) || !second.every(Number.isFinite)) return;
    if (this.gesture?.resize) {
      this.diameterM = this.gesture.resize.update(first[0], second[0]);
      return;
    }
    const distance = Math.hypot(second[0] - first[0], second[1] - first[1]);
    if (!Number.isFinite(distance)) return;
    if (!this.compassEnabled && distance >= 0.015) {
      const value = scale.rotation + Math.atan2(second[1] - first[1], second[0] - first[0]) - scale.angle;
      this.manualRotation = ((value + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
    }
    if (this.viewport.pinch(scale, distance, deltaS)) this.ports.viewport(this.viewport.request);
  }
  endScale(remainingOwner: string, point?: XY): void {
    if (!this.scale || !this.gesture) return;
    this.scale = null;
    if (!point) return;
    this.gesture = { ...this.gesture, owner: remainingOwner, region: this.gesture.resize ? "resize" : "face", start: point,
      center: this.viewport.centerM, resize: this.gesture.resize ? new MapResize(this.diameterM, point[0]) : undefined, moved: true, motion: false };
  }
  disallowFaceTap(owner: string): void {
    if (this.gesture?.owner === owner) this.gesture.allowFaceTap = false;
  }
  release(owner: string, point: XY, time: number, rotation: number, worldScale = 1): void {
    const g = this.gesture, snap = this.snapshot;
    if (!g || g.owner !== owner || this.scale) return;
    this.observeMovement(g, point, worldScale);
    if (!g.moved && this.activateControl(g.region)) {
      this.abort(false);
      return;
    }
    if (g.motion && this.canSend && this.clickToWalk && snap && snap.odom_reference_id === g.reference &&
        snap.source_generation === g.generation && Math.abs(g.rotation - rotation) < 0.001) {
      const tap = g.region === "face" && g.allowFaceTap && !g.moved && time - g.at <= 0.35;
      const drop = g.region === "sphere" && g.moved;
      const target: XY = drop ? [g.marker[0] + point[0] - g.start[0], g.marker[1] + point[1] - g.start[1]] : point;
      if ((tap || drop) && this.valid(target)) this.ports.submit(this.viewport.toNative(target, this.metersPerUnit));
    }
    this.abort(false);
  }
  activateControl(region: MapRegion): boolean {
    if (region === "compass") this.compassEnabled = !this.compassEnabled;
    else if (region === "pin" || region === "recenter") {
      if (region === "pin") this.viewport.toggleFollow(this.snapshot?.robot);
      else this.viewport.follow(this.snapshot?.robot);
      this.ports.viewport(this.viewport.request, true);
    } else return false;
    return true;
  }

  private observeMovement(gesture: Gesture, point: XY, worldScale: number): void {
    if (Math.hypot(point[0] - gesture.start[0], point[1] - gesture.start[1]) * worldScale >= 0.012) {
      gesture.moved = true;
    }
  }

  abort(cancelPending: boolean): void {
    this.gesture = null;
    this.scale = null;
    this.ghost = null;
    if (cancelPending) this.ports.cancelPending();
  }
  private valid(point: XY): boolean {
    return !!this.snapshot && point.every(Number.isFinite) && Math.hypot(...point) <= this.diameterM / 2 &&
      navigationMapContains(this.snapshot, this.viewport.toNative(point, this.metersPerUnit));
  }
}
