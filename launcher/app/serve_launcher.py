"""Run the local launcher and open its page after this server is listening."""

from __future__ import annotations

import asyncio
import errno
import fcntl
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
import tomllib
from pathlib import Path

import uvicorn

HOST = "127.0.0.1"
PORT = 8790


def process_details(pid: int) -> tuple[str, str, str] | None:
    """Return the process start time, executable and command while it is live."""
    result = subprocess.run(
        ["ps", "-ww", "-p", str(pid), "-o", "uid=,state=,lstart=,ucomm=,args="],
        check=False,
        capture_output=True,
        text=True,
        timeout=5,
    )
    if result.returncode == 1 and not (result.stdout.strip() or result.stderr.strip()):
        return None
    fields = result.stdout.split(maxsplit=8)
    if result.returncode or len(fields) != 9:
        raise OSError(f"Could not inspect launcher process {pid}.")
    if fields[0] != str(os.getuid()):
        return None
    if fields[1].startswith("Z"):
        return None
    return " ".join(fields[2:7]), fields[7], fields[8].strip()


def is_launcher(script: Path) -> bool:
    """Check the project identity even for a launcher from another checkout."""
    if not script.is_file():
        return False
    manifest = script.parents[2] / "dimos-ar" / "pyproject.toml"
    try:
        with manifest.open("rb") as source:
            project = tomllib.load(source).get("project")
    except (OSError, ValueError):
        return False
    return isinstance(project, dict) and project.get("name") == "dimos-ar"


def previous_launcher() -> tuple[int, str] | None:
    """Identify a single launcher bound specifically to our loopback address."""
    result = subprocess.run(
        ["lsof", "-nP", f"-i4TCP:{PORT}", "-sTCP:LISTEN", "-Fpn"],
        check=False,
        capture_output=True,
        text=True,
        timeout=5,
    )
    fields = result.stdout.splitlines()
    owners = [line[1:] for line in fields if line.startswith("p")]
    names = {line[1:] for line in fields if line.startswith("n")}
    if result.returncode or names != {f"{HOST}:{PORT}"} or len(owners) != 1:
        return None
    if not owners[0].isdigit():
        return None
    pid = int(owners[0])
    if pid <= 1 or pid == os.getpid():
        return None
    details = process_details(pid)
    if details is None:
        return None
    started, executable, command = details
    if not re.fullmatch(r"(?i)python[0-9.]*", Path(executable).name):
        return None
    interpreter = re.match(r"(?i)(?:/[^\n]*?/)?python[0-9.]* +", command)
    if interpreter is None:
        return None
    script = command[interpreter.end():]
    if script.startswith("/") and script.endswith("/launcher/app/serve_launcher.py"):
        if not is_launcher(Path(script)):
            return None
        return pid, started
    if script in {"serve_launcher.py", "./serve_launcher.py"}:
        cwd = subprocess.run(
            ["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
        if cwd.returncode == 0 and any(
            line.startswith("n/")
            and line.endswith("/launcher/app")
            and is_launcher(Path(line[1:]) / "serve_launcher.py")
            for line in cwd.stdout.splitlines()
        ):
            return pid, started
    return None


def try_bind(sock: socket.socket) -> bool:
    try:
        sock.bind((HOST, PORT))
        return True
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        return False


def bind_launcher(sock: socket.socket) -> None:
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if try_bind(sock):
        return

    previous = previous_launcher()
    if previous is None or previous_launcher() != previous:
        if try_bind(sock):
            return
        raise SystemExit(f"Port {PORT} is occupied. No dimOS launcher could be verified.")
    pid, started = previous
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    else:
        print(f"Stopping previous dimOS launcher (PID {pid})...")
    # Older launchers can close their listener before their lifespan hook finishes.
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        details = process_details(pid)
        if details is None or details[0] != started:
            if try_bind(sock):
                return
            raise SystemExit(f"Port {PORT} was taken while launcher {pid} shut down.")
        time.sleep(0.1)
    raise SystemExit(f"Launcher {pid} did not finish shutting down within 20 seconds.")


async def serve(sock: socket.socket, startup_lock: int) -> None:
    server = uvicorn.Server(
        uvicorn.Config(
            "app:create_app", factory=True, host=HOST, port=PORT, timeout_graceful_shutdown=2
        )
    )
    task = asyncio.create_task(server.serve(sockets=[sock]))
    while not server.started and not task.done():
        await asyncio.sleep(0.05)
    if server.started:
        fcntl.flock(startup_lock, fcntl.LOCK_UN)
        if opener := shutil.which("open"):
            try:
                await asyncio.create_subprocess_exec(opener, f"http://{HOST}:{PORT}")
            except OSError as exc:
                print(f"Could not open launcher in the browser: {exc}", file=sys.stderr)
    await task


def main() -> None:
    # Keep one startup in flight per user, including across checkouts.
    lock_path = Path.home() / f".dimos-launcher-{PORT}.lock"
    startup_lock = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(startup_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("Another dimOS launcher is starting.") from None
        with socket.socket() as listener:
            bind_launcher(listener)
            # Keep the port reserved until Uvicorn's lifespan shutdown finishes.
            with listener.dup() as server_socket:
                asyncio.run(serve(server_socket, startup_lock))
    finally:
        os.close(startup_lock)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.TimeoutExpired) as exc:
        sys.exit(f"Could not start launcher on {HOST}:{PORT}: {exc}")
