"""Verify the shell check against isolated Python distribution metadata."""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

LIBRARY = Path(__file__).resolve().parents[2] / "scripts" / "dimos_lib.sh"


@pytest.mark.parametrize(
    ("scenario", "expected"),
    [
        ("current", "installed"),
        ("symlink", "installed"),
        ("old-version", "stale"),
        ("other-checkout", "stale"),
        ("wheel", "stale"),
        ("shadowed-import", "stale"),
        ("wrong-blueprints", "stale"),
        ("missing", "missing"),
    ],
)
def test_dimos_ar_install_status(tmp_path, scenario, expected):
    root = tmp_path / "current checkout"
    other = tmp_path / "different checkout"
    for checkout in (root, other):
        package = checkout / "dimos" / "ar"
        package.mkdir(parents=True)
        (package / "__init__.py").touch()
    (root / "pyproject.toml").write_text(
        '[project]\nname = "dimos-ar"\nversion = "2.1.0"\n'
        '[project.entry-points."dimos.blueprints"]\nunitree-go2-ar = "dimos.ar:blueprint"\n'
    )

    site = tmp_path / "site"
    site.mkdir()
    if scenario != "missing":
        version = "2.0.0" if scenario == "old-version" else "2.1.0"
        info = site / f"dimos_ar-{version}.dist-info"
        info.mkdir()
        (info / "METADATA").write_text(f"Name: dimos-ar\nVersion: {version}\n")
        entry_point = "wrong" if scenario == "wrong-blueprints" else "blueprint"
        (info / "entry_points.txt").write_text(
            f"[dimos.blueprints]\nunitree-go2-ar = dimos.ar:{entry_point}\n"
        )
        source = other if scenario == "other-checkout" else root
        if scenario == "symlink":
            source = tmp_path / "alias"
            source.symlink_to(root, target_is_directory=True)
        if scenario != "wheel":
            (info / "direct_url.json").write_text(
                json.dumps({"url": source.as_uri(), "dir_info": {"editable": True}})
            )

    imported = other if scenario in {"other-checkout", "shadowed-import"} else root
    python = tmp_path / "python"
    python.write_text('#!/bin/sh\nexec "$DIMOS_TEST_PYTHON" -S "$@"\n')
    python.chmod(0o755)
    result = subprocess.run(
        [
            "bash",
            "-c",
            'source "$1"; python_dimos_ar_status "$2" "$3"',
            "test",
            str(LIBRARY),
            str(python),
            str(root),
        ],
        cwd=tmp_path,
        env={
            **os.environ,
            "DIMOS_TEST_PYTHON": sys.executable,
            "PYTHONPATH": os.pathsep.join(map(str, (site, imported))),
        },
        capture_output=True,
        check=False,
        text=True,
        timeout=10,
    )
    assert result.stderr == ""
    assert result.stdout.strip() == expected
    assert result.returncode == (0 if expected == "installed" else 1)
