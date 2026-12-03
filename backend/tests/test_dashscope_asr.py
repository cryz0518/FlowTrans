import base64
import asyncio

import pytest
from websockets.exceptions import ConnectionClosedError

from app.core.session_usage import close_session_usage, start_session_usage
from app.providers.dashscope_asr import (
    AsrTranscript,
    DashScopeAsrSession,
    DashScopeAsrSessionError,
    DashScopeAsrStartupError,
    default_connect,
)


class FakeAsrWebSocket:
    def __init__(
        self,
        messages: list[dict] | None = None,
        fail_audio_append_once: bool = False,
    ) -> None:
        self.messages = messages or []
        self.fail_audio_append_once = fail_audio_append_once
        self.sent: list[dict] = []
        self.closed = False

    async def send_json(self, payload: dict) -> None:
        if self.fail_audio_append_once and payload.get("type") == "input_audio_buffer.append":
            self.fail_audio_append_once = False
            raise RuntimeError("connection closed")
        self.sent.append(payload)
        if payload["type"] == "session.update":
            index = 1 if self.messages and self.messages[0].get("type") == "session.created" else 0
            self.messages.insert(index, {"type": "session.updated"})

    async def receive_json(self) -> dict:
        if not self.messages:
            return {"type": "response.audio_transcript.delta", "delta": ""}
        return self.messages.pop(0)

    async def close(self) -> None:
        self.closed = True


class FakeConnector:
    def __init__(self, websocket: FakeAsrWebSocket | list[FakeAsrWebSocket]) -> None:
        self.websockets = websocket if isinstance(websocket, list) else [websocket]
        self.calls: list[dict] = []

    async def __call__(self, url: str, headers: dict[str, str]) -> FakeAsrWebSocket:
        self.calls.append({"url": url, "headers": headers})
        return self.websockets[min(len(self.calls) - 1, len(self.websockets) - 1)]


@pytest.mark.asyncio
async def test_default_connect_passes_headers_to_websockets(monkeypatch) -> None:
    calls = []
    websocket = FakeAsrWebSocket()

    async def fake_connect(url: str, **kwargs):
        calls.append({"url": url, "kwargs": kwargs})
        return websocket

    monkeypatch.setattr("app.providers.dashscope_asr.websockets.connect", fake_connect)

    await default_connect("wss://example.test/realtime", {"Authorization": "Bearer test-key"})

    assert calls == [
        {
            "url": "wss://example.test/realtime",
            "kwargs": {"additional_headers": {"Authorization": "Bearer test-key"}},
        }
    ]


@pytest.mark.asyncio
async def test_asr_session_connects_with_model_and_api_key() -> None:
    websocket = FakeAsrWebSocket()
    connector = FakeConnector(websocket)
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=connector,
    )

    await session.connect()

    assert connector.calls[0]["url"].endswith("?model=qwen3-asr-flash-realtime")
    assert connector.calls[0]["headers"]["Authorization"] == "Bearer test-key"
    assert connector.calls[0]["headers"]["OpenAI-Beta"] == "realtime=v1"
    assert websocket.sent[0]["type"] == "session.update"
    assert websocket.sent[0]["event_id"]
    assert websocket.sent[0]["session"]["modalities"] == ["text"]
    assert websocket.sent[0]["session"]["input_audio_format"] == "pcm"
    assert websocket.sent[0]["session"]["sample_rate"] == 16000
    assert websocket.sent[0]["session"]["input_audio_transcription"] == {}
    assert websocket.sent[0]["session"]["turn_detection"] == {
        "type": "server_vad",
        "threshold": 0.0,
        "silence_duration_ms": 250,
    }


@pytest.mark.asyncio
async def test_asr_session_appends_audio_chunk_and_parses_partial() -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {"type": "input_audio_buffer.speech_started"},
            {"type": "input_audio_buffer.committed"},
            {
                "type": "conversation.item.input_audio_transcription.text",
                "text": "Welcome",
                "stash": " to",
                "item_id": "first",
            },
            {
                "type": "conversation.item.input_audio_transcription.text",
                "text": "Welcome",
                "stash": " to",
                "item_id": "second",
            },
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )

    transcript = await session.send_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    append = websocket.sent[-1]
    assert append["type"] == "input_audio_buffer.append"
    assert append["audio"] == base64.b64encode(b"abc").decode("ascii")
    assert append["event_id"] != websocket.sent[0]["event_id"]
    assert transcript == AsrTranscript("Welcome to", False, "first", confirmed_text="Welcome")
    assert await session.receive_transcript() == AsrTranscript("Welcome to", False, "second", confirmed_text="Welcome")


@pytest.mark.asyncio
async def test_asr_delivers_a_new_confirmed_prefix_when_preview_is_unchanged() -> None:
    draft = {
        "type": "conversation.item.input_audio_transcription.text",
        "item_id": "current",
        "text": "",
        "stash": "Welcome, everyone",
    }
    promoted = {**draft, "text": "Welcome,", "stash": " everyone"}
    final = {
        "type": "conversation.item.input_audio_transcription.completed",
        "item_id": "current",
        "transcript": "Welcome, everyone.",
    }
    legacy = {"type": "response.audio_transcript.delta", "delta": "Legacy preview"}
    websocket = FakeAsrWebSocket(messages=[draft, draft, promoted, promoted, final, legacy])
    session = DashScopeAsrSession(api_key="test-key", model="qwen3-asr-flash-realtime", connect=FakeConnector(websocket))
    await session.connect()

    assert await session.receive_transcript() == AsrTranscript("Welcome, everyone", False, "current", confirmed_text="")
    assert await session.receive_transcript() == AsrTranscript("Welcome, everyone", False, "current", confirmed_text="Welcome,")
    assert await session.receive_transcript() == AsrTranscript("Welcome, everyone.", True, "current")
    assert await session.receive_transcript() == AsrTranscript("Legacy preview", False)


@pytest.mark.asyncio
async def test_asr_session_appends_audio_without_waiting_for_transcript() -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {
                "type": "conversation.item.input_audio_transcription.text",
                "text": "Welcome",
                "stash": "",
            },
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )

    transcript = await session.append_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert transcript is None
    assert websocket.messages == [
        {
            "type": "conversation.item.input_audio_transcription.text",
            "text": "Welcome",
            "stash": "",
        }
    ]
    assert websocket.sent[-1]["type"] == "input_audio_buffer.append"
    assert websocket.sent[-1]["audio"] == base64.b64encode(b"abc").decode("ascii")


@pytest.mark.asyncio
async def test_asr_rejects_audio_when_upstream_closes_before_session_update(monkeypatch) -> None:
    class ClosingSocket(FakeAsrWebSocket):
        async def receive_json(self) -> dict:
            raise ConnectionClosedError(None, None)

    records = []
    monkeypatch.setattr("app.core.session_usage.record_event", lambda name, **fields: records.append(fields))
    websocket = ClosingSocket()
    session = DashScopeAsrSession(api_key="test-key", model="test-model", connect=FakeConnector(websocket))

    with pytest.raises(DashScopeAsrStartupError, match="WebSocket 1006"):
        await session.append_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert [event["type"] for event in websocket.sent] == ["session.update"]
    assert websocket.closed and not session.connected
    assert records[0]["close_code"] == 1006
    assert records[0]["usage"]["submitted_audio_ms"] == 0


@pytest.mark.asyncio
async def test_asr_session_reconnects_and_retries_when_append_send_fails() -> None:
    failed_websocket = FakeAsrWebSocket(fail_audio_append_once=True)
    recovered_websocket = FakeAsrWebSocket()
    connector = FakeConnector([failed_websocket, recovered_websocket])
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=connector,
    )

    await session.append_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert len(connector.calls) == 2
    assert failed_websocket.closed is True
    assert recovered_websocket.sent[0]["type"] == "session.update"
    assert recovered_websocket.sent[-1]["type"] == "input_audio_buffer.append"
    assert recovered_websocket.sent[-1]["audio"] == base64.b64encode(b"abc").decode("ascii")


@pytest.mark.asyncio
async def test_asr_session_reports_connection_lost_when_append_retry_fails() -> None:
    failed_websocket = FakeAsrWebSocket(fail_audio_append_once=True)
    retry_websocket = FakeAsrWebSocket(fail_audio_append_once=True)
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector([failed_websocket, retry_websocket]),
    )

    with pytest.raises(DashScopeAsrSessionError, match="ASR realtime connection lost while sending audio"):
        await session.append_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert failed_websocket.closed is True
    assert retry_websocket.closed is True


@pytest.mark.asyncio
async def test_asr_session_receives_transcript_separately() -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {"type": "input_audio_buffer.speech_started"},
            {
                "type": "conversation.item.input_audio_transcription.text",
                "text": "Welcome",
                "stash": "",
            },
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )
    await session.connect()

    transcript = await session.receive_transcript()

    assert transcript == AsrTranscript("Welcome", False, confirmed_text="Welcome")


@pytest.mark.asyncio
async def test_asr_finish_drains_final_transcript_and_records_submitted_audio(monkeypatch) -> None:
    events: list[dict] = []
    monkeypatch.setattr("app.providers.dashscope_asr.record_event", lambda name, **fields: events.append(fields))
    monkeypatch.setattr("app.core.session_usage.record_event", lambda name, **fields: events.append(fields))
    websocket = FakeAsrWebSocket(
        messages=[
            {"type": "session.created", "session": {"id": "upstream-session"}},
            {"type": "conversation.item.input_audio_transcription.failed", "error": {"message": "Private error"}},
            {"type": "conversation.item.input_audio_transcription.completed", "transcript": "Meeting content"},
            {"type": "session.finished"},
        ]
    )
    session = DashScopeAsrSession(api_key="test-key", model="qwen3-asr-flash-realtime", connect=FakeConnector(websocket))
    session.session_id = "local-session"
    owner = start_session_usage("local-session")
    try:
        await session.append_audio(bytes(3200), "audio/pcm;rate=16000;channels=1")
        await session.finish()

        assert websocket.sent[-1]["type"] == "session.finish"
        assert websocket.sent[-1]["event_id"]
        assert not session.finished
        assert await session.receive_transcript() == AsrTranscript(text="Meeting content", is_final=True)
        assert await session.receive_transcript() is None
        assert session.finished
        assert owner.snapshot()["estimated_cost_cny"] == pytest.approx(0.000033)
        assert owner.snapshot()["cost_complete"] is True
    finally:
        await session.close()
        close_session_usage("local-session", owner)
    await session.close()

    failed_event, transcript_event, usage_event = events
    assert failed_event["error_type"] == "ASRTranscriptionFailed"
    assert transcript_event["is_final"] is True
    assert "Meeting content" not in str(events) and "Private error" not in str(events)
    assert usage_event["session_id"] == "local-session"
    assert usage_event["provider_session_id"] == "upstream-session"
    assert usage_event["outcome"] == "ok"
    assert usage_event["usage"] == {"submitted_audio_ms": 100}
    assert usage_event["usage_source"] == "estimate"


@pytest.mark.asyncio
async def test_asr_session_returns_none_when_receive_runs_after_close() -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {
                "type": "conversation.item.input_audio_transcription.text",
                "text": "Welcome",
                "stash": "",
            },
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )
    await session.connect()
    await session.close()

    transcript = await session.receive_transcript()

    assert transcript is None


@pytest.mark.asyncio
async def test_asr_session_returns_none_when_no_transcript_event_arrives(monkeypatch) -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {"type": "input_audio_buffer.speech_started"},
            {"type": "conversation.item.created"},
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )

    async def immediate_wait_for(awaitable, timeout: float):
        assert timeout == 0.12
        return await awaitable

    monkeypatch.setattr(asyncio, "wait_for", immediate_wait_for)

    transcript = await session.send_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert transcript is None


@pytest.mark.asyncio
async def test_asr_session_limits_low_latency_receive_attempts(monkeypatch) -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {"type": "input_audio_buffer.speech_started"},
            {"type": "input_audio_buffer.committed"},
            {"type": "conversation.item.created"},
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )
    timeouts: list[float] = []

    async def immediate_wait_for(awaitable, timeout: float):
        timeouts.append(timeout)
        return await awaitable

    monkeypatch.setattr(asyncio, "wait_for", immediate_wait_for)

    transcript = await session.send_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert transcript is None
    assert timeouts == [0.12, 0.12, 0.12]


@pytest.mark.asyncio
async def test_asr_session_parses_final_transcript() -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {
                "type": "conversation.item.input_audio_transcription.completed",
                "transcript": "Welcome to FlowTrans.",
                "item_id": "first",
            },
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )

    transcript = await session.send_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert transcript == AsrTranscript(text="Welcome to FlowTrans.", is_final=True, item_id="first")


@pytest.mark.asyncio
async def test_asr_session_returns_none_for_empty_transcript() -> None:
    websocket = FakeAsrWebSocket(
        messages=[
            {"type": "conversation.item.input_audio_transcription.text", "text": "", "stash": ""},
        ]
    )
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )

    transcript = await session.send_audio(b"abc", mime_type="audio/pcm;rate=16000;channels=1")

    assert transcript is None


@pytest.mark.asyncio
async def test_asr_session_close_is_idempotent() -> None:
    websocket = FakeAsrWebSocket()
    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=FakeConnector(websocket),
    )

    await session.connect()
    await session.close()
    await session.close()

    assert websocket.closed is True


@pytest.mark.asyncio
async def test_asr_session_wraps_connection_failures() -> None:
    async def failing_connector(url: str, headers: dict[str, str]):
        raise RuntimeError("network down")

    session = DashScopeAsrSession(
        api_key="test-key",
        model="qwen3-asr-flash-realtime",
        connect=failing_connector,
    )

    with pytest.raises(DashScopeAsrSessionError, match="ASR realtime connection failed"):
        await session.connect()
