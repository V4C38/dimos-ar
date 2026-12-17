from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import json
import struct
from unittest.mock import AsyncMock

import aiohttp
import pytest

from dimos.ar.websocket import voice

PART = {"response_id": "r", "item_id": "i", "content_index": 0}
TEXT = "Battery at 12.5%."


def install_socket(monkeypatch, events, *, stall=False):
    class Socket:
        send_json = AsyncMock()
        closed = False

        async def __aiter__(self):
            for event in events:
                yield aiohttp.WSMessage(aiohttp.WSMsgType.TEXT, json.dumps(event), "")
            if stall:
                await asyncio.Future()

    socket = Socket()

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            pass

        @asynccontextmanager
        async def ws_connect(self, url, *, headers):
            assert url == "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini"
            assert headers == {"Authorization": "Bearer test-key"}
            try:
                yield socket
            finally:
                socket.closed = True

    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setattr(voice.aiohttp, "ClientSession", Session)
    return socket


def reply_events(transcript=TEXT, status="completed", *, delta="AQACAA==", part=PART):
    return [
        {"type": "response.output_audio.delta", "delta": delta, **PART},
        {"type": "response.output_audio_transcript.done", "transcript": transcript, **part},
        {"type": "response.done", "response": {"id": "r", "status": status}},
    ]


async def test_realtime_request_returns_verified_pcm(monkeypatch):
    socket = install_socket(monkeypatch, reply_events())
    assert await voice.read_reply(TEXT) == b"\x04\0\x08\0"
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
    assert await voice.read_reply(TEXT) == struct.pack("<3h", *expected)


@pytest.mark.parametrize(
    "events",
    [
        reply_events("Battery at 12 5%."),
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
    with pytest.raises(RuntimeError, match="key unavailable"):
        await voice.read_reply(TEXT)


async def test_audio_budget(monkeypatch):
    install_socket(monkeypatch, reply_events())
    monkeypatch.setattr(voice, "MAX_AUDIO_BYTES", 2)
    with pytest.raises(RuntimeError, match="verify"):
        await voice.read_reply(TEXT)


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
    monkeypatch.setattr(voice, "read_reply", read_reply)
    owner = voice.ReplyVoice()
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
    monkeypatch.setattr(voice, "read_reply", read_reply)
    owner = voice.ReplyVoice()
    owner.replace(TEXT)
    assert await asyncio.gather(owner.audio(TEXT), owner.audio(TEXT)) == [b"\0\0"] * 2
    assert await owner.audio(TEXT) == b"\0\0"
    read_reply.assert_awaited_once_with(TEXT)
