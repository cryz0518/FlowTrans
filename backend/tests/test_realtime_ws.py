import asyncio
import base64
import json

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.main import create_app
from app.providers.dashscope_asr import AsrTranscript, DashScopeAsrSessionError, DashScopeAsrStartupError
from app.providers.dashscope_provider import DashScopeProvider, DashScopeProviderResult, ProviderRuntimeError
from app.providers.fake_provider import FakeProvider
from app.ws.realtime import _stream_recognized_subtitles, _stream_transcripts

EMPTY_USAGE = {"total_tokens": 0, "tokens_complete": True, "estimated_cost_cny": 0, "cost_complete": True}


def make_payload(chunk_index: int = 0) -> dict:
    return {
        "session_id": "session-a",
        "chunk_index": chunk_index,
        "captured_at_ms": chunk_index * 500,
        "input_source": "microphone",
        "mime_type": "audio/webm",
        "payload_b64": base64.b64encode(b"abc").decode("ascii"),
    }


def test_realtime_closes_with_specific_error_when_asr_cannot_start(monkeypatch) -> None:
    class UnavailableProvider:
        async def append_audio(self, audio: bytes, mime_type: str) -> None:
            raise DashScopeAsrStartupError("ASR startup failed (WebSocket 1006)")

        async def receive_transcript_translation(self):
            pytest.fail("The transcript stream should start after ASR accepts audio")

    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: UnavailableProvider())
    with TestClient(create_app()).websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload())
        assert websocket.receive_json() == {"type": "error", "message": "ASR startup failed (WebSocket 1006)"}
        with pytest.raises(WebSocketDisconnect) as closed:
            websocket.receive_json()
        assert closed.value.code == 1011


def test_realtime_websocket_accepts_chunk_and_returns_subtitle_event(monkeypatch) -> None:
    class NonStreamingProvider:
        def transcribe_and_translate(
            self,
            chunk_index: int,
            audio: bytes | None = None,
            mime_type: str | None = None,
        ):
            return type(
                "ProviderResult",
                (),
                {
                    "source_text": "Welcome",
                    "translated_text": "Welcome.",
                    "is_final": False,
                },
            )()

        def revise_previous(self, chunk_index: int) -> None:
            return None

    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: NonStreamingProvider())
    client = TestClient(create_app())

    with client.websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload())
        response = websocket.receive_json()

    assert response["type"] == "subtitle_events"
    assert response["events"][0]["event_type"] == "partial"


def test_realtime_acknowledges_audio_before_background_subtitle(monkeypatch) -> None:
    class StreamingProvider:
        def __init__(self) -> None:
            self.appended: list[dict] = []
            self.receive_calls = 0

        async def append_audio(self, audio: bytes, mime_type: str) -> None:
            self.appended.append({"audio": audio, "mime_type": mime_type})

        async def receive_transcript_translation(self):
            self.receive_calls += 1
            if self.receive_calls == 1:
                return type(
                    "ProviderResult",
                    (),
                    {
                        "source_text": "Welcome",
                        "translated_text": "欢迎",
                        "is_final": False,
                        "reason": None,
                    },
                )()
            return None

        def revise_previous(self, chunk_index: int) -> None:
            return None

        async def close(self) -> None:
            return None

    provider = StreamingProvider()
    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: provider)
    client = TestClient(create_app())

    with client.websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload())
        ack = websocket.receive_json()
        subtitles = websocket.receive_json()

    assert ack == {"type": "audio_chunk_accepted", "session_id": "session-a", "chunk_index": 0}
    assert provider.appended == [{"audio": b"abc", "mime_type": "audio/webm"}]
    assert subtitles["type"] == "subtitle_events"
    assert subtitles["events"][0]["translated_text"] == "欢迎"


def test_realtime_stream_includes_final_correction_reason(monkeypatch) -> None:
    class StreamingProvider:
        def __init__(self) -> None:
            self.appended: list[dict] = []
            self.receive_calls = 0

        async def append_audio(self, audio: bytes, mime_type: str) -> None:
            self.appended.append({"audio": audio, "mime_type": mime_type})

        async def receive_transcript_translation(self):
            self.receive_calls += 1
            if self.receive_calls == 1:
                return type(
                    "ProviderResult",
                    (),
                    {
                        "source_text": "Welcome to FlowTrans.",
                        "translated_text": "欢迎使用 FlowTrans。",
                        "is_final": True,
                        "reason": "根据完整语句修正翻译",
                    },
                )()
            return None

        async def close(self) -> None:
            return None

    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: StreamingProvider())
    client = TestClient(create_app())

    with client.websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload())
        websocket.receive_json()
        subtitles = websocket.receive_json()

    assert subtitles["events"][0]["event_type"] == "final"
    assert subtitles["events"][0]["reason"] == "根据完整语句修正翻译"


def test_realtime_returns_asr_error_and_keeps_connection(monkeypatch) -> None:
    class FailingAsrProvider:
        def __init__(self) -> None:
            self.calls = 0

        def transcribe_and_translate(
            self,
            chunk_index: int,
            audio: bytes | None = None,
            mime_type: str | None = None,
        ):
            self.calls += 1
            if self.calls == 1:
                raise DashScopeAsrSessionError("ASR realtime request failed")
            return type(
                "ProviderResult",
                (),
                {
                    "source_text": "Welcome",
                    "translated_text": "欢迎",
                    "is_final": False,
                },
            )()

        def revise_previous(self, chunk_index: int) -> None:
            return None

    provider = FailingAsrProvider()
    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: provider)
    client = TestClient(create_app())

    with client.websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload(0))
        first = websocket.receive_json()
        websocket.send_json(make_payload(1))
        second = websocket.receive_json()

    assert first == {"type": "error", "message": "ASR realtime request failed"}
    assert second["type"] == "subtitle_events"


def test_realtime_closes_provider_on_disconnect(monkeypatch) -> None:
    class ClosingProvider:
        def __init__(self) -> None:
            self.closed = False

        def transcribe_and_translate(
            self,
            chunk_index: int,
            audio: bytes | None = None,
            mime_type: str | None = None,
        ):
            return type(
                "ProviderResult",
                (),
                {
                    "source_text": "Welcome",
                    "translated_text": "欢迎",
                    "is_final": False,
                },
            )()

        def revise_previous(self, chunk_index: int) -> None:
            return None

        async def close(self) -> None:
            self.closed = True

    provider = ClosingProvider()
    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: provider)
    client = TestClient(create_app())

    with client.websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload())
        websocket.receive_json()

    assert provider.closed is True


@pytest.mark.asyncio
async def test_stream_transcripts_exits_when_client_disconnects() -> None:
    class DisconnectingWebSocket:
        async def send_json(self, payload: dict) -> None:
            raise WebSocketDisconnect(code=1006)

    class StreamingProvider:
        async def receive_transcript_translation(self):
            return type(
                "ProviderResult",
                (),
                {
                    "source_text": "Welcome",
                    "translated_text": "Welcome.",
                    "is_final": True,
                },
            )()

    await _stream_transcripts(DisconnectingWebSocket(), StreamingProvider(), "session-a")


def test_realtime_finish_drains_final_subtitles_and_closes_provider(monkeypatch) -> None:
    class FinishingProvider:
        def __init__(self) -> None:
            self.finish_requested = asyncio.Event()
            self.asr_finished = False
            self.closed = False
            self.final_sent = False
            self.audio_chunks: list[bytes] = []
            self.session_id = None

        def set_session_id(self, session_id: str) -> None:
            self.session_id = session_id

        async def append_audio(self, audio: bytes, mime_type: str) -> None:
            self.audio_chunks.append(audio)

        async def finish_audio(self) -> None:
            self.finish_requested.set()

        async def receive_transcript_translation(self):
            await self.finish_requested.wait()
            if self.final_sent:
                self.asr_finished = True
                return None
            self.final_sent = True
            return type("ProviderResult", (), {"source_text": "The last sentence", "translated_text": "最后一句", "is_final": True})()

        async def close(self) -> None:
            self.closed = True

    provider = FinishingProvider()
    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: provider)
    with TestClient(create_app()).websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload(0))
        websocket.send_json(make_payload(1))
        websocket.send_json({"type": "finish"})
        assert websocket.receive_json()["chunk_index"] == 0
        assert websocket.receive_json()["chunk_index"] == 1
        final = websocket.receive_json()["events"][0]
        assert final["event_type"] == "final"
        assert final["source_text"] == "The last sentence"
        assert websocket.receive_json() == {"type": "session_finished", "usage": EMPTY_USAGE}

    assert provider.session_id == "session-a"
    assert provider.audio_chunks == [b"abc", b"abc"]
    assert provider.closed


def test_realtime_finish_without_audio_returns_terminal_message(monkeypatch) -> None:
    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: FakeProvider())
    with TestClient(create_app()).websocket_connect("/ws/realtime") as websocket:
        websocket.send_json({"type": "finish"})
        assert websocket.receive_json() == {"type": "session_finished", "usage": EMPTY_USAGE}


def test_realtime_reports_background_failure_without_waiting_for_more_audio(monkeypatch) -> None:
    class FailingProvider:
        closed = False

        async def append_audio(self, audio: bytes, mime_type: str) -> None:
            return None

        async def receive_transcript_translation(self):
            raise ProviderRuntimeError("private provider details")

        async def close(self) -> None:
            self.closed = True

    provider = FailingProvider()
    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: provider)
    with TestClient(create_app()).websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload())
        assert websocket.receive_json()["type"] == "audio_chunk_accepted"
        assert websocket.receive_json() == {"type": "error", "message": "Realtime subtitle stream failed"}
        with pytest.raises(WebSocketDisconnect) as closed:
            websocket.receive_json()
        assert closed.value.code == 1011

    assert provider.closed


def test_realtime_finish_timeout_reports_error_without_confirming_completion(monkeypatch) -> None:
    class StallingProvider:
        closed = False

        async def append_audio(self, audio: bytes, mime_type: str) -> None:
            return None

        async def finish_audio(self) -> None:
            return None

        async def receive_transcript_translation(self):
            await asyncio.Event().wait()

        async def close(self) -> None:
            self.closed = True

    provider = StallingProvider()
    monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: provider)
    monkeypatch.setattr("app.ws.realtime.FINISH_TIMEOUT_SECONDS", 0.02)
    with TestClient(create_app()).websocket_connect("/ws/realtime") as websocket:
        websocket.send_json(make_payload())
        assert websocket.receive_json()["type"] == "audio_chunk_accepted"
        websocket.send_json({"type": "finish"})
        assert websocket.receive_json() == {"type": "error", "message": "Timed out while waiting for final subtitles"}
        with pytest.raises(WebSocketDisconnect) as closed:
            websocket.receive_json()
        assert closed.value.code == 1011

    assert provider.closed


@pytest.mark.asyncio
@pytest.mark.parametrize(("connected", "expected_sleeps"), [(True, []), (False, [0.05])])
async def test_asr_only_backs_off_when_disconnected(monkeypatch, connected, expected_sleeps) -> None:
    class StreamingProvider:
        asr_connected = connected
        asr_finished = False
        receive_count = 0

        async def receive_transcript_translation(self):
            self.receive_count += 1
            self.asr_finished = self.receive_count == 2
            return None

    sleeps = []

    async def track_sleep(seconds: float) -> None:
        sleeps.append(seconds)

    monkeypatch.setattr("app.ws.realtime.asyncio.sleep", track_sleep)
    await _stream_transcripts(None, StreamingProvider(), "session-a")
    assert sleeps == expected_sleeps


class ControlledTranslations:
    asr_connected = True
    asr_finished = False

    def __init__(self) -> None:
        self.transcripts: asyncio.Queue[AsrTranscript | None] = asyncio.Queue()
        self.started: asyncio.Queue[tuple[str, str]] = asyncio.Queue()
        self.replies: dict[str, asyncio.Future[str]] = {}

    async def receive_transcript(self) -> AsrTranscript | None:
        transcript = await self.transcripts.get()
        self.asr_finished = transcript is None
        return transcript

    async def translate_transcript(self, transcript: AsrTranscript, *, previous_source: str = "") -> DashScopeProviderResult:
        reply = asyncio.get_running_loop().create_future()
        self.replies[transcript.text] = reply
        self.started.put_nowait((transcript.text, previous_source))
        return DashScopeProviderResult(transcript.text, await reply, transcript.is_final)

    async def next_request(self) -> tuple[str, str]:
        return await asyncio.wait_for(self.started.get(), 1)


class CapturingSubtitleSocket:
    def __init__(self) -> None:
        self.events: asyncio.Queue[dict] = asyncio.Queue()

    async def send_json(self, message: dict) -> None:
        self.events.put_nowait(message["events"][0])

    async def next_event(self) -> dict:
        return await asyncio.wait_for(self.events.get(), 1)


@pytest.mark.asyncio
async def test_partial_waits_without_empty_failure_revision_when_translation_is_skipped() -> None:
    class WaitingForMoreWords(ControlledTranslations):
        async def translate_transcript(self, transcript: AsrTranscript, *, previous_source: str = "") -> None:
            self.started.put_nowait((transcript.text, previous_source))

    provider = WaitingForMoreWords()
    socket = CapturingSubtitleSocket()
    stream = asyncio.create_task(_stream_recognized_subtitles(socket, provider, "session-a", asyncio.Event()))
    try:
        provider.transcripts.put_nowait(AsrTranscript("I", False, "first"))
        assert (await socket.next_event())["translation_pending"] is True
        assert await provider.next_request() == ("I", "")
        assert socket.events.empty()
    finally:
        stream.cancel()
        await asyncio.gather(stream, return_exceptions=True)


@pytest.mark.asyncio
async def test_slow_partial_and_final_do_not_block_later_subtitles() -> None:
    provider = ControlledTranslations()
    socket = CapturingSubtitleSocket()
    finishing = asyncio.Event()
    stream = asyncio.create_task(_stream_recognized_subtitles(socket, provider, "session-a", finishing))
    try:
        provider.transcripts.put_nowait(AsrTranscript("A slow draft", False, "first"))
        draft = await socket.next_event()
        assert draft["translated_text"] == ""
        assert await provider.next_request() == ("A slow draft", "")

        provider.transcripts.put_nowait(AsrTranscript("The first final", True, "first"))
        first = await socket.next_event()
        assert first["translation_pending"] is True
        assert await provider.next_request() == ("The first final", "")

        provider.transcripts.put_nowait(AsrTranscript("The second final", True, "second"))
        second = await socket.next_event()
        assert second["source_text"] == "The second final"
        assert await provider.next_request() == ("The second final", "")
        provider.replies["The second final"].set_result("第二句")
        second_translation = await socket.next_event()
        assert second_translation["replaces_event_id"] == second["event_id"]
        assert second_translation["translated_text"] == "第二句"
        assert not provider.replies["The first final"].done()

        provider.replies["A slow draft"].set_result("过期草稿")
        finishing.set()
        provider.transcripts.put_nowait(None)
        await asyncio.sleep(0)
        assert not stream.done()

        provider.replies["The first final"].set_exception(ProviderRuntimeError("private provider details"))
        first_translation = await socket.next_event()
        assert first_translation["replaces_event_id"] == first["event_id"]
        assert first_translation["translated_text"] == ""
        assert first_translation["translation_pending"] is False
        assert first_translation["reason"] == "翻译失败"
        await asyncio.wait_for(stream, 1)
        assert socket.events.empty()
    finally:
        stream.cancel()
        await asyncio.gather(stream, return_exceptions=True)


@pytest.mark.asyncio
async def test_partial_translation_coalesces_and_can_update_current_turn() -> None:
    provider = ControlledTranslations()
    socket = CapturingSubtitleSocket()
    stream = asyncio.create_task(_stream_recognized_subtitles(socket, provider, "session-a", asyncio.Event()))
    try:
        provider.transcripts.put_nowait(AsrTranscript("Here is", False, "current"))
        await socket.next_event()
        assert await provider.next_request() == ("Here is", "")

        provider.transcripts.put_nowait(AsrTranscript("Here is some", False, "current"))
        provider.transcripts.put_nowait(AsrTranscript("Here is some more text", False, "current"))
        await socket.next_event()
        latest = await socket.next_event()
        provider.replies["Here is"].set_result("这里是")
        approximation = await socket.next_event()
        assert approximation["replaces_event_id"] == latest["event_id"]
        assert approximation["translated_text"] == "这里是"
        assert approximation["translation_source_text"] == "Here is"
        assert await provider.next_request() == ("Here is some more text", "Here is")

        provider.transcripts.put_nowait(AsrTranscript("Here is a new sentence", False, "new"))
        new_sentence = await socket.next_event()
        assert new_sentence["translated_text"] == ""
        provider.replies["Here is some more text"].set_result("一些更多文字")
        assert await provider.next_request() == ("Here is a new sentence", "")
        provider.replies["Here is a new sentence"].set_result("这是新的一句")
        new_translation = await socket.next_event()
        assert new_translation["replaces_event_id"] == new_sentence["event_id"]
        assert new_translation["translated_text"] == "这是新的一句"
    finally:
        stream.cancel()
        await asyncio.gather(stream, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("tail", ["", "Then we left"])
async def test_confirmed_segments_translate_before_asr_completes_without_repeating_the_item(tail: str) -> None:
    class FinalOnlyTranslations(ControlledTranslations):
        async def translate_transcript(
            self, transcript: AsrTranscript, *, previous_source: str = ""
        ) -> DashScopeProviderResult | None:
            if transcript.is_final:
                return await super().translate_transcript(transcript, previous_source=previous_source)
            return None

    provider = FinalOnlyTranslations()
    socket = CapturingSubtitleSocket()
    stream = asyncio.create_task(_stream_recognized_subtitles(socket, provider, "session-a", asyncio.Event()))

    async def complete_translation(event: dict, source: str, translated: str) -> None:
        assert event["event_type"] == "final"
        assert event["source_text"] == source
        assert event["translation_pending"] is True
        assert await provider.next_request() == (source, "")
        provider.replies[source].set_result(translated)
        revision = await socket.next_event()
        assert revision["replaces_event_id"] == event["event_id"]
        assert revision["translated_text"] == translated
        assert revision["translation_pending"] is False

    try:
        legacy = "This is the older protocol. Keep its final together."
        provider.transcripts.put_nowait(AsrTranscript(legacy, True, "legacy"))
        await complete_translation(await socket.next_event(), legacy, "旧协议的完整句子。")

        first = "We started,"
        second = "then we stopped."
        draft = f"{first} {second}"
        provider.transcripts.put_nowait(AsrTranscript(draft, False, "item", confirmed_text="We started"))
        speculative = await socket.next_event()
        assert speculative["event_type"] == "partial"
        assert speculative["source_text"] == draft
        assert provider.started.empty()

        provider.transcripts.put_nowait(AsrTranscript(draft, False, "item", confirmed_text=first))
        comma = await socket.next_event()
        period_preview = await socket.next_event()
        assert comma["utterance_id"] == speculative["utterance_id"]
        assert period_preview["event_type"] == "partial"
        assert period_preview["source_text"] == second
        assert period_preview["utterance_id"] != comma["utterance_id"]
        await complete_translation(comma, first, "我们开始了，")

        full_text = f"{draft} {tail}".strip()
        provider.transcripts.put_nowait(AsrTranscript(full_text, False, "item", confirmed_text=draft))
        period = await socket.next_event()
        assert period["utterance_id"] == period_preview["utterance_id"]
        if tail:
            tail_preview = await socket.next_event()
            assert tail_preview["event_type"] == "partial"
            assert tail_preview["source_text"] == tail
        await complete_translation(period, second, "后来我们停了。")

        provider.transcripts.put_nowait(AsrTranscript(full_text, True, "item"))
        if tail:
            final_tail = await socket.next_event()
            assert final_tail["utterance_id"] == tail_preview["utterance_id"]
            await complete_translation(final_tail, tail, "然后我们离开了。")
        provider.transcripts.put_nowait(None)
        await asyncio.wait_for(stream, 1)
        assert provider.started.empty()
        assert socket.events.empty()
    finally:
        stream.cancel()
        await asyncio.gather(stream, return_exceptions=True)


def test_dashscope_websocket_finishes_after_final_translation_revision(monkeypatch) -> None:
    class FinishingAsr:
        connected = True
        finished = False
        closed = False

        def __init__(self) -> None:
            self.transcripts: asyncio.Queue[AsrTranscript | None] = asyncio.Queue()

        async def append_audio(self, audio: bytes, mime_type: str) -> None:
            self.transcripts.put_nowait(AsrTranscript("On the way out, draft", False, "last"))

        async def finish(self) -> None:
            self.transcripts.put_nowait(AsrTranscript("On the way out, we met.", True, "last"))
            self.transcripts.put_nowait(None)

        async def receive_transcript(self) -> AsrTranscript | None:
            transcript = await self.transcripts.get()
            self.finished = transcript is None
            return transcript

        async def close(self) -> None:
            self.closed = True

    def translate(request: httpx.Request) -> httpx.Response:
        assert str(request.url) == "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
        prompt = json.loads(request.content)["messages"][1]["content"]
        source = prompt.splitlines()[-1]
        translations = {"On the way out,": "临走时", "On the way out, we met.": "临走时我们见面了。"}
        return httpx.Response(200, json={
            "output": {"text": translations[source]},
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        })

    class TtsSynthesizer:
        def synthesize(self, **kwargs) -> bytes:
            assert kwargs["text"] == "你好"
            return b"audio"

    asr = FinishingAsr()
    with httpx.Client(transport=httpx.MockTransport(translate)) as http_client:
        provider = DashScopeProvider("test-key", http_client=http_client, asr_session=asr)
        monkeypatch.setattr("app.ws.realtime.create_provider", lambda settings: provider)
        monkeypatch.setattr("dashscope.base_websocket_api_url", "wss://dashscope.aliyuncs.com/api-ws/v1/inference")
        monkeypatch.setattr(
            "app.api.tts.create_provider", lambda settings: DashScopeProvider("test-key", tts_synthesizer=TtsSynthesizer()),
        )
        client = TestClient(create_app())
        with client.websocket_connect("/ws/realtime") as websocket:
            websocket.send_json(make_payload())
            assert websocket.receive_json()["type"] == "audio_chunk_accepted"
            partial = websocket.receive_json()["events"][0]
            preview = websocket.receive_json()["events"][0]
            assert partial["source_text"] == "On the way out, draft"
            assert preview["replaces_event_id"] == partial["event_id"]
            assert preview["translation_source_text"] == "On the way out,"
            speech = client.post("/api/tts/synthesize", json={"text": "你好", "session_id": "session-a"})
            assert speech.content == b"audio"
            websocket.send_json({"type": "finish"})
            final = websocket.receive_json()["events"][0]
            revision = websocket.receive_json()["events"][0]
            assert final["source_text"] == "On the way out, we met."
            assert final["translation_pending"] is True
            assert final["translated_text"] == "临走时"
            assert final["translation_source_text"] == "On the way out,"
            assert revision["replaces_event_id"] == final["event_id"]
            assert revision["translated_text"] == "临走时我们见面了。"
            assert revision["translation_source_text"] == final["source_text"]
            assert websocket.receive_json() == {
                "type": "session_finished",
                "usage": {
                    "total_tokens": 30, "tokens_complete": True, "estimated_cost_cny": 0.000427,
                    "cost_complete": True,
                },
            }

    assert asr.closed
