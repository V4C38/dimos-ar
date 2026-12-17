import { setMockHands } from "../mocks/HandInputData";
import { afterEach, expect, it, vi } from "vitest";
import { SpecsNavigationMapInput } from "../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsNavigationMapInput";
import { SpecsMapGesture } from "../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsMapGesture";
import type { NavigationMapSnapshot } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import { InteractorInputType, InteractorTriggerType, TargetingMode } from "../mocks/Interactor";

function setup() {
  const targets = new Map<string, any>();
  const root: any = { isEnabledInHierarchy: true, getTransform: () => ({ getWorldTransform: () => ({ inverse: () => ({ multiplyPoint: (value: vec3) => value }) }) }) };
  const scene = { createSceneObject: (name: string) => {
    const object: any = { name, enabled: true, setParent: vi.fn(), destroy: vi.fn(),
      getTransform: () => ({ setLocalPosition: vi.fn(), getWorldTransform: () => ({ inverse: () => ({ multiplyPoint: (value: vec3) => value }) }) }),
      createComponent: (type: string) => type === "Physics.ColliderComponent" ? { shape: {} } :
        (object.interactable = { targetingMode: TargetingMode.Direct | TargetingMode.Indirect,
          onTriggerCanceled: { add: (handler: (event: any) => void) => { object.cancel = handler; } } }) };
    targets.set(name, object); return object;
  } };
  vi.stubGlobal("global", { scene, deviceInfoSystem: { isEditor: () => false } });
  vi.stubGlobal("Shape", { createSphereShape: () => ({}), createCylinderShape: () => ({}) });
  const ports = { viewport: vi.fn(), submit: vi.fn(), cancelPending: vi.fn() };
  const gesture = new SpecsMapGesture(ports);
  const snapshot: NavigationMapSnapshot = { subscription_id: "a", sequence: 1, snapshot_sequence: 1,
    odom_reference_id: "odom", shared_frame_id: "shared", map_odom_rotation: [0, 0, 0, 1], source_generation: 1,
    origin: [-10, -10], resolution: 1, width: 20, height: 20, robot: [0, 0, 0], target: null,
    cells: { length: 400, costAt: () => 0, copyDisplayBytes: () => {} }, heights: [], route: [] };
  gesture.open(); gesture.update(snapshot, true);
  const hands: any[] = [];
  const dataRoot: any = { ...root };
  const wrist: { side: "left" | "right" | null } = { side: null };
  const control = (name: string) => {
    const sceneObject = scene.createSceneObject(name);
    return { sceneObject, button: { interactable: sceneObject.createComponent("Interactable") } };
  };
  const controls = { compass: control("NavigationMapCompassHit"), follow: control("NavigationMapFollowHit") };
  const input = new SpecsNavigationMapInput(root, dataRoot, gesture, controls, () => hands, () => wrist.side);
  const hand = (id: number, target: string) => ({ inputType: id, startPoint: new vec3(0, 10, 0), direction: new vec3(0, -1, 0),
    isActive: () => true, isTriggering: false, targetHitPosition: null, currentTrigger: InteractorTriggerType.Poke,
    activeTargetingMode: TargetingMode.Poke,
    currentInteractable: { getSceneObject: () => targets.get(target) } });
  return { input, gesture, ports, root, dataRoot, targets, hands, hand, snapshot, wrist };
}
afterEach(() => vi.unstubAllGlobals());

it("captures a SIK face press and sends exactly one goal on release", () => {
  const h = setup(), hand = h.hand(1, "NavigationMapFaceHit");
  expect(h.targets.has("NavigationMapCancelHit")).toBe(false); h.hands.push(hand); h.input.layout(h.snapshot);
  expect(h.input.isCapturingOrPressed()).toBe(false);
  h.input.tick(0, 0.016, 0); hand.isTriggering = true; h.input.tick(1, 0.016, 0);
  expect(h.gesture.active).toBe(true);
  hand.currentInteractable = null; hand.isTriggering = false; h.input.tick(1.1, 0.016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce(); expect(h.gesture.active).toBe(false);
});

it("uses the last finger contact when SIK clears poke targeting on release", () => {
  const h = setup(), hand = h.hand(InteractorInputType.LeftHand, "NavigationMapFaceHit"); h.hands.push(hand);
  hand.targetHitPosition = new vec3(4, 0, 0); hand.isTriggering = true; h.input.tick(1, 0.016, 0);
  hand.currentInteractable = null; hand.targetHitPosition = null; hand.activeTargetingMode = TargetingMode.Indirect;
  hand.startPoint = new vec3(0, 10, 0); hand.isTriggering = false; h.input.tick(1.1, 0.016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce();
  expect(h.ports.submit.mock.calls[0][0][0]).toBeCloseTo(4 * 4 / 11);
});

it("finishes a poke when its active targeting provider disappears on release", () => {
  const h = setup(), hand = h.hand(InteractorInputType.LeftHand, "NavigationMapFaceHit"); h.hands.push(hand);
  hand.targetHitPosition = new vec3(4, 0, 0); hand.isTriggering = true; h.input.tick(1, 0.016, 0);
  hand.currentInteractable = null; hand.startPoint = null; hand.direction = null; hand.isTriggering = false;
  h.input.tick(1.1, 0.016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce();
});

it("does not send a face-tap goal for cursor or direct pinch input", () => {
  for (const [id, trigger, mode] of [
    [InteractorInputType.Mouse, InteractorTriggerType.Poke, TargetingMode.Poke],
    [InteractorInputType.RightHand, InteractorTriggerType.Pinch, TargetingMode.Direct],
  ]) {
    const h = setup(), hand = h.hand(id, "NavigationMapFaceHit"); h.hands.push(hand);
    hand.currentTrigger = trigger; hand.activeTargetingMode = mode;
    hand.isTriggering = true; h.input.tick(1, 0.016, 0);
    hand.isTriggering = false; h.input.tick(1.1, 0.016, 0);
    expect(h.ports.submit).not.toHaveBeenCalled();
  }
});

it("still pans with a pinch and submits a dragged robot marker", () => {
  const h = setup(), hand = h.hand(InteractorInputType.LeftHand, "NavigationMapFaceHit");
  hand.currentTrigger = InteractorTriggerType.Pinch; hand.activeTargetingMode = TargetingMode.Indirect; h.hands.push(hand);
  hand.isTriggering = true; h.input.tick(1, 0.016, 0);
  hand.startPoint = new vec3(3, 10, 0); h.input.tick(1.3, 0.016, 0);
  hand.isTriggering = false; h.input.tick(1.4, 0.016, 0);
  expect(h.gesture.viewport.followingRobot).toBe(false); expect(h.ports.submit).not.toHaveBeenCalled();
  hand.currentInteractable = { getSceneObject: () => h.targets.get("NavigationMapRobotHit") };
  hand.startPoint = new vec3(0, 10, 0); hand.isTriggering = true; h.input.tick(2, 0.016, 0);
  hand.startPoint = new vec3(3, 10, 0); h.input.tick(2.3, 0.016, 0);
  hand.isTriggering = false; h.input.tick(2.4, 0.016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce();
});

it("reports an active map press before the gesture poll captures it", () => {
  const h = setup(), hand = h.hand(1, "NavigationMapFaceHit"); h.hands.push(hand);
  hand.isTriggering = true;
  expect(h.gesture.active).toBe(false); expect(h.input.isCapturingOrPressed()).toBe(true);
  h.root.isEnabledInHierarchy = false; expect(h.input.isCapturingOrPressed()).toBe(false);
});

it.each([
  ["NavigationMapFaceHit", TargetingMode.Indirect, InteractorTriggerType.Pinch],
  ["NavigationMapCompassHit", TargetingMode.Poke, InteractorTriggerType.Poke],
  ["NavigationMapFollowHit", TargetingMode.Poke, InteractorTriggerType.Poke],
  ["NavigationMapResizeRightHit", TargetingMode.Direct, InteractorTriggerType.Pinch],
  ["NavigationMapRobotHit", TargetingMode.Direct, InteractorTriggerType.Pinch],
] as const)("blocks the attached hand at %s and lets the opposite hand tap the face", (target, mode, trigger) => {
  const h = setup(), attached = h.hand(InteractorInputType.LeftHand, target);
  const other = h.hand(InteractorInputType.RightHand, "NavigationMapFaceHit");
  h.wrist.side = "left"; h.hands.push(attached, other);
  attached.activeTargetingMode = mode; attached.currentTrigger = trigger;
  attached.targetHitPosition = new vec3(0, 0, 0); attached.isTriggering = true;
  expect(h.input.isCapturingOrPressed()).toBe(false);
  h.input.tick(1, .016, 0);
  expect(h.gesture.active).toBe(false);
  other.isTriggering = true; h.input.tick(1.05, .016, 0);
  expect(h.gesture.owner).toBe(String(other.inputType));
  attached.isTriggering = false; other.isTriggering = false; h.input.tick(1.1, .016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce();
  expect(h.gesture.compassEnabled).toBe(true);
  expect(h.gesture.viewport.followingRobot).toBe(true);
});

it("cancels a held map tap when its owner becomes the following wrist", () => {
  const h = setup(), hand = h.hand(InteractorInputType.RightHand, "NavigationMapFaceHit");
  h.hands.push(hand);
  hand.isTriggering = true; h.input.tick(1, .016, 0);
  expect(h.gesture.active).toBe(true);
  h.wrist.side = "right"; h.input.tick(1.05, .016, 0);
  expect(h.gesture.active).toBe(false);
  expect(h.ports.cancelPending).toHaveBeenCalledOnce();
  h.wrist.side = null; h.input.tick(1.1, .016, 0);
  expect(h.gesture.active).toBe(false);
  hand.isTriggering = false; h.input.tick(1.15, .016, 0);
  expect(h.ports.submit).not.toHaveBeenCalled();
  hand.isTriggering = true; h.input.tick(2, .016, 0);
  hand.isTriggering = false; h.input.tick(2.1, .016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce();
});

it("cancels a captured SIK gesture when tracking disappears or the map closes", () => {
  const h = setup(), hand = h.hand(1, "NavigationMapFaceHit"); h.hands.push(hand);
  hand.isTriggering = true; h.input.tick(1, 0.016, 0); h.hands.length = 0; h.input.tick(1.1, 0.016, 0);
  expect(h.ports.cancelPending).toHaveBeenCalledOnce(); expect(h.ports.submit).not.toHaveBeenCalled();
  h.hands.push(hand); h.input.tick(1.2, 0.016, 0); expect(h.gesture.active).toBe(false); h.hands.length = 0;
  h.hands.push(hand); hand.isTriggering = false; h.input.tick(2, 0.016, 0);
  hand.isTriggering = true; h.input.tick(2.1, 0.016, 0); h.root.isEnabledInHierarchy = false; h.input.tick(2.2, 0.016, 0);
  expect(h.ports.cancelPending).toHaveBeenCalledTimes(2); expect(h.ports.submit).not.toHaveBeenCalled();
});

it("transfers a two-hand zoom without emitting a goal on either release", () => {
  const h = setup(), a = h.hand(1, "NavigationMapFaceHit"), b = h.hand(2, "NavigationMapFaceHit");
  a.startPoint = new vec3(-4, 10, 0); b.startPoint = new vec3(4, 10, 0); h.hands.push(a, b);
  a.isTriggering = true; h.input.tick(1, 0.016, 0);
  h.wrist.side = "right";
  b.isTriggering = true; h.input.tick(1.05, 0.016, 0);
  expect(h.gesture.secondOwner).toBeNull();
  h.wrist.side = null; h.input.tick(1.06, 0.016, 0);
  expect(h.gesture.secondOwner).toBeNull();
  b.isTriggering = false; h.input.tick(1.07, 0.016, 0);
  b.isTriggering = true; h.input.tick(1.08, 0.016, 0);
  expect(h.gesture.secondOwner).toBe("2");
  b.startPoint = new vec3(8, 10, 0); h.input.tick(1.1, 0.016, 0);
  expect(h.gesture.viewport.radiusM).toBeLessThan(4);
  a.isTriggering = false; h.input.tick(1.15, 0.016, 0);
  b.isTriggering = false; h.input.tick(1.2, 0.016, 0);
  expect(h.ports.submit).not.toHaveBeenCalled(); expect(h.gesture.active).toBe(false);
});

it("measures two-hand scaling in the fixed dock frame even as the map rotates", () => {
  const h = setup(), a = h.hand(1, "NavigationMapFaceHit"), b = h.hand(2, "NavigationMapFaceHit");
  h.hands.push(a, b);
  const point = vi.spyOn(h.input as any, "point").mockImplementation((hand: any, frame: unknown) =>
    [hand.inputType * (frame === h.root ? 0.02 : 0.04), 0]);
  const beginScale = vi.spyOn(h.gesture, "beginScale"), holdScale = vi.spyOn(h.gesture, "holdScale");
  a.isTriggering = true; h.input.tick(1, 0.016, 0);
  b.isTriggering = true; h.input.tick(1.1, 0.016, 0);
  expect(beginScale).toHaveBeenCalledWith("2", [0.02, 0], [0.04, 0], "face");
  expect(holdScale).toHaveBeenCalledOnce();
  expect(holdScale).toHaveBeenLastCalledWith([0.02, 0], [0.04, 0], 0.016);
  point.mockRestore();
});

it("ignores a ray entering the map from beneath", () => {
  const h = setup(), hand = h.hand(1, "NavigationMapFaceHit");
  hand.startPoint = new vec3(0, -3, 0); hand.direction = new vec3(0, 1, 0); hand.isTriggering = true;
  h.hands.push(hand); h.input.tick(1, 0.016, 0);
  expect(h.gesture.active).toBe(false); expect(h.ports.submit).not.toHaveBeenCalled();
});

it("cancels a SIK trigger cancellation even if it is followed by a release", () => {
  const h = setup(), hand = h.hand(1, "NavigationMapFaceHit"); h.hands.push(hand);
  hand.isTriggering = true; h.input.tick(1, 0.016, 0);
  h.targets.get("NavigationMapFaceHit").cancel({ interactor: { inputType: 1 } });
  hand.isTriggering = false; h.input.tick(1.1, 0.016, 0);
  expect(h.ports.cancelPending).toHaveBeenCalledOnce(); expect(h.ports.submit).not.toHaveBeenCalled();
});

it("does not capture a face hit when the projected ray misses the circular map", () => {
  const h = setup(), hand = h.hand(1, "NavigationMapFaceHit");
  hand.startPoint = new vec3(12, 10, 0); hand.isTriggering = true; h.hands.push(hand);
  h.input.tick(1, 0.016, 0);
  expect(h.gesture.active).toBe(false); expect(h.ports.submit).not.toHaveBeenCalled();
});

it("sends a goal on a short indirect pinch and cancels a held press on close", () => {
  const h = setup(), hand = h.hand(InteractorInputType.LeftHand, "NavigationMapFaceHit");
  hand.currentTrigger = InteractorTriggerType.Pinch;
  hand.activeTargetingMode = TargetingMode.Indirect;
  h.hands.push(hand);
  hand.isTriggering = true; h.input.tick(1, .016, 0);
  hand.isTriggering = false; h.input.tick(1.1, .016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce();
  hand.isTriggering = true; h.input.tick(2, .016, 0);
  h.input.setEnabled(false); h.input.setEnabled(true);
  h.input.tick(2.1, .016, 0);
  hand.isTriggering = false; h.input.tick(2.2, .016, 0);
  expect(h.ports.submit).toHaveBeenCalledOnce();
});
it("toggles compass and follow after finger targeting disappears on withdrawal", () => {
  const h = setup();
  for (const [target, value] of [["NavigationMapCompassHit", () => h.gesture.compassEnabled],
    ["NavigationMapFollowHit", () => h.gesture.viewport.followingRobot]] as const) {
    expect(h.targets.get(target).interactable.targetingMode & TargetingMode.Poke).toBeTruthy();
    const hand = h.hand(InteractorInputType.LeftHand, target);
    h.hands.splice(0, 1, hand);
    hand.targetHitPosition = new vec3(0, 0, 0);
    hand.isTriggering = true; h.input.tick(1, .016, 0);
    hand.targetHitPosition = hand.startPoint = hand.direction = null;
    hand.isTriggering = false; h.input.tick(1.1, .016, 0);
    expect(value()).toBe(false);
  }
  expect(h.ports.submit).not.toHaveBeenCalled();
});

it("uses the pinch midpoint for single and paired rim grips even without a pointing ray", () => {
  const h = setup();
  const tracked = (x: number) => ({
    isTracked: () => true, isFacingCamera: () => true, getPalmPitchAngle: () => 0,
    indexTip: { position: new vec3(x + 1, -3, 0) }, thumbTip: { position: new vec3(x - 1, -3, 0) },
  });
  const point = (left: number, right: number) => {
    setMockHands({ left: tracked(left), right: tracked(right) });
    h.input.tick(1, 0, 0);
  };
  const grip = (id: number, name: string) => ({
    ...h.hand(id, name), currentTrigger: InteractorTriggerType.Pinch,
    activeTargetingMode: TargetingMode.Direct, isTriggering: true, direction: null,
  });
  const right = grip(InteractorInputType.RightHand, "NavigationMapResizeRightHit");
  const left = grip(InteractorInputType.LeftHand, "NavigationMapResizeLeftHit");
  h.hands.push(right);
  point(-12, 12);
  point(-12, 15);
  expect(h.gesture.diameterM).toBeCloseTo(.28);
  h.hands.push(left);
  point(-15, 15);
  point(-18, 18);
  expect(h.gesture.diameterM).toBeCloseTo(.34);
  right.isTriggering = false;
  point(-18, 18);
  point(-31, 18);
  expect(h.gesture.diameterM).toBeCloseTo(.42);
  point(-30, 18);
  expect(h.gesture.diameterM).toBeCloseTo(.40);
  left.isTriggering = false;
  point(-30, 18);
  expect(h.gesture.active).toBe(false);
  expect(h.ports.submit).not.toHaveBeenCalled();
  setMockHands({});
});
