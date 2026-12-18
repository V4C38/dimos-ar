"""OpenAI Realtime transcription for draft dictation."""

from __future__ import annotations

import asyncio
import base64
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
import os
import re

import aiohttp

_URL = "wss://api.openai.com/v1/realtime?intent=transcription"
_MAX_CHUNK_BYTES = 64 * 1024
_MAX_QUEUED_CHUNKS = 64
_MAX_PENDING_SEGMENTS = 32
_MAX_TRANSCRIPT_CHARS = 2000
_COMMIT_TIMEOUT_S = 10
_STOP = re.compile(r"\bstop\b", re.IGNORECASE)
_TRANSCRIPTION = "conversation.item.input_audio_transcription."
_RETRY = "OpenAI dictation disconnected. Start dictation again."


def availability_error() -> str | None:
    if not os.environ.get("OPENAI_API_KEY", "").strip():
        return "Set OPENAI_API_KEY on the server and reconnect to use dictation."
    return None


class _SpeechError(Exception):
    """A safe message for the client."""


@dataclass
class _Segment:
    partial: str = ""
    tail: str = ""
    final: str | None = None
    fenced: bool = False


class SpeechStream:
    """One persistent, manually committed transcription session on the server event loop."""

    def __init__(self, emit: Callable[[str, str], None]) -> None:
        self._emit = emit
        self._queue: asyncio.Queue[bytes | _SpeechError | None] = asyncio.Queue(_MAX_QUEUED_CHUNKS)
        self._has_audio = False
        self._closed = False
        self._ready = asyncio.Event()
        self._awaiting_commit: deque[float] = deque()
        self._segments: dict[str, _Segment] = {}
        self._committed: deque[tuple[str, float]] = deque()
        self._unacknowledged_stops: set[str] = set()
        self._visible: tuple[str, str] | None = None

    def append(self, data: bytes) -> None:
        if self._closed:
            return
        if not data or len(data) % 2 or len(data) > _MAX_CHUNK_BYTES:
            self._abort("Invalid dictation audio. Start dictation again.")
            return
        self._enqueue(data)
        self._has_audio = True

    def commit(self) -> None:
        if self._has_audio and not self._closed:
            self._enqueue(None)
            self._has_audio = False

    def _enqueue(self, data: bytes | None) -> None:
        try:
            self._queue.put_nowait(data)
        except asyncio.QueueFull:
            self._abort("Dictation audio backed up. Start dictation again.")

    def _abort(self, message: str) -> None:
        self._closed = True
        while not self._queue.empty():
            self._queue.get_nowait()
        self._queue.put_nowait(_SpeechError(message))

    async def run(self) -> None:
        key = os.environ.get("OPENAI_API_KEY", "").strip()
        if not key:
            self._closed = True
            self._emit("rejected", availability_error() or _RETRY)
            return
        try:
            async with (
                aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session,
                session.ws_connect(_URL, headers={"Authorization": f"Bearer {key}"}) as socket,
            ):
                await socket.send_json(
                    {
                        "type": "session.update",
                        "session": {
                            "type": "transcription",
                            "audio": {
                                "input": {
                                    "format": {"type": "audio/pcm", "rate": 24000},
                                    "transcription": {"model": "gpt-live-transcribe"},
                                    "turn_detection": None,
                                }
                            },
                        },
                    }
                )
                async with asyncio.timeout(None) as deadline:
                    reader = asyncio.create_task(self._receive(socket, deadline))
                    writer = asyncio.create_task(self._send(socket, deadline))
                    try:
                        done, _ = await asyncio.wait(
                            (reader, writer), return_when=asyncio.FIRST_COMPLETED
                        )
                        for task in done:
                            task.result()
                    finally:
                        reader.cancel()
                        writer.cancel()
                        await asyncio.gather(reader, writer, return_exceptions=True)
        except _SpeechError as exc:
            self._emit("rejected", str(exc))
        except aiohttp.WSServerHandshakeError as exc:
            if exc.status in (401, 403):
                self._emit("rejected", "Check the server's OpenAI key and project access.")
            else:
                self._emit("rejected", _RETRY)
        except (aiohttp.ClientError, OSError, ValueError, TypeError, KeyError):
            self._emit("rejected", _RETRY)
        finally:
            self._closed = True

    async def _send(
        self, socket: aiohttp.ClientWebSocketResponse, deadline: asyncio.Timeout
    ) -> None:
        async with asyncio.timeout(10):
            await self._ready.wait()
        while True:
            data = await self._queue.get()
            if isinstance(data, _SpeechError):
                raise data
            if data is None:
                if len(self._awaiting_commit) + len(self._committed) >= _MAX_PENDING_SEGMENTS:
                    raise _SpeechError(
                        "Too many pending dictation segments. Start dictation again."
                    )
                self._awaiting_commit.append(asyncio.get_running_loop().time() + _COMMIT_TIMEOUT_S)
                self._set_deadline(deadline)
                await socket.send_json({"type": "input_audio_buffer.commit"})
            else:
                await socket.send_json(
                    {
                        "type": "input_audio_buffer.append",
                        "audio": base64.b64encode(data).decode("ascii"),
                    }
                )

    async def _receive(
        self, socket: aiohttp.ClientWebSocketResponse, deadline: asyncio.Timeout
    ) -> None:
        async for message in socket:
            if message.type != aiohttp.WSMsgType.TEXT:
                break
            event = message.json()
            kind = event["type"]
            if kind == "error":
                raise _SpeechError("OpenAI rejected dictation. Check project access and try again.")
            if kind == "session.updated" and not self._ready.is_set():
                self._ready.set()
                self._emit("ready", "")
            elif kind == "input_audio_buffer.committed":
                if not self._awaiting_commit:
                    raise _SpeechError(_RETRY)
                item_id = event["item_id"]
                self._committed.append((item_id, self._awaiting_commit.popleft()))
                if item_id in self._unacknowledged_stops:
                    self._unacknowledged_stops.remove(item_id)
                    self._fence_through(item_id)
                self._flush_segments(deadline)
            elif (
                kind
                in {
                    _TRANSCRIPTION + "delta",
                    _TRANSCRIPTION + "completed",
                    _TRANSCRIPTION + "failed",
                }
                and event["content_index"] == 0
            ):
                item_id = event["item_id"]
                if item_id not in self._segments and len(self._segments) >= _MAX_PENDING_SEGMENTS:
                    raise _SpeechError(_RETRY)
                segment = self._segments.setdefault(item_id, _Segment())
                if kind == _TRANSCRIPTION + "delta":
                    delta = event["delta"]
                    text = segment.tail + delta
                    segment.tail = text[-5:]
                    if len(segment.partial) <= _MAX_TRANSCRIPT_CHARS:
                        segment.partial = (segment.partial + delta).lstrip()[
                            : _MAX_TRANSCRIPT_CHARS + 1
                        ]
                elif kind == _TRANSCRIPTION + "completed":
                    text = event["transcript"].strip()
                    segment.final = (
                        text if len(text.encode("utf-16-le")) // 2 <= _MAX_TRANSCRIPT_CHARS else ""
                    )
                else:
                    text = ""
                    segment.final = ""
                if not segment.fenced and _STOP.search(text):
                    segment.fenced = True
                    if any(committed_id == item_id for committed_id, _ in self._committed):
                        self._fence_through(item_id)
                    else:
                        self._unacknowledged_stops.add(item_id)
                    self._visible = None
                    self._emit("partial", "STOP")
                self._flush_segments(deadline)
        raise _SpeechError(_RETRY)

    def _fence_through(self, item_id: str) -> None:
        for committed_id, _ in self._committed:
            self._segments.setdefault(committed_id, _Segment()).fenced = True
            if committed_id == item_id:
                break

    def _set_deadline(self, deadline: asyncio.Timeout) -> None:
        # Acknowledgements and later commits do not renew the oldest commit's budget.
        if self._committed:
            deadline.reschedule(self._committed[0][1])
        elif self._awaiting_commit:
            deadline.reschedule(self._awaiting_commit[0])
        else:
            deadline.reschedule(None)

    def _flush_segments(self, deadline: asyncio.Timeout) -> None:
        # A later turn can finish first. Publish in commit order because the client has
        # one interim text field. A pre-commit delta is visible when that field is free.
        # Hold ordinary output until the acknowledgement identifies the stop's position.
        if self._unacknowledged_stops:
            return
        while self._committed:
            item_id, _ = self._committed[0]
            segment = self._segments.get(item_id)
            if segment is None or segment.final is None:
                break
            self._committed.popleft()
            del self._segments[item_id]
            self._visible = None
            if not segment.fenced:
                self._emit("completed", segment.final)
        self._set_deadline(deadline)
        if self._committed:
            item_id, _ = self._committed[0]
        else:
            item_id = next(iter(self._segments), "")
        segment = self._segments.get(item_id)
        if (
            segment
            and not segment.fenced
            and (
                0 < len(segment.partial.encode("utf-16-le")) // 2 <= _MAX_TRANSCRIPT_CHARS
                and segment.partial.strip()
                and self._visible != (item_id, segment.partial)
            )
        ):
            self._visible = (item_id, segment.partial)
            self._emit("partial", segment.partial)
