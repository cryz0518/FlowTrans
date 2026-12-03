import asyncio
from collections.abc import AsyncGenerator

from anyio import CancelScope
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field, field_validator
from starlette.background import BackgroundTask

from app.core.config import get_settings
from app.providers.dashscope_provider import (
    MissingDashScopeApiKey,
    ProviderRuntimeError,
    UnsupportedTtsStreamFormat,
)
from app.providers.factory import create_provider

router = APIRouter(prefix="/api/tts")


class TtsSynthesizeRequest(BaseModel):
    text: str = Field(min_length=1)
    session_id: str | None = Field(default=None, min_length=1, max_length=128)

    @field_validator("text")
    @classmethod
    def text_must_not_be_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("text must not be blank")
        return value


def _create_tts_provider(request: TtsSynthesizeRequest):
    provider = create_provider(get_settings())
    set_session_id = getattr(provider, "set_session_id", None)
    if request.session_id is not None and callable(set_session_id):
        set_session_id(request.session_id)
    return provider


@router.post("/synthesize")
def synthesize_tts(request: TtsSynthesizeRequest) -> Response:
    try:
        provider = _create_tts_provider(request)
        synthesize_speech = getattr(provider, "synthesize_speech")
        result = synthesize_speech(request.text)
    except AttributeError as exc:
        raise HTTPException(status_code=501, detail="Current provider does not support TTS") from exc
    except MissingDashScopeApiKey as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except ProviderRuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    return Response(
        content=result.audio,
        media_type=result.mime_type,
        headers={
            "X-Audio-Format": result.format,
            "X-Sample-Rate": str(result.sample_rate),
        },
    )


@router.post("/stream")
async def stream_tts(request: TtsSynthesizeRequest, http_request: Request) -> StreamingResponse:
    try:
        provider = _create_tts_provider(request)
        stream_speech = getattr(provider, "stream_speech", None)
        if not callable(stream_speech):
            raise HTTPException(status_code=501, detail="Current provider does not support streaming TTS")
        audio = stream_speech(request.text)
        first_chunk = await _first_audio_chunk(audio, http_request)
    except UnsupportedTtsStreamFormat as exc:
        raise HTTPException(status_code=415, detail=str(exc)) from exc
    except MissingDashScopeApiKey as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except (ProviderRuntimeError, StopAsyncIteration) as exc:
        raise HTTPException(status_code=502, detail=str(exc) or "TTS stream returned no audio") from exc

    async def body():
        try:
            yield first_chunk
            async for chunk in audio:
                yield chunk
        finally:
            with CancelScope(shield=True):
                await audio.aclose()

    return StreamingResponse(
        body(),
        media_type="audio/mpeg",
        headers={"X-Audio-Format": "mp3", "X-Sample-Rate": "24000", "Cache-Control": "no-store",
                 "X-Accel-Buffering": "no"},
        background=BackgroundTask(audio.aclose),
    )


async def _first_audio_chunk(audio: AsyncGenerator[bytes, None], http_request: Request) -> bytes:
    async def wait_for_disconnect():
        while (await http_request.receive())["type"] != "http.disconnect":
            pass

    first = asyncio.create_task(anext(audio))
    disconnect = asyncio.create_task(wait_for_disconnect())
    response_started = False
    try:
        ready, _ = await asyncio.wait((first, disconnect), return_when=asyncio.FIRST_COMPLETED)
        if disconnect in ready:
            disconnect.result()
            raise HTTPException(status_code=499, detail="Client disconnected")
        chunk = first.result()
        response_started = True
        return chunk
    finally:
        disconnect.cancel()
        with CancelScope(shield=True):
            if not response_started:
                first.cancel()
            await asyncio.gather(first, disconnect, return_exceptions=True)
            if not response_started:
                await audio.aclose()
