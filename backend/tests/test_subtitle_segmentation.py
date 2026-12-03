from app.providers.dashscope_asr import AsrTranscript
from app.services.subtitle_segmentation import MAX_SEGMENT_CHARS, SubtitleSegmenter


def test_confirms_punctuation_in_order_from_one_continuous_asr_item() -> None:
    segmenter = SubtitleSegmenter()
    first = AsrTranscript("First sentence.", True, "first")
    assert segmenter.push(first) == [first]

    draft = "We are ready, now we can start."
    assert segmenter.push(AsrTranscript(draft, False, "continuous", confirmed_text="We are ready")) == [
        AsrTranscript(draft, False, "continuous"),
    ]
    assert segmenter.push(AsrTranscript(draft, False, "continuous", confirmed_text="We are ready,")) == [
        AsrTranscript("We are ready,", True, "continuous"),
        AsrTranscript("now we can start.", False, "continuous:segment:1"),
    ]
    assert segmenter.push(AsrTranscript(draft, False, "continuous", confirmed_text=draft)) == [
        AsrTranscript("now we can start.", True, "continuous:segment:1"),
    ]
    assert segmenter.push(AsrTranscript(draft, True, "continuous")) == []


def test_final_uses_unconsumed_suffix_even_if_punctuation_and_case_change() -> None:
    segmenter = SubtitleSegmenter()
    segmenter.push(AsrTranscript("It is ready, now", False, "item", confirmed_text="It is ready,"))

    assert segmenter.push(AsrTranscript("IT is ready. Now we can go.", True, "item")) == [
        AsrTranscript("Now we can go.", True, "item:segment:1"),
    ]


def test_final_removes_a_draft_suffix_that_the_provider_drops() -> None:
    segmenter = SubtitleSegmenter()
    segmenter.push(AsrTranscript("Yes, um", False, "item", confirmed_text="Yes,"))

    assert segmenter.push(AsrTranscript("Yes,", True, "item")) == [
        AsrTranscript("", False, "item:segment:1"),
    ]


def test_does_not_split_decimal_or_abbreviation() -> None:
    segmenter = SubtitleSegmenter()
    text = "Dr. Lee measured 3.14 meters, and checked again."

    assert segmenter.push(AsrTranscript(text, False, "item", confirmed_text=text)) == [
        AsrTranscript("Dr. Lee measured 3.14 meters,", True, "item"),
        AsrTranscript("and checked again.", True, "item:segment:1"),
    ]


def test_caps_confirmed_text_without_punctuation_at_a_word_boundary() -> None:
    segmenter = SubtitleSegmenter()
    text = " ".join(f"word{index}" for index in range(30))
    parts = segmenter.push(AsrTranscript(text, False, "item", confirmed_text=text))

    assert len(parts) > 1
    assert parts[0].is_final
    assert all(len(part.text) <= MAX_SEGMENT_CHARS for part in parts)
    assert " ".join(part.text for part in parts) == text
