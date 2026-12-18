import { NAVIGATION_MAP_MARKER_STYLE } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/WorldPresentation";
import { NavigationMapController, NavigationMapGesture, type MapRegion, clipNavigationMapSegment } from "DimOSARClient.lspkg/Scripts/DimOSARClient/navigation/NavigationMapProjection";
import type { NavigationMapSnapshot } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";

type XY = readonly [number, number];
export type { MapRegion };
export { NavigationMapGesture as SpecsMapGesture };

/** Converts each immutable grid only once; native texture upload remains a host operation. */
export class SpecsMapPixels {
  private cells: NavigationMapSnapshot["cells"] | null = null;
  private bytes = new Uint8Array(0);
  private rgba = new Uint8Array(0);
  private width = 0;
  private height = 0;
  uploads = 0;

  update(snapshot: NavigationMapSnapshot): Uint8Array | null {
    if (snapshot.cells === this.cells && snapshot.width === this.width && snapshot.height === this.height) return null;
    const count = snapshot.width * snapshot.height;
    if (!Number.isSafeInteger(count) || count <= 0 || snapshot.width > 240 || snapshot.height > 240 || snapshot.cells.length !== count)
      throw new Error("Invalid navigation map dimensions");
    if (this.bytes.length !== count) { this.bytes = new Uint8Array(count); this.rgba = new Uint8Array(count * 4); }
    snapshot.cells.copyDisplayBytes(this.bytes);
    for (let i = 0; i < count; i++) {
      const value = this.bytes[i], offset = i * 4;
      if (value === 0) this.rgba[offset] = this.rgba[offset + 1] = this.rgba[offset + 2] = 36;
      else {
        const amount = (value - 1) / 100;
        this.rgba[offset] = Math.round((0.21 + 0.61 * amount) * 255);
        this.rgba[offset + 1] = Math.round((0.25 + 0.51 * amount) * 255);
        this.rgba[offset + 2] = Math.round((0.26 + 0.41 * amount) * 255);
      }
      this.rgba[offset + 3] = 255;
    }
    this.cells = snapshot.cells; this.width = snapshot.width; this.height = snapshot.height; this.uploads++;
    return this.rgba;
  }
  clear(): void { this.cells = null; this.bytes = new Uint8Array(0); this.rgba = new Uint8Array(0); this.width = this.height = 0; }
}

/** SDK-free geometry for the native view; all map-space outputs use local metres. */
export function projectSpecsMap(snapshot: NavigationMapSnapshot, viewport: NavigationMapController, diameterM: number, includeRoute = true) {
  const radius = diameterM / 2, metersPerUnit = viewport.radiusM / radius;
  const local = (point: XY): XY => viewport.toLocal(point, metersPerUnit);
  const robot = local([snapshot.robot[0], snapshot.robot[1]]), distance = Math.hypot(...robot);
  const target = snapshot.target ? local([snapshot.target[0], snapshot.target[1]]) : null;
  const route: [number, number, number, number][] = [];
  if (includeRoute) for (const [x1, y1, x2, y2] of snapshot.route) {
    const segment = clipNavigationMapSegment(local([x1, y1]), local([x2, y2]), radius - NAVIGATION_MAP_MARKER_STYLE.routeWidthM);
    if (segment) route.push(segment);
  }
  const ideal = viewport.radiusM * 0.5, magnitude = 10 ** Math.floor(Math.log10(ideal));
  const scaleM = [1, 2, 5, 10].map(value => value * magnitude).find(value => value >= ideal) ?? magnitude;
  return { radius, metersPerUnit, robot, robotVisible: distance <= radius,
    recenter: distance > radius ? [robot[0] / distance * radius * 0.89, robot[1] / distance * radius * 0.89] as XY : null,
    target: target && Math.hypot(...target) <= radius ? target : null, route, scaleM,
    scaleHalfWidthM: scaleM / metersPerUnit / 2 };
}

/** Owns the native map subscription and bridges navigation intent to ClientCore. */
export class SpecsMapSession {
  readonly gesture: NavigationMapGesture;
  private opened = false;
  private epoch = 0;
  private shown: NavigationMapSnapshot | null = null;
  private nextRedraw = 0;
  private source: { reference: string; generation: number } | null = null;
  constructor(private readonly session: {
    setNavigationMapViewport(value: { center?: XY; radiusM: number } | null): void;
    submitNavigationMapGoal(value: XY): Promise<void>;
    cancelPendingNavigationMapGoal(): void;
  }, private readonly feedback: (message: string, state: "pending" | "success" | "error") => void) {
    this.gesture = new NavigationMapGesture({
      viewport: value => this.session.setNavigationMapViewport(value),
      cancelPending: () => this.session.cancelPendingNavigationMapGoal(),
      submit: value => {
        const epoch = this.epoch; this.feedback("Sending goal…", "pending");
        try {
          void this.session.submitNavigationMapGoal(value).then(() => {
            if (this.opened && epoch === this.epoch) this.feedback("Goal sent", "success");
          }, error => this.reportError(epoch, error));
        } catch (error) { this.reportError(epoch, error); }
      },
    });
  }
  private reportError(epoch: number, error: unknown): void {
    if (this.opened && epoch === this.epoch) this.feedback(error instanceof Error ? error.message : String(error), "error");
  }
  setClickToWalk(enabled: boolean): void {
    if (this.gesture.setClickToWalk(enabled) && !enabled) this.epoch++;
  }

  update(open: boolean, latest: NavigationMapSnapshot | null, canSend: boolean, clickToWalk: boolean,
    now: number): NavigationMapSnapshot | null {
    this.setClickToWalk(clickToWalk);
    if (open !== this.opened) {
      this.opened = open; this.epoch++;
      if (open) this.gesture.open(); else this.gesture.close();
    }
    const snapshot = open ? latest : null;
    if (this.source && (!snapshot || this.source.reference !== snapshot.odom_reference_id ||
        this.source.generation !== snapshot.source_generation)) this.epoch++;
    const previous = this.shown;
    if (!snapshot || !previous || previous.subscription_id !== snapshot.subscription_id ||
        previous.source_generation !== snapshot.source_generation || previous.odom_reference_id !== snapshot.odom_reference_id ||
        previous.shared_frame_id !== snapshot.shared_frame_id ||
        previous.target?.[0] !== snapshot.target?.[0] || previous.target?.[1] !== snapshot.target?.[1] ||
        previous.target?.[2] !== snapshot.target?.[2] ||
        (snapshot !== previous && now >= this.nextRedraw)) {
      this.shown = snapshot;
      this.nextRedraw = now + 0.4;
    }
    this.source = snapshot ? { reference: snapshot.odom_reference_id, generation: snapshot.source_generation } : null;
    if (open) this.gesture.update(this.shown, canSend);
    return this.shown;
  }
  dispose(): void { if (this.opened) { this.opened = false; this.epoch++; this.gesture.close(); } }
}
