"""Public shared-frame behavior and the single capture lifecycle."""

import asyncio
from dataclasses import replace
import json
import math
from types import SimpleNamespace
from unittest.mock import AsyncMock

import numpy as np
import pytest

from dimos.ar.async_execution import BoundedWorker
from dimos.ar.localization.coordinator import LocalizationCoordinator
from dimos.ar.localization.types import LocalizedPose, TagResult, TagSighting
from dimos.ar.localization.vps.admission import VpsAdmission
from dimos.ar.robot.odometry import PoseBuffer
from dimos.ar.spatial import frozen_matrix, transform_point
from dimos.ar.websocket.protocol import LocalizationCaptureProgress, LocalizationTracking, TimeSync
from dimos.msgs.geometry_msgs.PoseStamped import PoseStamped
from dimos.utils.transform_utils import matrix_to_pose
from test_support.localization import _observation


def transform(x=0, y=0, yaw=0):
    c, s = math.cos(yaw), math.sin(yaw)
    return np.array([[c, -s, 0, x], [s, c, 0, y], [0, 0, 1, 0], [0, 0, 0, 1]], dtype=float)


@pytest.fixture
async def setup(request):
    history = PoseBuffer()
    for ts in (99.9, 100.0, 100.1):
        history.push(PoseStamped(ts=ts, position=[0, 0, 0]), ts_server=ts)
    odometry = SimpleNamespace(
        generation=0, reference_id="odom1", history=history, travel=lambda: 0.0
    )
    local = SimpleNamespace(
        localize=lambda obs: LocalizedPose(matrix_to_pose(transform(1, 2)), "odom", 0.9)
    )
    def localize_tag(observations):
        ts = observations[-1].ts_server
        pose = history.at_server_ts(ts)
        alignment = local.localize(observations)
        sighting = TagSighting(matrix_to_pose(transform(2, 3)), ts)
        return TagResult(alignment if pose else None, pose, sighting, ts if pose else None)

    local.localize_tag = localize_tag
    local.snapshot = lambda: local
    worker = BoundedWorker()
    messages, changes = [], []
    vps = SimpleNamespace(localize=AsyncMock(return_value=None), close=AsyncMock())
    service = LocalizationCoordinator(
        odometry=odometry,
        robot_images=SimpleNamespace(newest=lambda **kw: None),
        marker=local,
        vps=vps,
        worker=worker,
        admission=VpsAdmission(),
        map_code="office",
        send=lambda key, text: messages.append((key, json.loads(text))),
        travel_threshold_m=0.75,
        heading_threshold_deg=30,
        marker_preference_s=3,
        headset_travel_threshold_m=10,
        timeout_s=0.05,
        go2_motion_prediction=getattr(request, "param", False),
        clock=lambda: 10.0,
        wall_clock=lambda: 100.0,
        on_frame_change=lambda frame, rebase: changes.append((frame, rebase)),
    )
    service.connect("client")
    client = service._clients["client"]
    client.reference, client.active, client.seen_at = "tracking1", True, 10.0
    yield SimpleNamespace(
        service=service,
        client=client,
        local=local,
        worker=worker,
        messages=messages,
        changes=changes,
        odometry=odometry,
        vps=vps,
    )
    await service.close()
    worker.close()


def results(f):
    return [body for _, body in f.messages if body["type"] == "localization_result"]


async def tag(f):
    episode = f.service._request("client", f.client, "robot")
    episode.capture_ts = 100.0
    await f.service._tag("client", f.client, episode, (_observation(100.0),))
    return episode


def acknowledge(f):
    result = results(f)[-1]
    f.service.progress(
        LocalizationTracking(
            tracking_reference_id="tracking1",
            travel_m=0.0,
            active=True,
            alignment_id=result["alignment_id"],
        ),
        "client",
        TimeSync(ts_client=0.0, ts_server=0.0),
    )


async def test_tag_immediately_returns_one_shared_result_and_keeps_provenance(setup):
    f = setup
    await tag(f)
    result = results(f)[-1]
    assert result["position"] == [1.0, 2.0, 0.0]
    assert result["shared_frame_id"] == "session:odom1"
    assert result["tracking_reference_id"] == "tracking1"
    assert "map_alignment" not in result and "map_transform" not in result
    acknowledge(f)
    assert f.client.alignment.source == "tag"
    assert not f.service._headset_due(f.client)
    assert not f.vps.localize.called


async def test_tag_result_echoes_batch_timestamp_when_newest_frame_misses(setup):
    f = setup
    localize = f.local.localize_tag
    f.local.localize_tag = lambda observations: localize(observations[:-1])
    episode = f.service._request("client", f.client, "robot")
    f.service.progress(
        LocalizationCaptureProgress(episode.id, "submitted", 0.0, capture_ts=50.1),
        "client",
        TimeSync(ts_client=50.0, ts_server=100.0),
    )
    f.service.observations(tuple(_observation(ts) for ts in (99.9, 100.0, 100.1)), "client")
    await asyncio.gather(*f.service._tag_jobs)
    result, = results(f)
    assert result["ts"] == pytest.approx(100.1)
    acknowledge(f)
    assert f.client.alignment.ts == 100.0


def report_capture(f, episode, phase, ts=None):
    f.service.progress(
        LocalizationCaptureProgress(episode.id, phase, 0.0, capture_ts=ts),
        "client",
        TimeSync(ts_client=0.0, ts_server=0.0),
    )


async def test_bulk_before_submitted_is_consumed_once(setup):
    f = setup
    episode = f.service._request("client", f.client, "robot")
    first = (_observation(100.0),)
    f.service.observations(first, "client")
    f.service.observations((_observation(100.1),), "client")
    assert not f.service._tag_jobs
    report_capture(f, episode, "capturing")
    report_capture(f, episode, "waiting")
    assert episode.phase == "capturing"

    report_capture(f, episode, "submitted", 100.0)
    deadline = episode.deadline
    report_capture(f, episode, "submitted", 100.1)
    report_capture(f, episode, "unavailable")
    f.service.observations(first, "client")
    assert episode.phase == "processing"
    assert episode.deadline == deadline
    assert episode.early_batch is None
    assert len(f.service._tag_jobs) == 1

    await asyncio.gather(*f.service._tag_jobs)
    assert [result["ts"] for result in results(f)] == [100.0]


async def test_early_batch_freshness_is_checked_when_submitted_arrives(setup):
    f = setup
    episode = f.service._request("client", f.client, "robot")
    f.service.observations((_observation(100.0),), "client")
    f.service._wall_clock = lambda: 102.01

    report_capture(f, episode, "submitted", 100.0)

    assert not f.service._tag_jobs
    assert f.client.episode is None
    assert f.messages[-1][1]["reason"] == "fresh_capture_required"


async def test_mismatched_submission_discards_early_batch_and_ignores_duplicate(setup):
    f = setup
    episode = f.service._request("client", f.client, "robot")
    f.service.observations((_observation(100.0),), "client")
    report_capture(f, episode, "submitted", 100.1)
    deadline = episode.deadline
    f.service._clock = lambda: 10.01
    report_capture(f, episode, "submitted", 100.0)
    f.service.observations((_observation(100.0),), "client")

    assert episode.early_batch is None
    assert episode.deadline == deadline
    assert not f.service._tag_jobs
    f.service.observations((_observation(100.1),), "client")
    await asyncio.gather(*f.service._tag_jobs)
    assert [result["ts"] for result in results(f)] == [100.1]


@pytest.mark.parametrize("retire", ["timeout", "replacement", "tracking", "manual"])
async def test_early_batch_cannot_cross_episode_boundary(setup, retire):
    f = setup
    episode = f.service._request("client", f.client, "robot")
    report_capture(f, episode, "capturing")
    f.service.observations((_observation(100.0),), "client")
    if retire == "timeout":
        f.service._clock = lambda: 10.1
        report_capture(f, episode, "submitted", 100.0)
        assert f.messages[-1][1]["reason"] == "capture_timeout"
    elif retire == "tracking":
        f.service.progress(LocalizationTracking("tracking2", 0.0, True), "client", TimeSync(0, 0))
    elif retire == "manual":
        f.service.manual("client")

    if retire != "manual":
        f.service._request("client", f.client, "robot")
    replacement = f.client.episode
    assert replacement is not episode
    report_capture(f, episode, "submitted", 100.0)
    report_capture(f, replacement, "submitted", 100.0)

    assert replacement.phase == "submitted"
    assert not f.service._tag_jobs


async def test_tag_result_after_capture_deadline_expires_before_poll(setup):
    f = setup
    episode = f.service._request("client", f.client, "robot")
    report_capture(f, episode, "submitted", 100.0)
    f.service.observations((_observation(100.0),), "client")
    f.service._clock = lambda: 10.1

    await asyncio.gather(*f.service._tag_jobs)

    assert not results(f)
    assert f.client.episode is None
    assert f.messages[-1][1]["reason"] == "capture_timeout"


async def test_manual_replaces_processing_episode_without_applying_its_result(setup):
    f = setup
    f.service.manual("client")
    prior = f.client.episode
    report_capture(f, prior, "submitted", 100.0)
    f.service.observations((_observation(100.0),), "client")

    f.service.manual("client")
    replacement = f.client.episode
    await asyncio.gather(*f.service._tag_jobs)

    assert not results(f)
    assert replacement is not prior and replacement.ungated
    assert f.client.episode is replacement


async def test_restoring_origin_retires_manual_scan_but_tracking_heartbeat_does_not(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    f.service.manual("client")
    acknowledge(f)
    assert f.client.manual
    f.service.progress(
        LocalizationTracking(tracking_reference_id="tracking1", travel_m=0.0, active=True),
        "client",
        TimeSync(ts_client=0.0, ts_server=0.0),
    )
    acknowledge(f)
    assert not f.client.manual
    assert f.client.episode is None
    assert not f.service._headset_due(f.client)


async def test_skip_restores_issued_origin_after_reconnect_during_manual_capture(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    baseline = f.client.alignment
    f.service.disconnect("client")
    f.service.connect("client")
    f.service.progress(
        LocalizationTracking(tracking_reference_id="tracking1", travel_m=0.0, active=True),
        "client",
        TimeSync(ts_client=0.0, ts_server=0.0),
    )
    f.service.manual("client")
    acknowledge(f)
    current = f.service._clients["client"]
    assert current.alignment is baseline
    assert not current.manual
    assert current.episode is None


async def test_manual_retires_pending_alignment_and_ignores_its_ack(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    accepted = f.client.alignment
    await tag(f)

    f.service.manual("client")
    episode = f.client.episode
    acknowledge(f)

    assert f.client.pending_alignment is None
    assert f.client.alignment is accepted
    assert f.client.manual
    assert f.client.episode is episode and episode.ungated


async def test_partial_tag_schedules_one_fast_ungated_followup_before_cloud_fallback(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    f.local.localize_tag = lambda _: TagResult(
        None, None, TagSighting(matrix_to_pose(transform(2, 3)), 100.0),
        sighting_has_reference=True,
    )
    await tag(f)

    assert len(results(f)) == 1
    assert f.messages[-1][1]["reason"] == "tag_unavailable"
    assert f.messages[-1][1]["retry_after_s"] == 0.5
    assert f.client.retry_at == 10.5
    f.service._clock = lambda: 10.49
    f.service._tick()
    assert f.client.episode is None

    f.service._clock = lambda: 10.5
    f.service._tick()
    followup = f.client.episode
    assert followup is not None and followup.ungated
    followup.capture_ts = 100.0
    await f.service._tag("client", f.client, followup, (_observation(100.0),))

    assert len(results(f)) == 1
    assert f.messages[-1][1]["retry_after_s"] == 2.0
    assert f.client.retry_at == 12.5
    assert f.client.fallback == "robot"


@pytest.mark.parametrize(
    ("aligned", "manual", "marker_only", "delay"),
    [(False, False, True, 0.5), (False, False, False, 2.0), (True, False, True, 2.0),
     (True, True, False, 0.5)],
)
async def test_tag_miss_reports_actual_retry_cooldown(setup, aligned, manual, marker_only, delay):
    f = setup
    if aligned:
        await tag(f)
        acknowledge(f)
    if marker_only:
        f.service._vps = None
    if manual:
        f.service.manual("client")
    f.local.localize_tag = lambda _: TagResult(None, None, None)

    await tag(f)

    assert f.messages[-1][1]["reason"] == "tag_unavailable"
    assert f.messages[-1][1]["retry_after_s"] == delay
    assert f.client.retry_at == 10.0 + delay


async def test_native_insertion_preserves_pose_then_updates_only_lower_edge(setup):
    f = setup
    upper = transform(4, 5, 0.2)
    assert f.service.on_native_reference(upper, ts_server=100, native_map_id="room")
    np.testing.assert_allclose(f.service.frames.T_map_odom, np.eye(4), atol=1e-12)
    first_upper = f.service.frames.T_map_native
    updated = transform(5, 6, 0.3)
    assert f.service.on_native_reference(updated, ts_server=101, native_map_id="room")
    np.testing.assert_allclose(f.service.frames.T_map_odom, first_upper @ updated)
    revision = f.service.frames.revision
    assert not f.service.on_native_reference(updated, ts_server=102, native_map_id="room")
    assert f.service.frames.revision == revision
    assert not f.service.on_native_reference(upper, ts_server=99, native_map_id="room")


async def test_native_rejects_tilt_and_snapshot_is_deeply_immutable(setup):
    f = setup
    tilted = np.eye(4)
    angle = math.radians(10)
    tilted[1:3, 1:3] = [[math.cos(angle), -math.sin(angle)], [math.sin(angle), math.cos(angle)]]
    assert not f.service.on_native_reference(tilted, ts_server=100, native_map_id="room")
    with pytest.raises(ValueError):
        f.service.frames.T_map_odom[0, 3] = 9
    raw = transform(1)
    copy = replace(f.service.frames, T_map_odom=raw)
    raw[0, 3] = 9
    assert copy.T_map_odom[0, 3] == 1


async def test_adoption_rebases_existing_alignment_once_without_changing_tag_source(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    before = f.service.frames
    T = transform(3, -2, 0.4)
    assert f.service._commit_robot(
        LocalizedPose(matrix_to_pose(T), "map", 0.9), ts=100, travel=0, heading=0, snapshot=before
    )
    assert f.service.frames.shared_frame_id == "vps:office"
    assert len([change for change in f.changes if change[1] is not None]) == 1
    np.testing.assert_allclose(f.client.alignment.T_map_tracking, T @ transform(1, 2))
    assert f.client.alignment.source == "tag"
    assert f.messages[-1][1]["rebase"]["previous_shared_frame_id"] == "session:odom1"
    assert f.service._commit_robot(
        LocalizedPose(matrix_to_pose(transform(4)), "map", 0.9),
        ts=101,
        travel=0,
        heading=0,
        snapshot=f.service.frames,
    )
    assert len([change for change in f.changes if change[1] is not None]) == 1


async def test_vps_uses_capture_native_edge_then_composes_latest_native_edge(setup):
    f = setup
    native = transform(2, 3, 0.3)
    f.service.on_native_reference(native, ts_server=99, native_map_id="room")
    f.service._commit_robot(
        LocalizedPose(matrix_to_pose(transform(10)), "map", 0.9),
        ts=100,
        travel=0,
        heading=0,
        snapshot=f.service.frames,
    )
    capture = f.service.frames
    newest = transform(3, 4, 0.5)
    f.service.on_native_reference(newest, ts_server=101, native_map_id="room")
    vps = transform(20, 30, 0.8)
    f.service._commit_robot(
        LocalizedPose(matrix_to_pose(vps), "map", 0.9),
        ts=102,
        travel=0,
        heading=0,
        snapshot=capture,
    )
    expected_upper = vps @ np.linalg.inv(capture.T_native_odom)
    np.testing.assert_allclose(f.service.frames.T_map_native, expected_upper)
    np.testing.assert_allclose(f.service.frames.T_map_odom, expected_upper @ newest)
    np.testing.assert_allclose(f.service.frames.T_native_odom, newest)


async def test_first_headset_vps_requires_independent_alignment_then_can_adopt(setup):
    f = setup
    f.vps.localize.return_value = LocalizedPose(matrix_to_pose(transform(10, 20)), "map", 0.9)
    episode = f.service._request("client", f.client, "headset")
    await f.service._headset("client", f.client, episode, _observation(100.0))
    assert not results(f)
    assert f.service.frames.shared_frame_id == "session:odom1"
    await tag(f)
    acknowledge(f)
    episode = f.service._request("client", f.client, "headset")
    episode.capture_ts = 100.0
    await f.service._headset("client", f.client, episode, _observation(100.0))
    assert results(f)[-1]["position"] == [10.0, 20.0, 0.0]
    assert f.service.frames.shared_frame_id == "vps:office"


@pytest.mark.parametrize("retire", ["source", "tracking", "disconnect", "replacement", "timeout"])
async def test_late_vps_results_cannot_cross_retired_episode(setup, retire):
    f = setup
    f.service._vps_adopted = True
    started, release = asyncio.Event(), asyncio.Event()

    async def query(_observations):
        started.set()
        await release.wait()
        return LocalizedPose(matrix_to_pose(transform(1)), "map", 0.9)

    f.vps.localize.side_effect = query
    episode = f.service._request("client", f.client, "headset")
    task = asyncio.create_task(f.service._headset("client", f.client, episode, _observation(100.0)))
    await started.wait()
    if retire == "source":
        f.odometry.generation += 1
    elif retire == "tracking":
        f.client.reference = "other"
    elif retire == "disconnect":
        f.service.disconnect("client")
    elif retire == "replacement":
        f.service._request("client", f.client, "headset")
    else:
        await asyncio.sleep(0.06)
    release.set()
    await task
    assert not results(f)


async def test_pending_replacement_preserves_accepted_alignment_until_matching_ack(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    accepted = f.client.alignment
    await tag(f)
    assert f.client.alignment is accepted
    first = results(f)[0]
    f.service.progress(
        LocalizationTracking(
            tracking_reference_id="tracking1",
            travel_m=0,
            active=True,
            alignment_id=first["alignment_id"],
        ),
        "client",
        TimeSync(ts_client=0.0, ts_server=0.0),
    )
    assert f.client.pending_alignment is not None
    acknowledge(f)
    assert f.client.pending_alignment is None
    assert f.client.alignment.id != accepted.id


async def test_local_capture_runs_while_cloud_busy_and_checks_capture_timestamp(setup):
    f = setup
    blocked = asyncio.Event()
    f.service._cloud_task = f.service._spawn(blocked.wait())
    f.service._tick()
    assert f.client.episode.purpose == "robot"
    episode = f.client.episode
    episode.phase, episode.capture_ts = "submitted", 99.8
    f.service.observations((_observation(100.0),), "client")
    assert episode.phase == "submitted"
    episode.capture_ts = 100.0
    f.service.observations((_observation(100.0),), "client")
    await asyncio.sleep(0.02)
    assert results(f)
    blocked.set()


async def test_capture_watchdog_allows_client_los_wait_and_does_not_extend_on_wait(setup):
    from dimos.ar.websocket.protocol import LocalizationCaptureProgress

    f = setup
    episode = f.service._request("client", f.client, "robot")
    deadline = episode.deadline
    assert deadline > 13
    f.service.progress(
        LocalizationCaptureProgress(episode_id=episode.id, phase="waiting", travel_m=0),
        "client",
        TimeSync(ts_client=0.0, ts_server=0.0),
    )
    f.service.progress(
        LocalizationCaptureProgress(episode_id=episode.id, phase="waiting", travel_m=0),
        "client",
        TimeSync(ts_client=0.0, ts_server=0.0),
    )
    assert episode.deadline == deadline


async def test_tag_only_gate_miss_gets_one_any_angle_capture(setup):
    f = setup
    f.service._vps = None
    f.service._request("client", f.client, "robot")
    f.service._finish("client", "deferred", "capture_unavailable")
    f.service._tick()
    retry = f.client.episode
    assert retry is not None and retry.ungated
    f.service._finish("client", "deferred", "capture_unavailable")
    assert f.client.fallback is None


async def test_mixed_mode_keeps_robot_vps_fallback_after_gate_miss(setup):
    f = setup
    f.service._vps_adopted = True
    f.service._request("client", f.client, "robot")
    f.service._finish("client", "deferred", "capture_unavailable")
    f.service._robot_retry = 20
    f.service._tick()
    assert f.client.fallback == "robot"
    assert f.client.episode is None
    assert f.service._cloud_task is None
    f.service._robot_retry = 0
    f.service._tick()
    assert f.service._cloud_task is not None
    assert f.client.episode is None


async def test_capture_watchdog_retires_inactive_episode(setup):
    f = setup
    episode = f.service._request("client", f.client, "robot")
    f.client.active = False
    f.service._clock = lambda: episode.deadline + 1
    f.service._tick()
    assert f.client.episode is None
    assert f.messages[-1][1]["reason"] == "capture_timeout"


async def test_shutdown_waits_for_owned_jobs_before_closing_provider(setup):
    f = setup
    order = []

    async def job():
        try:
            await asyncio.Event().wait()
        finally:
            order.append("job")

    f.service._spawn(job())
    await asyncio.sleep(0)
    f.vps.close.side_effect = lambda: order.append("vps")
    await f.service.close()
    assert order == ["job", "vps"]


async def test_missing_live_pose_reports_once_and_starts_headset_capture(setup):
    f = setup
    f.odometry.history.clear()
    f.service._tick()
    f.service._tick()
    unavailable = [b for _, b in f.messages if b.get("reason") == "robot_pose_unavailable"]
    assert len(unavailable) == 1
    episode = f.client.episode
    assert episode is not None and episode.purpose == "robot"
    f.odometry.history.push(PoseStamped(ts=100, position=[0, 0, 0]), ts_server=100)
    f.service._tick()
    assert f.client.episode is episode
    assert any(b.get("reason") == "robot_pose_available" for _, b in f.messages)


async def test_missing_capture_pose_does_not_report_live_telemetry_loss(setup):
    f = setup
    await f.service._tag(
        "client", f.client, f.service._request("client", f.client, "robot"), (_observation(96),)
    )

    assert results(f) == []
    status = f.messages[-1][1]
    assert status["reason"] == "capture_pose_unavailable"
    assert status["episode_id"]
    assert status["base_sighting"]["ts"] == 96
    assert status["base_sighting"]["tracking_reference_id"] == "tracking1"
    assert status["base_sighting"]["position"] == [2, 3, 0]
    assert f.odometry.history.at_server_ts(100) is not None


async def test_robot_link_loss_preserves_private_sighting_without_aligning(setup):
    f = setup
    f.service.connect("observer")
    episode = f.service._request("client", f.client, "robot")
    assert episode is not None
    f.service.retire_pending()

    await f.service._tag("client", f.client, episode, (_observation(100),))

    assert results(f) == []
    recipient, status = f.messages[-1]
    assert recipient == "client"
    assert status["base_sighting"]["ts"] == 100
    assert f.service.frames.revision == 0


async def test_capture_travel_not_completion_travel_controls_refresh(setup):
    f = setup
    episode = f.service._request("client", f.client, "robot")
    episode.travel_m = 3
    episode.capture_ts = 100.0
    await f.service._tag("client", f.client, episode, (_observation(100),))
    f.client.travel_m = 13
    result = results(f)[-1]
    f.service.progress(
        LocalizationTracking(
            tracking_reference_id="tracking1",
            travel_m=13,
            active=True,
            alignment_id=result["alignment_id"],
        ),
        "client",
        TimeSync(0, 0),
    )
    assert f.client.alignment.travel_m == 3
    assert f.service._headset_due(f.client)


async def test_tag_correction_requires_independent_vps_provenance(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    revision = f.service.frames.revision
    await tag(f)
    assert f.service.frames.revision == revision
    acknowledge(f)
    f.client.alignment = replace(
        f.client.alignment, source="vps", T_map_tracking=frozen_matrix(transform(4, 5))
    )
    accepted = f.client.alignment
    await tag(f)
    np.testing.assert_allclose(
        f.service.frames.T_map_odom, accepted.T_map_tracking @ np.linalg.inv(transform(1, 2))
    )
    assert f.service.frames.revision == revision + 1


async def test_expired_replacement_keeps_accepted_baseline(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    accepted = f.client.alignment
    await tag(f)
    pending, _ = f.client.pending_alignment
    f.client.pending_alignment = (pending, 9)
    assert not f.service._headset_due(f.client)
    assert f.client.alignment is accepted
    assert f.client.pending_alignment is None


async def test_failed_provider_keeps_accepted_origin(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    accepted = f.client.alignment
    f.local.localize = lambda obs: (_ for _ in ()).throw(ValueError("broken capture"))
    await tag(f)
    assert f.client.alignment is accepted
    assert f.client.retry_at == 12
    f.service.disconnect("client")
    f.service._tick()
    assert "client" not in f.service._clients


async def test_replay_can_use_final_retained_pose(setup):
    f = setup
    f.service._allow_latest_robot_pose = True
    f.service._wall_clock = lambda: 1000
    f.service._tick()
    assert f.client.episode.purpose == "robot"


async def test_randomized_native_vps_composition_roundtrips(setup):
    f = setup
    random = np.random.default_rng(17)
    for index in range(20):
        native = transform(*random.uniform(-5, 5, 2), random.uniform(-math.pi, math.pi))
        f.service.on_native_reference(native, ts_server=100 + index, native_map_id="room")
        snapshot = f.service.frames
        vps = transform(*random.uniform(-5, 5, 2), random.uniform(-math.pi, math.pi))
        f.service._commit_robot(
            LocalizedPose(matrix_to_pose(vps), "map", 0.9),
            ts=100 + index,
            travel=0,
            heading=0,
            snapshot=snapshot,
        )
        np.testing.assert_allclose(f.service.frames.T_map_odom, vps, atol=1e-12)
        point = np.r_[random.uniform(-5, 5, 3), 1]
        np.testing.assert_allclose(
            f.service.frames.T_odom_map @ f.service.frames.T_map_odom @ point, point, atol=1e-12
        )


@pytest.mark.parametrize("setup", [True], indirect=True)
async def test_go2_native_correction_reanchors_scaled_motion_without_moving_headset(setup):
    service = setup.service
    history = setup.odometry.history
    service.predicted_position(history.at_server_ts(100.0))
    pose = history.push(PoseStamped(ts=100.2, position=[0.8, 0, 0]))
    assert service.predicted_position(pose) == pytest.approx((1, 0, 0))
    assert service.on_native_reference(transform(10, 0), ts_server=100.2, native_map_id="room")
    np.testing.assert_allclose(service.frames.T_map_odom, np.eye(4))
    assert service.predicted_position(pose) == pytest.approx((1, 0, 0))

    assert service.on_native_reference(transform(10.3, 0), ts_server=100.21, native_map_id="room")
    edge = service.frames.T_map_odom
    assert transform_point(edge, service.predicted_position(pose)) == pytest.approx((1.1, 0, 0))
    later = history.push(PoseStamped(ts=100.3, position=[1.2, 0, 0]))
    assert transform_point(edge, service.predicted_position(later)) == pytest.approx((1.6, 0, 0))
    assert later.position == pytest.approx((1.2, 0, 0))
    assert all(rebase is None for _, rebase in setup.changes)


@pytest.mark.parametrize("setup", [True], indirect=True)
async def test_go2_fix_replaces_prediction_at_capture_time_and_scales_only_later_move(setup):
    service = setup.service
    shutter = setup.odometry.history.at_image_ts(100.0)
    start = replace(shutter, position=(-1.6, 0, 0.1), ts_server=99.0)
    current = replace(shutter, position=(0.4, -0.8, 0.2), ts_server=100.1)
    assert service.predicted_position(start) == start.position
    assert service.predicted_position(shutter) == pytest.approx((0.4, 0, 0))
    assert service.predicted_position(current) == pytest.approx((0.9, -1.0, 0.2))

    measured_edge = transform(20, 3, math.pi / 2)
    assert service._commit_robot(
        LocalizedPose(matrix_to_pose(measured_edge), "map", 0.9),
        ts=shutter.ts_server,
        travel=0,
        heading=0,
        snapshot=service.frames,
        anchor=shutter,
    )
    frames = service.frames
    assert transform_point(frames.T_map_odom, service.predicted_position(shutter)) == pytest.approx(
        (20, 3, 0)
    )
    assert transform_point(frames.T_map_odom, service.predicted_position(current)) == pytest.approx(
        (21, 3.5, 0.2)
    )
    native_projection = transform_point(frames.T_map_odom, current.position)
    assert native_projection == pytest.approx((20.8, 3.4, 0.2))
    assert transform_point(frames.T_odom_map, native_projection) == pytest.approx(current.position)
    assert setup.odometry.history.at_image_ts(100.0) is shutter

    service.reset()
    assert service.predicted_position(current) == current.position


@pytest.mark.parametrize("setup", [True], indirect=True)
async def test_go2_tag_only_fix_corrects_headset_projection_without_changing_shared_prediction(setup):
    service = setup.service
    shutter = setup.odometry.history.at_image_ts(100.0)
    start = replace(shutter, position=(-1.6, 0, 0), ts_server=99.0)
    current = replace(shutter, position=(0.4, 0, 0), ts_server=100.1)
    service.predicted_position(start)
    shared_at_shutter = service.predicted_position(shutter)
    shared_current = service.predicted_position(current)

    await tag(setup)
    acknowledge(setup)

    assert service.predicted_position(shutter) == shared_at_shutter
    assert service.predicted_position(current) == shared_current
    T_tracking_map = np.linalg.inv(setup.client.alignment.T_map_tracking)
    assert transform_point(T_tracking_map, shared_at_shutter) == pytest.approx((-1, -2, 0))
    assert transform_point(T_tracking_map, shared_current) == pytest.approx((-0.5, -2, 0))

    # A robot-only map update and rebase must preserve the measured headset-relative pose.
    assert service._commit_robot(
        LocalizedPose(matrix_to_pose(transform(20, 3, math.pi / 2)), "map", 0.9),
        ts=shutter.ts_server,
        travel=0,
        heading=0,
        snapshot=service.frames,
        anchor=shutter,
    )
    updated_shared = transform_point(service.frames.T_map_odom, service.predicted_position(current))
    T_tracking_map = np.linalg.inv(setup.client.alignment.T_map_tracking)
    assert transform_point(T_tracking_map, updated_shared) == pytest.approx((-0.5, -2, 0))


async def test_large_headset_vps_correction_applies_on_first_result(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    assert f.service._commit_robot(
        LocalizedPose(matrix_to_pose(transform()), "map", 0.9),
        ts=100.0,
        travel=0,
        heading=0,
        snapshot=f.service.frames,
    )
    f.vps.localize.return_value = LocalizedPose(matrix_to_pose(transform(2, 2)), "map", 0.9)
    episode = f.service._request("client", f.client, "headset")
    episode.capture_ts = 100.01
    await f.service._headset("client", f.client, episode, _observation(100.01))

    assert len(results(f)) == 2
    assert results(f)[-1]["position"] == [2.0, 2.0, 0.0]


async def test_large_robot_vps_correction_applies_on_first_result(setup):
    f = setup
    assert f.service._commit_robot(
        LocalizedPose(matrix_to_pose(transform()), "map", 0.9),
        ts=99.9,
        travel=0,
        heading=0,
        snapshot=f.service.frames,
    )
    accepted = f.service.frames
    f.vps.localize.return_value = LocalizedPose(matrix_to_pose(transform(0.9)), "map", 0.9)

    sample = SimpleNamespace(
        observation=_observation(100.01), source_generation=0, frames=accepted, travel_m=0.0
    )
    f.service._robot_images.newest = lambda **_: sample
    await f.service._robot()

    assert f.service.frames.revision == accepted.revision + 1
    assert transform_point(f.service.frames.T_map_odom, (0, 0, 0)) == pytest.approx((0.9, 0, 0))


async def test_headset_vps_miss_retries_tag_without_line_of_sight_gate(setup):
    f = setup
    episode = f.service._request("client", f.client, "headset")
    episode.capture_ts = 100.0
    await f.service._headset("client", f.client, episode, _observation(100.0))

    f.client.retry_at = 0
    f.service._tick()

    request = f.messages[-1][1]
    assert request["type"] == "localization_observations_request"
    assert request["purpose"] == "robot"
    assert request["capture_policy"] == "any_angle"


async def test_manual_tag_realign_reissues_headset_origin_after_robot_correction(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    f.client.alignment = replace(f.client.alignment, source="vps")
    prior = f.client.alignment
    f.service.manual("client")
    episode = f.client.episode
    episode.capture_ts = 100.0

    await f.service._tag("client", f.client, episode, (_observation(100.0),))

    result = results(f)[-1]
    assert result["alignment_id"] != prior.id
    assert result["frame_revision"] == f.service.frames.revision == 1
    acknowledge(f)
    assert f.client.alignment.source == "vps"
    np.testing.assert_allclose(f.client.alignment.T_map_tracking, prior.T_map_tracking)



def approach_tracking(f, elapsed, x, *, age=0.0, z=0.0, alignment_id=None):
    f.service._clock = lambda: 10.0 + elapsed
    f.service._wall_clock = lambda: 100.0 + elapsed
    ts = 100.0 + elapsed
    f.odometry.history.push(PoseStamped(ts=ts, position=[0, 0, 0]), ts_server=ts)
    f.service.progress(
        LocalizationTracking(
            "tracking1", 0.0, True, alignment_id or results(f)[-1]["alignment_id"],
            (x - 1.0, -2.0, z), ts - age,
        ),
        "client", TimeSync(0, 0),
    )


async def complete_approach_capture(f):
    episode = f.client.episode
    assert episode is not None
    ts = f.service._wall_clock()
    report_capture(f, episode, "submitted", ts)
    f.service.observations(tuple(_observation(ts - offset) for offset in (0.02, 0.01, 0)), "client")
    await asyncio.gather(*f.service._tag_jobs)


async def test_tag_approach_requires_fresh_horizontal_crossing_and_stops_on_success(setup):
    f = setup
    f.service._vps = None
    await tag(f)
    acknowledge(f)
    approach_tracking(f, 0.1, 1.0, z=12.0)
    f.service._tick()
    assert f.client.episode is None
    approach_tracking(f, 0.2, 4.0, age=2.0)
    approach_tracking(f, 0.3, 1.0)
    f.service._tick()
    assert f.client.episode is None

    approach_tracking(f, 0.4, 3.0)
    approach_tracking(f, 0.5, 2.5)
    f.service._tick()
    assert f.client.episode is None
    approach_tracking(f, 0.6, 2.0, z=12.0)
    f.service._tick()
    request = f.messages[-1][1]
    assert request["type"] == "localization_observations_request"
    assert request["capture_policy"] == "any_angle"
    assert request["observation_count"] == 3
    await complete_approach_capture(f)
    assert len(results(f)) == 2
    assert f.client.approach is None

    approach_tracking(f, 0.7, 1.0)
    approach_tracking(f, 1.3, 1.0)
    f.service._tick()
    assert f.client.episode is None
    approach_tracking(f, 4.0, 3.0)
    approach_tracking(f, 4.1, 1.0)
    f.service._tick()
    assert f.client.episode is not None


@pytest.mark.parametrize(
    "sightings", [("miss",) * 3, ("partial", "unreferenced", "miss"), ("partial",) * 3]
)
async def test_tag_approach_retries_only_twice_and_drift_still_runs(setup, sightings):
    f = setup
    f.service._vps = None
    await tag(f)
    acknowledge(f)
    approach_tracking(f, 0.1, 3.1)
    elapsed = 0.2
    approach_tracking(f, elapsed, 1.9)
    f.service._tick()
    for attempt, sighting in enumerate(sightings):
        request = f.messages[-1][1]
        assert request["type"] == "localization_observations_request"
        assert request["capture_policy"] == "any_angle"
        assert request["observation_count"] == 3
        f.local.localize_tag = lambda observations, sighting=sighting: TagResult(
            None, None,
            TagSighting(matrix_to_pose(transform(2, 3)), observations[-1].ts_server)
            if sighting != "miss" else None,
            sighting_has_reference=sighting == "partial",
        )
        await complete_approach_capture(f)
        assert f.messages[-1][1]["reason"] == (
            "capture_pose_unavailable" if sighting == "unreferenced" else "tag_unavailable"
        )
        if attempt < 2:
            assert f.messages[-1][1]["retry_after_s"] == 0.5
            approach_tracking(f, elapsed + 0.49, 1.9)
            f.service._tick()
            assert f.client.episode is None
            elapsed += 0.51
            approach_tracking(f, elapsed, 1.9)
            f.service._tick()

    assert len(results(f)) == 1
    approach_tracking(f, elapsed + 2.1, 1.9)
    f.service._tick()
    assert f.client.episode is None

    f.odometry.travel = lambda: 0.8
    f.service._tick()
    assert f.messages[-1][1]["capture_policy"] == "robot_los_preferred"


async def test_tag_approach_does_not_retry_from_a_stale_sample(setup):
    f = setup
    f.service._vps = None
    await tag(f)
    acknowledge(f)
    f.local.localize_tag = lambda observations: TagResult(None, None, None)
    approach_tracking(f, 0.1, 3.1)
    approach_tracking(f, 0.2, 1.9)
    f.service._tick()
    await complete_approach_capture(f)
    f.service._clock = lambda: 10.8
    f.service._wall_clock = lambda: 100.8
    f.service._tick()
    assert f.client.episode is None
    approach_tracking(f, 1.8, 1.9, age=1.6)
    f.service._tick()
    assert f.client.episode is None
    approach_tracking(f, 1.9, 1.9)
    f.service._tick()
    assert f.client.episode is None


async def test_tag_approach_ack_timeout_returns_to_drift_policy(setup):
    f = setup
    f.service._vps = None
    await tag(f)
    acknowledge(f)
    approach_tracking(f, 0.1, 3.1)
    approach_tracking(f, 0.2, 1.9)
    f.service._tick()
    baseline_id = results(f)[-1]["alignment_id"]
    await complete_approach_capture(f)
    assert results(f)[-1]["alignment_id"] != baseline_id

    f.odometry.travel = lambda: 0.8
    approach_tracking(f, 3.19, 1.9, alignment_id=baseline_id)
    f.service._tick()
    assert f.client.episode is None
    approach_tracking(f, 3.21, 1.9, alignment_id=baseline_id)
    f.service._tick()
    assert f.messages[-1][1]["capture_policy"] == "robot_los_preferred"


@pytest.mark.parametrize("queued_retry", [False, True])
async def test_manual_localization_retires_approach_attempts(setup, queued_retry):
    f = setup
    f.service._vps = None
    await tag(f)
    acknowledge(f)
    approach_tracking(f, 0.1, 3.1)
    approach_tracking(f, 0.2, 1.9)
    f.service._tick()
    if queued_retry:
        f.local.localize_tag = lambda observations: TagResult(None, None, None)
        await complete_approach_capture(f)
        assert f.messages[-1][1]["retry_after_s"] == 0.5
    previous = f.client.episode
    f.service.manual("client")
    assert f.client.episode is not previous
    assert f.client.episode.approach is None


async def test_vps_mode_ignores_tag_approach_crossing(setup):
    f = setup
    await tag(f)
    acknowledge(f)
    approach_tracking(f, 0.1, 3.1)
    approach_tracking(f, 0.2, 1.9)
    f.service._tick()
    request = f.messages[-1][1]
    assert request["purpose"] == "headset"
    assert request["observation_count"] == 1
