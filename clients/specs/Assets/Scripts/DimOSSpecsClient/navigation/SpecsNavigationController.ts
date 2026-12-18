import type { ReadonlyFacts } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import type { ClientTrackingOrigin as MutableClientTrackingOrigin } from "DimOSARClient.lspkg/Scripts/DimOSARClient/localization/ClientTracking";
import { requestNavGoal, requestNavCancel, sphereRayPoint, type JoystickNavigationController } from "DimOSARClient.lspkg/Scripts/DimOSARClient/navigation/NavigationCommands";
import { type NavFlash, deriveNavigationPresentation, NavigationInteraction, type Placement } from "DimOSARClient.lspkg/Scripts/DimOSARClient/navigation/NavigationInteraction";

import type { ARModuleSession, ARModuleSessionState } from "DimOSARClient.lspkg/Scripts/DimOSARClient/websocket/ARModuleSession";
import type { Vec3, YawPose } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import type { RobotPresenter } from "../presentation/RobotPresenter";
import { clientTrackingToSpecsPoint, clientTrackingToSpecsYawPose, specsToClientTrackingPoint, specsToClientTrackingYawPose } from "../utilities/SpecsCoordinates";
import { NavGoalMarker } from "./NavGoalMarker";

import { InteractionManager } from "SpectaclesInteractionKit.lspkg/Core/InteractionManager/InteractionManager";
import type { RobotMarkerApplyInput } from "DimOSARClient.lspkg/Scripts/DimOSARClient/robot/RobotPresentation";
import { CursorControllerProvider } from "SpectaclesInteractionKit.lspkg/Providers/CursorControllerProvider/CursorControllerProvider";
import { HandInputData } from "SpectaclesInteractionKit.lspkg/Providers/HandInputData/HandInputData";
import { InteractorInputType, TargetingMode, type Interactor } from "SpectaclesInteractionKit.lspkg/Core/Interactor/Interactor";
import { FLOOR_MARKER_STYLE, worldMarkerHover } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/WorldPresentation";

type ClientTrackingOrigin = ReadonlyFacts<MutableClientTrackingOrigin>;

export class SpecsNavigationController {
  readonly interaction: NavigationInteraction;
  private marker: NavGoalMarker | null = null;

  private readonly dragPlanes = new Map<string, { plane: DragPlacementPlane; filter: SpecsDragPosition; offset: vec3 | null; time: number }>();
  private readonly floor = new SpecsFloorReference();
  private surveyRemaining = 0;
  private surveyNextAt = 0;
  private surveyDeadline = 0;
  private surveyIndex = 0;
  private dragPlaneOrigin: ClientTrackingOrigin | null = null;
  private inputEnabled = true;
  private directSource: string | null = null;
  private viewportHeight = 1024;
  private hovered = false;
  private meshTracking = false;
  private lastMeshUseAt = -Infinity;

  constructor(private readonly deps: {
    session: ARModuleSession; deviceTracking: DeviceTracking;
    robotPresenter: RobotPresenter; cameraObject: SceneObject; parent: SceneObject; navGoalMarkerPrefab: ObjectPrefab;
  }) {
    deps.deviceTracking.worldOptions.enableWorldMeshesTracking = false;
    this.interaction = new NavigationInteraction({ sendGoal: pose => requestNavGoal(deps.session, pose),
      cancel: () => requestNavCancel(deps.session) }, 1 / 0.08, deps.session.collaboration);
  }

  isArmed(): boolean {
    return this.interaction.snapshot().visible;
  }
  flash(): NavFlash | null { return this.interaction.flash(); }
  currentPose(): { position: vec3; rotation: quat } | null {
    if (!this.isArmed()) return null;
    const s = this.interaction.snapshot();
    return trackingToSpecs(s);
  }
  activePath() { return this.interaction.activePath(); }

  circleBounds() { return this.marker?.circleBounds(); }

  circleOpacity(): number { return this.marker?.circleOpacity() ?? FLOOR_MARKER_STYLE.idleOpacity; }
  setViewportHeight(height: number): void { this.viewportHeight = height; }

  setHovered(hovered: boolean): void { this.hovered = hovered; }
  isMarkerAttachedToRobot(): boolean { return this.interaction.snapshot().attachedToRobot; }

  setInputEnabled(enabled: boolean): void {
    if (enabled === this.inputEnabled) return;
    this.inputEnabled = enabled;
    if (!enabled) { this.cancelDrag(); this.setMeshTracking(false); }
  }
  cancel(): boolean { const sent = this.interaction.cancel(getTime()); this.render(0); return sent; }
  cancelDrag(): void { this.directSource = null; this.dragPlanes.clear(); this.interaction.cancelDrag(); this.render(0); }
  cancelSource(sourceId: string): void {
    if (this.directSource === sourceId) this.cancelDrag();

  }
  tick(deltaS: number): void {
    this.floor.advance(deltaS); this.deps.robotPresenter.setFloorHeight?.(this.floor.heightCm);
    this.interaction.tick(getTime(), Math.max(0, Math.min(deltaS, 0.1)));
    if (this.meshTracking && getTime() - this.lastMeshUseAt >= 1) this.setMeshTracking(false);
    this.render(deltaS);
  }
  applyView(view: ARModuleSessionState, origin: ClientTrackingOrigin | null): void {
    const floor = this.deps.robotPresenter.rawFloorPose?.() ?? this.deps.robotPresenter.floorPose();
    const height = floor?.position.y ?? this.deps.robotPresenter.floorWorldY?.() ?? null;
    if (origin !== this.dragPlaneOrigin || view.connection !== "ready" || !view.hasTrackingOrigin) {
      this.dragPlanes.clear();
      this.floor.reset(height);
      this.surveyRemaining = origin && view.connection === "ready" ? 5 : 0;
      this.surveyNextAt = getTime(); this.surveyDeadline = getTime() + 3; this.surveyIndex = 0;
    }
    if (this.floor.heightCm === null && height !== null) {
      this.floor.reset(height); this.surveyRemaining = 5; this.surveyNextAt = getTime(); this.surveyDeadline = getTime() + 3;
    }
    this.dragPlaneOrigin = origin;
    this.deps.robotPresenter.setFloorHeight?.(this.floor.heightCm);
    if (floor && this.floor.heightCm !== null) floor.position.y = this.floor.heightCm;
    this.interaction.applyView(view, origin, floor ? specsNavigationPoseInTracking(floor.position, floor.rotation) : null, getTime());
  }
  hide(): void { this.directSource = null; this.dragPlanes.clear(); this.interaction.reset(); this.setMeshTracking(false); this.render(0); }
  dispose(): void {
    this.dragPlanes.clear();
    this.setMeshTracking(false);
    this.interaction.dispose(); this.marker?.destroy();

  }
  ownsMarkerTarget(object: SceneObject): boolean {
    return this.marker?.ownsDragTarget(object) === true;
  }

  ownsPriorityTarget(object: SceneObject): boolean {
    return this.marker?.ownsInteractionTarget(object) === true;
  }

  beginGesture(sourceId: string): void { this.interaction.beginGesture(sourceId); }

  hold(sourceId: string, from: vec3, direction: vec3): void {
    if (!this.inputEnabled || !this.isArmed() || this.directSource !== null && this.directSource !== sourceId) return;
    this.directSource = sourceId;
    const placement = this.place(sourceId, from, direction);
    if (placement) this.interaction.hold(getTime(), placement, sourceId);

  }
  release(sourceId: string, from: vec3, direction: vec3): void {
    if (!this.inputEnabled || this.directSource !== sourceId) return;

    const displayed = this.dragPlanes.get(sourceId)?.filter.position();
    const placement = displayed ? { position: specsToClientTrackingPoint([displayed.x, displayed.y, displayed.z]), blocked: false } :
      this.place(sourceId, from, direction);
    this.interaction.release(getTime(), placement, sourceId);
    this.dragPlanes.delete(sourceId);
    this.directSource = null;
  }

  private place(sourceId: string, from: vec3, direction: vec3): Placement {
    const length = direction.length;
    if (![from.x, from.y, from.z, direction.x, direction.y, direction.z, length].every(Number.isFinite) || length < 0.001) return null;
    const to = from.add(direction.uniformScale(2000 / length));
    this.lastMeshUseAt = getTime(); this.setMeshTracking(true);
    const raw = this.deps.deviceTracking.raycastWorldMesh(from, to).filter(hit => !this.deps.robotPresenter.containsBodyPoint?.(hit.position));

    const time = getTime();
    let drag = this.dragPlanes.get(sourceId);
    if (!drag) {
      const pose = this.currentPose();
      if (!pose) return null;
      drag = { plane: new DragPlacementPlane(pose.position), filter: new SpecsDragPosition(pose.position), offset: null, time };
      this.dragPlanes.set(sourceId, drag);
    }
    const placed = drag.plane.solve(from, direction, raw, time - drag.time, this.floor.heightCm ?? drag.filter.position().y, this.deps.cameraObject.getTransform().getWorldPosition());
    if (placed && placed.distance(from) <= 2000 && drag.offset === null) {
      const initial = drag.filter.position();
      drag.offset = new vec3(initial.x - placed.x, 0, initial.z - placed.z);
    }
    const target = placed && drag.offset ? placed.add(drag.offset) : null;
    const p = target && target.distance(from) <= 2000 ? drag.filter.update(target, time - drag.time) : null;
    drag.time = time;
    return p && [p.x, p.y, p.z].every(Number.isFinite) && p.distance(from) <= 2000 ? { position: specsToClientTrackingPoint([p.x, p.y, p.z]), blocked: false } : null;

  }

  /** Five bounded floor samples after localization; no always-on room scanning. */
  surveyFloor(): void {
    const now = getTime();
    if (now > this.surveyDeadline) { this.surveyRemaining = 0; return; }
    if (!this.isArmed() || this.surveyRemaining <= 0 || now < this.surveyNextAt || this.floor.heightCm === null) return;
    if (!this.meshTracking) { this.lastMeshUseAt = now; this.setMeshTracking(true); this.surveyNextAt = now + 0.3; return; }
    const robot = this.deps.robotPresenter.worldPosition();
    if (!robot) return;
    const radius = (this.deps.robotPresenter.deadzoneRadiusCm() ?? 50) + 15;
    const angle = (this.surveyIndex++ % 5) * Math.PI * 2 / 5;
    const from = new vec3(robot.x + Math.cos(angle) * radius, this.floor.heightCm + 30, robot.z + Math.sin(angle) * radius);
    this.lastMeshUseAt = now; this.setMeshTracking(true);
    const hit = this.deps.deviceTracking.raycastWorldMesh(from, from.add(new vec3(0, -60, 0)))[0];
    if ((!hit || !this.deps.robotPresenter.containsBodyPoint?.(hit.position)) && this.floor.observe(hit, now)) this.surveyRemaining--;
    this.deps.robotPresenter.setFloorHeight?.(this.floor.heightCm);
    this.surveyNextAt = now + 0.1;
  }

  private setMeshTracking(enabled: boolean): void {
    if (this.meshTracking === enabled) return;
    this.meshTracking = enabled;
    this.deps.deviceTracking.worldOptions.enableWorldMeshesTracking = enabled;
  }

  private createMarker(name: string): NavGoalMarker {
    const root = this.deps.navGoalMarkerPrefab.instantiate(this.deps.parent); root.name = name;
    root.getTransform().setWorldScale(vec3.one());
    const marker = root.getComponent(NavGoalMarker.getTypeName()) as NavGoalMarker;
    if (!marker) { root.destroy(); throw new Error("Navigation prefab is missing NavGoalMarker"); }
    marker.ensureReady(); marker.bindEvents({ onCancel: () => this.cancel() }); return marker;
  }
  private render(deltaS: number): void {
    const state = this.interaction.snapshot();
    if (!state.visible) {
      this.marker?.hide(); return;

    }
    if (!this.marker) this.marker = this.createMarker("NavigationTargetMarker");
    // Execution feedback may arrive between streamed drag goals. Keep the
    // captured SIK target enabled and render the local pose until release.
    const frame = deriveNavigationPresentation(state);
    const pose = trackingToSpecs(frame.mainPose);
    this.marker.setPose(pose.position, pose.rotation);
    if (frame.mainVisible) this.marker.show(); else this.marker.hide();
    this.marker.setDragEnabled(this.inputEnabled && !frame.flash && !frame.blocked);
    this.marker.setCancelVisible(frame.cancelVisible, true, frame.confirmationId);
    this.marker.applyWorldStyle({ blocked: frame.blocked, hovered: this.hovered,
      dragging: frame.dragging, following: frame.following, cancelVisible: frame.cancelVisible,
      flash: frame.flash, feedbackProgress: frame.feedbackProgress }, deltaS, this.viewportHeight);
    this.marker.orientViewer(this.deps.cameraObject.getTransform().getWorldPosition());

  }
}
function trackingToSpecs(pose: { position: Readonly<Vec3>; orientation: Readonly<import("DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts").Quat> }) {
  const yaw = 2 * Math.atan2(pose.orientation[2], pose.orientation[3]);
  return specsYawPoseToWorld(clientTrackingToSpecsYawPose([...pose.position, yaw]));
}

export function specsNavigationPoseInTracking(position: vec3, rotation: quat) {
  const forward = rotation.multiplyVec3(new vec3(1, 0, 0));
  const p = specsToClientTrackingYawPose([position.x, position.y, position.z, Math.atan2(-forward.z, forward.x)]);
  return { position: [p[0], p[1], p[2]] as Vec3, orientation: [0, 0, Math.sin(p[3] / 2), Math.cos(p[3] / 2)] as import("DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts").Quat };
}
function specsYawPoseToWorld(pose: YawPose): { position: vec3; rotation: quat } {
  return { position: new vec3(pose[0], pose[1], pose[2]), rotation: new quat(Math.cos(pose[3] / 2), 0, Math.sin(pose[3] / 2), 0) };
}

export type MeshHit = { position: vec3; normal: vec3 };

/** A gesture-local drag plane. Scan noise never drives ordinary planar motion. */
export class DragPlacementPlane {
  private height: number;
  private targetHeight: number;
  constructor(position: vec3) { this.height = this.targetHeight = position.y; }
  solve(from: vec3, direction: vec3, hits: MeshHit[], deltaS: number,
    floorY = this.height, viewer = from): vec3 | null {
    const intersect = () => {
      if (Math.abs(direction.y) < 0.0001) return null;
      const t = (this.height - from.y) / direction.y;
      return t >= 0 ? from.add(direction.uniformScale(t)) : null;
    };
    const planar = intersect();
    if (!planar) return null;
    const hit = hits[0];
    if (hit && [hit.position.x, hit.position.y, hit.position.z, hit.normal.x, hit.normal.y, hit.normal.z].every(Number.isFinite) &&
      hit.normal.length > 0.0001 && hit.normal.y / hit.normal.length >= Math.cos(Math.PI / 9) && hit.position.sub(from).dot(direction) > 0) {
      if (Math.abs(hit.position.y - this.targetHeight) > 10) this.targetHeight = hit.position.y;
    }
    const far = planar.distance(viewer) > 250;
    if (far) this.targetHeight = Math.max(floorY, this.targetHeight);
    this.height += (this.targetHeight - this.height) * (1 - Math.exp(-Math.max(0, Math.min(deltaS, 0.1)) / 0.1));
    if (far) this.height = Math.max(floorY, this.height);
    return intersect();
  }
}

/** Stable room floor: a short, spatially sampled consensus, never a raw hit. */
export class SpecsFloorReference {
  heightCm: number | null = null;
  private samples: { height: number; at: number }[] = [];
  private targetHeight: number | null = null;
  reset(height: number | null): void { this.heightCm = this.targetHeight = height; this.samples = []; }
  advance(dt: number): void {
    if (this.heightCm === null || this.targetHeight === null) return;
    this.heightCm += (this.targetHeight - this.heightCm) * (1 - Math.exp(-Math.max(0, Math.min(dt, 0.1)) / 0.1));
    if (Math.abs(this.heightCm - this.targetHeight) < 0.01) this.heightCm = this.targetHeight;
  }
  observe(hit: MeshHit | undefined, now: number): boolean {
    if (!hit || this.heightCm === null || ![hit.position.x, hit.position.y, hit.position.z, hit.normal.x, hit.normal.y, hit.normal.z].every(Number.isFinite) ||
      !(hit.normal.length > 0.0001 && hit.normal.y / hit.normal.length >= Math.cos(Math.PI / 9)) ||
      Math.abs(hit.position.y - this.heightCm) > 18) return false;
    if (this.samples.length && now - this.samples[this.samples.length - 1].at < 0.07) return false;
    this.samples.push({ height: hit.position.y, at: now });
    if (this.samples.length > 5) this.samples.shift();
    if (this.samples.length < 5 || now - this.samples[0].at < 0.3) return true;
    const heights = this.samples.map(sample => sample.height).sort((a, b) => a - b);
    if (heights[3] - heights[1] <= 3) this.targetHeight = heights[2];
    return true;
  }
}

/** Smooth the complete placement before it is displayed AND streamed to the robot. */
export class SpecsDragPosition {
  private value: vec3;
  constructor(position: vec3) { this.value = new vec3(position.x, position.y, position.z); }
  update(target: vec3, dt: number): vec3 {
    const alpha = 1 - Math.exp(-Math.max(0, Math.min(dt, 0.1)) / 0.1);
    this.value = this.value.add(target.sub(this.value).uniformScale(alpha));
    return new vec3(this.value.x, this.value.y, this.value.z);
  }
  position(): vec3 { return new vec3(this.value.x, this.value.y, this.value.z); }
}

/** Hand targeting only needs navigation commands, not the controller's render/session internals. */
export interface NavigationInputPort {
  ownsMarkerTarget(object: SceneObject): boolean;
  isMarkerAttachedToRobot(): boolean;

  setHovered(hovered: boolean): void;

  cancelSource(sourceId: string): void;
  cancelDrag(): void;

  beginGesture(sourceId: string): void;
  hold(sourceId: string, from: vec3, direction: vec3): void;
  release(sourceId: string, from: vec3, direction: vec3): void;
}

type NavigationHand = Pick<Interactor, "inputType" | "startPoint" | "direction" | "isActive" | "currentInteractable" | "isTriggering"> &
  Partial<Pick<Interactor, "targetHitPosition" | "activeTargetingMode">> & { isTracking?(): boolean };

type SphereCapture = {
  source: NavigationHand;
  target: SceneObject;
  reach: number | null;
  cursor: { cursorPosition: vec3 | null } | null;
};

function physicalPoint(source: NavigationHand, from: vec3, direction: vec3, reach: number | null): Vec3 | null {
  if (reach !== null) return sphereRayPoint(specsToClientTrackingPoint([from.x, from.y, from.z]),
    specsToClientTrackingPoint([direction.x, direction.y, direction.z]), reach);
  const hand = HandInputData.getInstance().getHand(source.inputType === InteractorInputType.LeftHand ? "left" : "right");
  // Finger closure alone must never issue a motion command.
  const wrist = hand.wrist?.position;
  if (!hand.isTracked() || !wrist) return null;
  const point: Vec3 = [wrist.x, wrist.y, wrist.z];
  return point.every(Number.isFinite) ? specsToClientTrackingPoint(point) : null;
}

/** SIK owns targeting. This adapter captures each accepted navigation gesture until release. */
export class SpecsNavigationInput {
  private readonly gestures = new Map<string, { held: boolean; accepted: boolean; fromRobot: boolean }>();
  private readonly cancelledUntilRelease = new Set<string>();
  private sphere: SphereCapture | null = null;
  get sphereCaptured(): boolean { return this.sphere !== null; }

  constructor(private readonly navigation: NavigationInputPort, private readonly robot?: {
    ownsTarget(object: SceneObject): boolean; setHovered(value: boolean): void;
    ownsSphere?(object: SceneObject): boolean;
    setSphereControl?(enabled: boolean, scale: number): void;
  }, private readonly readInteractors?: () => readonly NavigationHand[],
    private readonly joystick?: JoystickNavigationController) {}

  /** Laser presentation follows odometry, independently of the physical ray sample. */
  spherePointer(): { id: number; point: vec3 } | null {
    if (!this.sphere?.cursor) return null;
    const point = this.sphere.target.getTransform().getWorldPosition();
    this.sphere.cursor.cursorPosition = point;
    return { id: this.sphere.source.inputType, point };
  }

  private endSphere(): void {
    if (!this.sphere) return;
    if (this.sphere.cursor) this.sphere.cursor.cursorPosition = null;
    this.cancelledUntilRelease.add(String(this.sphere.source.inputType));
    this.sphere = null;
    this.joystick?.endSphere();
  }

  private beginSphere(source: NavigationHand, target: SceneObject, from: vec3, direction: vec3): void {
    if (!this.joystick || this.sphere || source.activeTargetingMode === TargetingMode.Poke) return;
    const direct = source.activeTargetingMode === TargetingMode.Direct;
    const hit = source.targetHitPosition;
    if (source.inputType === InteractorInputType.Mouse && !direct && !hit) return;
    const reach = source.inputType === InteractorInputType.Mouse ? from.distance(hit ?? from) * 0.01 : null;
    const point = physicalPoint(source, from, direction, reach);
    if (!point || !this.joystick.beginSphere(point)) return;
    const cursor = direct ? null : CursorControllerProvider.getInstance().getCursorByInteractor(source as Interactor);
    this.sphere = { source, target, reach, cursor: cursor ?? null };
  }

  tick(navigationEnabled = true, robotEnabled = true, input?: RobotMarkerApplyInput, dt = 0): void {
    if (this.joystick && input) {
      this.joystick.applyMarker(input, dt);
      const supported = input.mode === "localizedOdom" && input.view.capabilities?.navigation.nav_joystick.available === true;
      this.robot?.setSphereControl?.(supported, this.joystick.sphereScale);
      if (!this.joystick.sphereActive || (!navigationEnabled && !this.joystick.sphereWaitingForStop)) this.endSphere();
    }
    let sphereHovered = false;
    const manager = InteractionManager.getInstance();
    const mask = InteractorInputType.BothHands | (global.deviceInfoSystem.isEditor() ? InteractorInputType.Mouse : 0);
    const seen = new Set<string>();
    let robotHovered = false;
    let markerHovered = false;
    const hands: readonly NavigationHand[] = this.readInteractors?.() ?? manager.getInteractorsByType(mask);
    for (const hand of hands) {
      const id = String(hand.inputType); seen.add(id);
      const previous = this.gestures.get(id) ?? { held: false, accepted: false, fromRobot: false };
      const from = hand.startPoint, direction = hand.direction;
      if (!hand.isActive() || hand.isTracking?.() === false || !from || !direction ||
          ![from.x, from.y, from.z, direction.x, direction.y, direction.z].every(Number.isFinite)) {
        if (this.sphere && String(this.sphere.source.inputType) === id) this.endSphere();

        if (previous.held) this.cancelledUntilRelease.add(id);
        if (previous.accepted) this.navigation.cancelSource(id);
        this.gestures.delete(id); continue;
      }
      const target = hand.currentInteractable?.getSceneObject();
      const fromMarker = target ? navigationEnabled && this.navigation.ownsMarkerTarget(target) : false;
      const fromSphere = Boolean(target && robotEnabled && this.robot?.ownsSphere?.(target));
      const fromRobot = Boolean(target && !fromSphere && robotEnabled && this.robot?.ownsTarget(target));
      const held = hand.isTriggering;
      if (this.sphere && String(this.sphere.source.inputType) === id) {
        if (!held || this.sphere.source !== hand) this.endSphere();
        else {
          const point = physicalPoint(hand, from, direction, this.sphere.reach);
          if (point) this.joystick?.dragSphere(getTime(), point);
          if (!point || !this.joystick?.sphereActive) this.endSphere();
        }
      }
      if (!held) this.cancelledUntilRelease.delete(id);
      const hoverEligible = !this.cancelledUntilRelease.has(id);
      sphereHovered ||= navigationEnabled && hoverEligible && fromSphere;
      if (navigationEnabled && hoverEligible && fromSphere && target && held && !previous.held) {
        this.beginSphere(hand, target, from, direction);
      }
      if (this.sphere) {
        if (previous.accepted) this.navigation.cancelSource(id);
        this.gestures.set(id, { held, accepted: false, fromRobot: false });
        continue;
      }
      markerHovered ||= hoverEligible && fromMarker;
      // A robot press belongs to selection, not navigation. Preserve its hover
      // through the press so deselection does not collapse and reopen the box.
      robotHovered ||= (hoverEligible || previous.fromRobot) && fromRobot;
      if (!navigationEnabled) {

        if (previous.accepted) this.navigation.cancelSource(id);
        if (held) this.cancelledUntilRelease.add(id);
        this.gestures.delete(id); continue;
      }
      // A captured marker drag may cross the robot collider.
      // Other targets (including UI and walls) still consume the gesture.
      const ownedRobot = (fromRobot || fromSphere) && previous.accepted;
      const unobstructed = !target || fromMarker || ownedRobot === true;
      let accepted = held && !previous.held ? fromMarker : previous.accepted;
      if (!unobstructed || this.cancelledUntilRelease.has(id)) {
        if (previous.accepted) this.navigation.cancelSource(id);

        if (held) this.cancelledUntilRelease.add(id);
        accepted = false;
      }

      if (held && accepted) {
        if (!previous.held) this.navigation.beginGesture(id);
        this.navigation.hold(id, from, direction);
      }
      if (!held && previous.held && accepted) this.navigation.release(id, from, direction);
      this.gestures.set(id, { held, accepted: held && accepted,
        fromRobot: previous.held ? previous.fromRobot : held && fromRobot && hoverEligible });
    }
    if (this.sphere && !seen.has(String(this.sphere.source.inputType))) this.endSphere();
    this.joystick?.hoverSphere(sphereHovered);
    const linked = navigationEnabled && robotEnabled && this.navigation.isMarkerAttachedToRobot();
    const hover = worldMarkerHover(linked, robotHovered, markerHovered);
    this.robot?.setHovered(hover.robot); this.navigation.setHovered(hover.marker);
    for (const [id, gesture] of this.gestures) if (!seen.has(id)) {

      if (gesture.accepted) this.navigation.cancelSource(id);
      if (gesture.held) this.cancelledUntilRelease.add(id);
      this.gestures.delete(id);
    }
  }

  reset(): void {
    this.endSphere();
    this.joystick?.hoverSphere(false);
    for (const [id, gesture] of this.gestures) if (gesture.held) this.cancelledUntilRelease.add(id);
    this.gestures.clear();
    this.navigation.cancelDrag();
    this.navigation.setHovered(false);
    this.robot?.setHovered(false);
  }
}
