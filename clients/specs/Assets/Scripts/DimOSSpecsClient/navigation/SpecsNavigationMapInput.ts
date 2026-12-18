import { HandInputData } from "SpectaclesInteractionKit.lspkg/Providers/HandInputData/HandInputData";
import { InteractionManager } from "SpectaclesInteractionKit.lspkg/Core/InteractionManager/InteractionManager";
import { InteractorInputType, InteractorTriggerType, TargetingMode, type Interactor } from "SpectaclesInteractionKit.lspkg/Core/Interactor/Interactor";
import { Interactable } from "SpectaclesInteractionKit.lspkg/Components/Interaction/Interactable/Interactable";
import type { NavigationMapSnapshot } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import { type MapRegion, SpecsMapGesture } from "./SpecsMapGesture";

type MapHand = Pick<Interactor, "inputType" | "startPoint" | "direction" | "isActive" | "currentInteractable" | "isTriggering" | "targetHitPosition" | "currentTrigger" | "activeTargetingMode">;
type Target = { object: SceneObject; region: MapRegion };
type Hit = Target & { collider: ColliderComponent };
type MapButton = { sceneObject: SceneObject; button: { interactable: Interactable } };
const handInputType = { left: InteractorInputType.LeftHand, right: InteractorInputType.RightHand };

/** Native SIK targeting with one captured gesture and an optional second hand. */
export class SpecsNavigationMapInput {
  private readonly targets: Target[] = [];
  private readonly hits: Hit[] = [];
  private readonly hands = new Map<string, MapHand>();
  private readonly directGrips = new Set<string>();
  private readonly held = new Set<string>();
  private readonly pokePoints = new Map<string, readonly [number, number]>();
  private readonly cancelledUntilRelease = new Set<string>();
  private lastSnapshot: NavigationMapSnapshot | null = null;
  private lastCenter: readonly [number, number] | null = null;
  private lastRadius = 0;
  private lastDiameter = 0;
  private disposed = false;
  private enabled = true;
  constructor(private readonly root: SceneObject, private readonly dataRoot: SceneObject,
    private readonly gesture: SpecsMapGesture, private readonly controls: { compass: MapButton; follow: MapButton },
    private readonly interactors?: () => readonly MapHand[],
    private readonly followingHand?: () => "left" | "right" | null) {
    this.add(dataRoot, "NavigationMapFaceHit", "face", "cylinder");
    this.add(dataRoot, "NavigationMapRobotHit", "sphere", "sphere");
    this.add(root, "NavigationMapResizeLeftHit", "resize", "sphere");
    this.add(root, "NavigationMapResizeRightHit", "resize", "sphere");
    this.register(controls.compass.sceneObject, "compass", controls.compass.button.interactable);
    this.register(controls.follow.sceneObject, "pin", controls.follow.button.interactable);
    this.add(dataRoot, "NavigationMapRecenterHit", "recenter", "sphere");
  }
  private add(parent: SceneObject, name: string, region: MapRegion, shape: "cylinder" | "sphere"): void {
    const object = global.scene.createSceneObject(name); object.setParent(parent);
    const collider = object.createComponent("Physics.ColliderComponent") as ColliderComponent;
    collider.shape = shape === "sphere" ? Shape.createSphereShape() : Shape.createCylinderShape();
    const interactable = object.createComponent(Interactable.getTypeName()) as Interactable;
    this.hits.push({ object, collider, region });
    this.register(object, region, interactable);
  }
  private register(object: SceneObject, region: MapRegion, interactable: Interactable): void {
    if (region === "face" || region === "compass" || region === "pin")
      interactable.targetingMode = TargetingMode.All;
    interactable.onTriggerCanceled.add(event => {
      const id = String(event.interactor.inputType);
      if (this.gesture.owner === id || this.gesture.secondOwner === id) {
        this.cancelledUntilRelease.add(id); this.gesture.abort(true);
      }
    });
    this.targets.push({ object, region });
  }
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    for (const target of this.hits) target.collider.enabled = enabled;
    this.controls.compass.button.interactable.enabled = enabled;
    this.controls.follow.button.interactable.enabled = enabled;
    if (!enabled) this.reset();
  }
  layout(snapshot: NavigationMapSnapshot | null): void {
    const center = this.gesture.viewport.centerM, coverage = this.gesture.viewport.radiusM, diameter = this.gesture.diameterM;
    if (snapshot === this.lastSnapshot && center === this.lastCenter && coverage === this.lastRadius &&
        diameter === this.lastDiameter) return;
    this.lastSnapshot = snapshot; this.lastCenter = center; this.lastRadius = coverage;
    this.lastDiameter = diameter;
    const radius = this.gesture.diameterM * 50, [face, robot, left, right, recenter] = this.hits;
    const cylinder = face.collider.shape as CylinderShape; cylinder.radius = radius; cylinder.length = 0.3;
    const x = snapshot ? (snapshot.robot[0] - center[0]) / this.gesture.metersPerUnit : 0;
    const y = snapshot ? (snapshot.robot[1] - center[1]) / this.gesture.metersPerUnit : 0;
    const distance = Math.hypot(x, y), visible = !!snapshot && distance <= diameter / 2;
    robot.object.enabled = visible;
    if (visible) robot.object.getTransform().setLocalPosition(new vec3(x * 100, 4, -y * 100));
    for (const [target, x, y, z, size] of [
      [left, -radius * 1.08, 0, 0, 1.5], [right, radius * 1.08, 0, 0, 1.5],
    ] as [Hit, number, number, number, number][]) {
      target.object.getTransform().setLocalPosition(new vec3(x, y, z)); (target.collider.shape as SphereShape).radius = size;
    }
    (robot.collider.shape as SphereShape).radius = 1.6;
    recenter.object.enabled = !!snapshot && !visible;
    if (snapshot && !visible && distance > 0) recenter.object.getTransform().setLocalPosition(new vec3(x / distance * radius * 0.89, 1, -y / distance * radius * 0.89));
    (recenter.collider.shape as SphereShape).radius = 1.5;
  }
  owns(object: SceneObject | null): boolean {
    return !!object && this.targets.some(target => target.object === object);
  }
  ownsFace(object: SceneObject): boolean { return this.targets[0].object === object; }
  ownsControl(object: SceneObject): boolean { return this.targets.slice(1).some(target => target.object === object && target.object.enabled); }
  private get blockedHand(): InteractorInputType | null {
    const side = this.followingHand?.();
    return side ? handInputType[side] : null;
  }
  isCapturingOrPressed(): boolean {
    const blockedHand = this.blockedHand;
    const blockedId = String(blockedHand);
    if (this.gesture.active && this.gesture.owner !== blockedId && this.gesture.secondOwner !== blockedId) return true;
    if (this.disposed || !this.enabled || !this.root.isEnabledInHierarchy) return false;
    const mask = InteractorInputType.BothHands | (global.deviceInfoSystem.isEditor() ? InteractorInputType.Mouse : 0);
    return (this.interactors?.() ?? InteractionManager.getInstance().getInteractorsByType(mask)).some(hand =>
      hand.inputType !== blockedHand && !this.cancelledUntilRelease.has(String(hand.inputType)) &&
      hand.isActive() && hand.isTriggering && this.owns(hand.currentInteractable?.getSceneObject() ?? null));
  }
  tick(time: number, dt: number, rotation: number): void {
    if (this.disposed || !this.enabled || !this.root.isEnabledInHierarchy) { this.reset(); return; }
    const mask = InteractorInputType.BothHands | (global.deviceInfoSystem.isEditor() ? InteractorInputType.Mouse : 0);
    const hands = this.interactors?.() ?? InteractionManager.getInstance().getInteractorsByType(mask);
    const blockedHand = this.blockedHand;
    const blockedId = String(blockedHand);
    // Cancel before processing either hand so a release or scale update cannot
    // use a gesture that includes the newly attached wrist.
    if (this.gesture.owner === blockedId || this.gesture.secondOwner === blockedId) this.reset();
    const seen = new Set<string>();
    for (const hand of hands) {
      const id = String(hand.inputType); seen.add(id); this.hands.set(id, hand);
      const previous = this.held.has(id), held = hand.isTriggering;
      if (!previous) this.directGrips.delete(id);
      if (hand.inputType === blockedHand) {
        if (held) this.cancelledUntilRelease.add(id);
        else if (hand.isActive()) this.cancelledUntilRelease.delete(id);
        this.held.delete(id); this.pokePoints.delete(id);
        continue;
      }
      if (hand.isActive() && !held && previous && (!hand.startPoint || !hand.direction) &&
          this.gesture.owner === id && !this.gesture.secondOwner && this.pokePoints.has(id)) {
        this.gesture.release(id, this.pokePoints.get(id)!, time, rotation);
        this.held.delete(id); this.pokePoints.delete(id); this.cancelledUntilRelease.delete(id); continue;
      }
      const object = hand.currentInteractable?.getSceneObject() ?? null;
      const target = this.targets.find(item => item.object === object && item.object.enabled);
      const resizing = this.gesture.active ? this.gesture.region === "resize" : target?.region === "resize";
      if (resizing && target && held && !previous && hand.activeTargetingMode === TargetingMode.Direct &&
          (hand.inputType & InteractorInputType.BothHands) !== 0) this.directGrips.add(id);
      const hasPokeContact = hand.activeTargetingMode === TargetingMode.Poke && !!hand.targetHitPosition;
      if (!hand.isActive() || ((!hand.startPoint || !hand.direction) && !hasPokeContact && !this.directGrips.has(id))) {
        if (previous || held) this.cancelledUntilRelease.add(id);
        if (this.gesture.owner === id || this.gesture.secondOwner === id) this.gesture.abort(true);
        this.held.delete(id); this.pokePoints.delete(id); continue;
      }
      const region = this.gesture.owner === id ? this.gesture.region : target?.region;
      const point = this.point(hand, region === "resize" || region === "compass" || region === "pin" ? this.root : this.dataRoot);
      if (!held) this.cancelledUntilRelease.delete(id);
      const insideFace = target?.region !== "face" || !!point && Math.hypot(...point) <= this.gesture.diameterM / 2;
      if (held && !previous && !this.cancelledUntilRelease.has(id) && target && point && insideFace) {
        const trackedHand = (hand.inputType & InteractorInputType.BothHands) !== 0;
        const poke = trackedHand && hand.currentTrigger === InteractorTriggerType.Poke && hand.activeTargetingMode === TargetingMode.Poke;
        const laser = trackedHand && hand.currentTrigger === InteractorTriggerType.Pinch && hand.activeTargetingMode === TargetingMode.Indirect;
        if (!this.gesture.active) {
          this.gesture.begin(id, target.region, point, time, rotation, poke || laser);
          if (poke) this.pokePoints.set(id, point);
        }
        else {
          const first = this.hands.get(this.gesture.owner ?? ""), firstPoint = first && this.point(first, this.root);
          const secondPoint = this.point(hand, this.root);
          if (firstPoint && secondPoint) this.gesture.beginScale(id, firstPoint, secondPoint, target.region);
        }
      }
      if (held && this.pokePoints.has(id)) {
        if (hand.activeTargetingMode !== TargetingMode.Poke || hand.currentTrigger !== InteractorTriggerType.Poke) {
          this.pokePoints.delete(id);
          this.gesture.disallowFaceTap(id);
        } else if (point) this.pokePoints.set(id, point);
      } else if (held && previous && (hand.activeTargetingMode !== TargetingMode.Indirect || hand.currentTrigger !== InteractorTriggerType.Pinch)) {
        this.gesture.disallowFaceTap(id);
      }
      if (held && !this.gesture.secondOwner && point && this.gesture.owner === id)
        this.gesture.hold(id, point, time, dt);
      if (!held && previous && (this.gesture.owner === id || this.gesture.secondOwner === id)) {
        if (this.gesture.secondOwner) {
          const remaining = this.gesture.owner === id ? this.gesture.secondOwner : this.gesture.owner;
          const handRemaining = remaining && this.hands.get(remaining), remainingPoint = handRemaining && this.point(handRemaining, this.gesture.region === "resize" ? this.root : this.dataRoot);
          if (remaining && remainingPoint) this.gesture.endScale(remaining, remainingPoint); else this.gesture.abort(true);
        } else {
          const releasePoint = this.pokePoints.get(id) ?? point;
          if (releasePoint) this.gesture.release(id, releasePoint, time, rotation); else this.gesture.abort(true);
        }
      }
      if (held) this.held.add(id); else { this.held.delete(id); this.pokePoints.delete(id); this.directGrips.delete(id); }
    }
    if (this.gesture.secondOwner) {
      const first = this.hands.get(this.gesture.owner ?? ""), second = this.hands.get(this.gesture.secondOwner);
      const a = first && this.point(first, this.root), b = second && this.point(second, this.root);
      if (a && b) this.gesture.holdScale(a, b, dt);
    }
    for (const id of this.held) if (!seen.has(id)) {
      this.cancelledUntilRelease.add(id);
      if (this.gesture.owner === id || this.gesture.secondOwner === id) this.gesture.abort(true);
      this.directGrips.delete(id); this.held.delete(id); this.hands.delete(id); this.pokePoints.delete(id);
    }
  }
  private point(hand: MapHand, frame: SceneObject): readonly [number, number] | null {
    const inverse = frame.getTransform().getWorldTransform().inverse();
    // A direct pinch has no stable pointing ray. Keep using the fingertips
    // through the drag, even when they leave the handle or cross the map plane.
    if (this.directGrips.has(String(hand.inputType))) {
      const side = hand.inputType === InteractorInputType.LeftHand ? "left" : "right";
      const tracked = HandInputData.getInstance().getHand(side);
      if (!tracked.isTracked()) return null;
      const grip = inverse.multiplyPoint(tracked.indexTip.position.add(tracked.thumbTip.position).uniformScale(0.5));
      return [grip.x / 100, -grip.z / 100];
    }
    if (hand.activeTargetingMode === TargetingMode.Poke && hand.targetHitPosition) {
      const hit = inverse.multiplyPoint(hand.targetHitPosition);
      return [hit.x / 100, -hit.z / 100];
    }
    if (!hand.startPoint || !hand.direction) return null;
    const start = inverse.multiplyPoint(hand.startPoint), end = inverse.multiplyPoint(hand.startPoint.add(hand.direction));
    const direction = end.sub(start);
    if (start.y < -0.4) return null;
    if (direction.y >= -0.0001) {
      if (!hand.targetHitPosition) return null;
      const hit = inverse.multiplyPoint(hand.targetHitPosition);
      return hit.y >= -0.4 ? [hit.x / 100, -hit.z / 100] : null;
    }
    const t = -start.y / direction.y;
    if (!Number.isFinite(t) || t < 0) return null;
    const p = start.add(direction.uniformScale(t));
    return [p.x / 100, -p.z / 100];
  }
  reset(): void {
    for (const id of this.held) this.cancelledUntilRelease.add(id);
    if (this.gesture.active) this.gesture.abort(true);
    this.directGrips.clear(); this.held.clear(); this.hands.clear(); this.pokePoints.clear();
  }
  dispose(): void { if (!this.disposed) { this.reset(); this.cancelledUntilRelease.clear(); this.disposed = true; for (const target of this.hits) target.object.destroy(); } }
}
