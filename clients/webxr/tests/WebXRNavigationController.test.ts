import { immediateAuthority } from "../../core/tests/support/ImmediateAuthority";
import { describe, expect, it, vi } from "vitest";
import { NAV_FEEDBACK_ANIMATION_S, NAV_FEEDBACK_TIMING } from "@dimos-ar-client/navigation/NavigationInteraction";
import type { ARModuleSessionState } from "@dimos-ar-client/websocket/ARModuleSession";
import type { Capabilities, Hello } from "@dimos-ar-client/ClientContracts";
import {
  FLASH_DURATION_S,
  WebXRNavigationController,
} from "../src/navigation/WebXRNavigationController";

const capabilities: Capabilities = {
  manipulation: { available: false, reason: "No arm" },
  object_detection: { available: false, reason: "No detector" },
  lidar: { available: true, reason: null },
  localization: { available: true, reason: null },
  estop: { available: true, reason: null },
  agent: { available: false, reason: "off" },
  navigation: {
    available: true,
    reason: null,
    nav_goal: { available: true, reason: null },
    nav_joystick: { available: false, reason: "off" },
    nav_map: { available: false, reason: "Map unavailable" },
  },
};

const hello: Hello = {
  resume_token: "fixture-resume",
  odom_reference_id: "fixture-odom",
  localization: { providers: ["fiducial_marker"] },
  type: "hello", shared_frame_id: "fixture-map", protocol_version: 2, bulk_url: "/bulk", bulk_token: "fixture-token", bulk_epoch: "fixture-epoch",
  client_id: "c",
  time_sync: { ts_client: 0, ts_server: 0 },
  robot: {
    display_name: "Go2",
    body_bounds_m: [0.7, 0.5, 0.55],
    footprint_m: [0.7, 0.3],
    base_height_m: 0.33,
  },
  capabilities,
};

type MutableFacts<T> = T extends (...args: never[]) => unknown ? T : T extends readonly unknown[] ? T : T extends object ? { -readonly [K in keyof T]: MutableFacts<T[K]> } : T;
function view(overrides: Partial<ARModuleSessionState> = {}): MutableFacts<ARModuleSessionState> {
  return {
    connection: "ready",
    hasTrackingOrigin: true,
    hello,
    state: null,
    pose: null,
    nav_goal: null,
    navigationMap: null,
    lidar: null,
    capabilities,
    nav: null,
    agentMessage: null,
    agentMessageRevision: 0,
    lastError: null,
    ...overrides,
  };
}

describe("WebXRNavigationController", () => {
  it("starts a failed flash from nav facts and hides the route", () => {
    const sendText = vi.fn();
    const session = {
      collaboration: immediateAuthority().collaboration,
      view: () => view(),
      sendText,
      requestEstop: vi.fn(), requestNavigationCancellation: vi.fn(),
    };
    const navigation = new WebXRNavigationController(session as never);
    const origin = {
      position: [0, 0, 0] as [number, number, number],
      orientation: [0, 0, 0, 1] as [number, number, number, number],
      alignment_id: "fixture-alignment", shared_frame_id: "fixture-map", odom_reference_id: "fixture-odom", tracking_reference_id: "fixture-tracking", confidence: 1,
      ts: 0,
    };
    const floor = {
      position: [0, 0, 0] as [number, number, number],
      orientation: [0, 0, 0, 1] as [number, number, number, number],
    };
    navigation.applyView(view(), origin, floor, 1);
    const hit = { position: [0, 0, -2] as [number, number, number], normal: [0, 1, 0] as [number, number, number] };
    navigation.hold(1, [0, 1.5, 0], [0, -1, -1], [hit], 0);
    navigation.applyView(view({ nav: { state: "following_path", outcome: null } }), origin, floor, 2);
    navigation.applyView(view({ nav: { state: "resolved", outcome: "failed" } }), origin, floor, 3);
    expect(navigation.flash()).toBe("failed");
    expect(navigation.isRouteVisible()).toBe(false);
    navigation.tick(3 + FLASH_DURATION_S, FLASH_DURATION_S);
    expect(navigation.flash()).toBeNull();
    expect(navigation.isRouteVisible()).toBe(true);
    navigation.dispose();
  });

  it("gates hold without nav_goal capability", () => {
    const session = {
      collaboration: immediateAuthority().collaboration,
      view: () =>
        view({
          capabilities: {
            ...capabilities,
            navigation: {
              available: true,
              reason: null,
              nav_goal: { available: false, reason: "off" },
              nav_joystick: { available: false, reason: "off" },
              nav_map: { available: false, reason: "Map unavailable" },
            },
          },
        }),
      sendText: vi.fn(),
      requestEstop: vi.fn(), requestNavigationCancellation: vi.fn(),
    };
    const navigation = new WebXRNavigationController(session as never);
    navigation.applyView(session.view(), null, null, 0);
    expect(
      navigation.hold(1, [0, 1.5, 0], [0, -1, 0], [{ position: [0, 0, -1], normal: [0, 1, 0] }], 0),
    ).toBe(false);
    navigation.dispose();
  });

  it("moves the marker along a floor ray hit while holding", () => {
    const sendText = vi.fn();
    const session = {
      collaboration: immediateAuthority().collaboration,
      view: () => view(),
      sendText,
      requestEstop: vi.fn(), requestNavigationCancellation: vi.fn(),
    };
    const navigation = new WebXRNavigationController(session as never);
    const origin = {
      position: [0, 0, 0] as [number, number, number],
      orientation: [0, 0, 0, 1] as [number, number, number, number],
      alignment_id: "fixture-alignment", shared_frame_id: "fixture-map", odom_reference_id: "fixture-odom", tracking_reference_id: "fixture-tracking", confidence: 1,
      ts: 0,
    };
    navigation.applyView(
      view(),
      origin,
      { position: [0, 0, 0], orientation: [0, 0, 0, 1] },
      1,
    );
    const hit = { position: [0, 0, -2] as [number, number, number], normal: [0, 1, 0] as [number, number, number] };
    navigation.hold(1, [0, 1.5, 0], [0, -1, -1], [hit], 0);
    navigation.hold(2, [0, 1.5, 0], [0, -1, -1], [hit], 0);
    expect(navigation.isDragging()).toBe(true);
    navigation.release(2.5, [0, 1.5, 0], [0, -1, -1], [hit], 0);
    expect(navigation.isDragging()).toBe(false);
    expect(sendText).toHaveBeenCalled();
    navigation.dispose();
  });

  it("smooths the dragged heading so it turns over several centimetres of travel", () => {
    const sendText = vi.fn();
    const navigation = new WebXRNavigationController({ collaboration: immediateAuthority().collaboration, view: () => view(), sendText, requestEstop: vi.fn(), requestNavigationCancellation: vi.fn() } as never);
    const origin = { position: [0, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number], alignment_id: "fixture-alignment", shared_frame_id: "fixture-map", odom_reference_id: "fixture-odom", tracking_reference_id: "fixture-tracking", confidence: 1, ts: 0 };
    navigation.applyView(view(), origin, { position: [0, 0, 0], orientation: [0, 0, 0, 1] }, 1);
    const floorHit = (x: number) => [{ position: [x, 0, -0.5] as [number, number, number], normal: [0, 1, 0] as [number, number, number] }];
    const yaw = () => {
      const [, y, , w] = navigation.marker.pose().orientation;
      return 2 * Math.atan2(y, w);
    };
    navigation.hold(1, [0, 1.5, 0], [0, -1, -1], floorHit(0), 0);
    expect(navigation.isDragging()).toBe(true);
    expect(yaw()).toBeCloseTo(0);
    navigation.hold(1 + 1 / 60, [0, 1.5, 0], [0, -1, -1], floorHit(0.05), 0);
    expect(yaw()).toBeLessThan(0);
    expect(yaw()).toBeGreaterThan(-Math.PI / 4);
    for (let i = 2; i < 60; i++) {

      navigation.hold(1 + i / 60, [0, 1.5, 0], [0, -1, -1], floorHit(0.05 * i), 0);
      expect(navigation.isDragging()).toBe(true);
    }
    expect(yaw()).toBeCloseTo(-Math.PI / 2, 2);
    navigation.dispose();
  });
});

function fixture() {
  const current = view({ capabilities: { ...capabilities, navigation: { ...capabilities.navigation, nav_goal: { available: true, reason: null } } } });
  const sendText = vi.fn();
  const commits = vi.fn();
  const authority = immediateAuthority({ onCommit: commits });
  const navigation = new WebXRNavigationController({ collaboration: authority.collaboration, view: () => current, sendText, requestEstop: vi.fn(), requestNavigationCancellation: vi.fn() } as never);
  const origin = { position: [0, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number], alignment_id: "fixture-alignment", shared_frame_id: "fixture-map", odom_reference_id: "fixture-odom", tracking_reference_id: "fixture-tracking", confidence: 1, ts: 0 };
  const floor = { position: [0, 0, 0] as [number, number, number], orientation: [0, 0, 0, 1] as [number, number, number, number] };
  navigation.applyView(current, origin, floor, 0);

  return { current, sendText, commits, authority, navigation, origin, floor };
}

it("drags a marker live beyond five meters", () => {
  const f = fixture();

  f.sendText.mockClear();
  const from: [number, number, number] = [0, 1, 0];
  const dir: [number, number, number] = [0, -1, -1];
  const hits = (x: number) => [{ position: [x, 0, -6] as [number, number, number], normal: [0, 1, 0] as [number, number, number] }];
  f.navigation.hold(1, from, dir, hits(1), 0);
  f.navigation.hold(2, from, dir, hits(2), 0);
  expect(f.navigation.isDragging()).toBe(true);
  expect(f.navigation.marker.pose().position).toEqual([2, 0, -6]);

  expect(f.sendText).toHaveBeenCalled();
  f.navigation.release(3, from, dir, hits(3), 0);
  expect(f.navigation.isDragging()).toBe(false);
  expect(f.navigation.marker.pose().position).toEqual([3, 0, -6]);
  expect(JSON.parse(f.sendText.mock.lastCall![0]).preview).toBeUndefined();
  f.navigation.dispose();
});

it.each(["succeeded", "cancelled"] as const)("holds the fully drawn %s marker before restoring the idle arrow", outcome => {
  const f = fixture();
  f.current.nav = { state: "following_path", outcome: null };
  f.current.nav_goal = { type: "nav_goal", ts: 1, pose: [2, 0, 0, 0], path_poses: [[0, 0, 0, 0], [2, 0, 0, 0]] };
  f.navigation.applyView(f.current, f.origin, f.floor, 1);
  if (outcome === "cancelled") f.navigation.cancel(2);
  else {
    f.current.nav = { state: "resolved", outcome };
    f.navigation.applyView(f.current, f.origin, f.floor, 2);
  }
  const ring = f.navigation.marker.object.getObjectByName("Navigation outcome ring") as import("three").Mesh;
  const arrow = f.navigation.marker.object.getObjectByName("NavigationHeading")!;
  const strokes = [0, 1].map(i => f.navigation.marker.object.getObjectByName(`Navigation outcome stroke ${i}`)!);
  f.navigation.tick(3, NAV_FEEDBACK_ANIMATION_S);
  const completedLengths = strokes.map(stroke => stroke.scale.x);
  expect(completedLengths.every(length => length > 0)).toBe(true);
  expect(ring.geometry.drawRange.count).toBe(128 * 6);
  f.navigation.tick(4, NAV_FEEDBACK_TIMING.holdS - 0.01);
  expect(f.navigation.flash()).toBe(outcome);
  expect(f.navigation.marker.pose().position).toEqual([0, 0, -2]);
  expect(ring.visible).toBe(true);
  expect(ring.geometry.drawRange.count).toBe(128 * 6);
  expect(strokes.map(stroke => stroke.scale.x)).toEqual(completedLengths);
  expect(arrow.visible).toBe(false);
  f.navigation.tick(5, 0.011);
  expect(f.navigation.flash()).toBeNull();
  expect(ring.visible).toBe(false); expect(arrow.visible).toBe(true);
  expect(f.navigation.marker.pose().position).toEqual([0, 0, 0]);
  f.navigation.dispose();
});
