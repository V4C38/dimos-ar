from __future__ import annotations

import asyncio
import base64
import json
import struct
from unittest.mock import AsyncMock

import aiohttp
import pytest

from dimos.ar.websocket import voice

PART = {"response_id": "r", "item_id": "i", "content_index": 0}
TEXT = "Battery at 12.5%."


class FakeSocket:
    def __init__(self, events, *, stall=False):
        self.events = iter(events)
        self.stall = stall
        self.closed = False
        self.send_json = AsyncMock()
        self.waiting = asyncio.Event()

    async def __aiter__(self):
        for event in self.events:
            yield aiohttp.WSMessage(aiohttp.WSMsgType.TEXT, json.dumps(event), "")
        if self.stall:
            self.waiting.set()
            await asyncio.Future()


def install_sockets(monkeypatch, *sockets):
    available = iter(sockets)
    connect = AsyncMock()

    class Session:
        async def ws_connect(self, url, *, headers, max_msg_size):
            assert url == "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini"
            assert headers == {"Authorization": "Bearer test-key"}
            assert max_msg_size == voice._MAX_EVENT_BYTES
            await connect()
            self.socket = next(available)
            return self.socket

        async def close(self):
            self.socket.closed = True

    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setattr(voice.aiohttp, "ClientSession", Session)
    return connect


def install_socket(monkeypatch, events, *, stall=False):
    socket = FakeSocket(events, stall=stall)
    install_sockets(monkeypatch, socket)
    return socket


def reply_events(transcript=TEXT, status="completed", *, delta="AQACAA==", part=PART):
    return [
        {"type": "response.output_audio.delta", "delta": delta, **PART},
        {"type": "response.output_audio_transcript.done", "transcript": transcript, **part},
        {"type": "response.done", "response": {"id": "r", "status": status}},
    ]


async def test_realtime_request_returns_verified_pcm(monkeypatch):
    socket = install_socket(monkeypatch, reply_events())
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT) == b"\x04\0\x08\0"
    await owner.close()
    assert socket.closed
    request = socket.send_json.await_args.args[0]
    assert request["type"] == "response.create"
    response = request["response"]
    assert response["conversation"] == "none"
    assert response["output_modalities"] == ["audio"]
    assert response["audio"]["output"] == {
        "format": {"type": "audio/pcm", "rate": 24000},
        "voice": "marin",
    }
    assert response["tool_choice"] == "none"
    assert response["input"] == [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": TEXT}]}
    ]


@pytest.mark.parametrize(
    ("samples", "expected"),
    [
        ((-1000, 500, 0), (-4000, 2000, 0)),
        ((-10_000, 5000, 0), (-26_214, 13_107, 0)),
        ((-32_768, 16_384, 0), (-26_214, 13_107, 0)),
        ((0, 0, 0), (0, 0, 0)),
    ],
)
async def test_reply_normalizes_the_full_pcm_buffer(monkeypatch, samples, expected):
    pcm = struct.pack("<3h", *samples)
    events = reply_events(delta=base64.b64encode(pcm[:2]).decode("ascii"))
    events.insert(1, {**events[0], "delta": base64.b64encode(pcm[2:]).decode("ascii")})
    install_socket(monkeypatch, events)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT) == struct.pack("<3h", *expected)
    await owner.close()


@pytest.mark.parametrize(
    "events",
    [
        reply_events("Battery at 12 5%."),
        reply_events("Battery at 125%."),
        reply_events("Battery at -12.5%."),
        reply_events("Battery at 12.5?"),
        reply_events(None)[:2] + reply_events()[1:],
        reply_events("Battery at 12.5%..."),
        reply_events("Battery at 12.5%. Certainly."),
        reply_events(status="incomplete"),
        reply_events(status="cancelled"),
        reply_events(status="failed"),
        reply_events(delta="invalid base64!"),
        reply_events(delta="AQ=="),
        reply_events(part={**PART, "item_id": "other"}),
        reply_events()[:1] + reply_events()[2:],
        [{"type": "error", "error": {"message": "provider details"}}],
        reply_events()[:2],
    ],
)
async def test_unverified_audio_is_silent(monkeypatch, events):
    install_socket(monkeypatch, events)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT) == b""


async def test_missing_key_skips_socket(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(voice.aiohttp, "ClientSession", lambda: pytest.fail("unexpected socket"))
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT) == b""
    await owner.close()


async def test_audio_budget(monkeypatch):
    install_socket(monkeypatch, reply_events())
    monkeypatch.setattr(voice, "MAX_AUDIO_BYTES", 2)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT) == b""
    await owner.close()


async def test_timeout_closes_provider_socket_without_releasing_audio(monkeypatch):
    socket = install_socket(monkeypatch, reply_events()[:2], stall=True)
    monkeypatch.setattr(voice, "_REPLY_TIMEOUT", 0.01)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT) == b""
    assert socket.closed


async def test_waiter_cancel_keeps_shared_render_replacement_cancels_it(monkeypatch):
    entered, closed = asyncio.Event(), asyncio.Event()

    async def render(text):
        assert text == TEXT
        entered.set()
        try:
            await asyncio.Future()
        finally:
            closed.set()

    read_reply = AsyncMock(side_effect=render)
    owner = voice.ReplyVoice()
    monkeypatch.setattr(owner._provider, "read", read_reply)
    owner.replace(TEXT)
    assert await owner.audio("client text") == b""
    first = asyncio.create_task(owner.audio(TEXT))
    await asyncio.wait_for(entered.wait(), 1)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    assert not closed.is_set()
    second = asyncio.create_task(owner.audio(TEXT))
    await asyncio.sleep(0)
    await asyncio.to_thread(owner.replace, "New reply")
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(second, 1)
    assert closed.is_set()
    assert await owner.audio(TEXT) == b""
    read_reply.assert_awaited_once_with(TEXT)


async def test_completed_audio_is_shared_for_current_reply(monkeypatch):
    read_reply = AsyncMock(return_value=b"\0\0")
    owner = voice.ReplyVoice()
    monkeypatch.setattr(owner._provider, "read", read_reply)
    owner.replace(TEXT)
    assert await asyncio.gather(owner.audio(TEXT), owner.audio(TEXT)) == [b"\0\0"] * 2
    assert await owner.audio(TEXT) == b"\0\0"
    read_reply.assert_awaited_once_with(TEXT)


async def test_typography_does_not_change_verbatim_verification(monkeypatch):
    text = "“It\u2019s ready” … now."
    install_socket(monkeypatch, reply_events('"It\'s ready" ...\nnow'))
    owner = voice.ReplyVoice()
    owner.replace(text)
    assert await owner.audio(text) == b"\x04\0\x08\0"
    await owner.close()


async def test_reuses_connection_between_verified_replies_and_closes_it(monkeypatch):
    newer = "Ready."
    socket = FakeSocket(reply_events() + reply_events(newer))
    connect = install_sockets(monkeypatch, socket)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT)
    owner.replace(newer)
    assert await owner.audio(newer)
    connect.assert_awaited_once()
    assert socket.send_json.await_count == 2
    assert not socket.closed

    await owner.close()
    await owner.close()
    assert socket.closed
    owner.replace(newer)
    assert await owner.audio(newer) == b""


async def test_interrupted_idle_connection_reconnects_within_reply(monkeypatch):
    newer = "Ready."
    first = FakeSocket(reply_events())
    second = FakeSocket(reply_events(newer))
    connect = install_sockets(monkeypatch, first, second)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await owner.audio(TEXT)

    owner.replace(newer)
    assert await owner.audio(newer)
    assert connect.await_count == 2
    assert first.closed
    await owner.close()
    assert second.closed


async def test_replacement_closes_inflight_socket_and_discards_unverified_pcm(monkeypatch):
    newer = "Ready."
    first = FakeSocket(reply_events()[:2], stall=True)
    second = FakeSocket(reply_events(newer))
    connect = install_sockets(monkeypatch, first, second)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    stale = asyncio.create_task(owner.audio(TEXT))
    await asyncio.wait_for(first.waiting.wait(), 1)
    assert not stale.done()

    await asyncio.to_thread(owner.replace, newer)
    assert await owner.audio(newer)
    with pytest.raises(asyncio.CancelledError):
        await stale
    assert connect.await_count == 2
    assert first.closed
    await owner.close()


async def test_shutdown_cancels_active_request(monkeypatch):
    socket = install_socket(monkeypatch, reply_events()[:2], stall=True)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    waiter = asyncio.create_task(owner.audio(TEXT))
    await asyncio.wait_for(socket.waiting.wait(), 1)

    await owner.close()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert socket.closed


async def test_failure_logs_latency_without_provider_details(monkeypatch, caplog):
    install_socket(monkeypatch, [{"type": "error", "error": {"message": "provider details"}}])
    owner = voice.ReplyVoice()
    owner.replace(TEXT)

    assert await owner.audio(TEXT) == b""
    assert "ms (provider rejected response)" in caplog.text
    for secret in (TEXT, "provider details", "test-key"):
        assert secret not in caplog.text
