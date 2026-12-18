import { expect, it } from "vitest";
import { NavigationMapController, MapResize, canScaleMap } from "../src/navigation/NavigationMapProjection";

it.each([30, 60, 90])("smooths map pan and zoom independently of frame rate at %i Hz", hz => {
  const view = new NavigationMapController();
  const grip = { distance: 0.1, radius: view.radiusM };
  for (let frame = 0; frame < hz; frame++) {
    view.pan([0, 0], [0, 0], [1, -1], 2, 1 / hz);
    view.pinch(grip, 0.2, 1 / hz);
    if (!frame) {
      expect(view.centerM[0]).toBeGreaterThan(-1.3);
      expect(view.radiusM).toBeGreaterThan(2);
    }
  }
  expect(view.centerM[0]).toBeCloseTo(-1.3, 4);
  expect(view.centerM[1]).toBeCloseTo(1.3, 4);
  expect(view.radiusM).toBeCloseTo(2, 4);
  expect(view.toNative([1, 0], 2)[0]).toBeCloseTo(0.7, 4);
});

it.each([-1, 1])("reverses a resize immediately after overshoot on side %i", side => {
  const grip = new MapResize(0.22, side * 0.12);
  const move = (x: number) => grip.update(side * x);
  expect(move(0.123)).toBeCloseTo(0.226);
  expect(move(0.5)).toBe(0.42);
  expect(move(0.49)).toBeCloseTo(0.4);
  expect(move(-0.1)).toBe(0.16);
  expect(move(-0.09)).toBeCloseTo(0.18);
});

it("tracks either edge and a symmetric pair identically on every sample", () => {
  const left = new MapResize(.22, -.12), right = new MapResize(.22, .12);
  const pair = new MapResize(.22, -.12, .12);
  for (const x of [.13, .15, .26, .24, .12, .08, .11]) {
    const size = right.update(x);
    expect(left.update(-x)).toBeCloseTo(size);
    expect(pair.update(-x, x)).toBeCloseTo(size);
  }
  expect(pair.update(-.09, .13)).toBeCloseTo(.22);
});

it("reverses a pinch at either zoom limit without releasing", () => {
  const viewport = new NavigationMapController();
  const grip = { distance: 0.2, radius: viewport.radiusM };
  for (let i = 0; i < 20; i++) viewport.pinch(grip, 0.02, 0.1);
  expect(viewport.radiusM).toBe(20);
  viewport.pinch(grip, 0.021, 0.1);
  expect(viewport.radiusM).toBeLessThan(20);
  for (let i = 0; i < 20; i++) viewport.pinch(grip, 1, 0.1);
  expect(viewport.radiusM).toBe(0.5);
  viewport.pinch(grip, 0.99, 0.1);
  expect(viewport.radiusM).toBeGreaterThan(0.5);
});

it("only pairs opposite handles or two face contacts, in either order", () => {
  expect(canScaleMap("resize", "resize", -.1, .1)).toBe(true);
  expect(canScaleMap("resize", "resize", .1, .1)).toBe(false);
  expect(canScaleMap("face", "face", -.1, .1)).toBe(true);
  for (const region of ["pin", "compass", "recenter", "sphere", "face"] as const) {
    expect(canScaleMap("resize", region, -.1, .1)).toBe(false);
    expect(canScaleMap(region, "resize", -.1, .1)).toBe(false);
  }
});
