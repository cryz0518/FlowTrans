import json
from pathlib import Path

from app.core.telemetry import configure_telemetry, record_event


def test_telemetry_persists_structured_records(tmp_path: Path) -> None:
    log_path = tmp_path / "logs" / "telemetry.jsonl"
    configure_telemetry(log_path)
    try:
        record_event(
            "provider_call",
            session_id="test-session",
            operation="translation_final",
            usage={"input_tokens": 123},
        )
        record = json.loads(log_path.read_text(encoding="utf-8"))
        assert record["timestamp"].endswith("+00:00")
        assert record["event"] == "provider_call"
        assert record["session_id"] == "test-session"
        assert record["usage"] == {"input_tokens": 123}
    finally:
        configure_telemetry(None)
