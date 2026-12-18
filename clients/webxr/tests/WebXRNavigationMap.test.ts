import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import type { NavigationMapSnapshot } from "@dimos-ar-client/ClientContracts";
import { clipNavigationMapSegment, navigationMapContains } from "@dimos-ar-client/navigation/NavigationMapProjection";
import { WebXRNavigationMap } from "../src/navigation/WebXRNavigationMap";
import { closestPoint } from "../src/input/WebXRInteraction";

const snapshot: NavigationMapSnapshot = {
  subscription_id: "map-1", sequence: 1, snapshot_sequence: 1, odom_reference_id: "recording", source_generation: 0,
  shared_frame_id: "shared", map_odom_rotation: [0, 0, 0, 1],
  origin: [-6, -6], width: 12, height: 12, resolution: 1,
  cells: { length: 144, costAt: () => -1, copyDisplayBytes: destination => { destination.fill(0); } }, heights: [], robot: [0, 0, 0], target: [2, 2, -0.7], route: [[0, 0, 2, 2]],
};

function fixture(motion = true) {
  const submit = vi.fn().mockResolvedValue(undefined);
  const setViewport = vi.fn(), cancelPending = vi.fn();
  const map = new WebXRNavigationMap({ view: () => snapshot, robotDescription: () => ({ body_bounds_m: [0.6, 0.3, 0.4], base_height_m: 0.2 }), submit, setViewport,
    cancelPending, error: vi.fn() });
  map.update(true, motion, new THREE.Vector3(), 0, 1, 0.2);
  expect(map.object.getObjectByName("Cancel route")).toBeUndefined();
  const face = map.object.getObjectByName("Navigation map face")!;
  const sphere = map.object.getObjectByName("Navigation map robot sphere")!;
  const at = (x: number, z: number) => {
    const origin = new THREE.Vector3(x, 1, z + map.object.position.z);
    const point = new THREE.Vector3(x, map.object.position.y, z + map.object.position.z);
    return { ray: { origin: origin.toArray(), direction: [0, -1, 0] }, point };
  };
  return { map, submit, setViewport, cancelPending, face, sphere, at };
}

describe("navigation map geometry", () => {
  it("draws a thin route with transparent ends and an opaque middle even for one segment", () => {
    const { map } = fixture();
    const route = (map as any).route as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
    const positions = route.geometry.getAttribute("position"), colors = route.geometry.getAttribute("color");
    expect(route.material.transparent).toBe(true);
    expect(route.material.depthWrite).toBe(false);
    expect(colors.getW(0)).toBe(0);
    expect(colors.getW(colors.count - 1)).toBeCloseTo(0);
    expect(Math.max(...Array.from({ length: colors.count }, (_, i) => colors.getW(i)))).toBe(1);
    expect(Math.hypot(positions.getX(0) - positions.getX(1), positions.getY(0) - positions.getY(1))).toBeCloseTo(0.0018, 6);
    map.dispose();
  });

  it("draws solid target and heading arrows above the route", () => {
    const { map } = fixture();
    const route = (map as any).route as THREE.Mesh;
    for (const name of ["Navigation map target", "Navigation map heading"]) {
      const arrow = map.object.getObjectByName(name) as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
      expect(arrow.visible).toBe(true);
      expect(arrow.position.z).toBeGreaterThan(route.geometry.getAttribute("position").getZ(0));
      if (name === "Navigation map target") {
        expect(arrow.rotation.z).toBeCloseTo(-0.7);
        expect(arrow.position.z).toBeLessThan(0.006);
      }
      expect(arrow.geometry.index?.count).toBe(15);
      expect(arrow.material.depthWrite).toBe(true);
    }
    map.dispose();
  });

  it("aligns native map axes using the matching localization and falls back to the initial headset heading", () => {
    const { map } = fixture();
    const data = (map as any).mapData as THREE.Group;
    const headset = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.4);
    map.setOrientation(headset, 0.2, null);
    expect(data.rotation.z).toBeCloseTo(Math.PI / 2 + 0.4 - 0.2);
    map.setOrientation(new THREE.Quaternion(), 0.2, { shared_frame_id: "shared", odom_reference_id: "recording", orientation: [0, 0, Math.sin(0.3), Math.cos(0.3)] });
    expect(data.rotation.z).toBeCloseTo(Math.PI / 2 - 0.6 - 0.2);
    map.setOrientation(new THREE.Quaternion(), 0.2, { shared_frame_id: "other", odom_reference_id: "recording", orientation: [0, 0, 0, 1] });
    expect(data.rotation.z).toBeCloseTo(Math.PI / 2 + 0.4 - 0.2);
    map.dispose();
  });

  it("toggles the compass and recenters the robot without submitting navigation", () => {
    const f = fixture();
    f.map.setOrientation(new THREE.Quaternion(), 0, null);
    const activate = (name: string) => {
      const control = f.map.object.getObjectByName(name)!;
      control.updateWorldMatrix(true, false);
      const point = control.getWorldPosition(new THREE.Vector3());
      const ray = { origin: [point.x, point.y + 1, point.z], direction: [0, -1, 0] };
      expect(f.map.begin(control, ray, point, 10)).toBe(true);
      f.map.complete(ray, 20);
      f.map.abort();
    };
    activate("Compass orientation");
    f.map.setOrientation(new THREE.Quaternion(), 0, null);
    expect(((f.map as any).mapData as THREE.Group).rotation.z).toBe(0);
    f.map.viewport.panTo([2, 2]);
    activate("Follow robot");
    expect(f.map.viewport.followingRobot).toBe(true);
    expect(f.submit).not.toHaveBeenCalled();
    f.map.dispose();
  });

  it("transforms a rotated map tap back to native navigation coordinates", () => {
    const f = fixture();
    f.map.setOrientation(new THREE.Quaternion(), 0, null);
    const point = f.at(0.07, 0);
    expect(f.map.begin(f.face, point.ray, point.point, 0)).toBe(true);
    f.map.complete(point.ray, 100);
    expect(f.submit).toHaveBeenCalledWith([expect.closeTo(0), expect.closeTo(-2.54545)]);
    f.map.dispose();
  });
  it("shows the robot axes and actual bounds only while debug is enabled", () => {
    const { map } = fixture();
    const debug = map.object.getObjectByName("Navigation map robot debug")!;
    const bounds = map.object.getObjectByName("Navigation map robot bounds")!;
    expect(debug.visible).toBe(false);
    map.setDebug(true);
    map.update(true, true, new THREE.Vector3(), 0, 2, 0.01);
    expect(debug.visible).toBe(true);
    expect(bounds.scale.toArray()).toEqual([0.6, 0.3, 0.4]);
    map.setDebug(false);
    map.update(true, true, new THREE.Vector3(), 0, 3, 0.01);
    expect(debug.visible).toBe(false);
    map.dispose();
  });
  it("distinguishes received native unknown cells from an unreceived crop area", () => {
    expect(navigationMapContains(snapshot, [-6, -6])).toBe(true);
    expect(navigationMapContains(snapshot, [6, 0])).toBe(false);
    expect(navigationMapContains(snapshot, [0, -6.00001])).toBe(false);
  });

  it("clips route segments to the disc and keeps the grabbed map coordinate under the pointer", () => {
    expect(clipNavigationMapSegment([-9, 0], [9, 0], 4)).toEqual([-4, 0, 4, 0]);
    expect(clipNavigationMapSegment([-5, 7], [6, 7], 4)).toBeNull();
  });

  it("computes a near-hand hit against the circular edge instead of its bounding box", () => {
    const disc = new THREE.Mesh(new THREE.CircleGeometry(1));
    const point = closestPoint(disc, new THREE.Vector3(1, 1, 0.2));
    expect(point.length()).toBeCloseTo(1);
    expect(point.z).toBe(0);
  });
});

describe("navigation map gestures", () => {
  it("restores a panned viewport when reopened", () => {
    const f = fixture();
    const start = f.at(0, 0), end = f.at(0.05, 0);
    expect(f.map.begin(f.face, start.ray, start.point, 0)).toBe(true);
    f.map.hold(end.ray, 200);
    f.map.abort();
    const update = (open: boolean, t: number) => f.map.update(open, true, new THREE.Vector3(), 0, t, 0.2);
    update(true, 300);
    expect(f.setViewport).toHaveBeenLastCalledWith({ center: [expect.any(Number), 0], radiusM: 4 });
    const previous = f.setViewport.mock.lastCall![0];
    update(false, 400);
    update(true, 500);
    expect(f.setViewport).toHaveBeenLastCalledWith(previous);
    f.map.dispose();
  });

  it("retires a robot drag when navigation via map is turned off", () => {
    const f = fixture();
    const start = f.at(0, 0), end = f.at(0.07, 0);
    expect(f.map.begin(f.sphere, start.ray, start.point, 0)).toBe(true);
    f.map.setClickToWalk(false);
    f.map.setClickToWalk(true);
    f.map.complete(end.ray, 250);
    expect(f.cancelPending).toHaveBeenCalledOnce();
    expect(f.submit).not.toHaveBeenCalled();
    f.map.dispose();
  });

  it("routes a surface tap and keeps robot taps separate from motion", () => {
    const f = fixture();
    const face = f.at(0.07, 0);
    expect(f.map.begin(f.face, face.ray, face.point, 0)).toBe(true);
    f.map.complete(face.ray, 100);
    expect(f.submit).toHaveBeenCalledWith([expect.closeTo(2.54545), expect.closeTo(0)]);
    f.map.abort();
    const robot = f.at(0, 0);
    expect(f.map.begin(f.sphere, robot.ray, robot.point, 120)).toBe(true);
    f.map.complete(robot.ray, 190);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.setViewport).toHaveBeenLastCalledWith({ radiusM: 4 });
    f.map.dispose();
  });

  it("preserves the elevated robot grab offset and latches a pan even when it returns", () => {
    const f = fixture();
    const start = f.at(0.035, 0), next = f.at(0.07, 0);
    f.map.begin(f.sphere, start.ray, start.point, 0);
    f.map.complete(next.ray, 250);
    expect(f.submit).toHaveBeenCalledWith([expect.closeTo(1.27273), expect.closeTo(0)]);
    f.map.abort();
    f.map.begin(f.face, start.ray, start.point, 300);
    f.map.hold(next.ray);
    f.map.complete(start.ray, 500);
    expect(f.submit).toHaveBeenCalledTimes(1);
    f.map.dispose();
  });

  it("waits for a sustained press before panning and never treats the drag as a goal", () => {
    const f = fixture();
    const start = f.at(0.03, 0), end = f.at(0.07, 0);
    f.map.begin(f.face, start.ray, start.point, 0);
    f.map.hold(end.ray, 100);
    expect(f.map.viewport.centerM).toEqual([0, 0]);
    f.map.hold(end.ray, 200);
    expect(f.map.viewport.centerM[0]).toBeLessThan(0);
    f.map.complete(end.ray, 250);
    expect(f.submit).not.toHaveBeenCalled();
    f.map.dispose();
  });

  it("disables map taps and keeps marker taps inert", () => {
    const f = fixture();
    f.map.setClickToWalk(false);
    const face = f.at(0.07, 0);
    f.map.begin(f.face, face.ray, face.point, 0);
    f.map.complete(face.ray, 100);
    expect(f.submit).not.toHaveBeenCalled();
    f.map.abort();
    const robot = f.at(0, 0);
    f.map.begin(f.sphere, robot.ray, robot.point, 120);
    f.map.complete(robot.ray, 190);
    expect(f.setViewport).toHaveBeenLastCalledWith({ radiusM: 4 });
    f.map.dispose();
  });

  it("allows two hands to rotate the map only when compass is off", () => {
    const f = fixture();
    const left = f.at(-0.04, 0), right = f.at(0.04, 0), turned = f.at(0, 0.06);
    const data = (f.map as any).mapData as THREE.Group;
    const scale = () => {
      expect(f.map.begin(f.face, left.ray, left.point, 0)).toBe(true);
      expect(f.map.beginScale(left.ray, right.ray, f.face)).toBe(true);
      f.map.holdScale(left.ray, turned.ray, 1 / 60);
      f.map.abort();
    };
    scale();
    expect(data.rotation.z).toBe(0);
    const compass = f.map.object.getObjectByName("Compass orientation")!;
    const point = compass.getWorldPosition(new THREE.Vector3());
    const ray = { origin: [point.x, point.y + 1, point.z], direction: [0, -1, 0] };
    expect(f.map.begin(compass, ray, point, 10)).toBe(true);
    f.map.complete(ray, 20);
    f.map.abort();
    scale();
    expect(data.rotation.z).toBeLessThan(-0.5);
    expect(f.submit).not.toHaveBeenCalled();
    f.map.dispose();
  });

  it("scales map data with two hands without submitting a goal", () => {
    const f = fixture();
    const left = f.at(-0.03, 0), right = f.at(0.03, 0), farther = f.at(0.09, 0);
    expect(f.map.begin(f.face, left.ray, left.point, 0)).toBe(true);
    expect(f.map.beginScale(left.ray, right.ray, f.face)).toBe(true);
    f.map.holdScale(left.ray, farther.ray, 1 / 60);
    expect(f.map.viewport.radiusM).toBeGreaterThan(2);
    for (let i = 0; i < 40; i++) f.map.holdScale(left.ray, farther.ray, 1 / 60);
    expect((f.map as any).mapRadius).toBeCloseTo(2);
    f.map.endScale();
    f.map.complete(left.ray, 100);
    expect(f.submit).not.toHaveBeenCalled();
    f.map.dispose();
  });

  it("retires captured goals and immediately releases the viewport on XR suspension", () => {
    const f = fixture();
    const face = f.at(0.07, 0);
    f.map.begin(f.face, face.ray, face.point, 0);
    f.map.suspend();
    f.map.complete(face.ray, 100);
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.cancelPending).toHaveBeenCalled();
    expect(f.setViewport).toHaveBeenLastCalledWith(null);
    expect(f.map.object.visible).toBe(false);
    f.map.dispose();
  });

  it("rejects a completed face tap when its release ray hits from underneath", () => {
    const f = fixture();
    const face = f.at(0.07, 0);
    f.map.begin(f.face, face.ray, face.point, 0);
    f.map.complete({ origin: [0.07, -1, 0.12], direction: [0, 1, 0] }, 100);
    expect(f.submit).not.toHaveBeenCalled();
    f.map.dispose();
  });

  it("keeps replay panning and recentering available while all gestures remain read-only", () => {
    const f = fixture(false);
    const start = f.at(0, 0), next = f.at(0.03, 0);
    f.map.begin(f.face, start.ray, start.point, 0);
    f.map.hold(next.ray);
    f.map.complete(next.ray, 140);
    f.map.abort();
    f.map.update(true, false, new THREE.Vector3(), 0, 250, 0.016);
    expect(f.setViewport).toHaveBeenLastCalledWith({ center: [expect.any(Number), 0], radiusM: 4 });
    const pin = f.map.object.getObjectByName("Follow robot")!;
    const point = pin.getWorldPosition(new THREE.Vector3());
    const ray = { origin: [point.x, point.y + 1, point.z], direction: [0, -1, 0] };
    expect(f.map.begin(pin, ray, point, 300)).toBe(true);
    f.map.complete(ray, 350);
    expect(f.setViewport).toHaveBeenLastCalledWith({ radiusM: 4 });
    expect(f.submit).not.toHaveBeenCalled();
    f.map.dispose();
  });
});

it("keeps the empty map open offline and resubscribes when connectivity returns", () => {
  const { map, setViewport, sphere } = fixture();
  map.update(true, false, new THREE.Vector3(), 0, 2, 0.2, false);
  expect(map.object.visible).toBe(true);
  expect(sphere.visible).toBe(false);
  expect(setViewport).toHaveBeenLastCalledWith(null);
  map.update(true, true, new THREE.Vector3(), 0, 3, 0.2, true);
  expect(setViewport).toHaveBeenLastCalledWith(expect.objectContaining({ radiusM: 4 }));
  expect(sphere.visible).toBe(true);
  map.dispose();
});

it("shrinks immediately after dragging a side handle beyond maximum size", () => {
  const { map, at, submit } = fixture();
  const handle = map.object.getObjectByName("Navigation map resize right")!;
  const start = at(0.12, 0);
  expect(map.begin(handle, start.ray, start.point, 0)).toBe(true);
  for (let i = 1; i <= 10; i++) map.hold(at(0.45, 0).ray, i * 100);
  expect(map.physicalRadius).toBeCloseTo(0.21);
  map.hold(at(0.43, 0.2).ray, 1100);
  expect(map.physicalRadius).toBeLessThan(0.2);
  map.complete(at(0.43, 0.2).ray, 1200);
  expect(submit).not.toHaveBeenCalled();
  map.dispose();
});

it("uses the enlarged toggle surfaces for compass and follow", () => {
  const { map } = fixture();
  map.updateHover([]);
  for (const name of ["Compass orientation", "Follow robot"]) {
    const control = map.object.getObjectByName(name) as THREE.Mesh<THREE.CircleGeometry, THREE.ShaderMaterial>;
    expect(control.geometry.parameters.radius * 2).toBeCloseTo(0.027 * 1.3, 5);
    expect(control.material.uniforms.uTint.value.getHex()).toBe(0xffcc00);
  }
  map.dispose();
});

it("moves immediately and keeps resizing when either rim grip is released", () => {
  const { map, at, submit } = fixture();
  const handle = map.object.getObjectByName("Navigation map resize right")!;
  const right = at(.12, 0), left = at(-.12, 0);
  expect(map.begin(handle, right.ray, right.point, 0)).toBe(true);
  map.hold(at(.124, 0).ray, 16);
  expect(map.physicalRadius).toBeCloseTo(.114, 6);
  const initial = map.physicalRadius;
  expect(map.beginScale(at(.124, 0).ray, left.ray, map.object.getObjectByName("Navigation map resize")!)).toBe(true);
  map.holdScale(at(.14, 0).ray, at(-.14, 0).ray, 1 / 60);
  expect(map.physicalRadius).toBeCloseTo(initial + .018, 6);
  const before = map.physicalRadius;
  map.endScale(at(-.14, 0).ray);
  map.hold(at(-.14, 0).ray, 48);
  expect(map.physicalRadius).toBeCloseTo(before, 6);
  map.hold(at(-.13, 0).ray, 64);
  expect(map.physicalRadius).toBeLessThan(before);
  expect(map.mapRadius).toBe(4);
  map.complete(left.ray, 80);
  expect(submit).not.toHaveBeenCalled();
  map.dispose();
});

it("keeps a direct rim grip below the surface and reverses at maximum on the next sample", () => {
  const { map, at, submit } = fixture();
  const handle = map.object.getObjectByName("Navigation map resize right")!;
  const start = at(.12, 0);
  expect(map.begin(handle, start.ray, start.point, 0)).toBe(true);
  const move = (x: number) => map.hold(map.directRay(at(x, 0).point.add(new THREE.Vector3(0, -.03, 0)))!, 0);
  move(.25);
  expect(map.physicalRadius).toBeCloseTo(.21);
  move(.23);
  expect(map.physicalRadius).toBeCloseTo(.19);
  map.complete(start.ray, 10);
  expect(submit).not.toHaveBeenCalled();
  map.dispose();
});

it("keeps both map buttons stationary through hover, press and release", () => {
  const { map } = fixture();
  for (const name of ["Compass orientation", "Follow robot"]) {
    const button = map.object.getObjectByName(name)!;
    const position = button.getWorldPosition(new THREE.Vector3());
    map.updateHover([button]);
    expect(button.getWorldPosition(new THREE.Vector3())).toEqual(position);
    expect(map.activateControl(button, 1)).toBe(true);
    map.updateHover([]);
    expect(button.getWorldPosition(new THREE.Vector3())).toEqual(position);
  }
  map.dispose();
});

it("does not turn a mixed two-hand gesture into a face tap", () => {
  const { map, at, face, submit } = fixture();
  const left = at(-.03, 0), right = at(.11, 0);
  const handle = map.object.getObjectByName("Navigation map resize right")!;
  expect(map.begin(face, left.ray, left.point, 0)).toBe(true);
  expect(map.beginScale(left.ray, right.ray, handle)).toBe(false);
  map.complete(left.ray, 100);
  expect(submit).not.toHaveBeenCalled();
  map.dispose();
});
