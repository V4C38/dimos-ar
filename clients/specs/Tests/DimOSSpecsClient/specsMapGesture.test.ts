import { describe, expect, it, vi } from "vitest";
import { SpecsMapSession, SpecsMapGesture } from "../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsMapGesture";
import type { NavigationMapSnapshot } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";

function fixture() {
  const ports = { viewport: vi.fn(), submit: vi.fn(), cancelPending: vi.fn() };
  const gesture = new SpecsMapGesture(ports);
  const snapshot: NavigationMapSnapshot = { subscription_id: "a", sequence: 1, snapshot_sequence: 1,
    odom_reference_id: "odom", shared_frame_id: "shared", map_odom_rotation: [0, 0, 0, 1], source_generation: 1,
    origin: [-10, -10], resolution: 1, width: 20, height: 20, robot: [0, 0, 0], target: null,
    cells: { length: 400, costAt: () => 0, copyDisplayBytes: () => {} }, heights: [], route: [] };
  gesture.open(); gesture.update(snapshot, true);
  return { ports, gesture, snapshot };
}

describe("Specs map gestures", () => {
  it("holds the compass orientation through a wrist turn while tapping", () => {
    const { ports, gesture: g } = fixture();
    g.begin("right", "face", [0, 0], 1, g.rotation(0.2), true);
    expect(g.rotation(0.3)).toBe(0.2);
    g.release("right", [0, 0], 1.1, g.rotation(0.3));
    expect(ports.submit).toHaveBeenCalledOnce();
    expect(g.rotation(0.3)).toBe(0.3);
  });
  it("submits a face tap but not a sphere tap or a cancelled gesture", () => {
    const { ports, gesture: g } = fixture();
    g.begin("right", "face", [0, 0], 1, 0, true); g.release("right", [0.005, 0], 1.1, 0);
    expect(ports.submit).toHaveBeenCalledOnce();
    g.begin("right", "sphere", [0, 0], 2, 0); g.release("right", [0, 0], 2.1, 0);
    g.begin("right", "face", [0, 0], 3, 0); g.abort(true); g.release("right", [0, 0], 3.1, 0);
    expect(ports.submit).toHaveBeenCalledOnce(); expect(ports.cancelPending).toHaveBeenCalledOnce();
  });
  it("consumes a two-hand gesture when either hand is released", () => {
    const { ports, gesture: g } = fixture();
    g.begin("right", "face", [0, 0], 1, 0);
    expect(g.beginScale("left", [-0.04, 0], [0.04, 0], "face")).toBe(true);
    for (let i = 0; i < 40; i++) g.holdScale([-0.08, 0], [0.08, 0], 1 / 60);
    expect(g.viewport.radiusM).toBeCloseTo(2);
    g.endScale("left", [0, 0]); g.release("left", [0, 0], 1.2, 0);
    expect(ports.submit).not.toHaveBeenCalled();
  });
  it("retires a held gesture on replay generation changes and motion loss", () => {
    const { ports, gesture: g, snapshot } = fixture();
    g.begin("right", "face", [0, 0], 1, 0);
    g.update({ ...snapshot, source_generation: 2 }, true);
    g.release("right", [0, 0], 1.1, 0);
    expect(ports.cancelPending).toHaveBeenCalledOnce(); expect(ports.submit).not.toHaveBeenCalled();
    g.begin("right", "face", [0, 0], 2, 0); g.update(snapshot, false);
    g.release("right", [0, 0], 2.1, 0); expect(ports.submit).not.toHaveBeenCalled();
  });
  it("keeps replay maps interactive without sending motion", () => {
    const { ports, gesture: g, snapshot } = fixture(); g.update(snapshot, false);
    g.begin("right", "face", [0, 0], 1, 0); g.hold("right", [0.03, 0], 1.3, 0.1);
    g.release("right", [0.03, 0], 1.4, 0);
    expect(g.viewport.followingRobot).toBe(false); expect(ports.submit).not.toHaveBeenCalled();
  });
});

it("converts bounded occupancy once per immutable grid", async () => {
  const { SpecsMapPixels } = await import("../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsMapGesture");
  const { snapshot } = fixture();
  const copy = vi.fn((buffer: Uint8Array) => { buffer[0] = 0; buffer[1] = 1; buffer[2] = 101; });
  const pixels = new SpecsMapPixels();
  const grid = { ...snapshot, cells: { ...snapshot.cells, copyDisplayBytes: copy } };
  const output = pixels.update(grid)!;
  expect([...output.slice(0, 12)]).toEqual([36, 36, 36, 255, 54, 64, 66, 255, 209, 194, 171, 255]);
  expect(pixels.update(grid)).toBeNull(); expect(copy).toHaveBeenCalledOnce();
  pixels.clear(); expect(pixels.update(grid)).not.toBeNull();
  expect(() => pixels.update({ ...grid, width: 241 })).toThrow();
});

it("projects robot, target, clipped route into the dock", async () => {
  const { projectSpecsMap } = await import("../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsMapGesture");
  const { gesture, snapshot } = fixture();
  const frame = projectSpecsMap({ ...snapshot, robot: [8, 0, 0], target: [1, 0, 0],
    route: [[-10, 0, 10, 0]] }, gesture.viewport, 0.22);
  expect(frame.robotVisible).toBe(false);
  expect(frame.recenter?.[0]).toBeCloseTo(0.11 * 0.89);
  expect(frame.target?.[0]).toBeCloseTo(0.0275);
  expect(frame.route).toHaveLength(1);
  expect(frame.route[0][0]).toBeCloseTo(-0.1085);
  expect(frame.route[0][2]).toBeCloseTo(0.1085);
  expect(frame.scaleM).toBe(2);
});

it("subscribes only while open and ignores retired goal feedback", async () => {
  const { SpecsMapSession } = await import("../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsMapGesture");
  const { snapshot } = fixture();
  let complete!: () => void;
  const session = { setNavigationMapViewport: vi.fn(), cancelPendingNavigationMapGoal: vi.fn(),
    requestNavigationCancellation: vi.fn(async () => {}),
    submitNavigationMapGoal: vi.fn(() => new Promise<void>(resolve => { complete = resolve; })) };
  const feedback = vi.fn(), map = new SpecsMapSession(session, feedback);
  map.update(true, snapshot, true, true, 0);
  map.update(true, snapshot, true, true, 0);
  expect(session.setNavigationMapViewport).toHaveBeenCalledTimes(1);
  map.gesture.begin("hand", "face", [0, 0], 1, 0, true); map.gesture.release("hand", [0, 0], 1.1, 0);
  expect(session.submitNavigationMapGoal).toHaveBeenCalledOnce();
  map.update(false, null, false, true, 1);
  expect(session.setNavigationMapViewport).toHaveBeenLastCalledWith(null);
  complete(); await Promise.resolve();
  expect(feedback).toHaveBeenCalledTimes(1);
  map.dispose(); expect(session.setNavigationMapViewport).toHaveBeenCalledTimes(2);
});

it("does not publish an old goal result after a replay seek", async () => {
  const { SpecsMapSession } = await import("../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsMapGesture");
  const { snapshot } = fixture(); let complete!: () => void;
  const session = { setNavigationMapViewport: vi.fn(), cancelPendingNavigationMapGoal: vi.fn(),
    requestNavigationCancellation: vi.fn(async () => {}),
    submitNavigationMapGoal: vi.fn(() => new Promise<void>(resolve => { complete = resolve; })) };
  const feedback = vi.fn(), map = new SpecsMapSession(session, feedback);
  map.update(true, snapshot, true, true, 0);
  map.gesture.begin("hand", "face", [0, 0], 1, 0, true); map.gesture.release("hand", [0, 0], 1.1, 0);
  map.update(true, { ...snapshot, source_generation: 2 }, true, true, 0.1);
  complete(); await Promise.resolve();
  expect(feedback).toHaveBeenCalledTimes(1);
  expect(session.cancelPendingNavigationMapGoal).toHaveBeenCalledOnce();
});

it("preserves a panned viewport across a seek but recenters when the odometry reference changes", () => {
  const { gesture, snapshot } = fixture();
  gesture.viewport.panTo([2, 1]);
  gesture.compassEnabled = false;
  gesture.close();
  gesture.open();
  expect(gesture.compassEnabled).toBe(false);
  expect(gesture.viewport.centerM).toEqual([2, 1]);
  gesture.update(null, false);
  expect(gesture.viewport.followingRobot).toBe(false);
  gesture.update({ ...snapshot, source_generation: 2 }, false);
  expect(gesture.viewport.centerM).toEqual([2, 1]);
  gesture.update(null, false);
  gesture.update({ ...snapshot, odom_reference_id: "new-odom", source_generation: 3, robot: [4, 5, 0] }, false);
  expect(gesture.viewport.followingRobot).toBe(true);
  expect(gesture.viewport.centerM).toEqual([4, 5]);
});

it("coalesces background redraws while keeping target and source changes immediate", () => {
  const { snapshot } = fixture();
  const session = { setNavigationMapViewport: vi.fn(), cancelPendingNavigationMapGoal: vi.fn(),
    submitNavigationMapGoal: vi.fn(async () => {}) };
  const map = new SpecsMapSession(session, vi.fn());
  const newer = { ...snapshot, snapshot_sequence: 2 };
  expect(map.update(true, snapshot, true, true, 0)).toBe(snapshot);
  expect(map.update(true, newer, true, true, 0.2)).toBe(snapshot);
  expect(map.update(true, newer, true, true, 0.4)).toBe(newer);
  const goal = { ...newer, target: [1, 2, 0] as const };
  expect(map.update(true, goal, true, true, 0.41)).toBe(goal);
  expect(map.update(true, null, true, true, 0.42)).toBeNull();
});

it("shrinks from maximum size during the same side-handle drag", () => {
  const { gesture, ports } = fixture();
  gesture.begin("left", "resize", [-0.12, 0], 0, 0);
  for (let i = 1; i <= 10; i++) gesture.hold("left", [-0.45, 0], i / 10, 0.1);
  expect(gesture.diameterM).toBeCloseTo(0.42);
  gesture.hold("left", [-0.43, 0.2], 1.1, 0.1);
  expect(gesture.diameterM).toBeLessThan(0.4);
  gesture.release("left", [-0.43, 0.2], 1.2, 0);
  expect(ports.submit).not.toHaveBeenCalled();
});

it("moves the rim for small drags, two hands and a handoff without changing zoom", () => {
  const { gesture: g, ports } = fixture();
  g.begin("right", "resize", [.12, 0], 0, 0);
  g.hold("right", [.124, 0], .016, .016);
  expect(g.diameterM).toBeCloseTo(.228, 6);
  const initial = g.diameterM;
  expect(g.beginScale("left", [.124, 0], [-.12, 0], "resize")).toBe(true);
  g.holdScale([.14, 0], [-.14, 0], 1 / 60);
  expect(g.diameterM).toBeCloseTo(initial + .036, 6);
  const before = g.diameterM;
  g.endScale("left", [-.14, 0]);
  g.hold("left", [-.14, 0], .048, .016);
  expect(g.diameterM).toBeCloseTo(before, 6);
  g.hold("left", [-.13, 0], .064, .016);
  expect(g.diameterM).toBeLessThan(before);
  expect(g.viewport.radiusM).toBe(4);
  g.release("left", [-.13, 0], .08, 0);
  expect(ports.submit).not.toHaveBeenCalled();
});

it("does not turn a mixed two-hand gesture into a face tap", () => {
  const { ports, gesture } = fixture();
  gesture.begin("left", "face", [-.03, 0], 1, 0, true);
  expect(gesture.beginScale("right", [-.03, 0], [.11, 0], "resize")).toBe(false);
  gesture.release("left", [-.03, 0], 1.1, 0);
  expect(ports.submit).not.toHaveBeenCalled();
});

it("retires a pending goal as soon as Click to Walk is toggled off", async () => {
  const { snapshot } = fixture();
  let decline!: (error: Error) => void;
  const session = {
    setNavigationMapViewport: vi.fn(),
    submitNavigationMapGoal: vi.fn(() => new Promise<void>((_, reject) => { decline = reject; })),
    cancelPendingNavigationMapGoal: vi.fn(() => decline(new Error("Navigation map goal retired"))),
  };
  const feedback = vi.fn();
  const map = new SpecsMapSession(session, feedback);
  map.update(true, snapshot, true, true, 0);
  map.gesture.begin("hand", "face", [0, 0], 0, 0, true);
  map.gesture.release("hand", [0, 0], 0.1, 0);

  map.setClickToWalk(false);
  expect(session.cancelPendingNavigationMapGoal).toHaveBeenCalledOnce();
  map.update(true, snapshot, true, false, 0.2);
  map.gesture.begin("hand", "face", [0, 0], 0.2, 0, true);
  map.gesture.release("hand", [0, 0], 0.3, 0);
  await Promise.resolve();

  expect(session.submitNavigationMapGoal).toHaveBeenCalledOnce();
  expect(session.setNavigationMapViewport).toHaveBeenCalledOnce();
  expect(feedback.mock.calls).toEqual([["Sending goal…", "pending"]]);
});
