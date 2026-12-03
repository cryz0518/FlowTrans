import asyncio
from threading import Event

import dashscope
import pytest
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

from app.api.tts import TtsSynthesizeRequest, stream_tts
from app.core.config import get_settings
from app.main import create_app
from app.providers.dashscope_provider import DashScopeProvider, DashScopeTtsResult, ProviderRuntimeError


def test_tts_synthesize_returns_audio(monkeypatch) -> None:
    class TtsProvider:
        def set_session_id(self, session_id: str) -> None:
            self.session_id = session_id

        def synthesize_speech(self, text: str) -> DashScopeTtsResult:
            assert text == "欢迎使用 FlowTrans。"
            assert self.session_id == "session-1"
            return DashScopeTtsResult(
                audio=b"audio-bytes",
                mime_type="audio/mpeg",
                format="mp3",
                sample_rate=24000,
            )

    monkeypatch.setenv("PROVIDER_MODE", "fake")
    monkeypatch.setattr("app.api.tts.create_provider", lambda settings: TtsProvider())
    get_settings.cache_clear()
    client = TestClient(create_app())

    response = client.post("/api/tts/synthesize", json={"text": "欢迎使用 FlowTrans。", "session_id": "session-1"})

    assert response.status_code == 200
    assert response.content == b"audio-bytes"
    assert response.headers["content-type"] == "audio/mpeg"
    assert response.headers["x-audio-format"] == "mp3"
    assert response.headers["x-sample-rate"] == "24000"
    get_settings.cache_clear()


def test_tts_synthesize_rejects_empty_text(monkeypatch) -> None:
    monkeypatch.setenv("PROVIDER_MODE", "fake")
    get_settings.cache_clear()
    client = TestClient(create_app())

    response = client.post("/api/tts/synthesize", json={"text": " "})

    assert response.status_code == 422
    get_settings.cache_clear()


def test_tts_synthesize_returns_bad_gateway_for_provider_error(monkeypatch) -> None:
    class FailingTtsProvider:
        def synthesize_speech(self, text: str) -> DashScopeTtsResult:
            raise ProviderRuntimeError("DashScope TTS request failed")

    monkeypatch.setenv("PROVIDER_MODE", "fake")
    monkeypatch.setattr("app.api.tts.create_provider", lambda settings: FailingTtsProvider())
    get_settings.cache_clear()
    client = TestClient(create_app())

    response = client.post("/api/tts/synthesize", json={"text": "欢迎使用 FlowTrans。"})

    assert response.status_code == 502
    assert response.json() == {"detail": "DashScope TTS request failed"}
    get_settings.cache_clear()


async def test_tts_stream_returns_first_audio_without_waiting_for_completion(monkeypatch) -> None:
    finish_synthesis = Event()

    class MockSpeechSynthesizer:
        def __init__(self, *, model, voice, format, callback):
            self.callback = callback

        def streaming_call(self, text):
            assert text == "实时播报"
            self.callback.on_data(b"first")

        def streaming_complete(self, timeout_ms):
            assert finish_synthesis.wait(2)
            self.callback.on_data(b"second")
            self.callback.on_complete()

        def close(self):
            finish_synthesis.set()

    monkeypatch.setattr(dashscope, "api_key", None)
    monkeypatch.setattr("dashscope.audio.tts_v2.SpeechSynthesizer", MockSpeechSynthesizer)
    monkeypatch.setattr("app.api.tts.create_provider", lambda settings: DashScopeProvider(api_key="test"))
    messages = asyncio.Queue()
    request = Request({"type": "http"}, receive=messages.get)

    try:
        response = await asyncio.wait_for(stream_tts(TtsSynthesizeRequest(text="实时播报"), request), 1)
        assert response.headers["content-type"] == "audio/mpeg"
        assert await anext(response.body_iterator) == b"first"
        assert not finish_synthesis.is_set()
        finish_synthesis.set()
        assert await anext(response.body_iterator) == b"second"
        with pytest.raises(StopAsyncIteration):
            await anext(response.body_iterator)
    finally:
        finish_synthesis.set()


async def test_tts_stream_cancels_synthesis_if_the_client_disconnects_before_audio(monkeypatch) -> None:
    started = asyncio.Event()
    closed = asyncio.Event()

    class TtsProvider:
        async def stream_speech(self, text):
            try:
                started.set()
                await asyncio.Future()
                yield b"unreachable"
            finally:
                closed.set()

    monkeypatch.setattr("app.api.tts.create_provider", lambda settings: TtsProvider())
    messages = asyncio.Queue()
    request = Request({"type": "http"}, receive=messages.get)
    stream = asyncio.create_task(stream_tts(TtsSynthesizeRequest(text="实时播报"), request))
    await asyncio.wait_for(started.wait(), 1)
    await messages.put({"type": "http.disconnect"})

    with pytest.raises(HTTPException) as error:
        await asyncio.wait_for(stream, 1)
    assert error.value.status_code == 499
    assert closed.is_set()


def test_tts_stream_reports_unsupported_format_before_starting_synthesis(monkeypatch) -> None:
    monkeypatch.setattr(
        "app.api.tts.create_provider", lambda settings: DashScopeProvider(api_key="test", tts_format="wav"),
    )
    response = TestClient(create_app()).post("/api/tts/stream", json={"text": "实时播报"})
    assert response.status_code == 415
