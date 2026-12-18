import { immediateAuthority } from "../../../core/tests/support/ImmediateAuthority";
import { JoystickNavigationController } from "DimOSARClient.lspkg/Scripts/DimOSARClient/navigation/NavigationCommands";
import { setMockCursor } from "../mocks/CursorControllerProvider";
import { setMockHand } from "../mocks/HandInputData";
import { InteractorInputType, TargetingMode } from "../mocks/Interactor";
import { beforeEach, expect, it, vi } from "vitest";
import { setMockInteractors } from "../mocks/InteractionManager";
import { SpecsNavigationInput } from "../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsNavigationController";

const body = {} as SceneObject, marker = {} as SceneObject, cancel = {} as SceneObject;
function harness(target: SceneObject) {
  const navigation = { ownsMarkerTarget: (o: SceneObject) => o === marker,
    isMarkerAttachedToRobot: vi.fn(() => true),
    setHovered: vi.fn(), beginGesture: vi.fn(), hold: vi.fn(), release: vi.fn(), cancelSource: vi.fn(), cancelDrag: vi.fn() };
  const robot = { ownsTarget: (o: SceneObject) => o === body, setHovered: vi.fn() };
  const hand = { inputType: 1, startPoint: new vec3(), direction: new vec3(0, 0, -1),
    isActive: () => true, isTriggering: false, currentInteractable: { getSceneObject: () => target } };
  setMockInteractors([hand]);
  return { adapter: new SpecsNavigationInput(navigation, robot), navigation, robot, hand };
}
beforeEach(() => { (globalThis as any).deviceInfoSystem = { isEditor: () => false }; setMockInteractors([]); setMockHand(null); });
it("links attached marker hover to an active hand targeting the robot body", () => {
  const h = harness(body); h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);
  expect(h.navigation.setHovered).toHaveBeenLastCalledWith(true);
});
it("highlights the robot alongside its attached hovered marker", () => {
  const h = harness(marker); h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);
  expect(h.navigation.setHovered).toHaveBeenLastCalledWith(true);
});

it("keeps detached marker hover independent of the robot bounds", () => {
  const h = harness(marker); h.navigation.isMarkerAttachedToRobot.mockReturnValue(false); h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(false);
  expect(h.navigation.setHovered).toHaveBeenLastCalledWith(true);
  h.hand.currentInteractable.getSceneObject = () => body; h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);
  expect(h.navigation.setHovered).toHaveBeenLastCalledWith(false);
});

it("breaks the hover link on detachment without requiring a new hover event", () => {
  const h = harness(marker); h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);
  h.navigation.isMarkerAttachedToRobot.mockReturnValue(false); h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(false);
  expect(h.navigation.setHovered).toHaveBeenLastCalledWith(true);
});
it("excludes Cancel and clears hover when hands are lost", () => {
  const h = harness(body); h.adapter.tick();
  h.hand.currentInteractable.getSceneObject = () => cancel; h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(false);
  setMockInteractors([]); h.adapter.tick();
  expect(h.navigation.setHovered).toHaveBeenLastCalledWith(false);
});
it("keeps robot hover available in Agent mode while navigation is disabled", () => {
  const h = harness(body); h.adapter.tick(false, true);
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);

});

it("retains hover while either active hand still targets the robot", () => {
  const h = harness(body);
  setMockInteractors([h.hand, { ...h.hand, inputType: 2, currentInteractable: { getSceneObject: () => cancel } }]);
  h.adapter.tick(); expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);
  h.adapter.reset(); expect(h.robot.setHovered).toHaveBeenLastCalledWith(false);
});

it("cancels a marker drag on UI occlusion and waits for release after an interrupted hold", () => {
  const h = harness(marker);
  h.adapter.tick(); h.hand.isTriggering = true; h.adapter.tick();
  h.hand.currentInteractable.getSceneObject = () => cancel;
  h.adapter.tick();
  expect(h.navigation.cancelSource).toHaveBeenCalledWith("1");

  const holds = h.navigation.hold.mock.calls.length;
  h.hand.currentInteractable.getSceneObject = () => marker;
  h.adapter.tick(); expect(h.navigation.hold).toHaveBeenCalledTimes(holds);
  h.hand.isTriggering = false; h.adapter.tick();
  h.hand.isTriggering = true; h.adapter.tick();
  expect(h.navigation.hold).toHaveBeenCalledTimes(holds + 1);
  expect(h.navigation.beginGesture.mock.calls).toEqual([["1"], ["1"]]);
});

it("retires a lost hand without cancelling the other hand", () => {
  const h = harness(marker);
  const other = { ...h.hand, inputType: 2 };
  setMockInteractors([h.hand, other]); h.adapter.tick();
  h.hand.isTriggering = true; h.adapter.tick();
  setMockInteractors([other]); h.adapter.tick();
  expect(h.navigation.cancelSource).toHaveBeenLastCalledWith("1");
  expect(h.navigation.cancelDrag).not.toHaveBeenCalled();

  const holds = h.navigation.hold.mock.calls.length;
  setMockInteractors([h.hand, other]); h.adapter.tick();
  expect(h.navigation.hold).toHaveBeenCalledTimes(holds);
});

it("requires release after navigation is disabled during a hold", () => {
  const h = harness(marker);
  h.hand.isTriggering = true; h.adapter.tick();
  h.adapter.tick(false);
  const holds = h.navigation.hold.mock.calls.length;
  h.adapter.tick(true);
  expect(h.navigation.hold).toHaveBeenCalledTimes(holds);
  expect(h.navigation.setHovered).toHaveBeenLastCalledWith(false);
  h.hand.isTriggering = false; h.adapter.tick();
  h.hand.isTriggering = true; h.adapter.tick();
  expect(h.navigation.hold).toHaveBeenCalledTimes(holds + 1);
});

it("does not hover a robot through a gesture captured by another object", () => {
  const h = harness(cancel);
  h.hand.isTriggering = true; h.adapter.tick();
  h.hand.currentInteractable.getSceneObject = () => body;
  h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(false);
  h.hand.isTriggering = false; h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);
});

it("keeps a captured marker drag responsive as the ray crosses the robot box", () => {
  const h = harness(marker);
  h.hand.isTriggering = true; h.adapter.tick();
  h.hand.currentInteractable.getSceneObject = () => body;
  for (let i = 0; i < 12; i++) h.adapter.tick();
  expect(h.navigation.hold).toHaveBeenCalledTimes(13);
  expect(h.navigation.beginGesture).toHaveBeenCalledOnce();
  expect(h.navigation.hold).toHaveBeenLastCalledWith("1", h.hand.startPoint, h.hand.direction);
  expect(h.navigation.cancelSource).not.toHaveBeenCalled();

  h.hand.isTriggering = false; h.adapter.tick();
  expect(h.navigation.release).toHaveBeenCalledOnce();

});

it("preserves robot hover throughout a selection press and release", () => {
  const h = harness(body);
  h.adapter.tick(); h.hand.isTriggering = true;
  for (let i = 0; i < 20; i++) {
    h.adapter.tick();
    expect(h.robot.setHovered).toHaveBeenLastCalledWith(true);
  }
  h.hand.isTriggering = false; h.adapter.tick();
  expect(h.robot.setHovered.mock.calls.every(([value]) => value === true)).toBe(true);
  expect(h.navigation.hold).not.toHaveBeenCalled();
  expect(h.navigation.release).not.toHaveBeenCalled();
});

it("does not preserve robot hover after its captured press moves onto UI", () => {
  const h = harness(body);
  h.hand.isTriggering = true; h.adapter.tick();
  h.hand.currentInteractable.getSceneObject = () => cancel; h.adapter.tick();
  expect(h.robot.setHovered).toHaveBeenLastCalledWith(false);
});

it("releases a marker gesture on trigger release", () => {
  const h = harness(marker);
  h.hand.isTriggering = true; h.adapter.tick();
  h.hand.isTriggering = false; h.adapter.tick();
  expect(h.navigation.release).toHaveBeenCalledOnce();

});

it("ignores floor presses even when the held ray later crosses the marker", () => {
  const h = harness(marker);
  const target = h.hand.currentInteractable;
  Object.assign(h.hand, { currentInteractable: null, isTriggering: true });
  h.adapter.tick();
  h.hand.currentInteractable = target;
  h.adapter.tick();
  h.hand.isTriggering = false;
  h.adapter.tick();
  expect(h.navigation.hold).not.toHaveBeenCalled();
  expect(h.navigation.release).not.toHaveBeenCalled();
});

function sphereFixture() {
  const position = new vec3(0, 0, -100);
  const sphere = { getTransform: () => ({ getWorldPosition: () => position }) } as SceneObject;
  const h = harness(sphere);
  const hand = Object.assign(h.hand, {
    targetHitPosition: new vec3(0, 0, -100), isTracking: () => true, activeTargetingMode: TargetingMode.Indirect,
  });
  const cursor = { cursorPosition: null as vec3 | null };
  setMockCursor(hand, cursor);
  const rawHand = { isTracked: () => true, isFacingCamera: () => false, getPalmPitchAngle: () => 0,
    wrist: { position: new vec3() }, indexTip: { position: new vec3(1, 0, 0) }, thumbTip: { position: new vec3(-1, 0, 0) } };
  setMockHand(rawHand);
  const robot = { ...h.robot, ownsSphere: (o: SceneObject) => o === sphere, setSphereControl: vi.fn() };
  const view: any = { connection: "ready", hasTrackingOrigin: true, state: null,
    capabilities: { navigation: { available: true, nav_joystick: { available: true } } } };
  const input: any = { mode: "localizedOdom", view,
    pose: { position: [1, 0, 0], orientation: [0, 0, 0, 1] },
    origin: { position: [0, 0, 0], orientation: [0, 0, 0, 1], tracking_reference_id: "head", odom_reference_id: "odom" },
  };
  const authority = immediateAuthority();
  const sendText = vi.fn();
  const joystick = new JoystickNavigationController({ view: () => view, sendText, collaboration: authority.collaboration });
  const drag = vi.spyOn(joystick, "dragSphere");
  const adapter = new SpecsNavigationInput(h.navigation, robot, undefined, joystick);
  const tick = () => adapter.tick(true, true, { ...input }, 0.06);
  return { ...h, adapter, hand, rawHand, robot, cursor, position, input, authority, sendText, drag, joystick, tick };
}

it("keeps the laser on the moving robot while the initial ray remains neutral and exclusive", () => {
  const h = sphereFixture();
  h.tick(); h.tick(); h.tick();
  expect(h.joystick.sphereScale).toBeCloseTo(1.2);
  h.hand.isTriggering = true; h.tick();
  expect(h.authority.state.authority?.kind).toBe("joystick");
  h.position.x = 50;
  h.input.pose.position[1] = -0.5;
  h.hand.currentInteractable.getSceneObject = () => body;
  setMockInteractors([h.hand, { ...h.hand, inputType: 2, currentInteractable: { getSceneObject: () => marker } }]);
  h.tick();
  expect(h.adapter.spherePointer()?.point).toEqual(new vec3(50, 0, -100));
  expect(h.cursor.cursorPosition).toEqual(h.position);
  expect(h.sendText).not.toHaveBeenCalled();
  expect(h.navigation.hold).not.toHaveBeenCalled();
  h.hand.startPoint = new vec3(10, 5, -10);
  h.hand.direction = new vec3(1, 0, 0);
  h.tick();
  expect(h.sendText).not.toHaveBeenCalled();
  h.rawHand.indexTip.position = new vec3(3, 5, -2);
  h.rawHand.thumbTip.position = new vec3(1, 5, -2);
  h.tick();
  expect(h.sendText).not.toHaveBeenCalled();
  h.rawHand.wrist.position = new vec3(2, 5, -2);
  h.tick();
  expect(h.drag).toHaveBeenLastCalledWith(expect.any(Number), [0.02, -0.02, 0.05]);
  const command = JSON.parse(h.sendText.mock.calls[0][0]);
  expect(command.linear[0]).toBeGreaterThan(0);
  expect(command.linear[1]).toBeLessThan(0);
  h.hand.isTriggering = false; h.tick();
  expect(h.authority.state.authority).toBeNull();
  expect(h.cursor.cursorPosition).toBeNull();
  expect(h.adapter.spherePointer()).toBeNull();
  expect(h.navigation.release).not.toHaveBeenCalled();
});

it("keeps a held wrist offset through the native stop without sending early motion", () => {
  const h = sphereFixture();
  const link = { status: "online", source_generation: 1, motion_ready: true, reason: null as string | null };
  h.input.view.state = { robot_link: link };
  h.hand.isTriggering = true; h.tick();
  h.rawHand.wrist.position = new vec3(8, 0, 0);
  h.input.view.state = { robot_link: { ...link, motion_ready: false, reason: "native_retirement_pending" } };
  h.adapter.tick(false, true, h.input, 0.06);
  expect(h.adapter.sphereCaptured).toBe(true);
  expect(h.sendText).not.toHaveBeenCalled();
  h.input.view.state = { robot_link: link };
  h.tick();
  const { linear } = JSON.parse(h.sendText.mock.calls[0][0]);
  expect(linear[0]).toBeCloseTo(0);
  expect(linear[1]).toBeCloseTo(-0.12);
});

it.each(["reset", "lost", "missing", "pose-lost", "stop", "rebase"])("requires a fresh pinch after %s", reason => {
  const h = sphereFixture();
  h.hand.isTriggering = true; h.tick();
  expect(h.adapter.sphereCaptured).toBe(true);
  if (reason === "reset") h.adapter.reset();
  if (reason === "lost") h.hand.isTracking = () => false;
  if (reason === "missing") setMockInteractors([]);
  if (reason === "pose-lost") h.rawHand.isTracked = () => false;
  if (reason === "stop") h.input.view.state = { safety: { stopped: true } };
  if (reason === "rebase") h.input.origin = { ...h.input.origin, tracking_reference_id: "new" };
  h.tick();
  expect(h.adapter.sphereCaptured).toBe(false);
  h.hand.isTracking = () => true;
  h.rawHand.isTracked = () => true;
  setMockInteractors([h.hand]);
  h.input.view.state = null;
  h.tick();
  expect(h.adapter.sphereCaptured).toBe(false);
  h.hand.isTriggering = false; h.tick();
  h.hand.isTriggering = true; h.tick();
  expect(h.adapter.sphereCaptured).toBe(true);
});

it("measures editor mouse drag at the initial reach after the ray no longer intersects", () => {
  const h = sphereFixture();
  h.hand.inputType = InteractorInputType.Mouse;
  h.hand.isTriggering = true; h.tick();
  h.hand.direction = new vec3(-3, 0, -4);
  Object.assign(h.hand, { currentInteractable: null, targetHitPosition: null });
  h.tick();
  const point = h.drag.mock.calls[0][1];
  expect(point[0]).toBeCloseTo(0.8);
  expect(point[1]).toBeCloseTo(0.6);
  expect(point[2]).toBeCloseTo(0);
  expect(h.adapter.sphereCaptured).toBe(true);
});

it("uses direct pinch displacement without projecting a far-field laser or responding to poke", () => {
  const h = sphereFixture();
  h.hand.activeTargetingMode = TargetingMode.Poke;
  h.hand.isTriggering = true; h.tick();
  expect(h.adapter.sphereCaptured).toBe(false);
  h.hand.isTriggering = false; h.tick();
  h.hand.activeTargetingMode = TargetingMode.Direct;
  h.hand.isTriggering = true; h.tick();
  h.hand.direction = new vec3(-3, 0, -4);
  h.rawHand.wrist.position = new vec3(0, 7, 0); h.tick();
  expect(h.drag).toHaveBeenLastCalledWith(expect.any(Number), [0, 0, 0.07]);
  expect(h.adapter.spherePointer()).toBeNull();
});
