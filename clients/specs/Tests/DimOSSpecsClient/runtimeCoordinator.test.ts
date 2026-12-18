import { expect, it, vi } from "vitest";
import { SpecsRuntimeCoordinator } from "../../Assets/Scripts/DimOSSpecsClient/SpecsRuntimeCoordinator";
import { setMockTime } from "../setup/lens-globals";

function fixture() {
  setMockTime(1);
  const events: string[] = [];
  const action = (name: string) => vi.fn(() => { events.push(name); });
  let suspended = false;
  const view = {
    connection: "ready", hasTrackingOrigin: false,
    capabilities: null as { navigation: { available: boolean }; localization: { available: boolean } } | null,
  };
  const nav = { attachedToRobot: true, dragging: false };
  const originStore = { T_map_tracking: null as object | null };
  const room = action("room");
  const dt = vi.fn(() => 0.5);
  Object.assign(globalThis, { getDeltaTime: dt });
  const deps = {
    suspended: () => suspended,
    syncSelectionEligibility: action("eligibility"), publishPose: action("publish"),
    streamDiagnostics: vi.fn(() => ({ streamingS: 2 })),
    cameraSource: { samplePose: action("sample"), diagnostics: vi.fn(() => ({ encodeMs: 8 })) },
    session: { tick: action("session"), view: () => view },
    episode: { tick: action("capture"), view: () => ({ phase: "idle" }), captureBudget: () => ({}) },
    clientTrackingOriginStore: originStore,
    activeRouteRenderer: { hide: action("route-hide") }, previewRoute: { hide: action("preview-hide") },
    navigationController: {
      setViewportHeight: vi.fn(), applyView: vi.fn(), setInputEnabled: vi.fn(), hide: vi.fn(), setSelected: vi.fn(),
      surveyFloor: action("survey"), tick: action("navigation"), circleOpacity: () => 0.35,
      interaction: { snapshot: () => nav },
    },
    robotPresenter: { setViewportHeight: vi.fn(), setSelected: vi.fn(), reset: vi.fn(), setNavigationFloor: vi.fn(), setRelocalizeAvailable: vi.fn() },
    uiPresenter: { tick: action("ui"), isSetupCompleted: vi.fn(() => false), applyRoomPresentation: room,
      isAlignmentReviewPending: () => false, getAgentLabel: () => null, getOperatingMode: () => "manual", getDebugMode: vi.fn(() => false),
      navigationMapDiagnostics: vi.fn(() => ({ p95UpdateMs: 4 })) },
    cameraObject: { getComponent: () => null, getTransform: () => ({ getWorldPosition: () => vec3.zero() }) },
    selection: { isSelected: () => false }, lidarPresenter: { hide: vi.fn() },
    manipulation: { input: { capture: { owner: null as string | null } }, renderer: { debugEnabled: false }, tick: action("arm") },
    navigationInput: { tick: action("input"), sphereCaptured: false },
    annotations: { clearAll: vi.fn(), recompose: vi.fn(), update: action("annotations") },
    notifications: { tick: action("notifications") },
  };
  const coordinator = new SpecsRuntimeCoordinator(deps as never);
  return { coordinator, deps, events, dt, view, nav, originStore, room, suspend: () => { suspended = true; } };
}

it("pumps each owner once in frame order and clamps presentation time only", () => {
  const f = fixture();
  f.coordinator.tick();
  expect(f.events.slice(0, 7)).toEqual(["sample", "session", "capture", "publish", "eligibility", "ui", "eligibility"]);
  expect(f.events.indexOf("ui")).toBeLessThan(f.events.indexOf("arm"));
  expect(f.events.indexOf("input")).toBeLessThan(f.events.indexOf("navigation"));
  expect(f.events.indexOf("navigation")).toBeLessThan(f.events.indexOf("notifications"));
  expect(f.deps.session.tick).toHaveBeenCalledOnce();
  expect(f.deps.uiPresenter.tick).toHaveBeenCalledWith(0.1);
  expect(f.deps.navigationController.tick).toHaveBeenCalledWith(0.1);
});

it("does no sampling or domain work during suspension", () => {
  const f = fixture(); f.suspend(); f.coordinator.tick();
  expect(f.events).toEqual([]);
  expect(f.dt).not.toHaveBeenCalled();
});

it("refreshes room presentation only after invalidation or origin change", () => {
  const f = fixture();
  f.coordinator.tick(); f.coordinator.tick();
  expect(f.room).toHaveBeenCalledOnce();
  f.coordinator.invalidateRoom(); f.coordinator.tick();
  expect(f.room).toHaveBeenCalledTimes(2);
  f.originStore.T_map_tracking = { position: [0, 0, 0], orientation: [0, 0, 0, 1] };
  f.coordinator.tick();
  expect(f.room).toHaveBeenCalledTimes(3);
  expect(f.deps.annotations.recompose).toHaveBeenCalledOnce();
});


it("emits bounded frame and camera diagnostics every 30 seconds, with map timings in debug mode", () => {
  const f = fixture();
  const log = vi.spyOn(globalThis, "print");
  try {
    f.dt.mockReturnValueOnce(0.5).mockReturnValue(0.016);
    f.coordinator.tick();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.parse(String(log.mock.calls[0][0]).slice("Capture diagnostics: ".length))).toMatchObject({ p95FrameMs: "100+" });
    expect(f.deps.uiPresenter.navigationMapDiagnostics).not.toHaveBeenCalled();

    f.deps.uiPresenter.getDebugMode.mockReturnValue(true);
    setMockTime(30.99);
    f.coordinator.tick();
    expect(log).toHaveBeenCalledOnce();
    setMockTime(31);
    f.coordinator.tick();
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(log.mock.calls[1][0]).slice("Capture diagnostics: ".length))).toMatchObject({
      frameSamples: 2, p95FrameMs: 16, worstFrameMs: 16, camera: { encodeMs: 8 },
      stream: { streamingS: 2 }, map: { p95UpdateMs: 4 },
    });
    expect(f.deps.cameraSource.diagnostics).toHaveBeenCalledTimes(2);
    expect(f.deps.uiPresenter.navigationMapDiagnostics).toHaveBeenCalledOnce();
  } finally {
    log.mockRestore();
  }
});

it("gates the robot marker action on localization availability and active drags", () => {
  const f = fixture();
  f.deps.uiPresenter.isSetupCompleted.mockReturnValue(true);
  f.originStore.T_map_tracking = { position: [0, 0, 0], orientation: [0, 0, 0, 1] };
  f.view.capabilities = { localization: { available: true }, navigation: { available: true } };
  const available = f.deps.robotPresenter.setRelocalizeAvailable;

  f.coordinator.tick();
  expect(available).toHaveBeenLastCalledWith(true);
  f.deps.navigationInput.sphereCaptured = true;
  f.coordinator.tick();
  expect(available).toHaveBeenLastCalledWith(false);
  f.deps.navigationInput.sphereCaptured = false;
  f.nav.dragging = true;
  f.coordinator.tick();
  expect(available).toHaveBeenLastCalledWith(false);
  f.nav.dragging = false;
  f.deps.manipulation.input.capture.owner = "hand";
  f.coordinator.tick();
  expect(available).toHaveBeenLastCalledWith(false);
  f.deps.manipulation.input.capture.owner = null;
  f.coordinator.tick();
  expect(available).toHaveBeenLastCalledWith(true);
  f.view.capabilities.localization.available = false;
  f.coordinator.tick();
  expect(available).toHaveBeenLastCalledWith(false);
});
