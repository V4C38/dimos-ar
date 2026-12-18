import type { NavigationMapSnapshot, RobotDescription, ReadonlyFacts } from "DimOSARClient.lspkg/Scripts/DimOSARClient/ClientContracts";
import type { NavigationMapController } from "DimOSARClient.lspkg/Scripts/DimOSARClient/navigation/NavigationMapProjection";
import { NAVIGATION_MAP_MARKER_STYLE } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/WorldPresentation";
import { AdaptiveStrokeRenderer, WorldMeshRenderer, circleMesh, sphereMesh, strokeMesh2D } from "../presentation/WorldMeshRenderer";
import { createText, COLOR_WHITE, createIconButton, setButtonSelected, uiMaterialLayer, type IconButtonResult } from "../presentation/UIKit";
import { SpecsMapPixels, projectSpecsMap } from "./SpecsMapGesture";

const IMAGE_MATERIAL = requireAsset("SpectaclesUIKit.lspkg/Materials/Image.mat") as Material;
const POSE_MATERIAL = requireAsset("../../../Materials/PoseIndicator.mat") as Material;
const SEGMENTS = 48;
const CONTROL_SIZE = 2.3 * 1.3;

const DISC_DIRECTIONS = [[0, 0], ...Array.from({ length: SEGMENTS + 1 }, (_, i) => {
  const angle = i / SEGMENTS * Math.PI * 2;
  return [Math.cos(angle), Math.sin(angle)];
})];
const DISC_INDICES = Array.from({ length: SEGMENTS }, (_, i) => [0, i + 1, i + 2]).flat();


function sameCoordinates(a: readonly number[] | null, b: readonly number[] | null): boolean {
  return a === b || (a !== null && b !== null && a.every((coordinate, i) => coordinate === b[i]));
}

/** Native map geometry; input, panel positioning and subscriptions are owned separately. */
export class SpecsNavigationMapView {
  readonly root: SceneObject;
  readonly dataRoot: SceneObject;
  private readonly disc: WorldMeshRenderer;
  private readonly background: WorldMeshRenderer;
  private readonly rim: WorldMeshRenderer;
  private readonly route: AdaptiveStrokeRenderer;
  private readonly robot: WorldMeshRenderer;
  private readonly target: WorldMeshRenderer;
  private readonly ghost: WorldMeshRenderer;
  private readonly heading: WorldMeshRenderer;
  private readonly tether: AdaptiveStrokeRenderer;
  private readonly resizeLeft: WorldMeshRenderer;
  private readonly resizeRight: WorldMeshRenderer;
  readonly compass: IconButtonResult;
  readonly follow: IconButtonResult;
  private readonly recenter: WorldMeshRenderer;
  private readonly scale: AdaptiveStrokeRenderer;
  private readonly scaleLabel: Text;
  private debugRoot: SceneObject | null = null;
  private debugBox: AdaptiveStrokeRenderer | null = null;
  private debugAxes: AdaptiveStrokeRenderer[] = [];
  private debugFrame: ReturnType<typeof projectSpecsMap> | null = null;
  private debugDescription: ReadonlyFacts<RobotDescription> | null = null;
  private compassSelected: boolean | null = null;
  private followSelected: boolean | null = null;
  private debugKey = "";
  private projected: ReturnType<typeof projectSpecsMap> | null = null;
  private readonly pixels = new SpecsMapPixels();
  private texture: Texture | null = null;
  private textureWidth = 0;
  private discPositions: number[] = [];
  private readonly discUvs: number[] = [];
  private textureHeight = 0;
  private padded = new Uint8Array(0);
  private lastSnapshot: NavigationMapSnapshot | null = null;
  private lastCenter: readonly [number, number] | null = null;
  private lastRadius = 0;
  private lastDiameter = 0;
  private loadingDiameter = 0;
  private controlsDiameter = 0;
  private rotation: number | null = null;
  private appearance = 0;
  private lastGhost: readonly [number, number] | null = null;
  private disposed = false;
  private textureUploads = 0;
  private geometryUpdates = 0;
  private readonly updateMilliseconds: number[] = [];
  private nextUpdateSample = 0;
  private updateTiming: { p95UpdateMs: number; worstUpdateMs: number } | null = null;

  constructor(parent: SceneObject) {
    this.root = global.scene.createSceneObject("SpecsNavigationMap"); this.root.setParent(parent);
    this.dataRoot = global.scene.createSceneObject("NavigationMapData"); this.dataRoot.setParent(this.root);
    this.disc = new WorldMeshRenderer(this.dataRoot, "NavigationMapFace", IMAGE_MATERIAL);
    this.background = new WorldMeshRenderer(this.dataRoot, "NavigationMapBackground");
    this.rim = new WorldMeshRenderer(this.root, "NavigationMapRim");
    this.route = new AdaptiveStrokeRenderer(this.dataRoot, "NavigationMapRoute");
    this.route.minimumPixels = 1;
    this.heading = this.arrow("NavigationMapHeading", 1);
    this.tether = new AdaptiveStrokeRenderer(this.dataRoot, "NavigationMapTether");
    this.robot = this.marker("NavigationMapRobot", 0.8);
    this.target = this.arrow("NavigationMapTarget", 1.8);
    const targetSphereRadius = 0.65;
    const targetSphere = this.marker("NavigationMapTargetSphere", targetSphereRadius, this.target.object, POSE_MATERIAL);
    targetSphere.object.getTransform().setLocalPosition(new vec3(0, targetSphereRadius, 0));
    targetSphere.visual.setRenderOrder(2);
    this.ghost = this.marker("NavigationMapGhost", 0.9);
    this.ghost.hide();
    this.tether.segments([[0, 0.2, 0], [0, 3.3, 0]], 0.1, 1, 0.2, 0.2);
    this.resizeLeft = new WorldMeshRenderer(this.root, "NavigationMapResizeLeft");
    this.resizeRight = new WorldMeshRenderer(this.root, "NavigationMapResizeRight");
    this.compass = this.control("NavigationMapCompassHit", [
      [0,0.7,-0.45,-0.55],[-0.45,-0.55,0,-0.3],[0,-0.3,0.45,-0.55],[0.45,-0.55,0,0.7],
    ]);
    this.follow = this.control("NavigationMapFollowHit", [
      [-0.5,0.6,0.5,0.6],[0.5,0.6,0.3,0.1],[0.3,0.1,0.55,-0.2],
      [0.55,-0.2,-0.55,-0.2],[-0.55,-0.2,-0.3,0.1],[-0.3,0.1,-0.5,0.6],[0,-0.2,0,-0.8],
    ]);
    this.recenter = new WorldMeshRenderer(this.dataRoot, "NavigationMapRecenter");
    this.scale = new AdaptiveStrokeRenderer(this.root, "NavigationMapScale");
    this.scaleLabel = createText({ parent: this.root, name: "NavigationMapScaleLabel", text: "Loading map…", fontSize: 18, color: COLOR_WHITE,
      position: new vec3(0, 0.3, 0), horizontalAlignment: HorizontalAlignment.Center,
      worldSpaceRect: Rect.create(-4, 4, -1, 1) });
    this.scaleLabel.getSceneObject().getTransform().setLocalRotation(quat.angleAxis(-Math.PI / 2, vec3.right()));
  }
  private arrow(name: string, sizeCm: number): WorldMeshRenderer {
    const visual = new WorldMeshRenderer(this.dataRoot, name);
    const { arrow, arrowIndices } = NAVIGATION_MAP_MARKER_STYLE;
    visual.triangles(arrow.flatMap(([x, y]) => [x * sizeCm, 0, -y * sizeCm]), arrowIndices, [1, 1, 1, 1]);
    visual.visual.setRenderOrder(1);
    return visual;
  }
  private marker(name: string, radius: number, parent = this.dataRoot, material?: Material): WorldMeshRenderer {
    const visual = new WorldMeshRenderer(parent, name, material), geometry = sphereMesh(radius, 12, 8);
    visual.triangles(geometry.positions, geometry.indices, [1, 1, 1, 1], undefined, geometry.normals);
    return visual;
  }
  setVisible(visible: boolean): void {
    this.appearance = visible ? 1 : 0;
    this.root.enabled = visible;
  }
  animate(open: boolean, dt: number): boolean {
    const progress = Math.max(0, Math.min(1, this.appearance + (open ? 1 : -1) * dt / 0.2));
    if (progress !== this.appearance) {
      this.appearance = progress;
      this.root.enabled = progress > 0;
      if (this.root.enabled) this.root.getTransform().setWorldScale(vec3.one().uniformScale(this.worldScale()));
    }
    return open && progress > 0.35;
  }
  private worldScale(): number { return 0.75 * Math.max(0.001, 1 - (1 - this.appearance) ** 3); }
  place(lowerEdge: vec3, yaw: number, diameterM: number): void {
    const scale = 0.75, radiusCm = diameterM * 50 * scale;
    const transform = this.root.getTransform();
    transform.setWorldPosition(lowerEdge.add(new vec3(Math.sin(yaw) * radiusCm, -6 * scale, Math.cos(yaw) * radiusCm)));
    transform.setWorldRotation(quat.angleAxis(yaw, vec3.up()));
    transform.setWorldScale(vec3.one().uniformScale(this.worldScale()));
  }
  setRotation(radians: number): void {
    if (this.rotation === radians) return;
    this.rotation = radians;
    this.dataRoot.getTransform().setLocalRotation(quat.angleAxis(radians, vec3.up()));
  }
  draw(snapshot: NavigationMapSnapshot, viewport: NavigationMapController, diameterM: number, ghost: readonly [number, number] | null,
    debug = false, robotDescription: ReadonlyFacts<RobotDescription> | null = null): void {
    if (this.disposed || !this.root.enabled) return;
    const startedAt = Date.now();
    const wasLoading = this.loadingDiameter !== 0;
    this.loadingDiameter = 0;
    if (wasLoading) this.background.hide();
    const converted = this.pixels.update(snapshot);
    if (converted) this.uploadTexture(snapshot.width, snapshot.height, converted);
    const center = viewport.centerM;
    const previous = this.lastSnapshot;
    const viewportChanged = !sameCoordinates(center, this.lastCenter) ||
      viewport.radiusM !== this.lastRadius || diameterM !== this.lastDiameter;
    const robotChanged = !previous || viewportChanged || !sameCoordinates(snapshot.robot, previous.robot);
    const targetChanged = !previous || viewportChanged || !sameCoordinates(snapshot.target, previous.target);
    const routeChanged = !previous || viewportChanged || (previous.route !== snapshot.route &&
      (previous.route.length !== snapshot.route.length ||
        snapshot.route.some((segment, i) => !sameCoordinates(segment, previous.route[i]))));
    const discChanged = !previous || viewportChanged || previous.width !== snapshot.width || previous.height !== snapshot.height ||
      previous.resolution !== snapshot.resolution || !sameCoordinates(previous.origin, snapshot.origin);
    if (discChanged) this.drawDisc(snapshot, center, viewport.radiusM, diameterM * 50);
    const changed = robotChanged || targetChanged || routeChanged || wasLoading;
    if (discChanged || changed) this.geometryUpdates++;
    if (changed) {
      const frame = projectSpecsMap(snapshot, viewport, diameterM, routeChanged), radiusCm = frame.radius * 100;
      if (robotChanged) this.projected = frame;
      if (diameterM !== this.lastDiameter || wasLoading) {
        const ring = circleMesh(radiusCm * 1.015, radiusCm * 0.05, 1, SEGMENTS);
        this.rim.triangles(ring.positions, ring.indices, [0.125, 0.125, 0.13, 1]);
      }
      if (routeChanged) {
        const segments: [number, number, number][] = [], opacities: number[] = [];
        const total = frame.route.reduce((sum, [ax, ay, bx, by]) => sum + Math.hypot(bx - ax, by - ay), 0);
        const fade = Math.min(0.012, total / 2);
        let distance = 0;
        for (const [ax, ay, bx, by] of frame.route) {
          const length = Math.hypot(bx - ax, by - ay);
          if (length < 1e-6) continue;
          const cuts = [0, ...[...new Set([fade, total / 2, total - fade])].filter(d => d > distance && d < distance + length)
            .map(d => (d - distance) / length), 1];
          for (let i = 1; i < cuts.length; i++) for (const t of [cuts[i - 1], cuts[i]]) {
            segments.push([(ax + (bx - ax) * t) * 100, 0.3, -(ay + (by - ay) * t) * 100]);
            const along = distance + t * length;
            opacities.push(Math.max(0, Math.min(1, along / fade, (total - along) / fade)));
          }
          distance += length;
        }
        this.route.segments(segments, NAVIGATION_MAP_MARKER_STYLE.routeWidthM * 100, 1, 10000, 0, true, [1, 1, 1], opacities);
      }
      if (robotChanged) {
        this.robot.object.enabled = frame.robotVisible;
        this.heading.object.enabled = frame.robotVisible;
        this.tether.object.enabled = frame.robotVisible;
        if (frame.robotVisible) {
          const x = frame.robot[0] * 100, z = -frame.robot[1] * 100, yaw = snapshot.robot[2];
          this.robot.object.getTransform().setLocalPosition(new vec3(x, 4, z));
          this.heading.object.getTransform().setLocalPosition(new vec3(x, NAVIGATION_MAP_MARKER_STYLE.headingHeightM * 100, z));
          this.heading.object.getTransform().setLocalRotation(quat.angleAxis(yaw, vec3.up()));
          this.tether.object.getTransform().setLocalPosition(new vec3(x, 0, z));
        }
        this.recenter.object.enabled = frame.recenter !== null;
        if (frame.recenter) {
          this.recenter.object.getTransform().setLocalPosition(new vec3(frame.recenter[0] * 100, 1, -frame.recenter[1] * 100));
          this.recenter.object.getTransform().setLocalRotation(quat.angleAxis(Math.atan2(frame.robot[1], frame.robot[0]), vec3.up()));
        }
      }
      if (targetChanged) {
        this.target.object.enabled = frame.target !== null;
        if (frame.target && snapshot.target) {
          const transform = this.target.object.getTransform();
          transform.setLocalPosition(new vec3(
            frame.target[0] * 100, NAVIGATION_MAP_MARKER_STYLE.targetHeightM * 100, -frame.target[1] * 100));
          transform.setLocalRotation(quat.angleAxis(snapshot.target[2], vec3.up()));
        }
      }
      if (viewportChanged || !previous) {
        const bar = frame.scaleHalfWidthM * 100, barZ = -radiusCm * 0.72;
        this.scale.segments([[-bar, 0.3, barZ], [bar, 0.3, barZ], [-bar, 0.3, barZ - 0.3], [-bar, 0.3, barZ + 0.3],
          [bar, 0.3, barZ - 0.3], [bar, 0.3, barZ + 0.3]], 0.12, 1, 10000, 0);
        this.scaleLabel.text = `${Number(frame.scaleM.toPrecision(3))} m`;
        this.scaleLabel.getSceneObject().getTransform().setLocalPosition(new vec3(0, 0.4, barZ - 0.6));
      }
      this.ensureControls(radiusCm);
    }
    this.lastSnapshot = snapshot; this.lastCenter = center; this.lastRadius = viewport.radiusM; this.lastDiameter = diameterM;

    if (this.projected) this.drawDebug(snapshot, this.projected, debug, robotDescription);
    if (!sameCoordinates(ghost, this.lastGhost)) {
      this.ghost.object.enabled = ghost !== null;
      if (ghost) this.ghost.object.getTransform().setLocalPosition(new vec3(ghost[0] * 100, 0.9, -ghost[1] * 100));
      this.lastGhost = ghost;
    }
    if (discChanged || changed || converted) {
      this.updateMilliseconds[this.nextUpdateSample] = Math.max(0, Date.now() - startedAt);
      this.nextUpdateSample = (this.nextUpdateSample + 1) % 64;
      this.updateTiming = null;
    }
  }
  private drawDebug(snapshot: NavigationMapSnapshot, frame: ReturnType<typeof projectSpecsMap>,
    enabled: boolean, description: ReadonlyFacts<RobotDescription> | null): void {
    const visibleDescription = enabled ? description : null;
    if (this.debugFrame === frame && this.debugDescription === visibleDescription) return;
    this.debugFrame = frame;
    this.debugDescription = visibleDescription;
    if (!visibleDescription) { if (this.debugRoot) this.debugRoot.enabled = false; return; }
    const [length, width, height] = visibleDescription.body_bounds_m;
    const extent = Math.max(Math.hypot(length, width) / 2, 0.24) / frame.metersPerUnit;
    if (Math.hypot(...frame.robot) + extent > frame.radius) { if (this.debugRoot) this.debugRoot.enabled = false; return; }
    if (!this.debugRoot) {
      this.debugRoot = global.scene.createSceneObject("NavigationMapRobotDebug"); this.debugRoot.setParent(this.dataRoot);
      this.debugBox = new AdaptiveStrokeRenderer(this.debugRoot, "NavigationMapRobotBounds");
      this.debugAxes = ["X", "Y", "Z"].map(axis => new AdaptiveStrokeRenderer(this.debugRoot!, `NavigationMapRobotAxis${axis}`));
    }
    this.debugRoot.enabled = true;
    const transform = this.debugRoot.getTransform();
    transform.setLocalPosition(new vec3(frame.robot[0] * 100, 0.2 + visibleDescription.base_height_m * 100 / frame.metersPerUnit, -frame.robot[1] * 100));
    transform.setLocalRotation(quat.angleAxis(snapshot.robot[2], vec3.up()));
    transform.setLocalScale(vec3.one().uniformScale(1 / frame.metersPerUnit));
    const key = `${length},${width},${height},${visibleDescription.base_height_m}`;
    if (this.debugKey === key) return;
    this.debugKey = key;
    const minY = -visibleDescription.base_height_m * 100, maxY = minY + height * 100, hx = length * 50, hz = width * 50;
    const corners: [number, number, number][] = [];
    for (const y of [minY, maxY]) for (const x of [-hx, hx]) for (const z of [-hz, hz]) corners.push([x, y, z]);
    const points: [number, number, number][] = [];
    for (const [a, b] of [[0,1],[0,2],[1,3],[2,3],[4,5],[4,6],[5,7],[6,7],[0,4],[1,5],[2,6],[3,7]]) points.push(corners[a], corners[b]);
    this.debugBox!.segments(points, 0.1, 1, 10000, 0);
    const axes: [number, number, number][] = [[24,0,0],[0,24,0],[0,0,-24]];
    const colors: [number, number, number][] = [[1,0,0],[0,1,0],[0,0,1]];
    axes.forEach((end, index) => this.debugAxes[index].segments([[0,0,0],end], 0.15, 1, 10000, 0, false, colors[index]));
  }
  private control(name: string, lines: number[][]): IconButtonResult {
    const control = createIconButton(this.root, name, "", CONTROL_SIZE, CONTROL_SIZE, vec3.zero());
    control.labelText.getSceneObject().enabled = false;
    control.sceneObject.getTransform().setLocalRotation(quat.angleAxis(-Math.PI / 2, vec3.right()));
    const icon = new WorldMeshRenderer(control.sceneObject, name + "Icon");
    const glyph = strokeMesh2D(lines, lines.map(() => 1), 0.13, "xy", 1.3);
    icon.object.getTransform().setLocalPosition(new vec3(0, 0, 0.4));
    uiMaterialLayer(icon.visual, 14);
    icon.triangles(glyph.positions, glyph.indices, [1, 1, 1, 1]);
    return control;
  }
  setControls(compass: boolean, follow: boolean): void {
    if (compass !== this.compassSelected) {
      this.compassSelected = compass;
      setButtonSelected(this.compass.button, compass, true);
    }
    if (follow !== this.followSelected) {
      this.followSelected = follow;
      setButtonSelected(this.follow.button, follow, true);
    }
  }
  private drawControls(radius: number): void {
    const handle = strokeMesh2D([[-0.5, -2.8, -0.8, -1.4], [-0.8, -1.4, -0.9, 0],
      [-0.9, 0, -0.8, 1.4], [-0.8, 1.4, -0.5, 2.8]], [1, 1, 1, 1], 0.3, "xz");
    for (const [mesh, side] of [[this.resizeLeft, -1], [this.resizeRight, 1]] as const) {
      mesh.triangles(handle.positions, handle.indices, [0.7, 0.7, 0.7, 1]);
      mesh.object.getTransform().setLocalPosition(new vec3(side * radius * 1.08, 0.2, 0));
      mesh.object.getTransform().setLocalRotation(side === 1 ? quat.angleAxis(Math.PI, vec3.up()) : quat.quatIdentity());
    }
    for (const [control, side] of [[this.compass, -1], [this.follow, 1]] as const) {
      control.sceneObject.getTransform().setLocalPosition(new vec3(side * (CONTROL_SIZE + 0.4) / 2, 0.25, radius + CONTROL_SIZE / 2 + 0.85));
    }
    const arrow = strokeMesh2D([[-0.65, -0.55, 0.65, 0], [0.65, 0, -0.65, 0.55]], [1, 1], 0.22, "xz");
    this.recenter.triangles(arrow.positions, arrow.indices, [1, 1, 1, 1]);
  }
  private ensureControls(radius: number): void {
    if (this.controlsDiameter === radius) return;
    this.controlsDiameter = radius;
    this.drawControls(radius);
  }
  clear(): void {
    if (this.lastSnapshot === null) return;
    this.lastSnapshot = null; this.lastCenter = null; this.lastGhost = null;
    this.projected = null; this.debugFrame = null; this.debugDescription = null;
    this.disc.hide(); this.route.hide(); this.robot.hide(); this.target.hide(); this.ghost.hide();
    this.heading.hide(); this.tether.hide(); this.pixels.clear();
    if (this.debugRoot) this.debugRoot.enabled = false;
  }
  loading(diameterM: number, available = true): void {
    if (!this.root.enabled || this.disposed) return;
    this.clear();
    const label = available ? "Loading map…" : "";
    if (this.scaleLabel.text !== label) this.scaleLabel.text = label;
    if (diameterM === this.loadingDiameter) return;
    this.loadingDiameter = diameterM;
    const radius = diameterM * 50, disc = circleMesh(radius, radius, 1, SEGMENTS), rim = circleMesh(radius * 1.015, radius * 0.05, 1, SEGMENTS);
    this.background.triangles(disc.positions, disc.indices, [0.125, 0.125, 0.13, 1]);
    this.rim.triangles(rim.positions, rim.indices, [0.2, 0.2, 0.2, 1]);
    this.scale.hide(); this.target.hide(); this.robot.hide(); this.heading.hide(); this.tether.hide();
    this.ghost.hide(); this.recenter.hide();
    this.scaleLabel.getSceneObject().getTransform().setLocalPosition(new vec3(0, 0.4, 0));
    this.ensureControls(radius);
  }
  private uploadTexture(width: number, height: number, rgba: Uint8Array): void {
    const w = width + 2, h = height + 2;
    if (!this.texture || this.textureWidth !== w || this.textureHeight !== h) {
      this.texture = ProceduralTextureProvider.createWithFormat(w, h, TextureFormat.RGBA8Unorm);
      this.textureWidth = w; this.textureHeight = h; this.padded = new Uint8Array(w * h * 4);
      (this.disc.material.mainPass as Pass & { baseTex: Texture }).baseTex = this.texture;
      // Only the one-pixel border persists between uploads. Interior pixels are
      // fully replaced below, so initializing them on every snapshot is wasteful.
      for (let i = 0; i < w * h; i++) {
        const p = i * 4; this.padded[p] = this.padded[p + 1] = this.padded[p + 2] = 32; this.padded[p + 3] = 255;
      }
    }
    for (let y = 0; y < height; y++) this.padded.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), ((y + 1) * w + 1) * 4);
    (this.texture.control as ProceduralTextureProvider).setPixels(0, 0, w, h, this.padded);
    this.textureUploads++;
  }
  diagnostics(): { textureUploads: number; geometryUpdates: number; textureBytes: number; visible: boolean;
    updateSamples: number; p95UpdateMs: number; worstUpdateMs: number } {
    if (!this.updateTiming) {
      const samples = this.updateMilliseconds.slice().sort((a, b) => a - b);
      this.updateTiming = {
        p95UpdateMs: samples[Math.ceil(samples.length * 0.95) - 1] ?? 0,
        worstUpdateMs: samples[samples.length - 1] ?? 0,
      };
    }
    return { textureUploads: this.textureUploads, geometryUpdates: this.geometryUpdates,
      textureBytes: this.padded.byteLength, visible: this.root.enabled, updateSamples: this.updateMilliseconds.length,
      ...this.updateTiming };
  }
  private drawDisc(snapshot: NavigationMapSnapshot, center: readonly [number, number], radiusM: number, radiusCm: number): void {
    if (!this.discPositions.length || radiusCm !== this.lastDiameter * 50) {
      this.discPositions = DISC_DIRECTIONS.flatMap(([x, y]) => [x * radiusCm, 0, -y * radiusCm]);
    }
    const gridX = (center[0] - snapshot.origin[0]) / snapshot.resolution;
    const gridY = (center[1] - snapshot.origin[1]) / snapshot.resolution;
    const gridRadius = radiusM / snapshot.resolution;
    this.discUvs.length = 0;
    for (const [x, y] of DISC_DIRECTIONS) {
      this.discUvs.push((1 + gridX + x * gridRadius) / this.textureWidth,
        (1 + gridY + y * gridRadius) / this.textureHeight);
    }
    this.disc.triangles(this.discPositions, DISC_INDICES, [1, 1, 1, 1], this.discUvs);
  }
  dispose(): void { if (!this.disposed) { this.disposed = true; this.pixels.clear(); this.root.destroy(); this.texture = null; } }
}
