import { describe, expect, it } from "vitest";
import { localizationCaptureStatus } from "../../src/presentation/ControlPanelPresentation";
import type { ARModuleSessionState } from "../../src/websocket/ARModuleSession";

function view(overrides: Partial<ARModuleSessionState> = {}): ARModuleSessionState {
  return {
    connection: "disconnected",
    hasTrackingOrigin: false,
    hello: null,
    state: null,
    pose: null,
    nav_goal: null,
    lidar: null,
    capabilities: null,
    nav: null,
    agentMessage: null,
    lastError: null,
    ...overrides,
  };
}

describe("localizationCaptureStatus", () => {
  const ready = view({ connection: "ready", hasTrackingOrigin: true, capabilities: {
    localization: { available: true, reason: null },
  } as ARModuleSessionState["capabilities"] });

  it("shows captured frames and elapsed result time even with an existing origin", () => {
    expect(localizationCaptureStatus(ready, {
      phase: "capturing", lastError: null, capturedCount: 1, observationCount: 3,
    }).text).toBe("Capturing image 1/3");
    expect(localizationCaptureStatus(ready, {
      phase: "awaiting_result", lastError: null, elapsedS: 0.4,
    }).text).toBe("Localizing · 0.4s");
  });

  it("shows elapsed retries and counts down only when the server supplies a deadline", () => {
    const retry = { phase: "waiting_for_retry" as const, lastError: null, elapsedS: 0.4 };
    expect(localizationCaptureStatus(ready, retry).text).toBe("Retrying · 0.4s");
    expect(localizationCaptureStatus(ready, { ...retry, serverRetryInS: 0.5 }).text).toBe("Retry in 0.5s");
  });

  it("preserves notices and permanent capture faults", () => {
    const retry = { phase: "waiting_for_retry" as const, lastError: null, serverRetryInS: 0.5 };
    expect(localizationCaptureStatus({ ...ready, localizationNotice: "Using marker" }, retry))
      .toEqual({ text: "Using marker", color: "warn" });
    expect(localizationCaptureStatus(ready, { phase: "failed", lastError: "Camera unavailable" }))
      .toEqual({ text: "Capture failed — Camera unavailable", color: "error" });
  });

  it("returns portable tones", () => {
    expect(localizationCaptureStatus(view(), { phase: "idle", lastError: null }).color).toBe("muted");
    expect(
      localizationCaptureStatus(
        view({
          connection: "ready",
          hasTrackingOrigin: true,
          capabilities: {
            manipulation: { available: false, reason: "No arm" },
            object_detection: { available: false, reason: "No detector" },
            lidar: { available: true, reason: null },
            navigation: {
              available: true,
              reason: null,
              nav_goal: { available: true, reason: null },
              nav_joystick: { available: true, reason: null },
              nav_map: { available: false, reason: "Map unavailable" },
            },
            localization: { available: true, reason: null },
            estop: { available: true, reason: null },
            agent: { available: true, reason: null },
          },
        }),
        { phase: "idle", lastError: null },
      ).color,
    ).toBe("success");
  });
});
