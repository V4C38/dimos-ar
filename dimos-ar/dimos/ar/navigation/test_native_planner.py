"""The installed native planner is adapted without upstream changes."""

import threading
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from reactivex import Subject

from dimos.ar.navigation.native_planner import ARGlobalPlanner
from dimos.msgs.geometry_msgs.Pose import Pose
from dimos.msgs.geometry_msgs.PoseStamped import PoseStamped
from dimos.msgs.geometry_msgs.Twist import Twist
from dimos.msgs.nav_msgs.OccupancyGrid import OccupancyGrid
from dimos.msgs.nav_msgs.Path import Path
from dimos.navigation.base import NavigationState
from dimos.navigation.go2.replanning_a_star.global_planner import GlobalPlanner
from dimos.navigation.go2.replanning_a_star.local_planner import LocalPlanner
from test_support.module import MockRPC


def test_terminal_carries_goal_identity_captured_at_native_origin():
    emitted = []
    planner = ARGlobalPlanner(
        lambda stamp, phase: emitted.append((stamp, phase)),
        robot_width=0.4, robot_rotation_diameter=0.6,
    )
    planner._current_goal = PoseStamped(ts=123, position=[1, 0, 0])
    planner._local_planner = SimpleNamespace(
        get_state=lambda: NavigationState.IDLE, stop_planning=Mock()
    )
    planner._position_tracker = SimpleNamespace(reset_data=Mock())
    planner._replan_limiter = SimpleNamespace(reset=Mock())
    planner.path = Subject()
    planner.goal_reached = Subject()
    planner.cancel_goal(arrived=True)
    assert emitted == [(123, "succeeded")]
    planner._current_goal = PoseStamped(ts=456, position=[2, 0, 0])
    planner.cancel_goal(arrived=False)
    assert emitted == [(123, "succeeded"), (456, "failed")]
    planner.cancel_goal()
    assert len(emitted) == 2


def test_native_accept_and_plan_are_serialized_under_same_lock(monkeypatch):
    planner = object.__new__(ARGlobalPlanner)
    planner._lock = threading.RLock()
    planner._ar_latest_goal_ts = float("-inf")
    planner._ar_stopped_at = float("-inf")
    emitted = []
    planner._ar_emit_status = lambda stamp, phase: emitted.append((stamp, phase))

    def accept(self, goal):
        assert self._lock._is_owned()
        emitted.append((goal.ts, "native_plan"))

    monkeypatch.setattr(GlobalPlanner, "handle_goal_request", accept)
    planner.handle_goal_request(PoseStamped(ts=987, position=[1, 0, 0]))
    assert emitted == [(987, "accepted"), (987, "native_plan")]


def test_stop_tombstone_rejects_delayed_goal_then_accepts_new_goal(monkeypatch):
    from dimos.ar.navigation import native_planner

    planner = ARGlobalPlanner(Mock(), robot_width=0.4, robot_rotation_diameter=0.6)
    accepted = []
    monkeypatch.setattr(
        GlobalPlanner, "handle_goal_request", lambda self, goal: accepted.append(goal)
    )
    monkeypatch.setattr(GlobalPlanner, "cancel_goal", lambda *args, **kwargs: None)
    monkeypatch.setattr(native_planner.time, "time", lambda: 200)
    planner.retire_goal_requests()
    planner.handle_goal_request(PoseStamped(ts=199))
    assert not accepted
    planner.handle_goal_request(PoseStamped(ts=201))
    assert len(accepted) == 1
    planner.handle_goal_request(PoseStamped(ts=201))
    planner.handle_goal_request(PoseStamped(ts=200.5))
    assert len(accepted) == 1


def test_expired_control_stops_velocity_without_taking_planner_lock(monkeypatch):
    from dimos.ar.navigation.control_fence import NavigationControlFence
    from dimos.ar.navigation.native_planner import _NavigationVelocityOutput
    from dimos.core.stream import Out
    from dimos.msgs.geometry_msgs.Twist import Twist

    now = [1.0]
    fence = NavigationControlFence(lambda: now[0])
    generation = fence.admit("epoch", 1, 1.5, 100)
    assert generation is not None and fence.activate(generation)
    sent = []
    monkeypatch.setattr(Out, "publish", lambda self, message: sent.append(message))
    output = _NavigationVelocityOutput(SimpleNamespace(), fence)
    moving = Twist(linear=[1, 0, 0])
    output.publish(moving)
    now[0] = 1.6
    output.publish(moving)
    assert sent[0].linear.x == 1
    assert sent[1].linear.x == 0


def test_native_stop_quarantines_a_hung_planner_once(monkeypatch):
    import time

    from dimos.ar.navigation.control_fence import NavigationControlFence
    from dimos.ar.navigation.native_planner import ARReplanningAStarPlanner
    from dimos.navigation.go2.replanning_a_star.module import ReplanningAStarPlanner

    stopped = threading.Event()
    entered = threading.Event()

    def blocking_stop(self):
        entered.set()
        stopped.wait(5)

    monkeypatch.setattr(ReplanningAStarPlanner, "stop", blocking_stop)
    owner = object.__new__(ARReplanningAStarPlanner)
    owner._ar_fence = NavigationControlFence()
    owner._ar_watchdog_stop = threading.Event()
    owner._ar_watchdog = None
    owner._ar_cleanup = None
    owner._ar_cleanup_lock = threading.Lock()
    owner.nav_cmd_vel = SimpleNamespace(publish=Mock())
    try:
        before = time.monotonic()
        owner.stop()
        assert time.monotonic() - before < 1
        assert entered.is_set()
        first = owner._ar_cleanup
        owner.stop()
        assert owner._ar_cleanup is first
        assert not owner._ar_fence.allowed()
    finally:
        stopped.set()
        if owner._ar_cleanup is not None:
            owner._ar_cleanup.join(timeout=1)


def test_synchronously_completed_goal_is_still_accepted():
    import time

    from dimos.ar.navigation.control_fence import NavigationControlFence
    from dimos.ar.navigation.native_planner import ARReplanningAStarPlanner

    owner = object.__new__(ARReplanningAStarPlanner)
    owner._ar_fence = NavigationControlFence()
    planner = SimpleNamespace(
        _lock=threading.RLock(), _ar_latest_goal_ts=float('-inf'),
        _ar_stopped_at=float('-inf'), _current_goal=None,
    )
    planner.handle_goal_request = lambda goal, **_kwargs: setattr(planner, '_ar_latest_goal_ts', goal.ts)
    owner._planner = planner
    assert owner.ar_navigation_goal(PoseStamped(ts=100), "epoch", 1, time.monotonic() + 0.5)
    assert not owner._ar_fence.allowed()


def test_failed_zero_publication_does_not_skip_native_cancellation():
    from dimos.ar.navigation.control_fence import NavigationControlFence
    from dimos.ar.navigation.native_planner import ARReplanningAStarPlanner

    owner = object.__new__(ARReplanningAStarPlanner)
    owner._ar_fence = NavigationControlFence()
    owner.nav_cmd_vel = SimpleNamespace(publish=Mock(side_effect=OSError("offline")))
    owner._planner = SimpleNamespace(retire_goal_requests=Mock())
    assert owner.cancel_goal()
    owner._planner.retire_goal_requests.assert_called_once()
    assert not owner._ar_fence.allowed()


def test_native_adapter_constructs_with_installed_planner_configuration():
    from dimos.ar.navigation.native_planner import ARReplanningAStarPlanner

    module = ARReplanningAStarPlanner(
        robot_width=0.73, robot_rotation_diameter=1.1, rpc_transport=MockRPC
    )
    try:
        assert isinstance(module._planner, ARGlobalPlanner)
        assert module.nav_cmd_vel._fence is module._ar_fence
        assert module._planner._navigation_map._robot_width == 0.73
        assert module._planner._robot_rotation_diameter == 1.1
    finally:
        module.stop()


def test_recovery_requires_an_available_planner_and_confirmed_empty_goal():
    import time

    from dimos.ar.navigation.control_fence import NavigationControlFence
    from dimos.ar.navigation.native_planner import ARReplanningAStarPlanner

    module = object.__new__(ARReplanningAStarPlanner)
    module._ar_fence = NavigationControlFence()
    module._ar_stop_write_failed = False
    module._emit_stop_velocity = Mock()
    lock = threading.Lock()
    module._planner = SimpleNamespace(_lock=lock, _current_goal=object())
    module._planner.retire_goal_requests = Mock(side_effect=lambda: setattr(module._planner, "_current_goal", None))
    lock.acquire()
    try:
        assert not module.ar_navigation_recover("epoch", 1, time.monotonic() + 0.5)
        module._planner.retire_goal_requests.assert_not_called()
    finally:
        lock.release()
    assert module.ar_navigation_recover("epoch", 2, time.monotonic() + 0.5)
    module._planner.retire_goal_requests.assert_called_once()
    assert not module._ar_fence.allowed()


def takeover_planner(monkeypatch):
    from dimos.ar.navigation.control_fence import NavigationControlFence
    from dimos.ar.navigation.native_planner import ARReplanningAStarPlanner

    module = object.__new__(ARReplanningAStarPlanner)
    module._ar_fence = NavigationControlFence()
    module._ar_stop_write_failed = False
    module._emit_stop_velocity = Mock()
    planner = ARGlobalPlanner(
        Mock(), robot_width=0.4, robot_rotation_diameter=0.6, control_fence=module._ar_fence
    )
    module._planner = planner
    monkeypatch.setattr(GlobalPlanner, "handle_goal_request", lambda self, goal:
                        setattr(self, "_current_goal", goal))
    monkeypatch.setattr(GlobalPlanner, "cancel_goal", lambda self, **_kwargs:
                        setattr(self, "_current_goal", None))
    return module


def test_all_native_goal_entrypoints_respect_manual_latch_and_explicit_ar_goal(monkeypatch):
    import time

    module = takeover_planner(monkeypatch)
    assert module.set_goal(PoseStamped(ts=time.time() + 1))
    assert module.ar_navigation_agent_manual(True, 0)
    assert module._planner._current_goal is None
    assert not module.set_goal(PoseStamped(ts=time.time() + 2))
    # target, goal_request, and clicked_point subscriptions all call this same
    # native handler, so they cannot bypass the set_goal RPC admission.
    assert not module._planner.handle_goal_request(PoseStamped(ts=time.time() + 3))
    manual = PoseStamped(ts=time.time() + 4)
    assert module.ar_navigation_goal(manual, "human", 1, time.monotonic() + 1)
    assert module._planner._current_goal is manual
    assert not module._planner.handle_goal_request(PoseStamped(ts=time.time() + 5))
    assert module._planner._current_goal is manual
    assert not module.ar_navigation_agent_manual(False, 0)


def test_takeover_fences_planning_before_waiting_and_rejects_uncertain_stop(monkeypatch):
    import time

    module = takeover_planner(monkeypatch)
    entered, finish = threading.Event(), threading.Event()

    def plan(self, goal):
        entered.set()
        assert finish.wait(2)
        self._current_goal = goal

    monkeypatch.setattr(GlobalPlanner, "handle_goal_request", plan)
    results = []
    worker = threading.Thread(target=lambda: results.append(module.set_goal(PoseStamped(ts=time.time()))))
    worker.start()
    assert entered.wait(2)
    try:
        assert not module.ar_navigation_agent_manual(True, 0)
        assert not module._ar_fence.allowed()
        assert module._ar_fence.admit_native_agent() is None
        module._emit_stop_velocity.assert_called_once()
    finally:
        finish.set()
        worker.join(2)
    assert results == [False]
    assert module.ar_navigation_agent_manual(True, 0)
    assert module._planner._current_goal is None
    assert module.ar_navigation_agent_manual(False, 0)


def test_short_goal_already_within_native_tolerances_resolves_without_a_path(monkeypatch):
    emit = Mock()
    planner = ARGlobalPlanner(emit, robot_width=0.4, robot_rotation_diameter=0.6)
    planner.handle_odom(PoseStamped(position=[0, 0, 0.6]))
    assert planner.handle_goal_request(PoseStamped(ts=100, position=[0.1, 0, 0]))
    assert planner.is_goal_reached()
    assert planner._current_goal is None
    assert [call.args for call in emit.call_args_list] == [(100, "accepted"), (100, "succeeded")]
    native_plan = Mock()
    monkeypatch.setattr(GlobalPlanner, "_plan_path", native_plan)
    turn = PoseStamped(ts=101, position=[0.1, 0, 0], orientation=[0, 0, 1, 0])
    assert planner.handle_goal_request(turn)
    assert planner._current_goal is turn
    native_plan.assert_called_once()


@pytest.mark.parametrize("replace", [False, True])
def test_retired_final_rotation_cannot_clear_replacement_or_kill_monitor(monkeypatch, replace):
    entered, finish, arrived = threading.Event(), threading.Event(), threading.Event()
    statuses = []
    velocities = []

    def emit(stamp, phase):
        statuses.append((stamp, phase))
        if (stamp, phase) == (100, "succeeded"):
            arrived.set()

    planner = ARGlobalPlanner(emit, robot_width=0.4, robot_rotation_diameter=0.6)
    planner.cmd_vel.subscribe(velocities.append)
    planner.handle_global_costmap(OccupancyGrid(
        grid=np.zeros((80, 80), dtype=np.int8), resolution=0.05,
        origin=Pose(position=[-2, -2, 0]),
    ))
    planner.handle_odom(PoseStamped(position=[0, 0, 0.6]))
    first = PoseStamped(ts=100, position=[0.3, 0, 0])
    next_goal = PoseStamped(ts=101, position=[0.9, 0, 0])

    # Force the local worker to reach its (map-snapped) endpoint first.
    def find_path(self, goal, robot_pos):
        endpoint = [0.15, 0, 0] if self._current_goal is first else [0.9, 0, 0]
        return Path(poses=[PoseStamped(position=[0, 0, 0]), PoseStamped(position=endpoint)])

    native_rotate = LocalPlanner._compute_final_rotation
    rotated = Mock()

    def pause_final_rotation(worker):
        entered.set()
        assert finish.wait(3)
        rotated(native_rotate(worker))
        worker.cmd_vel.on_next(Twist(linear=[123, 0, 0]))
        worker.stopped_navigating.on_next("error")
        return Twist()

    monkeypatch.setattr(ARGlobalPlanner, "_find_wide_path", find_path)
    monkeypatch.setattr(LocalPlanner, "_compute_final_rotation", pause_final_rotation)
    planner.start()
    worker_thread = None
    try:
        assert planner.handle_goal_request(first)
        worker_thread = planner._local_planner._thread
        assert entered.wait(2)
        if replace:
            with planner._lock:
                # Queue a stop the monitor has not consumed, then replace its path.
                planner._local_planner.stopped_navigating.on_next("obstacle_found")
                assert planner._replan_reason == "obstacle_found"
                assert planner.handle_goal_request(next_goal)
                assert planner._replan_reason is None
                assert planner._current_goal is next_goal
        else:
            planner.handle_odom(PoseStamped(position=[0.3, 0, 0]))
            assert arrived.wait(2)
            assert planner._current_goal is None
        finish.set()
        worker_thread.join(2)
        assert not worker_thread.is_alive()
        rotated.assert_called_once()
        assert all(twist.linear.x != 123 for twist in velocities)
        with planner._lock:
            assert planner._replan_reason is None
            assert planner._thread.is_alive()
            if replace:
                assert planner._current_goal is next_goal
            else:
                assert planner.handle_goal_request(next_goal)
        assert (101, "accepted") in statuses
    finally:
        finish.set()
        planner.stop()
        if worker_thread is not None:
            worker_thread.join(2)
