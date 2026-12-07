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
