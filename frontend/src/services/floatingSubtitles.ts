import type { FloatingSubtitleSnapshot } from "../types/desktop";
import type { SubtitleEvent } from "../types/events";

export function toFloatingSubtitleSnapshot(subtitles: SubtitleEvent[]): FloatingSubtitleSnapshot {
  const latest = subtitles[subtitles.length - 1];
  if (!latest) {
    return { current: null };
  }

  let displayed = latest;
  for (let index = subtitles.length - 1; index >= 0; index -= 1) {
    const candidate = subtitles[index];
    if (candidate.session_id === latest.session_id && !candidate.translation_pending && candidate.translated_text.trim()) {
      displayed = candidate;
      break;
    }
  }
  const translatedText = displayed.translated_text.trim();
  return {
    sessionId: displayed.session_id,
    current: {
      eventId: displayed.event_id,
      displayKey: getFloatingSubtitleDisplayKey(displayed),
      sourceText: displayed.source_text,
      translatedText,
      ...(!translatedText && displayed.translation_pending === false ? { translationFailed: true } : {}),
    },
  };
}

export function getFloatingSubtitleDisplayKey(event: SubtitleEvent): string {
  if (event.utterance_id) return `${event.session_id}:${event.utterance_id}`;
  const normalizedSource = event.source_text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const leadingWords = normalizedSource.split(" ").filter(Boolean).slice(0, 5).join(" ");

  return `${event.session_id}:${leadingWords || event.event_id}`;
}
