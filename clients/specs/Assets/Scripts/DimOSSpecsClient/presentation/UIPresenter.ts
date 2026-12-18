import type { AgentLabel } from "DimOSARClient.lspkg/Scripts/DimOSARClient/agent/AgentDraftSession";
import type { LocalizationContext, ReadonlyFacts } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import type { ClientTrackingOriginStore } from "DimOSARClient.lspkg/Scripts/DimOSARClient/localization/ClientTracking";
import type { LocalizationCaptureEpisode } from "DimOSARClient.lspkg/Scripts/DimOSARClient/localization/LocalizationCaptureEpisode";
import { isAgentEnabled, OperatingModeController, isManualControlEnabled, localizationCaptureStatus, deriveSessionLinkPhase, robotConnectionLabel, sessionLinkTransitionLog, type SessionLinkPhase } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/ControlPanelPresentation";
import { inversePose, multiplyRotation, rotateVecByQuat } from "DimOSARClient.lspkg/Scripts/DimOSARClient/localization/ClientTracking";
import { SetupFlow } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/SetupFlow";
import { deriveRobotMarkerApplyInput, getRobotActivityState, type RobotSelection } from "DimOSARClient.lspkg/Scripts/DimOSARClient/robot/RobotPresentation";

import { LidarDisplayController } from "DimOSARClient.lspkg/Scripts/DimOSARClient/sensors/LidarDisplay";

import type { ARModuleSession, ARModuleSessionState } from "DimOSARClient.lspkg/Scripts/DimOSARClient/websocket/ARModuleSession";

import { SpecsAgentController } from "../agent/SpecsAgentController";
import type { IpRelayClient } from "../websocket/IpRelayClient";
import { DEFAULT_SCALE_ANIMATION_VERSION_KEY,nextAnimationVersion,scaleIn,scaleOut } from "../utilities/AnimationUtilities";
import type { SpecsWebSocketTransport } from "../websocket/SpecsWebSocketTransport";
import { type OperatingMode, type SpecsUISnapshot } from "./UIPresentationState";
import { MainMenuView } from "./MainMenuView";
import { RUNTIME_PANEL_SCALE } from "./SpecsPanelPresentation";
import type { RobotPresenter } from "./RobotPresenter";
import { SetupWizardController } from "./SetupWizardController";
import type { SpecsTextToSpeech } from "../agent/SpecsSpeechAdapters";

import { getFrameComponent,isFrameInitialized,placePanelInFront,statusToneColor } from "./UIKit";
import { HudMessageController } from "./HudMessageController";
import { WristMenuController } from "./WristMenuController";
import { SpecsMapSession } from "../navigation/SpecsMapGesture";
import { SpecsNavigationMapView } from "../navigation/SpecsNavigationMapView";
import { SpecsNavigationMapInput } from "../navigation/SpecsNavigationMapInput";
import { SPECS_LIDAR_MAX_POINTS } from "../sensors/PointCloudRenderer";

const EDITOR_MENU_SCALE = RUNTIME_PANEL_SCALE;
const SPECS_MENU_SCALE = RUNTIME_PANEL_SCALE;
const EDITOR_MENU_ANIM_DURATION = 0.35;
const SPECS_MENU_SCALE_IN_DURATION = 0.25;
const SPECS_MENU_SCALE_OUT_DURATION = 0.2;
const DEFAULT_LIDAR_PREFS = { pointLimit: SPECS_LIDAR_MAX_POINTS, obstacleRangeM: 0.6, fullRangeM: 5 };

type SetUIStateOptions = {
  immediate?: boolean;
};

export interface UIPresenterDeps {
  session: Pick<ARModuleSession, "view" | "start" | "stop" | "sendText" | "requestState" | "requestResumeOperation" | "collaboration" | "subscribeView" | "setNavigationMapViewport" | "submitNavigationMapGoal" | "cancelPendingNavigationMapGoal">;
  episode: LocalizationCaptureEpisode;
  transport: Pick<SpecsWebSocketTransport, "setUrl">;
  clientTrackingOriginStore: ClientTrackingOriginStore;
  robotPresenter: RobotPresenter;
  cameraObject: SceneObject;
  defaultWebsocketIp: string;
  ipRelayClient: Pick<IpRelayClient, "resolve">;
  setupWizardPanel: SceneObject;
  mainUIFrame: SceneObject;
  wristMenuRoot: SceneObject;
  previewTexture: () => Texture | null;
  selection: Pick<RobotSelection, "snapshot" | "toggle">;
  emergencyStop: () => void;
  onModeChanged: () => void;
  manipulationSpeed?: () => number;
  setManipulationSpeed?: (value: number) => void;
  manipulationEnabled?: () => boolean;
  manipulationDiagnostics?: () => string;
  speechController?: SpecsAgentController | null;
  tts?: SpecsTextToSpeech | null;
}

@component
export class UIPresenter extends BaseScriptComponent {
  @input
  setupWizardPanel: SceneObject;

  @input
  mainUIFrame: SceneObject;

  @input
  wristMenuRoot: SceneObject;

  private disposed = false;
  private readonly modeController = new OperatingModeController();
  private menuMotionEvent: SceneEvent | null = null;
  private deps: UIPresenterDeps | null = null;
  private lidarDisplay: LidarDisplayController | null = null;
  private debugEnabled = false;
  private skippedSetup = false;
  private previewingAgent = false;
  private setupWizardController: SetupWizardController | null = null;
  presencePanel() { return this.isSetupCompleted() ? this.mainMenuView?.presencePanel() ?? null : null; }
  private mainMenuView: MainMenuView | null = null;
  private navigationMap: SpecsMapSession | null = null;
  private navigationMapView: SpecsNavigationMapView | null = null;
  private navigationMapInput: SpecsNavigationMapInput | null = null;
  private navMapEnabled = false;
  private navMapClickToWalk = true;
  private initialMapHeading: number | null = null;
  private uiLogger = new HudMessageController();
  private wristMenuController: WristMenuController | null = null;
  private uiState = -1;
  private isEditorMode = false;
  private linkPhase: SessionLinkPhase = "disconnected";
  private setupFlow: SetupFlow | null = null;
  private get setupCompleted(): boolean { return this.setupFlow?.completed ?? false; }
  private stopPressedUntil = 0;
  private setupRestartPending: "restart" | "realign" | null = null;

  public getOperatingMode(): OperatingMode {
    const view = this.requireDeps().session.view();
    if (this.previewingAgent && this.canPreviewAgent(view)) return "agent";
    return this.modeController.effective(view);
  }

  private displayedMode(view: ARModuleSessionState): OperatingMode {
    return this.previewingAgent && this.canPreviewAgent(view) ? "agent" : this.modeController.displayed(view);
  }

  private canPreviewAgent(view: ARModuleSessionState): boolean {
    return this.setupCompleted && (this.skippedSetup || this.debugEnabled) &&
      view.capabilities?.agent.available !== true;
  }

  private selectMode(mode: OperatingMode): void {
    const deps = this.requireDeps(), view = deps.session.view();
    if (this.canPreviewAgent(view)) {
      this.previewingAgent = mode === "agent";
    } else {
      if (mode === "agent" && view.capabilities?.agent.available !== true) return;
      this.previewingAgent = false;
      this.modeController.set(view, mode, next => deps.session.collaboration.setMode(next));
    }
    deps.speechController?.syncEnabled();
    deps.onModeChanged();
  }

  public getDebugMode(): boolean {
    return this.debugEnabled;
  }

  public attachVoice(speechController: SpecsAgentController, tts: SpecsTextToSpeech): void {
    const deps = this.requireDeps();
    deps.speechController = speechController;
    deps.tts = tts;
  }

  public bind(deps: Omit<UIPresenterDeps, "setupWizardPanel" | "mainUIFrame" | "wristMenuRoot">): void {
    this.setupFlow = new SetupFlow(deps.session, deps.episode);
    const store = global.persistentStorageSystem.store;
    this.lidarDisplay = new LidarDisplayController(deps.session, {
      read: () => {
        try {
          const saved = store.getString("dimos.sensors.v1");
          if (!saved) return DEFAULT_LIDAR_PREFS;
          const preferences = JSON.parse(saved);
          return {
            pointLimit: Number.isFinite(preferences?.pointLimit)
              ? Math.min(preferences.pointLimit, SPECS_LIDAR_MAX_POINTS) : SPECS_LIDAR_MAX_POINTS,
            obstacleRangeM: Number.isFinite(preferences?.obstacleRangeM)
              ? preferences.obstacleRangeM : DEFAULT_LIDAR_PREFS.obstacleRangeM,
            fullRangeM: Number.isFinite(preferences?.fullRangeM)
              ? preferences.fullRangeM : DEFAULT_LIDAR_PREFS.fullRangeM,
            mode: preferences?.mode,
          };
        } catch { return DEFAULT_LIDAR_PREFS; }
      },
      write: preferences => store.putString("dimos.sensors.v1", JSON.stringify(preferences)),
    });
    this.deps = {
      ...deps,
      setupWizardPanel: this.setupWizardPanel,
      mainUIFrame: this.mainUIFrame,
      wristMenuRoot: this.wristMenuRoot,
    };
  }

  public start(): void {
    const deps = this.requireDeps();
    this.isEditorMode = global.deviceInfoSystem.isEditor();
    this.setupWizardController = new SetupWizardController({
      panel: this.setupWizardPanel,
      cameraObject: deps.cameraObject,
      previewTexture: deps.previewTexture,
      flow: this.setupFlow!,
      script: this,
      session: deps.session,
      episode: deps.episode,
      transport: deps.transport,
      clientTrackingOriginStore: deps.clientTrackingOriginStore,
      defaultWebsocketIp: deps.defaultWebsocketIp,
      hostStore: global.persistentStorageSystem.store,
      ipRelayClient: deps.ipRelayClient,
      onFinished: () => this.finishWizard(),
      onDismissToRuntime: () => this.finishWizard(),
    });
    this.bindRuntimeHud();
    this.mainMenuView?.setVisible(false);
    this.setupWizardController.start(false);
    if (this.isEditorMode) {
      this.mainUIFrame.enabled = false;
      return;
    }
    // Stay enabled at scale 0 so Frame.OnStart runs during the wizard. Disabling
    // here skips that start, and the first palm-up then initializes the frame
    // while reading followButton, which crashes the lens.
    this.mainUIFrame.getTransform().setLocalScale(new vec3(0, 0, 0));
  }

  public tick(dt: number): void {
    if (this.disposed) return;
    const pending = this.setupRestartPending;
    this.setupRestartPending = null;
    if (pending) this.performSetupRestart(pending);
    this.setupWizardController?.tick(dt);
    this.uiLogger.tick();
    this.deps?.speechController?.tick();
    if (!this.setupCompleted) {
      this.suspendNavigationMap();
      this.syncLidarSelection();
      return;
    }
    this.wristMenuController?.tick(dt);
    this.refreshHud();
    this.refreshRobotLabels();
    if (this.uiState !== 0 || this.mainUIFrame.enabled) this.mainMenuView?.apply(this.snapshot());
    this.mainMenuView?.tick(dt);
    this.tickNavigationMap();
  }

  public onSessionView(view: ARModuleSessionState, prevView: ARModuleSessionState | null): void {
    if (this.disposed) return;
    this.modeController.observe(view);
    const prevPhase = prevView ? deriveSessionLinkPhase(prevView) : this.linkPhase;
    const nextPhase = deriveSessionLinkPhase(view);
    this.linkPhase = nextPhase;
    if (view.capabilities?.agent.available) this.previewingAgent = false;
    this.setupWizardController?.onSessionViewChanged();

    const transition = sessionLinkTransitionLog(prevPhase, nextPhase);
    if (transition && this.setupCompleted) {
      this.uiLogger.show(
        transition.hudText,
        statusToneColor(transition.hudColor),
        transition.hudDurationS ?? null,
      );
    }

    this.lidarDisplay?.observe(view);
  }

  public invalidateSetupBaseline(): void { this.setupWizardController?.invalidateBaseline(); }

  public isAlignmentReviewPending(): boolean { return this.setupFlow?.alignmentReview?.pending === true; }

  public isSetupCompleted(): boolean {
    return this.setupCompleted;
  }

  public applyRoomPresentation(view: ARModuleSessionState): void {
    const deps = this.requireDeps();
    const origin = deps.clientTrackingOriginStore.T_map_tracking;
    const input = deriveRobotMarkerApplyInput({
      setupCompleted: this.setupCompleted,
      view,
      origin,
    });
    deps.robotPresenter.apply(input, {
      debugEnabled: this.debugEnabled,
    });
  }

  navigationMapDiagnostics() { return this.navigationMapView?.diagnostics() ?? null; }

  getLidarMode() { return this.lidarDisplay?.mode ?? "off"; }
  getLidarPreferences() { return this.lidarDisplay?.preferences ?? DEFAULT_LIDAR_PREFS; }
  snapshot(): SpecsUISnapshot {
    const deps = this.requireDeps(), view = deps.session.view();
    const diagnosticsVisible = this.mainMenuView?.isDiagnosticsVisible() === true;
    const capture = diagnosticsVisible ? localizationCaptureStatus(view, deps.episode.view(), getTime()) : null;
    const preview = deps.previewTexture?.() ?? null;
    const phase = deriveSessionLinkPhase(view);
    const selection = deps.selection.snapshot();
    return {
      localizationAvailable: deps.session.view().capabilities?.localization.available === true,
      manipulationAvailable: view.capabilities?.manipulation?.available === true,
      manipulationSpeed: deps.manipulationSpeed?.() ?? 0.5,
      manipulationEnabled: deps.manipulationEnabled?.() ?? false,
      robotConnectionText: robotConnectionLabel(phase),
      activity: getRobotActivityState(view, { asrRunning: deps.speechController?.asrRunning ?? false, ttsPlaying: deps.tts?.isPlaying ?? false }),
      hudText: this.uiLogger.snapshot?.text ?? "",
      hasTrackingOrigin: view.hasTrackingOrigin,
      cameraStatus: preview ? `Capturing · ${preview.getWidth()} × ${preview.getHeight()}` : "Not capturing",
      trackingStatus: "Tracking", surfaceCount: "—",
      robotName: view.hello?.robot.display_name ?? "Robot",
      robotSelected: selection.selected,
      robotSelectable: selection.eligible,
      operatingMode: this.displayedMode(view),
      agentAvailable: view.capabilities?.agent.available === true,
      agentInputEnabled: isAgentEnabled(view, this.setupCompleted, this.getOperatingMode()),
      agentPreviewAvailable: this.canPreviewAgent(view),
      microphoneLevel: deps.speechController?.microphoneLevel ?? null,
      speech: deps.speechController?.snapshot() ?? null,
      lidarAvailable: view.capabilities?.lidar.available === true, lidarMode: this.getLidarMode(),
      navMapAvailable: view.connection === "ready" && view.capabilities?.navigation.nav_map.available === true,
      navMapEnabled: this.navMapEnabled, navMapClickToWalk: this.navMapClickToWalk,
      navMapCanWalk: view.capabilities?.navigation.nav_goal.available === true,
      lidarPreferences: { ...this.getLidarPreferences() }, lidarReceived: view.lidar?.points.length ?? 0,
      debugEnabled: this.getDebugMode(),
      debugText: diagnosticsVisible ? `Arm capture: ${deps.manipulationDiagnostics?.() ?? "—"}\nMap: ${JSON.stringify(this.navigationMapDiagnostics())}\nPlayback: ${JSON.stringify(view.state?.playback ?? null)}\nLocalization timings: ${JSON.stringify(deps.episode.timing())}\nConnection: ${view.connection}\nLocalized: ${view.hasTrackingOrigin ? "Yes" : "No"}\nCapture: ${capture?.text}\n${deps.episode.view().lastError ?? ""}` : "",
      resumeOperation: view.state?.safety?.stopped === true,
      estopAvailable: view.state?.safety?.stopped ? view.state.safety.can_resume : view.capabilities?.estop.available === true,
      estopPressed: getTime() < this.stopPressedUntil,
      alignmentReview: this.setupFlow?.alignmentReview?.pending === true,
    };
  }
  requestEmergencyStop(): void {
    const deps = this.requireDeps();
    const safety = deps.session.view().state?.safety;
    if (safety?.stopped) {
      if (safety.can_resume) deps.session.requestResumeOperation();
      return;
    }
    deps.emergencyStop();
    this.stopPressedUntil = getTime() + 0.35;
  }
  closeMenu(): void { if (!this.deps?.selection.snapshot().selected) this.deps?.speechController?.endRecording(true); this.wristMenuController?.closeImmediate(); this.setUIState(0); }
  requestAlignmentReview(reason: string): void {
    this.setupFlow?.requestAlignmentReview(reason);
    placePanelInFront(this.mainUIFrame, this.requireDeps().cameraObject);
    if (this.wristMenuController) this.wristMenuController.showPinned();
    else {
      this.mainMenuView?.placed();
      this.mainMenuView?.setFrameFollowEnabled(true);
      this.setUIState(1);
    }
  }
  dismissAlignmentReview(): void {
    this.setupFlow?.dismissAlignmentReview();
    this.mainMenuView?.setFrameFollowEnabled(false);
    this.closeMenu();
  }
  rebaseLocalizationBaseline(context: ReadonlyFacts<LocalizationContext>): void { this.setupWizardController?.rebaseBaseline(context); }

  realign(): void {
    // Leave the native button dispatch before hiding its hierarchy.
    if (this.setupCompleted) this.setupRestartPending = "realign";
  }

  private mainUiFallbackScale(): number {
    return this.isEditorMode ? EDITOR_MENU_SCALE : SPECS_MENU_SCALE;
  }

  private prepareMainUiPlacementAnchor(): void {
    const panel = this.mainUIFrame;
    const scale = this.mainUiFallbackScale();
    const visibleScale = new vec3(scale, scale, scale);
    if (this.isEditorMode) {
      placePanelInFront(panel, this.requireDeps().cameraObject, -18);
      panel.enabled = true;
      panel.getTransform().setLocalScale(visibleScale);
      this.mainMenuView?.placed();
      return;
    }
    if (this.wristMenuRoot) {
      panel.getTransform().setWorldPosition(this.wristMenuRoot.getTransform().getWorldPosition());
    }
  }

  private finishWizard(): void {
    this.mainMenuView?.showPage("main");
    this.lidarDisplay?.resetPostSetup();
    const view = this.requireDeps().session.view();
    this.skippedSetup = view.connection !== "ready" || !view.hasTrackingOrigin;
    if (!view.hasTrackingOrigin && this.isEditorMode) {
      this.setUIState(1, { immediate: true });
    }
    this.applyRoomPresentation(view);
    print("UIPresenter: setup complete, robot presentation applied");
    if (this.isEditorMode) {
      this.prepareMainUiPlacementAnchor();
      this.setUIState(1);
    }
    this.syncLidarSelection();
    this.requestStateIfReady();
    this.refreshHud();
  }

  private requestStateIfReady(): void {
    const session = this.requireDeps().session;
    if (session.view().connection !== "ready") {
      return;
    }
    try {
      session.requestState();
    } catch (error) {
      print(`UIPresenter: requestState failed — ${error}`);
    }
  }

  private bindRuntimeHud(): void {
    const deps = this.requireDeps();
    const panel = this.mainUIFrame;
    this.mainMenuView = new MainMenuView(panel, {
      onRestart: () => this.restartSetup(),
      onSpeed: value => deps.setManipulationSpeed?.(value),
      onModeButtonPressed: mode => this.selectMode(mode),
      onEmergencyStop: () => this.requestEmergencyStop(),
      onRobot: () => deps.selection.toggle(),
      onClose: () => this.closeMenu(),
      onPin: () => { this.wristMenuController?.pin(); this.mainMenuView?.setFrameFollowEnabled(false); },
      onLidarMode: mode => this.lidarDisplay?.setMode(mode),
      onLidarRange: direction => this.lidarDisplay?.adjustRange(direction),
      onLidarPoints: direction => {
        if (direction < 0 || this.getLidarPreferences().pointLimit < SPECS_LIDAR_MAX_POINTS)
          this.lidarDisplay?.adjustPoints(direction);
      },
      onMapToggle: () => {
        this.navMapEnabled = !this.navMapEnabled;
        if (!this.navMapEnabled) {
          this.navigationMap?.update(false, null, false, this.navMapClickToWalk, getTime());
          this.navigationMapInput?.setEnabled(false);
        }
      },
      onMapClickToggle: () => {
        this.navMapClickToWalk = !this.navMapClickToWalk;
        this.navigationMap?.setClickToWalk(this.navMapClickToWalk);
      },
      onRealign: () => this.realign(),
      onDismissAlignment: () => this.dismissAlignmentReview(),
      onSound: enabled => deps.speechController?.draft.setAudioEnabled(enabled),
      onRecord: () => this.deps?.speechController?.beginRecording() ?? false,
      onRetryMicrophone: () => this.deps?.speechController?.draft.retry(),
      onRecordEnd: cancel => this.deps?.speechController?.endRecording(cancel),
      onSend: () => { this.deps?.speechController?.submit(); },
      onClear: () => this.deps?.speechController?.setDraft(""),
      onDebugModeChanged: (enabled) => {
        this.debugEnabled = enabled;
        if (!enabled && !this.skippedSetup && this.previewingAgent) {
          this.previewingAgent = false;
          deps.speechController?.syncEnabled();
          deps.onModeChanged();
        }
        this.refreshHud();
      },
    });

    this.navigationMap = new SpecsMapSession(deps.session, (message, state) => {
      this.uiLogger.show(message, statusToneColor(state === "error" ? "warn" : state === "success" ? "success" : "neutral"), null);
    });
    this.configureMenuMotion(panel);
    this.refreshHud();
  }

  private restartSetup(): void {
    // Leave the native button's trigger dispatch before disabling its hierarchy.
    this.setupRestartPending = "restart";
  }

  private performSetupRestart(action: "restart" | "realign"): void {
    const controller = this.setupWizardController;
    if (!controller) {
      throw new Error("UIPresenter: setup wizard controller missing");
    }
    nextAnimationVersion(this.setupWizardPanel, DEFAULT_SCALE_ANIMATION_VERSION_KEY);
    this.lidarDisplay?.resetSetup();
    this.wristMenuController?.closeImmediate();
    this.setUIState(0, { immediate: true });
    const deps = this.requireDeps();
    if (action === "restart") {
      this.skippedSetup = this.previewingAgent = false;
      this.modeController.reset(deps.session.view());
    }
    deps.speechController?.reset();
    if (action === "restart") deps.onModeChanged();
    this.refreshHud();
    deps.robotPresenter.reset();
    if (action === "realign") controller.realign();
    else controller.start(true);
  }

  private syncLidarSelection(): void { this.lidarDisplay?.syncSetup(false); }

  public suspendNavigationMap(): void {
    this.navigationMapInput?.setEnabled(false);
    this.navigationMap?.update(false, null, false, this.navMapClickToWalk, getTime());
    this.navigationMapView?.setVisible(false);
    this.initialMapHeading = null;
  }
  ownsMapFace(object: SceneObject): boolean { return this.navigationMapInput?.ownsFace(object) === true; }
  ownsMapControl(object: SceneObject): boolean { return this.navigationMapInput?.ownsControl(object) === true; }

  private tickNavigationMap(): void {
    const map = this.navigationMap;
    if (!map) return;
    const deps = this.requireDeps(), view = deps.session.view();
    const available = view.connection === "ready" && view.capabilities?.navigation.nav_map.available === true;
    const dock = this.mainMenuView?.navigationMapDock();
    const open = this.setupCompleted && this.uiState !== 0 && this.navMapEnabled && !!dock;
    if (open && !this.navigationMapView) {
      const visual = new SpecsNavigationMapView(this.mainUIFrame.getParent());
      visual.setVisible(false);
      this.navigationMapView = visual;
      this.navigationMapInput = new SpecsNavigationMapInput(visual.root, visual.dataRoot, map.gesture, visual,
        undefined, () => this.wristMenuController?.sourceHand() ?? null);
      this.navigationMapInput.setEnabled(false);
    }
    const visual = this.navigationMapView;
    if (!visual) return;
    const controls = isManualControlEnabled(view, this.setupCompleted, false, false, this.getOperatingMode());
    const canSend = available && controls && view.capabilities?.navigation.nav_goal.available === true &&
      view.state?.safety?.stopped !== true && !deps.session.collaboration.snapshot().blocked;
    const now = getTime(), dt = Math.min(0.1, Math.max(0, getDeltaTime()));
    const snapshot = map.update(open && available, available ? view.navigationMap : null, canSend, this.navMapClickToWalk, now);
    const interactive = visual.animate(open, dt);
    this.navigationMapInput?.setEnabled(interactive);
    if (!open || !dock) return;
    visual.place(dock.position, dock.yaw, map.gesture.diameterM);
    const forward = deps.cameraObject.getTransform().getWorldRotation().multiplyVec3(new vec3(0, 0, -1));
    if (this.initialMapHeading === null && forward.x * forward.x + forward.z * forward.z >= 1e-6)
      this.initialMapHeading = Math.atan2(-forward.x, -forward.z);
    let angle = this.initialMapHeading ?? dock.yaw;
    const origin = deps.clientTrackingOriginStore.T_map_tracking;
    if (origin && snapshot && origin.shared_frame_id === snapshot.shared_frame_id && origin.odom_reference_id === snapshot.odom_reference_id) {
      const inverse = inversePose({ position: [0, 0, 0], orientation: [...origin.orientation] });
      const [east, north] = rotateVecByQuat(multiplyRotation(inverse.orientation, [...snapshot.map_odom_rotation]), [1, 0, 0]);
      if (Math.hypot(east, north) >= 1e-6) angle = Math.atan2(north, east);
    }
    const rotation = map.gesture.rotation(Math.PI / 2 + angle - dock.yaw);
    visual.setRotation(rotation);
    this.navigationMapInput?.layout(snapshot);
    const diameterBeforeInput = map.gesture.diameterM;
    this.navigationMapInput?.tick(now, dt, rotation);
    const deltaRadiusCm = (map.gesture.diameterM - diameterBeforeInput) * 50 * 0.75;
    if (deltaRadiusCm !== 0) {
      const shift = new vec3(-Math.sin(dock.yaw) * deltaRadiusCm, 0, -Math.cos(dock.yaw) * deltaRadiusCm);
      const transform = this.mainUIFrame.getTransform();
      transform.setWorldPosition(transform.getWorldPosition().add(shift));
      this.wristMenuController?.shiftPlacement(shift);
      visual.place(dock.position.add(shift), dock.yaw, map.gesture.diameterM);
      this.navigationMapInput?.layout(snapshot);
    }
    visual.setControls(map.gesture.compassEnabled, map.gesture.viewport.followingRobot);
    if (snapshot) visual.draw(snapshot, map.gesture.viewport, map.gesture.diameterM, map.gesture.ghost,
      this.debugEnabled, view.hello?.robot ?? null);
    else visual.loading(map.gesture.diameterM, available);
  }

  private refreshHud(): void {
    this.requireDeps();
    this.deps?.speechController?.syncEnabled();
    this.syncLidarSelection();
  }

  getAgentLabel(): AgentLabel | null {
    const mode = this.displayedMode(this.requireDeps().session.view());
    return this.deps?.speechController?.draft.agentLabel(mode) ?? (mode === "agent" ? "Agent idle" : null);
  }

  private refreshRobotLabels(): void {
    const deps = this.requireDeps();
    deps.robotPresenter.refreshLabels(this.debugEnabled, deps.session.view(), this.getAgentLabel());
  }

  private configureMenuMotion(panel: SceneObject): void {
    const deferEvent = this.createEvent("UpdateEvent");
    this.menuMotionEvent = deferEvent;
    deferEvent.bind(() => {
      if (this.disposed || !isFrameInitialized(getFrameComponent(panel))) {
        return;
      }
      deferEvent.enabled = false;
      if (this.isEditorMode) {
        this.mainMenuView?.applyEditorFrameMotion();
        panel.getTransform().setLocalScale(
          new vec3(EDITOR_MENU_SCALE, EDITOR_MENU_SCALE, EDITOR_MENU_SCALE),
        );
        return;
      }
      this.mainMenuView?.applySpecsFrameMotion();
      this.ensureWristMenuController(panel);
    });
  }

  private ensureWristMenuController(panel: SceneObject): void {
    if (this.isEditorMode || this.wristMenuController || !this.wristMenuRoot) {
      return;
    }
    this.wristMenuController = new WristMenuController({
      panel,
      anchorRoot: this.wristMenuRoot,
      cameraObject: this.requireDeps().cameraObject,
      centerOffsetCm: () => (76 - (getFrameComponent(panel)?.totalSize.y ?? 76)) * SPECS_MENU_SCALE / 2,
      onBeforeShow: () => {
        this.mainMenuView?.applySpecsFrameMotion();
        this.requestStateIfReady();
      },
      onMenuShow: () => { this.mainMenuView?.placed(); this.setUIState(1); },
      keepOpen: () => this.navigationMapInput?.isCapturingOrPressed() === true,
      canRecall: () => !this.mainMenuView?.isDragging() && !this.isAlignmentReviewPending(),
      onRecall: () => this.mainMenuView?.placed(),
      onMenuHide: (immediate) => { this.mainMenuView?.setFrameFollowEnabled(false); this.setUIState(0, { immediate }); },
      onPin: () => this.mainMenuView?.setFrameFollowEnabled(false),
    });
    if (this.isAlignmentReviewPending()) {
      placePanelInFront(panel, this.requireDeps().cameraObject);
      this.wristMenuController.showPinned();
    }
  }

  private setUIState(state: number, options?: SetUIStateOptions): void {
    const immediate = options?.immediate ?? false;
    if (!immediate && this.uiState === state) {
      return;
    }
    this.uiState = state;
    const panel = this.mainUIFrame;
    this.mainMenuView?.setVisible(state !== 0);
    if (immediate) nextAnimationVersion(panel, DEFAULT_SCALE_ANIMATION_VERSION_KEY);
    const menuScale = this.isEditorMode ? EDITOR_MENU_SCALE : SPECS_MENU_SCALE;
    const visibleScale = new vec3(menuScale, menuScale, menuScale);
    if (state === 0) {
      if (immediate) {
        panel.enabled = false;
        panel.getTransform().setLocalScale(new vec3(0, 0, 0));
        return;
      }
      scaleOut(
        panel,
        this.isEditorMode ? EDITOR_MENU_ANIM_DURATION : SPECS_MENU_SCALE_OUT_DURATION,
      );
      return;
    }
    if (immediate) {
      panel.enabled = true;
      panel.getTransform().setLocalScale(visibleScale);
    } else {
      scaleIn(
        panel,
        this.isEditorMode ? EDITOR_MENU_ANIM_DURATION : SPECS_MENU_SCALE_IN_DURATION,
        visibleScale,
      );
    }
    this.requestStateIfReady();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.setupRestartPending = null;
    if (this.menuMotionEvent) { this.menuMotionEvent.enabled = false; this.removeEvent(this.menuMotionEvent); this.menuMotionEvent = null; }
    nextAnimationVersion(this.setupWizardPanel, DEFAULT_SCALE_ANIMATION_VERSION_KEY);
    nextAnimationVersion(this.mainUIFrame, DEFAULT_SCALE_ANIMATION_VERSION_KEY);
    this.setupWizardController?.dispose();
    this.navigationMapInput?.dispose(); this.navigationMapInput = null;
    this.navigationMap?.dispose(); this.navigationMap = null;
    this.navigationMapView?.dispose(); this.navigationMapView = null;
    this.mainMenuView?.dispose();
    this.setupWizardController = null; this.mainMenuView = null; this.wristMenuController = null;
    this.deps = null;
  }

  private requireDeps(): UIPresenterDeps {
    if (!this.deps) {
      throw new Error("UIPresenter.bind() must be called before use");
    }
    return this.deps;
  }
}
