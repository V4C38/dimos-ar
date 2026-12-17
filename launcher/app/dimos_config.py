"""Locate launcher-owned settings and freeze native configuration for each run."""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any


def dimos_config_path() -> Path:
    xdg = os.environ.get("XDG_CONFIG_HOME")
    base = Path(xdg) if xdg else Path.home() / ".config"
    return base / "dimos" / "config"


def write_runtime_config(
    armodule: dict[str, Any], *, use_go2_localization: bool = False,
    map_save_path: str | None = None,
) -> Path:
    """Preserve native configuration while replacing AR settings for this run."""
    source = dimos_config_path()
    data = json.loads(source.read_text()) if source.is_file() else {}
    if not isinstance(data, dict):
        raise TypeError("dimOS configuration must contain a JSON object")
    data["armodule"] = armodule
    localization = armodule.get("localization") or {}
    old_relocalizer = data.pop("go2relocalization", None) or {}
    if map_save_path is not None:
        if not map_save_path.strip():
            raise ValueError("Choose where to save the LiDAR map")
        path = Path(map_save_path.strip()).expanduser()
        if not path.name.endswith(".map.db"):
            path = path.with_name(path.name + ".map.db")
        if not path.is_absolute() or not path.parent.is_dir() or path.is_dir():
            raise ValueError("Choose a map file in an existing folder")
        data.pop("armodule")
        data["pgovoxelmapper"] = {
            **(data.get("pgovoxelmapper") or {}), "map_file": str(path), "save_map": True,
        }
    elif use_go2_localization:
        mapper = data.get("pgovoxelmapper") or {}
        if "native_map_file" in localization:
            mapper["map_file"] = localization["native_map_file"] or None
            mapper.pop("save_map", None)
        elif old_relocalizer.get("map_file") and not mapper.get("map_file"):
            raise ValueError(
                "The saved Go2 relocalizer map uses an older format. "
                "Select a .map.db keyframe map or clear dimOS saved map."
            )
        map_file = mapper.get("map_file")
        if map_file and str(map_file).lower().endswith(".pc2.lcm"):
            raise ValueError(
                "The selected .pc2.lcm map contains a flat point cloud. "
                "Select a .map.db keyframe map or clear dimOS saved map."
            )
        if map_file:
            # Start matching earlier and retain native motion checks and recheck cadence.
            mapper.setdefault("reloc_min_points", 15_000)
        if mapper:
            data["pgovoxelmapper"] = mapper
        if map_file and "native_map_file" not in localization:
            data["armodule"] = {**armodule, "localization": {**localization, "native_map_file": map_file}}
    else:
        data.pop("pgovoxelmapper", None)
        if localization.get("native_map_file"):
            data["armodule"] = {**armodule, "localization": {**localization, "native_map_file": None}}
    with tempfile.NamedTemporaryFile(mode="w", prefix="dimos-ar-run-", suffix=".json", delete=False) as stream:
        target = Path(stream.name)
        try:
            json.dump(data, stream, allow_nan=False)
        except BaseException:
            target.unlink(missing_ok=True)
            raise
    return target
