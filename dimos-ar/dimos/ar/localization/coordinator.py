"""One localization lifecycle for marker, VPS and native-map measurements.

The module loop owns all state. Providers return reference alignments, not camera
poses; camera/extrinsic composition stays in the existing numerical localizers.
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
import math
import time
from typing import Any, Literal
from uuid import uuid4

import numpy as np

from dimos.ar.async_execution import BoundedWorker
from dimos.ar.localization.transforms import normalize_pose_estimate
from dimos.ar.localization.types import (
    AsyncLocalizer,
    LocalizedPose,
    Observation,
    SnapshotLocalizer,
    TagSighting,
)
from dimos.ar.localization.vps.admission import QueryDeferredError, VpsAdmission
from dimos.ar.localization.vps.robot_observation_buffer import RobotObservationBuffer
from dimos.ar.numeric import quaternion_yaw
from dimos.ar.pose_recorder import PoseRecorder
from dimos.ar.robot.odometry import PoseSample, RobotOdometry
from dimos.ar.spatial import (
    FrameSnapshot,
    Matrix,
    RobotMovementProjection,
    frozen_matrix,
    transform_point,
)
from dimos.ar.websocket.protocol import (
    LocalizationCaptureProgress,
    LocalizationTracking,
    TimeSync,
    base_sighting_payload,
    encode_text,
)
from dimos.utils.logging_config import setup_logger
from dimos.utils.transform_utils import matrix_to_pose, pose_to_matrix

logger = setup_logger()
Source = Literal["tag", "vps"]
APPROACH_EXIT_M = 3.0
APPROACH_ENTER_M = 2.0
APPROACH_SAMPLE_MAX_AGE_S = 1.5
APPROACH_INTERVAL_S = 0.5


def pose_payload(matrix: Matrix) -> dict[str, Any]:
    pose = matrix_to_pose(matrix)
    return {
        "position": [pose.x, pose.y, pose.z],
        "orientation": [
            pose.orientation.x,
            pose.orientation.y,
            pose.orientation.z,
            pose.orientation.w,
        ],
    }


@dataclass(frozen=True)
class Alignment:
    id: str
    shared_frame_id: str
    odom_reference_id: str
    tracking_reference_id: str
    T_map_tracking: Matrix
    source: Source
    travel_m: float
    robot_travel_m: float
    robot_heading: float
    ts: float
    confidence: float

    def wire(self, batch_ts: float) -> dict[str, Any]:
        return {
            "type": "localization_result",
            "alignment_id": self.id,
            "shared_frame_id": self.shared_frame_id,
            "odom_reference_id": self.odom_reference_id,
            "tracking_reference_id": self.tracking_reference_id,
            **pose_payload(self.T_map_tracking),
            "ts": batch_ts,
            "confidence": self.confidence,
        }


@dataclass
class CaptureEpisode:
    id: str
    purpose: Literal["robot", "headset"]
    deadline: float
    phase: str = "requested"
    capture_ts: float | None = None
    travel_m: float = 0.0
    frames: FrameSnapshot | None = None
    ungated: bool = False
    sighting_only: bool = False
    tag_followup: bool = False
    early_batch: tuple[Observation, ...] | None = None
    approach: TagApproach | None = None


@dataclass
class TagApproach:
    remaining: int = 3
    last_request_ts: float | None = None


@dataclass
class Client:
    reference: str = ""
    active: bool = False
    seen_at: float = 0.0
    travel_m: float = 0.0
    alignment: Alignment | None = None
    pending_alignment: tuple[str, float] | None = None
    episode: CaptureEpisode | None = None
    retry_at: float = 0.0
    manual: bool = False
    origin_cleared: bool = False
    waiting_for_pose: bool = False
    fallback: Literal["robot", "headset", "any_angle", "tag_followup"] | None = None
    fallback_until: float = 0.0
    approach_armed: bool = False
    approach: TagApproach | None = None
    approach_sample_ts: float | None = None


class LocalizationCoordinator:
    def __init__(
        self,
        *,
        odometry: RobotOdometry,
        robot_images: RobotObservationBuffer,
        marker: SnapshotLocalizer | None,
        vps: AsyncLocalizer | None,
        worker: BoundedWorker,
        admission: VpsAdmission,
        map_code: str | None,
        send: Callable[[str, str], None],
        travel_threshold_m: float,
        heading_threshold_deg: float,
        marker_preference_s: float,
        headset_travel_threshold_m: float,
        timeout_s: float,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], float] = time.time,
        allow_latest_robot_pose: bool = False,
        go2_motion_prediction: bool = False,
        on_frame_change: Callable[[FrameSnapshot, Matrix | None], None] | None = None,
    ) -> None:
        self._odometry, self._robot_images = odometry, robot_images
        self._marker, self._vps = marker, vps
        self._worker, self._admission, self._map_code = worker, admission, map_code
        self._send, self._on_frame_change = send, on_frame_change
        self._clock, self._wall_clock = clock, wall_clock
        self._allow_latest_robot_pose = allow_latest_robot_pose
        self._go2_motion_prediction = go2_motion_prediction
        self._motion_anchor: PoseSample | None = None
        self._distance, self._angle = travel_threshold_m, math.radians(heading_threshold_deg)
        self._preference, self._headset_distance = marker_preference_s, headset_travel_threshold_m
        self._timeout = timeout_s
        self._frames = FrameSnapshot.initial(odometry.reference_id)
        self._vps_adopted = False
        self._clients: OrderedDict[str, Client] = OrderedDict()
        self._issued: OrderedDict[str, Alignment] = OrderedDict()
        self._jobs: set[asyncio.Task[None]] = set()
        self._tag_jobs: set[asyncio.Task[None]] = set()
        self._cloud_task: asyncio.Task[None] | None = None
        self._poll_task: asyncio.Task[None] | None = None
        self._robot_travel: float | None = None
        self._robot_heading: float | None = None
        self._robot_retry = 0.0
        self._robot_ts = -math.inf
        self._last_robot_query_ts = -math.inf
        self._tag_constraint: tuple[str, Alignment] | None = None
        self._native_ts = -math.inf
        self._closed = False
        self.pose_recorder: PoseRecorder | None = None

    @property
    def frames(self) -> FrameSnapshot:
        return self._frames

    @property
    def context(self) -> dict[str, Any]:
        context: dict[str, Any] = {
            "shared_frame_id": self._frames.shared_frame_id,
            "odom_reference_id": self._frames.odom_reference_id,
            "revision": self._frames.revision,
        }
        if self._map_code is not None:
            context["map_code"] = self._map_code
        return context

    def _emit(self, key: str, body: dict[str, Any]) -> None:
        self._send(key, encode_text(body))
        if self.pose_recorder is not None:
            self.pose_recorder.record("localization_message", client_id=key, message=body)

    def _publish_frames(
        self, snapshot: FrameSnapshot, rebase: Matrix | None = None, *,
        tag_projection: Matrix | None = None,
        preserve_submission: tuple[str, str] | None = None,
    ) -> None:
        previous = self._frames
        self._frames = snapshot
        if self.pose_recorder is not None:
            self.pose_recorder.record(
                "frame_change", **self.context, ts_server=snapshot.ts,
                confidence=snapshot.confidence, native_map_id=snapshot.native_map_id,
                T_map_odom=snapshot.T_map_odom.tolist(),
                T_map_native=snapshot.T_map_native.tolist(),
                T_native_odom=(
                    snapshot.T_native_odom.tolist() if snapshot.T_native_odom is not None else None
                ),
                previous_shared_frame_id=previous.shared_frame_id,
                T_new_map_old_map=rebase.tolist() if rebase is not None else None,
            )
        for identity, alignment in tuple(self._issued.items()):
            projection = tag_projection if alignment.source == "tag" else None
            if rebase is not None:
                projection = rebase if projection is None else projection @ rebase
            if projection is not None:
                self._issued[identity] = replace(
                    alignment,
                    shared_frame_id=snapshot.shared_frame_id,
                    T_map_tracking=frozen_matrix(projection @ alignment.T_map_tracking),
                )
        for client in self._clients.values():
            if client.alignment is not None:
                client.alignment = self._issued[client.alignment.id]
        if self._on_frame_change is not None:
            self._on_frame_change(snapshot, rebase)
        payload: dict[str, Any] = {"type": "localization_context", **self.context}
        if rebase is not None:
            payload["rebase"] = {
                "previous_shared_frame_id": previous.shared_frame_id,
                **pose_payload(rebase),
            }
        for key, client in self._clients.items():
            body = dict(payload)
            if preserve_submission is not None and key == preserve_submission[0]:
                body["preserve_episode_id"] = preserve_submission[1]
            if tag_projection is not None:
                identities = set()
                if client.alignment is not None:
                    identities.add(client.alignment.id)
                if client.pending_alignment is not None:
                    identities.add(client.pending_alignment[0])
                projections = [
                    {"alignment_id": identity, **pose_payload(projected_alignment.T_map_tracking)}
                    for identity in sorted(identities)
                    if (projected_alignment := self._issued.get(identity)) is not None
                    and projected_alignment.source == "tag"
                ]
                if projections:
                    body["alignment_projections"] = projections
            self._emit(key, body)

    def on_native_reference(
        self, T_native_odom: Matrix, *, ts_server: float, native_map_id: str
    ) -> bool:
        if not math.isfinite(ts_server) or ts_server <= self._native_ts:
            return False
        candidate = normalize_pose_estimate(
            np.array(frozen_matrix(T_native_odom), copy=True), max_tilt_rad=math.radians(5)
        )
        if candidate is None:
            return False
        native = frozen_matrix(candidate)
        before = self._frames
        if before.native_map_id not in (None, native_map_id):
            raise ValueError("native map changed; restart the odometry session")
        upper = (
            frozen_matrix(before.T_map_odom @ np.linalg.inv(native))
            if before.T_native_odom is None
            else before.T_map_native
        )
        self._native_ts = ts_server
        if before.T_native_odom is not None and np.allclose(before.T_native_odom, native):
            return False
        if before.T_native_odom is not None and self._go2_motion_prediction:
            pose = self._odometry.history.at_server_ts(
                ts_server, fallback_to_latest=self._allow_latest_robot_pose
            )
            if pose is not None:
                self._anchor_motion(pose)
        self._publish_frames(
            replace(
                before,
                revision=before.revision + 1,
                T_native_odom=native,
                T_map_native=upper,
                native_map_id=native_map_id,
                T_map_odom=frozen_matrix(upper @ native),
                ts=ts_server,
            )
        )
        previous = before.T_native_odom
        delta = native @ np.linalg.inv(previous) if previous is not None else None
        logger.info(
            "Native map registration accepted",
            revision=before.revision + 1,
            initial=previous is None,
            origin_shift_m=float(np.linalg.norm(delta[:2, 3])) if delta is not None else None,
            yaw_change_deg=(
                math.degrees(math.atan2(delta[1, 0], delta[0, 0])) if delta is not None else None
            ),
        )
        return True

    def start(self) -> None:
        if not self._closed and self._poll_task is None:
            self._poll_task = asyncio.create_task(self._poll())

    async def close(self) -> None:
        self._closed = True
        tasks = tuple(self._jobs) + (() if self._poll_task is None else (self._poll_task,))
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if self._vps is not None:
            await self._vps.close()

    def retire_pending(self) -> None:
        for task in self._jobs - self._tag_jobs:
            task.cancel()
        for key, client in self._clients.items():
            episode = client.episode
            if episode is not None and episode.purpose == "robot":
                episode.sighting_only = True
            else:
                self._finish(key, "deferred", "robot_link_lost")

    def reset(self) -> None:
        for task in tuple(self._jobs):
            task.cancel()
        self._motion_anchor = None
        self._clients.clear()
        self._issued.clear()
        self._frames = FrameSnapshot.initial(self._odometry.reference_id)
        self._vps_adopted = False
        self._robot_travel = self._robot_heading = None
        self._robot_ts = self._native_ts = self._last_robot_query_ts = -math.inf
        self._tag_constraint = None
        self._robot_retry = 0.0

    def movement_projection(self) -> RobotMovementProjection | None:
        if not self._go2_motion_prediction or self._motion_anchor is None:
            return None
        x, y, _ = self._motion_anchor.position
        return RobotMovementProjection((x, y))

    def predicted_position(self, sample: PoseSample) -> tuple[float, float, float]:
        if not self._go2_motion_prediction:
            return sample.position
        if self._motion_anchor is None:
            self._motion_anchor = sample
        projection = self.movement_projection()
        assert projection is not None
        return projection.project(sample.position)

    def _anchor_motion(self, pose: PoseSample) -> None:
        if self._motion_anchor is None or pose.ts_server >= self._motion_anchor.ts_server:
            self._motion_anchor = pose

    def _apply_robot_anchor(
        self, pose: PoseSample | None, T_map_odom: Matrix
    ) -> Matrix:
        previous = self._frames.T_map_odom
        if pose is None:
            return frozen_matrix(T_map_odom @ np.linalg.inv(previous))
        offset = np.eye(4)
        offset[:3, 3] = np.asarray(pose.position) - self.predicted_position(pose)
        self._anchor_motion(pose)
        return frozen_matrix(T_map_odom @ offset @ np.linalg.inv(previous))

    def connect(self, client_id: str) -> None:
        self._clients[client_id] = Client()
        self._emit(client_id, {"type": "localization_context", **self.context})

    def disconnect(self, client_id: str) -> None:
        self._clients.pop(client_id, None)

    def manual(self, client_id: str) -> None:
        client = self._clients.get(client_id)
        if client is None:
            return
        client.manual = True
        self._reset_approach(client)
        client.fallback = None
        client.retry_at = 0.0
        self._robot_retry = 0.0
        # Manual start retires the socket capture ID even mid-upload.
        client.episode = None
        if client.pending_alignment is not None:
            self._issued.pop(client.pending_alignment[0], None)
            client.pending_alignment = None
        if self._marker is not None and client.reference:
            self._request(client_id, client, "robot", ungated=True)
        else:
            self._tick()

    def on_goal_reached(self, *, succeeded: bool) -> None:
        if succeeded:
            self._tick()

    def progress(
        self,
        message: LocalizationTracking | LocalizationCaptureProgress,
        client_id: str,
        sync: TimeSync,
    ) -> None:
        client = self._clients.get(client_id)
        if client is None:
            return
        now = self._clock()
        if isinstance(message, LocalizationTracking):
            if client.reference and client.reference != message.tracking_reference_id:
                client.alignment = client.pending_alignment = client.episode = None
                self._reset_approach(client)
                client.fallback = None
            elif message.travel_m < client.travel_m:
                return
            client.reference, client.active = message.tracking_reference_id, message.active
            client.seen_at, client.travel_m = now, message.travel_m
            if message.alignment_id is None:
                client.origin_cleared = True
            else:
                alignment = self._issued.get(message.alignment_id)
                # A new socket may restore an issued origin for the same tracking reference.
                # Never replace an accepted baseline with a delayed acknowledgement.
                if client.manual and (
                    alignment is None or (client.alignment is not None and client.alignment is not alignment)
                ):
                    return
                if (
                    alignment is not None
                    and alignment.tracking_reference_id == client.reference
                    and alignment.odom_reference_id == self._odometry.reference_id
                    and alignment.shared_frame_id == self._frames.shared_frame_id
                    and message.travel_m >= alignment.travel_m
                ):
                    if client.alignment is not alignment and self.pose_recorder is not None:
                        self.pose_recorder.record(
                            "alignment_acknowledged", client_id=client_id,
                            alignment_id=alignment.id, **self.context,
                        )
                    # Skip/Back republishes the accepted origin after setup cleared it.
                    # Ordinary tracking heartbeats during an in-place correction do not.
                    if client.manual and client.origin_cleared:
                        client.manual = False
                        client.episode = None
                        client.fallback = None
                        client.retry_at = 0.0
                    client.origin_cleared = False
                    client.alignment = alignment
                    if (
                        client.pending_alignment is None
                        or client.pending_alignment[0] == alignment.id
                    ):
                        client.pending_alignment = None
                else:
                    client.alignment = None
                    self._emit(
                        client_id, {"type": "localization_context", **self.context, "reset": True}
                    )
            self._track_approach(client, message, sync)
            return
        episode = client.episode
        if episode is None or episode.id != message.episode_id:
            return
        if self._expire_capture(client_id, client, episode, now) or episode.phase == "processing":
            return
        if message.phase == "unavailable":
            self._finish(client_id, "deferred", "capture_unavailable")
            client.retry_at = now + self._capture_retry_delay(client, episode)
            return
        if episode.phase == "submitted":
            return
        if message.phase == "waiting" and episode.phase == "requested":
            episode.phase = "waiting"
        elif message.phase == "capturing" and episode.phase in ("requested", "waiting"):
            episode.phase = "capturing"
            episode.deadline = now + self._timeout
        elif message.phase == "submitted" and message.capture_ts is not None:
            episode.phase = "submitted"
            episode.travel_m = message.travel_m
            episode.capture_ts = sync.to_server_ts(message.capture_ts)
            episode.frames = self._frames
            episode.deadline = now + self._timeout
            early_batch, episode.early_batch = episode.early_batch, None
            if early_batch is not None:
                self._consume_batch(client_id, client, episode, early_batch)

    @staticmethod
    def _reset_approach(client: Client) -> None:
        client.approach = None
        client.approach_armed = False
        client.approach_sample_ts = None

    def _fresh_approach_ts(self, ts: float) -> bool:
        return -0.25 <= self._wall_clock() - ts <= APPROACH_SAMPLE_MAX_AGE_S

    def _track_approach(
        self, client: Client, message: LocalizationTracking, sync: TimeSync
    ) -> None:
        if self._marker is None or self._vps is not None:
            return
        alignment = client.alignment
        if (
            not message.active
            or client.manual
            or client.origin_cleared
            or alignment is None
            or alignment.source != "tag"
        ):
            self._reset_approach(client)
            return
        if message.tracking_position is None or message.tracking_ts is None:
            client.approach_sample_ts = None
            return
        ts = sync.to_server_ts(message.tracking_ts)
        if not self._fresh_approach_ts(ts) or (
            client.approach_sample_ts is not None and ts <= client.approach_sample_ts
        ):
            return
        pose = self._odometry.history.at_server_ts(ts)
        if pose is None:
            client.approach_sample_ts = None
            return
        headset = transform_point(alignment.T_map_tracking, message.tracking_position)
        projection = self.movement_projection()
        robot_odom = projection.project(pose.position) if projection is not None else pose.position
        robot = transform_point(self._frames.T_map_odom, robot_odom)
        distance = math.hypot(headset[0] - robot[0], headset[1] - robot[1])
        client.approach_sample_ts = ts
        if distance >= APPROACH_EXIT_M:
            client.approach = None
            client.approach_armed = True
        elif distance <= APPROACH_ENTER_M and client.approach_armed:
            client.approach_armed = False
            client.approach = TagApproach()
            client.retry_at = 0.0

    def _request_approach(self, key: str, client: Client, now: float) -> bool:
        approach = client.approach
        if approach is None:
            return False
        if client.pending_alignment is not None and now < client.pending_alignment[1]:
            return True
        ts = client.approach_sample_ts
        if ts is None or not self._fresh_approach_ts(ts):
            client.approach = None
            return False
        if approach.last_request_ts is not None and ts <= approach.last_request_ts:
            return True
        approach.last_request_ts = ts
        approach.remaining -= 1
        self._request(key, client, "robot", ungated=True, approach=approach)
        return True

    def observations(self, observations: Sequence[Observation], client_id: str) -> None:
        client = self._clients.get(client_id)
        episode = client.episode if client is not None else None
        if client is None or episode is None or not observations:
            return
        if self._expire_capture(client_id, client, episode, self._clock()):
            return
        if episode.phase == "submitted":
            self._consume_batch(client_id, client, episode, observations)
        elif episode.phase in ("requested", "waiting", "capturing") and episode.early_batch is None:
            # The bulk socket may deliver this episode before its submitted progress.
            episode.early_batch = tuple(observations)

    def _consume_batch(
        self, client_id: str, client: Client, episode: CaptureEpisode,
        observations: Sequence[Observation],
    ) -> None:
        newest = max(observations, key=lambda item: item.ts_server)
        if episode.capture_ts is None or abs(newest.ts_server - episode.capture_ts) > 1e-6:
            return
        if not -0.25 <= self._wall_clock() - newest.ts_server <= 2.0:
            self._finish(client_id, "deferred", "fresh_capture_required")
            client.retry_at = self._clock() + 0.25
            return
        if episode.approach is not None and len(observations) != 3:
            self._finish(client_id, "deferred", "capture_unavailable")
            client.retry_at = self._clock() + self._capture_retry_delay(client, episode)
            return
        if self.pose_recorder is not None:
            frames = episode.frames or self._frames
            for observation in observations:
                self.pose_recorder.record(
                    "headset_capture_pose", client_id=client_id, episode_id=episode.id,
                    tracking_reference_id=client.reference, ts_server=observation.ts_server,
                    shared_frame_id=frames.shared_frame_id,
                    odom_reference_id=frames.odom_reference_id, revision=frames.revision,
                    T_tracking_camera=pose_to_matrix(observation.camera_pose).tolist(),
                )
        episode.phase = "processing"
        if episode.purpose == "robot":
            self._tag_jobs.add(self._spawn(self._tag(client_id, client, episode, tuple(observations))))
        elif self._cloud_task is None or self._cloud_task.done():
            self._cloud_task = self._spawn(self._headset(client_id, client, episode, newest))
        else:
            self._finish(client_id, "deferred", "query_busy")
            client.retry_at = self._clock() + 0.25

    def _spawn(self, awaitable: Any) -> asyncio.Task[None]:
        task = asyncio.create_task(awaitable)
        self._jobs.add(task)
        task.add_done_callback(self._done)
        return task

    def _done(self, task: asyncio.Task[None]) -> None:
        self._jobs.discard(task)
        self._tag_jobs.discard(task)
        if not task.cancelled() and task.exception() is not None:
            logger.error("localization task failed", error=type(task.exception()).__name__)

    def _active(self, client: Client) -> bool:
        return client.active and self._clock() - client.seen_at <= 2.5

    def _headset_due(self, client: Client) -> bool:
        if client.pending_alignment is not None:
            if self._clock() < client.pending_alignment[1]:
                return False
            client.pending_alignment = None
        alignment = client.alignment
        if client.manual or alignment is None:
            return True
        if client.travel_m - alignment.travel_m >= self._headset_distance:
            return True
        if alignment.source == "tag":
            latest = self._odometry.history.latest()
            return self._odometry.travel() - alignment.robot_travel_m >= self._distance or (
                latest is not None
                and abs(
                    math.remainder(
                        quaternion_yaw(latest.orientation) - alignment.robot_heading, 2 * math.pi
                    )
                )
                >= self._angle
            )
        return False

    def _robot_due(self) -> bool:
        latest = self._odometry.history.latest()
        return latest is not None and (
            self._robot_travel is None
            or self._robot_heading is None
            or self._odometry.travel() - self._robot_travel >= self._distance
            or abs(
                math.remainder(
                    quaternion_yaw(latest.orientation) - self._robot_heading, 2 * math.pi
                )
            )
            >= self._angle
        )

    async def _poll(self) -> None:
        while True:
            self._tick()
            await asyncio.sleep(0.1)

    def _tick(self) -> None:
        now = self._clock()
        active = [(key, client) for key, client in self._clients.items() if self._active(client)]
        for key, client in list(self._clients.items()):
            if client.episode is not None:
                self._expire_capture(key, client, client.episode, now)
        available = (
            self._odometry.history.at_server_ts(
                self._wall_clock(), fallback_to_latest=self._allow_latest_robot_pose
            )
            is not None
        )
        for key, client in active:
            if client.waiting_for_pose == available:
                client.waiting_for_pose = not available
                self._emit(
                    key,
                    {
                        "type": "localization_status",
                        **self.context,
                        "scope": "robot",
                        "status": "deferred",
                        "reason": "robot_pose_available" if available else "robot_pose_unavailable",
                    },
                )
        for key, client in active:
            if client.episode is not None or now < client.retry_at:
                continue
            if self._request_approach(key, client, now):
                continue
            if client.fallback in ("robot", "headset") and now >= client.fallback_until:
                client.fallback = None
            if client.fallback == "robot":
                if not available or self._robot_due() or not self._vps_adopted:
                    continue
                client.fallback = None
                if self._headset_due(client):
                    client.fallback = "headset"
            if client.fallback in ("any_angle", "tag_followup"):
                tag_followup = client.fallback == "tag_followup"
                client.fallback = None
                self._request(key, client, "robot", ungated=True, tag_followup=tag_followup)
                continue
            if client.fallback == "headset":
                if self._vps_adopted and self._admission.delay() == 0 and (
                    self._cloud_task is None or self._cloud_task.done()
                ):
                    self._request(key, client, "headset")
                continue
            if (
                not self._vps_adopted
                and self._vps is not None
                and client.alignment is not None
                and self._admission.delay() == 0
                and (self._cloud_task is None or self._cloud_task.done())
            ):
                self._request(key, client, "headset")
            elif self._headset_due(client):
                if self._marker is not None:
                    self._request(key, client, "robot")
                elif self._vps is not None and self._vps_adopted and self._admission.delay() == 0:
                    self._request(key, client, "headset")
        if available and active and self._robot_due() and self._marker is not None:
            eligible = next(
                (
                    (key, client)
                    for key, client in active
                    if client.episode is None
                    and client.fallback is None
                    and client.alignment is not None
                    and client.alignment.source == "vps"
                    and client.travel_m - client.alignment.travel_m < self._headset_distance
                    and now >= client.retry_at
                ),
                None,
            )
            if eligible is not None:
                self._request(*eligible, "robot")
                return
        if available and active:
            if self._vps_adopted and self._marker is not None and any(
                client.episode is not None and client.episode.purpose == "robot"
                for _, client in active
            ):
                return
            self._launch_robot()

    def _request(
        self, key: str, client: Client, purpose: Literal["robot", "headset"],
        *, ungated: bool = False, tag_followup: bool = False,
        approach: TagApproach | None = None,
    ) -> CaptureEpisode:
        preferred = purpose == "robot" and not ungated
        deadline = self._clock() + self._timeout + (self._preference if preferred else 0)
        episode = CaptureEpisode(
            uuid4().hex, purpose, deadline, ungated=ungated, tag_followup=tag_followup,
            approach=approach,
        )
        client.episode = episode
        self._clients.move_to_end(key)
        payload: dict[str, Any] = {
            "type": "localization_observations_request",
            "episode_id": episode.id,
            "purpose": purpose,
            "result_timeout_s": self._timeout + 3,
            "capture_policy": "robot_los_preferred" if preferred else "any_angle",
            "observation_count": 3 if purpose == "robot" else 1,
        }
        if preferred:
            payload["wait_timeout_s"] = self._preference
        self._emit(key, payload)
        return episode

    def _capture_retry_delay(self, client: Client, episode: CaptureEpisode) -> float:
        if episode.purpose == "robot" and (
            client.manual or (self._vps is None and client.alignment is None)
        ):
            return 0.5
        return 2.0

    def _expire_capture(self, key: str, client: Client, episode: CaptureEpisode, now: float) -> bool:
        if now < episode.deadline:
            return False
        self._finish(key, "failed", "capture_timeout")
        client.retry_at = now + self._capture_retry_delay(client, episode)
        return True

    def _finish(
        self, key: str, status: str, reason: str, *, sighting: TagSighting | None = None,
        retry_after_s: float | None = None, tag_followup: bool = False,
    ) -> None:
        client = self._clients.get(key)
        if client is None or client.episode is None:
            return
        episode = client.episode
        if episode.approach is not None:
            if client.approach is episode.approach:
                can_retry = episode.approach.remaining > 0 and (
                    reason == "tag_unavailable"
                    or (reason == "capture_pose_unavailable" and sighting is not None)
                )
                if can_retry:
                    retry_after_s = APPROACH_INTERVAL_S
                    client.retry_at = self._clock() + retry_after_s
                else:
                    client.approach = None
        elif tag_followup:
            client.fallback = "tag_followup"
        elif status != "succeeded" and episode.purpose == "robot" and reason in (
            "capture_unavailable", "capture_timeout", "capture_pose_unavailable",
            "tag_unavailable", "tag_localization_failed",
        ):
            if self._vps is not None:
                client.fallback = "robot" if self._robot_due() or not self._vps_adopted else "headset"
                # Allow at least one full query window after any existing admission delay.
                client.fallback_until = self._clock() + self._admission.delay() + 30
            elif not episode.ungated and reason in ("capture_unavailable", "capture_timeout"):
                client.fallback = "any_angle"
        if (
            status == "failed"
            and episode.purpose == "headset"
            and self._marker is not None
        ):
            # A cloud miss must return to the local tag path, even while cloud
            # admission is closed or the projected robot is outside the LOS hint.
            client.fallback = "any_angle"
        self._emit(
            key,
            {
                "type": "localization_status",
                **self.context,
                "scope": episode.purpose,
                "episode_id": episode.id,
                "status": status,
                "reason": reason,
                **({"retry_after_s": retry_after_s} if retry_after_s is not None else {}),
                **({"ts": episode.capture_ts} if episode.capture_ts is not None else {}),
                **({"base_sighting": base_sighting_payload(sighting, client.reference)}
                   if sighting is not None else {}),
            },
        )
        client.episode = None

    def _current(
        self,
        key: str,
        client: Client,
        episode: CaptureEpisode,
        generation: int,
        reference: str,
        frame_id: str,
    ) -> bool:
        return (
            self._clients.get(key) is client
            and client.episode is episode
            and generation == self._odometry.generation
            and reference == client.reference
            and frame_id == self._frames.shared_frame_id
            and self._active(client)
        )

    def _issue(
        self,
        key: str,
        client: Client,
        episode: CaptureEpisode,
        transform: Matrix,
        source: Source,
        confidence: float,
        ts: float,
        robot_pose: PoseSample | None = None,
    ) -> None:
        # observations() verifies the batch timestamp before starting the solver.
        assert episode.capture_ts is not None
        pose = robot_pose or self._odometry.history.at_server_ts(
            ts, fallback_to_latest=self._allow_latest_robot_pose
        )
        if pose is None:
            self._finish(key, "deferred", "capture_pose_unavailable")
            client.retry_at = self._clock() + 2
            return
        alignment = Alignment(
            uuid4().hex,
            self._frames.shared_frame_id,
            self._odometry.reference_id,
            client.reference,
            frozen_matrix(transform),
            source,
            episode.travel_m,
            pose.travel_m,
            quaternion_yaw(pose.orientation),
            ts,
            confidence,
        )
        self._issued[alignment.id] = alignment
        protected = {c.alignment.id for c in self._clients.values() if c.alignment is not None}
        protected.update(
            c.pending_alignment[0]
            for c in self._clients.values()
            if c.pending_alignment is not None
        )
        protected.add(alignment.id)
        while len(self._issued) > 256 + len(protected):
            identity = next(k for k in self._issued if k not in protected)
            del self._issued[identity]
        client.pending_alignment = (alignment.id, self._clock() + 3)
        if episode.approach is not None and client.approach is episode.approach:
            client.approach = None
        client.manual = False
        client.fallback = None
        if self.pose_recorder is not None:
            self.pose_recorder.record(
                "alignment", client_id=key, alignment_id=alignment.id, source=source,
                tracking_reference_id=alignment.tracking_reference_id, **self.context,
                ts_server=ts, confidence=confidence, T_map_tracking=transform.tolist(),
            )
        self._emit(key, {**alignment.wire(episode.capture_ts), "frame_revision": self._frames.revision})
        client.episode = None

    async def _query(
        self, observation: Observation, frames: FrameSnapshot, *, client_id: str | None = None
    ) -> LocalizedPose | None:
        assert self._vps is not None
        token = self._admission.capture_ts.set(observation.ts_server)
        logger.info("VPS capture selected", client_id=client_id,
                    source="robot" if client_id is None else "headset",
                    capture_ts=observation.ts_server,
                    capture_age_s=self._wall_clock() - observation.ts_server,
                    shared_frame_id=frames.shared_frame_id, revision=frames.revision)
        try:
            localized = await self._vps.localize([observation])
            if self.pose_recorder is not None:
                self.pose_recorder.record(
                    "vps_query", client_id=client_id, map_code=self._map_code,
                    shared_frame_id=frames.shared_frame_id,
                    odom_reference_id=frames.odom_reference_id, revision=frames.revision,
                    ts_server=observation.ts_server,
                    T_reference_camera=pose_to_matrix(observation.camera_pose).tolist(),
                    T_vps_reference=pose_to_matrix(localized.pose).tolist() if localized else None,
                    confidence=localized.confidence if localized else None,
                )
            return localized
        finally:
            self._admission.capture_ts.reset(token)

    def _has_tag_constraint(self) -> bool:
        if self._tag_constraint is None:
            return False
        key, alignment = self._tag_constraint
        client = self._clients.get(key)
        return (
            client is not None
            and client.alignment is alignment
            and client.reference == alignment.tracking_reference_id
            and alignment.odom_reference_id == self._odometry.reference_id
            and client.travel_m - alignment.travel_m < self._headset_distance
            and not self._robot_due()
        )

    def _launch_robot(self) -> None:
        if (
            self._vps is None
            or not self._robot_due()
            or self._has_tag_constraint()
            or self._clock() < self._robot_retry
            or self._admission.delay() > 0
            or (self._cloud_task is not None and not self._cloud_task.done())
            or any(
                self._active(c) and c.episode is not None and c.episode.purpose == "headset"
                for c in self._clients.values()
            )
        ):
            return
        self._cloud_task = self._spawn(self._robot())

    def _commit_robot(
        self,
        localized: LocalizedPose,
        *,
        ts: float,
        travel: float,
        heading: float,
        snapshot: FrameSnapshot,
        anchor: PoseSample | None = None,
        preserve_submission: tuple[str, str] | None = None,
    ) -> bool:
        if (
            snapshot.odom_reference_id != self._frames.odom_reference_id
            or localized.frame_id != "map"
            or not 0.5 <= localized.confidence <= 1
            or ts <= self._robot_ts
            or not math.isfinite(ts)
        ):
            return False
        T_vps_odom = frozen_matrix(np.asarray(pose_to_matrix(localized.pose), dtype=np.float64))
        before = self._frames
        rebase = None
        if not self._vps_adopted:
            rebase = frozen_matrix(T_vps_odom @ np.linalg.inv(snapshot.T_map_odom))
            T_map_odom = frozen_matrix(rebase @ before.T_map_odom)
            upper = (
                frozen_matrix(T_map_odom @ np.linalg.inv(before.T_native_odom))
                if (before.T_native_odom is not None)
                else T_map_odom
            )
            identity = f"vps:{self._map_code}"
        else:
            if snapshot.native_map_id != before.native_map_id:
                return False
            upper = (
                frozen_matrix(T_vps_odom @ np.linalg.inv(snapshot.T_native_odom))
                if (snapshot.T_native_odom is not None)
                else T_vps_odom
            )
            T_map_odom = (
                frozen_matrix(upper @ before.T_native_odom)
                if (before.T_native_odom is not None)
                else upper
            )
            identity = before.shared_frame_id
        projection = self._apply_robot_anchor(anchor, T_map_odom)
        tag_projection = projection
        if rebase is not None:
            tag_projection = frozen_matrix(projection @ np.linalg.inv(rebase))
        preserve_tag_projection = rebase is None or anchor is not None
        self._robot_ts = ts
        self._robot_travel, self._robot_heading = travel, heading
        self._vps_adopted = True
        self._publish_frames(
            replace(
                before,
                shared_frame_id=identity,
                revision=before.revision + 1,
                T_map_odom=T_map_odom,
                T_map_native=upper,
                ts=ts,
                confidence=localized.confidence,
            ),
            rebase,
            tag_projection=tag_projection if preserve_tag_projection else None,
            preserve_submission=preserve_submission,
        )
        return True

    async def _robot(self) -> None:
        generation = self._odometry.generation
        try:
            sample = self._robot_images.newest(now_server=self._wall_clock())
            if sample is None or sample.source_generation != generation:
                self._robot_retry = self._clock() + 2
                return
            observation = sample.observation
            ts = observation.ts_server
            snapshot = sample.frames or self._frames
            pose = self._odometry.history.at_image_ts(ts)
            if ts <= self._last_robot_query_ts or pose is None:
                self._robot_retry = self._clock() + 2
                return
            async with asyncio.timeout(self._timeout):
                localized = await self._query(observation, snapshot)
            if generation != self._odometry.generation or self._has_tag_constraint():
                return
            self._last_robot_query_ts = ts
            if localized is None or localized.frame_id != "map" or localized.confidence < 0.5:
                self._robot_retry = self._clock() + 2
                return

            if self._commit_robot(
                localized,
                ts=ts,
                travel=sample.travel_m,
                heading=quaternion_yaw(pose.orientation),
                snapshot=snapshot,
                anchor=pose,
            ):
                logger.info(
                    "robot VPS correction committed",
                    capture_ts=ts,
                    odom_reference_id=snapshot.odom_reference_id,
                )
            else:
                self._robot_retry = self._clock() + 2
        except QueryDeferredError as exc:
            self._robot_retry = self._clock() + max(0.25, min(2, exc.retry_after_s))
        except Exception as exc:
            logger.warning("robot localization failed", error=type(exc).__name__, exc_info=True)
            self._robot_retry = self._clock() + 2

    async def _headset(
        self, key: str, client: Client, episode: CaptureEpisode, observation: Observation
    ) -> None:
        if self._clients.get(key) is not client or client.episode is not episode:
            return
        generation, snapshot, reference = (
            self._odometry.generation,
            episode.frames or self._frames,
            client.reference,
        )
        try:
            async with asyncio.timeout(self._timeout):
                localized = await self._query(observation, snapshot, client_id=key)
            if not self._current(
                key, client, episode, generation, reference, snapshot.shared_frame_id
            ):
                if client.episode is episode:
                    client.episode = None
                return
            if self._expire_capture(key, client, episode, self._clock()):
                return
            if localized is None or localized.frame_id != "map":
                self._finish(key, "failed", "headset_localization_failed")
                client.retry_at = self._clock() + 2
                return
            vps_tracking = np.asarray(pose_to_matrix(localized.pose), dtype=np.float64)
            baseline = client.alignment
            if not self._vps_adopted:
                if baseline is None:
                    self._finish(key, "deferred", "map_anchor_unavailable")
                    return
                rebase = vps_tracking @ np.linalg.inv(baseline.T_map_tracking)
                pose = self._odometry.history.at_server_ts(
                    observation.ts_server, fallback_to_latest=self._allow_latest_robot_pose
                )
                if pose is None or not self._commit_robot(
                    LocalizedPose(
                        matrix_to_pose(rebase @ snapshot.T_map_odom),
                        "map",
                        min(localized.confidence, baseline.confidence),
                    ),
                    ts=observation.ts_server,
                    travel=pose.travel_m,
                    heading=quaternion_yaw(pose.orientation),
                    snapshot=snapshot,
                    preserve_submission=(key, episode.id),
                ):
                    self._finish(key, "deferred", "map_anchor_unavailable")
                    return
            self._issue(
                key,
                client,
                episode,
                vps_tracking,
                "vps",
                localized.confidence,
                observation.ts_server,
            )
        except QueryDeferredError as exc:
            if client.episode is episode:
                self._finish(key, "deferred", exc.reason)
                client.retry_at = self._clock() + max(0.25, exc.retry_after_s)
        except Exception as exc:
            logger.warning("headset localization failed", error=type(exc).__name__, exc_info=True)
            if client.episode is episode:
                self._finish(key, "failed", "headset_localization_failed")
                client.retry_at = self._clock() + 2

    async def _tag(
        self,
        key: str,
        client: Client,
        episode: CaptureEpisode,
        observations: tuple[Observation, ...],
    ) -> None:
        if self._clients.get(key) is not client or client.episode is not episode:
            return
        generation, snapshot, reference = (
            self._odometry.generation,
            episode.frames or self._frames,
            client.reference,
        )
        baseline = client.alignment
        try:
            assert self._marker is not None
            marker = self._marker.snapshot()
            async with asyncio.timeout(self._timeout):
                result = await self._worker.run(lambda: marker.localize_tag(observations))
            if (
                self._clients.get(key) is not client
                or client.episode is not episode
                or client.reference != reference
                or not self._active(client)
            ):
                return
            if self._expire_capture(key, client, episode, self._clock()):
                return
            if episode.sighting_only or not self._current(
                key, client, episode, generation, reference, snapshot.shared_frame_id
            ):
                self._finish(key, "deferred", "reference_changed", sighting=result.sighting)
                return
            localized = result.alignment
            if localized is None and result.sighting is not None and not result.sighting_has_reference:
                client.retry_at = self._clock() + self._capture_retry_delay(client, episode)
                self._finish(key, "deferred", "capture_pose_unavailable", sighting=result.sighting)
                return
            if localized is None:
                tag_followup = (
                    episode.approach is None
                    and result.sighting is not None
                    and not episode.tag_followup
                )
                delay = (
                    APPROACH_INTERVAL_S if tag_followup else self._capture_retry_delay(client, episode)
                )
                client.retry_at = self._clock() + delay
                self._finish(
                    key, "deferred", "tag_unavailable", retry_after_s=delay,
                    tag_followup=tag_followup,
                )
                return
            if localized.frame_id != "odom":
                raise ValueError("marker reference must be odom")
            assert result.robot_pose is not None
            assert result.alignment_ts is not None
            ts = result.alignment_ts
            odom_tracking = np.asarray(pose_to_matrix(localized.pose), dtype=np.float64)
            if (
                baseline is not None
                and baseline.source == "vps"
                and client.alignment is baseline
                and client.travel_m - baseline.travel_m < self._headset_distance
            ):
                # An independently VPS-aligned headset may correct the robot edge.
                map_odom = baseline.T_map_tracking @ np.linalg.inv(odom_tracking)
                native = snapshot.T_native_odom
                upper = (
                    frozen_matrix(map_odom @ np.linalg.inv(native))
                    if native is not None
                    else frozen_matrix(map_odom)
                )
                before = self._frames
                if ts > self._robot_ts and before.native_map_id == snapshot.native_map_id:
                    self._robot_ts = ts
                    self._robot_travel = result.robot_pose.travel_m
                    self._robot_heading = quaternion_yaw(result.robot_pose.orientation)
                    composed = (
                        upper @ before.T_native_odom if before.T_native_odom is not None else upper
                    )
                    self._publish_frames(
                        replace(
                            before,
                            revision=before.revision + 1,
                            T_map_native=upper,
                            T_map_odom=frozen_matrix(composed),
                            ts=ts,
                            confidence=min(baseline.confidence, localized.confidence),
                        ),
                        tag_projection=self._apply_robot_anchor(result.robot_pose, composed),
                    )
                    self._tag_constraint = (key, baseline)
                    if client.manual:
                        # Explicit realignment clears the client's origin. Reissue
                        # the valid VPS origin after the tag corrects the robot.
                        self._issue(
                            key, client, episode, baseline.T_map_tracking, "vps",
                            baseline.confidence, ts, result.robot_pose,
                        )
                        if client.pending_alignment is not None:
                            self._tag_constraint = (key, self._issued[client.pending_alignment[0]])
                    else:
                        self._finish(key, "succeeded", "tag_aligned")
                else:
                    self._finish(key, "deferred", "reference_changed")
            else:
                # Preserve the shared robot anchor. The measured tag updates only this
                # headset's transform, using its current predicted robot pose at shutter.
                shift = np.eye(4)
                shift[:3, 3] = (
                    np.asarray(self.predicted_position(result.robot_pose)) - result.robot_pose.position
                )
                self._issue(
                    key,
                    client,
                    episode,
                    self._frames.T_map_odom @ shift @ odom_tracking,
                    "tag",
                    localized.confidence,
                    ts,
                    result.robot_pose,
                )
        except Exception as exc:
            logger.warning("tag localization failed", error=type(exc).__name__, exc_info=True)
            if client.episode is episode:
                self._finish(key, "failed", "tag_localization_failed")
                client.retry_at = self._clock() + self._capture_retry_delay(client, episode)
