import { beforeEach, describe, expect, it, vi } from "vitest";
import { setMockTime } from "../setup/lens-globals";
import { setMockHand, setMockHands } from "../mocks/HandInputData";
import { SpecsMapGesture } from "../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsMapGesture";
import { WristMenuController } from "../../Assets/Scripts/DimOSSpecsClient/presentation/WristMenuController";

function sceneObject(): SceneObject {
  const position = new vec3();
  let rotation = quat.quatIdentity();
  const object = {
    enabled: true,
    getTransform: () => ({
      getWorldPosition: () => position,
      getWorldRotation: () => rotation,
      setWorldRotation: (next: quat) => { rotation = next; },
      setWorldPosition: (next: vec3) => {
        position.x = next.x;
        position.y = next.y;
        position.z = next.z;
      },
    }),
  };
  return object as unknown as SceneObject;
}

describe("WristMenuController", () => {
  beforeEach(() => {
    setMockTime(0);
    setMockHand(null);
  });

  it("opens again from the same palm pose after an external close", () => {
    setMockHand({
      isTracked: () => true,
      getPalmPitchAngle: () => 45,
      isFacingCamera: () => true,
      handType: "left",
    });
    const panel = sceneObject();
    let shows = 0;
    const controller = new WristMenuController({
      panel,
      anchorRoot: sceneObject(),
      onMenuShow: () => {
        shows += 1;
        panel.enabled = true;
      },
      onMenuHide: () => {
        panel.enabled = false;
      },
    });

    controller.tick(0.016);
    setMockTime(0.29);
    controller.tick(0.016);
    expect(shows).toBe(1);
    expect(panel.enabled).toBe(true);

    controller.closeImmediate();
    expect(panel.enabled).toBe(false);

    setMockTime(0.3);
    controller.tick(0.016);
    expect(shows).toBe(1);
    setMockTime(0.59);
    controller.tick(0.016);
    expect(shows).toBe(2);
    expect(panel.enabled).toBe(true);
  });
  it("summons from the right hand and pins on tracking loss", () => {
    let tracked = true;
    setMockHands({ right: { isTracked: () => tracked, getPalmPitchAngle: () => 45, isFacingCamera: () => true } });
    let hides = 0;
    const controller = new WristMenuController({ panel: sceneObject(), anchorRoot: sceneObject(),
      onMenuShow: () => {}, onMenuHide: () => { hides++; } });
    controller.tick(0.016); setMockTime(0.3); controller.tick(0.016);
    expect(controller.sourceHand()).toBe("right");
    tracked = false; controller.tick(0.016);
    expect(controller.isPinned()).toBe(true); expect(hides).toBe(1);
  });

  it("leaves a grabbed panel pinned after a palm summons it", () => {
    setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => 45, isFacingCamera: () => true } });
    const panel = sceneObject(), anchor = sceneObject();
    const controller = new WristMenuController({ panel, anchorRoot: anchor,
      onMenuShow: () => {}, onMenuHide: () => {} });
    controller.tick(0.016); setMockTime(0.3); controller.tick(0.016);
    controller.pin();
    // Native border grabbing owns the detached world pose.
    panel.getTransform().setWorldPosition(new vec3(9, 8, 7));
    anchor.getTransform().setWorldPosition(new vec3(100, 200, 300));
    controller.tick(0.016);
    expect(panel.getTransform().getWorldPosition()).toEqual(new vec3(9, 8, 7));
  });

  it.each(["left", "right"] as const)("recalls the pinned panel on a fresh %s palm gesture without replaying show", side => {
    const up = { left: true, right: false };
    const wrist = { left: new vec3(10, 0, -50), right: new vec3(20, 0, -60) };
    const makeHand = (hand: "left" | "right") => ({
      isTracked: () => true,
      getPalmPitchAngle: () => up[hand] ? 45 : -80,
      isFacingCamera: () => up[hand],
      wrist: { position: wrist[hand] },
    });
    setMockHands({ left: makeHand("left"), right: makeHand("right") });
    let dragging = false, capturingMap = false;
    const panel = sceneObject(), show = vi.fn(), hide = vi.fn(), recall = vi.fn();
    const controller = new WristMenuController({
      panel, anchorRoot: sceneObject(),
      canRecall: () => !dragging, keepOpen: () => capturingMap,
      onMenuShow: show, onMenuHide: hide, onRecall: recall,
    });
    const tick = (time: number) => { setMockTime(time); controller.tick(0); };
    const other = side === "left" ? "right" : "left";

    tick(0); tick(0.3);
    expect(controller.sourceHand()).toBe("left");
    controller.shiftPlacement(new vec3(0, 0, 7));
    dragging = true;
    controller.pin();
    const pinned = new vec3(9, 8, 7);
    panel.getTransform().setWorldPosition(pinned);
    up.left = false; tick(0.4); tick(0.5);
    expect(controller.isPinned()).toBe(true);

    up[side] = true; tick(1); tick(1.3);
    dragging = false; tick(1.4);
    expect(controller.isPinned()).toBe(true);
    up[side] = false; tick(1.5); tick(1.6);

    capturingMap = true;
    up[side] = true; tick(2); tick(2.3);
    capturingMap = false; tick(2.4);
    expect(controller.isPinned()).toBe(true);
    expect(panel.getTransform().getWorldPosition()).toEqual(pinned);
    expect(hide).toHaveBeenCalledOnce();

    up[side] = false; tick(3); tick(3.1);
    up[side] = true; tick(4); tick(4.3);
    expect(controller.sourceHand()).toBe(side);
    expect(panel.getTransform().getWorldPosition()).toEqual(wrist[side].add(new vec3(0, 25, 0)));
    expect(show).toHaveBeenCalledOnce();
    expect(recall).toHaveBeenCalledOnce();

    up[other] = true; tick(5); tick(5.3);
    up[other] = false; tick(6); tick(6.1);
    expect(controller.sourceHand()).toBe(side);
    expect(hide).toHaveBeenCalledOnce();
    up[side] = false; tick(7); tick(7.1);
    expect(controller.sourceHand()).toBeNull();
    expect(controller.isPinned()).toBe(false);
    expect(hide).toHaveBeenCalledTimes(2);
  });

  it("keeps a grabbed panel pinned when the source palm turns away", () => {
    let facing = true;
    setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => facing ? 45 : -80, isFacingCamera: () => facing } });
    let hides = 0;
    const controller = new WristMenuController({ panel: sceneObject(), anchorRoot: sceneObject(),
      onMenuShow: () => {}, onMenuHide: () => { hides++; } });
    controller.tick(0.016); setMockTime(0.3); controller.tick(0.016); controller.pin();
    facing = false; controller.tick(0.016); setMockTime(0.5); controller.tick(0.016);
    expect(controller.isPinned()).toBe(true); expect(hides).toBe(1);
    controller.closeImmediate(); expect(controller.isPinned()).toBe(false); expect(hides).toBe(2);
  });

});

it.each([15, 30, 60])("smoothly follows only the summoning wrist at %s fps", fps => {
  setMockTime(0);
  const wrist = { x: 0, y: 0, z: -60 };
  setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => 45, isFacingCamera: () => true, wrist: { position: wrist } } });
  const panel = sceneObject();
  const controller = new WristMenuController({ panel, anchorRoot: sceneObject(), onMenuShow() {}, onMenuHide() {} });
  controller.tick(1 / fps); setMockTime(.3); controller.tick(1 / fps);
  wrist.x = 10;
  for (let i = 0; i < fps / 3; i++) controller.tick(1 / fps);
  expect(panel.getTransform().getWorldPosition().x).toBeGreaterThan(9.8);
  expect(panel.getTransform().getWorldPosition().x).toBeLessThan(10);
  expect(panel.getTransform().getWorldPosition().y).toBe(25);
  controller.pin(); wrist.x = 100;
  const pinned = panel.getTransform().getWorldPosition().x;
  controller.tick(1 / fps);
  expect(panel.getTransform().getWorldPosition().x).toBe(pinned);
});

it("freezes the summon offset so head motion only changes its billboard", () => {
  setMockTime(0);
  const nativeLookAt = (quat as any).lookAt;
  (quat as any).lookAt = vi.fn(() => quat.quatIdentity());
  try {
    const wrist = { x: 0, y: 0, z: -60 };
    setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => 45, isFacingCamera: () => true, wrist: { position: wrist } } });
    const panel = sceneObject(), camera = sceneObject();
    const controller = new WristMenuController({ panel, anchorRoot: sceneObject(), cameraObject: camera, onMenuShow() {}, onMenuHide() {} });
    controller.tick(.016); setMockTime(.3); controller.tick(.016);
    expect(panel.getTransform().getWorldPosition()).toEqual(new vec3(0, 25, -93));
    camera.getTransform().setWorldPosition(new vec3(30, 0, 0));
    camera.getTransform().setWorldRotation(new quat(Math.SQRT1_2, 0, Math.SQRT1_2, 0));
    controller.tick(.1);
    expect(panel.getTransform().getWorldPosition()).toEqual(new vec3(0, 25, -93));
    expect((quat as any).lookAt).toHaveBeenCalled();
  } finally { (quat as any).lookAt = nativeLookAt; }
});

it("keeps programmatic alignment review pinned through palm open and close edges", () => {
  setMockTime(0);
  let facing = false;
  setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => facing ? 45 : -80, isFacingCamera: () => facing } });
  const panel = sceneObject(), show = vi.fn(), hide = vi.fn();
  const controller = new WristMenuController({ panel, anchorRoot: sceneObject(), onMenuShow: show, onMenuHide: hide });
  controller.showPinned(); panel.getTransform().setWorldPosition(new vec3(9, 8, 7));
  expect(controller.isPinned()).toBe(true);
  facing = true; controller.tick(.016); setMockTime(.3); controller.tick(.016);
  facing = false; controller.tick(.016); setMockTime(.5); controller.tick(.016);
  expect(panel.getTransform().getWorldPosition()).toEqual(new vec3(9, 8, 7));
  expect(controller.isPinned()).toBe(true); expect(show).toHaveBeenCalledOnce(); expect(hide).toHaveBeenCalledOnce();
  controller.closeImmediate(); expect(controller.isPinned()).toBe(false); expect(hide).toHaveBeenCalledTimes(2);
});


it.each(["left", "right"] as const)("places the wrist panel 33cm toward the %s fingertips while preserving height", side => {
  setMockTime(0);
  const wrist = { x: 4, y: 7, z: -60 }, middle = { x: 14, y: 7, z: -60 };
  setMockHands({ [side]: { isTracked: () => true, getPalmPitchAngle: () => 45, isFacingCamera: () => true,
    wrist: { position: wrist }, middleMidJoint: { position: middle } } });
  const panel = sceneObject();
  const controller = new WristMenuController({ panel, anchorRoot: sceneObject(), onMenuShow() {}, onMenuHide() {} });
  controller.tick(.016); setMockTime(.3); controller.tick(.016);
  expect(controller.sourceHand()).toBe(side);
  expect(panel.getTransform().getWorldPosition()).toEqual(new vec3(37, 32, -60));
  middle.x = wrist.x; // Partial tracking retains the last valid hand direction.
  controller.tick(.1);
  expect(panel.getTransform().getWorldPosition()).toEqual(new vec3(37, 32, -60));
});

it("keeps the wrist panel open during a map capture and closes after release", () => {
  setMockTime(0);
  let facing = true, captured = true, hides = 0;
  setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => facing ? 45 : -80, isFacingCamera: () => facing } });
  const controller = new WristMenuController({ panel: sceneObject(), anchorRoot: sceneObject(), keepOpen: () => captured,
    onMenuShow: () => {}, onMenuHide: () => { hides++; } });
  controller.tick(.016); setMockTime(.3); controller.tick(.016);
  facing = false; controller.tick(.016); setMockTime(.5); controller.tick(.016);
  expect(hides).toBe(1); expect(controller.sourceHand()).toBe("left");
  captured = false; controller.tick(.016);
  expect(hides).toBe(2); expect(controller.sourceHand()).toBeNull();
});

it("retains a map-resize offset while following a summoning wrist", () => {
  setMockTime(0);
  const wrist = { x: 0, y: 0, z: -60 };
  setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => 45, isFacingCamera: () => true, wrist: { position: wrist } } });
  const panel = sceneObject();
  const controller = new WristMenuController({ panel, anchorRoot: sceneObject(), onMenuShow() {}, onMenuHide() {} });
  controller.tick(.016); setMockTime(.3); controller.tick(.016);
  const initial = panel.getTransform().getWorldPosition().z;
  controller.shiftPlacement(new vec3(0, 0, -4));
  for (let i = 0; i < 30; i++) controller.tick(1 / 60);
  expect(panel.getTransform().getWorldPosition().z).toBeCloseTo(initial - 4, 1);
});

it("smoothly follows the wrist every frame during the other hand's map input", () => {
  setMockTime(0);
  const wrist = { x: 0, y: 0, z: -60 };
  const gesture = new SpecsMapGesture({ viewport() {}, submit() {}, cancelPending() {} });
  setMockHands({ left: { isTracked: () => true, getPalmPitchAngle: () => 45, isFacingCamera: () => true, wrist: { position: wrist } } });
  const panel = sceneObject();
  const controller = new WristMenuController({ panel, anchorRoot: sceneObject(), keepOpen: () => gesture.active,
    onMenuShow() {}, onMenuHide() {} });
  controller.tick(.016); setMockTime(.3); controller.tick(.016);
  expect(gesture.begin("right", "face", [0, 0], 0.3, 0)).toBe(true);
  for (let i = 1; i <= 30; i++) {
    const previousX = panel.getTransform().getWorldPosition().x;
    wrist.x = i;
    controller.tick(1 / 60);
    const nextX = panel.getTransform().getWorldPosition().x;
    expect(nextX).toBeGreaterThan(previousX);
    expect(nextX).toBeLessThan(wrist.x);
  }
  expect(gesture.active).toBe(true);
});
