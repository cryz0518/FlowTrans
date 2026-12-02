from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.health import router as health_router
from app.api.meeting_minutes import router as meeting_minutes_router
from app.api.tts import router as tts_router
from app.core.config import get_settings
from app.core.telemetry import configure_telemetry
from app.ws.realtime import router as realtime_router


def create_app() -> FastAPI:
    settings = get_settings()
    configure_telemetry(settings.telemetry_log_path)
    app = FastAPI(title=settings.service_name)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=[settings.vite_dev_server_url],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.include_router(health_router)
    app.include_router(meeting_minutes_router)
    app.include_router(tts_router)
    app.include_router(realtime_router)
    return app


app = create_app()
