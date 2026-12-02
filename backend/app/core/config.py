from functools import lru_cache
from pathlib import Path
from typing import Callable, Literal
from urllib.parse import urlsplit

from pydantic import ValidationInfo, field_validator
from pydantic_settings import BaseSettings, PydanticBaseSettingsSource, SettingsConfigDict


PROJECT_ROOT = Path(__file__).resolve().parents[3]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=PROJECT_ROOT / ".env", env_file_encoding="utf-8", env_ignore_empty=True, extra="ignore"
    )

    flowtrans_backend_url: str = "http://127.0.0.1:8000"
    vite_dev_server_url: str = "http://localhost:5173"
    service_name: str = "flowtrans-backend"
    telemetry_log_path: Path | None = None
    provider_mode: Literal["fake", "dashscope"] = "dashscope"
    target_language: str = "zh-CN"
    dashscope_api_key: str | None = None
    dashscope_asr_endpoint: str = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime"
    dashscope_asr_model: str = "qwen3-asr-flash-realtime"
    dashscope_text_endpoint: str = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
    dashscope_realtime_text_model: str = "qwen-flash"
    dashscope_text_model: str = "qwen-plus"
    dashscope_tts_endpoint: str = "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer"
    dashscope_tts_model: str = "cosyvoice-v3-flash"
    dashscope_tts_voice: str = "longanyang"
    dashscope_tts_format: str = "mp3"
    dashscope_tts_sample_rate: int = 24000

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls: type[BaseSettings],
        init_settings: PydanticBaseSettingsSource,
        env_settings: PydanticBaseSettingsSource,
        dotenv_settings: PydanticBaseSettingsSource,
        file_secret_settings: PydanticBaseSettingsSource,
    ) -> tuple[Callable[[], dict[str, object]], ...]:
        def dotenv_api_key() -> dict[str, object]:
            key = dotenv_settings().get("dashscope_api_key")
            return {"dashscope_api_key": key} if key else {}

        return init_settings, dotenv_api_key, env_settings, dotenv_settings, file_secret_settings

    @field_validator("flowtrans_backend_url", "vite_dev_server_url")
    @classmethod
    def validate_http_origin(cls, value: str, info: ValidationInfo) -> str:
        url = urlsplit(value)
        host, port = url.hostname, url.port
        if (
            url.scheme not in {"http", "https"}
            or not host
            or port == 0
            or url.username is not None
            or url.path not in {"", "/"}
            or url.query
            or url.fragment
        ):
            raise ValueError("expected an HTTP(S) origin including its port when non-default")
        if info.field_name == "vite_dev_server_url" and url.scheme != "http":
            raise ValueError("the local Vite development server uses HTTP")
        hostname = f"[{host}]" if ":" in host else host.encode("idna").decode("ascii")
        default_port = 443 if url.scheme == "https" else 80
        port_suffix = f":{port}" if port is not None and port != default_port else ""
        return f"{url.scheme}://{hostname}{port_suffix}"

    @field_validator("telemetry_log_path")
    @classmethod
    def resolve_log_path(cls, value: Path | None) -> Path | None:
        if value is None:
            return None
        path = PROJECT_ROOT / value
        return path / "flowtrans.jsonl" if path.is_dir() else path


@lru_cache
def get_settings() -> Settings:
    return Settings()
