import type { ReadonlyFacts } from "@dimos-ar-client/ClientContracts";

import type { ClientTrackingOrigin as MutableClientTrackingOrigin } from "@dimos-ar-client/localization/ClientTracking";
import type { ARModuleSession, ARModuleSessionState } from "@dimos-ar-client/websocket/ARModuleSession";
import type { Quat, Vec3, YawPose } from "@dimos-ar-client/ClientContracts";
import { NavigationInteraction, deriveNavigationPresentation } from "@dimos-ar-client/navigation/NavigationInteraction";

import { requestNavGoal, requestNavCancel } from "@dimos-ar-client/navigation/NavigationCommands";
import { clientTrackingToWebxrPose, webxrHeadingToClientTrackingPose, webxrToClientTrackingPoint } from "../utilities/WebXRCoordinates";
import { WebXRNavGoalView, type NavFlash } from "./WebXRNavigationRenderer";
import { RAY_LENGTH_M, solveMeshPlacement, type MeshHit } from "../input/WebXRInteraction";

type ClientTrackingOrigin = ReadonlyFacts<MutableClientTrackingOrigin>;
export { FLASH_DURATION_S, robotDeadzoneRadiusM } from "@dimos-ar-client/navigation/NavigationInteraction";

/** WebXR placement and scene binding. All navigation interaction policy lives in ClientCore. */
export class WebXRNavigationController {
  private viewerPosition: Vec3 | null = null;
  setViewerPosition(position: Vec3): void { this.viewerPosition = position; }

  readonly marker = new WebXRNavGoalView();

  readonly interaction: NavigationInteraction;

  constructor(session: ARModuleSession) {
    this.interaction = new NavigationInteraction({ sendGoal: pose => requestNavGoal(session, pose), cancel: () => requestNavCancel(session) }, undefined, session.collaboration);
  }

  applyView(view: ARModuleSessionState, origin: ClientTrackingOrigin | null, robotFloor: { position: Vec3; orientation: Quat } | null, now: number): void {
    this.interaction.applyView(view, origin, robotFloor ? webxrHeadingToClientTrackingPose(robotFloor) : null, now);
    this.sync();
  }
  tick(now: number, visibleDeltaS = 0): void {
    this.interaction.tick(now, visibleDeltaS);
    this.sync();
    this.marker.tick(visibleDeltaS);

    this.sync();
  }

  isDragging(): boolean { return this.interaction.isDragging(); }
  isRouteVisible(): boolean { return this.interaction.isRouteVisible(); }
  activePath(): readonly Readonly<YawPose>[] | null { return this.interaction.activePath(); }

  flash(): NavFlash | null { return this.interaction.flash(); }

  cancel(now: number): void { this.interaction.cancel(now); this.sync(); }
  cancelDrag(): void { this.interaction.cancelDrag(); this.sync(); }
  reset(): void { this.interaction.reset(); this.sync(); }
  dispose(): void { this.interaction.dispose(); this.marker.dispose(); }

  hold(now: number, from: Vec3, dir: Vec3, hits: MeshHit[], fallbackY: number, sourceId = "default"): boolean {
    const held = this.interaction.hold(now, this.place(from, dir, hits, fallbackY), sourceId); this.sync(); return held;
  }
  release(now: number, from: Vec3, dir: Vec3, hits: MeshHit[], fallbackY: number, sourceId = "default"): void {
    this.interaction.release(now, this.place(from, dir, hits, fallbackY), sourceId); this.sync();
  }

  private place(from: Vec3, dir: Vec3, hits: MeshHit[], fallbackY: number): { position: Vec3; blocked: boolean } {
    const length = Math.hypot(...dir) || 1;
    const to = from.map((value, i) => value + dir[i] / length * RAY_LENGTH_M) as Vec3;
    const result = solveMeshPlacement({ rayFrom: from, rayTo: to, hits, fallbackY });
    const position: Vec3 = [...(result.goalPosition ?? result.probePosition)];
    const viewer = this.viewerPosition ?? from;
    if (Math.hypot(...position.map((v, i) => v - viewer[i])) > 2.5) position[1] = Math.max(fallbackY, position[1]);
    return { position: webxrToClientTrackingPoint(position), blocked: result.status !== "ok" };
  }
  private sync(): void {
    const state = this.interaction.snapshot();
    const frame = deriveNavigationPresentation(state, { showFlashDuringDrag: true });
    const pose = clientTrackingToWebxrPose(frame.mainPose);
    this.marker.setPose(pose.position, pose.orientation);
    if (frame.mainVisible) this.marker.show(); else this.marker.hide();
    this.marker.setBlocked(frame.blocked);

    this.marker.setInteraction(frame.dragging, frame.following);
    this.marker.setFlash(frame.flash, frame.feedbackProgress);

    this.marker.setCancelVisible(frame.cancelVisible, frame.confirmationId);

  }
}
