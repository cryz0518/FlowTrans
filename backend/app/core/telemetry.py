import json
import logging
import time
from datetime import UTC, datetime
from logging.handlers import RotatingFileHandler
from pathlib import Path


logger = logging.getLogger("flowtrans.telemetry")


def configure_telemetry(log_path: Path | None) -> None:
    handlers: list[logging.Handler] = [logging.StreamHandler()]
    if log_path is not None:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        handlers.append(RotatingFileHandler(log_path, maxBytes=5 * 1024 * 1024, backupCount=2, encoding="utf-8"))

    for handler in logger.handlers[:]:
        logger.removeHandler(handler)
        handler.close()
    for handler in handlers:
        logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    logger.propagate = False


def elapsed_ms(started: float) -> float:
    return round((time.perf_counter() - started) * 1000, 2)


def record_event(event: str, **fields: object) -> None:
    payload = {"timestamp": datetime.now(UTC).isoformat(), "event": event, **fields}
    logger.info("%s", json.dumps(payload, ensure_ascii=False))
