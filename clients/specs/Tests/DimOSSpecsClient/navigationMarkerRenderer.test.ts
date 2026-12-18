import { afterEach, expect, it, vi } from "vitest";
import { NavigationMarkerRenderer } from "../../Assets/Scripts/DimOSSpecsClient/navigation/SpecsNavigationRenderer";

const meshes = vi.hoisted(() => new Map<string, any>());
vi.mock("../../Assets/Scripts/DimOSSpecsClient/presentation/WorldMeshRenderer", async importOriginal => {
  const actual = await importOriginal<typeof import("../../Assets/Scripts/DimOSSpecsClient/presentation/WorldMeshRenderer")>();
  class Mesh {
    object = { enabled: false, getTransform: () => ({ setLocalPosition: vi.fn() }) };
    triangles = vi.fn(() => { this.object.enabled = true; });
    segments = vi.fn(() => { this.object.enabled = true; });
    hide() { this.object.enabled = false; }
    setViewportHeight = vi.fn();
    constructor(_parent: SceneObject, name: string) { meshes.set(name, this); }
  }
  return { ...actual, WorldMeshRenderer: Mesh, AdaptiveStrokeRenderer: Mesh };
});

afterEach(() => { meshes.clear(); vi.unstubAllGlobals(); });

it("keeps a yellow heading for a remote owner", () => {
  vi.stubGlobal("scene", { createSceneObject: () => ({ setParent: vi.fn() }) });
  const renderer = new NavigationMarkerRenderer({} as SceneObject);
  const style = { blocked: true, dragging: false, following: false,
    flash: null, feedbackProgress: 0 };
  renderer.apply(style, 1, 1024);
  const heading = meshes.get("NavigationHeading");
  expect(heading.object.enabled).toBe(true);
  expect(heading.triangles.mock.lastCall[2]).toEqual([1, 0.8, 0, 0.45]);
  expect(meshes.get("NavigationOutcomeGlyph").object.enabled).toBe(false);
  expect(meshes.get("NavigationCircle").triangles.mock.lastCall[2].slice(0, 3)).toEqual([1, 0.8, 0]);
  renderer.apply({ ...style, blocked: false }, 1, 1024);
  expect(heading.triangles.mock.lastCall[2].slice(0, 3)).toEqual([1, 1, 1]);
});

it("keeps live drag visible and restores the heading after cancellation feedback", () => {
  vi.stubGlobal("scene", { createSceneObject: () => ({ setParent: vi.fn() }) });
  const renderer = new NavigationMarkerRenderer({} as SceneObject);
  const style = { dragging: true, following: false, flash: null, feedbackProgress: 0 };
  renderer.apply(style, 1, 1024);
  const heading = meshes.get("NavigationHeading");
  const ring = meshes.get("NavigationCircle");
  const outcome = meshes.get("NavigationOutcomeRing");
  expect(heading.object.enabled).toBe(true);
  expect(ring.triangles.mock.lastCall[2][3]).toBeCloseTo(0.95);
  renderer.apply({ ...style, dragging: false, flash: "cancelled", feedbackProgress: 1 }, 1, 1024);
  expect(ring.object.enabled).toBe(true);
  expect(heading.object.enabled).toBe(false);
  expect(ring.triangles.mock.lastCall[2][3]).toBeCloseTo(1);
  expect(outcome.object.enabled).toBe(true);
  renderer.apply(style, 1, 1024);
  expect(heading.object.enabled).toBe(true);
  expect(outcome.object.enabled).toBe(false);
});
