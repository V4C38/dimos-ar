import errno
import fcntl
import os
import signal
from pathlib import Path
from unittest.mock import Mock, call, patch

import pytest

import serve_launcher as launcher

PID = 123
STARTED = "Wed Dec 16 11:10:00 2026"
DETAILS = (STARTED, "Python", "python serve_launcher.py")


def busy_socket(*outcomes: object) -> Mock:
    sock = Mock()
    sock.bind.side_effect = [OSError(errno.EADDRINUSE, "busy"), *outcomes]
    return sock


def test_free_port_does_not_inspect_processes() -> None:
    sock = Mock()
    with patch.object(launcher, "previous_launcher") as lookup:
        launcher.bind_launcher(sock)
    lookup.assert_not_called()
    sock.bind.assert_called_once_with((launcher.HOST, launcher.PORT))


def test_concurrent_startup_stops_before_touching_port(tmp_path: Path) -> None:
    lock_path = tmp_path / f".dimos-launcher-{launcher.PORT}.lock"
    with (
        lock_path.open("w") as lock,
        patch.object(Path, "home", return_value=tmp_path),
        patch.object(launcher, "bind_launcher") as bind,
    ):
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(SystemExit, match="Another dimOS launcher is starting"):
            launcher.main()
    bind.assert_not_called()


def test_relaunch_waits_for_shutdown_before_binding() -> None:
    sock = busy_socket(None)
    with (
        patch.object(launcher, "previous_launcher", return_value=(PID, STARTED)),
        patch.object(launcher, "process_details", side_effect=[DETAILS, None]) as process,
        patch("os.kill") as kill,
        patch("time.sleep"),
    ):
        launcher.bind_launcher(sock)
    kill.assert_called_once_with(PID, signal.SIGTERM)
    assert process.call_args_list == [call(PID), call(PID)]
    assert sock.bind.call_count == 2


def test_port_freed_during_discovery_can_be_reclaimed() -> None:
    with (
        patch.object(launcher, "previous_launcher", return_value=None),
        patch("os.kill") as kill,
    ):
        launcher.bind_launcher(busy_socket(None))
    kill.assert_not_called()


@pytest.mark.parametrize("replacement", [(234, STARTED), (PID, "different start time")])
def test_listener_replaced_during_verification_is_untouched(replacement: tuple[int, str]) -> None:
    with (
        patch.object(launcher, "previous_launcher", side_effect=[(PID, STARTED), replacement]),
        patch("os.kill") as kill,
        pytest.raises(SystemExit, match="occupied"),
    ):
        launcher.bind_launcher(busy_socket(OSError(errno.EADDRINUSE, "busy")))
    kill.assert_not_called()


def test_listener_replaced_during_shutdown_is_untouched() -> None:
    with (
        patch.object(launcher, "previous_launcher", return_value=(PID, STARTED)),
        patch.object(launcher, "process_details", return_value=None),
        patch("os.kill") as kill,
        pytest.raises(SystemExit, match="was taken"),
    ):
        launcher.bind_launcher(busy_socket(OSError(errno.EADDRINUSE, "busy")))
    kill.assert_called_once_with(PID, signal.SIGTERM)


def test_shutdown_timeout_does_not_force_stop() -> None:
    with (
        patch.object(launcher, "previous_launcher", return_value=(PID, STARTED)),
        patch("os.kill") as kill,
        patch("time.monotonic", side_effect=[0, 20]),
        pytest.raises(SystemExit, match="did not finish shutting down"),
    ):
        launcher.bind_launcher(busy_socket())
    kill.assert_called_once_with(PID, signal.SIGTERM)


@pytest.mark.parametrize(
    "endpoint", ["*:8790", "127.0.0.2:8790", "127.0.0.1:8790\np234\nn*:8790"]
)
def test_wrong_or_ambiguous_listener_is_rejected(endpoint: str) -> None:
    with patch("subprocess.run", return_value=Mock(returncode=0, stdout=f"p123\nn{endpoint}")):
        assert launcher.previous_launcher() is None


@pytest.mark.parametrize(
    ("executable", "command"),
    [
        ("Python", "python /tmp/server.py"),
        ("Python", "/usr/bin/python /tmp/python serve_launcher.py"),
        ("node", "/opt/bin/node /tmp/python /x/launcher/app/serve_launcher.py"),
    ],
)
def test_unrelated_process_is_rejected(executable: str, command: str) -> None:
    with (
        patch("subprocess.run", return_value=Mock(returncode=0, stdout="p123\nn127.0.0.1:8790")),
        patch.object(launcher, "process_details", return_value=(STARTED, executable, command)),
    ):
        assert launcher.previous_launcher() is None


def project_manifest(root: Path, name: str) -> None:
    manifest = root / "dimos-ar" / "pyproject.toml"
    manifest.parent.mkdir()
    manifest.write_text(f'[project]\nname = "{name}"\n')


@pytest.mark.parametrize("name", ["dimos-ar", "unrelated"])
def test_identifies_launcher_from_renamed_checkout(tmp_path: Path, name: str) -> None:
    script = tmp_path / "old folder" / "launcher" / "app" / "serve_launcher.py"
    script.parent.mkdir(parents=True)
    script.touch()
    project_manifest(script.parents[2], name)
    with (
        patch("subprocess.run", return_value=Mock(returncode=0, stdout="p123\nn127.0.0.1:8790")),
        patch.object(
            launcher, "process_details", return_value=(STARTED, "Python", f"/opt/bin/Python {script}")
        ),
    ):
        assert launcher.previous_launcher() == ((PID, STARTED) if name == "dimos-ar" else None)


def test_relative_entry_requires_launcher_directory(tmp_path: Path) -> None:
    app = tmp_path / "launcher" / "app"
    app.mkdir(parents=True)
    project_manifest(tmp_path, "dimos-ar")
    (app / "serve_launcher.py").touch()
    for cwd, expected in [(app, (PID, STARTED)), (tmp_path, None)]:
        responses = [
            Mock(returncode=0, stdout="p123\nn127.0.0.1:8790"),
            Mock(returncode=0, stdout=f"n{cwd}"),
        ]
        with (
            patch("subprocess.run", side_effect=responses),
            patch.object(launcher, "process_details", return_value=DETAILS),
        ):
            assert launcher.previous_launcher() == expected


def test_zombie_counts_as_exited() -> None:
    result = Mock(returncode=0, stdout=f"{os.getuid()} Z {STARTED} Python <defunct>")
    with patch("subprocess.run", return_value=result):
        assert launcher.process_details(PID) is None
