from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal

import pytest

from app.core import session_usage


ENDPOINT = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
EMPTY = {
    "total_tokens": 0,
    "tokens_complete": True,
    "estimated_cost_cny": 0,
    "cost_complete": True,
}


@pytest.fixture
def owner():
    owner = session_usage.start_session_usage("example")
    try:
        yield owner
    finally:
        session_usage.close_session_usage("example", owner)


def test_only_active_realtime_operations_count_but_other_calls_still_log(owner, monkeypatch) -> None:
    events = []
    monkeypatch.setattr(session_usage, "record_event", lambda event, **fields: events.append((event, fields)))
    assert owner.snapshot() == EMPTY

    fields = {"outcome": "ok", "duration_ms": 7, "usage": {"total_tokens": 40}}
    session_usage.begin_provider_call("example", "meeting_minutes", "qwen-plus", ENDPOINT)(**fields)
    session_usage.begin_provider_call(None, "translation_final", "qwen-plus", ENDPOINT)(**fields)

    assert owner.snapshot() == EMPTY
    assert events == [
        ("provider_call", {"session_id": "example", "operation": "meeting_minutes", "model": "qwen-plus", **fields}),
        ("provider_call", {"session_id": None, "operation": "translation_final", "model": "qwen-plus", **fields}),
    ]


def test_retains_actual_tokens_on_output_failure_and_logs_one_completion(owner, monkeypatch) -> None:
    events = []
    monkeypatch.setattr(session_usage, "record_event", lambda event, **fields: events.append((event, fields)))
    monkeypatch.setattr(session_usage, "estimate_cost_cny", lambda *args: Decimal("0.001"))
    completed = session_usage.begin_provider_call("example", "translation_partial", "qwen-flash", ENDPOINT)
    assert owner.snapshot() == {**EMPTY, "tokens_complete": False, "cost_complete": False}

    completed(outcome="error", usage={"input_tokens": 25, "output_tokens": 10})
    completed(outcome="ok", usage={"total_tokens": 900})

    assert owner.snapshot() == {**EMPTY, "total_tokens": 35, "estimated_cost_cny": 0.001}
    assert len(events) == 1
    assert events[0][1]["outcome"] == "error"


def test_total_token_count_can_be_complete_without_a_price(owner, monkeypatch) -> None:
    monkeypatch.setattr(session_usage, "estimate_cost_cny", lambda *args: None)
    completed = session_usage.begin_provider_call("example", "translation_final", "unknown-model", ENDPOINT)
    completed(outcome="ok", usage={"total_tokens": 63})

    assert owner.snapshot() == {**EMPTY, "total_tokens": 63, "cost_complete": False}


def test_unconfirmed_calls_leave_only_the_relevant_totals_incomplete(owner, monkeypatch) -> None:
    monkeypatch.setattr(session_usage, "estimate_cost_cny", lambda *args: Decimal("0.01"))
    speech = session_usage.begin_provider_call("example", "tts", "cosyvoice-v3-flash", ENDPOINT)
    assert owner.snapshot() == {**EMPTY, "cost_complete": False}
    speech(outcome="cancelled", usage={"billable_characters": 30})
    assert owner.snapshot() == {**EMPTY, "cost_complete": False}

    translation = session_usage.begin_provider_call("example", "translation_final", "qwen-plus", ENDPOINT)
    translation(outcome="error", usage={"total_tokens": True})
    assert not owner.snapshot()["tokens_complete"]


def test_reopened_session_cannot_inherit_work_from_its_previous_owner(owner, monkeypatch) -> None:
    with pytest.raises(ValueError, match="active"):
        session_usage.start_session_usage("example")

    monkeypatch.setattr(session_usage, "estimate_cost_cny", lambda *args: Decimal("0.01"))
    late = session_usage.begin_provider_call("example", "translation_final", "qwen-plus", ENDPOINT)
    session_usage.close_session_usage("example", owner)
    orphaned = session_usage.begin_provider_call("example", "translation_partial", "qwen-flash", ENDPOINT)
    reopened = session_usage.start_session_usage("example")
    try:
        session_usage.close_session_usage("example", owner)
        late(outcome="ok", usage={"total_tokens": 8})
        orphaned(outcome="ok", usage={"total_tokens": 10})
        assert reopened.snapshot() == EMPTY
        assert owner.snapshot()["total_tokens"] == 8

        current = session_usage.begin_provider_call("example", "translation_partial", "qwen-flash", ENDPOINT)
        current(outcome="ok", usage={"total_tokens": 6})
        assert reopened.snapshot()["total_tokens"] == 6
    finally:
        session_usage.close_session_usage("example", reopened)


def test_concurrent_finish_calls_do_not_drop_tokens_or_costs(owner, monkeypatch) -> None:
    monkeypatch.setattr(session_usage, "estimate_cost_cny", lambda *args: Decimal("0.001"))

    def translate(_: int) -> None:
        completed = session_usage.begin_provider_call("example", "translation_final", "qwen-plus", ENDPOINT)
        completed(outcome="ok", usage={"input_tokens": 2, "output_tokens": 3})

    with ThreadPoolExecutor(max_workers=4) as workers:
        list(workers.map(translate, range(100)))

    assert owner.snapshot() == {**EMPTY, "total_tokens": 500, "estimated_cost_cny": 0.1}
