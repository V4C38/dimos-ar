import { describe, expect, it, vi } from "vitest";
import { CollaborationController } from "../../src/replication/CollaborationController";
import { NavigationInteraction } from "../../src/navigation/NavigationInteraction";

import { JoystickNavigationController, sphereVelocity, sphereRayPoint } from "../../src/navigation/NavigationCommands";
import type { ARModuleSessionState } from "../../src/websocket/ARModuleSession";
import type { InteractionState } from "../../src/ClientContracts";
const origin = { position: [1, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number], confidence: 1, ts: 0 };
function fixture() {
  const sent: any[] = [], commands: any[] = [];
  const collaboration = new CollaborationController({ ready: () => true, clientId: () => "local", now: () => 0, send: s => sent.push(JSON.parse(s)) });
  const state: InteractionState = {
    motion_busy: false,
    following_tail: null,
    type: "interaction_state", epoch: "robot", revision: 0, mode: "manual", authority: null, targets: [], active_goal: null };
  collaboration.apply(state);
  const view = { connection: "ready", hasTrackingOrigin: true, nav_goal: null, nav: null,
    capabilities: { navigation: { available: true, nav_goal: { available: true } } } } as unknown as ARModuleSessionState;

  const cancel = vi.fn();
  const nav = new NavigationInteraction({ sendGoal: pose => {
    if (!collaboration.credentials()) throw new Error("No grant"); commands.push(pose);
  }, cancel }, 6, collaboration);
  nav.applyView(view, origin, null, 0);
  return { nav, collaboration, sent, commands, cancel, state, view };
}
describe("navigation replication adapter", () => {
  it("leaves pending and granted arm authority intact when navigation is unavailable or reset", () => {
    const { nav, collaboration, state, sent, view } = fixture();
    expect(collaboration.begin("manipulation_planning", "arm-hand", { position: [0,0,1], orientation: [0,0,0,1] }, { group_id: "arm" })).toBe(true);
    const request = sent[0];
    view.capabilities!.navigation.nav_goal.available = false;
    nav.applyView(view, origin, null, 0); nav.reset();
    expect(collaboration.snapshot("manipulation", "arm").pending).toBe(true);
    expect(sent).toHaveLength(1);
    collaboration.apply({ ...state, revision: 1, authority: { client_id: "local", source_id: "arm-hand", acquisition_id: request.acquisition_id,
      lease_id: "arm-lease", kind: "manipulation_planning", group_id: "arm", held: true, sequence: -1, expires_at: 1 } });
    collaboration.accept({ type: "interaction_result", request_id: request.request_id, epoch: "robot", revision: 1, status: "accepted", code: "acquired", lease_id: "arm-lease" });
    nav.applyView(view, origin, null, 0.1); nav.reset();
    expect(collaboration.snapshot("manipulation", "arm").ownsAuthority).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("cancels a pending joystick acquisition when the stick returns to neutral", () => {
    const { collaboration, sent } = fixture();
    const joystick = new JoystickNavigationController({
      collaboration,
      view: () => ({ connection: "ready", capabilities: { navigation: { nav_joystick: { available: true }, nav_map: { available: false, reason: "Map unavailable" } } } }) as ARModuleSessionState,
      sendText: text => sent.push(JSON.parse(text)),
    });
    joystick.tick(0, { x: 1, y: 0 });
    expect(sent[0].action).toBe("acquire");
    expect(sent.some(packet => packet.type === "nav_joystick_request")).toBe(false);
    joystick.tick(0.01, null);
    expect(sent[sent.length - 1].action).toBe("cancel_acquire");
    expect(collaboration.snapshot().pending).toBe(false);
  });
  it("moves the local target before grant while keeping native motion gated", () => {
    const { nav, commands } = fixture();
    nav.hold(0, { position: [2, 0, 0], blocked: false }, "hand");
    nav.hold(0.1, { position: [3, 0, 0], blocked: false }, "hand");
    expect(nav.snapshot().position[0]).toBe(3); expect(commands).toEqual([]);
  });

  it("does not render an arm target as a navigation marker", () => {
    const { nav, collaboration, state } = fixture();
    collaboration.apply({ ...state, revision: 1, targets: [{ domain: "manipulation", group_id: "arm", position: [8,0,1], orientation: [0,0,0,1], phase: "draft", revision: 1, sequence: 1, sample_ts: 1 }] });
    expect(nav.snapshot().position[0]).toBe(0);
  });

  it("only exposes cancellation for a cancellable goal and allows a peer's manual goal", () => {
    const { nav, collaboration, state, view, cancel } = fixture();
    const goal = { type: "nav_goal" as const, ts: 1, pose: [2, 0, 0, 0] as [number, number, number, number], path_poses: [] };
    const peerAuthority = { client_id: "peer", source_id: "hand", acquisition_id: "peer-acquisition",
      lease_id: "peer-lease", kind: "live" as const, held: true, sequence: 1, expires_at: 2 };
    view.nav = { state: "following_path", outcome: null };
    nav.applyView(view, origin, null, 0);
    expect(nav.snapshot().cancelVisible).toBe(false);
    expect(nav.cancel(0)).toBe(false);

    view.nav_goal = goal;
    collaboration.apply({ ...state, revision: 1, mode: "agent", active_goal: goal });
    nav.applyView(view, origin, null, 0.1);
    expect(nav.snapshot().cancelVisible).toBe(false);
    expect(nav.cancel(0.1)).toBe(false);
    expect(collaboration.begin("live", "hand", undefined, {}, true)).toBe(true);
    expect(nav.snapshot().cancelVisible).toBe(false);
    expect(nav.cancel(0.2)).toBe(false);
    collaboration.cancel(["live"]);

    collaboration.apply({ ...state, revision: 2, motion_busy: true, active_goal: goal });
    expect(nav.snapshot().cancelVisible).toBe(false);
    expect(nav.cancel(0.3)).toBe(false);

    collaboration.apply({ ...state, revision: 3, active_goal: goal,
      authority: { ...peerAuthority, kind: "manipulation_planning", group_id: "arm" } });
    expect(nav.snapshot().activeGoal.cancelVisible).toBe(false);
    expect(nav.cancel(0.4)).toBe(false);
    expect(cancel).not.toHaveBeenCalled();

    collaboration.apply({ ...state, revision: 4, active_goal: goal, authority: peerAuthority });
    expect(nav.snapshot().cancelVisible).toBe(true);
    expect(nav.cancel(0.5)).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

it.each([null, { position: [3, 0, 0] as [number, number, number], blocked: true }])(
  "retires a direct drag released over invalid placement %j",
  placement => {
    const { nav, collaboration, state, sent } = fixture();
    nav.hold(0, { position: [2, 0, 0], blocked: false }, "hand");
    const request = sent[0];
    collaboration.apply({ ...state, revision: 1, authority: {
      client_id: "local", source_id: "hand", acquisition_id: request.acquisition_id,
      lease_id: "nav-lease", kind: "live", held: true, sequence: -1, expires_at: 1,
    } });
    collaboration.accept({ type: "interaction_result", request_id: request.request_id,
      epoch: "robot", revision: 1, status: "accepted", code: "acquired", lease_id: "nav-lease" });
    nav.hold(0.1, { position: [3, 0, 0], blocked: false }, "hand");
    expect(nav.isDragging()).toBe(true);
    nav.release(0.2, placement, "hand");
    expect(sent.at(-1)).toMatchObject({ action: "cancel", lease_id: "nav-lease" });
    expect(nav.isDragging()).toBe(false);
    const count = sent.length;
    collaboration.tick();
    expect(sent).toHaveLength(count);
    collaboration.apply({ ...state, revision: 2 });
    expect(collaboration.begin("manipulation_planning", "arm", undefined, { group_id: "arm" })).toBe(true);
  },
);

it("captures an Agent marker grab through delayed takeover and grants native input only after the lease snapshot", () => {
  const f = fixture();
  f.collaboration.apply({ ...f.state, revision: 1, mode: "agent" });
  f.nav.applyView(f.view, origin, null, 0);
  expect(f.nav.snapshot().blocked).toBe(false);
  f.nav.hold(0, { position: [2,0,0], blocked: false }, "hand");
  const request = f.sent[0]; expect(request.action).toBe("takeover");
  f.view.nav = { state: "resolved", outcome: "failed" };
  f.nav.applyView(f.view, origin, null, 0.05);
  expect(f.nav.flash()).toBeNull();
  f.nav.hold(0.1, { position: [3,0,0], blocked: false }, "hand");
  f.collaboration.apply({ ...f.state, revision: 2, mode: "agent" });
  f.nav.applyView(f.view, origin, null, 0.2);
  expect(f.nav.isDragging()).toBe(true); expect(f.commands).toHaveLength(0);
  f.collaboration.accept({ type: "interaction_result", request_id: request.request_id, epoch: "robot", revision: 3,
    status: "accepted", code: "acquired", lease_id: "lease" });
  f.nav.applyView(f.view, origin, null, 0.3);
  expect(f.nav.isDragging()).toBe(true); expect(f.commands).toHaveLength(0);
  f.view.nav = { state: "idle", outcome: null };
  f.collaboration.apply({ ...f.state, revision: 3, mode: "agent", authority: {
    client_id: "local", source_id: "hand", acquisition_id: request.acquisition_id, lease_id: "lease",
    kind: "live", held: true, expires_at: 2, sequence: -1,
  } });
  f.nav.applyView(f.view, origin, null, 0.4);
  f.nav.hold(0.5, { position: [4,0,0], blocked: false }, "hand");
  expect(f.commands).toHaveLength(1);
  expect(f.collaboration.snapshot().mode).toBe("agent");
  f.nav.release(0.6, { position: [4,0,0], blocked: false }, "hand");
  const release = f.sent.at(-1);
  expect(release).toMatchObject({ action: "release", lease_id: "lease" });
  const goal = { type: "nav_goal" as const, ts: 1, pose: [5, 0, 0, 0] as [number, number, number, number], path_poses: [] };
  f.view.nav_goal = goal;
  f.view.nav = { state: "following_path", outcome: null };
  f.collaboration.apply({ ...f.state, revision: 4, mode: "agent", active_goal: goal, targets: [{
    domain: "navigation", phase: "committed", position: release.position, orientation: release.orientation,
    sequence: release.sequence, revision: 4, sample_ts: 0.6,
  }] });
  f.nav.applyView(f.view, origin, null, 0.7);
  expect(f.nav.snapshot()).toMatchObject({ visible: true, cancelVisible: true, dragging: false });
  expect(f.nav.cancel(0.7)).toBe(true);
  expect(f.cancel).toHaveBeenCalledOnce();
  expect(f.collaboration.snapshot().mode).toBe("agent");
});

it.each(["manual", "agent"] as const)("retires a pending %s drag on release without submitting a goal", mode => {
  const f = fixture(); f.collaboration.apply({ ...f.state, revision: 1, mode });
  f.nav.applyView(f.view, origin, null, 0);
  const initial = f.nav.snapshot().activeGoal;
  f.nav.hold(0, { position: [2,0,0], blocked: false }, "hand");
  f.nav.hold(0.1, { position: [3,0,0], blocked: false }, "hand");
  expect(f.nav.isDragging()).toBe(true);
  const request = f.sent[0];
  f.nav.release(0.2, { position: [3,0,0], blocked: false }, "hand");
  expect(f.sent.at(-1)).toMatchObject({ action: "cancel_acquire", acquisition_id: request.acquisition_id });
  expect(f.nav.snapshot()).toMatchObject({ activeGoal: initial, dragging: false, cancelVisible: false });
  f.collaboration.accept({ type: "interaction_result", request_id: request.request_id, epoch: "robot", revision: 3,
    status: "accepted", code: "acquired", lease_id: "late-lease" });
  expect(f.sent.at(-1)).toMatchObject({ action: "cancel", lease_id: "late-lease" });
  f.collaboration.apply({ ...f.state, revision: 4, mode, authority: {
    client_id: "other", source_id: "other-hand", acquisition_id: "other", lease_id: "human",
    kind: "live", held: true, expires_at: 2, sequence: 0,
  } });
  f.nav.applyView(f.view, origin, null, 0.3);
  const count = f.sent.length;
  expect(f.nav.hold(0.4, { position: [4,0,0], blocked: false }, "hand")).toBe(false);
  expect(f.sent).toHaveLength(count); expect(f.commands).toHaveLength(0);
});

describe("robot indicator joystick", () => {
  it("uses fixed reach, rotated headings and a radial cap without converting vertical input to pitch", () => {
    expect(sphereRayPoint([1, 0, 0], [0, 3, 0], 2)).toEqual([1, 2, 0]);
    const q = Math.SQRT1_2;
    const lateral = sphereVelocity([0, 0, 1], [0.045, 0, 1], [0, 0, q, q]);
    expect(lateral[0]).toBeCloseTo(0);
    expect(lateral[1]).toBeCloseTo(-0.06);
    expect(Math.hypot(...sphereVelocity([0, 0, 0], [10, 10, 0], [0, 0, 0, 1]))).toBeCloseTo(0.12);
    expect(sphereVelocity([0, 0, 0], [0.02, 0, 0], [0, 0, 0, 1])[0]).toBeCloseTo(0.01714);
    expect(sphereVelocity([0, 0, 0], [0, 0, 1], [0, 0, 0, 1])).toEqual([0, 0, 0]);
  });

  function sphereFixture() {
    const { collaboration, sent, view, state } = fixture();
    view.capabilities!.navigation.nav_joystick = { available: true, reason: null };
    const control = new JoystickNavigationController({ collaboration, view: () => view,
      sendText: text => sent.push(JSON.parse(text)) });
    const marker = {
      mode: "localizedOdom", view, origin,
      pose: { position: [1, 2, 0], orientation: [0, 0, 0, 1] },
    } as unknown as Extract<import("../../src/robot/RobotPresentation").RobotMarkerApplyInput, { mode: "localizedOdom" }>;
    control.applyMarker(marker, 0);
    function grant() {
      const request = sent[0];
      const revision = (collaboration.raw()?.revision ?? 0) + 1;
      collaboration.apply({ ...state, mode: collaboration.snapshot().mode, revision, authority: { client_id: "local", source_id: request.source_id,
        acquisition_id: request.acquisition_id, lease_id: "sphere", kind: "joystick", held: true, sequence: -1, expires_at: 1 } });
      collaboration.accept({ type: "interaction_result", request_id: request.request_id, epoch: "robot",
        revision, status: "accepted", code: "acquired", lease_id: "sphere" });
    }
    return { collaboration, control, sent, marker, grant, state };
  }

  it.each(["pending", "granted"])("keeps a %s sphere grab neutral until native navigation retires", phase => {
    const { control, sent, marker, grant } = sphereFixture();
    function link(ready: boolean, status = "online", generation = 1) {
      const state = { robot_link: { status, source_generation: generation, motion_ready: ready,
        reason: ready ? null : "native_retirement_pending" } } as ARModuleSessionState["state"];
      control.applyMarker({ ...marker, view: { ...marker.view, state } }, 0.02);
    }
    link(true);
    expect(control.beginSphere([0, 0, 0])).toBe(true);
    if (phase === "granted") grant();
    link(false);
    if (phase === "pending") grant();
    control.dragSphere(0.5, [0.08, 0, 0]);
    expect(control.sphereWaitingForStop).toBe(true);
    expect(sent).toHaveLength(1);
    link(true);
    control.dragSphere(0.6, [0.08, 0, 0]);
    expect(sent[1]).toMatchObject({ type: "nav_joystick_request", linear: [0.12, 0, 0] });
    link(false);
    expect(control.sphereActive).toBe(false);
    expect(sent[2].action).toBe("release");
    expect(control.beginSphere([0, 0, 0])).toBe(false);
  });

  it.each(["release", "offline", "changed source", "fault"])("retires a waiting sphere on %s", reason => {
    const { control, sent, marker, grant } = sphereFixture();
    const update = (motion_ready: boolean, lost = false) => {
      const state = { robot_link: { status: lost && reason === "offline" ? "offline" : "online",
        source_generation: lost && reason === "changed source" ? 2 : 1, motion_ready,
        reason: lost && reason === "fault" ? "odometry_stale" : "native_retirement_pending" } } as ARModuleSessionState["state"];
      control.applyMarker({ ...marker, view: { ...marker.view, state } }, 0.02);
    };
    update(true);
    control.beginSphere([0, 0, 0]);
    grant();
    update(false);
    if (reason === "release") control.endSphere();
    else update(false, true);
    update(true);
    control.dragSphere(1, [1, 0, 0]);
    expect(sent.map(c => c.action)).toEqual(["acquire", "release"]);
  });

  it.each(["manual", "agent"] as const)("uses the original physical grab and releases without a goal in %s mode", mode => {
    const { control, sent, marker, grant, collaboration, state } = sphereFixture();
    collaboration.apply({ ...state, mode, revision: 1 });
    expect(control.beginSphere([1, 2, 3])).toBe(true);
    expect(sent[0]).toMatchObject({ action: mode === "agent" ? "takeover" : "acquire", kind: "joystick", source_id: "robot-indicator" });
    control.dragSphere(0, [5, 2, 3]);
    grant();
    control.applyMarker({ ...marker, pose: { ...marker.pose, position: [7, 1, 0] } }, 0.12);
    expect(control.sphereScale).toBe(1.2);
    control.dragSphere(1, [1, 2, 3]);
    control.dragSphere(1.1, [1.005, 2, 3]);
    control.tick(1.2, { x: 1, y: 1 });
    expect(collaboration.begin("joystick", "joystick")).toBe(false);
    expect(sent).toHaveLength(1);
    control.dragSphere(2, [1, 3, 3]);
    expect(sent[1]).toMatchObject({ linear: [0, 0.12, 0], angular: [0, 0, 0] });
    control.dragSphere(2.01, [2, 2, 3]);
    control.dragSphere(2.02, [1, 2, 3]);
    expect(sent[2].linear).toEqual([0, 0, 0]);
    expect(control.sphereActive).toBe(true);
    control.endSphere();
    expect(sent[3].action).toBe("release");
    expect(sent[3]).not.toHaveProperty("position");
    expect(collaboration.snapshot().mode).toBe(mode);
    control.tick(3, { x: 1, y: 0 });
    expect(sent).toHaveLength(4);
  });

  it("reverses scale continuously and cancels pending acquisition on tracking loss", () => {
    const { control, sent, marker } = sphereFixture();
    control.hoverSphere(true);
    control.applyMarker(marker, 0.06);
    expect(control.sphereScale).toBeCloseTo(1.1);
    control.hoverSphere(false);
    control.applyMarker(marker, 0.03);
    expect(control.sphereScale).toBeCloseTo(1.03125);
    control.beginSphere([0, 0, 0]);
    control.applyMarker({ mode: "hidden" }, 0.01);
    expect(control.sphereActive).toBe(false);
    expect(sent[1].action).toBe("cancel_acquire");
    expect(control.sphereScale).toBe(1);
  });

  it("retires agent takeover after stop and cannot replay a held drag", () => {
    const { control, collaboration, sent, marker, state } = sphereFixture();
    collaboration.apply({ ...state, revision: 1, mode: "agent" });
    expect(control.beginSphere([0, 0, 0])).toBe(true);
    expect(sent[0].action).toBe("takeover");
    collaboration.cancel();
    control.applyMarker(marker, 0.01);
    control.dragSphere(2, [10, 0, 0]);
    expect(control.sphereActive).toBe(false);
    expect(sent.map(packet => packet.action)).toEqual(["takeover", "cancel_acquire"]);
  });
});
