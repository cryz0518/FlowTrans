from collections.abc import Callable
from decimal import Decimal
from threading import Lock

from app.core.dashscope_pricing import estimate_cost_cny
from app.core.telemetry import record_event


_TRANSLATION_OPERATIONS = {"translation_partial", "translation_final"}
_TRACKED_OPERATIONS = _TRANSLATION_OPERATIONS | {"asr", "tts"}
_lock = Lock()


class SessionUsage:
    def __init__(self) -> None:
        self._total_tokens = 0
        self._estimated_cost = Decimal(0)
        self._pending_tokens = 0
        self._pending_cost = 0
        self._tokens_complete = True
        self._cost_complete = True

    def snapshot(self) -> dict[str, int | float | bool]:
        with _lock:
            return {
                "total_tokens": self._total_tokens,
                "tokens_complete": self._tokens_complete and self._pending_tokens == 0,
                "estimated_cost_cny": float(self._estimated_cost),
                "cost_complete": self._cost_complete and self._pending_cost == 0,
            }


_active_sessions: dict[str, SessionUsage] = {}


def start_session_usage(session_id: str) -> SessionUsage:
    with _lock:
        if session_id in _active_sessions:
            raise ValueError("session_id already has active usage tracking")
        owner = SessionUsage()
        _active_sessions[session_id] = owner
        return owner


def close_session_usage(session_id: str, owner: SessionUsage) -> None:
    with _lock:
        if _active_sessions.get(session_id) is owner:
            del _active_sessions[session_id]


def _token_count(usage: dict) -> int | None:
    total = usage.get("total_tokens")
    if type(total) is int and total >= 0:
        return total
    input_tokens = usage.get("input_tokens")
    output_tokens = usage.get("output_tokens")
    if type(input_tokens) is int and input_tokens >= 0 and type(output_tokens) is int and output_tokens >= 0:
        return input_tokens + output_tokens
    return None


def begin_provider_call(
    session_id: str | None, operation: str, model: str, endpoint: str,
) -> Callable[..., None]:
    tracks_tokens = operation in _TRANSLATION_OPERATIONS
    with _lock:
        owner = _active_sessions.get(session_id) if session_id is not None and operation in _TRACKED_OPERATIONS else None
        if owner is not None:
            owner._pending_cost += 1
            if tracks_tokens:
                owner._pending_tokens += 1

    finished = False

    def finish(**fields: object) -> None:
        nonlocal finished
        usage = fields.get("usage")
        tokens = None
        cost = None
        if owner is not None and isinstance(usage, dict):
            if tracks_tokens:
                tokens = _token_count(usage)
            # Provider counts survive a later output error. Local estimates alone do not confirm failed calls were billed.
            if tracks_tokens or fields.get("outcome") == "ok":
                cost = estimate_cost_cny(operation, model, endpoint, usage)

        with _lock:
            if finished:
                return
            finished = True
            if owner is not None:
                owner._pending_cost -= 1
                if cost is None:
                    owner._cost_complete = False
                else:
                    owner._estimated_cost += cost
                if tracks_tokens:
                    owner._pending_tokens -= 1
                    if tokens is None:
                        owner._tokens_complete = False
                    else:
                        owner._total_tokens += tokens

        record_event("provider_call", session_id=session_id, operation=operation, model=model, **fields)

    return finish
