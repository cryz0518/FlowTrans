import base64
import asyncio
import json
import logging
from dataclasses import dataclass
from time import perf_counter
from typing import Awaitable, Callable, Protocol
from uuid import uuid4

import websockets
from websockets.exceptions import ConnectionClosed

from app.core.session_usage import begin_provider_call
from app.core.telemetry import elapsed_ms, record_event

logger = logging.getLogger(__name__)
TRANSCRIPT_RECEIVE_ATTEMPTS = 3
TRANSCRIPT_RECEIVE_TIMEOUT_SECONDS = 0.12
SESSION_UPDATE_TIMEOUT_SECONDS = 5
PCM_BYTES_PER_MILLISECOND = 32  # 16 kHz mono PCM16


class JsonWebSocket(Protocol):
    async def send_json(self, payload: dict) -> None: ...
    async def receive_json(self) -> dict: ...
    async def close(self) -> None: ...


ConnectFn = Callable[[str, dict[str, str]], Awaitable[JsonWebSocket]]


class DashScopeAsrSessionError(RuntimeError):
    pass


class DashScopeAsrStartupError(DashScopeAsrSessionError):
    pass


@dataclass(frozen=True)
class AsrTranscript:
    text: str
    is_final: bool
    item_id: str | None = None
    confirmed_text: str | None = None


class _WebsocketsJsonAdapter:
    def __init__(self, websocket) -> None:
        self._websocket = websocket

    async def send_json(self, payload: dict) -> None:
        await self._websocket.send(json.dumps(payload))

    async def receive_json(self) -> dict:
        message = await self._websocket.recv()
        return json.loads(message)

    async def close(self) -> None:
        await self._websocket.close()


async def default_connect(url: str, headers: dict[str, str]) -> JsonWebSocket:
    websocket = await websockets.connect(url, additional_headers=headers)
    return _WebsocketsJsonAdapter(websocket)


class DashScopeAsrSession:
    def __init__(
        self,
        api_key: str,
        model: str,
        endpoint: str = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime",
        connect: ConnectFn = default_connect,
    ) -> None:
        self._api_key = api_key
        self._model = model
        self._endpoint = endpoint
        self._connect = connect
        self._websocket: JsonWebSocket | None = None
        self._ready = False
        self._last_partial: AsrTranscript | None = None
        self.session_id: str | None = None
        self.finished = False
        self._started: float | None = None
        self._finish_usage: Callable[..., None] | None = None
        self._submitted_bytes = 0
        self._provider_session_id: str | None = None

    @property
    def connected(self) -> bool:
        return self._ready

    async def connect(self) -> None:
        if self._websocket is not None:
            return
        self._started = perf_counter()
        self._finish_usage = begin_provider_call(self.session_id, "asr", self._model, self._endpoint)
        self.finished = False
        try:
            self._websocket = await self._connect(
                f"{self._endpoint}?model={self._model}",
                {
                    "Authorization": f"Bearer {self._api_key}",
                    "OpenAI-Beta": "realtime=v1",
                },
            )
            await self._websocket.send_json(
                {
                    "type": "session.update",
                    "event_id": f"event_{uuid4().hex}",
                    "session": {
                        "modalities": ["text"],
                        "input_audio_format": "pcm",
                        "sample_rate": 16000,
                        "input_audio_transcription": {},
                        "turn_detection": {
                            "type": "server_vad",
                            "threshold": 0.0,
                            "silence_duration_ms": 250,
                        },
                    },
                }
            )
            async with asyncio.timeout(SESSION_UPDATE_TIMEOUT_SECONDS):
                while True:
                    event = await self._websocket.receive_json()
                    event_type = event.get("type")
                    if event_type in {"session.created", "session.updated"}:
                        self._remember_provider_session(event)
                    if event_type == "session.updated":
                        self._ready = True
                        return
                    if event_type == "error":
                        raise DashScopeAsrStartupError("DashScope 语音识别服务拒绝了会话配置")
        except ConnectionClosed as exc:
            close_code = exc.rcvd.code if exc.rcvd else 1006
            await self.close(error_type=type(exc).__name__, close_code=close_code)
            raise DashScopeAsrStartupError(f"DashScope 语音识别初始化时断开（WebSocket {close_code}）") from exc
        except TimeoutError as exc:
            await self.close(error_type=type(exc).__name__)
            raise DashScopeAsrStartupError("等待 DashScope 语音识别初始化超时") from exc
        except Exception as exc:
            await self.close(error_type=type(exc).__name__)
            if isinstance(exc, DashScopeAsrStartupError):
                raise
            raise DashScopeAsrStartupError("ASR realtime connection failed") from exc

    async def send_audio(self, audio: bytes, mime_type: str) -> AsrTranscript | None:
        await self.append_audio(audio, mime_type)
        return await self.receive_transcript()

    async def append_audio(self, audio: bytes, mime_type: str) -> None:
        await self.connect()
        assert self._websocket is not None
        try:
            await self._send_audio_append(audio)
        except Exception as exc:
            logger.warning("ASR audio append failed; reconnecting and retrying once")
            await self.close(error_type=type(exc).__name__)
            try:
                await self.connect()
                await self._send_audio_append(audio)
            except DashScopeAsrStartupError:
                raise
            except Exception as retry_exc:
                await self.close(error_type=type(retry_exc).__name__)
                raise DashScopeAsrSessionError("ASR realtime connection lost while sending audio") from retry_exc
        self._submitted_bytes += len(audio)

    async def finish(self) -> None:
        websocket = self._websocket
        if websocket is None:
            self.finished = True
            return
        try:
            await websocket.send_json({"type": "session.finish", "event_id": f"event_{uuid4().hex}"})
        except Exception as exc:
            await self.close(error_type=type(exc).__name__)
            raise DashScopeAsrSessionError("ASR realtime finish failed") from exc

    async def receive_transcript(self) -> AsrTranscript | None:
        websocket = self._websocket
        if websocket is None or not self.connected or self.finished:
            return None
        for _ in range(TRANSCRIPT_RECEIVE_ATTEMPTS):
            try:
                event = await asyncio.wait_for(
                    websocket.receive_json(),
                    timeout=TRANSCRIPT_RECEIVE_TIMEOUT_SECONDS,
                )
            except TimeoutError:
                return None
            except Exception as exc:
                if websocket is not self._websocket:
                    return None
                close_code = (exc.rcvd.code if exc.rcvd else 1006) if isinstance(exc, ConnectionClosed) else None
                await self.close(error_type=type(exc).__name__, close_code=close_code)
                raise DashScopeAsrSessionError("ASR realtime receive failed") from exc
            if websocket is not self._websocket:
                return None
            event_type = event.get("type")
            if event_type == "session.finished":
                self.finished = True
                self._report_usage()
                return None
            if event_type in {"session.created", "session.updated"}:
                self._remember_provider_session(event)
            if event_type == "error":
                await self.close(error_type="ASRUpstreamError")
                raise DashScopeAsrSessionError("ASR realtime service returned an error")
            if event_type == "conversation.item.input_audio_transcription.failed":
                record_event(
                    "asr_transcript_failed",
                    session_id=self.session_id,
                    provider_session_id=self._provider_session_id,
                    error_type="ASRTranscriptionFailed",
                )
                continue
            transcript = self._parse_event(event)
            if transcript is not None:
                record_event(
                    "asr_transcript_received",
                    session_id=self.session_id,
                    provider_session_id=self._provider_session_id,
                    is_final=transcript.is_final,
                )
                return transcript
        return None

    def _remember_provider_session(self, event: dict) -> None:
        session = event.get("session")
        if isinstance(session, dict) and isinstance(session.get("id"), str):
            self._provider_session_id = session["id"]

    async def close(self, *, error_type: str | None = None, close_code: int | None = None) -> None:
        websocket = self._websocket
        self._websocket = None
        self._ready = False
        self._report_usage(error_type=error_type, close_code=close_code)
        self._submitted_bytes = 0
        self._provider_session_id = None
        self._last_partial = None
        if websocket is not None:
            try:
                await websocket.close()
            except Exception:
                return

    def _report_usage(self, *, error_type: str | None = None, close_code: int | None = None) -> None:
        started = self._started
        finish_usage = self._finish_usage
        self._started = None
        self._finish_usage = None
        if started is not None and finish_usage is not None:
            finish_usage(
                duration_ms=elapsed_ms(started),
                outcome="ok" if self.finished and error_type is None else "error",
                error_type=error_type or (None if self.finished else "ASRSessionIncomplete"),
                close_code=close_code,
                provider_session_id=self._provider_session_id,
                usage={"submitted_audio_ms": self._submitted_bytes / PCM_BYTES_PER_MILLISECOND},
                usage_source="estimate",
            )

    async def _send_audio_append(self, audio: bytes) -> None:
        assert self._websocket is not None
        await self._websocket.send_json(
            {
                "type": "input_audio_buffer.append",
                "event_id": f"event_{uuid4().hex}",
                "audio": base64.b64encode(audio).decode("ascii"),
            }
        )

    def _parse_event(self, event: dict) -> AsrTranscript | None:
        event_type = event.get("type")
        confirmed_text = None
        is_final = event_type in (
            "conversation.item.input_audio_transcription.completed",
            "response.audio_transcript.done",
        )
        if is_final:
            text = str(event.get("transcript") or "").strip()
        elif event_type == "conversation.item.input_audio_transcription.text":
            prefix = event.get("text")
            confirmed_text = prefix.strip() if isinstance(prefix, str) else None
            text = f"{prefix or ''}{event.get('stash') or ''}".strip()
        elif event_type == "response.audio_transcript.delta":
            text = str(event.get("delta") or "").strip()
        else:
            return None
        if not text:
            return None

        item_id = event.get("item_id")
        transcript = AsrTranscript(
            text, is_final, item_id if isinstance(item_id, str) else None, confirmed_text=confirmed_text
        )
        if is_final:
            if self._last_partial is not None and self._last_partial.item_id == transcript.item_id:
                self._last_partial = None
        elif transcript == self._last_partial:
            return None
        else:
            self._last_partial = transcript
        return transcript
