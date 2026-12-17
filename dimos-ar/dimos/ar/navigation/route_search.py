"""Distance-aware search on the native Go2 inflated costmap."""

from __future__ import annotations

import math

import numpy as np
from numpy.typing import NDArray
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra

from dimos.msgs.nav_msgs.OccupancyGrid import CostValues

Cell = tuple[int, int]
CLEARANCE_WEIGHT = 0.2
_UNKNOWN_PENALTY = 80.0  # Native threshold (100) times the default unknown penalty (0.8).
_MOVES = tuple((dx, dy, math.hypot(dx, dy)) for dx in (-1, 0, 1) for dy in (-1, 0, 1) if dx or dy)


def route_cells(grid: NDArray[np.int8], start: Cell, goal: Cell) -> list[Cell]:
    """Return grid waypoints before native smoothing, publication and tracking."""
    height, width = grid.shape
    for column, row in (start, goal):
        if not (0 <= column < width and 0 <= row < height):
            return []
    gx, gy = goal
    if grid[gy, gx] >= CostValues.OCCUPIED:
        return []
    if start == goal:
        return [start]

    traversable = grid < CostValues.OCCUPIED
    can_depart = traversable.copy()
    # The native caller clears the footprint first. Preserve the ability to
    # leave a blocked start without allowing any step back into that cell.
    sx, sy = start
    can_depart[sy, sx] = True
    entry_cost = 1 + np.where(
        grid == CostValues.UNKNOWN, _UNKNOWN_PENALTY, CLEARANCE_WEIGHT * grid / 100
    )
    cells = np.arange(grid.size, dtype=np.int32).reshape(grid.shape)
    sources, destinations, costs = [], [], []
    for dx, dy, length in _MOVES:
        x = slice(max(0, -dx), min(width, width - dx))
        y = slice(max(0, -dy), min(height, height - dy))
        nx = slice(max(0, dx), min(width, width + dx))
        ny = slice(max(0, dy), min(height, height + dy))
        allowed = can_depart[y, x] & traversable[ny, nx]
        if dx and dy:
            allowed &= traversable[y, nx] & traversable[ny, x]
        sources.append(cells[y, x][allowed])
        destinations.append(cells[ny, nx][allowed])
        costs.append(length * entry_cost[ny, nx][allowed])

    # Edge weights depend on the destination, so this graph is directed.
    graph = csr_matrix(
        (np.concatenate(costs), (np.concatenate(sources), np.concatenate(destinations))),
        shape=(grid.size, grid.size),
    )
    origin = sy * width + sx
    current = gy * width + gx
    distance, predecessor = dijkstra(graph, indices=origin, return_predecessors=True)
    if not math.isfinite(distance[current]):
        return []

    path = [goal]
    while current != origin:
        current = int(predecessor[current])
        row, column = divmod(current, width)
        path.append((column, row))
    return path[::-1]
