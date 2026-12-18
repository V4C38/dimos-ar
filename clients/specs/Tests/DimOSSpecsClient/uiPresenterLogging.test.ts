import { describe, expect, it, vi } from "vitest";
import type { ARModuleSessionState } from "DimOSARClient.lspkg/Scripts/DimOSARClient/websocket/ARModuleSession";

vi.mock("../../Assets/Scripts/DimOSSpecsClient/presentation/SetupWizardController", () => ({
  SetupWizardController: class {},
}));

vi.mock("../../Assets/Scripts/DimOSSpecsClient/presentation/MainMenuView", () => ({
  MainMenuView: class {
    constructor(_panel: SceneObject, readonly callbacks: { onRealign: () => void }) {}
    setVisible() {}
  },
}));

import { UIPresenter } from "../../Assets/Scripts/DimOSSpecsClient/presentation/UIPresenter";
import { scaleIn, scaleOut } from "../../Assets/Scripts/DimOSSpecsClient/utilities/AnimationUtilities";
import { flushAnimations } from "../mocks/animate";

describe("HUD logging", () => {
  it("reports robot and socket reconnection without opening alignment review", () => {
    const presenter = new UIPresenter();
    const review = vi.spyOn(presenter, "requestAlignmentReview");
    const show = vi.fn();
    Object.assign(presenter, { setupFlow: { completed: true }, uiLogger: { show } });
    const online = { connection: "ready", hasTrackingOrigin: true, robotTelemetry: "available",
      state: { robot_link: { status: "online" } } } as ARModuleSessionState;
    const offline = { ...online, robotTelemetry: "unavailable",
      state: { robot_link: { status: "offline" } } } as ARModuleSessionState;
    const disconnected = { ...online, connection: "disconnected", state: null } as const;
    presenter.onSessionView(online, null);
    presenter.onSessionView(offline, online);
    presenter.onSessionView(online, offline);
    presenter.onSessionView(disconnected, online);
    presenter.onSessionView(online, disconnected);
    expect(show).toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
  });

  it("keeps debug pose updates out of the console", () => {
    const presenter = new UIPresenter();
    const view = {
      connection: "ready", hasTrackingOrigin: true,
      hello: { robot: { display_name: "Unitree Go2" } },
      capabilities: null,
      pose: { position: [1, 2, 3], orientation: [0, 0, 0, 1] },
    };
    const logConsole = vi.fn();
    const refreshLabels = vi.fn();
    Object.assign(presenter, {
      debugEnabled: true, setupFlow: { completed: true },
      uiLogger: { tick: vi.fn(), logConsole },
      deps: {
        session: { view: () => view },
        clientTrackingOriginStore: {
          T_map_tracking: {
            position: [0, 0, 0], orientation: [0, 0, 0, 1], alignment_id: "fixture-alignment", shared_frame_id: "fixture-map", odom_reference_id: "fixture-odom", tracking_reference_id: "fixture-tracking", confidence: 1, ts: 0,
          },
        },
        robotPresenter: { refreshLabels },
      },
      sendPostWizardLidarDefault: vi.fn(),
      refreshLocalizationCaptureStatus: vi.fn(),
    });
    for (let i = 0; i < 5; i++) {
      view.pose.position = [i, 2, 3];
      presenter.tick(1 / 60);
    }
    expect(logConsole).not.toHaveBeenCalled();
    expect(refreshLabels).toHaveBeenCalledTimes(5);
  });
});

it("keeps the runtime palm menu suppressed while setup is open", () => {
  const presenter = new UIPresenter();
  const flow = { completed: false }, palmTick = vi.fn();
  Object.assign(presenter, {
    setupFlow: flow, setupWizardController: { tick: vi.fn() },
    wristMenuController: { tick: palmTick }, uiLogger: { tick: vi.fn() },
    deps: { speechController: null }, ensureWizardLidarOff: vi.fn(),
    refreshHud: vi.fn(), refreshRobotLabels: vi.fn(), refreshLocalizationCaptureStatus: vi.fn(),
    snapshot: () => ({}), mainMenuView: { apply: vi.fn(), tick: vi.fn() },
  });
  // A held palm must not reopen the old Settings panel over a restarted wizard.
  for (let i = 0; i < 60; i++) presenter.tick(1 / 60);
  expect(palmTick).not.toHaveBeenCalled();
  flow.completed = true;
  presenter.tick(1 / 60);
  expect(palmTick).toHaveBeenCalledOnce();
});

it("refreshes world labels while the hidden menu skips snapshot work and refreshes on open", () => {
  const presenter = new UIPresenter();
  const panel = { enabled: false }, apply = vi.fn(), refreshRobotLabels = vi.fn();
  const snapshot = vi.fn(() => ({}));
  Object.assign(presenter, {
    uiState: 0, mainUIFrame: panel, setupFlow: { completed: true },
    deps: { speechController: null, session: { view: () => ({}) } },
    refreshHud: vi.fn(), refreshRobotLabels, snapshot, mainMenuView: { apply, tick: vi.fn() },
  });
  presenter.tick(1 / 60);
  expect(refreshRobotLabels).toHaveBeenCalledOnce();
  expect(snapshot).not.toHaveBeenCalled();
  Object.assign(presenter, { uiState: 1 });
  panel.enabled = true;
  presenter.tick(1 / 60);
  expect(snapshot).toHaveBeenCalledOnce();
  expect(apply).toHaveBeenCalledWith({});
});

it("restarts on the next tick without stale scale animations reopening or hiding panels", () => {
  flushAnimations();
  const panel = () => {
    let scale = vec3.one();
    return { enabled: true, getTransform: () => ({
      getLocalScale: () => scale, setLocalScale: (value: vec3) => { scale = value; },
    }) } as unknown as SceneObject;
  };
  const main = panel(), setup = panel(), presenter = new UIPresenter();
  const order: string[] = [], stop = vi.fn(() => order.push("stop"));
  const flow = { completed: true };
  const start = vi.fn(() => {
    flow.completed = false;
    expect(main.enabled).toBe(false);
    setup.enabled = true;
    setup.getTransform().setLocalScale(new vec3(0.432, 0.432, 0.432));
    order.push("start");
  });
  const setupTick = vi.fn(), palmTick = vi.fn(), menuTick = vi.fn(), setVisible = vi.fn();
  Object.assign(presenter, {
    mainUIFrame: main, setupWizardPanel: setup, setupFlow: flow,
    setupWizardController: { start, tick: setupTick },
    wristMenuController: { closeImmediate: vi.fn(), tick: palmTick },
    mainMenuView: { setVisible, setOperatingMode: vi.fn(), tick: menuTick },
    uiLogger: { tick: vi.fn() }, ensureWizardLidarOff: vi.fn(), refreshHud: vi.fn(),
    deps: { session: { stop, view: () => ({ interaction: null }) }, speechController: { reset: vi.fn(), tick: vi.fn() },
      onModeChanged: vi.fn(), clientTrackingOriginStore: { clear: vi.fn() },
      robotPresenter: { reset: vi.fn() }, episode: { reset: vi.fn() } },
  });
  scaleIn(main, 0.25, new vec3(0.3456, 0.3456, 0.3456));
  scaleOut(setup, 0.2);
  (presenter as any).restartSetup();
  (presenter as any).restartSetup();
  expect(stop).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(presenter.isSetupCompleted()).toBe(true);

  presenter.tick(0.016);
  flushAnimations();
  expect(start).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledWith(true);
  expect(order).toEqual(["start"]);
  expect(stop).not.toHaveBeenCalled();
  expect(presenter.isSetupCompleted()).toBe(false);
  expect(main.enabled).toBe(false);
  expect(main.getTransform().getLocalScale()).toEqual(vec3.zero());
  expect(setup.enabled).toBe(true);
  expect(setup.getTransform().getLocalScale()).toEqual(new vec3(0.432, 0.432, 0.432));
  expect(setVisible).toHaveBeenCalledWith(false);
  expect(setupTick).toHaveBeenCalledWith(0.016);
  expect(palmTick).not.toHaveBeenCalled();
  expect(menuTick).not.toHaveBeenCalled();
});

it("opens the runtime localization wizard on the next tick from the menu callback and preserves Agent mode", () => {
  const presenter = new UIPresenter();
  const flow = { completed: true };
  const main = { enabled: true, getTransform: () => ({ setLocalScale: vi.fn() }) };
  const realign = vi.fn(() => {
    flow.completed = false;
    expect(main.enabled).toBe(false);
  });
  const requestCorrection = vi.fn(), setMode = vi.fn();
  const view = { connection: "ready", hasTrackingOrigin: true, interaction: null,
    capabilities: { agent: { available: true } } };
  const controller = vi.fn();
  Object.assign(presenter, {
    mainUIFrame: main, setupWizardPanel: {}, setupFlow: flow,
    setupWizardController: { realign, start: controller, tick: vi.fn() },
    uiLogger: { tick: vi.fn() }, configureMenuMotion: vi.fn(),
    deps: { session: { view: () => view, collaboration: { setMode } },
      onModeChanged: vi.fn(), robotPresenter: { reset: vi.fn() }, episode: { requestCorrection } },
  });
  (presenter as any).selectMode("agent");
  (presenter as any).bindRuntimeHud();
  (presenter as any).mainMenuView.callbacks.onRealign();

  expect(main.enabled).toBe(true);
  expect(realign).not.toHaveBeenCalled();
  expect(requestCorrection).not.toHaveBeenCalled();
  presenter.tick(0.016);

  expect(realign).toHaveBeenCalledOnce();
  expect(controller).not.toHaveBeenCalled();
  expect(presenter.isSetupCompleted()).toBe(false);
  expect(presenter.getOperatingMode()).toBe("agent");
  expect(setMode).not.toHaveBeenCalled();
});

it.each([false, true])("returns to the main page when setup finishes with alignment=%s", hasTrackingOrigin => {
  const presenter = new UIPresenter();
  const showPage = vi.fn();
  Object.assign(presenter, {
    setupFlow: { completed: true }, isEditorMode: false,
    mainMenuView: { showPage },
    deps: { session: { view: () => ({ hasTrackingOrigin }) } },
    applyRoomPresentation: vi.fn(), sendPostWizardLidarDefault: vi.fn(),
    requestStateIfReady: vi.fn(), refreshHud: vi.fn(),
  });
  (presenter as any).finishWizard();
  expect(presenter.isSetupCompleted()).toBe(true);
  expect(showPage).toHaveBeenCalledWith("main");
});

it("closes the native UI when dismissing a localization review", () => {
  const presenter = new UIPresenter();
  const dismissAlignmentReview = vi.fn(), setFrameFollowEnabled = vi.fn(), closeMenu = vi.fn();
  Object.assign(presenter, { setupFlow: { dismissAlignmentReview }, mainMenuView: { setFrameFollowEnabled }, closeMenu });
  presenter.dismissAlignmentReview();
  expect(dismissAlignmentReview).toHaveBeenCalledOnce();
  expect(setFrameFollowEnabled).toHaveBeenCalledWith(false); expect(closeMenu).toHaveBeenCalledOnce();
});

it.each([false, true])("scales the whole Specs menu uniformly to 75% for editor mode %s, including reopen animations", isEditorMode => {
  flushAnimations();
  let scale = vec3.one();
  const panel = { enabled: false, getTransform: () => ({ getLocalScale: () => scale,
    setLocalScale: (next: vec3) => { scale = next; } }) } as unknown as SceneObject;
  const presenter = new UIPresenter();
  Object.assign(presenter, { mainUIFrame: panel, isEditorMode, mainMenuView: { setVisible: vi.fn() }, requestStateIfReady: vi.fn() });
  (presenter as any).setUIState(1, { immediate: true });
  expect(scale).toEqual(new vec3(0.2592, 0.2592, 0.2592));
  expect((presenter as any).mainUiFallbackScale()).toBeCloseTo(0.2592);
  (presenter as any).setUIState(0, { immediate: true });
  expect(panel.enabled).toBe(false);
  (presenter as any).setUIState(1); flushAnimations();
  expect(panel.enabled).toBe(true);
  expect(scale).toEqual(new vec3(0.2592, 0.2592, 0.2592));
});

import { SpecsCameraStream } from "../../Assets/Scripts/DimOSSpecsClient/localization/SpecsCameraStream";
import { RobotSelection } from "DimOSARClient.lspkg/Scripts/DimOSARClient/robot/RobotPresentation";
import { setMockTime } from "../setup/lens-globals";

it("keeps robot state separate from speech activity and selection eligibility", () => {
  vi.spyOn(SpecsCameraStream, "getInstance").mockReturnValue({ previewTexture: () => null } as any);
  const presenter = new UIPresenter(), selection = new RobotSelection();
  const view = { connection: "ready", hello: { robot: { display_name: "Go2" } }, nav: null,
    state: { agent: { idle: true } }, capabilities: null, hasTrackingOrigin: true };
  let speechStatus = "Listening";
  const voice = { asrRunning: true, snapshot: () => ({ status: speechStatus }) };
  Object.assign(presenter, { setupFlow: { completed: true }, deps: { selection,
    session: { view: () => view }, episode: { view: () => ({ phase: "idle" }), timing: () => ({}) },
    speechController: voice, tts: { isPlaying: false } } });
  expect(presenter.snapshot()).toMatchObject({ robotSelectable: false, robotSelected: false, activity: "Idle", speech: { status: "Listening" } });
  selection.setEligible(true); selection.setSelected(true);
  voice.asrRunning = false; (presenter as any).deps.tts.isPlaying = true; speechStatus = "Responding";
  expect(presenter.snapshot()).toMatchObject({ robotSelectable: true, robotSelected: true, activity: "Idle", speech: { status: "Responding" } });
  selection.setEligible(false);
  expect(presenter.snapshot()).toMatchObject({ robotSelectable: false, robotSelected: false });
  vi.restoreAllMocks();
});

it("publishes a 350 ms emergency-stop latch while dispatching the request once", () => {
  vi.spyOn(SpecsCameraStream, "getInstance").mockReturnValue({ previewTexture: () => null } as any);
  const presenter = new UIPresenter(), emergencyStop = vi.fn();
  Object.assign(presenter, { deps: { emergencyStop, selection: new RobotSelection(),
    session: { view: () => ({ connection: "ready", state: null, nav: null }) },
    episode: { view: () => ({ phase: "idle" }), timing: () => ({}) } } });
  setMockTime(10); presenter.requestEmergencyStop();
  setMockTime(10.34); expect(presenter.snapshot().estopPressed).toBe(true);
  setMockTime(10.36); expect(presenter.snapshot().estopPressed).toBe(false);
  expect(emergencyStop).toHaveBeenCalledOnce(); vi.restoreAllMocks();
});

it("derives effective mode from shared facts without storing a host mirror", () => {
  const presenter = new UIPresenter();
  const shared = { mode: "agent" as "agent" | "manual" };
  const capability = { available: true };
  Object.assign(presenter, { deps: { session: { view: () => ({ interaction: shared, capabilities: { agent: capability } }) } } });
  expect(presenter.getOperatingMode()).toBe("agent");
  shared.mode = "manual"; expect(presenter.getOperatingMode()).toBe("manual");
  shared.mode = "agent"; capability.available = false;
  expect(presenter.getOperatingMode()).toBe("manual");
  expect(shared.mode).toBe("agent");
});

it("keeps the Agent menu during disconnect and uses the next authoritative mode on reconnect", () => {
  const presenter = new UIPresenter(), setMode = vi.fn();
  const agent = { connection: "ready", state: null, nav: null,
    interaction: { mode: "agent" }, capabilities: { agent: { available: true },
      localization: { available: true }, navigation: { nav_map: { available: false }, nav_goal: { available: false } },
      lidar: { available: false }, estop: { available: false } } } as unknown as ARModuleSessionState;
  const offline = { ...agent, connection: "disconnected", interaction: null, capabilities: null } as const;
  const manual = { ...agent, interaction: { ...agent.interaction!, mode: "manual" } } as const;
  let view: ARModuleSessionState = agent;
  Object.assign(presenter, { setupFlow: { completed: true }, deps: {
    session: { view: () => view, collaboration: { setMode } }, selection: new RobotSelection(),
    episode: { view: () => ({ phase: "idle" }), timing: () => ({}) },
  } });
  presenter.onSessionView(view, null);
  expect(presenter.snapshot().operatingMode).toBe("agent");
  view = offline;
  presenter.onSessionView(view, agent);
  expect(presenter.snapshot()).toMatchObject({ operatingMode: "agent", agentInputEnabled: false });
  view = manual;
  presenter.onSessionView(view, offline);
  expect(presenter.snapshot().operatingMode).toBe("manual");
  expect(setMode).not.toHaveBeenCalled();
});

it("does not derive expensive diagnostics while their page is hidden", () => {
  const presenter = new UIPresenter(), timing = vi.fn(() => ({})), diagnostics = vi.fn(() => "arm");
  let visible = false;
  Object.assign(presenter, { mainMenuView: { isDiagnosticsVisible: () => visible },
    deps: { previewTexture: () => null, selection: new RobotSelection(), manipulationDiagnostics: diagnostics,
      session: { view: () => ({ connection: "ready", state: null, nav: null }) },
      episode: { view: () => ({ phase: "idle", lastError: null }), timing } } });
  expect(presenter.snapshot().debugText).toBe("");
  expect(timing).not.toHaveBeenCalled(); expect(diagnostics).not.toHaveBeenCalled();
  visible = true;
  expect(presenter.snapshot().debugText).toContain("Arm capture: arm");
  expect(timing).toHaveBeenCalledOnce(); expect(diagnostics).toHaveBeenCalledOnce();
});

it.each([true, false])("restart preserves the shared owner and resets only fallback mode (shared=%s)", shared => {
  const presenter = new UIPresenter();
  const interaction = shared ? { mode: "agent" } : null;
  const start = vi.fn();
  Object.assign(presenter, { setupWizardPanel: {}, mainUIFrame: {},
    setupWizardController: { start }, setUIState: vi.fn(), sendPostWizardLidarDefault: vi.fn(),
    deps: { session: { view: () => ({ interaction, capabilities: { agent: { available: true } } }) },
      onModeChanged: vi.fn(), robotPresenter: { reset: vi.fn() } } });
  (presenter as any).performSetupRestart();
  expect(presenter.getOperatingMode()).toBe(shared ? "agent" : "manual");
  expect(start).toHaveBeenCalledWith(true);
  if (interaction) expect(interaction.mode).toBe("agent");
});

it("keeps the map open for an unselected read-only replay without enabling navigation", () => {
  vi.stubGlobal("getDeltaTime", () => 1 / 60);
  try {
    const presenter = new UIPresenter(), update = vi.fn(), animate = vi.fn(() => true);
    const capability = { available: true, reason: null }, unavailable = { available: false, reason: "Recording" };
    const view = { connection: "ready", hasTrackingOrigin: false, navigationMap: null, nav_goal: null,
      state: { robot_link: { motion_ready: false }, safety: { stopped: false } },
      capabilities: { navigation: { ...unavailable, nav_map: capability, nav_goal: unavailable } } };
    const visual = { animate, setControls: vi.fn(), place: vi.fn(), setRotation: vi.fn(), loading: vi.fn(), draw: vi.fn() };
    Object.assign(presenter, {
      setupFlow: { completed: true }, uiState: 1, navMapEnabled: true, navMapClickToWalk: true,
      initialMapHeading: null, navigationMap: { update, gesture: { viewport: { followingRobot: true }, diameterM: .22, compassEnabled: true, rotation: (angle: number) => angle } },
      navigationMapView: visual, navigationMapInput: { setEnabled: vi.fn(), layout: vi.fn(), tick: vi.fn() },
      mainMenuView: { navigationMapDock: () => ({ position: new vec3(), yaw: 0 }) },
      getOperatingMode: () => "manual", deps: { session: { view: () => view, collaboration: { snapshot: () => ({ blocked: true }) } },
        selection: { snapshot: () => ({ selected: false }) }, clientTrackingOriginStore: { T_map_tracking: null },
        cameraObject: { getTransform: () => ({ getWorldRotation: () => quat.quatIdentity() }) } },
    });
    (presenter as any).tickNavigationMap();
    expect(update).toHaveBeenCalledWith(true, null, false, true, expect.any(Number));
    expect(animate).toHaveBeenCalledWith(true, 1 / 60); expect(visual.loading).toHaveBeenCalled();
    view.connection = "disconnected";
    (presenter as any).tickNavigationMap();
    expect(update).toHaveBeenLastCalledWith(false, null, false, true, expect.any(Number));
    expect(animate).toHaveBeenLastCalledWith(true, 1 / 60);
    expect(visual.loading).toHaveBeenLastCalledWith(.22, false);
  } finally { vi.unstubAllGlobals(); }
});

it("retains the Agent row without granting control during a transport gap", () => {
  const presenter = new UIPresenter();
  const view = { connection: "disconnected", interaction: null };
  Object.assign(presenter, { deps: { session: { view: () => view } } });
  (presenter as any).modeController.observe({ interaction: { mode: "agent" }, capabilities: { agent: { available: true } } });
  expect(presenter.getAgentLabel()).toBe("Agent idle");
  expect(presenter.getOperatingMode()).toBe("manual");
});

it.each([
  { skippedSetup: true, debugEnabled: false },
  { skippedSetup: false, debugEnabled: true },
])("opens Agent locally without claiming robot authority with %o", flags => {
  const presenter = new UIPresenter(), setMode = vi.fn();
  const view = { connection: flags.skippedSetup ? "disconnected" : "ready",
    interaction: { mode: "manual" }, capabilities: { agent: { available: false } } };
  Object.assign(presenter, flags, { setupFlow: { completed: true },
    deps: { session: { view: () => view, collaboration: { setMode } }, onModeChanged: vi.fn() } });
  (presenter as any).selectMode("agent");
  expect(presenter.getOperatingMode()).toBe("agent");
  (presenter as any).selectMode("manual");
  expect(presenter.getOperatingMode()).toBe("manual");
  expect(setMode).not.toHaveBeenCalled();
  view.connection = "ready";
  view.capabilities.agent.available = true;
  (presenter as any).selectMode("agent");
  expect(setMode).toHaveBeenCalledOnce(); expect(setMode).toHaveBeenCalledWith("agent");
  expect(presenter.getOperatingMode()).toBe("manual");
  view.interaction.mode = "agent";
  expect(presenter.getOperatingMode()).toBe("agent");
});
