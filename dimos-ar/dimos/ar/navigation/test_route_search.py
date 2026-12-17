import itertools
import math
from time import perf_counter
from unittest.mock import Mock

import numpy as np
import pytest

from dimos.ar.navigation.native_planner import ARGlobalPlanner
from dimos.ar.navigation.route_search import route_cells
from dimos.msgs.geometry_msgs.PoseStamped import PoseStamped
from dimos.msgs.nav_msgs.OccupancyGrid import OccupancyGrid


@pytest.mark.parametrize("distance", [1, 3, 5, 10])
def test_parallel_wall_publishes_same_plan_to_both_consumers(distance):
    planner = ARGlobalPlanner(Mock(), robot_width=0.3, robot_rotation_diameter=0.6)
    grid = np.zeros((100, 260), dtype=np.int8)
    grid[4, :] = 100
    planner.handle_global_costmap(OccupancyGrid(grid, resolution=0.05))
    planner._current_odom = PoseStamped(position=[1, 1, 0])
    published = []
    planner.path.subscribe(published.append)
    planner._local_planner.start_planning = Mock()
    planner.handle_goal_request(PoseStamped(position=[1 + distance, 1, 0]))
    path = published[-1]
    assert planner._local_planner.start_planning.call_args.args[0] is path
    points = [(p.x, p.y) for p in path.poses]
    assert len(points) > 2
    length = sum(math.dist(a, b) for a, b in itertools.pairwise(points))
    assert points[-1] == pytest.approx((1 + distance, 1))
    if distance == 10:
        # Over a long run the extra clearance outweighs a modest detour.
        assert length == pytest.approx(10.69, abs=0.05)
        assert max(y for _, y in points) > 1
    else:
        assert length == pytest.approx(distance)
        assert all(y == pytest.approx(1) for _, y in points)


def test_open_oblique_route_uses_shortest_grid_steps():
    grid = np.zeros((10, 10), dtype=np.int8)
    path = route_cells(grid, (8, 1), (1, 4))
    assert len(path) == 8
    assert sum(math.dist(a, b) for a, b in itertools.pairwise(path)) == pytest.approx(
        4 + 3 * math.sqrt(2)
    )
    assert route_cells(grid, (2, 2), (2, 2)) == [(2, 2)]
    assert not route_cells(grid, (0, 0), (10, 0))


@pytest.mark.parametrize("value", [100, -1, 90])
def test_search_avoids_blocked_unknown_or_expensive_strip(value):
    grid = np.zeros((7, 21), dtype=np.int8)
    grid[3, 3:18] = value
    path = route_cells(grid, (0, 3), (20, 3))
    assert len(path) > 2
    assert all(grid[y, x] == 0 for x, y in path)
    assert all(math.dist(a, b) <= math.sqrt(2) for a, b in itertools.pairwise(path))


def test_no_corner_cutting_or_path_through_wall():
    grid = np.array([[0, 100], [100, 0]], dtype=np.int8)
    assert not route_cells(grid, (0, 0), (1, 1))
    assert not route_cells(grid, (0, 0), (0, 1))


@pytest.mark.parametrize("size", [416, 512])
def test_large_barrier_route_finishes_within_planner_budget(size):
    grid = np.zeros((size, size), dtype=np.int8)
    wall_x = size // 2
    gap_y = size - 20
    grid[:gap_y, wall_x] = 100
    start, goal = (size // 4, size // 4), (3 * size // 4, size // 4)

    started = perf_counter()
    path = route_cells(grid, start, goal)
    elapsed = perf_counter() - started

    assert path[0] == start
    assert path[-1] == goal
    assert all(grid[y, x] == 0 for x, y in path)
    assert any(x == wall_x and y >= gap_y for x, y in path)
    for (x, y), (nx, ny) in itertools.pairwise(path):
        assert max(abs(nx - x), abs(ny - y)) == 1
        assert grid[y, nx] == grid[ny, x] == 0
    # Leave headroom for scheduling and the other work done under the lock.
    assert elapsed < 1.5, f"{size}x{size} barrier search took {elapsed:.3f}s"


def test_search_can_leave_blocked_start():
    grid = np.array([[100, 0]], dtype=np.int8)
    assert route_cells(grid, (0, 0), (1, 0)) == [(0, 0), (1, 0)]
    assert not route_cells(grid, (1, 0), (0, 0))
