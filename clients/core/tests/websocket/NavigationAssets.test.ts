import { createTrackingOriginStore, FakeClock, FakeTransport, helloAt, stateFrame } from "../support/SessionFixture";
import { describe, expect, it, vi } from "vitest";
import { PairedBulk } from "../support/PairedBulk";
import { ARModuleSession } from "../../src/websocket/ARModuleSession";
import type { InteractionState, NavGoal } from "../../src/ClientContracts";

function fixture() {
  const transport = new FakeTransport(), clock = new FakeClock();
  let bulk = transport.bulk;
  const siblings = vi.spyOn(transport, "createSibling").mockImplementation(() => bulk);
  const oldHandlers = vi.spyOn(bulk, "bind");
  const session = new ARModuleSession({ transport, clock, clientTrackingOriginStore: createTrackingOriginStore() });
  session.start(); session.onTransportOpen();
  session.onTransportText(JSON.stringify(helloAt(0)) + "\n" + JSON.stringify(stateFrame()) + "\n"); session.tick();
  const base: InteractionState = { type: "interaction_state", shared_frame_id: "fixture-map", epoch: "robot", revision: 0, mode: "manual",
    authority: null, targets: [], following_tail: null, motion_busy: false, active_goal: null };
  const send = (value: object) => { session.onTransportText(JSON.stringify(value) + "\n"); session.tick(); };
  const ref = (id: string) => ({ epoch: "fixture-epoch", id, revision: id });
  const goal = (x: number): NavGoal => ({ type: "nav_goal", ts: x, pose: [x, 0, 0, 0], path_poses: [[0,0,0,0], [x,0,0,0]] });
  const pending = (x: number) => ({ type: "nav_goal", ts: x, pose: [x,0,0,0], route_ref: ref(String(x)) });
  const finish = (x: number) => {
    bulk.receive({ type: "bulk_record", ...ref(String(x)), kind: "route", part: 0, parts: 2,
      data: { metadata: { shared_frame_id: "fixture-map", ts: x, pose: [x,0,0,0] } } });
    bulk.receive({ type: "bulk_record", ...ref(String(x)), kind: "route", part: 1, parts: 2,
      data: { points: [[0,0,0,0], [x,0,0,0]] } });
    session.tick();
  };
  return { session, base, send, goal, pending, finish, transport, clock, siblings, ref,
    oldHandlers: oldHandlers.mock.calls[0][0], replaceBulk: () => (bulk = new PairedBulk()) };
}

describe("atomic navigation asset promotion", () => {
  it("keeps the complete path and endpoint through unrelated revisions until the latest asset completes", () => {
    const f = fixture(); f.send({ ...f.base, revision: 1, active_goal: f.goal(1) });
    const first = f.session.view().nav_goal;
    f.send({ ...f.base, revision: 2, active_goal: f.pending(2) });
    expect(f.session.view().nav_goal).toBe(first);
    f.send({ ...f.base, revision: 3, motion_busy: true, active_goal: f.pending(2) });
    expect(f.session.view().interaction?.motion_busy).toBe(true);
    expect(f.session.view().nav_goal).toBe(first);
    f.finish(2);
    expect(f.session.view().nav_goal).toMatchObject({ pose: [2,0,0,0], path_poses: [[0,0,0,0], [2,0,0,0]] });
    expect(f.session.view().interaction?.revision).toBe(3);
    f.session.stop();
  });

  it("recovers bulk with the current control credentials and fences retired callbacks", async () => {
    const f = fixture();
    f.send({ ...f.base, revision: 1, active_goal: f.goal(1) });
    f.send({ ...f.base, revision: 2, active_goal: f.pending(2) });
    const first = { type: "bulk_record", ...f.ref("2"), kind: "route", part: 0, parts: 2,
      data: { metadata: { shared_frame_id: "fixture-map", ts: 2, pose: [2, 0, 0, 0] } } };
    f.transport.bulk.receive(first);
    f.session.tick();
    const reply = expect(f.session.replyAudio("Reply interrupted")).rejects.toThrow("unavailable");
    f.oldHandlers.onTransportClose();
    await reply;
    expect(f.session.view().connection).toBe("ready");
    expect(f.session.view().nav_goal?.pose?.[0]).toBe(1);
    expect(f.session.diagnostics().bulk).toMatchObject({ ready: false, assets: 0, failures: 1 });
    const replacement = f.replaceBulk();
    const sends = vi.spyOn(replacement, "sendText");
    f.clock.nowS += 5; f.session.tick();
    expect(f.siblings).toHaveBeenCalledTimes(2);
    expect(JSON.parse(sends.mock.calls[0][0])).toEqual({
      type: "bulk_hello_request", client_id: "c3f1a9", protocol_version: 2, token: "fixture-token",
    });
    expect(sends.mock.calls.map(([text]) => JSON.parse(text))).toContainEqual({ ...f.ref("2"), kind: "route", type: "bulk_get" });
    f.oldHandlers.onTransportText("malformed"); f.oldHandlers.onTransportClose();
    f.finish(2);
    expect(f.session.view().nav_goal?.pose?.[0]).toBe(2);
    expect(f.session.diagnostics().bulk).toMatchObject({ ready: true, failures: 1 });
    expect(f.transport.connectCount).toBe(1);
    expect(f.transport.closeCount).toBe(0);
    f.session.stop();
  });

  it("keeps Stop on control while bulk is disconnected and cancels retry on stop", () => {
    const f = fixture();
    f.oldHandlers.onTransportClose();
    f.session.requestEstop();
    expect(f.transport.texts.map(text => JSON.parse(text)).some(frame => frame.type === "estop_request")).toBe(true);
    f.session.stop();
    f.clock.nowS += 5; f.session.tick();
    expect(f.siblings).toHaveBeenCalledTimes(1);
  });

  it("fences superseded assets, explicit cancellation and source replacement", () => {
    const f = fixture(); f.send({ ...f.base, revision: 1, active_goal: f.goal(1) });
    f.send({ ...f.base, revision: 2, active_goal: f.pending(2) });
    f.send({ ...f.base, revision: 3, active_goal: f.pending(3) });
    f.finish(2); expect(f.session.view().nav_goal?.pose?.[0]).toBe(1);
    f.finish(3); expect(f.session.view().nav_goal?.pose?.[0]).toBe(3);
    f.send({ ...f.base, revision: 4, active_goal: f.pending(4) });
    f.send({ ...f.base, revision: 5, active_goal: null });
    f.finish(4); expect(f.session.view().nav_goal).toBeNull();
    f.send({ ...f.base, revision: 6, active_goal: f.goal(6) });
    f.send({ ...f.base, epoch: "new-source", revision: 0, active_goal: f.pending(7) });
    expect(f.session.view().nav_goal?.path_poses ?? []).toHaveLength(0);
    f.session.stop();
  });

});
