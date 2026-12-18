import { NavigationMapGesture, type MapRegion, clipNavigationMapSegment } from "@dimos-ar-client/navigation/NavigationMapProjection";
import { NAVIGATION_MAP_MARKER_STYLE } from "@dimos-ar-client/presentation/WorldPresentation";
import { inversePose, multiplyRotation, rotateVecByQuat } from "@dimos-ar-client/localization/ClientTracking";
import * as THREE from "three";
import { Text } from "troika-three-text";
import type { NavigationMapSnapshot } from "@dimos-ar-client/ClientContracts";
import { registerRayTarget } from "../input/WebXRInteraction";
import { disposeTextResources, syncText, UI_FONT_SEMIBOLD } from "../presentation/SceneResources";
import { AdaptiveDashedLineRenderer } from "../presentation/AdaptiveDashedLineRenderer";
import { PANEL_DRAG_BAR_HALF_WIDTH, panelDragBar, panelIcon } from "../presentation/RobotPanelFrame";
import { DIMOS_AR_DESIGN } from "../presentation/DimOSARDesign";
import { buttonSurfaceBacking, buttonMaterial, tintButtonBacking } from "../presentation/SurfaceMaterials";

type XY = readonly [number, number];
type Region = MapRegion;
type Ray = { origin: readonly number[]; direction: readonly number[] };

export interface NavigationMapPorts {
  view(): NavigationMapSnapshot | null;
  robotDescription?(): { body_bounds_m: readonly [number, number, number]; base_height_m: number } | null;
  setViewport(viewport: { center?: XY; radiusM: number } | null): void;
  submit(position: XY): Promise<void>;
  cancelPending(): void;
  error(message: string): void;
  feedback?(message: string, pending: boolean): void;
}

const RADIUS_M = 4;
const PRIMARY_GRIP = "primary";
const SECONDARY_GRIP = "secondary";
const HANDLE_GAP = 0.008;
const HANDLE_HALF_WIDTH = PANEL_DRAG_BAR_HALF_WIDTH / 2;
const MAP_CONTROL_SCALE = 3 / 8 * 1.3;
const MAP_CONTROL_SIZE = DIMOS_AR_DESIGN.controls.iconSize * MAP_CONTROL_SCALE;
const MAP_CONTROL_THICKNESS = (DIMOS_AR_DESIGN.depth.secondary + DIMOS_AR_DESIGN.depth.controlOverlap) *
  DIMOS_AR_DESIGN.depth.controlThicknessScale / 2;
const HANDLE_LENGTH = 0.12;

function curvedHandle(radius: number): THREE.ShapeGeometry {
  const centerRadius = radius * 1.015 + HANDLE_GAP + HANDLE_HALF_WIDTH;
  const halfAngle = HANDLE_LENGTH / (2 * centerRadius);
  const start = -Math.PI / 2 - halfAngle, end = -Math.PI / 2 + halfAngle;
  const shape = new THREE.Shape();
  shape.absarc(0, 0, centerRadius + HANDLE_HALF_WIDTH, start, end, false);
  shape.absarc(centerRadius * Math.cos(end), centerRadius * Math.sin(end), HANDLE_HALF_WIDTH, end, end + Math.PI, false);
  shape.absarc(0, 0, centerRadius - HANDLE_HALF_WIDTH, end, start, true);
  shape.absarc(centerRadius * Math.cos(start), centerRadius * Math.sin(start), HANDLE_HALF_WIDTH, start + Math.PI, start + Math.PI * 2, false);
  shape.closePath();
  return new THREE.ShapeGeometry(shape);
}

function unitBoxEdges(): THREE.EdgesGeometry {
  const box = new THREE.BoxGeometry(1, 1, 1);
  const edges = new THREE.EdgesGeometry(box);
  box.dispose();
  return edges;
}

export class WebXRNavigationMap {
  readonly object = new THREE.Group();
  private readonly content = new THREE.Group();
  private readonly worldPosition = new THREE.Vector3();
  private readonly worldScale = new THREE.Vector3();
  private readonly parentRotation = new THREE.Quaternion();
  private readonly dockRotation = new THREE.Quaternion();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);
  private readonly mapData = new THREE.Group();
  private readonly plate: THREE.Mesh<THREE.CircleGeometry, THREE.ShaderMaterial>;
  private readonly underside = new THREE.Mesh(new THREE.CircleGeometry(1, 72),
    new THREE.MeshBasicMaterial({ color: 0x202022, side: THREE.BackSide }));
  private readonly side = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 0.004, 72, 1, true),
    new THREE.MeshBasicMaterial({ color: 0x202022 }));
  private readonly sphere = this.marker(0xffffff, 0.008);
  private readonly ghost = this.marker(0xffffff, 0.009);
  private readonly target = this.arrow("Navigation map target", 0.009);
  private readonly tether = new AdaptiveDashedLineRenderer(0.001, 0.002, 0.002, 1);
  private readonly rim = new THREE.Mesh(new THREE.RingGeometry(0.965, 1.015, 72), new THREE.MeshBasicMaterial({ color: 0x202022 }));
  private readonly resize = panelDragBar();
  private readonly resizeRight = panelDragBar();
  private readonly compass = this.roundControl("Compass orientation");
  private readonly pinButton = this.roundControl("Follow robot");
  private initialHeading: number | null = null;
  private readonly sphereHit = new THREE.Mesh(new THREE.SphereGeometry(0.016), new THREE.MeshBasicMaterial({ visible: false }));
  private readonly recenter = this.marker(0xffffff, 0.013);
  private readonly recenterArrow = new THREE.Mesh(new THREE.ConeGeometry(0.008, 0.024, 4).rotateZ(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0xffffff }));
  private readonly heading = this.arrow("Navigation map heading", 0.009);
  private readonly scaleBar = this.lines(3, 0xdddddd);
  private readonly scaleLabel = new Text();
  private readonly route = new THREE.Mesh(new THREE.BufferGeometry(),
    new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, vertexColors: true,
      transparent: true, depthWrite: false }));
  private readonly points = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 0.003, vertexColors: true }));
  private readonly debugRobot = new THREE.Group();
  private readonly debugBounds = new THREE.LineSegments(unitBoxEdges(), new THREE.LineBasicMaterial({ color: 0xffffff }));
  private debugEnabled = false;
  private texture: THREE.DataTexture | null = null;
  private pixels = new Uint8Array(0);
  private drawn: { snapshot: NavigationMapSnapshot | null; center: XY; radius: number; mapRadius: number } | null = null;
  private cells: NavigationMapSnapshot["cells"] | null = null;
  private snapshot: NavigationMapSnapshot | null = null;
  private readonly gesture: NavigationMapGesture;
  get viewport() { return this.gesture.viewport; }
  private get metersPerUnit() { return this.gesture.metersPerUnit; }
  private handleRadius = 0;
  get mapRadius(): number { return this.viewport.radiusM; }
  private progress = 0;
  private open = false;
  private subscribed = false;
  private dirtyViewport = false;
  private lastHoldAt = 0;
  private gestureTarget: THREE.Object3D | undefined;

  constructor(private readonly ports: NavigationMapPorts) {
    this.gesture = new NavigationMapGesture({
      viewport: (value, immediate) => {
        if (immediate) {
          this.dirtyViewport = false;
          if (!value || this.subscribed) this.ports.setViewport(value);
        } else this.dirtyViewport = true;
      },
      submit: position => this.submitGoal(position),
      cancelPending: () => this.ports.cancelPending(),
    });
    this.plate = new THREE.Mesh(new THREE.CircleGeometry(1, 72), new THREE.ShaderMaterial({
      uniforms: { grid: { value: null }, bounds: { value: new THREE.Vector4() }, center: { value: new THREE.Vector2() },
        ready: { value: false }, mapRadius: { value: RADIUS_M }, panelTint: { value: new THREE.Color(0x202022) } },
      vertexShader: `varying vec2 positionOnDisc;
        void main() { positionOnDisc = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform sampler2D grid; uniform vec4 bounds; uniform vec2 center; uniform bool ready; uniform float mapRadius; uniform vec3 panelTint; varying vec2 positionOnDisc;
        void main() {
          vec2 st = (center + positionOnDisc * mapRadius - bounds.xy) / max(bounds.zw, vec2(.001));
          vec3 color = panelTint;
          if (ready && all(greaterThanEqual(st, vec2(0))) && all(lessThan(st, vec2(1)))) {
            float v = texture2D(grid, st).r * 255.0;
            color = v < .5 ? vec3(.14) : mix(vec3(.21, .25, .26), vec3(.82, .76, .67), (v - 1.0) / 100.0);
          }
          gl_FragColor = vec4(color, 1.0);
          #include <colorspace_fragment>
        }`,
    }));
    this.rim.position.z = 0.001;
    this.underside.position.z = -0.004;
    this.side.rotation.x = Math.PI / 2;
    this.side.position.z = -0.002;
    this.underside.name = "Navigation map underside";
    this.object.name = "Go2 navigation map";
    this.object.userData.navigationMapDock = true;
    this.object.visible = false;
    this.content.rotation.x = -Math.PI / 2;
    this.object.add(this.content);
    this.plate.name = "Navigation map face";
    this.sphereHit.name = "Navigation map robot sphere";
    this.resize.name = "Navigation map resize";
    this.resizeRight.name = "Navigation map resize right";
    this.resize.position.set(0, -1.07, 0.004);
    this.recenter.name = "Recenter navigation map";
    this.recenter.material.visible = false;
    this.recenter.add(this.recenterArrow);
    this.scaleLabel.font = UI_FONT_SEMIBOLD;
    this.scaleLabel.fontSize = 0.008;
    this.scaleLabel.anchorX = "center";
    this.scaleLabel.anchorY = "bottom";
    this.scaleLabel.color = 0xdddddd;
    this.scaleLabel.raycast = () => {};
    this.tether.setSegments([[0, 0, 0.001], [0, 0, 0.032]]);
    this.debugRobot.name = "Navigation map robot debug";
    this.debugBounds.name = "Navigation map robot bounds";
    this.debugRobot.add(this.debugBounds);
    for (const [axis, color] of [[new THREE.Vector3(1, 0, 0), 0xff0000], [new THREE.Vector3(0, 1, 0), 0x00ff00], [new THREE.Vector3(0, 0, 1), 0x0000ff]] as const) {
      this.debugRobot.add(new THREE.ArrowHelper(axis, new THREE.Vector3(), 0.24, color, 0.055, 0.04));
    }
    this.debugRobot.traverse(node => { node.raycast = () => {}; });
    this.addControlIcon(this.compass, [[0, .018], [-.009, -.012], [0, -.006], [.009, -.012], [0, .018]]);
    this.addControlIcon(this.pinButton, [[-.009, .012], [.009, .012], [.005, .004], [.005, 0],
      [.009, -.004], [-.009, -.004], [-.005, 0], [-.005, .004], [-.009, .012], [0, -.004], [0, -.017]]);
    this.mapData.add(this.plate, this.sphere, this.sphereHit, this.tether.object,
      this.heading, this.route, this.target, this.points, this.recenter, this.ghost, this.debugRobot);
    this.route.frustumCulled = false;
    this.content.add(this.underside, this.side, this.rim, this.resize, this.resizeRight, this.mapData, this.scaleBar, this.scaleLabel, this.compass, this.pinButton);
    this.points.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(128 * 3), 3));
    this.points.geometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(128 * 3), 3));
    this.points.frustumCulled = false;
    this.register(this.plate, "face", 6);
    this.register(this.sphereHit, "sphere", 5);
    this.register(this.resize, "resize", 5);
    this.register(this.resizeRight, "resize", 5);
    this.register(this.compass, "compass", 3);
    this.register(this.pinButton, "pin", 3);
    this.register(this.recenter, "recenter", 5);
  }

  setClickToWalk(enabled: boolean): void {
    this.gesture.setClickToWalk(enabled);
    this.drawGhost();
  }
  setOrientation(headset: THREE.Quaternion, dockYaw: number, origin: { shared_frame_id: string; odom_reference_id: string; orientation: readonly number[] } | null): void {
    if (this.initialHeading === null) {
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(headset);
      if (forward.x * forward.x + forward.z * forward.z >= 1e-6) {
        this.initialHeading = Math.atan2(-forward.x, -forward.z);
      }
    }
    if (!this.object.visible) return;
    let worldAngle = this.initialHeading ?? dockYaw;
    if (origin && this.snapshot && origin.shared_frame_id === this.snapshot.shared_frame_id && origin.odom_reference_id === this.snapshot.odom_reference_id) {
      const [x, y, z, w] = origin.orientation;
      const inverse = inversePose({ position: [0, 0, 0], orientation: [x, y, z, w] });
      const [east, north] = rotateVecByQuat(multiplyRotation(inverse.orientation, this.snapshot.map_odom_rotation), [1, 0, 0]);
      if (Math.hypot(east, north) >= 1e-6) worldAngle = Math.atan2(north, east);
    }
    this.mapData.rotation.z = this.gesture.rotation(Math.PI / 2 + worldAngle - dockYaw);
  }
  resetTrackingReference(): void { this.initialHeading = null; }

  setDebug(enabled: boolean): void {
    if (this.debugEnabled !== enabled) { this.debugEnabled = enabled; this.drawn = null; }
  }

  setMotionAvailable(available: boolean) {
    this.gesture.setMotionAvailable(available);
    this.drawGhost();
  }

  get capturing() { return this.gesture.active; }
  get physicalRadius() { return this.gesture.diameterM / 2; }
  owns(object: THREE.Object3D) { return object.userData.navigationMap === this; }
  canInteract(object: THREE.Object3D, point: THREE.Vector3) {
    return this.open && this.progress > 0.35 && this.owns(object) &&
      this.content.worldToLocal(point.clone()).z >= -0.003;
  }

  isPokeControl(object: THREE.Object3D): boolean { return object === this.compass || object === this.pinButton; }

  activateControl(object: THREE.Object3D, _time: number): boolean {
    return this.open && this.owns(object) && this.gesture.activateControl(object.userData.mapRegion);
  }

  private register(mesh: THREE.Mesh, region: Region, priority: number): void {
    mesh.userData.navigationMap = this;
    mesh.userData.mapRegion = region;
    if (this.isPokeControl(mesh)) mesh.userData.touchButton = true;
    mesh.userData.rayPriority = priority;
    if (mesh.geometry.type !== "SphereGeometry") {
      mesh.userData.proximityTarget = false;
      mesh.userData.topFaceOnly = true;
    }
    registerRayTarget(mesh);
  }

  private arrow(name: string, sizeM: number) {
    const { arrow, arrowIndices } = NAVIGATION_MAP_MARKER_STYLE;
    const geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(arrow.flatMap(([x, y]) => [x * sizeM, y * sizeM, 0]), 3))
      .setIndex([...arrowIndices]);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: 0xffffff }));
    mesh.name = name;
    return mesh;
  }

  private marker(color: number, radius: number) {
    return new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 8), new THREE.MeshBasicMaterial({ color }));
  }

  private roundControl(name: string) {
    const size = MAP_CONTROL_SIZE;
    const mesh = new THREE.Mesh(new THREE.CircleGeometry(size / 2, 48),
      buttonMaterial(size, size, size / 2));
    mesh.name = name;
    const backing = buttonSurfaceBacking(size, size, size / 2, MAP_CONTROL_THICKNESS);
    backing.renderOrder = mesh.renderOrder - 1;
    mesh.add(backing);
    return Object.assign(mesh, { backing });
  }

  private addControlIcon(control: THREE.Mesh, points: readonly (readonly [number, number])[]): void {
    const icon = panelIcon(points.flatMap((point, index) =>
      index ? [points[index - 1], point] : []));
    icon.scale.setScalar(MAP_CONTROL_SCALE);
    icon.position.z = 0.001;
    icon.traverse(node => { node.raycast = () => {}; });
    control.add(icon);
  }

  private lines(capacity: number, color: number) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(capacity * 6), 3));
    const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color }));
    lines.frustumCulled = false;
    return lines;
  }

  update(open: boolean, canSend: boolean, lowerEdge: THREE.Vector3,
    yaw: number, time: number, deltaS: number, available = true): void {
    this.open = open;
    const subscribe = open && available;
    if (subscribe !== this.subscribed) {
      this.subscribed = subscribe;
      this.drawn = null;
      if (subscribe) this.gesture.open();
      else {
        this.gesture.close();
        this.gestureTarget = undefined;
        this.snapshot = null;
        this.drawGhost();
      }
    }
    this.progress = THREE.MathUtils.clamp(this.progress + (open ? 1 : -1) * deltaS / 0.2, 0, 1);
    this.object.visible = this.progress > 0;
    this.object.userData.rayDisabled = !this.object.visible;
    if (this.object.visible) this.place(lowerEdge, yaw);
    if (!open) return;
    if (this.dirtyViewport) this.requestViewport(time);
    this.snapshot = this.subscribed ? this.ports.view() : null;
    this.gesture.update(this.snapshot, available && canSend);
    if (!this.gesture.active) this.gestureTarget = undefined;
    this.drawGhost();
    this.draw();
  }

  place(lowerEdge: THREE.Vector3, yaw: number): void {
    const parent = this.object.parent;
    this.object.position.set(lowerEdge.x + Math.sin(yaw) * this.physicalRadius,
      lowerEdge.y - 0.06, lowerEdge.z + Math.cos(yaw) * this.physicalRadius);
    this.dockRotation.setFromAxisAngle(this.worldUp, yaw);
    const appearance = Math.max(0.001, 1 - (1 - this.progress) ** 3);
    this.object.scale.setScalar(appearance);
    if (parent) {
      parent.worldToLocal(this.object.position);
      this.object.quaternion.copy(parent.getWorldQuaternion(this.parentRotation).invert()).multiply(this.dockRotation);
      this.object.scale.divide(parent.getWorldScale(this.worldScale));
    } else this.object.quaternion.copy(this.dockRotation);
  }

  updateHover(objects: readonly (THREE.Object3D | undefined)[]): void {
    this.resize.material.opacity = objects.includes(this.resize) || this.gesture.region === "resize" ? 1 : 0.6;
    this.resizeRight.material.opacity = objects.includes(this.resizeRight) || this.gesture.region === "resize" ? 1 : 0.6;
    this.sphere.material.color.setHex(objects.includes(this.sphereHit) ? 0xffffff : 0xffffff);
    this.recenterArrow.material.color.setHex(objects.includes(this.recenter) ? 0xffffff : 0xffffff);
    for (const [control, active] of [[this.compass, this.gesture.compassEnabled], [this.pinButton, this.viewport.followingRobot]] as const) {
      const tint = control.material.uniforms.uTint.value as THREE.Color;
      const hovered = objects.includes(control);
      tint.set(active ? DIMOS_AR_DESIGN.colors.toggleActive : DIMOS_AR_DESIGN.colors.secondary);
      control.material.uniforms.uHover.value = hovered ? 1 : 0;
      const icon = control.children.find(child => child !== control.backing) as THREE.Mesh | undefined;
      if (icon) (icon.material as THREE.MeshBasicMaterial).color.set(DIMOS_AR_DESIGN.colors.ink);
      tintButtonBacking(control.backing, tint, hovered ? 1 : 0);
    }
  }

  private draw(): void {
    const radius = this.gesture.diameterM / 2;
    if (this.drawn?.snapshot === this.snapshot && this.drawn.center === this.viewport.centerM &&
        this.drawn.radius === radius && this.drawn.mapRadius === this.mapRadius) return;
    this.drawn = { snapshot: this.snapshot, center: this.viewport.centerM, radius, mapRadius: this.mapRadius };
    this.plate.material.uniforms.mapRadius.value = this.mapRadius;
    for (const mesh of [this.plate, this.underside, this.rim]) mesh.scale.set(radius, radius, 1);
    this.side.scale.set(radius, 1, radius);
    if (this.handleRadius !== radius) {
      this.resize.geometry.dispose();
      this.resize.geometry = curvedHandle(radius);
      if (this.handleRadius === 0) this.resizeRight.geometry.dispose();
      this.resizeRight.geometry = this.resize.geometry;
      this.handleRadius = radius;
    }
    this.resize.position.set(0, 0, 0.004);
    this.resizeRight.position.copy(this.resize.position);
    this.resize.rotation.z = -Math.PI / 2;
    this.resizeRight.rotation.z = Math.PI / 2;
    const controlOffset = MAP_CONTROL_SIZE / 2 + 0.0015;
    const front = -radius * 1.015 - MAP_CONTROL_SIZE / 2 - 0.0015;
    this.compass.position.set(-controlOffset, front, MAP_CONTROL_THICKNESS);
    this.pinButton.position.set(controlOffset, front, MAP_CONTROL_THICKNESS);
    const snapshot = this.snapshot;
    this.plate.material.uniforms.ready.value = !!snapshot;
    this.plate.material.uniforms.center.value.set(...this.viewport.centerM);
    this.sphere.visible = this.sphereHit.visible = this.tether.object.visible = false;
    this.debugRobot.visible = false;
    this.heading.visible = this.target.visible = this.recenter.visible = false;
    this.route.geometry.setDrawRange(0, 0);
    this.points.geometry.setDrawRange(0, 0);
    const barY = radius * 0.72;
    const ideal = this.mapRadius * 0.5;
    const magnitude = 10 ** Math.floor(Math.log10(ideal));
    const value = [1, 2, 5, 10].map(n => n * magnitude).find(n => n >= ideal) ?? magnitude;
    const half = value / this.metersPerUnit / 2;
    this.setSegments(this.scaleBar, [[-half, barY, half, barY], [-half, barY - 0.003, -half, barY + 0.003],
      [half, barY - 0.003, half, barY + 0.003]], 0.002);
    this.scaleBar.visible = snapshot !== null;
    const scaleText = snapshot ? `${Number(value.toPrecision(3))} m` : this.subscribed ? "Loading map…" : "";
    if (this.scaleLabel.text !== scaleText) { this.scaleLabel.text = scaleText; syncText(this.scaleLabel); }
    this.scaleLabel.position.set(0, snapshot ? barY + 0.004 : 0, 0.003);
    if (!snapshot) return;
    this.updateTexture(snapshot);
    const robot = this.local([snapshot.robot[0], snapshot.robot[1]]);
    const distance = Math.hypot(...robot);
    const description = this.ports.robotDescription?.();
    if (this.debugEnabled && description) {
      const [length, width, height] = description.body_bounds_m;
      const extent = Math.hypot(length, width) / (2 * this.metersPerUnit);
      this.debugRobot.visible = distance + Math.max(extent, 0.24 / this.metersPerUnit) <= radius;
      this.debugRobot.position.set(...robot, 0.002 + description.base_height_m / this.metersPerUnit);
      this.debugRobot.rotation.z = snapshot.robot[2];
      this.debugRobot.scale.setScalar(1 / this.metersPerUnit);
      this.debugBounds.scale.set(length, width, height);
      this.debugBounds.position.z = height / 2 - description.base_height_m;
    }
    this.sphere.visible = this.sphereHit.visible = this.tether.object.visible = distance <= radius;
    this.heading.visible = this.sphere.visible;
    this.recenter.visible = distance > radius;
    if (this.sphere.visible) {
      this.sphere.position.set(...robot, 0.04);
      this.sphereHit.position.copy(this.sphere.position);
      this.tether.object.position.set(...robot, 0);
      this.heading.position.set(...robot, NAVIGATION_MAP_MARKER_STYLE.headingHeightM);
      this.heading.rotation.z = snapshot.robot[2];
    } else {
      this.recenter.position.set(robot[0] / distance * radius * 0.89, robot[1] / distance * radius * 0.89, 0.01);
      this.recenterArrow.rotation.z = Math.atan2(robot[1], robot[0]);
    }
    if (snapshot.target) {
      const target = this.local([snapshot.target[0], snapshot.target[1]]);
      this.target.rotation.z = snapshot.target[2];
      this.target.visible = Math.hypot(...target) <= radius;
      this.target.position.set(...target, NAVIGATION_MAP_MARKER_STYLE.targetHeightM);
    }
    const halfWidth = NAVIGATION_MAP_MARKER_STYLE.routeWidthM / 2;
    const segments = snapshot.route.flatMap(([x1, y1, x2, y2]) => {
      const segment = clipNavigationMapSegment(this.local([x1, y1]), this.local([x2, y2]), Math.max(0, radius - halfWidth));
      return segment ? [segment] : [];
    });
    const total = segments.reduce((sum, [ax, ay, bx, by]) => sum + Math.hypot(bx - ax, by - ay), 0);
    const fade = Math.min(0.012, total / 2);
    const vertices: number[] = [], routeColors: number[] = [];
    let routeDistance = 0;
    for (const [ax, ay, bx, by] of segments) {
      const length = Math.hypot(bx - ax, by - ay);
      if (length < 1e-6) continue;
      const nx = (ay - by) * halfWidth / length, ny = (bx - ax) * halfWidth / length;
      // Add fade boundaries even when a route consists of a single long segment.
      const cuts = [0, ...[...new Set([fade, total / 2, total - fade])].filter(d => d > routeDistance && d < routeDistance + length)
        .map(d => (d - routeDistance) / length), 1];
      for (let i = 1; i < cuts.length; i++) {
        for (const [t, side] of [[cuts[i - 1], 1], [cuts[i - 1], -1], [cuts[i], 1],
          [cuts[i - 1], -1], [cuts[i], -1], [cuts[i], 1]]) {
          vertices.push(ax + (bx - ax) * t + nx * side, ay + (by - ay) * t + ny * side, 0.003);
          const along = routeDistance + t * length;
          routeColors.push(1, 1, 1, Math.max(0, Math.min(1, along / fade, (total - along) / fade)));
        }
      }
      routeDistance += length;
    }
    this.route.geometry.dispose();
    this.route.geometry = new THREE.BufferGeometry()
      .setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3))
      .setAttribute("color", new THREE.Float32BufferAttribute(routeColors, 4));
    this.route.geometry.setDrawRange(0, vertices.length / 3);
    const positions = this.points.geometry.getAttribute("position"), colors = this.points.geometry.getAttribute("color");
    this.points.material.size = 0.003 * THREE.MathUtils.clamp(Math.sqrt(radius / 0.14), 0.85, 1.25);
    let count = 0;
    const color = new THREE.Color();
    for (const [index, [x, y, z]] of snapshot.heights.entries()) {
      const p = this.local([x, y]), d = Math.hypot(...p) / radius;
      if (d > 0.86 || count >= positions.count) continue;
      if (this.mapRadius >= 4 && d > 0.55 && index % 3 === 2) continue;
      const taper = 1 - THREE.MathUtils.smoothstep(d, 0.55, 1);
      positions.setXYZ(count, ...p, 0.004 + Math.max(0, z) / this.metersPerUnit * taper);
      color.setHSL(0.60 - THREE.MathUtils.clamp(z / 1.5, 0, 1) * 0.60, 0.72, 0.62);
      colors.setXYZ(count++, color.r, color.g, color.b);
    }
    positions.needsUpdate = colors.needsUpdate = true;
    this.points.geometry.setDrawRange(0, count);
  }

  private updateTexture(snapshot: NavigationMapSnapshot): void {
    if (this.cells !== snapshot.cells) {
      if (!this.texture || this.texture.image.width !== snapshot.width || this.texture.image.height !== snapshot.height) {
        this.texture?.dispose();
        this.pixels = new Uint8Array(snapshot.width * snapshot.height);
        this.texture = new THREE.DataTexture(this.pixels, snapshot.width, snapshot.height,
          THREE.RedFormat, THREE.UnsignedByteType);
        this.plate.material.uniforms.grid.value = this.texture;
      }
      snapshot.cells.copyDisplayBytes(this.pixels);
      this.texture.needsUpdate = true;
      this.cells = snapshot.cells;
    }
    this.plate.material.uniforms.bounds.value.set(...snapshot.origin, snapshot.width * snapshot.resolution, snapshot.height * snapshot.resolution);
  }

  private setSegments(lines: THREE.LineSegments, segments: readonly (readonly [number, number, number, number])[], z: number): void {
    const vertices = lines.geometry.getAttribute("position");
    const count = Math.min(segments.length, vertices.count / 2);
    for (let index = 0; index < count; index++) {
      const [x1, y1, x2, y2] = segments[index];
      vertices.setXYZ(index * 2, x1, y1, z);
      vertices.setXYZ(index * 2 + 1, x2, y2, z);
    }
    vertices.needsUpdate = true;
    lines.geometry.setDrawRange(0, count * 2);
  }

  begin(object: THREE.Object3D, ray: Ray, fallback: THREE.Vector3, time: number): boolean {
    const region = object.userData.mapRegion as Region;
    if (!this.canInteract(object, fallback)) return false;
    const start = this.pick(ray, region);
    if (!start || !this.gesture.begin(PRIMARY_GRIP, region, start, time / 1000, this.mapData.rotation.z, true)) return false;
    this.gestureTarget = object;
    this.lastHoldAt = time;
    return true;
  }

  directRay(point: THREE.Vector3): Ray | null {
    const height = this.object.getWorldPosition(this.worldPosition).y;
    if (this.gesture.region === "resize") return { origin: [point.x, height + 0.10, point.z], direction: [0, -1, 0] };
    if (point.y < height - 0.004) return null;
    return { origin: [point.x, point.y + 0.10, point.z], direction: [0, -1, 0] };
  }

  pointer(ray: Ray, target = this.gestureTarget): THREE.Vector3 | null {
    const region = target?.userData.mapRegion as Region | undefined;
    if (target && region && ["compass", "pin", "recenter"].includes(region)) {
      return target.getWorldPosition(new THREE.Vector3());
    }
    const point = this.pick(ray, region);
    if (!point) return null;
    const radius = this.gesture.diameterM / 2;
    if (target && region === "resize") {
      const handle = target;
      const local = new THREE.Vector3(point[0], point[1], 0).applyAxisAngle(new THREE.Vector3(0, 0, 1), -handle.rotation.z);
      const centerRadius = radius * 1.015 + HANDLE_GAP + HANDLE_HALF_WIDTH;
      const halfAngle = HANDLE_LENGTH / (2 * centerRadius);
      const angle = THREE.MathUtils.clamp(Math.atan2(local.x, -local.y), -halfAngle, halfAngle);
      return handle.localToWorld(new THREE.Vector3(centerRadius * Math.sin(angle), -centerRadius * Math.cos(angle), 0));
    }
    const distance = Math.hypot(...point);
    const factor = distance > radius ? radius / distance : 1;
    return this.mapData.localToWorld(new THREE.Vector3(point[0] * factor, point[1] * factor, region === "sphere" ? this.sphere.position.z : 0.002));
  }

  hold(ray: Ray, time = performance.now()): void {
    const current = this.pick(ray);
    if (!this.gesture.active) return;
    const dt = Math.max(0, Math.min(0.1, (time - this.lastHoldAt) / 1000));
    if (current) this.lastHoldAt = time;
    this.gesture.hold(PRIMARY_GRIP, current, time / 1000, dt, this.object.getWorldScale(this.worldScale).x);
    if (this.gesture.region === "resize") this.draw();
    this.drawGhost();
  }

  beginScale(first: Ray, second: Ray, target: THREE.Object3D): boolean {
    const started = this.gesture.beginScale(SECONDARY_GRIP, this.pick(first, "resize"), this.pick(second, "resize"),
      target.userData.mapRegion);
    this.drawGhost();
    return started;
  }

  holdScale(first: Ray, second: Ray, deltaS: number): void {
    const a = this.pick(first, "resize"), b = this.pick(second, "resize");
    if (!a || !b || !this.gesture.secondOwner) return;
    this.gesture.holdScale(a, b, deltaS);
    if (this.gesture.region === "resize") this.draw();
    else if (!this.gesture.compassEnabled) this.mapData.rotation.z = this.gesture.manualRotation;
  }

  endScale(remaining?: Ray): void {
    const region = this.gesture.region === "resize" ? "resize" : "face";
    const start = remaining && this.pick(remaining, region);
    this.gesture.endScale(PRIMARY_GRIP, start ?? undefined);
  }

  complete(ray: Ray, time: number): void {
    if (!this.gesture.active || !this.open || this.gesture.region === "resize") return;
    this.hold(ray, time);
    const current = this.pick(ray);
    if (!current) return;
    this.gesture.release(PRIMARY_GRIP, current, time / 1000, this.mapData.rotation.z,
      this.object.getWorldScale(this.worldScale).x);
    if (!this.gesture.active) this.gestureTarget = undefined;
    this.drawGhost();
  }

  private submitGoal(position: XY): void {
    const latest = this.ports.view();
    if (!latest || latest.odom_reference_id !== this.snapshot?.odom_reference_id ||
        latest.source_generation !== this.snapshot.source_generation) return;
    this.ports.feedback?.("Sending goal…", true);
    void this.ports.submit(position).then(
      () => { if (this.open) this.ports.feedback?.("Goal sent", false); },
      error => { if (this.open) this.ports.error(error instanceof Error ? error.message : String(error)); });
  }

  private drawGhost(): void {
    const point = this.gesture.ghost;
    this.ghost.visible = point !== null;
    if (point) this.ghost.position.set(...point, 0.009);
  }

  abort(cancelPending = false): void {
    if (cancelPending) this.dirtyViewport = false;
    this.gesture.abort(cancelPending);
    this.gestureTarget = undefined;
    this.drawGhost();
  }

  private requestViewport(_time: number): void {
    this.dirtyViewport = false;
    if (this.subscribed) this.ports.setViewport(this.viewport.request);
  }

  private pick(ray: Ray, region: Region | null | undefined = this.gesture.region): XY | null {
    const frame = region && ["resize", "compass", "pin"].includes(region) ? this.content : this.mapData;
    frame.updateWorldMatrix(true, false);
    const origin = frame.worldToLocal(new THREE.Vector3(ray.origin[0], ray.origin[1], ray.origin[2]));
    const p = frame.worldToLocal(new THREE.Vector3(ray.origin[0] + ray.direction[0],
      ray.origin[1] + ray.direction[1], ray.origin[2] + ray.direction[2])).sub(origin);
    if (origin.z < 0 || p.z >= -0.0001) return null;
    const distance = -origin.z / p.z;
    const x = origin.x + p.x * distance, y = origin.y + p.y * distance;
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
  }
  private local(point: XY): XY {
    return this.viewport.toLocal(point, this.metersPerUnit);
  }

  suspend(): void {
    this.open = this.subscribed = false;
    this.drawn = null;
    this.progress = 0;
    this.object.visible = false;
    this.object.userData.rayDisabled = true;
    this.snapshot = null;
    this.gesture.close();
    this.gestureTarget = undefined;
    this.drawGhost();
  }

  dispose(): void {
    this.suspend();
    this.tether.object.removeFromParent();
    this.tether.dispose();
    this.texture?.dispose();
    this.scaleLabel.removeFromParent();
    disposeTextResources(this.scaleLabel);
    this.object.traverse(object => {
      if (object instanceof THREE.Mesh || object instanceof THREE.Points || object instanceof THREE.LineSegments) {
        object.geometry.dispose();
        object.material.dispose();
      }
    });
    this.object.removeFromParent();
  }
}
