from pathlib import Path

from app.core.config import PROJECT_ROOT, Settings


def test_settings_default_provider_is_dashscope(monkeypatch) -> None:
    monkeypatch.delenv("PROVIDER_MODE", raising=False)
    settings = Settings(_env_file=None)

    assert settings.provider_mode == "dashscope"


def test_settings_default_dashscope_asr_endpoint_is_mainland() -> None:
    settings = Settings(_env_file=None)

    assert settings.dashscope_asr_endpoint == "wss://dashscope.aliyuncs.com/api-ws/v1/realtime"


def test_settings_default_realtime_text_model_is_turbo() -> None:
    settings = Settings(_env_file=None)

    assert settings.dashscope_realtime_text_model == "qwen-turbo"


def test_settings_default_cosyvoice_tts_config() -> None:
    settings = Settings(_env_file=None)

    assert settings.dashscope_tts_endpoint == "https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer"
    assert settings.dashscope_tts_model == "cosyvoice-v3-flash"
    assert settings.dashscope_tts_voice == "longanyang"
    assert settings.dashscope_tts_format == "mp3"
    assert settings.dashscope_tts_sample_rate == 24000


def test_settings_reads_shared_dotenv_with_process_overrides(monkeypatch, tmp_path: Path) -> None:
    dotenv = tmp_path / ".env"
    dotenv.write_text(
        "PROVIDER_MODE=fake\nFLOWTRANS_BACKEND_URL=http://127.0.0.1:8010/\n"
        "ELECTRON_OPEN_DEVTOOLS=1\nTELEMETRY_LOG_PATH=.logs/flowtrans.jsonl\nDASHSCOPE_API_KEY=\n",
        encoding="utf-8",
    )
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("DASHSCOPE_API_KEY", raising=False)
    monkeypatch.delenv("FLOWTRANS_BACKEND_URL", raising=False)
    monkeypatch.delenv("TELEMETRY_LOG_PATH", raising=False)
    monkeypatch.setenv("PROVIDER_MODE", "dashscope")

    assert Settings.model_config["env_file"] == PROJECT_ROOT / ".env"
    settings = Settings(_env_file=dotenv)
    assert settings.provider_mode == "dashscope"
    assert settings.dashscope_api_key is None
    assert settings.flowtrans_backend_url == "http://127.0.0.1:8010"
    assert settings.telemetry_log_path == PROJECT_ROOT / ".logs/flowtrans.jsonl"


def test_settings_normalizes_default_origin_port_and_log_directory(tmp_path: Path) -> None:
    settings = Settings(vite_dev_server_url="http://LOCALHOST:80/", telemetry_log_path=tmp_path)
    assert settings.vite_dev_server_url == "http://localhost"
    assert settings.telemetry_log_path == tmp_path / "flowtrans.jsonl"


def test_dotenv_api_key_takes_precedence_over_process_key(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv("DASHSCOPE_API_KEY", "process-test-key")
    dotenv = tmp_path / ".env"
    dotenv.write_text("DASHSCOPE_API_KEY=file-test-key\n", encoding="utf-8")

    assert Settings(_env_file=dotenv).dashscope_api_key == "file-test-key"

    dotenv.write_text("DASHSCOPE_API_KEY=\n", encoding="utf-8")
    assert Settings(_env_file=dotenv).dashscope_api_key == "process-test-key"
