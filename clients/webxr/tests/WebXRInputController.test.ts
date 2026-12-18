// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import "./fixtures/xrEnvironment";

import * as THREE from "three";
import * as xb from "xrblocks";
import { PanelInputPresenter, WebXRInputController } from "../src/input/WebXRInputController";

function fixture() {
  const client = { manipulation: { end: vi.fn(), interrupt: vi.fn(), action: vi.fn() }, loseInput: vi.fn(), emergencyStop: vi.fn() };
  const controller = new WebXRInputController(client as never, new THREE.Group(), {
    tracking: () => true, session: () => ({ visibilityState: "visible" }) as XRSession,
  });
  const internal = controller as any;
  internal.interaction = { hit: vi.fn(), direct: { cancel() {}, isDirect: () => false }, releaseCaptures() {}, dispose() {} };
  internal.mainMenu = { isEmergencyTarget: () => true, endManipulation() {}, dispose() {}, panel: new THREE.Group() };
  return { controller, internal, client };
}

function mapFixture(direct = false) {
  const f = fixture();
  const hand = (id: number, handedness: XRHandedness) => Object.assign(new THREE.Group(), {
    userData: { id }, inputSource: { hand: {}, handedness } as XRInputSource, visible: true,
  });
  const left = hand(1, "left"), right = hand(2, "right");
  const object = new THREE.Mesh(), point = new THREE.Vector3();
  const map = {
    owns: (target: THREE.Object3D) => target === object, canInteract: () => true,
    isPokeControl: () => false, begin: vi.fn(() => true), beginScale: vi.fn(() => true),
    complete: vi.fn(), abort: vi.fn(), activateControl: vi.fn(), dispose() {},
  };
  Object.assign(f.client, {
    navigation: { marker: { object: new THREE.Group() } },
    robot: { markerCollider: new THREE.Mesh() },
    joystick: { loseInput: vi.fn() },
    ui: { menuOpen: true },
  });
  f.internal.trackingState.session = () => ({ visibilityState: "visible", inputSources: [left.inputSource, right.inputSource] });
  f.internal.mainMenu.isEmergencyTarget = () => false;
  f.internal.mainMenu.ownsTarget = () => false;
  Object.assign(f.internal.interaction.direct, { isDirect: () => direct, capture: vi.fn() });
  f.internal.interaction.capture = vi.fn();
  f.internal.interaction.hit.mockReturnValue({ object, point });
  f.internal.mapRay = () => ({ origin: [0, 1, 0], direction: [0, -1, 0] });
  f.internal.map = map;
  const attach = (source: typeof left) => {
    f.controller.anchor.attach(source.inputSource, point, new THREE.Vector3(0, 1.6, 0), new THREE.Quaternion(), f.internal.mainMenu.panel);
  };
  return { ...f, left, right, object, point, map, attach };
}

it.each([false, true])("blocks the attached hand as primary and secondary map input (direct %s)", direct => {
  const f = mapFixture(direct);
  f.attach(f.left);
  f.controller.onSelectStart({ target: f.left });
  expect(f.map.begin).not.toHaveBeenCalled();
  f.controller.onSelectEnd({ target: f.left });
  f.controller.onSelectStart({ target: f.right });
  expect(f.map.begin).toHaveBeenCalledOnce();
  f.controller.onSelectStart({ target: f.left });
  expect(f.map.beginScale).not.toHaveBeenCalled();

  f.controller.panels.detachAnchor();
  f.controller.onSelectStart({ target: f.left });
  expect(f.map.beginScale).not.toHaveBeenCalled();
  f.controller.onSelectEnd({ target: f.left });
  f.controller.onSelectStart({ target: f.left });
  expect(f.map.beginScale).toHaveBeenCalledOnce();

  f.attach(f.left);
  f.controller.onSelect({ target: f.right });
  f.controller.onSelectEnd({ target: f.left });
  f.controller.onSelectEnd({ target: f.right });
  expect(f.map.abort).toHaveBeenCalledWith(true);
  expect(f.map.complete).not.toHaveBeenCalled();
  expect(f.controller.gestures.navigationMapHold).toBeNull();
  f.controller.dispose();
});

it("cancels a primary map capture before its newly attached wrist can complete it", () => {
  const f = mapFixture();
  f.controller.onSelectStart({ target: f.left });
  expect(f.map.begin).toHaveBeenCalledOnce();
  f.attach(f.left);
  f.controller.onSelect({ target: f.left });
  expect(f.map.complete).not.toHaveBeenCalled();
  expect(f.map.abort).toHaveBeenCalledWith(true);
  expect(f.controller.gestures.owner).toBeNull();
  f.controller.dispose();
});

it("blocks the attached wrist's map pokes and cancels a held control when ownership changes", () => {
  const f = mapFixture();
  f.map.isPokeControl = () => true;
  const contact = { object: f.object, point: f.point, distance: 0 };
  f.attach(f.left);
  f.internal.dispatchTouch(f.left, contact, true, false);
  f.internal.dispatchTouch(f.left, contact, false, false);
  expect(f.map.activateControl).not.toHaveBeenCalled();
  f.internal.dispatchTouch(f.right, contact, true, false);
  expect(f.controller.gestures.mapControlHold).toBe(f.right);
  f.attach(f.right);
  f.internal.dispatchTouch(f.right, contact, false, false);
  expect(f.controller.gestures.mapControlHold).toBeNull();
  expect(f.map.activateControl).not.toHaveBeenCalled();
  f.controller.panels.detachAnchor();
  f.internal.dispatchTouch(f.right, contact, true, false);
  f.internal.dispatchTouch(f.right, contact, false, false);
  expect(f.map.activateControl).toHaveBeenCalledOnce();
  f.controller.dispose();
});

it("smoothly follows the wrist each frame during the other hand's map capture", () => {
  const f = mapFixture();
  f.controller.onSelectStart({ target: f.right });
  const panel = new THREE.Group(), ui = {
    menuOpen: true, setupCompleted: true, snapshot: () => ({ menuOpen: true, setupCompleted: true }),
  };
  const presenter = new PanelInputPresenter(ui as never, () => ({ panel }) as never,
    () => false, () => f.controller.gestures.navigationMapHold !== null);
  const source = { handedness: "left", hand: new Map([["wrist", {}]]) } as unknown as XRInputSource;
  const wrist = new THREE.Vector3(0, 1, -0.5), eye = new THREE.Vector3(0, 1.6, 0), orientation = new THREE.Quaternion();
  const session = { inputSources: [source] } as unknown as XRSession;
  const frame = { getJointPose: () => ({ transform: { position: wrist, orientation } }) } as unknown as XRFrame;
  presenter.menuAnchor.attach(source, wrist, eye, orientation, panel);
  const tick = (dt: number) => presenter.update(session, frame, {} as XRReferenceSpace,
    eye as unknown as DOMPointReadOnly, orientation as unknown as DOMPointReadOnly, dt);
  tick(1);
  expect(panel.position.y).toBeCloseTo(1.09);
  for (let i = 0; i < 30; i++) {
    const previousY = panel.position.y;
    wrist.y += 0.002;
    tick(1 / 60);
    expect(panel.position.y).toBeGreaterThan(previousY);
    expect(panel.position.y).toBeLessThan(wrist.y + 0.09);
    expect(f.controller.gestures.navigationMapHold?.source).toBe(f.right);
  }
  presenter.detachAnchor();
  const pinned = panel.position.clone();
  wrist.y += 0.1;
  tick(1 / 60);
  expect(panel.position).toEqual(pinned);
  f.controller.dispose();
});

it("interrupts another source's capture with one emergency stop on press", () => {
  const f = fixture();
  const left = new THREE.Group(), right = new THREE.Group();
  left.userData.id = 1; right.userData.id = 2;
  f.controller.gestures.authorize(left, {});
  f.controller.gestures.begin({ kind: "navigation", source: left });
  f.internal.interaction.hit.mockReturnValue({ object: new THREE.Mesh(), point: new THREE.Vector3() });
  f.controller.onSelectStart({ target: right });
  expect(f.controller.gestures.owner).toBeNull();
  expect(f.controller.gestures.worldHold).toBeNull();
  expect(f.client.emergencyStop.mock.invocationCallOrder[0]).toBeLessThan(f.client.loseInput.mock.invocationCallOrder[0]);
  f.controller.onSelectEnd({ target: right });
  expect(f.client.emergencyStop).toHaveBeenCalledOnce();
  f.controller.dispose();
});

it("preserves native touch release ordering and retires authorization before a cancelled release", () => {
  const f = fixture();
  const events: string[] = [];
  const source = new THREE.Group(); source.userData.id = 1;
  const contact = { object: new THREE.Mesh(), point: new THREE.Vector3(), distance: 0 };
  f.internal.input = { defaultOnSelectStart: () => events.push("input-start"), defaultOnSelectEnd: () => events.push("input-end"),
    intersectionsForController: { set: () => events.push("contact") } };
  const start = vi.spyOn(xb.core.user, "onSelectStart").mockImplementation(() => { events.push("sdk-start"); });
  const end = vi.spyOn(xb.core.user, "onSelectEnd").mockImplementation(() => { events.push("sdk-end"); });
  vi.spyOn(f.controller, "onSelectStart").mockImplementation(() => { events.push("app-start"); });
  vi.spyOn(f.controller, "onSelectEnd").mockImplementation(() => { events.push("app-end"); });
  try {
    f.internal.dispatchTouch(source, contact, true, false);
    expect(events).toEqual(["input-start", "contact", "sdk-start", "app-start"]);
    events.length = 0;
    f.internal.dispatchTouch(source, contact, false, false);
    expect(events).toEqual(["input-end", "contact", "sdk-start", "sdk-end", "app-end"]);
    f.controller.gestures.authorize(source, contact.object);
    end.mockImplementation(() => { expect(f.controller.gestures.owner).toBeNull(); });
    f.internal.dispatchTouch(source, contact, false, true);
    expect(f.client.loseInput).toHaveBeenCalled();
  } finally { start.mockRestore(); end.mockRestore(); f.controller.dispose(); }
});

it("lets Stop interrupt a different hand capture before dispatching the stop action", () => {
  const f = fixture();
  const left = new THREE.Group(), right = new THREE.Group();
  f.controller.gestures.authorize(left, {});
  f.internal.mainMenu.isEmergencyTarget = () => false;
  f.internal.canInteract = () => true;
  const stop = new THREE.Mesh(); stop.userData.manipulationAction = "stop";
  f.internal.interaction.hit.mockReturnValue({object: stop, point: new THREE.Vector3()});
  f.controller.onSelectStart({target: right});
  expect(f.controller.gestures.owner).toBeNull();
  expect(f.client.manipulation.interrupt).not.toHaveBeenCalled();
  expect(f.client.manipulation.action).toHaveBeenCalledWith("stop");
  expect(f.client.emergencyStop).not.toHaveBeenCalled();
  f.controller.dispose();
});

it("lets the other hand toggle the gripper without ending the owner's drag", () => {
  const f = fixture();
  f.internal.mainMenu.isEmergencyTarget = () => false;
  const owner = new THREE.Group(), other = new THREE.Group();
  owner.userData.id = 1; other.userData.id = 2;
  (other as any).inputSource = { hand: {}, handedness: "left" };
  f.controller.gestures.authorize(owner, {}); f.controller.gestures.begin({ kind: "arm", source: owner });
  f.internal.canInteract = () => true;
  const button = new THREE.Mesh(); button.userData.manipulationAction = "gripper";
  f.internal.interaction.hit.mockReturnValue({ object: button, point: new THREE.Vector3() });
  (f.client.manipulation as any).action = vi.fn();
  f.controller.onSelectStart({ target: other });
  f.controller.onSelectStart({ target: other });
  expect((f.client.manipulation as any).action).toHaveBeenCalledOnce();
  expect((f.client.manipulation as any).action).toHaveBeenCalledWith("gripper");
  f.controller.onSelectEnd({ target: other });
  expect(f.controller.gestures.owner).toBe(owner);
  expect(f.controller.gestures.manipulationHold).toBe(owner);
  expect(f.client.manipulation.end).not.toHaveBeenCalled();
  f.controller.dispose();
});

it("retires semantic capture on suspend without suspending domain owners twice", () => {
  const f = fixture();
  const owner = new THREE.Group();
  f.controller.gestures.authorize(owner, {});
  f.controller.gestures.begin({ kind: "navigation", source: owner });
  f.controller.gestures.finish("suspend", { releaseMechanisms: vi.fn(), notifyDomain: f.client.loseInput });
  expect(f.controller.gestures.owner).toBeNull();
  expect(f.controller.holdingWorld).toBeNull();
  expect(f.client.loseInput).not.toHaveBeenCalled();
  f.controller.dispose();
});

it("does not replay a held press after losing its source", () => {
  const f = fixture();
  expect(f.controller.gestures.observePress("left", true)).toBe(true);
  f.controller.gestures.finish("source-lost", { releaseMechanisms: vi.fn(), notifyDomain: f.client.loseInput });
  expect(f.controller.gestures.observePress("left", true)).toBe(false);
  f.controller.gestures.observePress("left", false);
  expect(f.controller.gestures.observePress("left", true)).toBe(true);
  f.controller.dispose();
});

it("rejects starting a semantic gesture for another input owner's authorization", () => {
  const f = fixture();
  const owner = new THREE.Group(), other = new THREE.Group();
  f.controller.gestures.authorize(owner, {});
  expect(f.controller.gestures.begin({ kind: "navigation", source: other })).toBe(false);
  expect(f.controller.holdingWorld).toBeNull();
  expect(f.controller.gestures.owner).toBe(owner);
  f.controller.dispose();
});

it("disposes safely before SDK initialization and releases resources only once", () => {
  const client = { loseInput: vi.fn(), speech: { setAudioEnabled: vi.fn() } };
  const controller = new WebXRInputController(client as never, new THREE.Group(), {
    tracking: () => false, session: () => null,
  });

  expect(() => { controller.dispose(); controller.dispose(); }).not.toThrow();
  expect(client.loseInput).toHaveBeenCalledOnce();

});

it("restores SDK hooks after initialization fails and keeps teardown idempotent", () => {
  const originalRaycast = vi.fn();
  const input = { performRaycastOnScene: originalRaycast, raycaster: new THREE.Raycaster() };
  const client = { loseInput: vi.fn(), speech: { setAudioEnabled: vi.fn() } };
  const controller = new WebXRInputController(client as never, {
    add: () => { throw new Error("scene unavailable"); },
  } as never, { tracking: () => false, session: () => null });

  expect(() => controller.init({ input: input as never })).toThrow("scene unavailable");
  expect(input.performRaycastOnScene).not.toBe(originalRaycast);
  expect(() => { controller.dispose(); controller.dispose(); }).not.toThrow();
  expect(input.performRaycastOnScene).toBe(originalRaycast);
  expect(client.loseInput).toHaveBeenCalledOnce();

});

it("admits an Agent-mode marker takeover while keeping floor placement and arm controls disabled", () => {
  const f = fixture(), client = f.client as any;
  const source = new THREE.Group(); source.userData.id = 1;
  const marker = new THREE.Group(), sphere = new THREE.Mesh(); marker.add(sphere);
  client.controlsEnabled = () => false;
  client.navigationControlsEnabled = () => false;
  client.navigationMarkerEnabled = () => true;
  client.originStore = { hasTrackingOrigin: true };
  client.navigation = { interaction: { beginGesture: vi.fn() }, marker: { object: marker } };
  client.robot = { ownsTarget: () => false, floorWorldY: () => 0 };
  client.ui = { setupCompleted: true, snapshot: () => ({ robotSelectable: true }) };
  client.manipulation.owns = () => false;
  client.isRobotSelected = () => true;
  client.holdNavigation = vi.fn();
  f.internal.mainMenu = { ownsTarget: () => false, isEmergencyTarget: () => false, endManipulation() {}, dispose() {}, panel: new THREE.Group() };
  f.internal.interaction.capture = vi.fn(); f.internal.interaction.direct.capture = vi.fn();
  f.internal.interaction.hit.mockReturnValue({ object: sphere, point: new THREE.Vector3(0,0,-1) });
  f.internal.gestureRay = () => ({ origin: [0,0,0], direction: [0,0,-1] });
  f.internal.navigationFloorPlanes = () => [];
  expect(f.internal.canInteract(source, sphere, new THREE.Vector3(0,0,-1))).toBe(true);

  expect(f.internal.canInteract(source, new THREE.Mesh(), new THREE.Vector3(0,0,-1))).toBe(false);
  f.controller.onSelectStart({ target: source });
  expect(f.controller.gestures.worldHold).toBe(source);
  f.controller.onSelectStart({ target: source });
  expect(client.navigation.interaction.beginGesture).toHaveBeenCalledOnce();
  expect(client.navigation.interaction.beginGesture.mock.calls[0][0]).toBe(client.holdNavigation.mock.calls[0][3]);
  expect(client.holdNavigation).toHaveBeenCalledWith([0,0,0], [0,0,-1], [], expect.any(String));
  client.navigationMarkerEnabled = () => false;
  expect(f.internal.canInteract(source, sphere, new THREE.Vector3(0,0,-1))).toBe(false);
  f.controller.dispose();
});

it("opens goal Cancel independently of world drag eligibility", () => {
  const f = fixture(), client = f.client as any;
  const source = new THREE.Group(), marker = new THREE.Group(), cancel = new THREE.Mesh();
  marker.add(cancel);
  client.controlsEnabled = () => false;
  client.navigationMarkerEnabled = () => false;
  client.originStore = { hasTrackingOrigin: true };
  client.navigation = { marker: { object: marker, cancelObject: cancel, cancelVisible: () => true } };
  client.robot = { ownsTarget: () => false, floorWorldY: () => 0 };
  client.cancelNavigation = vi.fn();
  client.manipulation.owns = () => false;
  f.internal.mainMenu.isEmergencyTarget = () => false;
  f.internal.mainMenu.ownsTarget = () => false;
  cancel.userData.rayDisabled = true;
  const point = new THREE.Vector3(0, 0, -1);
  expect(f.internal.canInteract(source, cancel, point)).toBe(false);
  cancel.userData.rayDisabled = false;
  expect(f.internal.canInteract(source, cancel, point)).toBe(true);
  f.internal.interaction.capture = vi.fn();
  f.internal.interaction.direct.capture = vi.fn();
  f.internal.interaction.hit.mockReturnValue({ object: cancel, point });
  f.controller.onSelectStart({ target: source });
  expect(client.cancelNavigation).toHaveBeenCalledOnce();
  f.controller.dispose();
});

it.each([false, true])("uses physical hand translation for the odometry sphere (direct %s)", direct => {
  const f = mapFixture(direct);
  const markerCollider = new THREE.Mesh();
  const beginSphere = vi.fn(() => true);
  const toggleRobotSelection = vi.fn();
  const hit = new THREE.Vector3(0, 1, -2);
  f.left.position.set(0, 1, 0);
  const wrist = new THREE.Group();
  wrist.position.set(0, 1, -0.3);
  f.internal.input = { hands: { 1: { visible: true, joints: { wrist } } } };
  Object.assign(f.client, {
    robot: { markerCollider, floorWorldY: () => 0, ownsTarget: () => true, hideRelocalize: vi.fn() },
    joystick: { sphereAvailable: true, beginSphere },
    navigationMarkerEnabled: () => false, toggleRobotSelection,
  });
  Object.assign(f.client.manipulation, { owns: () => false });
  f.internal.interaction.hit.mockReturnValue({ object: markerCollider, point: hit });
  f.internal.interaction.captureSphere = vi.fn();
  f.internal.detectedSurfaces = [];
  f.controller.onSelectStart({ target: f.left });
  expect(beginSphere).not.toHaveBeenCalled();
  expect(f.internal.gestures.sphereHold.pending).toBe(true);
  expect(f.internal.spherePoint(f.left, null)).toEqual([0.3, 0, 1]);
  expect(toggleRobotSelection).not.toHaveBeenCalled();
  if (!direct) expect(f.internal.interaction.captureSphere).toHaveBeenCalledWith(f.left, markerCollider);
  markerCollider.position.set(1, 2, 3);
  expect(f.internal.gestures.sphereHold.reach).toBeNull();
  wrist.position.x += 0.04;
  expect(f.internal.spherePoint(f.left, null)).toEqual([0.3, -0.04, 1]);
  wrist.visible = false;
  expect(f.internal.spherePoint(f.left, null)).toBeNull();
  f.controller.onSelectEnd({ target: f.right });
  expect(f.client.loseInput).not.toHaveBeenCalled();
  f.controller.onSelectEnd({ target: f.left });
  expect(f.client.loseInput).toHaveBeenCalledWith(true);
  expect(f.internal.gestures.sphereHold).toBeNull();
});

it("samples an indirect controller at a fixed reach along the raw ray", () => {
  const f = mapFixture();
  const source = Object.assign(f.left, { inputSource: { handedness: "left" } });
  f.internal.interaction.ray = vi.fn(() => ({ origin: [0, 1, 0], direction: [0, 0, -1] }));
  f.internal.interaction.smoothedRay = vi.fn(() => ({ origin: [0, 1, 0], direction: [1, 0, 0] }));
  expect(f.internal.spherePoint(source, 2)).toEqual([2, 0, 1]);
  expect(f.internal.interaction.smoothedRay).not.toHaveBeenCalled();
});
