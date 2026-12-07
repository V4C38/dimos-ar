import json
from pathlib import Path
import time

from pytest import MonkeyPatch

from dimos.ar.pose_recorder import PoseRecorder


def test_desktop_switch_and_separate_session_files(tmp_path: Path, monkeypatch: MonkeyPatch) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    assert PoseRecorder.from_desktop() is None

    directory = tmp_path / "Desktop" / "multiset-data"
    directory.mkdir(parents=True)
    enabled = directory / "enabled"
    enabled.touch()

    first = PoseRecorder.from_desktop()
    assert first is not None
    first.record("robot_pose", position=(1, 2, 3))
    first.close()

    second = PoseRecorder.from_desktop()
    assert second is not None
    second.record("headset_pose", position=(4, 5, 6))
    second.close()

    assert first.path != second.path
    for recorder, event, position in (
        (first, "robot_pose", [1, 2, 3]),
        (second, "headset_pose", [4, 5, 6]),
    ):
        row = json.loads(recorder.path.read_text())
        assert row["event"] == event
        assert row["position"] == position
        assert row["recorded_at"] <= time.time()


def test_removing_switch_stops_active_recorder(tmp_path: Path) -> None:
    enabled = tmp_path / "enabled"
    enabled.touch()
    recorder = PoseRecorder(tmp_path)
    enabled.unlink()
    recorder.record("robot_pose")
    recorder.close()
    assert not recorder.path.exists()
