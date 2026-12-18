import type { Quat, Vec3, YawPose, InteractionAuthorityPort, NavGoal, ReadonlyFacts } from "../ClientContracts";
import { type ClientTrackingOrigin, clientTrackingToMapPose, mapToClientTrackingYawPose, mapToClientTrackingPose, sameTrackingReference } from "../localization/ClientTracking";

import type { ARModuleSessionState } from "../websocket/ARModuleSession";

export function yawFromPlanarDirection(x: number, y: number): Quat {
  const yaw = Math.atan2(y, x);
  const half = yaw * 0.5;
  return [0, 0, Math.sin(half), Math.cos(half)];
}

export function robotDeadzoneRadiusM(footprint: readonly [number, number]): number {
  return Math.max(0.2, Math.max(...footprint) * 0.5 + 0.2);
}

export const DRAG_HEADING_MIN_DELTA_M = 0.03;
export const DRAG_HEADING_SMOOTHING_RATE = 6;

/** A gate rejects tracking jitter; time-based easing smooths drag-direction turns. */
export class NavigationHeading {
  constructor(private readonly smoothingRate = DRAG_HEADING_SMOOTHING_RATE) {}
  private gate: Vec3 | null = null;
  private current: Quat = [0, 0, 0, 1];
  private target: Quat = [0, 0, 0, 1];
  private lastAt = 0;
  reset(position: Vec3, heading: Quat, now: number): void { this.gate = [...position]; this.current = [...heading]; this.target = [...heading]; this.lastAt = now; }
  update(position: Vec3, now: number): Quat {
    if (this.gate && Math.hypot(position[0] - this.gate[0], position[1] - this.gate[1]) >= DRAG_HEADING_MIN_DELTA_M) {
      this.target = yawFromPlanarDirection(position[0] - this.gate[0], position[1] - this.gate[1]); this.gate = [...position];
    }
    const yaw = 2 * Math.atan2(this.current[2], this.current[3]), target = 2 * Math.atan2(this.target[2], this.target[3]);
    const delta = Math.atan2(Math.sin(target - yaw), Math.cos(target - yaw));
    const next = yaw + delta * (1 - Math.exp(-this.smoothingRate * Math.max(0, now - this.lastAt)));
    this.lastAt = now; this.current = [0, 0, Math.sin(next / 2), Math.cos(next / 2)]; return [...this.current];
  }
}

export type NavigationPose = { position: Vec3; orientation: Quat };
export type NavFlash = "succeeded" | "cancelled" | "failed";
export const NAV_FEEDBACK_TIMING = { traceS: 0.25, glyphS: 0.15, holdS: 0.35 } as const;
/** Drawing reaches progress 1 before the completed-state hold begins. */
export const NAV_FEEDBACK_ANIMATION_S = NAV_FEEDBACK_TIMING.traceS + NAV_FEEDBACK_TIMING.glyphS;
export const FLASH_DURATION_S = NAV_FEEDBACK_ANIMATION_S + NAV_FEEDBACK_TIMING.holdS;
export const GOAL_SEND_INTERVAL_S = 0.35;
export const GOAL_SEND_MIN_DISTANCE_M = 0.2;
export type NavigationCommands = { sendGoal: (pose: NavigationPose) => void; cancel: () => void | Promise<void> };

/** Owns execution facts and terminal feedback. */
export class NavigationGoalLifecycle {
  private view: ARModuleSessionState | null = null;
  private origin: ReadonlyFacts<ClientTrackingOrigin> | null = null;
  private floor: NavigationPose | null = null;
  private pose: NavigationPose | null = null;
  private phase: "idle" | "submitted" | "accepted" | "resolved" = "idle";
  private get active(): boolean { return this.phase === "submitted" || this.phase === "accepted"; }
  private get resolved(): boolean { return this.phase === "resolved"; }
  private get awaitingFreshFacts(): boolean { return this.phase === "submitted"; }
  private route: NavGoal["path_poses"] | null = null;
  private routeGoal: Readonly<YawPose> | null = null;
  private lastFrame: ARModuleSessionState["nav_goal"] = null;
  private newestTs = -Infinity;
  private retiredTs = -Infinity;
  private suppressed: ARModuleSessionState["nav_goal"] = null;
  private lastNav: ARModuleSessionState["nav"] = null;
  private submissionBaseline: ARModuleSessionState["nav"] = null;
  private postAcceptanceIdle = false;
  private sharedCancellation = false;
  private lastSent: Vec3 | null = null;
  private lastSentAt = -Infinity;
  private flash: NavFlash | null = null;
  private elapsed = 0;
  private feedbackId = 0;
  private cancelPending = false;
  private get canCancel(): boolean {
    return !this.cancelPending && this.active && !!this.view?.nav_goal?.pose &&
      this.view.capabilities?.navigation.nav_goal.available === true;
  }
  private cancelGeneration = 0;
  private confirmationId = 0;
  constructor(private readonly commands: NavigationCommands) {}

  apply(view: ARModuleSessionState, origin: ReadonlyFacts<ClientTrackingOrigin> | null, floor: NavigationPose | null): void {
    this.view = view;
    this.floor = floor;
    if (!origin || !view.hasTrackingOrigin || view.connection !== "ready" || view.capabilities?.navigation.nav_goal.available !== true) {
      this.reset(); return;
    }
    if (!sameTrackingReference(this.origin, origin) || this.origin?.shared_frame_id !== origin.shared_frame_id) {
      this.route = null;
      this.routeGoal = null;
    }
    this.origin = origin;
    const frame = view.nav_goal;
    const freshGoal = this.isFreshGoal(frame, view);
    const newAcceptedGoal = freshGoal && (frame.ts > this.newestTs || !sameYawPose(frame.pose, this.routeGoal));
    if (newAcceptedGoal) {
      this.cancelPending = false;
      this.cancelGeneration++;
      this.postAcceptanceIdle = false;
      this.sharedCancellation = false;
    }
    if (freshGoal) {
      this.newestTs = frame.ts;
      this.phase = "accepted";
      this.flash = null;
      this.elapsed = 0;
    }
    const navChanged = view.nav !== this.lastNav;
    // Rendering/ticking a cached resolved fact after send is not a new outcome.
    const freshState = navChanged && view.nav !== this.submissionBaseline;
    if (this.active && !newAcceptedGoal && freshState && view.nav?.state === "idle") {
      this.postAcceptanceIdle = true;
    }
    const awaitingAtArrival = this.awaitingFreshFacts;
    if (this.awaitingFreshFacts && freshState && view.nav?.state !== "resolved") {
      this.phase = "accepted";
    }
    const outcomeChanged = this.submissionBaseline?.state !== "resolved" ||
      view.nav?.outcome !== this.submissionBaseline.outcome;
    const terminal = freshState && view.nav?.state === "resolved" &&
      (!this.awaitingFreshFacts || outcomeChanged);
    const stoppedFollowing = freshState && this.lastNav?.state === "following_path";
    const goalClearedAfterAcceptance = this.active && this.postAcceptanceIdle &&
      view.interaction?.active_goal === null;
    const cancelled = !awaitingAtArrival && view.nav?.state === "idle" &&
      (stoppedFollowing || goalClearedAfterAcceptance);
    const correctedTerminal = terminal && this.sharedCancellation && this.flash === "cancelled";
    const hasExecutionEvidence = this.active || freshGoal ||
      view.nav?.state === "following_path" || correctedTerminal;
    const canResolve = (!this.resolved || correctedTerminal) && hasExecutionEvidence;
    if (canResolve && (terminal || cancelled)) {
      this.sharedCancellation = !terminal && this.postAcceptanceIdle &&
        view.interaction?.active_goal === null;
      let feedback: NavFlash = "cancelled";
      if (terminal) feedback = view.nav?.outcome === "succeeded" ? "succeeded" : "failed";
      this.finish(feedback);
    }
    if (!this.resolved && !this.awaitingFreshFacts && view.nav?.state === "following_path") this.phase = "accepted";
    if (!this.resolved && view.nav?.state !== "resolved" && frame && frame !== this.suppressed && frame.ts >= this.newestTs) {
      this.newestTs = frame.ts;
      if (frame.pose) {
        if (!sameYawPose(frame.pose, this.routeGoal)) this.route = null;
        this.routeGoal = frame.pose;
        const p = mapToClientTrackingYawPose(frame.pose, origin);
        this.pose = { position: [p[0], p[1], p[2]], orientation: [0, 0, Math.sin(p[3] / 2), Math.cos(p[3] / 2)] };
        this.phase = "accepted";
      }
      if (frame.path_poses.length >= 2) this.route = frame.path_poses;
    }
    if (!this.active && !this.flash) this.pose = floor;
    this.lastFrame = frame;
    this.lastNav = view.nav;
  }

  private isFreshGoal(frame: ARModuleSessionState["nav_goal"], view: ARModuleSessionState): frame is NonNullable<ARModuleSessionState["nav_goal"]> {
    return frame !== null && frame !== this.lastFrame && frame !== this.suppressed &&
      frame.ts >= this.newestTs && frame.ts > this.retiredTs && !!frame.pose &&
      (view.nav?.state !== "resolved" || this.awaitingFreshFacts);
  }

  send(now: number, pose: NavigationPose): boolean {
    if (!this.origin || now - this.lastSentAt < GOAL_SEND_INTERVAL_S || this.lastSent && distance(this.lastSent, pose.position) < GOAL_SEND_MIN_DISTANCE_M) return false;
    try { this.commands.sendGoal(clientTrackingToMapPose(pose, this.origin)); } catch { return false; }
    this.submitted(now, pose, false);
    return true;
  }

  /** Register local intent before its authoritative reply, without sending another command. */
  submitted(now: number, pose: NavigationPose, confirmed = true): void {
    if (confirmed) this.confirmationId++;
    this.submissionBaseline = this.view?.nav ?? null;
    this.postAcceptanceIdle = this.sharedCancellation = false;
    this.phase = "submitted";
    this.suppressed = this.view?.nav_goal ?? null;
    this.flash = null;
    this.elapsed = 0;
    this.pose = clone(pose);
    // Keep the last complete route while a replacement is planned/transferred.
    // Terminal, explicit clear and tracking-reference changes still retire it.
    this.lastSent = [...pose.position];
    this.lastSentAt = now;
  }

  cancel(): boolean {
    if (!this.canCancel) return false;
    try {
      const pending = this.commands.cancel();
      if (pending) {
        this.cancelPending = true;
        const timestamp = this.newestTs;
        const generation = ++this.cancelGeneration;
        pending.then(() => {
          if (generation !== this.cancelGeneration) return;
          this.cancelPending = false;
          if (timestamp === this.newestTs && !this.resolved) this.finish("cancelled");
        }, () => {
          if (generation === this.cancelGeneration) this.cancelPending = false;
        });
      } else this.finish("cancelled");
    } catch { return false; }
    this.sharedCancellation = false;
    return true;
  }

  tick(deltaS: number): void {
    if (!this.flash) return;
    this.elapsed = Math.min(FLASH_DURATION_S, this.elapsed + Math.max(0, deltaS));
    if (this.elapsed >= FLASH_DURATION_S) { this.flash = null;
    this.pose = this.floor; }
  }

  snapshot() {
    return { pose: this.pose && clone(this.pose), active: this.active, followingPath: this.active && !this.awaitingFreshFacts && this.view?.nav?.state === "following_path",
      confirmationId: this.confirmationId,
      cancelVisible: this.canCancel,
      flash: this.flash, feedbackId: this.feedbackId, feedbackProgress: Math.min(1, this.elapsed / NAV_FEEDBACK_ANIMATION_S),
      attachedToRobot: !this.active && !this.flash, path: this.route };
  }

  reset(): void {
    this.cancelPending = false;
    this.cancelGeneration++;
    this.origin = null;
    this.pose = null;
    this.phase = "idle";
    this.route = null;
    this.routeGoal = null;
    this.flash = null;
    this.elapsed = 0;
    this.lastSent = null;
    this.lastSentAt = -Infinity;
    this.newestTs = this.retiredTs = -Infinity;
    this.lastFrame = this.suppressed = null;
    this.lastNav = this.submissionBaseline = null;
    this.postAcceptanceIdle = this.sharedCancellation = false;
  }

  private finish(flash: NavFlash): void {
    this.flash = flash;
    this.elapsed = 0;
    this.feedbackId++;
    this.phase = "resolved";
    this.route = null;
    this.retiredTs = Math.max(this.retiredTs, this.newestTs, this.view?.nav_goal?.ts ?? -Infinity);
    this.suppressed = this.view?.nav_goal ?? null;
    this.lastSent = null;
    this.lastSentAt = -Infinity;
  }
}
function sameYawPose(a: Readonly<YawPose> | null, b: Readonly<YawPose> | null): boolean {
  return a === b || !!a && !!b && a.every((value, axis) => value === b[axis]);
}
function clone(pose: NavigationPose): NavigationPose { return { position: [...pose.position], orientation: [...pose.orientation] }; }
function distance(a: Vec3, b: Vec3): number { return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]); }

export type NavigationInputId = string;
export type Placement = { position: Vec3; blocked: boolean } | null;

export const DRAG_THRESHOLD_M = 0.11;

export interface NavigationTargetSnapshot {
  blocked?: boolean;
  visible: boolean; position: Vec3; orientation: Quat;
  goalActive: boolean; cancelVisible: boolean; flash: NavFlash | null;
  dragging: boolean;
  followingPath: boolean; attachedToRobot: boolean; feedbackId: number; feedbackProgress: number;
  activeGoal: ReturnType<NavigationGoalLifecycle["snapshot"]>;

}
const DEFAULT_SOURCE = "default";

/** Owns live marker drags and goal execution. */
export class NavigationInteraction {
  readonly goals: NavigationGoalLifecycle;

  private origin: ReadonlyFacts<ClientTrackingOrigin> | null = null;

  private armed = false;
  private floor: NavigationPose | null = null;
  private direct: { source: NavigationInputId; start: Vec3; heading: Quat; pose: NavigationPose | null } | null = null;
  private readonly retiredSources = new Set<NavigationInputId>();
  private get directSource(): NavigationInputId | null { return this.direct?.source ?? null; }
  private get directPose(): NavigationPose | null { return this.direct?.pose ?? null; }
  private get dragging(): boolean { return this.direct?.pose !== null && this.direct !== null; }
  private readonly heading: NavigationHeading;
  private lastDenial = 0;
  private canDrag(shared: ReturnType<InteractionAuthorityPort["snapshot"]>): boolean {
    if (!this.armed || shared.authority?.kind === "joystick") return false;
    if (shared.takeoverPending) return this.direct !== null;
    return !shared.blocked || shared.canTakeover === true;
  }
  private canCancel(shared: ReturnType<InteractionAuthorityPort["snapshot"]>): boolean {
    const releasedGoal = !shared.authority && shared.phase === "committed" && !!shared.activeGoal?.pose;
    return this.armed && !this.direct && (shared.mode === "manual" || releasedGoal) && !shared.takeoverPending &&
      !this.collaboration.raw()?.motion_busy && !shared.authority?.kind.startsWith("manipulation_");
  }
  constructor(commands: NavigationCommands, headingSmoothingRate = 6, private readonly collaboration: InteractionAuthorityPort) { if (!collaboration) throw new Error("Navigation requires interaction authority"); this.goals = new NavigationGoalLifecycle(commands); this.heading = new NavigationHeading(headingSmoothingRate); }
  snapshot(): NavigationTargetSnapshot {
    const shared = this.collaboration.snapshot();
    const goal = this.goals.snapshot();
    goal.cancelVisible = goal.cancelVisible && this.canCancel(shared);
    const remote = shared.target && this.origin && !shared.ownsAuthority && !shared.pending
      ? mapToClientTrackingPose(shared.target, this.origin) : null;
    const remoteLive = remote && shared.authority?.kind === "live";
    const remoteGoal = remoteLive || shared.phase === "committed" && !goal.active && !goal.flash && !!shared.activeGoal ? remote : null;
    const placement = this.directPose ?? remoteGoal ?? goal.pose ?? this.floor;
    const pose = placement ?? { position: [0, 0, 0] as Vec3, orientation: [0, 0, 0, 1] as Quat };
    return { ...pose, blocked: !this.canDrag(shared),
      visible: this.origin !== null && placement !== null,
      goalActive: goal.active, cancelVisible: goal.cancelVisible,
      flash: goal.flash, feedbackId: goal.feedbackId, feedbackProgress: goal.feedbackProgress,

      dragging: this.dragging || !!remoteLive,
      followingPath: goal.followingPath,
      attachedToRobot: goal.attachedToRobot && !this.dragging && !remoteGoal,
      activeGoal: goal };
  }
  applyView(view: ARModuleSessionState, origin: ReadonlyFacts<ClientTrackingOrigin> | null, floor: NavigationPose | null, _now: number): void {

    const available = view.connection === "ready" && view.hasTrackingOrigin && view.capabilities?.navigation.available === true && view.capabilities.navigation.nav_goal.available === true && origin !== null;
    if (!available || !sameTrackingReference(this.origin, origin)) this.cancelDrag();
    else if (this.origin && origin && this.origin !== origin && this.origin.shared_frame_id === origin.shared_frame_id) {
      const previous = this.origin;
      const convert = (pose: NavigationPose) => mapToClientTrackingPose(clientTrackingToMapPose(pose, previous), origin);

      if (this.direct) {
        const baseline = convert({ position: this.direct.start, orientation: this.direct.heading });
        this.direct.start = baseline.position;
        this.direct.heading = baseline.orientation;
        if (this.direct.pose) this.direct.pose = convert(this.direct.pose);
        this.heading.reset(this.direct.pose?.position ?? baseline.position, this.direct.pose?.orientation ?? baseline.orientation, _now);
      }
    }
    const motionReady = view.state?.robot_link?.motion_ready !== false && view.state?.safety?.stopped !== true;
    if (!motionReady) this.cancelDrag();
    this.origin = available ? origin : null; this.floor = floor; this.armed = available && motionReady;

    const shared = this.collaboration.snapshot();
    const hasDragAuthority = shared.pending || shared.ownsAuthority && shared.authority?.kind === "live";
    if (this.direct && (!hasDragAuthority || shared.blocked && !shared.takeoverPending ||
        this.lastDenial !== this.collaboration.denialRevision)) this.cancelDrag();
    this.lastDenial = this.collaboration.denialRevision;
    if (!shared.takeoverPending) this.goals.apply(view, this.origin, floor);
  }
  tick(_now: number, visibleDeltaS = 0): void {
    this.goals.tick(visibleDeltaS);
  }

  isDragging(): boolean { return this.dragging; }
  isRouteVisible(): boolean { return this.origin !== null && this.flash() === null; }
  activePath(): NavGoal["path_poses"] | null { return this.goals.snapshot().path; }
  flash(): NavFlash | null { return this.goals.snapshot().flash; }
  beginGesture(sourceId = DEFAULT_SOURCE): void { this.retiredSources.delete(sourceId); }
  hold(now: number, placed: Placement, sourceId = DEFAULT_SOURCE): boolean {
    if (this.retiredSources.has(sourceId)) return false;
    const shared = this.collaboration.snapshot();
    if (!this.origin || !this.canDrag(shared)) return false;
    if (this.directSource !== null && this.directSource !== sourceId) return false;
    if (!placed || placed.blocked || !placed.position.every(Number.isFinite)) return false;
    if (!this.direct) {
      const previousPose = this.goals.snapshot().pose;
      if (!this.collaboration.begin("live", sourceId, clientTrackingToMapPose({
        position: placed.position, orientation: previousPose?.orientation ?? [0, 0, 0, 1] }, this.origin), {}, shared.mode === "agent")) return false;
      if (shared.mode === "agent") this.goals.reset();
      this.direct = { source: sourceId, pose: shared.mode === "agent" ? {
        position: [...placed.position], orientation: previousPose?.orientation ?? [0, 0, 0, 1],
      } : null,
        start: [...(previousPose?.position ?? placed.position)],
        heading: previousPose?.orientation ?? [0, 0, 0, 1] };
      this.heading.reset(this.direct.start, this.direct.heading, now);
    }
    const dx = placed.position[0] - this.direct.start[0], dy = placed.position[1] - this.direct.start[1];
    if (this.dragging || Math.hypot(dx, dy) > DRAG_THRESHOLD_M) {
      this.direct.heading = this.heading.update(placed.position, now);
      this.direct.pose = { position: [...placed.position], orientation: this.direct.heading };
      this.collaboration.update(clientTrackingToMapPose(this.direct.pose, this.origin));
      this.goals.send(now, this.direct.pose);
    }
    return this.dragging;
  }
  release(now: number, placed: Placement, sourceId = DEFAULT_SOURCE): void {
    this.retiredSources.delete(sourceId);
    if (this.directSource !== null && this.directSource !== sourceId) return;
    const valid = placed && !placed.blocked && placed.position.every(Number.isFinite);
    if (this.dragging && valid) {
      const finalPose = { position: placed.position, orientation: this.direct!.heading };
      if (this.origin) {
        const sequence = this.collaboration.release(clientTrackingToMapPose(finalPose, this.origin), ["live"]);
        if (sequence !== null) this.goals.submitted(now, finalPose);
      } else this.collaboration.cancel(["live"]);
    }
    if (this.directSource && (!this.dragging || !valid))
      this.collaboration.cancel(["live"]);
    this.direct = null;
  }
  cancel(_now: number): boolean {
    return this.canCancel(this.collaboration.snapshot()) && this.goals.cancel();
  }
  cancelDrag(): void {
    if (this.direct) this.retiredSources.add(this.direct.source);
    this.direct = null;
    this.collaboration.cancel(["live"]);
  }
  reset(): void { this.cancelDrag(); this.goals.reset(); this.origin = null; this.floor = null; this.armed = false; }
  dispose(): void { this.reset(); }
}

/** Shared visibility/pose decisions. Hosts retain coordinate conversion and renderer interaction. */
export function deriveNavigationPresentation(
  state: ReadonlyFacts<NavigationTargetSnapshot>,
  options: { readonly showFlashDuringDrag?: boolean } = {},
) {
  const mainPose: ReadonlyFacts<NavigationPose> = state;
  return {
    mainPose,
    mainVisible: state.visible,
    flash: state.dragging && !options.showFlashDuringDrag ? null : state.flash,
    blocked: state.blocked === true,
    dragging: state.dragging,
    following: state.followingPath,
    cancelVisible: state.cancelVisible,
    feedbackProgress: state.feedbackProgress,
    confirmationId: state.activeGoal.confirmationId,
  } as const;
}
