from decimal import Decimal

import pytest

from app.core.dashscope_pricing import count_tts_billable_characters, estimate_cost_cny


TEXT_ENDPOINT = "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
ASR_ENDPOINT = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime"
TTS_ENDPOINT = "wss://llm-example.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference"


@pytest.mark.parametrize(
    ("input_tokens", "expected"),
    [
        (128_000, "0.0207"),
        (128_001, "0.0828006"),
        (256_000, "0.1596"),
        (256_001, "0.3192012"),
        (1_000_000, "1.212"),
    ],
)
def test_flash_uses_single_tier_for_entire_request(input_tokens: int, expected: str) -> None:
    usage = {"input_tokens": input_tokens, "output_tokens": 1_000}

    assert estimate_cost_cny("translation_partial", "qwen-flash", TEXT_ENDPOINT, usage) == Decimal(expected)


@pytest.mark.parametrize(
    ("cache_metadata", "expected"),
    [
        ({"cached_input_tokens": 40_000}, "0.4132"),
        ({"cached_input_tokens": 40_000, "cache_type": "ephemeral", "cache_creation_input_tokens": 20_000}, "0.4156"),
    ],
)
def test_plus_discounts_only_cache_tokens(cache_metadata: dict[str, object], expected: str) -> None:
    usage = {"input_tokens": 200_000, "output_tokens": 500, **cache_metadata}

    assert estimate_cost_cny("translation_final", "qwen-plus", TEXT_ENDPOINT, usage) == Decimal(expected)


def test_plus_uses_thinking_output_rate_when_enabled() -> None:
    usage = {"input_tokens": 10_000, "output_tokens": 1_000}

    assert estimate_cost_cny("translation_final", "qwen-plus", TEXT_ENDPOINT, usage) == Decimal("0.01")
    assert estimate_cost_cny(
        "translation_final", "qwen-plus", TEXT_ENDPOINT, {**usage, "thinking": True}
    ) == Decimal("0.016")


def test_flash_uses_published_explicit_cache_creation_rate() -> None:
    usage = {
        "input_tokens": 10_000,
        "output_tokens": 300,
        "cache_creation_input_tokens": 2048,
        "cache_type": "ephemeral",
    }

    assert estimate_cost_cny("translation_partial", "qwen-flash", TEXT_ENDPOINT, usage) == Decimal("0.002027824")


def test_asr_prices_fractional_submitted_audio_seconds() -> None:
    assert estimate_cost_cny(
        "asr", "qwen3-asr-flash-realtime", ASR_ENDPOINT, {"submitted_audio_ms": 1_500.25}
    ) == Decimal("0.0004950825")


def test_tts_prices_billable_plain_text_characters() -> None:
    assert count_tts_billable_characters("中 文。A한あ𠀀") == 11
    assert count_tts_billable_characters("<hello>") == 7
    assert estimate_cost_cny(
        "tts", "cosyvoice-v3-flash", TTS_ENDPOINT, {"billable_characters": 11}
    ) == Decimal("0.0011")


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
        "https://llm-example.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
        "https://dashscope.aliyuncs.com.example.org",
        "https://[malformed",
        "https://dashscope.aliyuncs.com:invalid",
    ],
)
def test_only_known_beijing_endpoints_have_prices(endpoint: str) -> None:
    assert estimate_cost_cny(
        "translation_partial", "qwen-flash", endpoint, {"input_tokens": 1024, "output_tokens": 5}
    ) is None


@pytest.mark.parametrize(
    "usage",
    [
        {"input_tokens": 1024},
        {"input_tokens": True, "output_tokens": 0},
        {"input_tokens": 1_000_001, "output_tokens": 0},
        {"input_tokens": 1024, "output_tokens": -1},
        {"input_tokens": 1024, "output_tokens": 5, "cached_input_tokens": 1025},
        {"input_tokens": 1024, "output_tokens": 5, "cache_creation_input_tokens": 10},
        {"input_tokens": 1024, "output_tokens": 5, "thinking": "true"},
    ],
)
def test_malformed_text_usage_has_no_estimate(usage: dict[str, object]) -> None:
    assert estimate_cost_cny("translation_final", "qwen-plus", TEXT_ENDPOINT, usage) is None


def test_missing_usage_and_unlisted_model_have_no_estimate() -> None:
    assert estimate_cost_cny(
        "asr", "qwen3-asr-flash-realtime", ASR_ENDPOINT, {"submitted_audio_ms": float("nan")}
    ) is None
    assert estimate_cost_cny("tts", "cosyvoice-v3-flash", TTS_ENDPOINT, {"input_characters": 5}) is None
    assert estimate_cost_cny("tts", "cosyvoice-v3.5-flash", TTS_ENDPOINT, {"billable_characters": 5}) is None
