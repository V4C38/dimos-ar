from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json

import aiohttp
import pytest

from dimos.ar.websocket import speech


@pytest.fixture
def upstream(monkeypatch):
    class Socket:
        def __init__(self):
            self.received = asyncio.Queue()
            self.sent = asyncio.Queue()
            self.closed = False

        async def send_json(self, event):
            await self.sent.put(event)

        async def __aiter__(self):
            while (event := await self.received.get()) is not None:
                yield aiohttp.WSMessage(aiohttp.WSMsgType.TEXT, json.dumps(event), "")

        def event(self, kind, **fields):
            self.received.put_nowait({"type": kind, **fields})

        def transcript(self, kind, item_id, **fields):
            self.event(
                f"conversation.item.input_audio_transcription.{kind}",
                item_id=item_id,
                content_index=0,
                **fields,
            )

    socket = Socket()

    class Session:
        def __init__(self, *, timeout):
            assert timeout.total == 10

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            pass

        @asynccontextmanager
        async def ws_connect(self, url, *, headers):
            assert url == "wss://api.openai.com/v1/realtime?intent=transcription"
            assert headers == {"Authorization": "Bearer test-key"}
            try:
                yield socket
            finally:
                socket.closed = True

    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setattr(speech.aiohttp, "ClientSession", Session)
    return socket


async def receive(queue):
    return await asyncio.wait_for(queue.get(), 1)


async def test_live_dictation_orders_interim_and_final_by_segment(upstream):
    events = asyncio.Queue()
    stream = speech.SpeechStream(lambda *event: events.put_nowait(event))
    task = asyncio.create_task(stream.run())
    try:
        assert await receive(upstream.sent) == {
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
        stream.append(b"\x01\x02")
        await asyncio.sleep(0)
        assert upstream.sent.empty()
        upstream.event("session.updated")
        assert await receive(events) == ("ready", "")
        assert await receive(upstream.sent) == {
            "type": "input_audio_buffer.append",
            "audio": "AQI=",
        }
        upstream.transcript("delta", "first", delta="Go")
        upstream.transcript("delta", "first", delta=" home")
        assert await receive(events) == ("partial", "Go")
        assert await receive(events) == ("partial", "Go home")

        stream.commit()
        assert await receive(upstream.sent) == {"type": "input_audio_buffer.commit"}
        upstream.event("input_audio_buffer.committed", item_id="first")

        stream.append(b"\0\0")
        stream.commit()
        assert await receive(upstream.sent) == {
            "type": "input_audio_buffer.append",
            "audio": "AAA=",
        }
        assert await receive(upstream.sent) == {"type": "input_audio_buffer.commit"}
        upstream.transcript("delta", "second", delta="Then")
        upstream.transcript("completed", "second", transcript="Then wait.")
        upstream.event("input_audio_buffer.committed", item_id="second")
        await asyncio.sleep(0)
        assert events.empty()

        upstream.transcript("completed", "first", transcript="Go home.")
        assert await receive(events) == ("completed", "Go home.")
        assert await receive(events) == ("completed", "Then wait.")
        assert not task.done()

        stream.append(b"\0\0")
        stream.commit()
        assert (await receive(upstream.sent))["type"] == "input_audio_buffer.append"
        assert (await receive(upstream.sent))["type"] == "input_audio_buffer.commit"
        upstream.event("input_audio_buffer.committed", item_id="third")
        upstream.transcript("failed", "third", error={"message": "provider details"})
        assert await receive(events) == ("completed", "")
        assert not task.done()
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert upstream.closed
    assert events.empty()


async def commit_segment(stream, upstream, item_id=None):
    stream.append(b"\0\0")
    stream.commit()
    assert (await receive(upstream.sent))["type"] == "input_audio_buffer.append"
    assert (await receive(upstream.sent))["type"] == "input_audio_buffer.commit"
    if item_id is not None:
        upstream.event("input_audio_buffer.committed", item_id=item_id)


@pytest.mark.parametrize("kind", ["delta", "completed"])
@pytest.mark.parametrize("acknowledge_first", [False, True])
async def test_stop_bypasses_older_segments_and_fences_their_results(
    upstream, kind, acknowledge_first
):
    events = asyncio.Queue()
    stream = speech.SpeechStream(lambda *event: events.put_nowait(event))
    task = asyncio.create_task(stream.run())
    try:
        await receive(upstream.sent)
        upstream.event("session.updated")
        assert await receive(events) == ("ready", "")
        await commit_segment(stream, upstream, "older")
        upstream.transcript("delta", "older", delta="Go")
        assert await receive(events) == ("partial", "Go")
        await commit_segment(stream, upstream, "stop" if acknowledge_first else None)
        field = "delta" if kind == "delta" else "transcript"
        upstream.transcript(kind, "stop", **{field: "Robot, STOP moving!"})
        assert await receive(events) == ("partial", "STOP")
        upstream.transcript("completed", "older", transcript="Go home.")
        if not acknowledge_first:
            upstream.event("input_audio_buffer.committed", item_id="stop")
        if kind == "delta":
            upstream.transcript("completed", "stop", transcript="Please stop!")
        await commit_segment(stream, upstream, "new")
        upstream.transcript("completed", "new", transcript="Report status.")
        assert await receive(events) == ("completed", "Report status.")
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


async def test_blank_and_overlong_transcripts_do_not_disable_dictation(upstream):
    events = asyncio.Queue()
    stream = speech.SpeechStream(lambda *event: events.put_nowait(event))
    task = asyncio.create_task(stream.run())
    try:
        await receive(upstream.sent)
        upstream.event("session.updated")
        assert await receive(events) == ("ready", "")
        await commit_segment(stream, upstream, "blank")
        upstream.transcript("delta", "blank", delta=" \t")
        upstream.transcript("completed", "blank", transcript=" \t")
        assert await receive(events) == ("completed", "")
        await commit_segment(stream, upstream, "overlong")
        upstream.transcript("delta", "overlong", delta="go " * 700)
        upstream.transcript("completed", "overlong", transcript="go " * 700)
        assert await receive(events) == ("completed", "")
        await commit_segment(stream, upstream, "stop")
        upstream.transcript("completed", "stop", transcript="stop" + "!" * 2000)
        assert await receive(events) == ("partial", "STOP")
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task


@pytest.mark.parametrize("item_id", [None, "unresolved"])
async def test_commit_timeout_keeps_quiet_sessions_open(upstream, monkeypatch, item_id):
    monkeypatch.setattr(speech, "_COMMIT_TIMEOUT_S", 0.02)
    events = asyncio.Queue()
    stream = speech.SpeechStream(lambda *event: events.put_nowait(event))
    task = asyncio.create_task(stream.run())
    try:
        await receive(upstream.sent)
        upstream.event("session.updated")
        assert await receive(events) == ("ready", "")
        await asyncio.sleep(0.04)
        assert not task.done()
        await commit_segment(stream, upstream, item_id)
        assert await receive(events) == ("rejected", speech._RETRY)
        await asyncio.wait_for(task, 1)
        assert upstream.closed
    finally:
        if not task.done():
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task


@pytest.mark.parametrize("failure", ["error", "close", "overflow", "odd"])
async def test_stream_failure_is_reported_without_provider_details(upstream, failure):
    events = asyncio.Queue()
    stream = speech.SpeechStream(lambda *event: events.put_nowait(event))
    task = asyncio.create_task(stream.run())
    await receive(upstream.sent)
    upstream.event("session.updated")
    assert await receive(events) == ("ready", "")
    if failure == "error":
        upstream.event("error", error={"message": "provider details"})
    elif failure == "close":
        upstream.received.put_nowait(None)
    elif failure == "odd":
        stream.append(b"\0")
    else:
        for _ in range(speech._MAX_QUEUED_CHUNKS + 1):
            stream.append(b"\0\0")
    status, message = await receive(events)
    assert status == "rejected"
    assert message and "provider details" not in message
    await asyncio.wait_for(task, 1)
    assert upstream.closed


async def test_missing_key_skips_socket(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(speech.aiohttp, "ClientSession", lambda: pytest.fail("unexpected socket"))
    statuses = []
    await speech.SpeechStream(lambda *event: statuses.append(event)).run()
    assert statuses == [("rejected", speech.availability_error())]
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    assert speech.availability_error() is None
