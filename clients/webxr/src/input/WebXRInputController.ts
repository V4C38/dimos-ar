import { ManipulationInputCapture, ManipulationPressEdges } from "@dimos-ar-client/manipulation/ManipulationInput";
import { FingertipButtons, navigationSurfaceHits, planeNormalFromPose, type FloorPlane, XRBlocksRayInteraction, preferredPointer, InteractionCapture } from "./WebXRInteraction";
import { ViewerPanelPlacement, isMenuButtonPressed, MenuAnchorController, PalmMenuGate, palmUpDot } from "../presentation/PanelInteraction";
import * as THREE from "three";
import * as xb from "xrblocks";

import { reportDiagnostic } from "../diagnostics/Diagnostics";
import type { WebXRManipulationController } from "../manipulation/WebXRManipulationController";
import type { WebXRNavigationController } from "../navigation/WebXRNavigationController";
import type { WebXRRobotPresenter } from "../presentation/WebXRRobotPresenter";
import type { WebXRUIPresenter } from "../presentation/WebXRUIPresenter";
import type { CameraPreviewFrame } from "../presentation/SetupCameraPreviewView";
import type { AgentDraftSession } from "@dimos-ar-client/agent/AgentDraftSession";
import type { BrowserMicrophonePermission } from "../agent/BrowserMicrophonePermission";
import type { Vec3 } from "@dimos-ar-client/ClientContracts";
import { webxrToClientTrackingPoint } from "../utilities/WebXRCoordinates";
import { sphereRayPoint, type JoystickNavigationController, type JoystickAxes } from "@dimos-ar-client/navigation/NavigationCommands";

import type { ScrollableTextView } from "../presentation/TextViews";
import { MainMenuView } from "../presentation/MainMenuView";

import { WebXRNavigationMap, type NavigationMapPorts } from "../navigation/WebXRNavigationMap";
import { InteractionSoundController } from "../presentation/InteractionSoundController";

import { WebXRHandStyle } from "./WebXRHandStyle";
import { worldMarkerHover } from "@dimos-ar-client/presentation/WorldPresentation";

/** Platform input depends on commands and the facts it presents, never the composition root. */
export interface WebXRInputPorts {
  manipulation: Pick<WebXRManipulationController, "owns" | "action" | "begin" | "beginPanel" | "hold"> & {
    interaction: Pick<WebXRManipulationController["interaction"], "dragging" | "retainingFeedback" | "setSpeedScale" | "speedScale">;
    renderer: Pick<WebXRManipulationController["renderer"],
      "controlsView" | "eeHovered" | "handDragging" | "handle" |
      "hoveredAction" | "hoveredLink" | "panel" | "pinned">;
  };
  navigation: Pick<WebXRNavigationController, "cancelDrag" | "isDragging"> & {
    interaction: Pick<WebXRNavigationController["interaction"], "snapshot" | "beginGesture">;
    marker: Pick<WebXRNavigationController["marker"], "cancelObject" | "cancelVisible" | "object" | "setHovered" | "update">;
  };
  robot: Pick<WebXRRobotPresenter, "object" | "collider" | "markerCollider" | "floorWorldY" | "ownsTarget" | "setHovered" |
    "relocalizeTarget" | "relocalizeVisible" | "updateRelocalize" | "hideRelocalize">;
  ui: Pick<WebXRUIPresenter,
    "snapshot" | "setupCompleted" | "setupCelebrating" | "alignmentReview" | "menuOpen" | "debugEnabled" |
    "surfaceCount" | "navMapEnabled" | "navMapClickToWalk" | "nextSetup" | "previousSetup" | "retryConnection" | "toggleMenu" |
    "setOperatingMode" | "setLidarMode" | "adjustLidarRange" | "adjustLidarPoints" |
    "dismissAlignmentReview" | "restartLocalization">;
  speech: Pick<AgentDraftSession, "setAudioEnabled" | "isSpeaking" | "snapshot" | "beginRecording" | "retry" | "setDraft" | "submitTyped">;
  originStore: { readonly hasTrackingOrigin: boolean; readonly T_map_tracking?: { readonly shared_frame_id: string; readonly odom_reference_id: string; readonly orientation: readonly number[] } | null };
  session: { view(): { capabilities: { navigation: { available: boolean } } | null } };
  joystick: JoystickNavigationController;
  navigationMapPorts?: NavigationMapPorts;
  navigationMapCanSend?(): boolean;
  restartSetup(): void;
  realign(): void;
  cameraPreview(): CameraPreviewFrame | null;
  controlsEnabled(): boolean;
  navigationControlsEnabled(): boolean;
  navigationMarkerEnabled?(): boolean;
  isRobotSelected(): boolean;
  toggleRobotSelection(): void;
  holdNavigation(from: Vec3, direction: Vec3, planes: readonly FloorPlane[], sourceId?: string): void;
  releaseNavigation(from: Vec3, direction: Vec3, planes: readonly FloorPlane[], sourceId?: string): void;

  loseInput(completeDictation?: boolean): void;
  emergencyStop(): void;
  cancelNavigation(): void;
}

type InputSource = xb.SelectEvent["target"];
type PrimaryGesture =
  | { kind: "navigationMap"; source: InputSource; target: THREE.Object3D; direct: boolean }
  | { kind: "mapControl"; source: InputSource }
  | { kind: "sphere"; source: InputSource; reach: number | null; pending: boolean }
  | { kind: "navigation"; source: InputSource }
  | { kind: "arm"; source: InputSource }
  | { kind: "armPanel"; source: InputSource; grip: boolean }
  | { kind: "panel"; source: InputSource; grip: boolean }
  | { kind: "slider"; source: InputSource; object: THREE.Object3D; drag: xb.FreestandingSlider }
  | { kind: "scroll"; source: InputSource; view: ScrollableTextView; startY: number; offset: number; bar: boolean }
  | { kind: "ui"; source: InputSource };

export type InputEndReason = "release" | "cancelled" | "source-lost" | "tracking-lost" | "mode-change" | "suspend" | "stop" | "dispose";
type TouchContact = { object: THREE.Mesh; point: THREE.Vector3; distance: number };

/** One semantic owner; SDK ray/direct captures are mechanisms retired by its lifecycle. */
export class WebXRInputSession {
  private primary: PrimaryGesture | null = null;
  get navigationMapHold() { return this.primary?.kind === "navigationMap" ? this.primary : null; }
  get mapControlHold() { return this.primary?.kind === "mapControl" ? this.primary.source : null; }
  get sphereHold() { return this.primary?.kind === "sphere" ? this.primary : null; }
  get worldHold() { return this.primary?.kind === "navigation" ? this.primary.source : null; }

  get panelHold() { return this.primary?.kind === "panel" ? this.primary.source : null; }
  get panelGrip() { return this.primary?.kind === "panel" && this.primary.grip; }
  get manipulationHold() { return this.primary?.kind === "arm" || this.primary?.kind === "armPanel" ? this.primary.source : null; }
  get robotPanelGrip() { return this.primary?.kind === "armPanel" && this.primary.grip; }
  get speedHold() { return this.primary?.kind === "slider" ? this.primary.object : null; }
  get speedDrag() { return this.primary?.kind === "slider" ? this.primary.drag : null; }
  get scrollHold() { return this.primary?.kind === "scroll" ? this.primary : null; }
  get hasActiveGesture() { return this.primary !== null; }
  get uiGrab() { return !!this.primary && ["ui", "slider", "scroll", "panel", "navigationMap"].includes(this.primary.kind); }
  private secondaryPressed = false;
  private readonly pressEdges = new ManipulationPressEdges();
  private readonly manipulationCapture = new ManipulationInputCapture();
  private readonly gripperPresses = new Set<xb.SelectEvent["target"]>();
  private readonly physicalPinches = new Set<InputSource>();
  private readonly capture = new InteractionCapture<InputSource>();
  private readonly touches: FingertipButtons<InputSource>;
  private cancellationReason: InputEndReason | null = null;
  constructor(dispatch: (source: InputSource, contact: TouchContact, start: boolean, cancelled: boolean) => void) {
    this.touches = new FingertipButtons({
      start: (source, contact) => dispatch(source, contact, true, false),
      end: (source, contact, cancelled) => dispatch(source, contact, false, cancelled),
    });
  }
  get owner(): InputSource | null { return this.capture.owner; }
  get endReason(): InputEndReason | null { return this.cancellationReason; }
  begin(gesture: PrimaryGesture): boolean {
    if (this.capture.owner !== gesture.source) return false;
    this.primary = gesture;
    return true;
  }
  transferMap(source: InputSource, target: THREE.Object3D, direct: boolean): void {
    this.capture.transfer(source);
    this.primary = { kind: "navigationMap", source, target, direct };
  }
  cancelNavigation(): void {
    if (this.primary?.kind !== "navigation") return;
    this.primary = null;
    this.capture.cancel();
  }
  authorize(source: InputSource, object: object | undefined): boolean { return this.capture.press(source, object); }
  activate(id: number, target: object): boolean { return this.capture.activate(id, target); }
  retireAuthorization(): void { this.capture.cancel(); }
  observePress(sourceId: string, pressed: boolean): boolean { return this.pressEdges.observe(sourceId, pressed); }
  observeSecondaryPress(pressed: boolean): boolean {
    const rising = pressed && !this.secondaryPressed;
    this.secondaryPressed = pressed;
    return rising;
  }
  beginArmCapture(sourceId: string): void { this.manipulationCapture.begin(sourceId); }
  pressGripper(source: InputSource, sourceId: string): boolean {
    if (!this.manipulationCapture.pressGripper(sourceId)) return false;
    this.gripperPresses.add(source);
    return true;
  }
  releaseGripper(source: InputSource, sourceId: string): boolean {
    if (!this.gripperPresses.delete(source)) return false;
    this.manipulationCapture.release(sourceId);
    return true;
  }
  physicalPinch(source: InputSource, pressed: boolean): void {
    if (pressed) this.physicalPinches.add(source);
    else this.physicalPinches.delete(source);
  }
  ownsTouch(source: InputSource): boolean { return this.touches.owns(source); }
  releaseTouch(source: InputSource): void { this.touches.release(source); }
  sampleTouch(source: InputSource, tip: THREE.Vector3 | null, targets: THREE.Mesh[], eligible: (object: THREE.Object3D, point: THREE.Vector3) => boolean): void {
    this.touches.update(source, tip, targets, eligible, this.physicalPinches.has(source));
  }
  finish(reason: InputEndReason, adapters: { releaseMechanisms(): void; notifyDomain(complete: boolean): void }): void {
    this.physicalPinches.clear();
    this.gripperPresses.clear();
    this.manipulationCapture.reset();
    this.primary = null;
    this.secondaryPressed = false;
    adapters.releaseMechanisms();
    if (reason === "release" && this.capture.owner) this.capture.release(this.capture.owner);
    else this.capture.cancel();
    if (reason !== "suspend") adapters.notifyDomain(reason === "release");
  }
  cancelTouches(reason: InputEndReason): void {
    this.cancellationReason = reason;
    try { this.touches.cancel(); }
    finally { this.cancellationReason = null; }
  }
}

/** Panel placement and summoning have no robot gesture lifecycle state. */
export class PanelInputPresenter {
  private menuWasPressed = false;
  private reviewWasVisible = false;
  private setupWasVisible = false;
  readonly setupPlacement = new ViewerPanelPlacement();
  private menuWasVisible = false;
  private readonly palmGates = new Map<XRHandedness, PalmMenuGate>();
  readonly menuAnchor = new MenuAnchorController();
  private palmPlacement: "attached" | "pinned" | null = null;
  private session: XRSession | null = null;
  constructor(private readonly ui: WebXRInputPorts["ui"], private readonly menu: () => MainMenuView | null,
    private readonly holdingPanel: () => boolean, private readonly captured: () => boolean) {}
  detachAnchor(): void {
    this.menuAnchor.detach();
    this.palmPlacement = "pinned";
  }
  offsetForNavigationMapResize(deltaRadius: number): void {
    const menu = this.menu();
    if (!menu) return;
    const panel = menu.panel;
    const { yaw } = menu.navigationMapDock();
    const offset = new THREE.Vector3(-Math.sin(yaw) * deltaRadius, 0, -Math.cos(yaw) * deltaRadius);
    this.menuAnchor.shift(offset);
    const world = panel.getWorldPosition(new THREE.Vector3()).add(offset);
    panel.position.copy(panel.parent ? panel.parent.worldToLocal(world) : world);
  }
  inputSourcesChanged(session: XRSession | null): void {
    this.session = session;
    for (const [handedness, gate] of this.palmGates) {
      if (!Array.from(session?.inputSources ?? []).some(source => source.hand && source.handedness === handedness)) gate.reset();
    }
    if (this.menuAnchor.source && !Array.from(session?.inputSources ?? []).includes(this.menuAnchor.source)) {
      this.menuAnchor.detach();
      this.palmPlacement = null;
    }
  }
  reset(): void {
    this.reviewWasVisible = this.setupWasVisible = this.menuWasVisible = false;
    for (const gate of this.palmGates.values()) gate.reset();
    this.menuAnchor.detach();
    this.palmPlacement = null;
  }
  update(session: XRSession, frame: XRFrame, reference: XRReferenceSpace, p: DOMPointReadOnly, q: DOMPointReadOnly, deltaS: number) {
    this.session = session;
    const summoner = Array.from(this.session.inputSources).find(source => source.gamepad && isMenuButtonPressed(source.gamepad.buttons));
    const menu = Boolean(summoner);
    if (menu && !this.menuWasPressed) {
      this.ui.toggleMenu();
      if (this.ui.menuOpen && summoner) this.anchorMenu(summoner, frame, reference, p);
      else this.menuAnchor.detach();
      this.palmPlacement = null;
    }
    this.menuWasPressed = menu;
    this.syncPalm(frame, reference, p);
    const snap = this.ui.snapshot();
    const reviewVisible = snap.alignmentReview?.pending === true;
    const setupVisible = !snap.setupCompleted || snap.setupCelebrating === true || reviewVisible;
    const setupOpening = setupVisible && (!this.setupWasVisible || reviewVisible !== this.reviewWasVisible);
    this.reviewWasVisible = reviewVisible;
    const visible = snap.menuOpen || setupVisible;
    if (setupVisible && this.menu()) {
      this.menuAnchor.detach();
      this.palmPlacement = null;
      if (setupOpening) this.setupPlacement.begin();
      if (!this.holdingPanel()) this.setupPlacement.update(this.menu()!.panel, new THREE.Vector3(p.x, p.y, p.z), new THREE.Quaternion(q.x, q.y, q.z, q.w), deltaS, setupOpening);
    } else {
      if (visible && !this.menuWasVisible && !this.menuAnchor.source) this.placeMenuInFront(p, q);
      if (visible && this.menuAnchor.source) {
        const pose = this.anchorPose(this.menuAnchor.source, frame, reference);
        if (pose && this.menu()) this.menuAnchor.update(pose.position, new THREE.Vector3(p.x, p.y, p.z), this.menu()!.panel, deltaS, pose.orientation);
      }
    }
    this.setupWasVisible = setupVisible;
    if (!visible) {
      this.menuAnchor.detach();
      this.palmPlacement = null;
    }
    if (visible && !this.menuWasVisible) {
      reportDiagnostic("panel-visible", {
        position: this.menu()?.panel.position.toArray(),
        input: Array.from(this.session.inputSources).map(source => ({ handedness: source.handedness, hand: Boolean(source.hand), controller: Boolean(source.gamepad) })),
      });
    }
    this.menuWasVisible = visible;
    return snap;
  }
  private placeMenuInFront(p: DOMPointReadOnly, q: DOMPointReadOnly, alpha = 1): void {
    const panel = this.menu()?.panel;
    if (!panel) return;
    const orientation = new THREE.Quaternion(q.x, q.y, q.z, q.w);
    const eye = new THREE.Vector3(p.x, p.y, p.z);
    const target = new THREE.Vector3(0, 0, -0.9).applyQuaternion(orientation).add(eye);
    target.y -= 0.18;
    const rotation = new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().lookAt(eye, target, new THREE.Vector3(0, 1, 0)),
    );
    panel.position.lerp(target, alpha);
    panel.quaternion.slerp(rotation, alpha);
  }

  private anchorPose(source: XRInputSource, frame: XRFrame, reference: XRReferenceSpace): { position: THREE.Vector3; orientation: THREE.Quaternion } | null {
    const wrist = source.hand?.get("wrist");
    const pose = wrist ? frame.getJointPose?.(wrist, reference) : frame.getPose?.(source.gripSpace ?? source.targetRaySpace, reference);
    if (!pose) return null;
    const { position, orientation } = pose.transform;
    return { position: new THREE.Vector3(position.x, position.y, position.z),
      orientation: new THREE.Quaternion(orientation.x, orientation.y, orientation.z, orientation.w) };
  }

  private anchorMenu(source: XRInputSource, frame: XRFrame, reference: XRReferenceSpace, eye: DOMPointReadOnly, instant = false): void {
    const pose = this.anchorPose(source, frame, reference);
    const panel = this.menu()?.panel;
    if (!pose || !panel) return;
    const viewer = new THREE.Vector3(eye.x, eye.y, eye.z);
    this.menuAnchor.attach(source, pose.position, viewer, pose.orientation, panel);
    if (instant) this.menuAnchor.update(pose.position, viewer, panel, Infinity, pose.orientation);
  }

  private syncPalm(frame: XRFrame, reference: XRReferenceSpace, eye: DOMPointReadOnly): void {
    const sources = Array.from(this.session?.inputSources ?? []).filter(source => source.hand);
    for (const source of sources) {
      const gate = this.palmGates.get(source.handedness) ?? new PalmMenuGate();
      this.palmGates.set(source.handedness, gate);
      const joints = new Map<string, THREE.Vector3>();
      for (const name of ["wrist", "index-finger-metacarpal", "middle-finger-metacarpal", "pinky-finger-metacarpal", ...["middle", "ring"].flatMap(finger => [`${finger}-finger-phalanx-proximal`, `${finger}-finger-phalanx-intermediate`, `${finger}-finger-tip`])]) {
        const space = source.hand?.get(name as XRHandJoint);
        const pose = space && frame.getJointPose?.(space, reference);
        if (pose) joints.set(name, new THREE.Vector3(pose.transform.position.x, pose.transform.position.y, pose.transform.position.z));
      }
      const changed = gate.update(palmUpDot(source.handedness, joints), performance.now() / 1000);
      if (!this.ui.setupCompleted || this.ui.setupCelebrating || this.ui.alignmentReview?.pending) continue;
      const recalling = this.ui.menuOpen && this.palmPlacement === "pinned" && !this.holdingPanel() && !this.captured();
      if (changed && gate.isOpen && (!this.ui.menuOpen || recalling)) {
        this.anchorMenu(source, frame, reference, eye, recalling);
        if (!recalling) this.ui.menuOpen = true;
        this.palmPlacement = "attached";
      } else if (!gate.isOpen && this.palmPlacement === "attached" && this.menuAnchor.source === source && !this.captured()) {
        this.ui.menuOpen = false;
        this.menuAnchor.detach();
        this.palmPlacement = null;
      }
    }
  }

}

export class WebXRInputController {
  private readonly realign = () => this.client.realign();
  readonly panels: PanelInputPresenter;
  readonly sound = new InteractionSoundController();
  private disposed = false;
  private mainMenu: MainMenuView | null = null;
  private map: WebXRNavigationMap | null = null;
  private mapSecondHand: { source: InputSource; target: THREE.Object3D; direct: boolean } | null = null;
  private joystickNeedsNeutral = false;
  readonly gestures = new WebXRInputSession((source, contact, start, cancelled) => this.dispatchTouch(source, contact, start, cancelled));
  private detectedSurfaces: FloorPlane[] = [];

  private touchDispatch = false;
  private readonly handStyle = new WebXRHandStyle();

  private interaction!: XRBlocksRayInteraction;
  private input!: xb.Input;
  private get session(): XRSession | null { return this.trackingState.session(); }
  private get tracking(): boolean { return this.trackingState.tracking(); }
  get menu(): MainMenuView | null { return this.mainMenu; }
  get rays(): XRBlocksRayInteraction { return this.interaction; }

  get holdingWorld() { return this.gestures.worldHold; }
  get holdingPanel() { return this.gestures.panelHold; }
  get scrolling() { return this.gestures.scrollHold; }
  get anchor() { return this.panels.menuAnchor; }
  get setupPosition() { return this.panels.setupPlacement; }
  get grippingPanel(): boolean { return this.gestures.panelGrip; }

  constructor(private readonly client: WebXRInputPorts,
    private readonly scene: Pick<THREE.Object3D, "add">,
    private readonly trackingState: {
      session(): XRSession | null;
      tracking(): boolean;
      microphone?: BrowserMicrophonePermission;
    }) {
    this.panels = new PanelInputPresenter(client.ui, () => this.mainMenu, () => this.gestures.panelHold !== null, () => this.gestures.owner !== null);
  }

  setEnabled(enabled: boolean): void { this.interaction?.setEnabled(enabled); }

  inputSourcesChanged(): void {
    this.clearInput("source-lost");
    this.panels.inputSourcesChanged(this.session);
  }

  init({ input }: { input: xb.Input }): void {
    this.input = input;
    this.interaction = new XRBlocksRayInteraction(input);
    const client = this.client;

    client.speech.setAudioEnabled(this.sound.enabled);
    this.mainMenu = new MainMenuView({
      canActivate: (id, target) => (this.touchDispatch || !this.input.controllers.some(source => source.userData.id === id && this.gestures.ownsTouch(source))) && this.gestures.activate(id, target),
      onSetup: () => client.ui.nextSetup(),
      onBack: () => client.ui.previousSetup(),
      onRetry: () => client.ui.retryConnection(),
      onRestart: () => client.restartSetup(),
      onMenu: () => client.ui.toggleMenu(),
      onMode: mode => {
        if (mode === "agent" && !client.ui.snapshot().agentAvailable) return;
        client.loseInput();
        if (mode !== client.ui.snapshot().operatingMode && client.isRobotSelected()) client.toggleRobotSelection();
        client.ui.setOperatingMode(mode);
      },
      onRobot: () => client.toggleRobotSelection(),
      manipulationSpeed: () => client.manipulation.interaction.speedScale,
      onDebug: () => { client.ui.debugEnabled = !client.ui.debugEnabled; },
      onMapToggle: () => { client.ui.navMapEnabled = !client.ui.navMapEnabled; },
      onMapClickToggle: () => { client.ui.navMapClickToWalk = !client.ui.navMapClickToWalk; },
      onLidarMode: mode => client.ui.setLidarMode(mode),
      onLidarRange: direction => client.ui.adjustLidarRange(direction),
      onLidarPoints: direction => client.ui.adjustLidarPoints(direction),
      onDismissAlignment: () => client.ui.dismissAlignmentReview(),
      onLocalize: () => client.ui.restartLocalization(),
      onRealign: this.realign,
      onEstop: () => {
        if (client.ui.snapshot().resumeOperation) client.manipulation.action("resume");
        else client.emergencyStop();
      },
      onAgentText: text => client.speech.submitTyped(text),
      onDraft: text => client.speech.setDraft(text),
      onSound: () => { this.sound.toggle(); client.speech.setAudioEnabled(this.sound.enabled); }, soundEnabled: () => this.sound.enabled,
      onActivate: () => this.sound.play("activate"),
    });
    this.scene.add(this.mainMenu.panel);
    if (client.navigationMapPorts) {
      this.map = new WebXRNavigationMap(client.navigationMapPorts);
      this.mainMenu.panel.add(this.map.object);
    }
    this.interaction.setPolicy({
      eligible: (controller, object, point) => this.canInteract(controller, object, point),
      ignored: (controller, object) => this.isFollowingHand(controller) && this.map?.owns(object) === true,

      captured: controller => this.mapSecondHand?.source === controller ||
        this.gestures.owner === controller && this.gestures.hasActiveGesture,
      unobstructed: (object, origin, point) => {
        if (this.mainMenu?.ownsTarget(object) || this.map?.owns(object)) return true;
        const direction = point.clone().sub(origin).normalize();
        const hit = navigationSurfaceHits(origin.toArray() as [number, number, number], direction.toArray() as [number, number, number], this.detectedSurfaces, this.client.robot.floorWorldY() ?? 0)[0];
        return !hit || new THREE.Vector3(...hit.position).distanceTo(origin) + 0.02 >= point.distanceTo(origin);
      },
    });
  }

  update(time: number, frame: XRFrame, viewer: XRViewerPose, reference: XRReferenceSpace, deltaS: number): void {
    if (!this.session) return;
    const { position: p, orientation: q } = viewer.transform;
    const snap = this.panels.update(this.session, frame, reference, p, q, deltaS);
    this.cancelAttachedMapGesture();
    this.mainMenu?.apply(snap, this.client.speech.snapshot(), this.trackingState.microphone);
    this.mainMenu?.updateCameraPreview(this.client.cameraPreview(), deltaS);
    if (this.map && this.mainMenu) {
      const open = this.tracking && snap.setupCompleted && !snap.setupCelebrating && snap.menuOpen &&
        snap.navMapEnabled === true;
      const dock = this.mainMenu.navigationMapDock();
      this.map.setClickToWalk(snap.navMapClickToWalk !== false);
      this.map.update(open, this.client.navigationMapCanSend?.() === true,
        dock.lowerEdge, dock.yaw, time, deltaS, snap.navMapAvailable === true);
      this.map.setOrientation(new THREE.Quaternion(q.x, q.y, q.z, q.w), dock.yaw, this.client.originStore.T_map_tracking ?? null);
    }

    if (!this.markerControlsEnabled()) {
      this.gestures.cancelNavigation();
      this.client.navigation.cancelDrag();
    }
    if (!this.client.navigationControlsEnabled() && !this.gestures.sphereHold) this.client.joystick.loseInput();
    this.detectedSurfaces = this.readDetectedSurfaces(frame, reference);
    this.client.ui.surfaceCount = this.detectedSurfaces.length;
    if (this.gestures.manipulationHold && !this.client.manipulation.interaction.dragging && !this.client.manipulation.renderer.pinned) this.clearInput("mode-change");
    if (this.gestures.owner && (!this.gestures.owner.visible || this.gestures.owner.userData.connected !== true)) this.clearInput("source-lost");
    this.handStyle.apply(this.input.hands);
    this.interaction.direct.sample(frame, reference, this.input.controllers);
    if (this.interaction.direct.hasLostCapture()) this.clearInput("tracking-lost");
    for (const controller of this.input.controllers) {
      this.input.setRaycasterFromController(controller);
      this.input.performRaycastOnScene(controller);
    }
    this.interaction.update(deltaS);
    const hits = this.input.controllers.map(controller => this.interaction.hit(controller)?.object);
    this.client.navigation.marker.update(new THREE.Vector3(p.x, p.y, p.z), hits.includes(this.client.navigation.marker.cancelObject));
    this.client.manipulation.renderer.controlsView.onRecalibrate ??= () => this.client.realign();
    this.mainMenu?.updateHover(hits, deltaS);
    this.map?.updateHover(hits);
    this.map?.setDebug(snap.debugEnabled);
    if (this.gestures.navigationMapHold) {
      const { source, target, direct } = this.gestures.navigationMapHold;
      const ray = this.mapRay(source, direct);
      if (ray && this.map?.capturing) {
        const secondRay = this.mapSecondHand && this.mapRay(this.mapSecondHand.source, this.mapSecondHand.direct);
        if (this.mapSecondHand && !secondRay) { this.clearInput("tracking-lost"); return; }
        const previousRadius = this.map.physicalRadius;
        if (secondRay) this.map.holdScale(ray, secondRay, deltaS);
        else this.map.hold(ray, time);
        const deltaRadius = this.map.physicalRadius - previousRadius;
        if (deltaRadius && this.mainMenu) {
          this.panels.offsetForNavigationMapResize(deltaRadius);
          const dock = this.mainMenu.navigationMapDock();
          this.map.place(dock.lowerEdge, dock.yaw);
        }
        const point = this.map.pointer(ray, target);
        if (point && !direct) this.interaction.capture(source, target, point);
        if (secondRay && this.mapSecondHand && !this.mapSecondHand.direct) {
          const secondPoint = this.map.pointer(secondRay, this.mapSecondHand.target);
          if (secondPoint) this.interaction.capture(this.mapSecondHand.source, this.mapSecondHand.target, secondPoint);
        }
      } else this.clearInput("cancelled");
    }
    this.client.manipulation.renderer.controlsView.frame.updateHover(hits, deltaS);
    const actionableHits = this.input.controllers.map(controller => {
      const hit = this.interaction.hit(controller);
      return hit && this.canInteract(controller, hit.object, hit.point) ? hit.object : undefined;
    });
    const hoverTargets = this.interaction.hoverTargets(this.client.robot.collider);
    const manipulationHovered = actionableHits.find(hit => hit && this.client.manipulation.owns(hit));
    this.client.manipulation.renderer.hoveredLink = manipulationHovered?.userData.manipulationLink ?? null;
    this.client.manipulation.renderer.hoveredAction = manipulationHovered?.userData.manipulationAction ?? null;
    this.client.manipulation.renderer.handDragging = !!this.gestures.manipulationHold?.inputSource?.hand && this.client.manipulation.interaction.dragging;
    this.client.manipulation.renderer.eeHovered = actionableHits.some(hit => !!hit && (hit === this.client.manipulation.renderer.handle.collider || hit.userData.endEffectorAction === true));
    const joystick = this.client.joystick;
    const robot = this.client.robot;
    const sphereHovered = actionableHits.includes(robot.markerCollider);
    joystick.hoverSphere(sphereHovered);
    const sphere = this.gestures.sphereHold;
    if (sphere) {
      const point = this.spherePoint(sphere.source, sphere.reach);
      if (!point || !joystick.sphereAvailable || snap.setupCelebrating) this.clearInput("cancelled");
      else if (sphere.pending) {
        // selectstart can precede this frame's joint update. Establish neutral
        // from the closed hand, never from the previous open-hand pose.
        sphere.pending = false;
        if (!joystick.beginSphere(point)) this.clearInput("cancelled");
      } else if (!joystick.sphereActive) this.clearInput("cancelled");
      else joystick.dragSphere(time / 1000, point);
    }
    robot.updateRelocalize(this.relocalizeAvailable(snap), sphereHovered,
      actionableHits.includes(robot.relocalizeTarget), time / 1000, deltaS);
    const robotHovered = hoverTargets.some(hit => this.client.robot.ownsTarget(hit)) ||
      this.interaction.hoverTargets(this.client.robot.markerCollider).includes(this.client.robot.markerCollider);
    const markerHovered = hoverTargets.some(hit => hit !== this.client.navigation.marker.cancelObject && isDescendant(hit, this.client.navigation.marker.object));
    const worldHover = worldMarkerHover(this.client.navigation.interaction.snapshot().attachedToRobot, robotHovered, markerHovered);
    this.client.robot.setHovered(worldHover.robot);
    this.sound.setActive(true);
    const speech = this.client.speech.snapshot();
    this.sound.setSuppressed(!!speech.captureStatus || this.client.speech.isSpeaking());
    const hovered = manipulationHovered ?? (robotHovered ? this.client.robot.object : actionableHits.some(hit => !!hit && hit !== this.client.navigation.marker.cancelObject && isDescendant(hit, this.client.navigation.marker.object)) ? this.client.navigation.marker.object : null);
    this.sound.update(hovered ?? null, this.client.isRobotSelected(), this.client.navigation.isDragging() || !!this.gestures.worldHold || !!this.gestures.manipulationHold,
      this.client.navigation.marker.object.position, time / 1000);
    this.client.navigation.marker.setHovered(worldHover.marker);

    if (this.gestures.scrollHold && this.gestures.owner) {
      const ray = this.gestureRay(this.gestures.owner);
      const y = this.scrollPointerY(this.gestures.scrollHold.view, ray.origin, ray.direction);
      if (y !== null) {
        const { view, startY, offset, bar } = this.gestures.scrollHold;
        view.scrollTo(offset + (y - startY) * (bar ? -view.maxScroll / view.rangeY : 1));
      }
    } else if (!this.gestures.uiGrab) {
      const pointer = preferredPointer(this.input.controllers);
      const view = pointer ? this.mainMenu?.scrollView(this.interaction.hit(pointer)?.object) : null;
      const axes = pointer?.inputSource?.gamepad?.axes;
      const axis = axes ? axes[axes.length >= 4 ? 3 : 1] ?? 0 : 0;
      if (view && Math.abs(axis) > 0.2) view.scrollBy(axis * deltaS * view.rangeY * 3);
    }
    if (this.gestures.panelHold) {
      const ray = this.panelRay(this.gestures.panelHold);
      this.mainMenu?.updateManipulation(ray.origin, ray.direction, this.gestures.panelHold.getWorldQuaternion(new THREE.Quaternion()), deltaS, new THREE.Vector3(p.x, p.y, p.z));
    }
    if (this.gestures.speedHold && this.gestures.owner) {
      const ray = this.gestureRay(this.gestures.owner);
      this.gestures.speedHold.updateWorldMatrix(true, false);
      const normal = new THREE.Vector3(0, 0, 1).transformDirection(this.gestures.speedHold.matrixWorld);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, this.gestures.speedHold.getWorldPosition(new THREE.Vector3()));
      const point = new THREE.Ray(new THREE.Vector3(...ray.origin), new THREE.Vector3(...ray.direction)).intersectPlane(plane, new THREE.Vector3());
      if (point) { const half = this.gestures.speedHold.userData.sliderHalfWidth as number; this.client.manipulation.interaction.setSpeedScale(0.05 + THREE.MathUtils.clamp((this.gestures.speedHold.worldToLocal(point).x + half) / (2 * half), 0, 1) * 0.95); } else if(this.gestures.speedDrag) this.client.manipulation.interaction.setSpeedScale(this.gestures.speedDrag.getValue(this.gestures.owner.getWorldPosition(new THREE.Vector3())));
    }
    if (this.gestures.manipulationHold) {
      const source = this.gestures.manipulationHold;
      if (!source.visible || source.userData.connected !== true || (!this.client.controlsEnabled() && !this.client.manipulation.interaction.retainingFeedback)) this.clearInput();
      else {
        const pressed = source.inputSource?.gamepad?.buttons[1]?.pressed === true;
        if (this.gestures.observeSecondaryPress(pressed) && this.client.manipulation.interaction.dragging && !this.gestures.robotPanelGrip) this.client.manipulation.action("gripper");
        this.client.manipulation.hold(source.getWorldPosition(new THREE.Vector3()).toArray() as [number, number, number], source.getWorldQuaternion(new THREE.Quaternion()).toArray() as [number, number, number, number], this.gestureRay(source));
      }
    }
    if (this.gestures.worldHold && !this.gestures.uiGrab) {
      const ray = this.gestureRay(this.gestures.worldHold);
      this.client.holdNavigation(ray.origin, ray.direction, this.navigationFloorPlanes(), this.navigationSourceId(this.gestures.worldHold));
    }
    this.interaction.updateCapturedEndpoints();
    const touchTargets: THREE.Mesh[] = [];
    this.mainMenu?.panel.traverse(object => { if (object instanceof THREE.Mesh && object.userData.touchButton) touchTargets.push(object); });
    for (const source of this.input.controllers) {
      const tip = source.visible && source.userData.connected === true ? this.interaction.direct.indexTip(source) : null;
      if (!this.gestures.ownsTouch(source) && source.userData.selected === true) continue;
      this.gestures.sampleTouch(source, tip, touchTargets, (object, point) => this.canInteract(source, object, point));
    }
  }

  private readonly navigationSourceIds = new WeakMap<object, string>();
  private nextNavigationSource = 0;
  private navigationSourceId(controller: xb.SelectEvent["target"]): string {
    const source = controller.inputSource ?? controller;
    let id = this.navigationSourceIds.get(source);
    if (!id) { id = `${controller.inputSource?.handedness ?? "input"}-${++this.nextNavigationSource}`; this.navigationSourceIds.set(source, id); }
    return id;
  }

  private canInteract(controller: xb.SelectEvent["target"], object: THREE.Object3D, point: THREE.Vector3): boolean {
    if (!this.tracking) return false;
    const mapTarget = this.map?.owns(object);
    if (mapTarget && this.isFollowingHand(controller)) return false;
    const secondaryMap = this.gestures.navigationMapHold && this.gestures.owner !== controller &&
      mapTarget;
    const secondaryGripper = this.gestures.manipulationHold && this.gestures.manipulationHold !== controller && !!controller.inputSource?.hand && object.userData.manipulationAction === "gripper";
    if (this.gestures.owner && this.gestures.owner !== controller && !secondaryGripper && !secondaryMap && !["estop", "stop"].includes(object.userData.manipulationAction) && !this.mainMenu?.isEmergencyTarget(object)) return false;
    if (this.mainMenu?.ownsTarget(object)) return this.mainMenu.canInteract(object, point);
    if (this.map?.owns(object)) return this.map.canInteract(object, point);
    {
      const origin = controller.getWorldPosition(new THREE.Vector3());
      const direction = point.clone().sub(origin).normalize();
      const surface = navigationSurfaceHits(origin.toArray() as [number, number, number], direction.toArray() as [number, number, number], this.detectedSurfaces, this.client.robot.floorWorldY() ?? 0)[0];
      if (surface && new THREE.Vector3(...surface.position).distanceTo(origin) + 0.02 < point.distanceTo(origin)) return false;
    }

    if (object === this.client.robot.relocalizeTarget) {
      return this.client.robot.relocalizeVisible && this.relocalizeAvailable(this.client.ui.snapshot());
    }
    if (object === this.client.robot.markerCollider && this.client.joystick.sphereAvailable) return !this.client.ui.setupCelebrating;
    if (this.client.robot.ownsTarget(object)) return this.client.ui.snapshot().robotSelectable;
    if (!this.client.originStore.hasTrackingOrigin) return false;
    const marker = this.client.navigation.marker;
    if (object === marker.cancelObject) return marker.cancelVisible() && object.userData.rayDisabled !== true;
    if (isDescendant(object, marker.object)) return this.markerControlsEnabled() && object.userData.rayDisabled !== true;

    if (object.userData.manipulationLink && this.client.manipulation.owns(object)) return this.client.ui.snapshot().robotSelectable;
    if (this.client.manipulation.owns(object)) return this.client.controlsEnabled() && object.userData.interactionEnabled !== false;
    return false;
  }

  private markerControlsEnabled(): boolean {
    return this.client.navigationMarkerEnabled?.() ?? this.client.controlsEnabled();
  }

  private relocalizeAvailable(snap: ReturnType<WebXRUIPresenter["snapshot"]>): boolean {
    return this.tracking && snap.setupCompleted && snap.localizationAvailable === true &&
      !this.gestures.sphereHold && !this.client.joystick.sphereActive;
  }

  onSelectStart(event: xb.SelectEvent): void {
    this.cancelAttachedMapGesture();
    if (!this.touchDispatch && event.target.inputSource?.hand) this.gestures.physicalPinch(event.target, true);
    if (!this.touchDispatch && this.gestures.ownsTouch(event.target)) return;
    if (!this.tracking || this.session?.visibilityState !== "visible") return;
    if (!this.gestures.observePress(this.navigationSourceId(event.target), true)) return;
    const hit = this.interaction.hit(event.target);
    if (this.mainMenu?.isEmergencyTarget(hit?.object) || hit?.object.userData.manipulationAction === "estop") {
      this.client.emergencyStop();
      this.clearInput("stop");
      return;
    }
    const firstMap = this.gestures.navigationMapHold;
    if (firstMap && firstMap.source !== event.target && hit && this.map?.owns(hit.object) &&
        this.canInteract(event.target, hit.object, hit.point)) {
      const firstRay = this.mapRay(firstMap.source, firstMap.direct);
      const direct = this.interaction.direct.isDirect(event.target);
      const secondRay = this.mapRay(event.target, direct);
      if (firstRay && secondRay && this.map.beginScale(firstRay, secondRay, hit.object)) {
        this.mapSecondHand = { source: event.target, target: hit.object, direct };
        if (!direct) this.interaction.capture(event.target, hit.object, hit.point);
      }
      return;
    }
    if (!hit || !this.canInteract(event.target, hit.object, hit.point)) return;
    if (hit.object.userData.manipulationAction === "stop") {
      this.clearInput("stop");
      this.client.manipulation.action("stop");
      return;
    }
    if (hit.object.userData.manipulationAction === "gripper" && this.gestures.manipulationHold &&
        this.gestures.manipulationHold !== event.target && event.target.inputSource?.hand) {
      if (this.gestures.pressGripper(event.target, this.navigationSourceId(event.target))) {
        this.client.manipulation.action("gripper");
      }
      return;
    }
    if (!this.gestures.authorize(event.target, hit?.object)) return;
    const direct = this.interaction.direct.isDirect(event.target);
    const sphereTarget = hit.object === this.client.robot.markerCollider && this.client.joystick.sphereAvailable;
    if (!direct && !sphereTarget) {
      this.interaction.capture(event.target, hit.object, hit.point);
    }
    this.interaction.direct.capture(event.target, hit.object,
      isDescendant(hit.object, this.client.navigation.marker.object) ? new THREE.Vector3(0, 1, 0) : undefined);
    if (this.gestures.hasActiveGesture) return;
    if (hit.object === this.client.robot.relocalizeTarget) {
      this.sound.play("activate");
      this.realign();
      return;
    }
    if (this.map?.owns(hit.object)) {
      const direct = this.interaction.direct.isDirect(event.target);
      const ray = this.mapRay(event.target, direct);
      if (ray && this.map.begin(hit.object, ray, hit.point, performance.now())) {
        this.gestures.begin({ kind: "navigationMap", source: event.target, target: hit.object, direct });

        this.client.joystick.loseInput();
        this.joystickNeedsNeutral = true;
      } else this.clearInput("cancelled");
      return;
    }
    if (hit.object.userData.manipulationSpeedSlider) {
      const thumb = hit.object.userData.sliderThumb as THREE.Object3D | undefined;
      if (thumb) this.interaction.capture(event.target, thumb, thumb.getWorldPosition(new THREE.Vector3()));
      const half=hit.object.userData.sliderHalfWidth as number;
      const start=.05+THREE.MathUtils.clamp((hit.object.worldToLocal(hit.point.clone()).x+half)/(2*half),0,1)*.95;
      this.client.manipulation.interaction.setSpeedScale(start);
      const width=2*half*hit.object.getWorldScale(new THREE.Vector3()).x;
      const drag = new xb.FreestandingSlider(start,.05,1,.95/width);
      drag.setInitialPose(event.target.getWorldPosition(new THREE.Vector3()),hit.object.getWorldQuaternion(new THREE.Quaternion()));
      this.gestures.begin({ kind: "slider", source: event.target, object: hit.object, drag });
      return;
    }
    if (hit.object.userData.manipulationPanel) {
      this.client.manipulation.beginPanel(event.target.getWorldPosition(new THREE.Vector3()).toArray() as [number, number, number], event.target.getWorldQuaternion(new THREE.Quaternion()).toArray() as [number, number, number, number], hit.object.userData.panelHandle ?? "bar", this.gestureRay(event.target));
      this.gestures.begin({ kind: "armPanel", source: event.target, grip: false }); return;
    }
    if (hit.object.userData.manipulationLink && this.client.manipulation.owns(hit.object)) {
      if (this.client.ui.snapshot().robotSelectable) this.client.toggleRobotSelection();
      this.gestures.begin({ kind: "ui", source: event.target });
      return;
    }
    if (this.client.manipulation.owns(hit.object) && this.client.controlsEnabled()) {
      const action = hit.object.userData.manipulationAction;
      if (action) { this.client.manipulation.action(action); this.gestures.begin({ kind: "ui", source: event.target }); }

      else if (this.client.manipulation.begin(event.target.getWorldPosition(new THREE.Vector3()).toArray() as [number, number, number], event.target.getWorldQuaternion(new THREE.Quaternion()).toArray() as [number, number, number, number])) { this.gestures.begin({ kind: "arm", source: event.target }); this.gestures.beginArmCapture(this.navigationSourceId(event.target)); }
      return;
    }
    reportDiagnostic("ray-select", { hand: event.target.inputSource?.handedness, surface: hit?.object.name, distanceM: hit?.distance });
    if (this.mainMenu?.ownsTarget(hit?.object)) {
      const ray = this.panelRay(event.target);
      this.gestures.begin({ kind: "ui", source: event.target });

      this.client.joystick.loseInput();
      const scroll = this.mainMenu.scrollView(hit?.object);
      if (scroll && (hit?.object.userData.scrollbar || hit?.object.userData.bodyScrollable)) {
        const y = this.scrollPointerY(scroll, ray.origin, ray.direction);
        if (y !== null) this.gestures.begin({ kind: "scroll", source: event.target, view: scroll, startY: y, offset: scroll.scrollOffset, bar: hit.object.userData.scrollbar === true });
        return;
      }
      if (this.mainMenu.isSpeechTarget(hit?.object)) {
        const microphone = this.trackingState.microphone;
        if (microphone?.state === "needed") microphone.request();
        else if (microphone?.state !== "requesting") {
          if (this.client.isRobotSelected()) this.client.speech.retry();
          else this.client.speech.beginRecording();
        }
        return;
      }
      if (!this.mainMenu.isControl(hit?.object) && this.mainMenu.beginManipulation(ray.origin, ray.direction, event.target.getWorldQuaternion(new THREE.Quaternion()))) {
        this.panels.setupPlacement.pin();
        this.gestures.begin({ kind: "panel", source: event.target, grip: false });
        this.panels.detachAnchor();
      }
      return;
    }
    if (hit?.object === this.client.navigation.marker.cancelObject) {
      this.client.cancelNavigation();
      this.gestures.begin({ kind: "ui", source: event.target });
      return;
    }
    if (sphereTarget) {
      const source = event.target;
      const reach = direct || source.inputSource?.hand ? null :
        new THREE.Vector3(...this.interaction.ray(source).origin).distanceTo(hit.point);
      const point = this.spherePoint(source, reach);
      const pending = !!source.inputSource?.hand;
      if (point && (pending || this.client.joystick.beginSphere(point))) {
        this.gestures.begin({ kind: "sphere", source, reach, pending });
        this.client.robot.hideRelocalize();
        if (!direct) this.interaction.captureSphere(source, hit.object);
      } else this.clearInput("cancelled");
      return;
    }
    if (hit && this.client.robot.ownsTarget(hit.object) && this.client.ui.setupCompleted) {
      this.client.toggleRobotSelection();
      this.gestures.begin({ kind: "ui", source: event.target });
      return;
    }
    if (!hit) return;
    const fromMarker = isDescendant(hit.object, this.client.navigation.marker.object);

    if (!fromMarker || !this.markerControlsEnabled()) return;
    this.client.navigation.interaction.beginGesture(this.navigationSourceId(event.target));
    this.gestures.begin({ kind: "navigation", source: event.target });
    const smoothed = this.gestureRay(event.target);
    this.client.holdNavigation(smoothed.origin, smoothed.direction, this.navigationFloorPlanes(), this.navigationSourceId(event.target));
  }

  onSqueezeStart(event: xb.SelectEvent): void {
    if (!this.tracking || this.gestures.sphereHold || this.gestures.panelHold || this.gestures.manipulationHold || this.gestures.worldHold || this.gestures.uiGrab || this.session?.visibilityState !== "visible") return;
    const armContact = this.interaction.hit(event.target);
    if (armContact && this.map?.owns(armContact.object) && this.isFollowingHand(event.target)) return;
    if (armContact && isDescendant(armContact.object,this.client.manipulation.renderer.panel)) {
      this.clearInput();
      this.client.manipulation.beginPanel(event.target.getWorldPosition(new THREE.Vector3()).toArray() as [number,number,number],event.target.getWorldQuaternion(new THREE.Quaternion()).toArray() as [number,number,number,number],"body",this.gestureRay(event.target));
      this.gestures.authorize(event.target,armContact.object);
      this.gestures.begin({ kind: "armPanel", source: event.target, grip: true }); return;
    }
    if (!this.mainMenu?.ownsTarget(this.interaction.hit(event.target)?.object)) return;
    const ray = this.panelRay(event.target);
    this.clearInput();
    if (!this.mainMenu.beginManipulation(ray.origin, ray.direction, event.target.getWorldQuaternion(new THREE.Quaternion()), true)) return;
    this.gestures.authorize(event.target, this.interaction.hit(event.target)?.object);
    const contact = this.interaction.hit(event.target);
    if (contact) this.interaction.capture(event.target, contact.object, contact.point);
    this.interaction.direct.capture(event.target, this.interaction.hit(event.target)!.object);
    this.panels.setupPlacement.pin();
    this.gestures.begin({ kind: "panel", source: event.target, grip: true });
    this.panels.detachAnchor();
  }

  onSqueezeEnd(event: xb.SelectEvent): void {
    if ((this.gestures.panelGrip && this.gestures.panelHold === event.target) || (this.gestures.robotPanelGrip && this.gestures.manipulationHold === event.target)) this.clearInput();
  }

  onSelect(event: xb.SelectEvent): void {
    if (this.cancelAttachedMapGesture()) return;
    const gesture = this.gestures.navigationMapHold;
    if (this.mapSecondHand) return;
    if (!gesture || gesture.source !== event.target || !this.tracking || this.session?.visibilityState !== "visible" ||
        !event.target.inputSource || !Array.from(this.session.inputSources).some(source => source === event.target.inputSource) ||
        !this.client.ui.menuOpen) return;
    const ray = this.mapRay(event.target, gesture.direct);
    if (ray) {
      this.map?.setMotionAvailable(this.client.navigationMapCanSend?.() === true);
      this.map?.complete(ray, performance.now());
      this.map?.abort();
    }
  }

  onSelectEnd(event: xb.SelectEvent): void {
    if (!this.touchDispatch) this.gestures.physicalPinch(event.target, false);
    this.gestures.observePress(this.navigationSourceId(event.target), false);
    if (this.cancelAttachedMapGesture()) return;
    if (this.gestures.releaseGripper(event.target, this.navigationSourceId(event.target))) {
      return;
    }
    if (!this.touchDispatch && this.gestures.ownsTouch(event.target)) { this.gestures.releaseTouch(event.target); return; }
    if (this.mapSecondHand) {
      const first = this.gestures.navigationMapHold;
      if (first && (event.target === this.mapSecondHand.source || event.target === first.source)) {
        const remaining = event.target === first.source ? this.mapSecondHand : first;
        const ray = this.mapRay(remaining.source, remaining.direct);
        if (!ray) { this.clearInput("tracking-lost"); return; }
        this.interaction.releaseCapture(event.target);
        this.interaction.direct.releaseCapture(event.target);
        this.map?.endScale(ray);
        this.mapSecondHand = null;
        this.gestures.transferMap(remaining.source, remaining.target, remaining.direct);
      }
      return;
    }
    if (this.gestures.owner && this.gestures.owner !== event.target) return;
    if (this.gestures.panelGrip || (this.gestures.panelHold && this.gestures.panelHold !== event.target) ||
        (this.gestures.worldHold && this.gestures.worldHold !== event.target)) return;
    if (this.gestures.worldHold === event.target && !this.gestures.uiGrab && this.markerControlsEnabled()) {
      const ray = this.gestureRay(event.target);
      this.client.releaseNavigation(ray.origin, ray.direction, this.navigationFloorPlanes(), this.navigationSourceId(event.target));
      this.sound.play("confirm");
    }
    this.clearInput("release");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gestures.cancelTouches("dispose");
    this.clearInput("dispose");
    this.sound.dispose();
    this.interaction?.dispose();
    this.handStyle.dispose();

    this.map?.dispose();
    this.mainMenu?.dispose();
    this.mainMenu?.panel.removeFromParent();
  }

  private dispatchTouch(source: xb.SelectEvent["target"], contact: { object: THREE.Mesh; point: THREE.Vector3; distance: number }, start: boolean, cancelled: boolean): void {
    if (this.map?.isPokeControl(contact.object)) {
      const eligible = this.tracking && this.session?.visibilityState === "visible" &&
        this.client.ui.menuOpen && this.canInteract(source, contact.object, contact.point);
      if (start) {
        if (eligible && !this.gestures.owner && this.gestures.authorize(source, contact.object)) {
          this.gestures.begin({ kind: "mapControl", source });
        }
      } else if (this.gestures.mapControlHold === source) {
        if (!cancelled && eligible && this.gestures.activate(source.userData.id ?? -1, contact.object)) {
          this.map.activateControl(contact.object, performance.now());
        }
        this.clearInput(cancelled || !eligible ? "cancelled" : "release");
      }
      return;
    }
    if (contact.object.userData.manipulationAction === "gripper" && source.inputSource?.hand &&
        this.gestures.manipulationHold && this.gestures.manipulationHold !== source) {
      const id = this.navigationSourceId(source);
      if (start && !cancelled && this.client.controlsEnabled() && this.gestures.pressGripper(source, id)) {
        this.client.manipulation.action("gripper");
      } else if (!start) { this.gestures.releaseGripper(source, id); }
      return;
    }
    this.touchDispatch = true;
    try {
      const event: { type: "selectstart" | "selectend"; target: xb.SelectEvent["target"] } = { type: start ? "selectstart" : "selectend", target: source };
      if (start) this.input.defaultOnSelectStart(event);
      else this.input.defaultOnSelectEnd(event);
      if (cancelled) this.gestures.retireAuthorization();
      this.input.intersectionsForController.set(source, [contact]);
      if (start) { xb.core.user.onSelectStart(event); this.onSelectStart(event); }
      else {
        // A physical pinch release may already have retired the SDK's selection.
        // Re-register the captured button, preserving the original activation guard.
        const pressEvent = { ...event, type: "selectstart" as const };
        xb.core.user.onSelectStart(pressEvent);
        xb.core.user.onSelectEnd(event);
        if (cancelled) this.clearInput(this.gestures.endReason ?? "cancelled"); else this.onSelectEnd(event);
      }
    } finally { this.touchDispatch = false; }
  }

  private mapRay(controller: InputSource, direct: boolean) {
    if (!direct) return controller.visible ? this.interaction.ray(controller) : null;
    let point: THREE.Vector3 | undefined;
    if (controller.inputSource?.hand) {
      const hand = this.input.hands[controller.userData.id];
      const index = hand?.joints["index-finger-tip"], thumb = hand?.joints["thumb-tip"];
      if (!hand?.visible || !index?.visible || !thumb?.visible) return null;
      point = index.getWorldPosition(new THREE.Vector3()).add(thumb.getWorldPosition(new THREE.Vector3())).multiplyScalar(0.5);
    } else point = this.interaction.direct.point(controller);
    return point ? this.map?.directRay(point) ?? null : null;
  }

  private isFollowingHand(source: InputSource | null | undefined): boolean {
    const input = source?.inputSource;
    return !!input?.hand && this.panels.menuAnchor.source === input;
  }

  private cancelAttachedMapGesture(): boolean {
    if (!this.isFollowingHand(this.gestures.navigationMapHold?.source) &&
        !this.isFollowingHand(this.gestures.mapControlHold) &&
        !this.isFollowingHand(this.mapSecondHand?.source)) return false;
    this.clearInput("cancelled");
    return true;
  }

  private panelRay(controller: xb.SelectEvent["target"]): { origin: [number, number, number]; direction: [number, number, number] } {
    return this.interaction.direct.ray(controller) ?? this.interaction.ray(controller);
  }

  private spherePoint(source: InputSource, reach: number | null): Vec3 | null {
    let point: Vec3 | undefined;
    if (reach !== null) {
      const ray = this.interaction.ray(source);
      point = sphereRayPoint(ray.origin, ray.direction, reach);
    } else if (source.inputSource?.hand) {
      const hand = this.input.hands[source.userData.id];
      // Closing the fingers changes the pinch midpoint even with a stationary hand.
      const wrist = hand?.joints.wrist;
      if (!hand?.visible || !wrist?.visible) return null;
      point = wrist.getWorldPosition(new THREE.Vector3()).toArray();
    } else point = this.interaction.direct.point(source)?.toArray();
    return point?.every(Number.isFinite) ? webxrToClientTrackingPoint(point) : null;
  }

  private gestureRay(controller: xb.SelectEvent["target"]): { origin: [number, number, number]; direction: [number, number, number] } {
    return this.interaction.direct.ray(controller) ?? this.interaction.smoothedRay(controller);
  }

  private clearInput(reason: InputEndReason = "cancelled"): void {
    this.mapSecondHand = null;
    const abortMap = this.gestures.navigationMapHold !== null ||
      reason === "source-lost" || reason === "tracking-lost" || reason === "mode-change" ||
      reason === "suspend" || reason === "stop" || reason === "dispose";
    this.gestures.finish(reason, {
      releaseMechanisms: () => {
        this.interaction?.direct.cancel();
        this.interaction?.releaseCaptures();
        this.mainMenu?.endManipulation();
        if (abortMap) this.map?.abort(reason !== "release");
      },
      notifyDomain: complete => this.client.loseInput(complete),
    });
  }

  suspend(): void {
    this.gestures.cancelTouches("suspend");
    this.clearInput("suspend");
    this.map?.suspend();
    this.client.robot.setHovered(false);
    this.client.robot.hideRelocalize();
    this.client.navigation.marker.setHovered(false);
    this.sound.setActive(false);

    this.interaction?.setEnabled(false);
  }

  reset(): void {
    this.suspend();
    this.panels.reset();
    this.map?.resetTrackingReference();
  }

  private scrollPointerY(view: ScrollableTextView, from: [number, number, number], dir: [number, number, number]): number | null {
    view.updateWorldMatrix(true, false);
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(view.getWorldQuaternion(new THREE.Quaternion()));
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, view.getWorldPosition(new THREE.Vector3()));
    const point = new THREE.Ray(new THREE.Vector3(...from), new THREE.Vector3(...dir)).intersectPlane(plane, new THREE.Vector3());
    return point ? view.worldToLocal(point).y : null;
  }

  private navigationFloorPlanes(): FloorPlane[] {
    return this.detectedSurfaces;
  }

  private readDetectedSurfaces(frame: XRFrame, reference: XRReferenceSpace): FloorPlane[] {
    const surfaces: FloorPlane[] = [];
    for (const plane of frame.detectedPlanes ?? []) {
      const pose = frame.getPose(plane.planeSpace, reference);
      if (!pose) continue;
      const { position: p, orientation: q } = pose.transform;
      const rotation = new THREE.Quaternion(q.x, q.y, q.z, q.w);
      const position = new THREE.Vector3(p.x, p.y, p.z);
      surfaces.push({
        position: position.toArray() as [number, number, number],
        normal: planeNormalFromPose([q.x, q.y, q.z, q.w]),
        label: plane.semanticLabel || undefined,
        polygon: plane.polygon.map(point => new THREE.Vector3(point.x, point.y, point.z)
          .applyQuaternion(rotation).add(position).toArray() as [number, number, number]),
      });
    }
    return surfaces;
  }

  readJoystick(): JoystickAxes | null {
    const source = Array.from(this.session?.inputSources ?? []).find(source => source.handedness === "left" && source.gamepad);
    const axes = source?.gamepad?.axes;
    if (!axes || axes.length < 2 || this.gestures.uiGrab || this.gestures.panelHold || this.gestures.worldHold) return null;
    const pointer = this.input.controllers.find(controller => controller.inputSource === source);
    if (pointer && this.mainMenu?.scrollView(this.interaction.hit(pointer)?.object)) return null;
    const x = axes.length >= 4 ? axes[2] : axes[0], y = axes.length >= 4 ? axes[3] : axes[1];
    if (this.joystickNeedsNeutral) {
      if (Math.hypot(x, y) < 0.15) this.joystickNeedsNeutral = false;
      return null;
    }
    return { x, y };
  }

}

function isDescendant(object: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  for (let node: THREE.Object3D | null = object; node; node = node.parent) {
    if (node === ancestor) return true;
  }
  return false;
}
