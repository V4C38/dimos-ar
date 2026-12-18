import type { InteractionAuthorityPort, Quat, Vec3, ReadonlyFacts } from "../ClientContracts";
import { sameTrackingReference, rotateVecByQuat } from "../localization/ClientTracking";
import { projectRobotPose, type RobotMarkerApplyInput } from "../robot/RobotPresentation";
import { ROBOT_INDICATOR_SOURCE, encodeNavGoalRequest, encodeNavJoystickRequest } from "../websocket/protocol";
import { requireNavigation, type ARModuleSession } from "../websocket/ARModuleSession";

export function requestNavGoal(
  session: Pick<ARModuleSession, "view" | "sendText"> & { collaboration: InteractionAuthorityPort },
  goal: ReadonlyFacts<{ position: Vec3; orientation: Quat }>,
): void {
  requireNavigation(session, "nav_goal");
  const credentials = session.collaboration.credentials();
  if (!credentials) throw new Error("Navigation requires grab authority");
  session.sendText(encodeNavGoalRequest({ ...goal, ...credentials }));
}

export function requestNavJoystick(
  session: Pick<ARModuleSession, "view" | "sendText"> & { collaboration: InteractionAuthorityPort },
  command: { linear: Vec3; angular: Vec3; duration?: number },
): void {
  requireNavigation(session, "nav_joystick");
  const credentials = session.collaboration.credentials();
  if (!credentials) throw new Error("Joystick requires grab authority");
  session.sendText(encodeNavJoystickRequest({ ...command, ...credentials }));
}

export const JOYSTICK_DEADZONE = 0.15;
export const JOYSTICK_SEND_INTERVAL_S = 0.1;
export const JOYSTICK_LINEAR_MPS = 0.6;
export const JOYSTICK_YAW_RADPS = 0.8;
export type JoystickAxes = { x: number; y: number };

export function filterJoystick(axes: JoystickAxes): JoystickAxes | null {
  const magnitude = Math.hypot(axes.x, axes.y);
  if (magnitude < JOYSTICK_DEADZONE) {
    return null;
  }
  const scale = (magnitude - JOYSTICK_DEADZONE) / (1 - JOYSTICK_DEADZONE);
  return {
    x: (axes.x / magnitude) * Math.min(1, scale),
    y: (axes.y / magnitude) * Math.min(1, scale),
  };
}

const SPHERE_DEAD_ZONE_M = 0.01;
const SPHERE_FULL_THROW_M = 0.08;
const SPHERE_SPEED_MPS = 0.12;

/** Evaluate the physical ray at the original reach, independent of the pinned laser. */
export function sphereRayPoint(origin: Vec3, direction: Vec3, reach: number): Vec3 {
  const scale = reach / Math.hypot(...direction);
  return [origin[0] + direction[0] * scale, origin[1] + direction[1] * scale, origin[2] + direction[2] * scale];
}

export function sphereVelocity(start: Vec3, point: Vec3, heading: Readonly<Quat>): Vec3 {
  const dx = point[0] - start[0], dy = point[1] - start[1];
  const distance = Math.hypot(dx, dy);
  const [fx, fy] = rotateVecByQuat(heading, [1, 0, 0]);
  const horizontal = Math.hypot(fx, fy);
  if (distance <= SPHERE_DEAD_ZONE_M || horizontal < 1e-6) return [0, 0, 0];
  const fraction = Math.min(1, (distance - SPHERE_DEAD_ZONE_M) / (SPHERE_FULL_THROW_M - SPHERE_DEAD_ZONE_M));
  const scale = SPHERE_SPEED_MPS * fraction / (distance * horizontal);
  return [(dx * fx + dy * fy) * scale, (dy * fx - dx * fy) * scale, 0];
}

type LiveMarker = Extract<RobotMarkerApplyInput, { mode: "localizedOdom" }>;

export class JoystickNavigationController {
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private held = false;

  private marker: LiveMarker | null = null;
  private grab: { start: Vec3; moving: boolean; started: boolean } | null = null;
  private hovered = false;
  private growth = 0;
  private needsNeutral = false;

  get sphereActive(): boolean { return this.grab !== null; }
  // Acquiring the indicator first retires the previous native goal. Keep the
  // physical grab through that handshake only, never restart an interrupted drive.
  get sphereWaitingForStop(): boolean {
    const link = this.marker?.view.state?.robot_link;
    return !!this.grab && !this.grab.started && link?.status === "online" &&
      !link.motion_ready && link.reason === "native_retirement_pending";
  }

  get sphereAvailable(): boolean {
    if (!this.marker || this.held || (this.marker.view.state?.robot_link?.motion_ready === false && !this.sphereWaitingForStop)) return false;
    const shared = this.session.collaboration.snapshot();
    return this.sphereActive || (!shared.pending && !shared.authority && (!shared.blocked || !!shared.canTakeover));
  }

  get sphereScale(): number {
    return 1 + 0.2 * this.growth * this.growth * (3 - 2 * this.growth);
  }

  applyMarker(input: RobotMarkerApplyInput, deltaSeconds: number): void {
    const marker = input.mode === "localizedOdom" && input.view.connection === "ready" &&
      input.view.capabilities?.navigation.nav_joystick.available &&
      !input.view.state?.safety?.stopped ? input : null;
    const previous = this.marker;
    this.marker = marker;
    if (this.grab && (!marker || !previous || !this.sphereAvailable ||
        marker.view.state?.robot_link?.source_generation !== previous.view.state?.robot_link?.source_generation ||
        !sameTrackingReference(previous.origin, marker.origin) ||
        !this.hasSphereAuthority())) this.endSphere();
    if (!this.sphereAvailable) this.hovered = false;
    const step = Math.max(0, deltaSeconds) / 0.12;
    this.growth = input.mode !== "localizedOdom" ? 0 :
      Math.max(0, Math.min(1, this.growth + (this.hovered || this.grab ? step : -step)));
  }

  hoverSphere(hovered: boolean): void {
    this.hovered = hovered && this.sphereAvailable;
  }

  beginSphere(point: Vec3): boolean {
    if (this.grab || !this.sphereAvailable || !point.every(Number.isFinite)) return false;
    const collaboration = this.session.collaboration;
    if (!collaboration.begin("joystick", ROBOT_INDICATOR_SOURCE, undefined, {},
        collaboration.snapshot().mode === "agent")) return false;
    this.grab = { start: [...point], moving: false, started: false };
    this.lastSentAt = -Infinity;
    return true;
  }

  private hasSphereAuthority(): boolean {
    const shared = this.session.collaboration.snapshot();
    return shared.pending || (shared.ownsAuthority && shared.authority?.source_id === ROBOT_INDICATOR_SOURCE);
  }

  dragSphere(now: number, point: Vec3): void {
    if (!this.grab || !this.marker) return;
    if (!point.every(Number.isFinite) || !this.hasSphereAuthority()) return this.endSphere();
    if (this.sphereWaitingForStop || !this.session.collaboration.snapshot().ownsAuthority) return;
    const linear = sphereVelocity(this.grab.start, point, projectRobotPose(this.marker).orientation);
    if (!linear.every(Number.isFinite)) return this.endSphere();
    const moving = linear[0] !== 0 || linear[1] !== 0;
    if (moving ? now - this.lastSentAt < JOYSTICK_SEND_INTERVAL_S : !this.grab.moving) return;
    requestNavJoystick(this.session, { linear, angular: [0, 0, 0] });
    this.lastSentAt = moving ? now : -Infinity;
    this.grab.started = true;
    this.grab.moving = moving;
  }

  endSphere(): void {
    if (!this.grab) return;
    this.grab = null;
    this.hovered = false;
    this.needsNeutral = true;
    // The server cancels velocity synchronously when the lease retires.
    this.session.collaboration.release(undefined, ["joystick"]);
  }

  constructor(private readonly session: Pick<ARModuleSession, "view" | "sendText"> & { collaboration: InteractionAuthorityPort }) {
    if (!session.collaboration) throw new Error("Navigation requires interaction authority");
  }

  tick(now: number, axes: JoystickAxes | null): void {
    if (this.grab) return;
    if (this.needsNeutral) {
      if (axes && !filterJoystick(axes)) this.needsNeutral = false;
      return;
    }
    if (this.session.view().connection !== "ready" || this.session.view().capabilities?.navigation.nav_joystick.available !== true) {
      if (this.held) {
        this.sendZero();
        this.held = false;
      }
      return;
    }
    const filtered = axes ? filterJoystick(axes) : null;
    if (!filtered) {
      if (this.held) {
        this.sendZero();
        this.held = false;
      }
      return;
    }
    if (!this.session.collaboration.begin("joystick", "joystick")) return;
    this.held = true;
    if (!this.session.collaboration.snapshot().ownsAuthority) return;
    if (now - this.lastSentAt < JOYSTICK_SEND_INTERVAL_S) {
      this.held = true;
      return;
    }
    requestNavJoystick(this.session, {
      linear: [-filtered.y * JOYSTICK_LINEAR_MPS, 0, 0],
      angular: [0, 0, -filtered.x * JOYSTICK_YAW_RADPS],
    });
    this.lastSentAt = now;
    this.held = true;
  }

  loseInput(): void {
    this.endSphere();
    this.hovered = false;
    if (this.held) {
      this.sendZero();
      this.held = false;
    }
  }

  private sendZero(): void {
    this.session.collaboration.release(undefined, ["joystick"]);
  }
}

/** Cancel only the current goal; the session owns bounded reply handling. */
export function requestNavCancel(session: Pick<ARModuleSession, "requestNavigationCancellation">): Promise<void> {
  return session.requestNavigationCancellation();
}
