import asyncio
import re
from collections.abc import AsyncGenerator
from contextlib import aclosing, suppress
from dataclasses import dataclass
from queue import Empty, Full, Queue
from threading import Event, Lock
from time import perf_counter
from typing import Any

import httpx

from app.core.dashscope_pricing import count_tts_billable_characters
from app.core.session_usage import begin_provider_call
from app.core.telemetry import elapsed_ms
from app.providers.dashscope_asr import AsrTranscript, DashScopeAsrSession

PARTIAL_TRANSLATION_MIN_TEXT_GROWTH = 12
PARTIAL_TRANSLATION_MIN_CHARS = 6
PARTIAL_TRANSLATION_MIN_WORDS = 2
PARTIAL_TRANSLATION_429_COOLDOWN_SECONDS = 4
CLAUSE_ENDINGS = ",.!?;:，。！？；：．"
CLAUSE_CLOSERS = "\"'’”)]）】"
CLAUSE_END = re.compile(r"""(?:[,.!?;:](?=$|[\s"'’”)\]!?.,;:])|[，。！？；：．])["'’”)\]）】]*""")
TTS_COMPLETION_TIMEOUT_MS = 8_000
TTS_STREAM_TIMEOUT_SECONDS = 12
TTS_STREAM_BUFFER_CHUNKS = 32
TTS_STREAM_MAX_CHUNK_BYTES = 128 * 1024


class MissingDashScopeApiKey(RuntimeError):
    pass


class ProviderRuntimeError(RuntimeError):
    pass


class UnsupportedTtsStreamFormat(ProviderRuntimeError):
    pass


@dataclass(frozen=True)
class DashScopeProviderResult:
    source_text: str
    translated_text: str
    is_final: bool
    reason: str | None = None


def _normalize_partial_source(source_text: str) -> str:
    return source_text.strip().rstrip(CLAUSE_ENDINGS + CLAUSE_CLOSERS).strip().casefold()


def matches_translation_prefix(source_text: str, prefix: str) -> bool:
    source = source_text.strip().casefold()
    covered = _normalize_partial_source(prefix)
    if not covered or not source.startswith(covered):
        return False
    tail = source[len(covered):]
    if not tail:
        return True
    if covered[-1].isdigit() and re.match(r"[,.，．]\d", tail):
        return False
    return not (covered[-1].isalnum() and tail[0].isalnum())


@dataclass(frozen=True)
class DashScopeTtsResult:
    audio: bytes
    mime_type: str
    format: str
    sample_rate: int


class DashScopeTtsSynthesizer:
    def synthesize(
        self,
        *,
        api_key: str,
        model: str,
        voice: str,
        audio_format: str,
        sample_rate: int,
        text: str,
    ) -> bytes:
        try:
            import dashscope
            from dashscope.audio.tts_v2 import AudioFormat, SpeechSynthesizer
        except ImportError as exc:
            raise ProviderRuntimeError("dashscope package is required for CosyVoice TTS") from exc

        dashscope.api_key = api_key
        audio_format_value = self._audio_format_value(AudioFormat, audio_format, sample_rate)
        synthesizer = SpeechSynthesizer(
            model=model,
            voice=voice,
            format=audio_format_value,
        )
        try:
            audio = synthesizer.call(text, timeout_millis=TTS_COMPLETION_TIMEOUT_MS)
        except Exception:
            with suppress(Exception):
                synthesizer.close()
            raise
        if not isinstance(audio, bytes):
            raise ProviderRuntimeError("DashScope TTS response is invalid")
        return audio

    async def stream(self, *, api_key: str, model: str, voice: str, text: str) -> AsyncGenerator[bytes, None]:
        try:
            import dashscope
            from dashscope.audio.tts_v2 import AudioFormat, ResultCallback, SpeechSynthesizer
        except ImportError as exc:
            raise ProviderRuntimeError("dashscope package is required for CosyVoice TTS") from exc

        loop = asyncio.get_running_loop()
        deadline = loop.time() + TTS_STREAM_TIMEOUT_SECONDS
        audio: Queue[bytes] = Queue(maxsize=TTS_STREAM_BUFFER_CHUNKS)
        wake = asyncio.Event()
        done = Event()
        stopping = Event()
        lock = Lock()
        failure: ProviderRuntimeError | None = None

        def notify() -> None:
            with suppress(RuntimeError):
                loop.call_soon_threadsafe(wake.set)

        def finish(error: ProviderRuntimeError | None = None) -> None:
            nonlocal failure
            with lock:
                if done.is_set():
                    return
                failure = error
                done.set()
            notify()

        class Callback(ResultCallback):
            def on_data(self, data: bytes) -> None:
                if not data or stopping.is_set() or done.is_set():
                    return
                try:
                    if len(data) > TTS_STREAM_MAX_CHUNK_BYTES:
                        raise Full
                    audio.put_nowait(data)
                except Full:
                    finish(ProviderRuntimeError("DashScope TTS stream buffer is full"))
                else:
                    notify()

            def on_complete(self) -> None:
                finish()

            def on_error(self, _message: str) -> None:
                finish(ProviderRuntimeError("DashScope TTS stream failed"))

        dashscope.api_key = api_key
        synthesizer = SpeechSynthesizer(
            model=model,
            voice=voice,
            format=AudioFormat.MP3_24000HZ_MONO_256KBPS,
            callback=Callback(),
        )

        def close() -> None:
            with suppress(Exception):
                synthesizer.close()

        def run() -> None:
            try:
                if stopping.is_set():
                    return
                synthesizer.streaming_call(text)
                if not stopping.is_set():
                    synthesizer.streaming_complete(TTS_COMPLETION_TIMEOUT_MS)
            except Exception:
                finish(ProviderRuntimeError("DashScope TTS stream failed"))
            finally:
                close()
                if not stopping.is_set() and not done.is_set():
                    finish(ProviderRuntimeError("DashScope TTS stream closed before completion"))

        worker = loop.run_in_executor(None, run)
        try:
            while True:
                wake.clear()
                try:
                    chunk = audio.get_nowait()
                except Empty:
                    if done.is_set():
                        if not audio.empty():
                            continue
                        if failure is not None:
                            raise failure
                        return
                    try:
                        await asyncio.wait_for(wake.wait(), deadline - loop.time())
                    except TimeoutError as exc:
                        raise ProviderRuntimeError("DashScope TTS stream timed out") from exc
                else:
                    yield chunk
        finally:
            stopping.set()
            if not worker.done():
                await asyncio.shield(loop.run_in_executor(None, close))

    def _audio_format_value(self, audio_format_class: Any, audio_format: str, sample_rate: int) -> Any:
        if audio_format == "mp3" and sample_rate == 24000:
            return audio_format_class.MP3_24000HZ_MONO_256KBPS
        if audio_format == "wav" and sample_rate == 24000:
            return audio_format_class.WAV_24000HZ_MONO_16BIT
        raise ProviderRuntimeError(f"Unsupported TTS audio format: {audio_format}/{sample_rate}")


class DashScopeProvider:
    _endpoint = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
    _script = [
        ("Welcome to FlowTrans.", False),
        ("We are testing real-time captions.", True),
        ("The system can revise earlier mistakes.", True),
    ]

    def __init__(
        self,
        api_key: str | None,
        asr_endpoint: str = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime",
        asr_model: str = "qwen3-asr-flash-realtime",
        realtime_text_model: str = "qwen-flash",
        text_model: str = "qwen-plus",
        tts_endpoint: str = "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer",
        tts_model: str = "cosyvoice-v3-flash",
        tts_voice: str = "longanyang",
        tts_format: str = "mp3",
        tts_sample_rate: int = 24000,
        http_client: Any | None = None,
        asr_session: DashScopeAsrSession | None = None,
        tts_synthesizer: Any | None = None,
        *,
        text_endpoint: str = _endpoint,
    ) -> None:
        if not api_key:
            raise MissingDashScopeApiKey("DASHSCOPE_API_KEY is required when provider_mode is dashscope")
        self._api_key = api_key
        self._asr_endpoint = asr_endpoint
        self._asr_model = asr_model
        self._realtime_text_model = realtime_text_model
        self._text_model = text_model
        self._text_endpoint = text_endpoint
        self._tts_endpoint = tts_endpoint
        self._tts_model = tts_model
        self._tts_voice = tts_voice
        self._tts_format = tts_format
        self._tts_sample_rate = tts_sample_rate
        self._http_client = http_client or httpx.Client()
        self._tts_synthesizer = tts_synthesizer or DashScopeTtsSynthesizer()
        self._last_partial_source = ""
        self._last_partial_translation = ""
        self._partial_retry_at = 0.0
        self._session_id: str | None = None
        self._finishing = False
        self._asr_session = asr_session or DashScopeAsrSession(
            api_key=api_key,
            model=asr_model,
            endpoint=asr_endpoint,
        )

    def set_session_id(self, session_id: str) -> None:
        self._session_id = session_id
        if isinstance(self._asr_session, DashScopeAsrSession):
            self._asr_session.session_id = session_id

    @property
    def asr_connected(self) -> bool:
        return getattr(self._asr_session, "connected", False)

    @property
    def asr_finished(self) -> bool:
        return getattr(self._asr_session, "finished", False)

    async def finish_audio(self) -> None:
        self._finishing = True
        await self._asr_session.finish()

    def model_names(self) -> dict[str, str]:
        return {
            "asr_endpoint": self._asr_endpoint,
            "asr_model": self._asr_model,
            "realtime_text_model": self._realtime_text_model,
            "text_model": self._text_model,
            "tts_model": self._tts_model,
            "tts_voice": self._tts_voice,
        }

    async def transcribe_and_translate(
        self,
        chunk_index: int,
        audio: bytes | None = None,
        mime_type: str | None = None,
    ) -> DashScopeProviderResult | None:
        if audio is None:
            source_text, is_final = self._source_text_for_chunk(chunk_index)
            is_asr_partial = False
        else:
            transcript = await self._asr_session.send_audio(audio, mime_type or "application/octet-stream")
            if transcript is None:
                return None
            source_text = transcript.text
            is_final = transcript.is_final
            is_asr_partial = not is_final

        translated_text = self._translate_speech_text(source_text, is_final=not is_asr_partial)
        return DashScopeProviderResult(
            source_text=source_text,
            translated_text=translated_text,
            is_final=is_final,
            reason="根据完整语句修正翻译" if is_final and audio is not None else None,
        )

    async def append_audio(self, audio: bytes, mime_type: str) -> None:
        await self._asr_session.append_audio(audio, mime_type)

    async def receive_transcript(self) -> AsrTranscript | None:
        return await self._asr_session.receive_transcript()

    async def translate_transcript(
        self, transcript: AsrTranscript, *, previous_source: str = ""
    ) -> DashScopeProviderResult | None:
        source_text = transcript.text
        if not transcript.is_final:
            source_text = self._partial_translation_source(source_text, previous_source)
            if source_text is None:
                return None
        translated_text = await asyncio.to_thread(self._request_speech_translation, source_text, is_final=transcript.is_final)
        return DashScopeProviderResult(
            source_text, translated_text, transcript.is_final, "根据完整语句修正翻译" if transcript.is_final else None
        )

    async def receive_transcript_translation(self) -> DashScopeProviderResult | None:
        transcript = await self.receive_transcript()
        if transcript is None or (self._finishing and not transcript.is_final):
            return None

        translated_text = await self._translate_speech_text_async(transcript.text, is_final=transcript.is_final)
        return DashScopeProviderResult(
            source_text=transcript.text,
            translated_text=translated_text,
            is_final=transcript.is_final,
            reason="根据完整语句修正翻译" if transcript.is_final else None,
        )

    def revise_previous(self, chunk_index: int) -> str | None:
        if chunk_index != 1:
            return None
        return self._call_qwen(
            "请根据上下文修正第一句中文字幕，只输出修正后的译文：\n"
            "英文：Welcome to FlowTrans.\n"
            "上下文：We are testing real-time captions.",
            operation="translation_final",
        )

    def synthesize_speech(self, text: str) -> DashScopeTtsResult:
        if not text.strip():
            raise ProviderRuntimeError("TTS text must not be empty")

        started = perf_counter()
        finish_usage = begin_provider_call(self._session_id, "tts", self._tts_model, self._tts_usage_endpoint())
        error_type = None
        try:
            return self._synthesize_speech(text)
        except Exception as exc:
            error_type = type(exc).__name__
            raise
        finally:
            finish_usage(
                duration_ms=elapsed_ms(started),
                outcome="ok" if error_type is None else "error",
                error_type=error_type,
                usage={"input_characters": len(text), "billable_characters": count_tts_billable_characters(text)},
                usage_source="estimate",
            )

    def _tts_usage_endpoint(self) -> str:
        if self._tts_synthesizer is not None:
            try:
                from dashscope import base_websocket_api_url
            except ImportError:
                pass
            else:
                return base_websocket_api_url
        return self._tts_endpoint

    def stream_speech(self, text: str) -> AsyncGenerator[bytes, None]:
        if self._tts_format != "mp3" or self._tts_sample_rate != 24000:
            raise UnsupportedTtsStreamFormat("Streaming requires MP3 at 24000 Hz")
        return self._stream_speech(text)

    async def _stream_speech(self, text: str) -> AsyncGenerator[bytes, None]:
        started = perf_counter()
        finish_usage = begin_provider_call(self._session_id, "tts", self._tts_model, self._tts_usage_endpoint())
        first_audio_ms = None
        outcome = "cancelled"
        error_type = None
        try:
            async with aclosing(self._tts_synthesizer.stream(
                api_key=self._api_key,
                model=self._tts_model,
                voice=self._tts_voice,
                text=text,
            )) as stream:
                async for chunk in stream:
                    if first_audio_ms is None:
                        first_audio_ms = elapsed_ms(started)
                    yield chunk
            if first_audio_ms is None:
                raise ProviderRuntimeError("DashScope TTS stream returned no audio")
            outcome = "ok"
        except Exception as exc:
            outcome = "error"
            error_type = type(exc).__name__
            raise
        finally:
            finish_usage(
                duration_ms=elapsed_ms(started),
                first_audio_ms=first_audio_ms,
                streaming=True,
                outcome=outcome,
                error_type=error_type,
                usage={"input_characters": len(text), "billable_characters": count_tts_billable_characters(text)},
                usage_source="estimate",
            )

    def _synthesize_speech(self, text: str) -> DashScopeTtsResult:
        if self._tts_synthesizer is not None:
            try:
                audio = self._tts_synthesizer.synthesize(
                    api_key=self._api_key,
                    model=self._tts_model,
                    voice=self._tts_voice,
                    audio_format=self._tts_format,
                    sample_rate=self._tts_sample_rate,
                    text=text,
                )
            except ProviderRuntimeError:
                raise
            except Exception as exc:
                raise ProviderRuntimeError(f"DashScope TTS request failed: {exc}") from exc

            if not audio:
                raise ProviderRuntimeError("DashScope TTS response is empty")
            return DashScopeTtsResult(
                audio=audio,
                mime_type=self._mime_type_for_tts_format(self._tts_format),
                format=self._tts_format,
                sample_rate=self._tts_sample_rate,
            )

        try:
            response = self._http_client.post(
                self._tts_endpoint,
                headers={
                    "Authorization": f"Bearer {self._api_key}",
                    "Content-Type": "application/json",
                },
                json={
                    "model": self._tts_model,
                    "input": {
                        "text": text,
                        "voice": self._tts_voice,
                        "format": self._tts_format,
                        "sample_rate": self._tts_sample_rate,
                    },
                },
                timeout=30.0,
            )
        except Exception as exc:
            raise ProviderRuntimeError("DashScope TTS request failed") from exc

        if response.status_code < 200 or response.status_code >= 300:
            raise ProviderRuntimeError(f"DashScope TTS request failed: {self._response_error_detail(response)}")
        if not response.content:
            raise ProviderRuntimeError("DashScope TTS response is empty")

        return DashScopeTtsResult(
            audio=response.content,
            mime_type=self._mime_type_for_tts_format(self._tts_format),
            format=self._tts_format,
            sample_rate=self._tts_sample_rate,
        )

    def generate_meeting_minutes(self, subtitles: list[dict[str, str]]) -> str:
        usable_subtitles = [
            {
                "source_text": item.get("source_text", "").strip(),
                "translated_text": item.get("translated_text", "").strip(),
            }
            for item in subtitles
            if item.get("source_text", "").strip() or item.get("translated_text", "").strip()
        ]
        if not usable_subtitles:
            raise ProviderRuntimeError("Meeting minutes subtitles must not be empty")

        transcript_lines = []
        for index, item in enumerate(usable_subtitles, start=1):
            transcript_lines.append(
                f"{index}. 英文：{item['source_text']}\n   中文：{item['translated_text']}"
            )
        prompt = "\n".join(
            [
                "请基于以下实时同传字幕生成中文会议纪要。",
                "要求：",
                "1. 使用 Markdown。",
                "2. 必须包含：# 会议纪要、## 会议主题、## 要点摘要、## 行动项、## 原文依据。",
                "3. 要点摘要要合并重复信息，不要逐句机械复述。",
                "4. 行动项如果没有明确负责人或截止时间，请写“暂无明确行动项”。",
                "5. 原文依据保留关键中英文依据，便于用户核对。",
                "",
                "字幕：",
                *transcript_lines,
            ]
        )
        try:
            return self._call_qwen(prompt, operation="meeting_minutes")
        except ProviderRuntimeError as exc:
            raise ProviderRuntimeError(f"DashScope meeting minutes request failed: {exc}") from exc

    async def close(self) -> None:
        await self._asr_session.close()

    def _source_text_for_chunk(self, chunk_index: int) -> tuple[str, bool]:
        position = min(chunk_index, len(self._script) - 1)
        return self._script[position]

    def _mime_type_for_tts_format(self, audio_format: str) -> str:
        if audio_format == "mp3":
            return "audio/mpeg"
        if audio_format == "wav":
            return "audio/wav"
        return "application/octet-stream"

    def _response_error_detail(self, response: Any) -> str:
        try:
            payload = response.json()
        except Exception:
            return getattr(response, "text", "")

        if isinstance(payload, dict):
            message = payload.get("message") or payload.get("error") or payload.get("code")
            if message:
                return str(message)
        return getattr(response, "text", str(payload))

    def _translate_speech_text(self, source_text: str, *, is_final: bool) -> str:
        if not is_final:
            source_text = self._partial_translation_source(source_text, self._last_partial_source)
            if source_text is None:
                return self._last_partial_translation
        translation = self._request_speech_translation(source_text, is_final=is_final)
        if is_final:
            self._last_partial_source = ""
            self._last_partial_translation = ""
        else:
            self._last_partial_source = source_text
            self._last_partial_translation = translation
        return translation

    def _request_speech_translation(self, source_text: str, *, is_final: bool) -> str:
        if is_final:
            instruction = (
                "Please translate the following complete English speech subtitle into natural concise Chinese. "
                "Correct any earlier temporary translation if the full sentence changes the meaning. "
                "Only output the Chinese translation:"
            )
        else:
            instruction = (
                "Please translate the following partial English speech subtitle into concise Chinese in real time. "
                "It may be incomplete, so keep the translation natural but easy to revise later. "
                "Only output the Chinese translation:"
            )
        return self._call_qwen(
            f"{instruction}\n{source_text}",
            operation="translation_final" if is_final else "translation_partial",
            model=self._text_model if is_final else self._realtime_text_model,
        )

    async def _translate_speech_text_async(self, source_text: str, *, is_final: bool) -> str:
        return await asyncio.to_thread(self._translate_speech_text, source_text, is_final=is_final)

    def _partial_translation_source(self, source_text: str, previous_source: str) -> str | None:
        if self._finishing or perf_counter() < self._partial_retry_at:
            return None
        current = _normalize_partial_source(source_text)
        previous = _normalize_partial_source(previous_source)
        if current == previous:
            return None

        for boundary in reversed(list(CLAUSE_END.finditer(source_text))):
            index = boundary.start()
            if index > 0 and source_text[index] in ",.，．" and source_text[index - 1].isdigit():
                tail = source_text[boundary.end():].lstrip()
                if not tail or tail[0].isdigit():
                    continue
            prefix = source_text[:boundary.end()]
            if sum(character.isalnum() for character in prefix) >= 2:
                if not matches_translation_prefix(previous, prefix):
                    return prefix
                break

        if len(current) < PARTIAL_TRANSLATION_MIN_CHARS or len(current.split()) < PARTIAL_TRANSLATION_MIN_WORDS:
            return None
        if previous and len(current) - len(previous) < PARTIAL_TRANSLATION_MIN_TEXT_GROWTH:
            return None
        return source_text

    def _call_qwen(self, prompt: str, *, operation: str, model: str | None = None) -> str:
        if model is None:
            model = self._text_model
        started = perf_counter()
        finish_usage = begin_provider_call(self._session_id, operation, model, self._text_endpoint)
        error_type = None
        status_code = None
        provider_request_id = None
        usage = {}
        try:
            try:
                response = self._http_client.post(
                    self._text_endpoint,
                    headers={
                        "Authorization": f"Bearer {self._api_key}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": model,
                        "messages": [
                            {"role": "system", "content": "你是专业的同声传译字幕翻译助手。"},
                            {"role": "user", "content": prompt},
                        ],
                    },
                    timeout=20.0,
                )
            except Exception as exc:
                raise ProviderRuntimeError("DashScope text model request failed") from exc

            status_code = response.status_code
            if status_code == 429 and operation == "translation_partial":
                self._partial_retry_at = perf_counter() + PARTIAL_TRANSLATION_429_COOLDOWN_SECONDS
            provider_request_id = getattr(response, "headers", {}).get("x-request-id")
            try:
                payload = response.json()
            except ValueError:
                payload = {}
            if isinstance(payload, dict):
                provider_request_id = provider_request_id or payload.get("request_id") or payload.get("id")
                response_usage = payload.get("usage")
                if isinstance(response_usage, dict):
                    usage = {
                        target: response_usage[key]
                        for key, target in (
                            ("prompt_tokens", "input_tokens"),
                            ("completion_tokens", "output_tokens"),
                            ("total_tokens", "total_tokens"),
                        )
                        if type(response_usage.get(key)) is int and response_usage[key] >= 0
                    }
                    input_details = response_usage.get("prompt_tokens_details")
                    if isinstance(input_details, dict) and "cached_tokens" in input_details:
                        cached_tokens = input_details["cached_tokens"]
                        usage["cached_input_tokens"] = cached_tokens if type(cached_tokens) is int and cached_tokens >= 0 else None

            if status_code < 200 or status_code >= 300:
                raise ProviderRuntimeError("DashScope text model request failed")

            try:
                content = payload["choices"][0]["message"]["content"]
            except (KeyError, IndexError, TypeError):
                try:
                    content = payload["output"]["text"]
                except (KeyError, TypeError) as exc:
                    raise ProviderRuntimeError("DashScope text model response is invalid") from exc

            if not isinstance(content, str) or not content.strip():
                raise ProviderRuntimeError("DashScope text model response is invalid")
            return content.strip()
        except Exception as exc:
            error_type = type(exc).__name__
            raise
        finally:
            finish_usage(
                duration_ms=elapsed_ms(started),
                outcome="ok" if error_type is None else "error",
                error_type=error_type,
                status_code=status_code,
                provider_request_id=provider_request_id if isinstance(provider_request_id, str) else None,
                usage=usage or None,
                usage_source="provider" if usage else None,
            )
