"""Repo-owned native planner adapter with source-correlated terminal facts.

The native Bool topic remains available to other dimOS modules. ARModule uses
this adapter's additional status topic so delayed transport facts retain the
identity of the goal that produced them.
"""

from __future__ import annotations

from collections.abc import Callable
import json
import math
import threading
import time
from typing import Any

from dimos_lcm.std_msgs import Bool, String
from reactivex import Subject
from reactivex.disposable import CompositeDisposable

from dimos.ar.navigation.control_fence import NavigationControlFence
from dimos.ar.navigation.route_search import route_cells
from dimos.core.core import rpc
from dimos.core.module import Module
from dimos.core.stream import Out
from dimos.msgs.geometry_msgs.PoseStamped import PoseStamped
from dimos.msgs.geometry_msgs.Twist import Twist
from dimos.msgs.geometry_msgs.Vector3 import Vector3
from dimos.msgs.nav_msgs.OccupancyGrid import OccupancyGrid
from dimos.msgs.nav_msgs.Path import Path
from dimos.navigation.base import NavigationState
from dimos.navigation.go2.replanning_a_star.global_planner import GlobalPlanner
from dimos.navigation.go2.replanning_a_star.local_planner import LocalPlanner, StopMessage
from dimos.navigation.go2.replanning_a_star.module import ReplanningAStarPlanner
from dimos.utils.logging_config import setup_logger
from dimos.utils.trigonometry import angle_diff

logger = setup_logger()


class _PathWorker(LocalPlanner):  # type: ignore[misc]
    def stop_planning(self) -> None:
        # A retired worker may still be inside a control iteration. Its own
        # finally block resets its state after the iteration has finished.
        # Keep the thread reference so this worker is never assigned a second path.
        self._stop_planning_event.set()

    def get_state(self) -> NavigationState:
        if self._stop_planning_event.is_set():
            return NavigationState.IDLE
        return super().get_state()  # type: ignore[no-any-return]


class ARGlobalPlanner(GlobalPlanner):  # type: ignore[misc]
    _replan_reason: StopMessage | None

    def __init__(
        self, emit_status: Callable[[float, str], None], *,
        robot_width: float, robot_rotation_diameter: float,
        nerf_speed: float = 1.0, simulation: bool = False,
        control_fence: NavigationControlFence | None = None,
    ) -> None:
        super().__init__(
            robot_width=robot_width, robot_rotation_diameter=robot_rotation_diameter,
            nerf_speed=nerf_speed, simulation=simulation,
        )
        self._ar_emit_status = emit_status
        self._ar_latest_goal_ts = float("-inf")
        self._ar_stopped_at = float("-inf")
        self._ar_control_fence = control_fence
        self._ar_worker_config = (robot_width, nerf_speed, simulation)
        self._ar_cmd_vel: Subject[Twist] = Subject()
        self._ar_navigation_costmap: Subject[OccupancyGrid] = Subject()
        self._ar_worker_subscriptions = CompositeDisposable()
        self._disposables.add(self._ar_worker_subscriptions)
        self._ar_replace_worker()

    @property
    def cmd_vel(self) -> Subject[Twist]:
        return self._ar_cmd_vel

    @property
    def navigation_costmap(self) -> Subject[OccupancyGrid]:
        return self._ar_navigation_costmap

    def _ar_replace_worker(self) -> None:
        self._ar_worker_subscriptions.clear()
        robot_width, nerf_speed, simulation = self._ar_worker_config
        worker = _PathWorker(
            self._navigation_map, self._goal_tolerance, robot_width=robot_width,
            nerf_speed=nerf_speed, simulation=simulation,
        )
        self._local_planner = worker
        if self._current_odom is not None:
            worker.handle_odom(self._current_odom)

        # A callback already in flight can outlive subscription disposal.
        def guarded(action: Callable[[Any], None]) -> Callable[[Any], None]:
            def forward(message: Any) -> None:
                with self._lock:
                    if (worker is self._local_planner and self._current_goal is not None
                            and not worker._stop_planning_event.is_set()):
                        action(message)
            return forward

        self._ar_worker_subscriptions.add(worker.cmd_vel.subscribe(
            guarded(self._ar_cmd_vel.on_next)
        ))
        self._ar_worker_subscriptions.add(worker.navigation_costmap.subscribe(
            guarded(self._ar_navigation_costmap.on_next)
        ))
        self._ar_worker_subscriptions.add(worker.stopped_navigating.subscribe(
            guarded(self._on_stopped_navigating)
        ))

    def start(self) -> None:
        # Worker subscriptions are scoped to a path instead of the monitor's lifetime.
        self._stop_planner.clear()
        self._thread = threading.Thread(target=self._thread_entrypoint, daemon=True)
        self._thread.start()

    def handle_odom(self, msg: PoseStamped) -> None:
        # Keep the active worker and the global monitor on the same odometry.
        with self._lock:
            super().handle_odom(msg)

    def _at_goal(self, goal: PoseStamped, odom: PoseStamped) -> bool:
        distance = math.hypot(goal.x - odom.x, goal.y - odom.y)
        yaw_error = angle_diff(goal.orientation.euler[2], odom.orientation.euler[2])
        return bool(distance < self._goal_tolerance and abs(yaw_error) < self._rotation_tolerance)

    def _plan_path(self) -> None:
        goal, odom = self._current_goal, self._current_odom
        if goal is not None and odom is not None and self._at_goal(goal, odom):
            self.cancel_goal(arrived=True)
        else:
            super()._plan_path()

    def _thread_entrypoint(self) -> None:
        last_state = None
        last_stuck_check = time.perf_counter()
        while not self._stop_planner.is_set():
            self._replan_event.wait(timeout=0.1)
            # Consume worker events and evaluate odometry in the same critical
            # section as cancellation and replacement.
            with self._lock:
                if self._stop_planner.is_set():
                    break
                reason = self._replan_reason
                self._replan_reason = None
                self._replan_event.clear()
                goal, odom = self._current_goal, self._current_odom
                if goal is None or odom is None:
                    continue
                if reason is not None:
                    self._handle_stop_message(reason)
                    last_stuck_check = time.perf_counter()
                    continue
                if self._at_goal(goal, odom):
                    self.cancel_goal(arrived=True)
                    continue
                worker = self._local_planner
                deviation = worker.get_distance_to_path()
                if deviation is not None and deviation > self._max_path_deviation:
                    logger.info("Robot veered off track. Replanning.", deviation=round(deviation, 2),
                                threshold=self._max_path_deviation)
                    self._replan_path()
                    last_stuck_check = time.perf_counter()
                    continue
                state = (worker, worker.get_unique_state()[1])
                if state != last_state:
                    last_state = state
                    last_stuck_check = time.perf_counter()
                    continue
                if (time.perf_counter() - last_stuck_check > self._stuck_time_window
                        and self._position_tracker.is_stuck()):
                    logger.info("Robot is stuck. Replanning.")
                    self._replan_path()
                    last_stuck_check = time.perf_counter()

    def _find_wide_path(self, goal: Vector3, robot_pos: Vector3) -> Path | None:
        # Keep the pinned Go2 map selection and footprint handling. Only replace
        # the search, before native _plan_path publishes and tracks one path.
        distance = math.hypot(goal.x - robot_pos.x, goal.y - robot_pos.y)
        navigation_map = self._navigation_map if distance > 1.5 else self._navigation_map_near
        costmap = navigation_map.make_gradient_costmap(1.1)
        self._clear_robot_footprint(costmap, navigation_map.binary_costmap, robot_pos)
        start = costmap.world_to_grid(robot_pos)
        end = costmap.world_to_grid(goal)
        cells = route_cells(costmap.grid, (int(start.x), int(start.y)), (int(end.x), int(end.y)))
        if not cells:
            return None
        poses = []
        for cell in cells:
            point = costmap.grid_to_world(cell)
            poses.append(PoseStamped(frame_id=costmap.frame_id, position=[point.x, point.y, 0.0]))
        return Path(frame_id=costmap.frame_id, poses=poses)

    def handle_goal_request(self, goal: PoseStamped, *, control_generation: int | None = None) -> bool:
        # Serialize accepted identity with cancellation/publication. The native
        # RLock is also used by its odometry and monitoring code.
        with self._lock:
            stamp = float(goal.ts)
            if not math.isfinite(stamp) or stamp <= max(
                self._ar_latest_goal_ts, self._ar_stopped_at
            ):
                return False
            fence = getattr(self, "_ar_control_fence", None)
            generation = control_generation
            if fence is not None:
                if generation is None:
                    # Native topic subscriptions enter here too. They cannot
                    # bypass the agent-mode latch through target/clicked_point.
                    generation = fence.admit_native_agent()
                if generation is None or not fence.current(generation):
                    return False
            self._ar_latest_goal_ts = stamp
            self._ar_emit_status(stamp, "accepted")
            super().handle_goal_request(goal)
            if fence is not None and generation is not None:
                if self._current_goal is None:
                    fence.retire_generation(generation)
                elif not fence.activate(generation):
                    return False
            return True

    def retire_goal_requests(self) -> None:
        # The stop and goal ports are independent transports. Record the stop
        # before canceling so queued pre-stop goals cannot restart the robot.
        with self._lock:
            self._ar_stopped_at = max(self._ar_stopped_at, time.time())
            self.cancel_goal()

    def cancel_goal(self, *, but_will_try_again: bool = False, arrived: bool = False) -> None:
        with self._lock:
            goal = self._current_goal
            self._replan_reason = None
            self._replan_event.clear()
            if goal is not None:
                self._ar_cmd_vel.on_next(Twist.zero())
            super().cancel_goal(but_will_try_again=but_will_try_again, arrived=arrived)
            if but_will_try_again and self._local_planner._thread is not None:
                self._ar_replace_worker()
            if goal is not None and not but_will_try_again:
                self._ar_emit_status(float(goal.ts), "succeeded" if arrived else "failed")


class ARReplanningAStarPlanner(ReplanningAStarPlanner):  # type: ignore[misc]
    ar_navigation_status: Out[String]
    _planner: ARGlobalPlanner

    def __init__(self, **kwargs: Any) -> None:
        # The upstream constructor only initializes Module and its planner. Use
        # the same configuration with our subclass, without editing upstream.
        Module.__init__(self, **kwargs)
        self._ar_fence = NavigationControlFence()
        self._planner = ARGlobalPlanner(
            self._emit_navigation_status,
            control_fence=self._ar_fence,
            robot_width=self.config.robot_width,
            robot_rotation_diameter=self.config.robot_rotation_diameter,
            nerf_speed=self.config.nerf_speed,
            simulation=bool(self.config.g.simulation),
        )
        self.nav_cmd_vel = _NavigationVelocityOutput(self, self._ar_fence)
        self._ar_watchdog_stop = threading.Event()
        self._ar_watchdog: threading.Thread | None = None
        self._ar_cleanup: threading.Thread | None = None
        self._ar_cleanup_lock = threading.Lock()
        self._ar_stop_write_failed = False

    @rpc  # type: ignore[untyped-decorator]
    def start(self) -> None:
        super().start()
        self._ar_watchdog_stop.clear()
        self._ar_watchdog = threading.Thread(target=self._watch_control, daemon=True,
                                             name="ar-navigation-watchdog")
        self._ar_watchdog.start()

    @rpc  # type: ignore[untyped-decorator]
    def stop(self) -> None:
        self._ar_watchdog_stop.set()
        self._ar_fence.halt()
        self._emit_stop_velocity()
        # Native stop may wait behind a hung planning RLock. Gate velocities
        # immediately and quarantine at most one cleanup thread.
        with self._ar_cleanup_lock:
            if self._ar_cleanup is None:
                self._ar_cleanup = threading.Thread(
                    target=self._cleanup_native, daemon=True, name="ar-navigation-cleanup"
                )
                self._ar_cleanup.start()
        self._ar_cleanup.join(timeout=0.2)
        if self._ar_watchdog is not None:
            self._ar_watchdog.join(timeout=0.2)

    def _cleanup_native(self) -> None:
        try:
            super().stop()
        except Exception:
            logger.exception("Native navigation cleanup failed")

    def _emit_stop_velocity(self) -> None:
        try:
            self.nav_cmd_vel.publish(Twist.zero())
            self._ar_stop_write_failed = False
        except Exception:
            if not getattr(self, "_ar_stop_write_failed", False):
                logger.exception("Native stop velocity output unavailable")
            self._ar_stop_write_failed = True

    def _watch_control(self) -> None:
        pending: tuple[int, float | None] | None = None
        while not self._ar_watchdog_stop.wait(0.025):
            expired = self._ar_fence.expire()
            if expired is not None:
                pending = expired
            if pending is not None:
                self._emit_stop_velocity()
            if pending is None or not self._planner._lock.acquire(blocking=False):
                continue
            try:
                generation, stamp = pending
                current = self._planner._current_goal
                if self._ar_fence.same_generation(generation) and (
                    stamp is None or (current is not None and current.ts == stamp)
                ):
                    self._planner.retire_goal_requests()
                pending = None
            except Exception:
                logger.exception("Native navigation retirement failed")
            finally:
                self._planner._lock.release()

    @rpc  # type: ignore[untyped-decorator]
    def ar_navigation_heartbeat(self, epoch: str, revision: int, deadline: float) -> bool:
        return self._ar_fence.heartbeat(epoch, revision, deadline)

    @rpc  # type: ignore[untyped-decorator]
    def ar_navigation_recover(self, epoch: str, revision: int, deadline: float) -> bool:
        if not self._ar_fence.heartbeat(epoch, revision, deadline):
            return False
        self._ar_fence.halt()
        self._emit_stop_velocity()
        if self._ar_stop_write_failed or not self._planner._lock.acquire(blocking=False):
            return False
        try:
            self._planner.retire_goal_requests()
            return self._planner._current_goal is None
        finally:
            self._planner._lock.release()

    @rpc  # type: ignore[untyped-decorator]
    def ar_navigation_agent_manual(self, manual: bool, generation: int | None = None) -> bool:
        if not manual:
            if not self._planner._lock.acquire(blocking=False):
                return False
            try:
                if self._planner._current_goal is not None:
                    return False
                return self._ar_fence.set_agent_manual(False, generation)
            finally:
                self._planner._lock.release()
        if not self._ar_fence.set_agent_manual(True, generation):
            return False
        self._emit_stop_velocity()
        if self._ar_stop_write_failed or not self._planner._lock.acquire(blocking=False):
            return False
        try:
            self._planner.retire_goal_requests()
            return self._planner._current_goal is None
        finally:
            self._planner._lock.release()

    @rpc  # type: ignore[untyped-decorator]
    def ar_navigation_goal(
        self, goal: PoseStamped, epoch: str, revision: int, deadline: float
    ) -> bool:
        generation = self._ar_fence.admit(epoch, revision, deadline, float(goal.ts))
        if generation is None:
            return False
        with self._planner._lock:
            if not self._ar_fence.current(generation) or float(goal.ts) <= max(
                self._planner._ar_latest_goal_ts, self._planner._ar_stopped_at
            ):
                return False
            self._planner.handle_goal_request(goal, control_generation=generation)
            current = self._planner._current_goal
            if current is None:
                # A close target may resolve synchronously while planning. It
                # was still admitted; do not report a false command rejection.
                self._ar_fence.retire_generation(generation)
                return self._planner._ar_latest_goal_ts == float(goal.ts)
            return (float(current.ts) == float(goal.ts)
                    and self._ar_fence.activate(generation))

    @rpc  # type: ignore[untyped-decorator]
    def set_goal(self, goal: PoseStamped) -> bool:
        with self._planner._lock:
            admitted = self._planner.handle_goal_request(goal)
            current = self._planner._current_goal
            if admitted and current is not None and current.ts == goal.ts:
                self._planner._ar_emit_status(float(goal.ts), "agent_started")
            return bool(admitted)

    def _on_stop_movement(self, msg: Bool) -> None:
        if msg.data:
            self._ar_fence.set_agent_manual(True)
            self._emit_stop_velocity()
            self._planner.retire_goal_requests()

    @rpc  # type: ignore[untyped-decorator]
    def cancel_goal(self) -> bool:
        self._ar_fence.halt()
        self._emit_stop_velocity()
        self._planner.retire_goal_requests()
        return True

    def _emit_navigation_status(self, goal_ts: float, phase: str) -> None:
        self.ar_navigation_status.publish(String(json.dumps({"goal_ts": goal_ts, "phase": phase})))


class _NavigationVelocityOutput(Out[Twist]):  # type: ignore[misc]
    """Stop output even when native planning holds its own lock indefinitely."""

    def __init__(self, owner: Any, fence: NavigationControlFence) -> None:
        super().__init__(Twist, "nav_cmd_vel", owner)
        self._fence = fence

    def publish(self, message: Twist) -> None:
        self._fence.publish(lambda allowed: super(_NavigationVelocityOutput, self)
                            .publish(message if allowed else Twist.zero()))
