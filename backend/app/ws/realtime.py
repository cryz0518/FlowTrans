import asyncio
import inspect
from time import perf_counter

from anyio import CancelScope
from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import ValidationError

from app.core.config import get_settings
from app.core.session_usage import SessionUsage, close_session_usage, start_session_usage
from app.core.telemetry import elapsed_ms, record_event
from app.models.events import AudioChunkIn
from app.providers.dashscope_asr import AsrTranscript, DashScopeAsrSessionError, DashScopeAsrStartupError
from app.providers.dashscope_provider import (
    DashScopeProviderResult,
    MissingDashScopeApiKey,
    ProviderRuntimeError,
    matches_translation_prefix,
)
from app.providers.factory import create_provider
from app.services.audio_ingest import AudioIngestService
from app.services.session_store import SessionStore
from app.services.subtitle_pipeline import SubtitlePipeline
from app.services.subtitle_segmentation import SubtitleSegmenter

router = APIRouter()
FINISH_TIMEOUT_SECONDS = 5
FINAL_TRANSLATION_WORKERS = 2
FINAL_TRANSLATION_BACKLOG = 32


def _subtitle_event(
    session_id: str, sequence: int, source_text: str, translated_text: str, *, is_final: bool, reason: str | None = None
) -> dict:
    return {
        "event_id": f"{session_id}-asr-{sequence}",
        "session_id": session_id,
        "event_type": "final" if is_final else "partial",
        "source_text": source_text,
        "translated_text": translated_text,
        "replaces_event_id": None,
        "reason": reason,
    }


async def _send_subtitles(websocket: WebSocket, events: list[dict], *, first: bool) -> None:
    started = perf_counter()
    await websocket.send_json({"type": "subtitle_events", "events": events})
    for event in events:
        if first or event["event_type"] == "final":
            record_event(
                "realtime_subtitle_sent",
                session_id=event["session_id"],
                event_id=event["event_id"],
                subtitle_type=event["event_type"],
                translation_pending=event.get("translation_pending", False),
                first=first,
                duration_ms=elapsed_ms(started),
                outcome="ok",
            )
        first = False


async def _stream_transcripts(websocket: WebSocket, provider, session_id: str) -> None:
    sequence = 0
    while True:
        result = await provider.receive_transcript_translation()
        if result is None:
            if getattr(provider, "asr_finished", False):
                return
            # A connected ASR session already waits on its socket for transcripts.
            if not getattr(provider, "asr_connected", False):
                await asyncio.sleep(0.05)
            continue
        try:
            event = _subtitle_event(
                session_id, sequence, result.source_text, result.translated_text,
                is_final=result.is_final, reason=getattr(result, "reason", None),
            )
            await _send_subtitles(websocket, [event], first=sequence == 0)
        except WebSocketDisconnect:
            return
        sequence += 1


async def _stream_recognized_subtitles(
    websocket: WebSocket, provider, session_id: str, finishing: asyncio.Event
) -> None:
    finals: asyncio.Queue[tuple[dict, AsrTranscript, float]] = asyncio.Queue(maxsize=FINAL_TRANSLATION_BACKLOG)
    partial_ready = asyncio.Event()
    latest_partial: tuple[dict, AsrTranscript] | None = None
    translated_partial: tuple[str | None, DashScopeProviderResult | None] = (None, None)
    segmenter = SubtitleSegmenter()

    async def translate(
        event: dict, transcript: AsrTranscript, previous_source: str = ""
    ) -> tuple[DashScopeProviderResult | None, str | None]:
        try:
            result = await provider.translate_transcript(transcript, previous_source=previous_source)
            return result, result.reason if result else None
        except ProviderRuntimeError as exc:
            record_event(
                "realtime_translation_failed",
                session_id=session_id,
                event_id=event["event_id"],
                subtitle_type=event["event_type"],
                outcome="error",
                error_type=type(exc).__name__,
            )
            return None, "翻译失败"

    async def send_translation(
        event: dict, result: DashScopeProviderResult | None, reason: str | None, *, translated_event_id: str
    ) -> None:
        revision = {
            **event,
            "event_id": f"{translated_event_id}-translation",
            "event_type": "revision",
            "source_text": "",
            "translated_text": result.translated_text if result else "",
            "replaces_event_id": event["event_id"],
            "translation_pending": False,
            "reason": reason,
        }
        revision.pop("translation_source_text", None)
        if result:
            revision["translation_source_text"] = result.source_text
        await _send_subtitles(websocket, [revision], first=False)

    async def translate_finals() -> None:
        while True:
            event, transcript, recognized_at = await finals.get()
            try:
                result, reason = await translate(event, transcript)
                await send_translation(event, result, reason, translated_event_id=event["event_id"])
                record_event(
                    "realtime_final_translation_sent",
                    session_id=session_id,
                    replaces_event_id=event["event_id"],
                    duration_ms=elapsed_ms(recognized_at),
                    outcome="ok" if result else "error",
                )
            finally:
                finals.task_done()

    async def translate_partials() -> None:
        nonlocal translated_partial
        while True:
            await partial_ready.wait()
            partial_ready.clear()
            if latest_partial is None or finishing.is_set():
                continue
            event, transcript = latest_partial
            utterance_id, previous = translated_partial
            if utterance_id != event["utterance_id"] or (previous and not matches_translation_prefix(transcript.text, previous.source_text)):
                previous = None

            result, reason = await translate(event, transcript, previous.source_text if previous else "")
            if latest_partial is None or finishing.is_set():
                continue
            target, latest = latest_partial
            if target["utterance_id"] != event["utterance_id"]:
                continue
            if target is not event and (not result or not matches_translation_prefix(latest.text, result.source_text)):
                continue
            if result:
                translated_partial = (event["utterance_id"], result)
            if result or reason:
                await send_translation(target, result or previous, reason, translated_event_id=event["event_id"])

    try:
        async with asyncio.TaskGroup() as group:
            partial_worker = group.create_task(translate_partials())
            final_workers = [group.create_task(translate_finals()) for _ in range(FINAL_TRANSLATION_WORKERS)]
            sequence = utterance = 0
            try:
                while True:
                    transcript = await provider.receive_transcript()
                    if transcript is None:
                        if getattr(provider, "asr_finished", False):
                            break
                        if not getattr(provider, "asr_connected", False):
                            await asyncio.sleep(0.05)
                        continue
                    if not transcript.is_final and finishing.is_set():
                        continue

                    recognized_at = perf_counter()
                    for segment in segmenter.push(transcript):
                        utterance_id = f"asr:{segment.item_id}" if segment.item_id else f"local:{utterance}"
                        cached_utterance, cached = translated_partial
                        if utterance_id != cached_utterance or (cached and not matches_translation_prefix(segment.text, cached.source_text)):
                            cached = None
                        event = _subtitle_event(
                            session_id, sequence, segment.text, cached.translated_text if cached else "",
                            is_final=segment.is_final,
                        )
                        event.update(translation_pending=bool(segment.text), utterance_id=utterance_id)
                        if cached:
                            event["translation_source_text"] = cached.source_text
                        if (segment.is_final or not segment.text) and latest_partial is not None and latest_partial[0]["utterance_id"] == utterance_id:
                            latest_partial = None
                        await _send_subtitles(websocket, [event], first=sequence == 0)
                        sequence += 1
                        if segment.is_final:
                            utterance += 1
                            # Pause ASR reads if both workers and the bounded final queue are full.
                            await finals.put((event, segment, recognized_at))
                        elif segment.text:
                            latest_partial = (event, segment)
                            partial_ready.set()
                partial_worker.cancel()
                await finals.join()
            finally:
                partial_worker.cancel()
                for worker in final_workers:
                    worker.cancel()
    except* WebSocketDisconnect:
        pass


async def _receive_or_check_stream(websocket: WebSocket, stream_task: asyncio.Task | None):
    if stream_task is None:
        return await websocket.receive_json()

    message_task = asyncio.create_task(websocket.receive_json())
    try:
        done, _ = await asyncio.wait((message_task, stream_task), return_when=asyncio.FIRST_COMPLETED)
        if stream_task in done:
            stream_task.result()
            raise WebSocketDisconnect()
        return message_task.result()
    finally:
        message_task.cancel()
        with CancelScope(shield=True):
            await asyncio.gather(message_task, return_exceptions=True)


@router.websocket("/ws/realtime")
async def realtime(websocket: WebSocket) -> None:
    await websocket.accept()
    started = perf_counter()
    store = SessionStore()
    ingest = AudioIngestService(store)
    provider = None
    stream_task = None
    session_id = None
    session_usage = SessionUsage()
    first_subtitle = True
    finishing = asyncio.Event()
    outcome = "disconnected"
    try:
        provider = create_provider(get_settings())
        pipeline = SubtitlePipeline(provider)
        split_translation = hasattr(provider, "receive_transcript") and hasattr(provider, "translate_transcript")
        streaming = hasattr(provider, "append_audio") and (split_translation or hasattr(provider, "receive_transcript_translation"))
        while True:
            raw = await _receive_or_check_stream(websocket, stream_task)
            if isinstance(raw, dict) and raw.get("type") == "finish":
                finishing.set()
                if stream_task is not None and hasattr(provider, "finish_audio"):
                    async with asyncio.timeout(FINISH_TIMEOUT_SECONDS):
                        await provider.finish_audio()
                        await stream_task
                await websocket.send_json({"type": "session_finished", "usage": session_usage.snapshot()})
                outcome = "ok"
                return

            try:
                chunk = AudioChunkIn.model_validate(raw)
                if session_id is not None and chunk.session_id != session_id:
                    raise ValueError("session_id cannot change on a realtime connection")
                accepted = ingest.accept_chunk(chunk)
                if session_id is None:
                    session_usage = start_session_usage(chunk.session_id)
                    session_id = chunk.session_id
                    if hasattr(provider, "set_session_id"):
                        provider.set_session_id(session_id)
                if streaming:
                    await provider.append_audio(accepted.payload, chunk.mime_type)
                    await websocket.send_json(
                        {
                            "type": "audio_chunk_accepted",
                            "session_id": chunk.session_id,
                            "chunk_index": chunk.chunk_index,
                        }
                    )
                    if stream_task is None:
                        if split_translation:
                            stream_task = asyncio.create_task(_stream_recognized_subtitles(websocket, provider, session_id, finishing))
                        else:
                            stream_task = asyncio.create_task(_stream_transcripts(websocket, provider, session_id))
                else:
                    events = await pipeline.process_chunk(chunk, audio=accepted.payload)
                    await _send_subtitles(websocket, [event.model_dump() for event in events], first=first_subtitle)
                    if events:
                        first_subtitle = False
            except ValidationError:
                await websocket.send_json({"type": "error", "message": "Invalid audio chunk"})
            except DashScopeAsrStartupError:
                raise
            except (ValueError, ProviderRuntimeError, DashScopeAsrSessionError) as exc:
                record_event("realtime_chunk_error", session_id=session_id, outcome="error", error_type=type(exc).__name__)
                await websocket.send_json({"type": "error", "message": str(exc)})
    except WebSocketDisconnect:
        return
    except Exception as exc:
        outcome = "error"
        record_event(
            "realtime_error",
            session_id=session_id,
            stage="finish" if finishing.is_set() else "session",
            outcome=outcome,
            error_type=type(exc).__name__,
        )
        if isinstance(exc, (MissingDashScopeApiKey, DashScopeAsrStartupError)):
            message = str(exc)
        elif isinstance(exc, TimeoutError) and finishing.is_set():
            message = "Timed out while waiting for final subtitles"
        elif finishing.is_set():
            message = "Could not finish realtime subtitles"
        else:
            message = "Realtime subtitle stream failed"
        await websocket.send_json({"type": "error", "message": message})
        await websocket.close(code=1011)
    finally:
        with CancelScope(shield=True):
            try:
                if stream_task is not None:
                    stream_task.cancel()
                    await asyncio.gather(stream_task, return_exceptions=True)
            finally:
                try:
                    if provider is not None and hasattr(provider, "close"):
                        close_result = provider.close()
                        if inspect.isawaitable(close_result):
                            await close_result
                finally:
                    if session_id is not None:
                        close_session_usage(session_id, session_usage)
                    state = store.get_session(session_id) if session_id is not None else None
                    record_event(
                        "realtime_session",
                        session_id=session_id,
                        duration_ms=elapsed_ms(started),
                        outcome=outcome,
                        input_source=state.input_source if state else None,
                        audio_bytes=state.audio_byte_count if state else 0,
                        chunks=state.chunk_count if state else 0,
                    )
