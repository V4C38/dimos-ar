import { immediateAuthority } from "./support/ImmediateAuthority";
import { expect, it, vi } from "vitest";
import { NavigationInteraction, NAV_FEEDBACK_ANIMATION_S, NAV_FEEDBACK_TIMING } from "../src/navigation/NavigationInteraction";

import type { ARModuleSessionState } from "../src/websocket/ARModuleSession";

function fixture() {
  const view = { connection: "ready", hasTrackingOrigin: true, capabilities: { navigation: { available: true, nav_goal: { available: true } }, estop: { available: true } }, nav: null, nav_goal: null } as unknown as ARModuleSessionState;
  const commands = { sendGoal: vi.fn(), cancel: vi.fn() };
  const origin = { position: [0, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number], confidence: 1, ts: 0 };
  let core: NavigationInteraction;
  let newestGoal: ARModuleSessionState["nav_goal"] = null;
  const authority = immediateAuthority({ onCommit: pose => commands.sendGoal({ position: pose.position, orientation: pose.orientation }),
    onState: state => {
      view.interaction = state;
      if (state.active_goal !== newestGoal) {
        newestGoal = state.active_goal; view.nav_goal = state.active_goal;
        if (core) core.applyView(view, origin, null, 0);
      }
    } });
  core = new NavigationInteraction(commands, 6, authority.collaboration);
  core.applyView(view, origin, { position: [0, 0, 0], orientation: [0, 0, 0, 1] }, 0);
  const point = (x = 2, y = 0) => ({ position: [x, y, 0] as [number, number, number], blocked: false });
  return { core, commands, point, view, origin, authority };
}

it.each(["cancelled", "succeeded", "failed"] as const)("resolves a shared pending goal as %s before native following telemetry arrives", outcome => {
  const f = fixture();
  const accepted = { type: "nav_goal" as const, pose: [2,0,0,0] as [number,number,number,number], path_poses: [], ts: 1 };
  f.view.nav = { state: "idle", outcome: null };
  f.view.nav_goal = accepted;
  f.view.interaction = {
    targets: [],
    motion_busy: false,
    following_tail: null,
    type: "interaction_state", epoch: "robot", revision: 1, mode: "manual", authority: null, target: null, active_goal: accepted };
  f.core.applyView(f.view, f.origin, { position: [0,0,0], orientation: [0,0,0,1] }, 1);
  expect(f.core.snapshot().goalActive).toBe(true);
  f.view.interaction = { ...f.view.interaction, revision: 2, active_goal: null };
  f.view.nav_goal = null;
  f.core.applyView(f.view, f.origin, null, 1.1);
  expect(f.core.flash()).toBeNull();
  f.view.nav = outcome === "cancelled" ? { state: "idle", outcome: null } : { state: "resolved", outcome };
  f.core.applyView(f.view, f.origin, { position: [0,0,0], orientation: [0,0,0,1] }, 1.2);
  expect(f.core.flash()).toBe(outcome); expect(f.core.snapshot().goalActive).toBe(false);
  expect(f.core.snapshot().position[0]).toBe(2);
  f.core.tick(2, 1);
  expect(f.core.snapshot().attachedToRobot).toBe(true);
});

it.each(["cancelled", "succeeded", "failed"] as const)("handles idle-before-clear ordering with final %s priority", outcome => {
  const f = fixture();
  const accepted = { type: "nav_goal" as const, pose: [2,0,0,0] as [number,number,number,number], path_poses: [], ts: 1 };
  f.view.nav = { state: "idle", outcome: null }; f.view.nav_goal = accepted;
  f.view.interaction = {
    targets: [],
    motion_busy: false,
    following_tail: null,
    type: "interaction_state", epoch: "robot", revision: 1, mode: "manual", authority: null, target: null, active_goal: accepted };
  f.core.applyView(f.view, f.origin, null, 1);
  f.view.nav = { state: "idle", outcome: null };
  f.core.applyView(f.view, f.origin, null, 1.1);
  expect(f.core.flash()).toBeNull();
  f.view.nav_goal = null; f.view.interaction = { ...f.view.interaction, revision: 2, active_goal: null };
  f.core.applyView(f.view, f.origin, null, 1.2);
  expect(f.core.flash()).toBe("cancelled");
  if (outcome !== "cancelled") {
    f.view.nav = { state: "resolved", outcome };
    f.core.applyView(f.view, f.origin, null, 1.3);
    expect(f.core.flash()).toBe(outcome);
  }
  expect(f.core.snapshot().goalActive).toBe(false);
  f.view.nav_goal = accepted; f.core.applyView(f.view, f.origin, null, 1.4);
  expect(f.core.snapshot().goalActive).toBe(false);
});

it("does not carry a previous goal's idle evidence into a new accepted goal", () => {
  const f = fixture();
  const accepted = { type: "nav_goal" as const, pose: [2,0,0,0] as [number,number,number,number], path_poses: [], ts: 1 };
  f.view.nav = { state: "idle", outcome: null }; f.view.nav_goal = accepted;
  f.view.interaction = {
    targets: [],
    motion_busy: false,
    following_tail: null,
    type: "interaction_state", epoch: "robot", revision: 1, mode: "manual", authority: null, target: null, active_goal: accepted };
  f.core.applyView(f.view, f.origin, null, 1);
  f.view.nav = { state: "idle", outcome: null }; f.core.applyView(f.view, f.origin, null, 1.1);
  const next = { ...accepted, ts: 2, pose: [3,0,0,0] as [number,number,number,number] };
  f.view.nav_goal = next; f.view.interaction = { ...f.view.interaction, revision: 2, active_goal: next };
  f.core.applyView(f.view, f.origin, null, 1.2);
  f.view.nav_goal = null; f.view.interaction = { ...f.view.interaction, revision: 3, active_goal: null };
  f.core.applyView(f.view, f.origin, null, 1.3);
  expect(f.core.flash()).toBeNull(); expect(f.core.snapshot().goalActive).toBe(true);
});

it("keeps marker dragging live without selection and restores the latest authoritative pose after release", () => {
  const f = fixture(); f.core.hold(0, f.point()); f.core.hold(1, f.point(3));
  expect(f.commands.sendGoal).toHaveBeenCalled();
  f.core.release(1.1, f.point(3));

  f.view.nav_goal = { type: "nav_goal", pose: [4, 2, 0, 0], path_poses: [[4, 2, 0, 0]], ts: 2 };
  f.core.applyView(f.view, f.origin, { position: [0, 0, 0], orientation: [0, 0, 0, 1] }, 2);
  expect(f.core.snapshot().position).toEqual([4, 2, 0]);
});

it("exposes attachment and manipulation facts independently of authoritative following state", () => {
  const f = fixture(); expect(f.core.snapshot().attachedToRobot).toBe(true);

  f.core.cancelDrag(); expect(f.core.snapshot().attachedToRobot).toBe(true);
  f.view.nav = { state: "following_path", outcome: null };
  f.core.applyView(f.view, f.origin, { position: [0, 0, 0], orientation: [0, 0, 0, 1] }, 3);
  expect(f.core.snapshot().followingPath).toBe(true); expect(f.core.snapshot().attachedToRobot).toBe(false);
  expect(f.commands.sendGoal).not.toHaveBeenCalled();
});

it("retains an executing route across empty updates and clears it for a different goal, cancellation and terminal states", () => {
  const f = fixture();
  const path: [number, number, number, number][] = [[0, 0, 0, 0], [2, 0, 0, 0]];
  f.view.nav = { state: "following_path", outcome: null };
  f.view.nav_goal = { type: "nav_goal", pose: [2, 0, 0, 0], path_poses: path, ts: 1 };
  const apply = () => f.core.applyView(f.view, f.origin, { position: [0, 0, 0], orientation: [0, 0, 0, 1] }, 1);
  apply(); expect(f.core.activePath()).toBe(path);
  f.view.nav_goal = { type: "nav_goal", pose: null, path_poses: [], ts: 2 };
  apply(); expect(f.core.activePath()).toBe(path);

  expect(f.core.snapshot().position).toEqual([2, 0, 0]);
  f.view.nav_goal = { type: "nav_goal", pose: [3, 0, 0, 0], path_poses: [], ts: 3 };
  apply(); expect(f.core.activePath()).toBeNull();
  f.view.nav_goal.path_poses = path; apply(); expect(f.core.activePath()).toBe(path);
  f.core.cancel(2); expect(f.core.activePath()).toBeNull();
  f.core.tick(4); f.view.nav = { state: "resolved", outcome: "succeeded" };
  apply(); expect(f.core.activePath()).toBeNull();
  expect(f.commands.sendGoal).not.toHaveBeenCalled();
});

function liveFixture() {
  const f = fixture();
  f.view.nav = { state: "following_path", outcome: null };
  f.view.nav_goal = { type: "nav_goal", pose: [2, 0, 0, 0], path_poses: [[0, 0, 0, 0], [2, 0, 0, 0]], ts: 1 };
  const apply = () => f.core.applyView(f.view, f.origin, { position: [0, 0, 0], orientation: [0, 0, 0, 1] }, 1);
  apply();
  return { ...f, apply };
}

it.each(["succeeded", "failed"] as const)("plays %s once at the goal, pauses without visible frames, then reattaches despite retained facts", outcome => {
  const f = liveFixture(); f.view.nav = { state: "resolved", outcome }; f.apply();
  const id = f.core.snapshot().feedbackId;
  expect(f.core.flash()).toBe(outcome); expect(f.core.snapshot().position).toEqual([2, 0, 0]);
  expect(f.core.snapshot().attachedToRobot).toBe(false);
  f.core.tick(100); f.apply(); expect(f.core.snapshot().feedbackProgress).toBe(0);
  expect(f.core.snapshot().feedbackId).toBe(id);
  f.core.tick(101, 0.5); expect(f.core.flash()).toBe(outcome);
  f.core.tick(102, 0.25); f.apply();
  expect(f.core.flash()).toBeNull(); expect(f.core.snapshot().attachedToRobot).toBe(true);
  expect(f.core.snapshot().position).toEqual([0, 0, 0]); expect(f.core.activePath()).toBeNull();
});

it("interrupts feedback for a newer goal at the same destination and rejects older frames", () => {
  const f = liveFixture(); f.core.cancel(2); f.apply(); expect(f.core.flash()).toBe("cancelled");
  f.view.nav_goal = { ...f.view.nav_goal!, ts: 0 }; f.apply(); expect(f.core.flash()).toBe("cancelled");
  f.view.nav_goal = { ...f.view.nav_goal!, ts: 3 }; f.apply();
  expect(f.core.flash()).toBeNull(); expect(f.core.snapshot().goalActive).toBe(true);
  expect(f.core.snapshot().position).toEqual([2, 0, 0]);
});

it("does not treat proximity or transient empty paths as success", () => {
  const f = liveFixture(); f.view.nav_goal = { type: "nav_goal", pose: null, path_poses: [], ts: 2 };
  f.core.applyView(f.view, f.origin, { position: [2, 0, 0], orientation: [0, 0, 0, 1] }, 2);
  expect(f.core.flash()).toBeNull(); expect(f.core.snapshot().followingPath).toBe(true);
  expect(f.core.snapshot().attachedToRobot).toBe(false); expect(f.core.activePath()).toHaveLength(2);
});

it("does not replay the previous outcome or replacement idle when a new goal is submitted", () => {
  const f = liveFixture();
  f.view.nav = { state: "resolved", outcome: "succeeded" }; f.apply(); f.core.tick(2, 1);

  f.core.hold(3, f.point(2)); f.core.hold(3.2, f.point(4)); f.core.release(3.3, f.point(4));
  f.apply(); expect(f.core.flash()).toBeNull();
  f.view.nav = { state: "idle", outcome: null }; f.apply(); expect(f.core.flash()).toBeNull();
  f.view.nav = { state: "resolved", outcome: "succeeded" }; f.apply();
  expect(f.core.flash()).toBe("succeeded");
});

it("ignores a rebroadcast of the previous outcome until the new execution is acknowledged", () => {
  const f = liveFixture();
  f.view.nav = { state: "resolved", outcome: "succeeded" }; f.apply(); f.core.tick(2, 1);

  f.core.hold(3, f.point(2)); f.core.hold(3.2, f.point(4)); f.core.release(3.3, f.point(4));
  f.view.nav = { state: "resolved", outcome: "succeeded" }; f.apply();
  expect(f.core.flash()).toBeNull(); expect(f.core.snapshot().activeGoal.active).toBe(true);
  f.view.nav = { state: "idle", outcome: null }; f.apply();
  f.view.nav = { state: "resolved", outcome: "succeeded" }; f.apply(); expect(f.core.flash()).toBe("succeeded");
});

it("does not revive a retained goal pose from an already-resolved reconnect snapshot", () => {
  const f = fixture();
  f.view.nav = { state: "resolved", outcome: "succeeded" };
  f.view.nav_goal = { type: "nav_goal", ts: 1, pose: [4, 0, 0, 0], path_poses: [[0, 0, 0, 0], [4, 0, 0, 0]] };
  f.core.applyView(f.view, f.origin, { position: [0, 0, 0], orientation: [0, 0, 0, 1] }, 1);
  expect(f.core.snapshot().activeGoal.active).toBe(false); expect(f.core.snapshot().attachedToRobot).toBe(true);
});

it("streams a marker drag and finishes only on owner release", () => {
  const f = liveFixture();

  f.core.hold(2, f.point(2), "left");
  expect(f.commands.sendGoal).not.toHaveBeenCalled();
  f.core.hold(3, f.point(3), "left");
  expect(f.core.isDragging()).toBe(true);

  expect(f.commands.sendGoal).toHaveBeenCalledOnce();
  expect(f.core.hold(3.1, f.point(5), "right")).toBe(false);
  f.core.release(3.2, f.point(5), "right");
  expect(f.core.isDragging()).toBe(true);
  f.core.release(4, f.point(4), "left");
  expect(f.commands.sendGoal).toHaveBeenCalledTimes(2);
  expect(f.commands.sendGoal.mock.lastCall?.[0].position).toEqual([4, 0, 0]);
  expect(f.core.isDragging()).toBe(false);

});

it.each(["succeeded", "cancelled", "failed"] as const)("holds the completed %s feedback at the destination before reattaching", outcome => {
  const f = liveFixture();
  if (outcome === "cancelled") f.core.cancel(2);
  else { f.view.nav = { state: "resolved", outcome }; f.apply(); }
  const id = f.core.snapshot().feedbackId;
  f.core.tick(3, NAV_FEEDBACK_ANIMATION_S - 0.01);
  expect(f.core.snapshot().feedbackProgress).toBeLessThan(1);
  f.core.tick(4, 0.01);
  expect(f.core.snapshot().feedbackProgress).toBe(1);
  f.core.tick(5, NAV_FEEDBACK_TIMING.holdS - 0.01); f.apply();
  expect(f.core.snapshot().feedbackProgress).toBe(1);
  expect(f.core.snapshot().feedbackId).toBe(id);
  expect(f.core.flash()).toBe(outcome);
  expect(f.core.snapshot().position).toEqual([2, 0, 0]);
  expect(f.core.snapshot().attachedToRobot).toBe(false);
  f.core.tick(6, 0.011); f.apply();
  expect(f.core.flash()).toBeNull();
  expect(f.core.snapshot().attachedToRobot).toBe(true);
  expect(f.core.snapshot().position).toEqual([0, 0, 0]);
});

it("smooths drag-direction turns without responding to small position jitter", async () => {
  const { NavigationHeading } = await import("../src/navigation/NavigationInteraction");
  const heading = new NavigationHeading(); heading.reset([0, 0, 0], [0, 0, 0, 1], 0);
  expect(heading.update([0.01, 0.01, 0], 1 / 60)).toEqual([0, 0, 0, 1]);
  const turn = heading.update([0, 0.04, 0], 2 / 60);
  const yaw = 2 * Math.atan2(turn[2], turn[3]);
  expect(yaw).toBeGreaterThan(0.1); expect(yaw).toBeLessThan(0.17);
  for (let i = 3; i <= 90; i++) heading.update([0, 0.04, 0], i / 60);
  const settled = heading.update([0, 0.04, 0], 1.5);
  expect(2 * Math.atan2(settled[2], settled[3])).toBeCloseTo(Math.PI / 2, 3);
});

it("advances Cancel confirmation identity on successful confirmations but not stream goals or path updates", () => {
  const f = liveFixture();
  const initial = f.core.snapshot().activeGoal.confirmationId;
  f.core.hold(2, f.point(2), "left");
  f.core.hold(3, f.point(3), "left");
  expect(f.core.snapshot().activeGoal.confirmationId).toBe(initial);
  f.core.release(4, f.point(3), "left");
  expect(f.core.snapshot().activeGoal.confirmationId).toBe(initial + 1);

  expect(f.core.snapshot().activeGoal.confirmationId).toBe(initial + 1);
  f.view.nav_goal = { type: "nav_goal", ts: 10, pose: [5, 0, 0, 0], path_poses: [[0, 0, 0, 0], [5, 0, 0, 0]] };
  f.apply();
  expect(f.core.snapshot().activeGoal.confirmationId).toBe(initial + 1);
});

it("keeps a placed marker visible when motion is unavailable and restores input on recovery", () => {
  const f = fixture();
  const floor = { position: [0, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number] };
  f.view.state = { robot_link: { motion_ready: false } } as NonNullable<typeof f.view.state>;
  f.core.applyView(f.view, f.origin, floor, 1);
  expect(f.core.snapshot()).toMatchObject({ visible: true, blocked: true, cancelVisible: false });
  expect(f.core.hold(1, f.point(2))).toBe(false);
  f.view.state = null;
  f.core.applyView(f.view, f.origin, floor, 2);
  expect(f.core.snapshot()).toMatchObject({ visible: true, blocked: false });
  expect(f.core.hold(2, f.point(2))).toBe(true);
});

it("requires a placement before showing the navigation marker", () => {
  const f = fixture();
  f.core.applyView(f.view, f.origin, null, 1);
  expect(f.core.snapshot().visible).toBe(false);
});

it("retires the navigation marker when the blueprint removes navigation despite cached goal support", () => {
  const f = fixture();
  expect(f.core.snapshot().visible).toBe(true);
  f.view.capabilities!.navigation.available = false;
  f.core.applyView(f.view, f.origin, null, 1);
  expect(f.core.snapshot().visible).toBe(false);
  expect(f.core.isRouteVisible()).toBe(false);
});

it("rejects a navigation composition without the required authority port", () => {
  expect(() => new NavigationInteraction({ sendGoal: () => {}, cancel: () => {} },
    undefined, undefined as never)).toThrow("Navigation requires interaction authority");
});

it("retains the last complete route through a new local submission and an origin correction", () => {
  const f = liveFixture();
  const path: [number, number, number, number][] = [[0,0,0,0], [2,0,0,0]];
  f.view.nav = { state: "following_path", outcome: null };
  f.view.nav_goal = { type: "nav_goal", ts: 1, pose: [2,0,0,0], path_poses: path };
  f.core.applyView(f.view, f.origin, null, 1);
  expect(f.core.activePath()).toBe(path);
  f.core.hold(2, f.point(2), "hand");
  f.core.hold(2.2, f.point(3), "hand");
  expect(f.core.activePath()).toBe(path);
  f.core.applyView(f.view, { ...f.origin, position: [0.1,0,0], ts: 2 }, null, 2.3);
  expect(f.core.activePath()).toBe(path);
});

it("awaits cancellation acceptance and preserves the active goal on rejection", async () => {
  const f = fixture();
  f.view.nav = { state: "following_path", outcome: null };
  f.view.nav_goal = { type: "nav_goal", ts: 1, pose: [2,0,0,0], path_poses: [] };
  f.core.applyView(f.view, f.origin, null, 1);
  let reject!: (error: Error) => void;
  f.commands.cancel.mockImplementation(() => new Promise<void>((_, fail) => { reject = fail; }) as never);
  expect(f.core.cancel(2)).toBe(true);
  expect(f.core.flash()).toBeNull();
  reject(new Error("goal_changed")); await Promise.resolve();
  expect(f.core.flash()).toBeNull();
  expect(f.core.snapshot().goalActive).toBe(true);
  expect(f.core.snapshot().activeGoal.cancelVisible).toBe(true);
});

it("fences a delayed cancellation result from a replacement navigation goal", async () => {
  const f = fixture();
  f.view.nav = { state: "following_path", outcome: null };
  f.view.nav_goal = { type: "nav_goal", ts: 1, pose: [2,0,0,0], path_poses: [] };
  f.core.applyView(f.view, f.origin, null, 1);
  let accept!: () => void;
  f.commands.cancel.mockImplementation(() => new Promise<void>(resolve => { accept = resolve; }) as never);
  f.core.cancel(2);
  f.view.nav_goal = { type: "nav_goal", ts: 3, pose: [3,0,0,0], path_poses: [] };
  f.core.applyView(f.view, f.origin, null, 3);
  accept(); await Promise.resolve();
  expect(f.core.flash()).toBeNull();
  expect(f.core.snapshot().goalActive).toBe(true);
  expect(f.core.snapshot().activeGoal.cancelVisible).toBe(true);
});

it("keeps a revoked drag fenced until its source starts a fresh gesture", () => {
  const f = fixture();
  f.authority.state.mode = "agent";
  f.authority.publish();
  expect(f.core.hold(0, f.point(), "hand")).toBe(true);
  expect(f.core.hold(1, f.point(3), "hand")).toBe(true);
  f.authority.state.authority = null;
  f.authority.publish();
  f.core.applyView(f.view, f.origin, null, 2);
  const sent = f.authority.commands.length;
  expect(f.core.hold(3, f.point(4), "hand")).toBe(false);
  expect(f.core.hold(4, f.point(5), "hand")).toBe(false);
  expect(f.authority.commands).toHaveLength(sent);
  f.core.beginGesture("hand");
  f.core.hold(5, f.point(5), "hand");
  expect(f.authority.commands.at(-1)?.action).toBe("takeover");
});
