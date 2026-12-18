/** Golden-flow acknowledgments only; Python contract tests prove lease expiry and fencing. */
export class InteractionPeer {
  revision = 0;
  mode = "manual";
  authority: any = null;
  target: any = null;
  activeGoal: any = null;
  joystickStops = 0;
  private takeoverNavigation = false;

  constructor(readonly epoch: string, private readonly clientId: string,
    readonly sharedFrameId = "fixture-map") {}

  snapshot(extra: object = {}) {
    return {
      motion_busy: false,
      following_tail: null,
      type: "interaction_state", shared_frame_id: this.sharedFrameId,
      epoch: this.epoch, revision: ++this.revision,
      mode: this.mode, authority: this.authority,
      targets: this.target ? [this.target] : [],
      active_goal: this.activeGoal, ...extra };
  }

  accept(command: any, busy = false) {
    let status = "accepted", code = command.action;
    let acquired = false;
    let released: { kind: string; target: any } | null = null;
    if (command.action === "acquire" || command.action === "takeover") {
      const takeover = command.action === "takeover";
      const takeoverKind = command.kind === "live" || command.kind === "joystick" && command.source_id === "robot-indicator";
      if (this.authority || this.mode !== (takeover ? "agent" : "manual") || busy || takeover && !takeoverKind) {
        status = "busy"; code = "robot_busy";
      }
      else {
        if (takeover) {
          this.takeoverNavigation = command.kind === "live";
          this.activeGoal = null;
          if (this.target?.domain === "navigation") this.target = null;
        }
        this.authority = { client_id: this.clientId, source_id: command.source_id,
          acquisition_id: command.acquisition_id, lease_id: `${this.epoch}-lease-${this.revision}`,
          kind: command.kind, ...(command.group_id ? { group_id: command.group_id } : {}),
          held: true, expires_at: 1e9, sequence: -1 };
        acquired = true;
      }
    } else if (command.action === "cancel_navigation") {
      if (command.epoch !== this.epoch || this.activeGoal?.ts !== command.goal_ts) {
        status = "stale"; code = "goal_changed";
      } else if ((this.mode !== "manual" && !this.takeoverNavigation) || busy || String(this.authority?.kind).startsWith("manipulation_")) {
        status = "busy"; code = "robot_busy";
      } else {
        code = "navigation_cancelled";
        this.takeoverNavigation = false;
        this.activeGoal = null;
        this.authority = null;
        if (this.target?.domain === "navigation") this.target = null;
      }
    } else if (command.action === "mode") {
      if (this.authority) { status = "busy"; code = "robot_busy"; }
      else { this.mode = command.mode; this.takeoverNavigation = false; }
    } else if (command.action === "cancel" || command.action === "cancel_acquire") {
      if (this.authority?.kind === "joystick") this.joystickStops++;
      if (this.authority?.kind === "navigation_planning") this.target = null;
      this.authority = null;
      this.takeoverNavigation = false;
    } else if (command.action !== "snapshot" && (!this.authority || command.epoch !== this.epoch || command.lease_id !== this.authority.lease_id)) {
      status = "stale"; code = "not_owner";
    }
    if (status === "accepted" && command.position) {
      const previous = this.target;
      const speed = command.speed_scale ?? previous?.speed_scale;
      const gripper = command.gripper ?? previous?.gripper;
      const changed = !previous || JSON.stringify([previous.position, previous.orientation, previous.speed_scale, previous.gripper])
        !== JSON.stringify([command.position, command.orientation, speed, gripper]);
      const manipulation = String(this.authority?.kind ?? command.kind).startsWith("manipulation_");
      this.target = { position: command.position, orientation: command.orientation,
        domain: manipulation ? "manipulation" : "navigation",
        ...(manipulation ? { group_id: command.group_id ?? this.authority?.group_id,
          speed_scale: speed ?? .5, ...(gripper === undefined ? {} : { gripper }) } : {}),
        revision: changed ? this.revision + 1 : previous.revision,
        phase: String(this.authority?.kind).endsWith("planning") ? "draft" : "live",
        sample_ts: performance.now() / 1000, sequence: command.sequence ?? -1 };
      if (this.authority) this.authority.sequence = command.sequence ?? -1;
    }
    if (status === "accepted" && (command.action === "release" || command.action === "confirm")) {
      released = { kind: this.authority?.kind, target: this.target };
      if (released.kind === "joystick") this.joystickStops++;
      if (this.target && released.kind !== "joystick") this.target.phase = "committed";
      this.authority = null;
    }
    return { status, code, acquired, released };
  }

  result(command: any, result: { status: string; code: string }) {
    return { type: "interaction_result", request_id: command.request_id, epoch: this.epoch,
      revision: this.revision, status: result.status, code: result.code,
      ...(this.authority ? { lease_id: this.authority.lease_id } : {}) };
  }
}
