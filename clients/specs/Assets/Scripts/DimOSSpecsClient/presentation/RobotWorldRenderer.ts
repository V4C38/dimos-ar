import type { AgentLabel } from "DimOSARClient.lspkg/Scripts/DimOSARClient/agent/AgentDraftSession";
import type { ReadonlyFacts } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import { Interactable } from "SpectaclesInteractionKit.lspkg/Components/Interaction/Interactable/Interactable";
import { MarkerActionHover, robotOutlineFrame, FLOOR_MARKER_STYLE, ROBOT_LINE_STYLE, ROBOT_LABEL_STYLE } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/WorldPresentation";
import { CONTROL_PANEL_COPY, type StatusTone } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/ControlPanelPresentation";
import type { RobotDescription } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import { AdaptiveStrokeRenderer, WorldMeshRenderer, circleMesh, sphereMesh } from "./WorldMeshRenderer";
import { createMarkerActionButton, placeMarkerAction } from "./SpecsPanelPresentation";
import { createRobotLabelText, createRobotAgentLabel, COLOR_WHITE, type IconButtonResult } from "./UIKit";
import type { ClientTrackingOrigin as MutableClientTrackingOrigin } from "DimOSARClient.lspkg/Scripts/DimOSARClient/localization/ClientTracking";
import { MarkerCorrectionRenderer } from "./MarkerCorrectionRenderer";

type ClientTrackingOrigin = ReadonlyFacts<MutableClientTrackingOrigin>;

const POSE_MATERIAL = requireAsset("../../../Materials/PoseIndicator.mat") as Material;

/** Body picking stays fixed while the visible outline unfolds from the floor. */
export class RobotWorldRenderer {
  private readonly root: SceneObject;
  private readonly correction: MarkerCorrectionRenderer;
  private readonly indicator: WorldMeshRenderer;
  private readonly markerRoot: SceneObject;
  private readonly relocalizeButton: IconButtonResult;
  private readonly relocalizeHover = new MarkerActionHover();
  private readonly sphereHoverSources = new Set<number>();
  private readonly buttonHoverSources = new Set<number>();
  private relocalizeAvailable = false;
  readonly colliderRoot: SceneObject;
  readonly interactable: Interactable;
  private readonly collider: ColliderComponent;
  private readonly outline: AdaptiveStrokeRenderer;
  private readonly connector: AdaptiveStrokeRenderer;
  private readonly circle: WorldMeshRenderer;
  private readonly label: SceneObject;
  private readonly title: Text;
  private readonly dot: WorldMeshRenderer;
  private readonly status: Text;
  private readonly setAgentLabel: (label: AgentLabel | null) => void;
  private readonly detail: Text;
  private labelKey = "";
  private sphereControl = false;
  private selected = false;
  private hovered = false;
  private progress = 0;
  private selectionProgress = 0;
  private robot: ReadonlyFacts<RobotDescription> | null = null;
  private floorShown = false;
  private opacity = FLOOR_MARKER_STYLE.idleOpacity as number;

  constructor(private readonly parent: SceneObject, toggle: (sourceId: string) => void, relocalize: () => void) {
    this.root = global.scene.createSceneObject("RobotWorldVisuals"); this.root.setParent(parent);
    const sphere = this.indicator = new WorldMeshRenderer(this.root, "RobotIndicator", POSE_MATERIAL);
    const mesh = sphereMesh(3, 24, 16);
    sphere.triangles(mesh.positions, mesh.indices, [1, 1, 1, 1], undefined, mesh.normals);
    this.correction = new MarkerCorrectionRenderer(this.root, sphere, true);
    this.colliderRoot = global.scene.createSceneObject("RobotSelectionCollider"); this.colliderRoot.setParent(this.root);
    this.collider = this.colliderRoot.createComponent("Physics.ColliderComponent") as ColliderComponent;
    this.collider.shape = Shape.createBoxShape();
    this.interactable = this.colliderRoot.createComponent(Interactable.getTypeName()) as Interactable;
    this.interactable.onTriggerStart.add(event => toggle(String(event.interactor.inputType)));
    this.markerRoot = global.scene.createSceneObject("RobotMarkerSelectionCollider"); this.markerRoot.setParent(this.root);
    const markerCollider = this.markerRoot.createComponent("Physics.ColliderComponent") as ColliderComponent;
    markerCollider.shape = Shape.createSphereShape(); (markerCollider.shape as SphereShape).radius = 3;
    const markerHit = this.markerRoot.createComponent(Interactable.getTypeName()) as Interactable;
    markerHit.onTriggerStart.add(event => {
      if (!this.sphereControl) toggle(String(event.interactor.inputType));
    });

    this.relocalizeButton = createMarkerActionButton(this.root, "RobotRelocalize", CONTROL_PANEL_COPY.relocalize);
    this.relocalizeButton.sceneObject.enabled = false;
    const action = this.relocalizeButton.button;
    markerHit.onHoverEnter.add(event => this.sphereHoverSources.add(event.interactor.inputType));
    markerHit.onHoverExit.add(event => this.sphereHoverSources.delete(event.interactor.inputType));
    action.interactable.onHoverEnter.add(event => this.buttonHoverSources.add(event.interactor.inputType));
    action.interactable.onHoverExit.add(event => this.buttonHoverSources.delete(event.interactor.inputType));
    action.onTriggerUp.add(() => {
      if (this.relocalizeAvailable && this.markerRoot.enabled && this.relocalizeButton.sceneObject.enabled) relocalize();
    });

    this.outline = new AdaptiveStrokeRenderer(this.root, "RobotSelectionOutline");
    this.connector = new AdaptiveStrokeRenderer(this.root, "RobotFloorConnector");
    this.circle = new WorldMeshRenderer(this.root, "RobotFloorCircle");
    this.label = global.scene.createSceneObject("RobotWorldLabel"); this.label.setParent(this.root);
    const style = ROBOT_LABEL_STYLE;
    this.title = createRobotLabelText(this.label, "RobotTitle", style.title.emM, style.title.xM, style.title.yM, style.title.widthM, true, COLOR_WHITE, 21);
    this.status = createRobotLabelText(this.label, "RobotActivity", style.activity.emM, 0, style.activity.yM, style.activity.widthM, false, COLOR_WHITE, 22);
    this.detail = createRobotLabelText(this.label, "RobotFeedback", style.detail.emM, 0, style.detail.yM, style.detail.widthM, false, new vec4(0.68, 0.68, 0.7, 1), 22);
    this.setAgentLabel = createRobotAgentLabel(this.label, this.detail);
    this.dot = new WorldMeshRenderer(this.label, "RobotConnectionDot");
    this.dot.visual.setRenderOrder(20);

  }

  dispose(): void { this.root.destroy(); }
  setRobot(robot: ReadonlyFacts<RobotDescription> | null): void {
    this.robot = robot;
    this.colliderRoot.enabled = this.markerRoot.enabled = robot !== null;
    if (!robot) { this.reset(); this.connector.hide(); return; }
    (this.collider.shape as BoxShape).size = new vec3(robot.body_bounds_m[1] * 100, robot.body_bounds_m[2] * 100, robot.body_bounds_m[0] * 100);
    this.colliderRoot.getTransform().setLocalPosition(new vec3(0, (robot.body_bounds_m[2] / 2 - robot.base_height_m) * 100, 0));
  }
  setPickingEnabled(enabled: boolean): void {
    this.colliderRoot.enabled = this.markerRoot.enabled = enabled && this.robot !== null;
    if (!this.markerRoot.enabled) {
      this.sphereHoverSources.clear();
      this.setRelocalizeAvailable(false);
    }
  }
  setRelocalizeAvailable(available: boolean): void {
    this.relocalizeAvailable = available;
    if (!available) {
      this.relocalizeHover.reset();
      this.buttonHoverSources.clear();
      this.relocalizeButton.sceneObject.enabled = false;
    }
  }
  ownsRelocalizeTarget(object: SceneObject): boolean {
    return this.relocalizeButton.sceneObject.enabled && object === this.relocalizeButton.sceneObject;
  }
  tickRelocalize(dt: number, camera: SceneObject): void {
    if (!this.relocalizeAvailable || !this.markerRoot.enabled) return;
    const progress = this.relocalizeHover.tick(this.sphereHoverSources.size > 0 || this.buttonHoverSources.size > 0, getTime(), dt);
    const object = this.relocalizeButton.sceneObject;
    if (progress > 0.01) {
      placeMarkerAction(object, this.markerRoot.getTransform().getWorldPosition(), camera, progress, "above");
    }
    object.enabled = progress > 0.01;
  }
  setSelected(selected: boolean): void { this.selected = selected; }
  setHovered(hovered: boolean): void { this.hovered = hovered; }
  setSphereControl(enabled: boolean, scale: number): void {
    this.sphereControl = enabled;
    this.indicator.object.getTransform().setLocalScale(new vec3(scale, scale, scale));
  }
  ownsSphere(object: SceneObject): boolean { return this.sphereControl && object === this.markerRoot; }
  ownsTarget(object: SceneObject): boolean {
    for (let node: SceneObject | null = object; node; node = node.getParent()) if (node === this.colliderRoot || node === this.markerRoot) return true;
    return false;
  }
  setFloorVisible(visible: boolean, opacity: number): void { this.floorShown = visible; this.opacity = opacity; }
  labels(title: string, status: string, detail: string, tone: StatusTone = "neutral", agentLabel: AgentLabel | null = null): void {
    if (this.status.text !== status) this.status.text = status;
    this.setAgentLabel(agentLabel);
    const key = [title, status, detail, tone].join("\n");
    if (key === this.labelKey) return;
    this.labelKey = key;
    this.title.text = title; this.detail.text = detail;
    this.detail.getSceneObject().enabled = detail.length > 0;
    const width = this.title.getBoundingBox().getSize().x;
    this.dot.object.getTransform().setLocalPosition(new vec3(-(width + ROBOT_LABEL_STYLE.dot.gapM * 100) / 2 + ROBOT_LABEL_STYLE.dot.radiusM * 100,
      ROBOT_LABEL_STYLE.dot.yM * 100, 0.1));
    const c = tone === "success" ? [0x30 / 255, 0xd1 / 255, 0x58 / 255] : tone === "warn" ? [1, 0x9f / 255, 0x0a / 255] :
      tone === "error" ? [1, 0x45 / 255, 0x3a / 255] : [0x8e / 255, 0x8e / 255, 0x93 / 255];
    const color: [number, number, number, number] = [c[0], c[1], c[2], 1];
    const positions = [0, 0, 0], indices: number[] = [];
    for (let i = 0; i <= 20; i++) { const a = i / 20 * Math.PI * 2, r = ROBOT_LABEL_STYLE.dot.radiusM * 100;
      positions.push(Math.cos(a) * r, Math.sin(a) * r, 0);
      if (i) indices.push(0, i, i + 1);
    }
    this.dot.triangles(positions, indices, color);
  }
  tick(dt: number, floor: { position: vec3; rotation: quat } | null, eye: vec3 | null, viewportHeight: number): void {
    if (!this.robot) return;
    this.progress = Math.max(0, Math.min(1, this.progress + (this.selected || this.hovered ? 1 : -1) * Math.max(0, dt) / 0.24));
    this.selectionProgress += ((this.selected ? 1 : 0) - this.selectionProgress) * (1 - Math.exp(-32 * Math.max(0, dt)));
    const frame = robotOutlineFrame(this.progress, this.selectionProgress);
    const [length, width, height] = this.robot.body_bounds_m.map(v => v * 100);
    const floorY = -this.robot.base_height_m * 100;
    const corners: [number, number, number][] = [];
    for (const y of [0, height]) for (const z of [-length / 2, length / 2]) for (const x of [-width / 2, width / 2]) {
      corners.push([x * frame.horizontal, floorY + y * frame.vertical, z * frame.horizontal]);
    }
    const edges = [[0, 1], [2, 3], [0, 2], [1, 3], [4, 5], [6, 7], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    this.outline.setViewportHeight(viewportHeight);
    if (frame.opacity > 0.001) this.outline.segments(edges.flatMap(([a, b]) => [corners[a], corners[b]]), frame.widthM * 100, frame.opacity,
      ROBOT_LINE_STYLE.dashM * 100, ROBOT_LINE_STYLE.gapM * 100);
    else this.outline.hide();
    const position = this.parent.getTransform().getWorldPosition();
    if (floor) {
      const ring = circleMesh(6, FLOOR_MARKER_STYLE.strokeM * 100);
      if (this.floorShown) {
        this.circle.triangles(ring.positions, ring.indices, [1, 1, 1, this.opacity]);
        this.circle.object.getTransform().setWorldPosition(new vec3(position.x, floor.position.y + 1.5, position.z));
        this.circle.object.getTransform().setWorldRotation(quat.quatIdentity());
      } else this.circle.hide();
      this.connector.object.getTransform().setWorldPosition(position);
      this.connector.object.getTransform().setWorldRotation(quat.quatIdentity());
      this.connector.setViewportHeight(viewportHeight);
      const bottom = Math.max(3, position.y - floor.position.y - 2);
      if (bottom > 3) this.connector.segments([[0, -3, 0], [0, -bottom, 0]], 0.275, ROBOT_LINE_STYLE.selectedOpacity);
      else this.connector.hide();
    }
    this.label.getTransform().setWorldPosition(position.add(new vec3(0, this.relocalizeHover.labelOffsetM * 100, 0)));
    if (eye) {
      const toward = eye.sub(this.label.getTransform().getWorldPosition());
      if (toward.length > 0.001) this.label.getTransform().setWorldRotation(quat.lookAt(toward.normalize(), vec3.up()));
    }
  }
  floorCircleBounds(floor: vec3) { return { center: [floor.x, floor.y + 0.1, floor.z] as [number, number, number], radius: 6 }; }
  updateCorrection(origin: ClientTrackingOrigin | null, floorY: number | null, viewportHeight: number): void {
    this.correction.update(origin, getTime(), floorY ?? undefined, viewportHeight);
    const position = this.indicator.object.getTransform().getWorldPosition();
    this.markerRoot.getTransform().setWorldPosition(position);
    this.connector.object.getTransform().setWorldPosition(position);
    if (floorY !== null) {
      const bottom = Math.max(3, position.y - floorY - 2);
      if (bottom > 3) this.connector.segments([[0, -3, 0], [0, -bottom, 0]], 0.275, ROBOT_LINE_STYLE.selectedOpacity);
      else this.connector.hide();
    }
  }
  reset(): void { this.setPickingEnabled(false); this.correction.reset(); this.progress = this.selectionProgress = 0; this.selected = this.hovered = false; this.outline.hide(); this.circle.hide(); this.setAgentLabel(null); }
}
