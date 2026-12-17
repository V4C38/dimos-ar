import { expect, it, vi } from "vitest";
vi.mock("SpectaclesUIKit.lspkg/Scripts/Components/ScrollWindow/ScrollWindow", () => ({ ScrollWindow: class {} }));
vi.mock("SpectaclesUIKit.lspkg/Scripts/Components/Slider/Slider", () => ({ Slider: class {} }));
vi.mock("../mocks/UIKit.ts", () => ({
  COLOR_WHITE: {}, setButtonSelected: vi.fn(), setButtonStyle: vi.fn(),
  SnapOS2Styles: { Ghost: "ghost", Primary: "primary" },
  getFrameComponent: (panel: { frame: unknown }) => panel.frame,
  isFrameInitialized: () => true,
  configureControlPanelFrame: (frame: { onlyInteractOnBorder: boolean }) => { frame.onlyInteractOnBorder = true; },
}));
import { setButtonStyle, setButtonSelected } from "../mocks/UIKit";
import { MainMenuView } from "../../Assets/Scripts/DimOSSpecsClient/presentation/MainMenuView";

it("enables runtime Frame body grabs and pins on native translation start", () => {
  const reachedControls = new Error("runtime controls construction reached");
  const createSceneObject = vi.fn()
    .mockReturnValueOnce({ setParent: vi.fn() })
    .mockImplementation(() => { throw reachedControls; });
  const button = vi.spyOn(MainMenuView.prototype as any, "button").mockImplementation(() => { throw reachedControls; });
  const frame = {
    initialize: vi.fn(), onlyInteractOnBorder: true, setUseFollow: vi.fn(), setFollowing: vi.fn(),
    onTranslationStart: { add: vi.fn() }, onTranslationEnd: { add: vi.fn() },
  };
  const callbacks = { onPin: vi.fn() };
  vi.stubGlobal("vec3", class { constructor(public x: number, public y: number, public z: number) {} });
  vi.stubGlobal("global", { scene: { createSceneObject } });
  try {
    expect(() => new MainMenuView({ frame } as any, callbacks as any)).toThrow(reachedControls);
    expect(frame.onlyInteractOnBorder).toBe(false);
    expect(frame.onTranslationStart.add).toHaveBeenCalledWith(callbacks.onPin);
    frame.onTranslationStart.add.mock.calls[0][0]();
    expect(callbacks.onPin).toHaveBeenCalledOnce();
  } finally {
    button.mockRestore();
    vi.unstubAllGlobals();
  }
});

function fixture() {
  const setState = vi.fn(), text = () => ({ text: "", textFill: {} });
  const field = () => ({ setText: vi.fn(), text: text(), window: { interactable: {} }, dispose: vi.fn() });
  const view = Object.assign(Object.create(MainMenuView.prototype), {
    localizationRoot: {}, lidarRoot: {}, navMapRoot: {}, capabilityKey: "false,false,false,true",
    mapToggle: { button: { inactive: false } }, mapClickToggle: { labelText: text(), button: {} },
    speedRoot: {}, speedSlider: {}, speedText: text(), speedValue: text(),
    callbacks: { onRecord: vi.fn(() => true), onRecordEnd: vi.fn(), onRetryMicrophone: vi.fn() },
    disposed: false, page: "main", showPage: vi.fn(), robot: { labelText: text(), button: {} }, status: text(),
    modeButtons: [{}, {}], setOperatingMode: vi.fn(), manual: {}, chat: {}, reply: field(), draft: field(), send: {}, clear: {},
    lidarButtons: [{}, {}, {}], sensorControls: [], rangeLabel: text(), range: text(), points: text(), sensorStatus: text(),
    realign: { labelText: text() }, setDebugModeToggle: vi.fn(), diagnostics: field(),
    stopLabel: text(), stop: { visual: { setState } }, stopNativeState: "hovered", stopLatched: false,
  }) as MainMenuView;
  const snapshot: any = { robotName: "Go2", robotConnectionText: "Connected", robotSelected: false, activity: "Idle",
    robotSelectable: false, operatingMode: "manual", agentAvailable: true, agentInputEnabled: false, speech: null, lidarAvailable: true, lidarMode: "off",
    lidarPreferences: { pointLimit: 1500, obstacleRangeM: 0.6, fullRangeM: 5 }, lidarReceived: 0, cameraStatus: "", trackingStatus: "", surfaceCount: "",
    debugEnabled: false, debugText: "", hasTrackingOrigin: true, estopAvailable: true, estopPressed: true, alignmentReview: false };
  return { view, setState, snapshot };
}

it("styles the map toggle from visibility independently of selection and map navigation", () => {
  const { view, snapshot } = fixture(), menu = view as any;
  Object.assign(snapshot, { navMapAvailable: true, navMapEnabled: true, navMapCanWalk: true });
  menu.capabilityKey = "false,false,true,true";
  for (const robotSelected of [false, true]) {
    view.apply({ ...snapshot, robotSelected });
    expect(menu.mapToggle.button.inactive).toBe(false);
    expect(setButtonStyle).toHaveBeenCalledWith(menu.mapToggle.button, "primary");
  }
  view.apply({ ...snapshot, navMapEnabled: false });
  expect(setButtonStyle).toHaveBeenCalledWith(menu.mapToggle.button, "ghost");
  expect(menu.mapClickToggle.button.inactive).toBe(false);
  menu.capabilityKey = "false,false,false,true";
  view.apply({ ...snapshot, navMapAvailable: false, navMapCanWalk: false });
  expect(menu.mapToggle.button.inactive).toBe(false);
  expect(menu.mapClickToggle.button.inactive).toBe(true);
});

it("applies the stop latch as a visual state and restores native hover without another press", () => {
  const h = fixture(); h.view.apply(h.snapshot); h.view.apply(h.snapshot);
  expect(h.setState.mock.calls).toEqual([["triggered"], ["triggered"]]);
  h.snapshot.estopPressed = false; h.view.apply(h.snapshot);
  expect(h.setState).toHaveBeenLastCalledWith("hovered");
  h.view.apply(h.snapshot); expect(h.setState).toHaveBeenCalledTimes(3);
  expect((h.view as any).robot.button.inactive).toBe(true);
});

it("disposes native registrations and generated fields once, ignoring later snapshots", () => {
  const h = fixture(), unsubscribe = vi.fn(), destroy = vi.fn(), dispose = vi.fn();
  Object.assign(h.view, { subscriptions: [unsubscribe], root: { destroy }, heightController: { dispose } });
  h.view.dispose(); h.view.dispose(); h.view.apply(h.snapshot);
  expect(unsubscribe).toHaveBeenCalledOnce(); expect(destroy).toHaveBeenCalledOnce(); expect(dispose).toHaveBeenCalledOnce();
  expect(h.setState).not.toHaveBeenCalled();
});

it("moves tab buttons and their hit targets as one layout row", () => {
  const setLocalPosition = vi.fn(), parent = {};
  const group = { setParent: vi.fn(), getTransform: () => ({ setLocalPosition }) };
  vi.stubGlobal("vec3", class { constructor(public x: number, public y: number, public z: number) {} });
  vi.stubGlobal("global", { scene: { createSceneObject: () => group } });
  const button = vi.fn((..._args: unknown[]) => ({ button: {} }));
  const view = Object.assign(Object.create(MainMenuView.prototype), {
    rowNodes: [], surface: vi.fn(), button,
  });
  try {
    view.tabs(parent, ["Off", "Obstacles", "Full"], 17, [vi.fn(), vi.fn(), vi.fn()]);
    expect(view.rowNodes).toContainEqual({ parent, node: group, y: 17 });
    expect(setLocalPosition).toHaveBeenCalledWith(expect.objectContaining({ y: 17 }));
    for (const call of button.mock.calls) expect(call[4]).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});


it("switches the main Stop label and eligibility from canonical resume facts", () => {
  const h = fixture(); h.snapshot.resumeOperation = true; h.snapshot.agentInputEnabled = false; h.snapshot.estopAvailable = false;
  h.view.apply(h.snapshot);
  expect((h.view as any).stopLabel.text).toBe("Resume operation");
  expect((h.view as any).stop.inactive).toBe(true);
  h.snapshot.estopAvailable = true; h.view.apply(h.snapshot);
  expect((h.view as any).stop.inactive).toBe(false);
  h.snapshot.resumeOperation = false; h.view.apply(h.snapshot);
  expect((h.view as any).stopLabel.text).toBe("EMERGENCY STOP");
});

it("captures a held draft for an unselected robot and releases only the owned dictation", () => {
  const h = fixture();
  const menu = h.view as any;
  h.snapshot.speech = { status: "Ready", recognitionAvailable: true, prompt: "", response: "", error: null };
  h.view.apply(h.snapshot);
  expect(menu.draft.window.interactable.enabled).toBe(false);
  menu.pressDictation();
  expect(menu.callbacks.onRecord).not.toHaveBeenCalled();
  expect(menu.callbacks.onRetryMicrophone).not.toHaveBeenCalled();

  h.snapshot.operatingMode = "agent"; h.snapshot.agentInputEnabled = true;
  h.view.apply(h.snapshot);
  expect(menu.draft.window.interactable.enabled).toBe(true);
  expect(menu.draft.setText).toHaveBeenLastCalledWith("Hold to record", false);

  menu.pressDictation();
  menu.pressDictation();
  expect(menu.callbacks.onRecord).toHaveBeenCalledOnce();
  menu.releaseDictation(false);
  menu.releaseDictation(true);
  expect(menu.callbacks.onRecordEnd.mock.calls).toEqual([[false]]);

  expect(setButtonSelected).toHaveBeenCalledWith(menu.send, false);
  h.snapshot.speech.prompt = "Go home";
  h.view.apply(h.snapshot);
  expect(menu.send.inactive).toBe(false);
  expect(setButtonSelected).toHaveBeenCalledWith(menu.send, true);
  h.snapshot.speech.status = "Transcribing…";
  h.view.apply(h.snapshot);
  expect(menu.send.inactive).toBe(true);
});

it("allows retry after a selected microphone failure and leaves automatic capture alone on release", () => {
  const h = fixture();
  const menu = h.view as any;
  h.snapshot.operatingMode = "agent"; h.snapshot.agentInputEnabled = true;
  h.snapshot.robotSelected = true;
  h.snapshot.speech = { status: "Ready", recognitionAvailable: true, prompt: "", response: "", retryMicrophone: true, error: "Microphone permission denied" };
  h.view.apply(h.snapshot);
  expect(menu.status.text).toBe("Microphone permission denied");
  expect(menu.draft.setText).toHaveBeenLastCalledWith("Retry microphone", false);

  menu.pressDictation();
  menu.releaseDictation(false);
  menu.releaseDictation(true);
  expect(menu.callbacks.onRetryMicrophone).toHaveBeenCalledOnce();
  expect(menu.callbacks.onRecord).not.toHaveBeenCalled();
  expect(menu.callbacks.onRecordEnd).not.toHaveBeenCalled();

  h.snapshot.speech.status = "Listening";
  h.snapshot.speech.error = null;
  h.view.apply(h.snapshot);
  expect(menu.draft.setText).toHaveBeenLastCalledWith("Listening", true);
  expect(menu.draft.window.interactable.enabled).toBe(false);
  h.snapshot.resumeOperation = true; h.snapshot.agentInputEnabled = false;
  h.snapshot.speech.status = "Ready";
  h.snapshot.speech.error = "Microphone permission denied";
  h.view.apply(h.snapshot);
  expect(menu.draft.window.interactable.enabled).toBe(false);
});

it("offers a held local microphone test in preview with Send disabled", () => {
  const h = fixture(), menu = h.view as any;
  Object.assign(h.snapshot, { agentAvailable: false, agentInputEnabled: false, agentPreviewAvailable: true,
    operatingMode: "agent", speech: { recognitionAvailable: true, prompt: "move" } });
  h.view.apply(h.snapshot);
  expect(menu.modeButtons[1].inactive).toBe(false);
  expect(menu.chat.enabled).toBe(true);
  expect(menu.reply.setText).toHaveBeenCalledWith("Connect to an agent-enabled robot to use voice.");
  expect(menu.draft.window.interactable.enabled).toBe(true);
  expect(menu.draft.setText).toHaveBeenLastCalledWith("Hold to test microphone · On device only", false);
  menu.pressDictation();
  h.snapshot.microphoneLevel = .25;
  h.view.apply(h.snapshot);
  expect(menu.draft.setText).toHaveBeenLastCalledWith("Mic level  |||||·····", false);
  menu.releaseDictation(false);
  expect(menu.callbacks.onRecordEnd).toHaveBeenCalledWith(false);
  expect(menu.send.inactive).toBe(true);
  h.snapshot.agentPreviewAvailable = false;
  h.view.apply(h.snapshot);
  expect(menu.modeButtons[1].inactive).toBe(true);
});
