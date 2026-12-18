import { expect, it, vi } from "vitest";
import { RobotWorldRenderer } from "../../Assets/Scripts/DimOSSpecsClient/presentation/RobotWorldRenderer";
import { MarkerActionHover } from "DimOSARClient.lspkg/Scripts/DimOSARClient/presentation/WorldPresentation";
import { setMockTime } from "../setup/lens-globals";

function relocalizeFixture() {
  const marker = new vec3(15, 5, -170);
  const position = new vec3(15, 12, -170);
  const transform = { setLocalScale: vi.fn(), setWorldPosition: vi.fn(), setWorldRotation: vi.fn() };
  const button = { enabled: false, getTransform: () => transform, getParent: () => null };
  return {
    button, position, transform, camera: { getTransform: () => ({ getWorldPosition: () => position }) } as unknown as SceneObject,
    state: {
      sphereControl: true,
      markerRoot: { enabled: true, getTransform: () => ({ getWorldPosition: () => marker }) },
      relocalizeButton: { sceneObject: button },
      relocalizeHover: new MarkerActionHover(),
      sphereHoverSources: new Set<number>(),
      buttonHoverSources: new Set<number>(),
    },
  };
}

it("retires robot picking and outlines when disconnect clears the description", () => {
  // Native scene allocation is exercised by the CLAD review. Keep this regression
  // focused on the connected -> disconnected model boundary that crashed Preview.
  const colliderRoot = { enabled: true, getTransform: () => ({ setLocalPosition: vi.fn() }) };
  const outline = { hide: vi.fn() }, circle = { hide: vi.fn() }, connector = { hide: vi.fn() };
  const setAgentLabel = vi.fn();
  const renderer = Object.assign(Object.create(RobotWorldRenderer.prototype), {
    ...relocalizeFixture().state, colliderRoot, collider: { shape: {} }, outline, circle, connector,
    correction: { reset: vi.fn() }, setAgentLabel,
  }) as RobotWorldRenderer;
  renderer.setRobot({ display_name: "Go2", body_bounds_m: [0.7, 0.5, 0.55], footprint_m: [0.7, 0.5], base_height_m: 0.33 });
  renderer.setSelected(true);
  expect(colliderRoot.enabled).toBe(true);
  expect(() => renderer.setRobot(null)).not.toThrow();
  expect(colliderRoot.enabled).toBe(false);
  expect(outline.hide).toHaveBeenCalled(); expect(circle.hide).toHaveBeenCalled(); expect(connector.hide).toHaveBeenCalled();
  expect(setAgentLabel).toHaveBeenLastCalledWith(null);
});

it("updates the Agent status independently from robot activity and connection tone", () => {
  const status = { text: "" };
  const setAgentLabel = vi.fn();
  const triangles = vi.fn();
  const renderer = Object.assign(Object.create(RobotWorldRenderer.prototype), {
    status, setAgentLabel,
    title: { getBoundingBox: () => ({ getSize: () => ({ x: 4 }) }) },
    detail: { getSceneObject: () => ({ enabled: true }) },
    dot: { object: { getTransform: () => ({ setLocalPosition: vi.fn() }) }, triangles },
  }) as RobotWorldRenderer;
  renderer.labels("Go2", "Executing", "", "success");
  renderer.labels("Go2", "Executing", "", "success", "Agent listening");
  expect(setAgentLabel).toHaveBeenLastCalledWith("Agent listening");
  expect(status.text).toBe("Executing");
  expect(triangles).toHaveBeenCalledOnce();
  renderer.labels("Go2", "Executing", "", "success", "Agent responding");
  expect(setAgentLabel).toHaveBeenLastCalledWith("Agent responding");
  renderer.labels("Go2", "Executing", "", "success");
  expect(setAgentLabel).toHaveBeenLastCalledWith(null);
  expect(status.text).toBe("Executing");
});

it("scales the single indicator without displacing its collider from the corrected position", () => {
  const corrected = new vec3(15, 5, -170);
  const setLocalScale = vi.fn(), setWorldPosition = vi.fn();
  const markerRoot = { getTransform: () => ({ setWorldPosition }) };
  const renderer = Object.assign(Object.create(RobotWorldRenderer.prototype), {
    markerRoot, indicator: { object: { getTransform: () => ({ getWorldPosition: () => corrected, setLocalScale }) } },
    connector: { object: { getTransform: () => ({ setWorldPosition: vi.fn() }) } },
    correction: { update: vi.fn() },
  }) as RobotWorldRenderer;
  renderer.setSphereControl(true, 1.2);
  renderer.updateCorrection(null, null, 1024);
  expect(setLocalScale).toHaveBeenCalledWith(new vec3(1.2, 1.2, 1.2));
  expect(setWorldPosition).toHaveBeenCalledWith(corrected);
  expect(renderer.ownsSphere(markerRoot as SceneObject)).toBe(true);
  renderer.setSphereControl(false, 1);
  expect(renderer.ownsSphere(markerRoot as SceneObject)).toBe(false);
});

it("keeps the marker action above the corrected sphere and visible across hover handoff", () => {
  const h = relocalizeFixture();
  const renderer = Object.assign(Object.create(RobotWorldRenderer.prototype), h.state) as RobotWorldRenderer;
  renderer.setRelocalizeAvailable(true);
  setMockTime(1);
  renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(false);

  h.state.sphereHoverSources.add(1);
  renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(true);
  expect(h.transform.setWorldPosition).toHaveBeenLastCalledWith(h.position);
  expect(renderer.ownsRelocalizeTarget(h.button as unknown as SceneObject)).toBe(true);
  expect(renderer.ownsTarget(h.button as unknown as SceneObject)).toBe(false);
  expect(renderer.ownsSphere(h.button as unknown as SceneObject)).toBe(false);
  expect(renderer.ownsSphere(h.state.markerRoot as unknown as SceneObject)).toBe(true);

  h.state.sphereHoverSources.clear();
  setMockTime(1.9);
  renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(true);
  h.state.buttonHoverSources.add(1);
  setMockTime(3);
  renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(true);

  h.state.buttonHoverSources.clear();
  setMockTime(3.9);
  renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(true);
  setMockTime(4.5);
  for (let frame = 0; frame < 5; frame++) renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(false);
  expect(renderer.ownsRelocalizeTarget(h.button as unknown as SceneObject)).toBe(false);
});

it("hides the action immediately on drag and clears the previous hover delay", () => {
  const h = relocalizeFixture();
  const renderer = Object.assign(Object.create(RobotWorldRenderer.prototype), h.state) as RobotWorldRenderer;
  renderer.setRelocalizeAvailable(true);
  setMockTime(1);
  h.state.sphereHoverSources.add(1);
  renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(true);
  h.state.sphereHoverSources.clear();
  renderer.setRelocalizeAvailable(false);
  expect(h.button.enabled).toBe(false);

  renderer.setRelocalizeAvailable(true);
  setMockTime(1.1);
  renderer.tickRelocalize(0.1, h.camera);
  expect(h.button.enabled).toBe(false);
});
