# Protocol — ARModule WebSocket message schema

Cross-platform contract between `ARModule` and any AR client.

Keep this document and `dimos/ar/websocket/protocol.py` in sync. Implementing
clients update their protocol module in the same change.

## Conventions

- **Version 2 interaction messages** supplement the robot telemetry and localization inventory below.
- **Wire frame is shared `map`**, identified by `shared_frame_id`, in dimOS's
  right-handed Z-up metric axes. ARModule composes spatial frames; each client
  performs its host axis conversion. Native sensing, planning and execution retain
  their native frames behind this boundary.
- **One robot per process.** Declared once in `hello`. Inbound messages do not
  echo a robot id.
- **Capture episodes.** ARModule sends `localization_observations_request`; a
  successful episode yields `localization_result`. Never unsolicited.
- **Clock sync in `hello`.** Client sends `hello_request` with `ts_client`;
  server replies with echoed `ts_client` and paired `ts_server` (when the
  request arrived). ARModule stores the offset per connection and converts
  inbound `ts_capture` from client time to server time. WebSocket Ping/Pong
  (RFC 6455) is for liveness only.
- **Naming.** Client commands use `*_request`; server replies and telemetry use
  the bare noun (`state`, `nav_goal`, `localization_result`, …). `hello` is the
  handshake reply. Server-to-client `*_request` is allowed when ARModule needs
  the client to act: `localization_observations_request` is that exception.
  Binary payloads use a bare noun (`localization_observations`, `lidar`).
- **`hello.capabilities`** — keys `lidar`, `navigation`, `localization`,
  `estop`, `agent`, `manipulation`, and `object_detection` are required.
  Any key may be `available=false` with `reason`. Nested
  `navigation.nav_goal`, `navigation.nav_joystick`, and `navigation.nav_map`
  are always present. `navigation.available` describes motion availability.
  A read-only Go2 recording can advertise `nav_map.available=true` while
  its parent and both motion inputs report `available=false`.

## Protocol v2 control and bulk lanes

The control WebSocket carries authority, small command results, target samples,
mode, operation status, and references to immutable presentation assets. Hello
includes `protocol_version:2`, `bulk_url`, `bulk_token`, and `bulk_epoch`. The same
client opens the advertised bulk path with the matching hello credentials; see
the complete [handshake example](#hello-server--client).

The bulk connection has no independent robot authority. It is bound to the live
control session and acknowledged with `bulk_hello`. While control remains live,
the client can reconnect bulk with the same hello credentials. The new authenticated
peer replaces the old one. Incomplete transfers and speech streams are retired,
and complete immutable assets can be reused in the same bulk epoch. An open map
resubscribes and receives a full grid. Images, LiDAR, model topology,
checked trajectories, and route points use that lane. A control record is at most
16 KiB; a batch is at most 64 KiB and 32 commands. Critical commands are never silently
dropped; control overload retires the connection and its authority.

Examples below show assembled model/plan/route domain values where useful;
actual v2 control frames carry references in place of those arrays.

Control `model_ref`, `plan_ref`, and `route_ref` values contain `{epoch,id,revision}`.
A complete revision is reconstructed from ordered `bulk_record` values with the
same reference, `kind` (`model`, `trajectory`, `route`), zero-based `part`, total
`parts`, and typed `data`. Records are at most 16 KiB in UTF-8. Model data contains
optional `metadata`, `links`, and `joints`; trajectory/route data contains optional
`metadata` and `points`. ClientCore assembles these into the existing domain view;
an incomplete or retired asset cannot authorize execution. Native arm snapshots
also send compact revision metadata internally; model/plan assets are fetched
only on revision change. A timed-out native snapshot, asset fetch, or command
retains its actual admission slot until the native callback completes. Retries
cannot accumulate blocked native work. Stop and control-plane heartbeat have
independent lanes. Replaceable camera/costmap/LiDAR work does not queue one native
CPU job per input frame.

Localization binary uploads use a declared bounded bulk upload and incremental
binary records; their existing observation payload is preserved. The bulk lane
uses byte budgets and latest-value replacement, so a stalled image or large model
does not sit ahead of Stop, lease renewals, or small authoritative snapshots on
the control TCP connection. This is not a guarantee against operating-system or
hardware failure; physical Emergency Stop remains necessary.

The default aggregate 1 MiB/s token bucket and fair shares apply only to outgoing
model/trajectory/route assets and LiDAR downloads. Incoming localization pixels
do not wait on this optional-data budget: each client still has one upload of at
most 4 MiB, each ARB2 record remains at most 16 KiB, and the server yields after
every chunk so controls can run. Client upload pumping uses a 2 ms work budget and sends up to 16 chunks per display
tick, or one while dictating. With socket buffer metrics, uploads stay below 192 KiB
of the 256 KiB ceiling so microphone frames have room. Without those metrics,
the client requests chunk acknowledgements and permits four chunks in flight, or
one while dictating.
Admitted JPEG chunks are pumped before optional asset-record parsing consumes
that display tick's work budget.
Existing image-age checks, localization timeouts, and pose acceptance rules are
unchanged; transport must not deliberately make a fresh image stale.

### Asset downloads

On the paired bulk socket, request the reference advertised by control. For example:

```json
{"type":"bulk_get","kind":"route","epoch":"e1","id":"r1","revision":"rev1"}
```

The server queues the matching revision's `bulk_record` parts. If the reference
is unavailable, it returns `bulk_error` with `code: "asset_unavailable"` and the
same `kind`, `epoch`, `id`, and `revision`. Each reference field is a nonempty
string of up to 256 characters. Assets are limited to 16 MiB. The 16 KiB JSON
asset record limit is separate from the 64 KiB bulk LiDAR/map record limit.

### Binary uploads

For a localization capture, send a declaration on bulk with the current
`capture_id` and the exact encoded LOCA payload length:

```json
{"type":"bulk_upload_begin","kind":"localization","upload_id":42,"total_bytes":80000,"capture_id":"current-capture"}
```

Wait for `{"type":"bulk_upload_ready","upload_id":42}` before sending binary
chunks. Each starts with the 12-byte little-endian ARB2 header: four ASCII bytes
`ARB2`, a uint32 upload ID, and a uint32 byte offset into the inner payload.
Start at offset zero and advance by the payload bytes sent. Each chunk including
the header is at most 16 KiB. The server allows one active upload per paired
socket, up to 4 MiB, with a 30-second upload and 5-second progress limit.
The declaration may include boolean `ack_chunks` (default `false`). With
`ack_chunks:true`, each non-final chunk is acknowledged on bulk with
`{"type":"bulk_upload_ack","upload_id":42,"received_bytes":16372}`.
`received_bytes` is the cumulative number of inner payload bytes received. The
final chunk receives the terminal result instead.

The server returns `bulk_upload_result` with the upload ID and status
`accepted` or `rejected` after processing the final chunk. An accepted upload
only confirms transport acceptance. The localization outcome arrives separately
on control. Rejection codes include
`capture_retired`, `invalid_localization` and `localization_failed`.
Send `{"type":"bulk_upload_cancel","upload_id":42}` to retire the matching
upload and receive `status: "cancelled"`. Invalid or expired transfers can close
the bulk socket with code 1008.

## Transport

- Plain WebSocket on port **8787**. The dimOS machine runs the server; AR devices
  connect as clients.
- Control uses JSON text frames. The paired bulk socket carries JSON metadata
  and binary records, including ARB2 transfers and ARV1 microphone frames.
- Every JSON message is an object with a `type` field.
- **Text framing:** outbound JSON text frames end with a single newline (`\n`).
  Clients accumulate incoming text and split on `\n` to recover complete
  messages. Binary frames are not newline-delimited.
- All binary layouts are **little-endian**. Localization frame and record lengths must
  match their complete payloads; reserved words are zero.
- Numeric fields require finite JSON numbers, never booleans or numeric strings.
  Pose quaternions must be nonzero, including binary camera poses. Camera focal
  lengths and integer image dimensions are positive; distortion coefficients are
  finite, and the `none` distortion model has an empty coefficient array.

## Coordinate conventions

Robot poses, navigation, LiDAR, presence and localization results use the same
shared **`map`** frame. `T_A_B` maps coordinates in B into A. A localization
result is `T_map_tracking`, not the current physical headset/camera pose. All use
dimOS's axes:

| Axis | Direction |
|------|-----------|
| X | Forward |
| Y | Left |
| Z | Up |

Right-handed, Z-up, metres. This is the ROS convention that dimOS follows
throughout.

Poses are position `[x, y, z]` and orientation `[qx, qy, qz, qw]` — quaternion,
scalar-last.

### Shared map and native frames

The process starts with a unique shared session map whose transform to odom is
identity. This is a session coordinate choice, not registration to a saved map.
A robot-mounted AprilTag establishes headset tracking alignment through the
capture-time robot body pose and known marker mount. The robot body is a frame,
with orientation and camera/marker extrinsics, not only a point in odom.

```text
shared map
├── headset tracking space → current headset / camera
└── [optional native saved map] → odom → robot body → robot camera / marker
```

`odom` is the selected robot stack's local reference. It can drift; a native saved
map can supply its own map-to-odom correction. The optional upper registration is
initialized to preserve the current placement when native localization attaches.
Only the native source updates native-map-to-odom; AR localization updates its
upper registration. Distinct native and VPS map identities are never assumed equal.

The first accepted VPS registration may adopt the VPS map as shared root once.
The server issues one `localization_context.rebase` and transforms retained spatial
content exactly once. Later localization corrections update robot placement below
that root; they do not repeatedly rebase shared content. A tag-derived headset
alignment remains tag-derived after rebasing: it cannot become an independent VPS
anchor by a change of coordinates.

Robot pose, path and sensor projections are transformed at the AR boundary. Goals
are converted back to the native planner frame on admission. A root adoption never
resubmits an admitted native goal or changes its native identifier. Source resets,
map changes and tracking resets are explicit reference changes, never silent frame
renames. Image-time odometry/native registration snapshots are used for capture
composition, rather than whichever transform is latest when a query completes.

### Axis conversion is the client's job

ARModule never remaps axes. A client with a different convention converts on
receipt and inverts the conversion on anything it sends.

Informative example, for a left-handed Y-up client (X right, Y up, Z forward):

```text
x_client = -y_map
y_client =  z_map
z_client =  x_map
```

Orientation must be converted with the same basis change. Each client owns
the conversion appropriate to its host; the example above is not the Lens basis.
Lens is right-handed Y-up with camera forward along -Z, so Specs uses
`x_specs = -y_tracking`, `y_specs = z_tracking`, `z_specs = -x_tracking` (plus
metres to centimetres). Camera poses additionally preserve optical local axes:
`R_tracking_optical = P^-1 R_specs_camera diag(1, -1, -1)`, where `P` maps
tracking vectors to Specs. Conjugating a camera quaternion alone is insufficient.
Specs navigation marker yaw is separate from a generic world-pose basis change:
the marker arrow uses local +X forward. Tracking yaw zero therefore renders as
Lens marker yaw +90 degrees, pointing along Lens -Z. Outgoing goals invert this
mapping so their terminal robot heading matches the displayed arrow.

### Go2 movement prediction

The robot marker uses an odometry estimate between localization fixes. For Go2
live and replay input, ARModule multiplies the X/Y displacement since the most
recent capture-time anchor by 1.25. An accepted localization establishes a new
anchor at its measured pose. Vertical displacement, orientation, camera and
tag mounts, physical sensor geometry, paths, and goals retain their native
metric scale. When the predictive marker and nominal odometry positions differ,
`pose.sensor_position` gives the nominal map-space position for LiDAR clearance.

A headset-placed Go2 destination is converted through the current headset
alignment and the inverse of the robot movement estimate before native
navigation admission. ARModule projects the headset-admitted active route
through the forward movement estimate for display. Native map taps, planner
geometry, and the admitted native destination retain native coordinates.

## Multiple clients and replication

The collaboration protocol is version **2**, advertised as `hello.protocol_version`.
ARModule owns the robot's shared targets, authority, manual/agent mode and active
goal. Headset tracking origins, input capture and interpolation
remain local. The supported validation target is two to five simultaneous clients.

`interaction_state` is a complete revisioned snapshot. It contains `epoch` (robot
interaction reference), `revision`, `mode`, `motion_busy`, `authority`, `target` (last edited
canonical target), `targets` (retained navigation and per-group manipulation targets),
and `active_goal`. Poses use shared-map metres and XYZW quaternions.
Targets contain `domain`, optional `group_id`, `position`, `orientation`, `revision`,
`phase` (`draft`, `live`, `committed`), `sample_ts`, `sequence`, `speed_scale` and
optional `gripper`. `sample_ts` is a server monotonic interpolation sample time,
not a headset clock or exposure timestamp. Apply each headset's current origin
when rendering canonical shared-map poses. A target's `sequence` cumulatively
acknowledges accepted input within its editing lease, including identical pose and
settings updates. Identical content advances `sequence` without changing the
content `revision` or interpolation `sample_ts`. Revision covers the complete draft:
pose, speed and gripper. Clients retain predicted settings while a release settles
and must compare the complete effective draft before adopting or executing a plan.

Authority is robot-wide: `client_id`, `source_id`, `acquisition_id`, `lease_id`,
`kind`, `held`, `expires_at`, `sequence`, and optional `group_id`. Kinds are `live`,
`navigation_planning`, `joystick`, `manipulation_planning`, and
`manipulation_following`. A lease lasts 500 ms; its client renews at 100 ms.
Only the owning connection can edit or command while a lease is present.
Hosts tint remotely owned markers warning yellow, retain their pose/heading
indicators, exclude them from grabs, and retain Emergency Stop.

### Interaction commands

`interaction_request` contains a nonempty `request_id` and `action`:

| Action | Additional fields | Effect |
|---|---|---|
| `snapshot` | None | Return current state. |
| `acquire` | `epoch`, `kind`, `source_id`, `acquisition_id`; optional pose and `group_id` | First accepted acquisition owns the robot. |
| `takeover` | Same fields as `acquire`, `kind: "live"` or the robot indicator joystick | Reserve a navigation circle or robot sphere grab in Agent mode. Retire the interrupted turn and wait for native motion to stop before granting temporary authority. The selected mode remains Agent. |
| `renew` | `epoch`, `lease_id` | Extend the current lease. |
| `update` | `epoch`, `lease_id`, increasing `sequence`, pose; optional speed/gripper | Accept an exact intended target. |
| `release` | Same credentials, increasing sequence and final pose (omit pose for joystick) | Atomically retain final pose and release live authority; live navigation submits its final goal. |
| `confirm` | Same credentials, increasing sequence and a map target | Submit the map goal and release map authority. |
| `cancel` | `epoch`, `lease_id` | Retire this interaction without confirming its draft. |
| `cancel_acquire` | `epoch`, `acquisition_id` | Cancel pending acquisition; a late grant cannot restore it. |
| `mode` | `epoch`, `mode` (`manual` or `agent`) | Change shared robot mode only while no interaction/agent turn owns it. |

When a link is retired, motion and pending agent turns are discarded. The selected mode persists while native control is paused.
Agent input requires fresh telemetry, a connected client and confirmed native recovery.
Reconnection never replays a prompt or goal. An explicit Emergency Stop selects Manual. A link-triggered controlled stop retains the selected mode and requires no Resume.

The reserved source `robot-indicator` acquires `kind: "joystick"` without a pose,
map target or manipulation settings. It requires `nav_joystick`. On the first
manual grant the server retires existing navigation and initiates a controlled
stop, even for a stationary grab. Agent mode uses takeover. The server discards
velocity samples during native stop recovery. Renew the lease even at neutral.
Use `nav_joystick_request` with zero angular velocity and no duration. The
server limits the planar speed magnitude to 0.12 m/s. A zero sample stops
movement without releasing authority. Release, cancellation, suspension, lease
expiry, disconnect and Emergency Stop retire the grab and stop direct drive.
Releasing never commits a goal or resumes interrupted navigation.

A takeover cannot replace another human lease or bypass an operation stop or
uncertain native motion. Only one transition is admitted at once. Cancellation,
disconnect, source reset, or a newer stop retires the pending acquisition; a late
native acknowledgement cannot grant that retired interaction. The previous agent
goal and queued continuations stay retired. Releasing the circle leaves its final
goal active. Releasing the sphere ends direct drive. Agent input reopens after the
lease ends and navigation has drained and native motion is ready. A fresh prompt
can supersede a released takeover goal and queue until Agent input reopens. An
unavailable Agent capability rejects Agent selection.

Before navigation commands, acquire a matching interaction kind. For example,
use `live` for a direct navigation goal (`navigation_planning` for a map goal,
`joystick` for direct drive). The epoch comes from `interaction_state`:

```json
{
  "type": "interaction_request",
  "shared_frame_id": "shared-example",
  "request_id": "acquire-1",
  "action": "acquire",
  "epoch": "interaction-example",
  "kind": "live",
  "source_id": "right-hand",
  "acquisition_id": "grab-1",
  "position": [1.0, 2.0, 0.0],
  "orientation": [0.0, 0.0, 0.0, 1.0]
}
```

A successful grant has this shape (its actual identity and revision come from the server):

```json
{
  "type": "interaction_result",
  "request_id": "acquire-1",
  "epoch": "interaction-example",
  "revision": 2,
  "status": "accepted",
  "code": "acquired",
  "lease_id": "lease-from-grant"
}
```

Wait for an accepted `interaction_result`, take its `lease_id`, and renew every
100 ms while the lease is held. The navigation examples below use that granted
lease and increasing sequences; placeholders must be replaced with actual grant
values. A joystick example needs its own `joystick` acquisition. Stop needs no lease.

Dragging the floor marker uses a live lease. Release submits the final pose and
releases authority. Robot selection does not change navigation. In Agent mode,
selecting a robot starts hands-free dictation. In Manual mode, selection alone
only highlights the robot.

Selected arm planning releases editing authority when the hand opens. Checked
plans bind to the exact shared target revision.

Send `interaction_request` with `action:"cancel_navigation"`, unique `request_id`,
current `epoch`, and finite `goal_ts` matching the active navigation goal's `ts`.
A connected client may cancel a Manual goal without holding its movement lease.
During an Agent navigation takeover, only the lease owner may cancel while a
lease exists. After release, a connected client may cancel the takeover goal.
The ordinary `interaction_result` acknowledges acceptance or rejection; clients
must not display successful cancellation before acceptance. A stale epoch or goal
cannot cancel a replacement goal. Repeated request IDs return the cached result
without repeating native effects. Manipulation ownership and Agent mode outside
a navigation takeover reject this operation. Accepted cancellation retires navigation authority and the
active goal, stops native navigation through its guarded recovery service, and
broadcasts the resulting state. Native admission stays closed until stop recovery
is confirmed. It does not latch E-stop or modify manipulation state. Dedicated
`estop_request` remains a global latched stop, including when a goal is active.

### Motion ownership and completion

| Phase | Owner and completion | Release, takeover and disconnect |
|---|---|---|
| Held following | Editing client owns its renewed lease; server forwards validated canonical targets to native following. | Input loss retires owned control, subject to bounded connection recovery. |
| Selected draft / checked plan | ARModule owns canonical target revisions and reviewed plan IDs. Preview/FK is advisory. | Editing release frees authority; unchanged checked plans remain robot-owned. |
| Released following tail | Server retains the last validated pose/joint endpoint; `following_tail` reports `generation`, `group_id`, `target_revision`, `status:"finishing"` and optional pose/speed/joints. | Any new grab supersedes the generation. Former-owner disconnect cannot cancel it or its successor; last-client loss stops motion. |
| Accepted Execute / reset / parking | Native operation owns motion; `operation_id` identifies the authoritative terminal outcome. | These operations are not takeoverable. Editing release or one client's disconnect does not cancel them; Stop, faults and control-plane expiry remain effective. |

Normal live arm release sends only `interaction_request.release`; clients stop
native updates immediately and ARModule frees the editing lease. The detached
tail refreshes its cached validated target at 10 Hz for at most 55 seconds.
Arrival requires distinct fresh measurements spanning 0.5 seconds, TCP error at
most 10 mm / 3 degrees and joint speed below 0.05 rad/s. Without TCP feedback,
configured joint tolerance is the fallback. Two seconds without progress outside
arrival tolerance fails after confirmed native clearing. Stale feedback, IK
failure, Stop, reference reset or control-plane expiry aborts the tail.
New admission fences delayed old release and cleanup messages.

ARModule renews a native per-robot control-plane lease at 10 Hz with a 500 ms
monotonic deadline. Native arm following, tails, and accepted operations stop when
that lease expires, even if ARModule crashes. Repository-owned native navigation
similarly gates AR-admitted base motion on its control-plane lease and rejects
stale planning activation. These protections do not claim cancellation of every
upstream native agent continuation or recovery from a hung physical controller.

Every command receives `interaction_result` with `request_id`, `epoch`, `revision`,
`status` (`accepted`, `busy`, `stale`, `rejected`), `code`, and optional `lease_id`.
Request deduplication is bounded per connection. Ordinary target snapshots may
coalesce; critical command results cannot be silently dropped on queue overflow.

Navigation and joystick requests carry `epoch`, `lease_id`, and `sequence`.
The server validates authority separately from clients'
optimistic prediction. Owner input renders immediately; accepted target updates
replicate at up to 20 Hz independently from robot command throttling. Remote
interpolation never changes authoritative target poses or native commands.

Localization requests/results remain per connection. Shared robot telemetry and
accepted targets are broadcast. Agent context uses the sender of the active robot
turn, not the most recent headset pose. Shared AR markers are replayed to late joiners.

### Connection identity and recovery

A fresh connection receives a new identity and current shared state. Hello always
returns a `resume_token`; send it only to the same backend when reconnecting.
For strictly less than two seconds after socket loss, a valid token can recover
the same logical client. Expiry, server restart, invalid tokens or a tracking
reference change require fresh admission; old editing leases cannot be reused
outside that bounded window. Bulk pairing always receives fresh credentials.
Explicit Stop, stale native feedback and hardware faults bypass recovery.
An authenticated resume may replace its prior socket before close detection
completes. Retryable send failures retain the same recovery window; invalid input
and control queue overload retire the logical session immediately. Old socket
cleanup cannot detach the replacement connection. Successful resumed handshakes
rotate the resume token; a delayed claim bearing the predecessor token cannot
replace the successor. A failed hello send leaves the prior token valid until
the original recovery deadline.
Suspension immediately retires native following and holds motion; the cached
target is never replayed during recovery. The server reserves editing authority
and the client retains its visual grab. Fresh feedback and a fresh native token
are required before subsequent input can move the arm. Discrete motion commands
are never replayed. Recovery never clears motor Stop.
A held gesture may reacquire a retired native token only while its shared lease
remains current. Observer loss cannot stop another client's interaction;
last-client loss cancels motion through controlled Stop without adding an
Emergency Stop latch. Native feedback freshness and the control heartbeat keep
their independent 0.5-second safety limits; retaining a visual model for two
seconds never authorizes motion using stale observations.

`hello.odom_reference_id` is a required opaque identifier for the current server odometry reference. It remains unchanged across client socket reconnects and changes when the server or robot odometry source restarts. Clients may restore a retained localization only when both `odom_reference_id` and `shared_frame_id` match the accepted alignment and the headset tracking space has not reset. A client that missed root adoption must relocalize. Missing identifiers invalidate hello; changed identifiers require re-localization; navigation commands remain disabled during reconnect.

## Handshake

On connect the client sends `hello_request`, then the server sends `hello` and
`state`.

The handshake must complete within five seconds. Invalid or timed-out handshakes
close with code `1008`. A connection becomes active only after `hello` is sent;
it receives no telemetry before that point and does not count toward connected
clients or last-client disconnect handling.

### `hello_request` (client → server, first text frame)

```json
{
  "type": "hello_request",
  "protocol_version": 2,
  "ts_client": 1234.567
}
```

| Field | Type | Notes |
|-------|------|-------|
| `protocol_version` | integer | Required, exactly `2`; clients and server update together. |
| `ts_client` | float | Client local time when the frame was sent (`ts_client`). |
| `client_name` | string | Optional printable device label, 1–80 characters, used in the launcher connection list. WebXR reports the selected headset profile and Specs reports SPECS. |
| `resume_token` | string | Optional 64-character token from this backend for bounded recovery; omit for a fresh connection. |

The client must send exactly one JSON object in the first text frame. ARModule
records `ts_server` on receipt, stores the client/server offset for this
connection, and replies with `hello`.

### `hello` (server → client)

```json
{
  "type": "hello",
  "protocol_version": 2,
  "client_id": "c3f1a9",
  "bulk_url": "/bulk",
  "bulk_token": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "bulk_epoch": "bulk-example",
  "resume_token": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "odom_reference_id": "odom-example",
  "shared_frame_id": "shared-example",
  "time_sync": {
    "ts_client": 1234.567,
    "ts_server": 5678.901
  },
  "robot": {
    "display_name": "Unitree Go2",
    "body_bounds_m": [0.70, 0.50, 0.55],
    "footprint_m": [0.70, 0.50],
    "base_height_m": 0.33
  },
  "localization": { "providers": ["fiducial_marker", "vps"] },
  "capabilities": {
    "lidar": { "available": true, "reason": null },
    "navigation": {
      "available": true,
      "reason": null,
      "nav_goal": { "available": true, "reason": null },
      "nav_joystick": { "available": true, "reason": null },
      "nav_map": { "available": true, "reason": null }
    },
    "localization": { "available": true, "reason": null },
    "estop": { "available": true, "reason": null },
    "agent": { "available": false, "reason": "current blueprint has no dimOS agent" },
    "manipulation": { "available": false, "reason": "No arm" },
    "object_detection": { "available": false, "reason": "No detector" }
  }
}
```

| Field | Type | Notes |
|-------|------|-------|
| `protocol_version` | integer | Required collaboration protocol version; current value is `2`. |
| `client_id` | string | Server-assigned logical client identity; see connection recovery. |
| `bulk_url`, `bulk_token`, `bulk_epoch` | string | Required paired-bulk route, session credential and asset epoch. |
| `resume_token` | string | Required opaque token for bounded recovery to this backend. |
| `odom_reference_id` | string | Required identity of the current server odometry reference. |
| `shared_frame_id` | string | Required identity of the current shared map. |
| `time_sync.ts_client` | float | Echo of `hello_request.ts_client`. |
| `time_sync.ts_server` | float | Server time when `hello_request` arrived. |
| `robot.display_name` | string | For client UI. |
| `robot.body_bounds_m` | `[L, W, H]` | Axis-aligned envelope in robot body axes: length X, width Y, height Z. |
| `robot.footprint_m` | `[L, W]` | Ground footprint for nav UI. |
| `robot.base_height_m` | float | Height of the odometry pose origin above the ground, so a client can place a ground marker under a `pose`. |
| `capabilities.*.available` | bool | Feature gate for client UI. Keys are `lidar`, `navigation`, `localization`, `estop`, `agent`, `manipulation`, and `object_detection`; every key is required. |
| `capabilities.*.reason` | string \| null | Human-readable, non-null exactly when `available` is `false`. |
| `capabilities.navigation.nav_goal` | `{ available, reason }` | Advertises whether the client can send `nav_goal_request`. |
| `capabilities.navigation.nav_joystick` | `{ available, reason }` | Can send `nav_joystick_request`. Always present. |
| `capabilities.navigation.nav_map` | `{ available, reason }` | Can subscribe to the Go2 map independently of motion availability. Always present. |
| `localization.providers` | `("fiducial_marker" \| "vps")[]` | Required metadata with provider inventory in canonical order: fiducial marker, then VPS. An explicit empty array means unavailable; missing metadata is invalid. |
| `speech_transcription` | boolean (optional) | Server advertises streaming draft dictation when agent capability is available and the server has an OpenAI API key. Missing means unsupported. |
| `speech_transcription_reason` | string (optional) | At most 512 characters. Describes a missing server prerequisite. |

`navigation.available` describes motion availability. A recording may advertise
`nav_map.available: true` while motion is unavailable. Clients that
need a specific input check that nested key; Specs point-and-click checks
`nav_goal`. `capabilities.manipulation.available` is true only when the
native manipulation Spec is connected; an unavailable capability still has its key
and reason. Missing capability keys invalidate hello.
Go2 deployments do not load arm runtime dependencies.

`hello.server_info` is an optional object with optional string fields `robot_ip`,
`dimos_version`, and `armodule_version`. Versions describe installed packages in
ARModule's running process. The robot address comes from effective dimOS configuration;
replay/simulation is displayed as `Simulated`. Missing metadata means unavailable,
not disconnected. Clients ignore unknown fields.
The page's server address remains distinct from the robot address.

For this hello, open the advertised bulk route and send its matching credentials:

```json
{
  "type": "bulk_hello_request",
  "protocol_version": 2,
  "client_id": "c3f1a9",
  "token": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

The bulk server acknowledges the same asset epoch:

```json
{"type":"bulk_hello","protocol_version":2,"epoch":"bulk-example"}
```

Then use the latest `interaction_state.epoch` to acquire authority as shown above;
hello and bulk pairing alone grant no editing lease. Tokens here are illustrative.

ARModule keeps `ts_server - ts_client` as the per-connection offset. The client
may use the same pair for its own UI timing; localization does not require the
client to know server time.

ARModule advertises its configured localization inventory as
`hello.localization.providers`. Clients use this inventory for provider labels
(`Fiducial marker` and `VPS`), rather than inferring a provider from transient
capture geometry. Matching v2 peers require this metadata; an explicit empty array means no provider
is configured. Capture policy describes geometry, not provider identity.
`hello.capabilities.localization.available` is `false` (with `reason`) when no
provider is configured. `lidar`, `navigation`, and `estop` may also be
`available=false` with `reason` when the selected robot profile does not offer
them. `agent` is `available=false` with `reason` when the current blueprint
did not configure a dimOS agent. Capture geometry remains a `capture_policy` on
each `localization_observations_request`; it does not identify the provider inventory.

## Outbound messages (server → client)

### `hello`

Sent once per connection after `hello_request`. See handshake above.

### `state`

Merged runtime snapshot. Sent on connect, in response to `state_request`, and
whenever any field changes.

```json
{
  "type": "state",
  "server": {
    "connected_clients": 1
  },
  "lidar": {
    "enabled": true,
    "min_height_m": 0.1,
    "max_height_m": 1.5,
    "max_range_m": 5.0
  },
  "nav": {
    "state": "idle",
    "outcome": null
  },
  "agent": {
    "idle": true
  }
}
```

**`server.connected_clients`:** live WebSocket connections with a completed hello
handshake to this process.

Live Go2 sessions include the optional `robot_link` object in the initial snapshot
and on link transitions. `status` is `waiting` before first odometry, `online`
while odometry is current and the peer is connected, and `offline` otherwise.
A Go2 peer loss or stale odometry blocks new motion immediately. After one
second without fresh connected odometry, ARModule aborts current work with
a controlled stop. Repeated disconnect events never restart that interval.
Once feedback and motion admission recover, new commands need no Resume.
An explicit Emergency Stop bypasses the grace period and remains latched
across reconnection until the operator resumes with the current stop identity.
`source_generation` is a nonnegative integer that advances on retirement.
`motion_ready` is the server's motion admission fact, and `reason` is a string
when admission is inhibited or null when available. A client retains the last
pose for display while offline. While `robot_link` is present, apply a `pose` only
when the link is online and the pose's `source_generation` matches the link.
Replay and stationary sources may omit these fields.

**`nav.state`:** `"idle"` | `"following_path"` | `"resolved"`

ARModule derives this from dimOS `path` and `goal_reached`. dimOS also declares a
`recovery` phase on `navigation_state`, but that stream is never published; it is
not on the wire until it can actually be emitted.

**`nav.outcome`:** non-null exactly when `nav.state` is `"resolved"`:
`"succeeded"` | `"failed"`

Where the robot is going, use **`interaction_state.active_goal`** (route + terminal pose) and **`pose`**
(robot). `state.nav` reflects any active navigation — `nav_goal_request`, MCP
`set_goal`, or any other dimOS goal source:

- **`following_path`** while a non-empty planner path is active
- **`resolved`** when `goal_reached` fires (success or failure)
- **`idle`** otherwise

ARModule does not record who started navigation.

**`agent.idle`:** `true` when no dimOS agent is configured, before the first
agent turn, or when the dimOS `Agent` reports idle. `false` while the agent is
processing. Always present, same shape as `state.nav`.

### `agent_message`

Broadcast text from a textual `AIMessage` or a native navigation start acknowledgement.

```json
{
  "type": "agent_message",
  "text": "Heading to the kitchen."
}
```

| Field | Type | Notes |
|-------|------|-------|
| `text` | string | Non-blank assistant reply. ARModule forwards at most two sentences, 30 words and 240 characters. |

Human, tool, empty, and assistant messages that contain tool calls are not forwarded.
For an active headset prompt, ARModule can broadcast “Navigation started.” once
when native navigation confirms a matching active goal. This confirms goal admission.
The server suppresses a subsequent identical model reply for that turn.

### `agent_delivery`

Sent on control to the client that submitted `user_message_request`.

```json
{"type":"agent_delivery","status":"accepted"}
```

| Status | Meaning |
| --- | --- |
| `accepted` | The prompt was published to native dimOS `human_input`. |
| `queued` | The current turn's client has one pending prompt, which a later prompt by that client can replace. A fresh prompt may also be queued while a released takeover goal is cancelled and Agent input reopens. |
| `rejected` | The prompt could not be dispatched or queued, or the pending prompt was discarded. |

When the agent becomes idle, ARModule attempts to dispatch the pending prompt and
sends another delivery status. Delivery reports prompt admission. Agent replies are
broadcast separately as `agent_message`.

### `agent_skill`

A server `@skill` asked the connected AR clients to apply a visual. Broadcast.
Do not wait for ACK. Unknown `name` values are ignored on the host.

```json
{
  "type": "agent_skill",
  "name": "ar_place_marker",
  "args": {
    "id": "kitchen",
    "x": 1.0,
    "y": 0.0,
    "z": 0.0,
    "title": "Kitchen"
  }
}
```

| Field | Type | Notes |
|-------|------|-------|
| `name` | string | Skill name. Known names: `ar_place_marker`, `ar_remove_marker`. |
| `args` | object | Opaque JSON object. Known names with invalid args fail closed. |

`ar_place_marker` args are a required `id` (non-blank, max 64, trimmed), an
shared-map point (`x`, `y`, `z`), and an optional `title`. Omit
`title` or send `""` for an unlabeled marker. Same `id` upserts. The host
composes the point through `T_map_tracking` and instantiates the marker prefab.

`ar_remove_marker` args are `{ "id": "kitchen" }`. Unknown `id` is an error on
`ARModule`; the host destroys that prefab.

### `localization_observations_request`

ARModule → one client. Prompt to capture a camera batch and send
`localization_observations`. This is a server-to-client `*_request`: ARModule
needs the client to act.

After an unsuccessful scan, ARModule requests a replacement batch with this
same message (subject to retry backoff and the shared VPS query budget). Clients resume capture immediately;
the result timeout is only a fallback for a missing response.

```json
{
  "type": "localization_observations_request",
  "capture_id": "server-generated-generation",
  "capture_policy": "robot_los_required",
  "observation_count": 3,
  "result_timeout_s": 15
}
```

| Field | Type | Notes |
|-------|------|-------|
| `capture_id` | string | V2 server-generated capture generation, 1–128 characters. Echo in the matching `bulk_upload_begin`; it is scoped to this control connection. |
| `capture_policy` | string | `robot_los_required` \| `robot_los_preferred` \| `any_angle`. Geometric gate only — not a provider name. |
| `observation_count` | uint | Exact batch size. The client always sends this many frames. |
| `wait_timeout_s` | float | Required when `capture_policy` is `robot_los_preferred`. Omitted otherwise. |
| `result_timeout_s` | float | Required finite positive result deadline in seconds from batch submission. |

The default client frame spacing is 0.5 seconds. A fiducial episode requests
three observations and requires at least two agreeing marker detections after
quality and gravity-consistency filtering. The Specs wizard defers its initial
prompt until the wearer enters the localization step.

`robot_los_required`: wait until robot line-of-sight gates pass, then capture.
`robot_los_preferred`: wait for those gates until `wait_timeout_s`, then capture
anyway (including after timeout). `any_angle`: capture with no robot LOS gates.

Example with timeout:

```json
{
  "type": "localization_observations_request",
  "capture_id": "server-generated-generation",
  "capture_policy": "robot_los_preferred",
  "observation_count": 3,
  "result_timeout_s": 15,
  "wait_timeout_s": 3.0
}
```

The server assigns a fresh `capture_id` when each capture request is enqueued for
a particular control connection. The matching `bulk_upload_begin` must contain
that ID in addition to its upload ID and declared byte count. The server checks
the generation both before accepting the upload and after its final chunk, before
dispatching any observations. A new manual localization start invalidates the
previous generation before policy admission, so a delayed canceled upload cannot
attach to the replacement episode across the separate sockets. Reconnect creates
a new control identity; its previous capture IDs cannot be reused.

An upload begins on the bulk socket with
`{type:"bulk_upload_begin",kind:"localization",upload_id,total_bytes,capture_id}`.
A client can stop that upload with `{type:"bulk_upload_cancel",upload_id}`; the
server replies `bulk_upload_result` with that upload ID and `status:"cancelled"`.
Cancellation of an old upload ID cannot cancel a replacement upload. The same
capture generation may be reused for a replacement batch within the same prompt;
a new prompt, manual start, or disconnect invalidates it.

This envelope correlation changes neither LOCA bytes nor camera-pose acceptance,
frame spacing, nearest-pose fallback, capture geometry, or result timeouts. The
Python request type permits an omitted ID for internal construction; the v2
transport supplies one on every delivered capture request.

### `localization_result`

The client's tracking origin expressed in the shared map (`T_map_tracking`). Apply only a result matching the currently outstanding capture batch
in this connection and localization generation. A paused, reset, timed-out, or
superseded capture must not change the origin or complete a later episode.

```json
{
  "type": "localization_result",
  "alignment_id": "alignment-example",
  "shared_frame_id": "shared-example",
  "odom_reference_id": "odom-example",
  "tracking_reference_id": "tracking-example",
  "position": [1.2, -0.4, 0.0],
  "orientation": [0.0, 0.0, 0.38, 0.92],
  "confidence": 0.87,
  "ts": 1710000000.123
}
```

| Field | Notes |
|-------|-------|
| `confidence` | 0.0–1.0. |
| `ts` | Latest submitted capture timestamp converted to the server clock: `max(ts_capture) + hello.time_sync.ts_server - hello.time_sync.ts_client`. This identifies the submitted batch; it is not HTTP completion time. |

Sent only after a successful capture episode that started with
`localization_observations_request` (whether ARModule prompted on its own or a
client asked with `localization_start_request`). Never
unsolicited. A robot-map correction does not fabricate a new headset result.

ClientCore registers a batch before sending it and requires its capture-derived
`ts` (within 1 microsecond of float64 rounding), before the advertised result
deadline. Camera timestamps must increase between submissions in one connection;
retries need fresh frames. Unmatched results are ignored before origin updates
or subscriber delivery. The LOCA binary layout is unchanged; there is no ACK/seq.
Matching v2 servers must advertise `result_timeout_s`; clients reject its omission.

ARModule admits at most one episode per client and one global VPS workflow.
Localization never occupies a client's WebSocket read loop. The default server
budget is 12 seconds from admission, including CPU/HTTP queueing, authentication,
token refresh, and robot/headset queries; the advertised client timeout is the
configured budget plus 3 seconds. Cancellation retires delivery and aborts HTTP.
A miss or exception schedules a new capture after backoff/query admission;
images are never held through an admission wait. Polling does not depend on odometry.

With VPS enabled, robot correction and headset alignment are independent. Robot
correction becomes due after 0.75 m accumulated robot travel or 30° net
heading change. Headset map alignment refreshes after 10 m accumulated horizontal
headset travel, without a rotation trigger. Defaults are configurable in the launcher.
Capture-time baselines preserve movement during processing. Failed attempts do not
reset those baselines. Fiducial-only mode retains relative tracking alignment and
its geometric capture gate; it uses the same shared-map result as VPS.

### Unified map localization

Every deployment sends `localization_context` after hello, including tag-only
sessions:

```json
{"type":"localization_context","shared_frame_id":"shared-example","odom_reference_id":"odom-example","revision":0}
```

`revision` is a nonnegative integer; clients reject obsolete context revisions.
Optional `map_code` identifies provider metadata, not the shared frame identity.
Optional `reset: true` invalidates a retained alignment the server cannot resume.
Every accepted result has `alignment_id`, `shared_frame_id`, `odom_reference_id`
and `tracking_reference_id`, plus its pose, confidence and capture timestamp.
There are no provider-specific optional `map_alignment`/`map_transform` results or
`localization_map_transform` messages.

One-time VPS root adoption includes:

```json
{"type":"localization_context","shared_frame_id":"vps-shared-example","odom_reference_id":"odom-example","revision":1,"map_code":"provider-map","rebase":{"previous_shared_frame_id":"shared-example","position":[1,2,0],"orientation":[0,0,0,1]}}
```

The rebase maps old shared coordinates into the new shared frame. Connected clients
transform their retained tracking alignment and spatial presentation exactly once.
Leases, native action IDs and authority epochs survive; stale spatial queues and
asynchronous projections are invalidated. A disconnected client that missed adoption
must relocalize rather than restore an old-frame origin. Results are accepted only
for the current shared/odom/tracking references and outstanding capture batch.
Pending manipulation receipts retain native joint trajectories and action IDs;
their hydrated map poses and retained client targets receive the same rebase.
Late receipts from a retired frame retain native facts but omit obsolete map poses.

Coordinate-bearing requests carry `shared_frame_id` and are rejected before
admission when mismatched. Projected bulk begin records and spatial asset metadata
carry the frame identity captured with their payload; obsolete completed downloads
cannot be installed. Nonspatial requests do not acquire spatial metadata.

Clients report tracking after receiving the context; agent capability is not
required. There is no standing camera policy or additional camera-info message.

`localization_tracking` (client → server) contains `tracking_reference_id` (nonempty,
at most 128 characters), finite nonnegative cumulative `travel_m`, boolean `active`,
and optional `alignment_id` identifying a previously accepted headset map fix.
An active report may include both `tracking_position` (three finite coordinates in
the headset tracking frame, in metres) and `tracking_ts` (finite sample timestamp
in client time). Send the sample fields together and omit them when inactive.
Send once per second while active and immediately on activation, reference changes,
and accepted fixes. Travel is measured at 10 Hz in native headset tracking coordinates,
with a 5 cm displacement deadband. Visibility loss or a sampling gap over 0.5 seconds
starts a new travel segment without bridging the gap. A tracking-reference reset
starts a new identity and counter. Plain socket reconnect preserves them.
The server resumes only an issued fix matching shared frame, robot reference, tracking
reference, and a nondecreasing travel counter. Issued-fix storage retains active
alignments and a bounded pool for reconnects.

Map-mode capture requests add `episode_id` (opaque identity) and `purpose`:
`headset` requests one `any_angle` frame; `robot` requests a three-frame
`robot_los_preferred` tag batch with `wait_timeout_s` (default 3 seconds).
The default gate accepts estimated distances from 0.35 to 6 metres within
45 degrees of the camera's optical axis. The preferred gate controls when
capture begins. If it expires, the headset captures the same tag batch without a
geometry check. Once the batch starts, it runs to completion within the
collection deadline, even when the projected pose moves outside the gate.
Explicit re-localization requests a tag batch without a geometry check.

With marker-only localization and an accepted tag alignment, a fresh tracking
sample at a horizontal distance of at least 3 m from the robot arms an approach
correction. Re-entering within 2 m triggers an ungated three-frame tag batch. The
server uses the robot pose at the tracking sample time and requires a fresh sample
for each new batch. The window ends at the first successful fix or after three
total attempts. A miss or partial sighting can trigger a fresh batch after 0.5 seconds
within that limit. After three unsuccessful attempts, ordinary drift correction
resumes. Returning to at least 3 m rearms the approach.

Without an accepted alignment, setup tries VPS first. Two unsuccessful actual robot
or headset VPS queries allow a marker attempt. Unavailable runtime camera/pose data,
capture failure, or cloud admission wait allows an immediate
a three-frame tag fallback even without an existing map anchor. That tag result is
the same shared-map `localization_result` as every other provider; its internal
source remains tag and it must not be represented as an independent VPS registration. With no client
origin the geometric gate cannot be computed, so the fallback captures directly.
Accepted relative tag alignment retains capture-time headset/robot travel and
heading baselines for subsequent tag-first correction. Failed corrections preserve
the accepted origin. A later successful VPS workflow can supply an independent map
alignment. Tracking-reference or robot-source changes retire the relative baseline.
VPS configuration still requires its map code and robot-camera extrinsic at startup;
this fallback does not make missing configured `T_base_camera_optical` valid.

`localization_capture_progress` (client → server) contains `episode_id`, `phase`
(`waiting`, `capturing`, `submitted`, or `unavailable`), and nonnegative `travel_m`.
`submitted` also requires `capture_ts`: the newest batch timestamp in client time.
Send this JSON context on control before submitting the LOCA batch through the
bulk upload exchange. LOCA is the inner payload, carried in ARB2 chunks. The
server correlates its converted timestamp to the batch within one microsecond;
stale or superseded episode progress is ignored. The binary layout is unchanged.

Headset alignment is represented by `T_map_tracking`. A tag-only measurement
can correct robot placement relative to the observing headset. A tag measurement
from an independently aligned headset can also establish a shared robot anchor.
A headset-only VPS measurement corrects headset placement. Failed corrections
preserve the accepted estimate. A valid robot or headset VPS result can apply
from a single query regardless of the size of the correction.

The control stream fences robot poses and localization results with
`frame_revision`, matching the current `localization_context.revision`. LiDAR
bulk headers carry the same revision. On a frame change the server can send an
absolute `alignment_projections` entry for each accepted or pending alignment of
that client. The client applies the entry matching its current alignment ID and
retires old projected data. `preserve_episode_id` on a verified same-odometry
rebase keeps the exact capture submission open for its matching result.

A completed robot capture can include `base_sighting` on its episode-specific
`localization_status` when it yields a valid rigid tag measurement without a
shared alignment. The field is private to the submitting client. It contains
`position` and `orientation` in the headset tracking frame,
`tracking_reference_id`, and `ts` in the server clock domain for the individual
image that produced the sighting. The outer `ts` still identifies the capture
batch. The sighting describes the base at exposure time and carries no shared
map or motion authority.

`localization_status` contains the current `shared_frame_id`, `odom_reference_id`,
optional provider `map_code`, `scope` (`robot` or
`headset`), `status` (`succeeded`, `failed`, `deferred`), and `reason`.
Capture-related status includes `episode_id` and, after submission, its server-clock
capture `ts`; optional nonnegative `retry_after_s` describes an admission wait.
Clients ignore stale capture status and retire matching submission deadlines.
`reason:"vps_failed_using_marker"` without an episode ID announces the marker
fallback in the current context. Initial query failures reset with the tracking
reference or an accepted alignment. Transient capture and processing failures
retry automatically. Manual tag detection and initial tag-only localization have
a 0.5-second cooldown on a miss. Cloud admission and pose availability may
delay the next request further. A partial tag sighting can trigger one ungated
follow-up after 0.5 seconds. Normal aligned misses retry after two seconds.
Robot-only status can arrive without a capture identity.

Every robot/headset camera-query HTTP POST shares a limit of three dispatches per
rolling 30 seconds. Authentication is excluded; a repeated query after token refresh
counts again. Reserve at dispatch after local frame validation; dispatched failures
and cancellation consume admission. One cloud task runs at a time, with fair turns
between shared robot work and headset captures. A collecting headset owns its next
cloud turn. Failed cloud attempts retry after two seconds, subject to admission, without
a retry-count ceiling. Images are recaptured after waits; tags remain available
while cloud queries are rate-limited.

`localization_status` carries the current shared and odometry identities in every
mode. Provider `map_code` is optional metadata. Robot-scoped `deferred` reasons
`robot_pose_unavailable` and `robot_pose_available` may omit `episode_id`. Clients
reject stale shared/odom references. Live telemetry state is independent of
headset capture. A missing pose at the capture timestamp defers only that capture
with the episode-scoped reason `capture_pose_unavailable`.
Unavailable camera/pose data and cloud admission waits are not unsuccessful VPS
queries and must not announce that VPS failed. Initial setup still tries two actual
unsuccessful VPS queries before tag fallback, then alternates tag and VPS attempts.

### `pose`

Robot body pose in shared `map`, at high rate.

```json
{
  "type": "pose",
  "position": [0.0, 0.0, 0.0],
  "orientation": [0.0, 0.0, 0.0, 1.0],
  "ts": 1710000000.123
}
```

| Field | Notes |
|-------|-------|
| `ts` | Producer odometry timestamp (`PoseStamped.ts`), seconds. Current Go2 WebRTC stamps producer receipt time in the synchronized host clock; this is not a hardware capture timestamp. |

The pose uses the shared-map projection of the native odometry sample. Optional
fields may be added later (`speed_mps`, `yaw_rate_rad_s`); clients ignore unknown keys.

### Navigation routes in `interaction_state`

The revisioned `interaction_state.active_goal` contains the terminal pose in shared
`map` and a `route_ref` when bulk route records are available. The following example
shows assembled route data.

```json
{
  "pose": [1.0, 1.0, 0.0, 0.785],
  "path_poses": [[0.0, 0.0, 0.0, 0.785], [0.5, 0.5, 0.0, 0.785], [1.0, 1.0, 0.0, 0.785]],
  "ts": 1710000000.123
}
```

| Field | Notes |
|-------|-------|
| `pose` | Terminal pose in shared `map` as `[x, y, z, yaw]` radians — maps to the last
  `PoseStamped` on dimOS `path`, projected rigidly into shared map. This duplicates the last `path_poses` entry; clients should treat
  `pose` as authoritative for the target. |
| `path_poses` | Route polyline as `[x, y, z, yaw]` waypoints — maps to `Path.poses`.
  Same units and rounding as `pose`. Yaw comes from each dimOS path pose
  (approach direction along the segment). Wire values are rounded to 3 decimal
  places on position and 4 on yaw (~1 mm, ~0.006°). |
| `ts` | dimOS `Path.ts` (same clock family as `pose.ts` / `ts_odom`). |

An empty native path clears the route geometry and omits the terminal `pose`.
When navigation finishes or cancellation is accepted, `active_goal` becomes `null`.

```json
{
  "path_poses": [],
  "ts": 1710000000.123
}
```

### `lidar` (binary)

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 | FourCC `0x4C444152` (`"LDAR"`) |
| 4 | 8 | `ts` float64, dimOS `PointCloud2.ts` |
| 12 | 4 | `point_count` uint32 |
| 16 | `point_count * 12` | Points: `[x, y, z]` float32 triplets in shared `map` |

Points are pre-filtered on ARModule by height, physical range and subsampling
toward the robot, then projected rigidly into the shared map. Physical distances
remain metric; clients do not rescale coordinates or sensor ranges. The bulk
envelope carries the shared frame identity captured with this point payload.

### `navigation_map` (bulk binary)

Open the map with control message
`{type:"navigation_map_request",subscription_id,sequence,enabled:true,radius_m,center?}`.
The subscription ID is connection-scoped. A nonnegative increasing sequence
orders viewport updates. Provide a radius in metres from 0.5 to 20. Omit center to follow the robot, or supply native
odometry XY in metres to pan. Send `enabled:false` with the same subscription
ID and a later sequence to close the viewport.

The `bulk_binary_begin` envelope uses `kind:"navigation_map"` with standard
`epoch`, `id` and `total_bytes`. It carries `subscription_id`, `sequence`
(viewport sequence), `snapshot_sequence`, `odom_reference_id`,
`source_generation`, `shared_frame_id`, `map_odom_rotation` (unit quaternion
`[x,y,z,w]` rotating native odometry into the shared map frame), dimensions (`width`, `height`), metres-per-cell
`resolution`, `origin:[x,y]`, `robot:[x,y,yaw]`, `target:[x,y,yaw] | null`,
`height_count`, `route_count`, `grid_id` (64 lowercase hex characters) and
`grid_included` (boolean). Positions are in native odometry metres, and yaw is
in radians. Target yaw comes from the native path endpoint or the accepted goal before a path arrives. Standard ARB2 chunks carry these concatenated bytes:

1. When `grid_included` is true, `width * height` signed 8-bit costs in row-major order with X increasing
   within a row and Y increasing between rows. The origin is the lower corner
   of cell (0, 0). Cost `-1` is unknown, `0` is free and `1..100` are graded costs.
2. `height_count` little-endian float32 `[x,y,z]` samples.
3. `route_count` little-endian float32 `[x1,y1,x2,y2]` route segments.

Dimensions are at most 240 cells each. Height and route counts are at most
128 and 256, respectively. The payload is at most 64 KiB and the server
tracks one replaceable pending map snapshot per subscriber. A changed
subscription, source, or older snapshot sequence retires the old sample.

After accepting a full grid, the client sends
`{type:"navigation_map_grid_ack",subscription_id,grid_id}` on the bulk lane.
The server sends the full grid until that identity is acknowledged. Subsequent
frames with the same grid identity omit the cell bytes and reuse the client's
cached immutable grid; their dynamic heights and route remain complete snapshots.
The identity covers native frame, source generation, grid geometry and cell bytes.
Changing a grid or subscription, reconnecting, or receiving no valid acknowledgement
requires a full grid again. Empty dynamic frames use a zero-byte payload.

A live map goal uses the standard `interaction_request` acquire and confirm
exchange. Acquire `navigation_planning` with `source_id:"navigation-map"`,
omitting the shared pose. With that lease, send `confirm` with normal epoch,
lease and sequence fields plus `map_target:{position:[x,y],odom_reference_id,
source_generation}` instead of a shared pose. This applies the normal native
planner, capability and motion admission checks. A replay map supplies
presentation data only.

## Inbound messages (client → server)

Inbound messages do not carry `robot_id`.

### `localization_start_request`

```json
{
  "type": "localization_start_request"
}
```

Client-initiated capture. No payload. ARModule responds with
`localization_observations_request` using the same capture policy as a
server-initiated prompt. The client then sends `localization_observations` as
usual.

If neither a result nor a replacement batch request arrives before the client's
deadline, it asks for another episode. ARModule may withhold the prompt until a
query budget permits and send `localization_observations_request` later, so clients back off
between attempts rather than assuming a prompt per request.

### `localization_observations` (binary)

Submits one or more camera observations after `localization_observations_request`.

Multiple observations in one request let a provider fuse viewpoints, which
matters when a single frame is ambiguous. A client may send one.

Header:

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 | FourCC `0x4C4F4341` (`"LOCA"`) |
| 4 | 2 | `observation_count` uint16, at least 1 |

Then `observation_count` records, each. Offsets include `record_len`. After
that field (`record_start` in `protocol.py`) the reserved word is at +16 and
camera position at +20.

| Offset | Size | Field |
|--------|------|-------|
| 0 | 4 | `record_len` uint32, byte count after this field |
| 4 | 8 | `ts_capture` float64, `ts_client` at exposure |
| 12 | 4 | `jpeg_len` uint32 |
| 16 | 4 | `intrinsics_len` uint32 |
| 20 | 4 | reserved uint32, must be 0 |
| 24 | 12 | Camera position, float32 × 3 |
| 36 | 16 | Camera orientation, float32 × 4, scalar-last |
| 52 | `jpeg_len` | JPEG bytes |
| 52 + `jpeg_len` | `intrinsics_len` | Intrinsics, JSON UTF-8 |

`record_len` lets a reader skip a record it cannot parse.

**Intrinsics JSON**, for the frame in this record:

```json
{
  "fx": 640.0,
  "fy": 640.0,
  "cx": 320.0,
  "cy": 240.0,
  "width": 640,
  "height": 480,
  "distortion_model": "none",
  "distortion": []
}
```

`distortion_model` is one of `"none"`, `"plumb_bob"` or `"equidistant"`.
`distortion` is the coefficient array for that model (empty for `"none"`).
`width` and `height` must match the decoded JPEG dimensions; ARModule rejects a
record whose calibration describes a different image size.
ARModule undistorts to pinhole when a provider needs it (VPS always; fiducial marker
handles fisheye corners internally via dimOS).

**Camera pose** is the **camera optical frame** (X right, Y down, Z along the
view direction) expressed in the caller's own tracking frame. That frame must be
right-handed, gravity-aligned Z-up and metric — the same convention as dimOS
`odom`. A left-handed client converts its camera pose on the way in and
converts `localization_result.position` and `localization_result.orientation`
back on the way out.

**`ts_capture` is required and must be the exposure time in `ts_client`**,
not the time the message was assembled. ARModule converts it to `ts_server`
using the per-connection offset from `hello` before pose lookup. A localization
round trip can take seconds; pairing uses shutter time, not send time.

Response: `localization_result` after a successful episode, or another
`localization_observations_request` after a failed scan (subject to query admission).

### `nav_goal_request`

```json
{
  "type": "nav_goal_request",
  "shared_frame_id": "shared-example",
  "epoch": "interaction-example",
  "lease_id": "lease-from-grant",
  "sequence": 1,
  "position": [1.0, 2.0, 0.0],
  "orientation": [0.0, 0.0, 0.0, 1.0]
}
```

Goal in shared `map`. **`position` and `orientation` are both required** — same fields
as `pose`. Send them in the same coordinates you receive `pose` in; ARModule
inverts the shared-to-native rigid transform on ingress and submits through the native navigation
RPC admission service, retaining the current authority epoch and revision.

Gated on `hello.capabilities.navigation.nav_goal`.

Active routes arrive in `interaction_state.active_goal` with bulk route references.

### `nav_joystick_request`

```json
{
  "type": "nav_joystick_request",
  "epoch": "interaction-example",
  "lease_id": "lease-from-grant",
  "sequence": 1,
  "linear": [0.4, 0.0, 0.0],
  "angular": [0.0, 0.0, 0.3]
}
```

Direct drive in m/s and rad/s, not a raw `[-1, 1]` stick deflection. Client
command (`*_request`), same naming as `nav_goal_request`. ARModule publishes on
dimOS `tele_cmd_vel: Out[Twist]`; `MovementManager` muxes with planner
`nav_cmd_vel`. Body-relative physical velocity; no world-position transform applies.

| Field | Type | Notes |
|-------|------|-------|
| `linear` | `[x, y, z]` | Required. Finite m/s. `z` must be `0`. Boolean values are rejected. |
| `angular` | `[x, y, z]` | Required. Finite rad/s. `x` and `y` must be `0`. Boolean values are rejected. |
| `duration` | float | Optional. Seconds to republish this twist. Omit or `0` publishes once. `0 < duration <= 2.0` holds at 10 Hz on ARModule, then a release-edge zero. Negative, boolean, non-finite, or above `2.0` is rejected, not clamped. |

A new `nav_joystick_request` replaces any in-flight duration. Zero twist is the
release edge. `estop_request`, owner disconnect, interaction release, and lease expiry cancel a hold. Callers
that omit `duration` must keep sending if drive should continue
(`cmd_vel_timeout` is 0.2 s). Gated on `hello.capabilities.navigation.nav_joystick`.

With a hold:

```json
{
  "type": "nav_joystick_request",
  "epoch": "interaction-example",
  "lease_id": "lease-from-grant",
  "sequence": 1,
  "linear": [0.4, 0.0, 0.0],
  "angular": [0.0, 0.0, 0.3],
  "duration": 0.5
}
```

### `estop_request`

```json
{
  "type": "estop_request"
}
```

Emergency stop — halts motion immediately. There is no payload.

All robot types publish canonical `state.safety` facts:
`{stopped: boolean, can_resume: boolean, stop_id?: string}`. A stopped operation
includes an opaque `stop_id`; every explicit Stop creates a new identity.
Capabilities alone do not imply that operation is stopped or safe to resume.
Both main menus and the arm menu use these facts for Resume operation.

### `resume_operation_request`

```json
{
  "type": "resume_operation_request",
  "epoch": "current-interaction-epoch",
  "stop_id": "current-stop-identity"
}
```

Resume requires the current interaction epoch and stop identity, no editing
owner or pending mode transition, and `can_resume: true`. Manipulation additionally
requires fresh native feedback, confirmed stop and recovered protection. The
server keeps Resume unavailable while native reset is pending; a delayed result
cannot release a newer Stop. Mobile navigation releases its AR admission latch.
Resume never replays a draft, prior goal, following token or execution; a new
authorized action is required. Clients with no safety facts must not infer
Resume eligibility.

ARModule also stops the robot on its own when the last client disconnects, so
losing the headset cannot leave the robot walking. This ordinary controlled Stop
does not create the explicit Emergency Stop latch. Observer disconnects cannot
cancel another owner's manipulation, and late owner retirement is generation
fenced. A failure to confirm controlled cancellation retains the native stopped
or uncertain guard. This guard blocks new motion without creating an operator stop identity.

The two Go2 AR blueprints use `ARReplanningAStarPlanner`, a subclass of the
installed native planner. Its `ARGlobalPlanner` uses the repository's
[clearance-weighted grid search](../docs/armodule.md#go2-route-planning-and-customization).
The private dimOS `ar_navigation_status` topic
captures the immutable submitted goal timestamp and accepted/succeeded/failed
phase under the native planner lock. ARModule ignores uncorrelated native Bool
terminal messages after an AR goal has been issued. A delayed old-goal terminal
therefore cannot clear a newer shared goal. Native stop also installs a timestamp
tombstone under that lock: a queued goal created before the stop cannot restart
motion, and a later explicit goal can resume it. This changes no WebSocket message.
Native dimOS still owns route smoothing, local obstacle avoidance, arrival detection
and cancellation. The adapter cannot guarantee that an upstream monitoring
thread never makes an incorrect decision from its own stale internal samples.
Hardware validation remains necessary for that backend behavior.

### `lidar_settings_request`

```json
{
  "type": "lidar_settings_request",
  "enabled": true,
  "min_height_m": 0.1,
  "max_height_m": 1.5,
  "max_range_m": 5.0
}
```

| Field | Type | Notes |
|-------|------|-------|
| `enabled` | bool | Required. `false` stops `lidar` frames entirely. |
| `min_height_m` | float | Required. Lower bound of the height band, in native odometry Z (before shared-map projection). |
| `max_height_m` | float | Required. Upper bound of the height band. |
| `max_range_m` | float | Required. Horizontal radius around the robot to keep. |

There is no mode enum on the wire. Off / obstacles / full are client presets of
the same four fields.

All four fields are required on every `lidar_settings_request`. A non-finite or inverted band
(`min_height_m` above `max_height_m`) is an error and is rejected, not silently
clamped.

LiDAR settings belong to the requesting connection. `state.lidar` reflects that
connection's settings; changing presets or disabling LiDAR does not affect other
clients. ARModule downsamples a cloud once, groups identical subscriptions, and
sends each filtered binary payload only to its subscribing connections. A new
connection starts with LiDAR disabled.

### `manipulation_request` (optional)

Arm deployments expose `hello.capabilities.manipulation.available=true`.
Every request contains `request_id`, `action`, `group_id`, and the current
interaction `epoch`. Planning, execution, and gripper commands also contain the
canonical `target_revision`. Following commands carry the owning `lease_id`.

```json
{
  "type": "manipulation_request",
  "shared_frame_id": "shared-example",
  "request_id": "plan-42",
  "action": "plan",
  "group_id": "arm",
  "epoch": "robot-interaction-reference",
  "target_revision": 12,
  "position": [0.4, 0.0, 0.3],
  "orientation": [0.0, 0.0, 0.0, 1.0],
  "speed_scale": 0.2,
  "final_gripper": 0.5
}
```

| Action | Additional fields | Behavior |
|---|---|---|
| `evaluate` | `position`, `orientation` | Nonmoving advisory feasibility for the owning client's local sample; see [independent advisory IK](#independent-advisory-ik-and-manual-failed-target-release). |
| `plan` | Pose, optional `speed_scale` and `final_gripper` | Return a checked plan bound to the canonical target revision. |
| `execute` | `plan_id` | Execute the still-current checked plan. |
| `acquire` | Owning following lease | Request the native following `token`. |
| `update` | `token`, increasing `sequence`, `ts`, pose, optional `speed_scale` | Refresh native following while the robot-wide lease remains valid. |
| `release` | `token` | Explicit native following cancellation. Ordinary hand release uses only `interaction_request.release` to start server finishing. |
| `gripper` | `value` | Apply the replicated target's gripper setting. |
| `cancel` | None | Cancel the current arm operation. |
| `resume` | None | Resume only after native stop confirmation and valid authority. |
| `reset_joints`, `prepare_shutdown` | Optional `speed_scale` | Native reset or parking; shutdown reports explicit `quiescent`. |

Poses are shared-map metres and unit XYZW quaternions. Speed is in `(0,1]`;
gripper values are in `[0,1]`. Plan/following poses and speed, plan final
gripper, and discrete gripper values are taken from the matching server target;
client echoes cannot change the geometry labeled with that revision. A gripper
setting must first be accepted into the replicated target.

Nonmoving `evaluate` requests may use the owning client's latest local sample
without a per-sample canonical acknowledgement; see
[independent advisory IK](#independent-advisory-ik-and-manual-failed-target-release).
Full Plan and Execute still require the exact canonical target revision.

`manipulation_result` includes `request_id`, `action`, `group_id`, `status`, and
optional `code`/`message` plus action-specific fields. A `planned` result includes
`plan_id`, `target_revision`, `joint_names`, `trajectory` (time/positions), and
`duration`. The checked plan is robot-owned and replayed to late joiners. Editing
release preserves a plan for an unchanged target; changing target settings
retires it. Native execution remains robot-owned after editing release. Losing the last
client triggers controlled cancellation. An observer leaving cannot cancel
another client's work.

`manipulation_state` is a compact native snapshot, normally sent at 10 Hz and
replayed on connection. Model and checked trajectory data travel by revision on
the bulk lane and are reconstructed by ClientCore. Available snapshots include the model descriptor,
`root_pose`, planning `groups`, measured group `observations`, `execution`,
`operation_id`, `plan`, `following`, `owner`, `stopped`, and `stop_confirmed`.
The optional `following_tail` summary is independent of editing ownership and
does not set `motion_busy`; a new grab supersedes it. An unavailable snapshot contains `available=false` and a message. Accepted,
executing, uncertain, or faulted native motion blocks new robot interaction and
mode changes through `interaction_state.motion_busy`. A transport failure after
a motion command is uncertain; only positive native stop confirmation clears
that uncertainty. Emergency Stop remains available to every client.

ARModule injects a private native RPC envelope with epoch, monotonic deadline,
authority revision, lease, and target revision. The native process rejects retired
or expired envelopes. Emergency Stop installs its revision tombstone atomically
with the native stop latch, preventing delayed old resume commands from undoing
it. These private fields are not client-controlled WebSocket authority.

### `state_request`

```json
{
  "type": "state_request"
}
```

Response: `state`.

### `user_message_request`

```json
{
  "type": "user_message_request",
  "text": "go to the kitchen"
}
```

| Field | Type | Notes |
|-------|------|-------|
| `text` | string | Required. Non-blank after trim. Max 4000 characters. No audio. |

Client command (`*_request`). ARModule publishes the string on dimOS
`human_input: Out[str]` when `hello.capabilities.agent` is available and the
stream is wired, subject to runtime admission. The conversation is process-global.
See `agent_delivery` for the submitting client's status.

### Passive multiplayer presence

Optional `presence: true` in `hello_request` opts in; `hello.presence: true`
confirms support. Missing flags mean disabled. Presence never acquires interaction
leases and is independent of robot capabilities. Only opted-in sockets receive it.

`client_presence` carries `shared_frame_id`, `odom_reference_id`, `pointers` (at most two),
and `panel` (null when closed). Each pointer has a stable `id` (0 left, 1 right or
editor pointer), `start`, `control`, `end` (quadratic beam points in shared-map metres),
`opacity` in [0,1], and a `cursor` visibility boolean. The optional panel contains
`position`, scalar-last nonzero `orientation`, `width`, and `height` in metres.
It describes the runtime main-menu background only, with no UI contents or events.
All numbers must be finite; positions are bounded to ±1e6 m and panel dimensions
to [0.001,10] m. Context identifiers are nonempty strings of at most 128 characters.
The server binds identity to the sending connection and rejects mismatched context.

`presence_state` carries the same context and a complete `clients` array (at most
16). Each entry contains server-assigned `client_id`, `age_s` (server receive age),
`pointers`, and `panel`. The recipient's own entry is omitted. Missing entries and
missing pointer slots mean hidden. Disconnect/replacement retires cues immediately;
a resumed transport must publish new cues. Cues expire after 2 s without refresh.

Send at most 5 Hz, round spatial measurements to millimetres, suppress unchanged
updates, refresh visible stationary cues at 1 Hz, and send one clear on hiding.
Receivers interpolate over 200 ms without extrapolating, and use source age rather
than aggregate refresh time for expiry. Server ingress and snapshot rates are
capped at 5 Hz; additional recipient traffic is capped at 16 KiB/s. Complete
snapshots coalesce latest-wins and may update more slowly under congestion.
Remote cues are passive and never participate in input targeting.

### `client_pose`

Wearer camera-optical pose in shared `map`. Telemetry, not a request. Latest-wins
on `ARModule`. Freshness is server receive time (2 s), not inbound `ts`.

```json
{
  "type": "client_pose",
  "shared_frame_id": "shared-example",
  "position": [1.2, -0.4, 1.6],
  "orientation": [0.0, 0.0, 0.38, 0.92],
  "ts": 12.5
}
```

| Field | Notes |
|-------|-------|
| `position` | Shared-map metres, dimOS Z-up. Same fields as outbound robot `pose`. |
| `orientation` | Scalar-last quaternion. Zero quaternion is rejected. |
| `ts` | Lens `getTime()` at capture (seconds since start). Metadata only. |

Send only when the session is ready, `hello.capabilities.agent` is available,
and `T_map_tracking` exists. Typical rate is 10 Hz. Last client disconnect
clears the server buffer. `ar_get_client_pose` reads this buffer; missing or
stale returns `No client pose`.

## Message inventory

| Lane | Direction | Messages |
| --- | --- | --- |
| Control | Client → server | `hello_request`, `state_request`, `interaction_request`, `manipulation_request`, `navigation_map_request`, `nav_goal_request`, `nav_joystick_request`, `estop_request`, `resume_operation_request`, `lidar_settings_request`, `user_message_request`, `client_pose`, `client_presence`, `client_error`, `localization_start_request`, `localization_tracking`, `localization_capture_progress` |
| Control | Server → client | `hello`, `state`, `interaction_state`, `interaction_result`, `manipulation_state`, `manipulation_result`, `pose`, `agent_delivery`, `agent_message`, `agent_skill`, `presence_state`, `localization_observations_request`, `localization_context`, `localization_result`, `localization_status`, `speech_transcription_result` |
| Bulk | Client → server | `bulk_hello_request`, `bulk_get`, `navigation_map_grid_ack`, `bulk_upload_begin`, `bulk_upload_cancel`, `agent_audio_request`, `agent_audio_cancel`, `speech_start`, `speech_commit`, `speech_cancel`, ARB2 upload chunks, ARV1 microphone frames |
| Bulk | Server → client | `bulk_hello`, `bulk_record`, `bulk_error`, `bulk_upload_ready`, `bulk_upload_ack`, `bulk_upload_result`, `bulk_binary_begin`, ARB2 LiDAR, navigation map and agent audio chunks |

### Agent reply audio

Request a spoken reading on the paired bulk socket with the exact text of the latest
`agent_message`.

```json
{"type":"agent_audio_request","request_id":1,"text":"Heading to the kitchen."}
```

`request_id` is an integer from 1 through 2³¹ inclusive. `text` must be valid UTF-8,
non-blank and 1–240 characters. Invalid requests can close bulk with code 1008.
A newer request supersedes pending audio on that socket. The server shares one
synthesis result per reply across clients. It releases audio only after the provider
completes the response and the audio transcript matches the reply after Unicode NFC
and whitespace normalization. If a reused provider connection drops, synthesis can
retry once on a fresh connection within the same deadline.

The server sends `bulk_binary_begin` with `kind:"agent_audio"`, the current bulk
`epoch`, a uint32 transfer `id`, the original `request_id` and `total_bytes`.
Audio is raw mono signed 16-bit little-endian PCM at 24,000 Hz. The byte count must
be even and at most 720,000 bytes (15 seconds). Each binary WebSocket frame starts
with the 12-byte ARB2 header: four ASCII bytes `ARB2`, the uint32 transfer ID and
a uint32 byte offset, both little-endian. Payload offsets advance from zero with no
gaps or overlaps. The frame including the header is at most 16,384 bytes.
A zero-byte begin for the matching request signals unavailable audio or aborts
a stale transfer. Display the text reply even when audio is unavailable.

On interruption or timeout, send `{"type":"agent_audio_cancel","request_id":1}`
on the paired bulk socket and discard any buffered audio for that request.
The server stops sending queued chunks for the matching request on that socket
and sends no acknowledgement. A stale ID has no effect, and cancellation leaves
the shared synthesis available to other peers. Ignore chunks already in flight.

### Streaming speech input

When `hello.speech_transcription` is true, use the paired bulk socket to open one
stream with `{"type":"speech_start","request_id":"draft-1"}`. The ID is a non-blank
string of 1–128 characters. The server admits one stream per bulk socket and at
most four across clients. Starting again with the same active ID is ignored.

Wait for `ready` on control before sending audio. Each binary frame contains four
ASCII bytes `ARV1` followed immediately by raw mono signed 16-bit little-endian
PCM at 24,000 Hz. The frame must be even-length and 6–16,384 bytes including the
header. The audio belongs to the ready stream on that socket and shares no
localization upload slot. Malformed frames can close bulk with code 1008.

Send `{"type":"speech_commit","request_id":"draft-1"}` to commit the audio since
the previous commit. An empty commit is ignored. The stream stays open for more
audio and commits under the same ID. Cancel with
`{"type":"speech_cancel","request_id":"draft-1"}`. Cancellation and disconnect
retire the stream. Ignore results for inactive request IDs.

The server sends `speech_transcription_result` on control with the same
`request_id` and one of these statuses.

| Status | Payload and meaning |
| --- | --- |
| `ready` | Empty `text`. The stream can accept microphone frames. |
| `partial` | Cumulative `text` for the current segment, up to 2,000 characters. Replace the interim text with each update. |
| `completed` | Final `text` for one committed segment, up to 2,000 characters. Replace the interim text and retain the finalized segment. An empty string discards an unrecognized, failed or overlong segment without ending capture. Results follow commit order except that a standalone STOP token is forwarded immediately as a partial and fences earlier outstanding commands. |
| `rejected` | `message` describes an admission or stream failure. |

Transcription itself never moves the robot. In Agent mode with no selection,
release commits a draft and only Send issues a `user_message_request`. With a
selected robot, one second of silence commits a turn. The client sends each
completed turn as a `user_message_request` automatically and keeps capturing
during replies. A recognized standalone “stop” in a partial or final transcript
requests emergency stop immediately and discards the turn. No transcript is
available if the microphone, network or speech provider is unavailable.
Clients cancel a congested stream or a stream whose oldest outstanding commit
has waited ten seconds and discard late commands. While the robot is selected,
transient capture failures retry after 0.5, 1 and 2 seconds. A nonempty final
transcript resets that retry counter. Permission failures and exhausted automatic
retries require manual microphone retry. An interrupted manual turn restores the
draft from before that recording on STOP.

## Localization qualification and coordinate correction

The VPS REST frame conversion and robot/headset composition use the normalized
right-handed Z-up VPS map frame. dimOS's optional premap frame is independent;
a transform named `world -> map` is not automatically a VPS registration. ARModule
no longer polls and relabels that transform as an odom/VPS anchor.

Robot odometry is indexed by producer time in the server clock domain. Go2 WebRTC
currently stamps odometry, decoded video, and voxel-map packets at receipt, so these
are **not hardware exposure timestamps**. Known Go2 replay streams instead use one
shared recorded-to-server epoch, bound once from the first odometry arrival; later
arrival delay never changes that offset. Live boot-time/unknown clocks are not
silently rebased. Moving robot capture requires an exact odometry timestamp match
or surrounding pose samples no more than 200 ms apart. Wait at most 200 ms for the
following sample, then reject missing brackets rather than extrapolating or using
the latest pose. Translation is interpolated linearly and orientation with
shortest-path SLERP. There is no stillness, linear-speed, or angular-speed gate.
Encoding runs off-loop. A robot image must be ≤2 seconds old at actual HTTP query
admission, including after authentication; normal HTTP latency does not reapply
this image-age limit after the query. Higher odometry cadence reduces interpolation
error but cannot remove unknown camera/odometry receipt-time skew.
Live AprilTag localization requires a robot pose within 0.25 seconds and does not
substitute the origin when odometry is missing. Offline replay explicitly permits
its final retained robot pose for captures newer than the complete history, so
marker registration can continue after playback ends. This exception preserves
the retained pose's original timestamp and metric coordinates; empty history,
prehistory and internal gaps remain invalid. VPS and live-robot freshness rules
are unchanged.

Accepted map alignment retains capture-time robot travel, heading, source generation,
and immutable transform snapshots. Its lifetime is separate from image admission
freshness: crossing a motion threshold makes another correction due, without
invalidating the last accepted alignment or discarding a valid response solely
because the robot moved during HTTP processing. Older corrections cannot supersede
newer ones. Composed confidence is the minimum of robot/headset confidence, a
conservative quality score rather than a calibrated probability.

`armodule.localization` exposes `travel_threshold_m` (0.75),
`heading_threshold_deg` (30), `marker_preference_s` (3), and
`headset_travel_threshold_m` (10). Distances must be finite and positive, angle is
in (0, 180], and preference is finite and nonnegative. Changes apply at restart.
`episode_timeout_s` defaults to 12.
A robot clock/frame reset retires pending work and connections; AR navigation
requires restarting dimOS mapping with a fresh map.

See [coordinate conventions](#coordinate-conventions) for the metric frame definitions and [WebXR calibration](../clients/webxr/CALIBRATION.md) for headset camera setup.

## Manipulation details

The [request inventory](#manipulation_request-optional) and
[motion lifecycle](#motion-ownership-and-completion) define admission and ownership.
Manipulation capability is independent of navigation, localization, LiDAR and agent
availability. Model/trajectory bulk records reconstruct the domain snapshots;
base `pose` and measured arm feedback remain distinct.

Available observations carry named measured joints, original `measured_at`, tool
pose and optional measured gripper. Model descriptors carry root/link/joint topology,
origins, axes, bounds, mimic relationships and visual identity. Root placement is
wire shared `map`; visual FK and bundled ghosts never authorize motion. Trajectories
have at most 8192 points; models at most 256 links/joints. Identifiers, finite values,
unit quaternions, named-vector dimensions and trajectory ordering are validated.
Following samples use hello clock conversion, strictly increasing sequences and
a 500 ms age / 100 ms future bound, in addition to native target watchdogs.
Environment-depth data remains host-local.

### Manipulation target execution and parking

`manipulation_request` adds `reset_joints` and `prepare_shutdown`, both using the
existing `request_id`, `group_id`, and optional `speed_scale` in (0, 1].
Reset defaults to 0.5; shutdown parking defaults to 0.2. They plan a collision-checked joint-zero arm move, preserving the gripper,
and reply only after fresh joint feedback confirms zero within the configured joint tolerance (0.02 radians by default, 0.05 for OpenYAM) for
0.5 seconds, or report failure. They never clear emergency stop. Shutdown parking
is capped at 20% and a 55-second operation budget inside the supervisor’s
60-second response deadline; the launcher then proceeds with shutdown even
if parking fails or times out. The supervisor keeps dimOS alive until the attempt
finishes. Power loss and SIGKILL cannot provide orderly parking.

Following `update` accepts `speed_scale` with the same range/default; the server
applies it to the bounded Cartesian IK task's joint velocity envelope.
`plan` retains its existing speed semantics and execute-by-plan-ID binding.
Preview is a client label for `plan`; Execute can request and then execute a
checked plan without a separate user Plan action. The immediate dotted target
guide is advisory and does not represent a checked trajectory.

Manipulation `plan` may include `final_gripper` in [0,1]. It is bound to that
plan ID and issued only after successful measured execution arrival. Cancel, E-stop, replacement, failure, and ownership
retirement discard deferred gripper intent. Selected target edits do not send
immediate gripper commands. In selected mode Open/Close only edits the draft;
Execute explicitly starts the checked motion with `final_gripper`. A gripper-only
draft also requires Execute. Unselected Open/Close remains immediate. Optional visual joint `limits` describe lower/upper
positions for gripper-only articulation.


### Capability summaries and live arm feedback

`hello.capabilities.object_detection` uses the required
`available`/`reason` shape. It describes
an explicitly configured detector in the loaded blueprint; Agent mode and fiducial
localization do not imply object detection. Navigation retains its nested input flags.

Manipulation state optionally includes `operation: "resetting" | "parking" | null`,
using the existing `operation_id` for correlation. `observations.*.measured_at` uses
the accepted source joint-sample timestamp, not the time a snapshot is requested.

Following update results may contain `sequence` (the original update sequence),
`joints`, and a short machine-readable `code`. At most 20 times per second,
validated targets return `status: "feasible"` and the IK joint configuration.
`status: "infeasible"` with `code: "ik_failed"` or `"joint_limit"` holds motion while
retaining the following lease. New reachable input can recover within the same grab.
Lease/ownership loss remains `rejected`; stale samples never command motion.

Selected advisory IK evaluations are serialized and coalesced at a minimum 50 ms interval.
Full path planning runs on release, Preview, or Execute.
The client retains the last valid preview while computing its replacement; an older
preview is never executable for a newer target, speed, or final-gripper intent.

Reset and parking first confirm whether fresh samples are already within the
configured zero tolerance (0.05 rad for OpenYAM) for 0.5 seconds. That case does not start another trajectory. Otherwise,
settling ends three seconds after the nominal trajectory duration, within the overall
55-second budget. Failure reports the worst joint error and confirms stopping before
releasing ownership. Parking quiesces new motion until process shutdown; it never
clears emergency stop. Motion-related callbacks are drained before RPC teardown.

### Manipulation lifecycle receipts and visual metadata

`prepare_shutdown` results may include `quiescent: boolean`. Only an explicit
`true` acknowledges that motion has been stopped and the runtime has completed
its quiescence handshake. A completed parking attempt alone is not this receipt.
A rejected parking attempt may still acknowledge quiescence after confirmed cleanup;
missing/false receipts, exceptions, and timeouts retain the service teardown stop.
The receipt never authorizes another motion or clears an emergency stop.

Optional `model.visual_profile` identifies host visual corrections independently
of `asset_url`. OpenYAM uses `openyam`. Optional `model.gripper_joints` maps joint
names to finite `{closed, open}` positions for normalized visual articulation.
The host applies only independent gripper joints within the selected tool subtree,
never the group's controlled arm joints. Descriptors without this metadata retain
the standard lower-to-upper articulation; URLs do not select articulation policy.
Visual metadata does not change planning geometry or authorize motion.

The following solver accepts the documented wire speed range `(0, 1]`; the WebXR
slider retains its 5–100% range and 50% default. Parking remains capped at 20%.
Runtime lease expiry and deferred gripper completion advance independently of
WebSocket observation requests. Snapshot reads do not issue control commands.

### Client decode error reports

A ready client rejects invalid JSON application messages without closing its connection.
It may send `client_error` containing string fields `message_type` (maximum 128
characters), `detail` (1024), and `excerpt` (512). The server logs the report with
client identity and its receipt timestamp, without replying or replaying messages.
Reports include `ts` in the existing synchronized server clock, optional original
`message_ts` and existing `request_id`. The first error is reported immediately;
identical type/detail signatures are deduplicated for five seconds with an optional
`suppressed_count` on the next report. History is bounded to 32 signatures. Binary
decode errors use a short hexadecimal header excerpt. Message IDs are not introduced.
Malformed manipulation content disables arm input until valid state and cancellation
confirmation return; localization and unrelated session facts remain intact.


### Mesh interaction and target recovery

Arm selection uses the articulated mesh and root sphere, without displayed selection
boxes. ClientCore owns the shared visibility and interaction policy for both hosts.
`manipulation_result` optionally carries `failed_joints`, at most 256 nonempty joint
identifiers. A missing list provides no joint attribution. Recoverable IK, joint-limit,
and collision failures use `infeasible` for update, evaluation, and planning; they
preserve capture and ownership rather than invalidate session health. An invalid
mesh remains at its last validated configuration in yellow, with identified child-link
segments red. Rendered/FK values never authorize motion.

Normal unselected release follows the [server-owned tail lifecycle](#motion-ownership-and-completion).
An invalid final target restores the shared draft to its latest validated pose
without commanding a return move. Selected release requires Execute for motion.
Both clients default normal motion to 50%.

Recorded playback uses `hello.source = {kind: "recording", read_only: true,
name: <filename>}`. `state.playback` reports `{state,elapsed_s,duration_s,
source_generation}` in seconds. Playback states are `playing`, `paused`,
`stopped`, `seeking`, `ended` and `error`. A seek or rewind retires the
previous generation. At EOF the final observation is held. The launcher controls
playback through the owned process's local playback socket. Recording
compositions have no hardware or motion coordinator. Go2 recordings can
publish a reconstructed navigation map. Arm recordings still publish the visual model and observations,
with `manipulation_state.read_only: true`; every manipulation request is rejected
with `code: "read_only"`. Both hosts disable arm interactions for that state.
Recorded timestamps are rebased to server time for observation freshness.

Arm manipulation state may include `protection`: `state` (normal, derated, paused, fault), `reason`, affected `joints`, `effective_speed_scale` (0–1), and `resumable`. Absence means no protection summary was supplied. A hard motor fault never automatically re-enables motors.

Launcher shutdown accepts `POST /api/armodule/stop?force=true` to bypass a pending graceful stop. Force stop omits parking and terminates the owned runtime tree. Server execution completion retains the matching `operation_id`; clients may retire the matching executed draft without a second arrival test.

`manipulation_state.following_at_target` optionally reports a fresh measured arrival/hold from the live controller, correlated by `following_goal` (wire pose). It does not release the grab. Clients compare this goal to current intent before showing Idle or completing a normal release; absence of these fields provides no measured-arrival evidence.

Execution arrival uses fresh measured feedback within 30 mm and 8 degrees for 0.5 seconds.
The protected trajectory remains scheduled while holding its final endpoint; nominal
trajectory completion alone is not measured arrival. After two seconds without
meaningful progress during the final endpoint phase, confirmed cancellation emits
`execution: "aborted"`, the corresponding `operation_id`, and `message: "Target not reached"`.
Clients retain the planned target for retry. Deferred gripper changes run only after
successful arrival, never after an aborted move. These use the existing wire fields.

### Arm observation continuity and operation phases

Optional observation fields `joint_velocities` (finite joint-name/value map in rad/s
or m/s) and `gripper_target` (accepted normalized command, or null) accompany raw
joint feedback. `gripper` remains measured opening: an object can prevent full
closure without failing a successful command. Clients publish no hardware targets
when feedback exceeds 500 ms. They retain the grab, draft, current model and paused
Preview for up to two seconds of feedback or connection loss; the local target can
continue following the hand. Recovery invalidates checked plans and following
leases. Reconnection never clears motor Stop or resumes it automatically.

`execution_phase` is optionally `motion`, `gripper`, or null. An executed plan has
one operation ID and one terminal outcome, published after its deferred gripper
command acknowledges. Motion can complete within 30 mm / 8 degrees after nominal
trajectory duration, with 500 ms of fresh settled feedback and confirmed cancellation
of residual motion. This tolerance never authorizes IK, planning, or joint limits.
Deferred gripper actions run once; a rejected action fails the whole operation.

Selected dragging requests nonmoving seeded IK at most 20 Hz, one in flight with
newest intent coalesced. Release, Preview and Execute request a checked full path.
Presentation uses update-timed Hermite interpolation with velocity continuity,
an adaptive 150 ms measured-feedback cap and 250 ms advisory-preview cap, plus at
most 30 ms of bounded visual prediction. Filtered positions never enter control
or completion checks.

### Replicated arm IK preview

`manipulation_state.evaluation` optionally carries `{group_id, target_revision,
joints, pose}` for the latest feasible nonmoving IK evaluation. `joints` maps
model joint names to finite values; `pose` is the validated end-effector pose or
null. The revision is a nonnegative integer identifying the canonical shared
manipulation target. Observers use it only for that group and target revision.
It is a visual preview, never an executable plan or measured robot feedback.
Changed targets and retired requests cannot publish evaluations for newer revisions;
Execute still requires the exact checked `plan_id` and target revision.

### Shared following transport

See [connection identity and recovery](#connection-identity-and-recovery) for
bounded recovery and [motion ownership](#motion-ownership-and-completion) for
released-tail completion. OpenYAM reset uses its configured 0.05 rad zero tolerance.

Manipulation uses the existing shared target update
stream plus idle renewals. The server forwards accepted following targets using its
native token. Clients do not send a second native update stream. Native advisory
replies use `shared-follow-<token>-<sequence>` request IDs; feasible replies are visual
feedback, never authorization to execute an unchecked target. A superseded advisory
result may be returned to its initiating client for continuity, but cannot be
published as validation of the new shared target. Full plans remain strictly fenced.
Gripper set-value requests require the current manipulation lease but do not wait
for a matching moving-pose revision. Selected gripper changes remain draft intent.

Completed operation IDs identify outcomes and do not reserve editing authority.

Explicit Cancel/Stop can be admitted without acquiring an editing lease when no
editor owns the robot. Native operation ownership and epoch fences still apply.
Confirmed cancellation clears that group's shared draft, without clearing a
successor's target. A locally discarded draft cannot be restored by repeated
snapshots of its old revision. Suspending an observer only retires local state;
it must not issue a native cancellation for another client's shared draft.

### Independent advisory IK and manual failed-target release

Nonmoving advisory IK evaluates the owning client's latest local pose under its
current epoch, manipulation lease and group, without requiring a per-sample
canonical acknowledgement. This is current v2 behavior, with no feature flag.
The server validates editing authority independently of the sample's revision;
full Plan and Execute requests still require the exact canonical target revision.
Only a sample matching the current canonical pose and revision can populate
`manipulation_state.evaluation`. Older samples may update the initiating client's
visual preview but never authorize motion or validate a newer target.

`manipulation_result.sample_pose` optionally identifies the attempted source pose
for feasible and infeasible `evaluate`/`update` outcomes. It has the usual finite
position and unit-quaternion shape. `pose` remains the solved end-effector pose;
`target_revision`, request ID, native token and sequence retain their existing
correlation roles. No additional acknowledgement is required for every target
update: regular authoritative snapshots acknowledge accumulated input sequences.
Acquisition, release, execution, cancellation and gripper outcomes remain reliable.

An IK failure preserves the user's grab. The latest validated model pose remains
visible while the sphere follows held input. Only manual release restores a failed
sphere to the latest validated pose, or its measured grab-start pose if no target
was validated. This shared-draft reconciliation sends no native return movement.
Late replies are scoped to their source episode, epoch and editing lease; they
cannot restore an old target after another client has taken ownership.

Reset retires the initiating client's local draft episode before requesting authority.
After ownership, epoch and robot-busy checks succeed, `reset_joints` admission clears
only that group's canonical manipulation draft. A rejected Reset leaves shared drafts
intact. Its temporary authority ends without republishing a target pose; acquisition
and completion must not restore the discarded draft. Pending acquisition counts as
Reset busy work. Late results must match the request episode, epoch and lease before
changing local intent or releasing authority.

Advisory IK and full planning have independent single-request lanes. New input keeps
only the latest intent; a new grab supersedes queued release planning. Obsolete full
plans remain tracked until completion or timeout but never block advisory IK or
authorize Execute. Native timeout quarantine remains in effect until actual work
returns. Advisory evaluation uses the configured solver iteration budget in its
separate worker, preserving collision checks and exact Plan/Execute validation.
