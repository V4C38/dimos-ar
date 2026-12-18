# ARModule

ARModule is an installable dimOS extension under `dimos-ar/dimos/ar`. Use the installed dimOS environment and the tested revision in [`.dimos-revision`](../.dimos-revision). Keep upstream changes in upstream PRs. The launcher installs the extension and selects the robot and source. For CLI setup, run `./launcher/scripts/setup.sh --yes --clone-dir ../dimos` for a new dimOS checkout or pass `--dimos-python /path/to/dimos/.venv/bin/python3` for an existing environment. Add `--manipulation` for OpenYAM. Use the selected environment's `dimos` executable to run the [registered blueprints](../dimos-ar/pyproject.toml).

## Boundaries

| Area | Owner |
| --- | --- |
| Hardware, planning, execution and measured feedback | Native dimOS modules |
| Blueprint composition and stream wiring | ARModule in `module.py` and the robot blueprints |
| Sessions, control and bulk transport | `websocket/` |
| Shared state and interaction authority | `replication/` |
| Shared map and frame alignment | `localization/` |
| Navigation intent and native control adapters | `navigation/` |
| Arm intent, planning adapters and hardware safeguards | `manipulation/` |
| Robot profiles, capability facts and sensor presentation | `robot/` and `sensors/` |

For a robot integration, start with the typed In/Out surface and native interfaces in [`module.py`](../dimos-ar/dimos/ar/module.py), then use the installed blueprint and profile for the closest robot. A telemetry connection needs the corresponding streams and frame conventions. Motion additionally needs the supported native interfaces, an appropriate profile, and admission and stop behavior. Advertise the actual capabilities of the running composition. Keep localization advisory to native navigation, and preserve native stop and measured feedback safeguards.

Use the launcher profile for placement and calibration and the selected dimOS configuration for blueprint settings. Keep headset, shared map, native odometry and robot frames explicit at the boundary. The [protocol](../dimos-ar/PROTOCOL.md) owns wire formats, coordinate conventions and observable behavior. Keep backend and clients on the same release. See the [manipulation guide](../dimos-ar/dimos/ar/manipulation/README.md) for the arm-specific contract and the [integration guide](../tools/integration-tests/README.md#official-manipulation-runtime) for the mock runtime check.

The read-only `dimos-ar/tools/check_go2_registration.py` diagnostic compares candidate packet corrections against fixed geometry in historical recordings. Use it to compare recorded geometry. Physical calibration is a separate measurement.

The control session owns robot authority. Bulk can reconnect under the same live control session, replacing the previous bulk peer and retiring its partial transfers. The native Agent pauses before temporary navigation authority is granted and reopens input after temporary navigation drains and native motion is ready. Native Go2 goal admission can acknowledge an active goal for the current wearer prompt. See the [transport and authority contract](../dimos-ar/PROTOCOL.md#protocol-v2-control-and-bulk-lanes).

## Go2 route planning and customization

Both Go2 AR blueprints use [ARGlobalPlanner](../dimos-ar/dimos/ar/navigation/native_planner.py).
It keeps native goal validation, robot footprint inflation and the near/far costmaps.
The AR adapter replaces the grid search so distance counts on every step, even when
two routes have different clearance costs.

Tune `CLEARANCE_WEIGHT` in [route_search.py](../dimos-ar/dimos/ar/navigation/route_search.py).
For known traversable cells the step cost is
`step length × (1 + CLEARANCE_WEIGHT × cell value / 100)`.
At the default of 0.2, a cell valued 50 adds 10% to that step. Higher weights favor
more clearance and can lengthen routes. Zero minimizes grid distance in known space.
Unknown cells retain a separate high penalty. Occupied cells block travel, including
diagonal moves that would cut across a blocked corner.

Native dimOS smooths the result once and publishes the same plan it gives the local
controller. There is no separate shortcut pass. Tracking can deviate, and native
replanning can publish a replacement route if conditions change.

After tuning, run `python -m pytest dimos/ar/navigation/test_route_search.py` from
`dimos-ar/` in the installed dimOS environment. Check physical clearance and tracking
using the [physical testing guide](physical-testing.md) before relying on a new weight.
