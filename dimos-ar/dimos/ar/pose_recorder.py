"""Temporary, local pose recording for MultiSet mesh replay."""

from __future__ import annotations

from datetime import UTC, datetime
import json
from pathlib import Path
from queue import Empty, Full, Queue
from threading import Event, Thread
import time
from typing import Any
from uuid import uuid4

from dimos.utils.logging_config import setup_logger

logger = setup_logger()


class PoseRecorder:
    @classmethod
    def from_desktop(cls) -> PoseRecorder | None:
        directory = Path.home() / "Desktop" / "multiset-data"
        try:
            if (directory / "enabled").is_file():
                return cls(directory)
        except OSError:
            logger.exception("Could not check MultiSet pose recording switch")
        return None

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        started = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        self.path = directory / f"{started}-{uuid4().hex}.jsonl"
        self._queue: Queue[dict[str, Any]] = Queue(maxsize=4096)
        self._closed = Event()
        self._overflow = False
        self._thread = Thread(target=self._write, name="ar-pose-recorder", daemon=True)
        self._thread.start()

    def record(self, event: str, **fields: Any) -> None:
        if self._closed.is_set():
            return
        try:
            self._queue.put_nowait({"event": event, "recorded_at": time.time(), **fields})
            self._overflow = False
        except Full:
            if not self._overflow:
                self._overflow = True
                logger.warning("MultiSet pose recording queue full; dropping samples")

    def close(self) -> None:
        self._closed.set()
        self._thread.join(timeout=2)
        if self._thread.is_alive():
            logger.warning("MultiSet pose recorder did not finish flushing")

    def _write(self) -> None:
        try:
            while not self._closed.is_set() or not self._queue.empty():
                try:
                    row = self._queue.get(timeout=0.1)
                except Empty:
                    continue
                batch = [row]
                for _ in range(255):
                    try:
                        batch.append(self._queue.get_nowait())
                    except Empty:
                        break
                if not (self.directory / "enabled").is_file():
                    continue
                with self.path.open("a", encoding="utf-8") as output:
                    for row in batch:
                        try:
                            line = json.dumps(row, allow_nan=False, separators=(",", ":"))
                        except (TypeError, ValueError):
                            logger.warning("Invalid MultiSet pose record", event=row["event"])
                            continue
                        output.write(line + "\n")
        except OSError:
            self._closed.set()
            logger.exception("Could not write MultiSet pose recording", path=str(self.path))
