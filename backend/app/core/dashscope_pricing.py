from decimal import Decimal
from unicodedata import name
from urllib.parse import urlsplit


# Beijing pay-as-you-go catalog rates as of 2026-12-03.
# https://help.aliyun.com/zh/model-studio/model-pricing
_ASR_PER_SECOND = Decimal("0.00033")
_TTS_PER_CHARACTER = Decimal("0.0001")
_INPUT_TOKEN_LIMITS = (128_000, 256_000, 1_000_000)

# CNY per million tokens: input, output, thinking-mode output, implicit cache
# hit, explicit cache creation, and explicit cache hit, in input tier order.
# https://help.aliyun.com/zh/model-studio/qwen-flash
# https://help.aliyun.com/zh/model-studio/qwen-plus
_TEXT_RATES = {
    "qwen-flash": (
        ("0.15", "1.5", "1.5", "0.03", "0.188", "0.015"),
        ("0.6", "6", "6", "0.12", "0.75", "0.06"),
        ("1.2", "12", "12", "0.24", "1.5", "0.12"),
    ),
    "qwen-plus": (
        ("0.8", "2", "8", "0.16", "1", "0.08"),
        ("2.4", "20", "24", "0.48", "3", "0.24"),
        ("4.8", "48", "64", "0.96", "6", "0.48"),
    ),
}


def count_tts_billable_characters(text: str) -> int:
    """Count the billed length of plain text using the CosyVoice catalog rule."""
    return len(text) + sum(
        character == "\u3007"
        or name(character, "").startswith(("CJK UNIFIED IDEOGRAPH-", "CJK COMPATIBILITY IDEOGRAPH-"))
        for character in text
    )


def estimate_cost_cny(
    operation: str, model: str, endpoint: str, usage: dict[str, object]
) -> Decimal | None:
    """Estimate Beijing catalog cost before account-level discounts and quotas."""
    if not isinstance(usage, dict) or not _is_beijing_endpoint(endpoint):
        return None

    if operation == "asr" and model == "qwen3-asr-flash-realtime":
        milliseconds = usage.get("submitted_audio_ms")
        if type(milliseconds) not in (int, float, Decimal):
            return None
        duration = Decimal(str(milliseconds))
        if duration.is_finite() and duration >= 0:
            return duration * _ASR_PER_SECOND / 1_000
        return None

    if operation == "tts" and model == "cosyvoice-v3-flash":
        characters = _nonnegative_int(usage.get("billable_characters"))
        return characters * _TTS_PER_CHARACTER if characters is not None else None

    if operation in ("translation_partial", "translation_final") and model in _TEXT_RATES:
        return _estimate_text_cost(model, usage)

    return None


def _is_beijing_endpoint(endpoint: str) -> bool:
    # https://help.aliyun.com/zh/model-studio/beijing-access-information
    if not isinstance(endpoint, str):
        return False
    try:
        url = urlsplit(endpoint)
        if url.scheme not in ("https", "wss") or url.port not in (None, 443) or url.username is not None:
            return False
    except ValueError:
        return False
    host = url.hostname or ""
    workspace, _, domain = host.partition(".")
    return host == "dashscope.aliyuncs.com" or (
        bool(workspace) and domain == "cn-beijing.maas.aliyuncs.com"
    )


def _estimate_text_cost(model: str, usage: dict[str, object]) -> Decimal | None:
    input_tokens = _nonnegative_int(usage.get("input_tokens"))
    output_tokens = _nonnegative_int(usage.get("output_tokens"))
    cached_tokens = _nonnegative_int(usage.get("cached_input_tokens", 0))
    creation_tokens = _nonnegative_int(usage.get("cache_creation_input_tokens", 0))
    cache_type = usage.get("cache_type", "implicit")
    # Both aliases default to non-thinking: https://help.aliyun.com/zh/model-studio/deep-thinking
    thinking = usage.get("thinking", False)
    if (
        input_tokens is None or not 0 < input_tokens <= _INPUT_TOKEN_LIMITS[-1]
        or output_tokens is None or cached_tokens is None or creation_tokens is None
        or cached_tokens + creation_tokens > input_tokens
        or cache_type not in ("implicit", "ephemeral")
        or (creation_tokens > 0 and cache_type != "ephemeral")
        or type(thinking) is not bool
    ):
        return None

    tier = next(index for index, limit in enumerate(_INPUT_TOKEN_LIMITS) if input_tokens <= limit)
    rates = _TEXT_RATES[model][tier]
    input_rate, output_rate, thinking_rate, implicit_rate, creation_rate, explicit_rate = map(Decimal, rates)
    uncached_tokens = input_tokens - cached_tokens - creation_tokens
    return (
        uncached_tokens * input_rate
        + cached_tokens * (explicit_rate if cache_type == "ephemeral" else implicit_rate)
        + creation_tokens * creation_rate
        + output_tokens * (thinking_rate if thinking else output_rate)
    ) / 1_000_000


def _nonnegative_int(value: object) -> int | None:
    return value if type(value) is int and value >= 0 else None
