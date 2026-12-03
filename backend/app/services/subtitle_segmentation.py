import re
from dataclasses import dataclass

from app.providers.dashscope_asr import AsrTranscript
from app.providers.dashscope_provider import CLAUSE_CLOSERS, CLAUSE_END, CLAUSE_ENDINGS

MAX_SEGMENT_CHARS = 100
WORD = re.compile(r"\w+(?:['’]\w+)*")
ABBREVIATION = re.compile(r"(?i)\b(?:(?:[a-z]\.)*[a-z]|mr|mrs|ms|dr|prof|sr|jr|st|vs|fig|no|etc)\.$")


@dataclass
class _OpenItem:
    confirmed_prefix: str = ""
    index: int = 0
    preview: str = ""

    def segment_id(self, item_id: str) -> str:
        return f"{item_id}:segment:{self.index}" if self.index else item_id


def _tail(text: str, prefix: str) -> str | None:
    if not prefix:
        return text
    if text.startswith(prefix):
        end = len(prefix)
        if end == len(text) or not (prefix[-1].isalnum() and text[end].isalnum()):
            return text[end:].lstrip(CLAUSE_ENDINGS + CLAUSE_CLOSERS).lstrip()

    # Final ASR can format capitalization, spacing and punctuation differently.
    expected = [word.replace("’", "'").casefold() for word in WORD.findall(prefix)]
    actual = list(WORD.finditer(text))
    if len(actual) < len(expected) or not expected:
        return None
    if [word.group().replace("’", "'").casefold() for word in actual[:len(expected)]] != expected:
        return None
    return text[actual[len(expected) - 1].end():].lstrip(CLAUSE_ENDINGS + CLAUSE_CLOSERS).lstrip()


def _segment_end(text: str) -> int:
    boundary = 0
    for match in CLAUSE_END.finditer(text):
        index = match.start()
        if index and text[index] in ",.，．" and text[index - 1].isdigit():
            following = text[match.end():].lstrip()
            if not following or following[0].isdigit():
                continue
        if text[index] == "." and ABBREVIATION.search(text[:index + 1]):
            continue
        if not any(character.isalnum() for character in text[:index]):
            continue
        boundary = match.end()
        break
    if len(text) > MAX_SEGMENT_CHARS and (not boundary or boundary > MAX_SEGMENT_CHARS):
        return max((space.start() for space in re.finditer(r"\s+", text[:MAX_SEGMENT_CHARS + 1])),
                   default=boundary)
    return boundary


class SubtitleSegmenter:
    def __init__(self) -> None:
        self._items: dict[str, _OpenItem] = {}

    def push(self, transcript: AsrTranscript) -> list[AsrTranscript]:
        item_id = transcript.item_id
        if not item_id or (item_id not in self._items and transcript.confirmed_text is None):
            return [transcript]

        state = self._items.setdefault(item_id, _OpenItem())
        if transcript.is_final:
            del self._items[item_id]
        stable = transcript.text if transcript.is_final else transcript.confirmed_text or ""
        remaining = _tail(stable, state.confirmed_prefix)
        segments = []
        while remaining:
            end = _segment_end(remaining)
            if not end:
                break
            segments.append(AsrTranscript(remaining[:end], True, state.segment_id(item_id)))
            state.confirmed_prefix = stable[:len(stable) - len(remaining) + end]
            state.index += 1
            state.preview = ""
            remaining = remaining[end:].lstrip()

        tail = _tail(transcript.text, state.confirmed_prefix)
        if tail is None:
            if not transcript.is_final:
                return segments
            # shortcut: retain the full final if upstream rewrites its confirmed words, reconcile revisions if observed.
            tail = transcript.text
        if tail and (transcript.is_final or tail != state.preview):
            segments.append(AsrTranscript(tail, transcript.is_final, state.segment_id(item_id)))
            state.preview = tail if not transcript.is_final else ""
        elif not tail and state.preview:
            segments.append(AsrTranscript("", False, state.segment_id(item_id)))
            state.preview = ""
        return segments
