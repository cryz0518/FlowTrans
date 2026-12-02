import { describe, expect, it } from "vitest";

import { getFloatingSubtitleDisplayKey, toFloatingSubtitleSnapshot } from "./floatingSubtitles";
import type { SubtitleEvent } from "../types/events";

function event(overrides: Partial<SubtitleEvent>): SubtitleEvent {
  return {
    event_id: "event-1",
    session_id: "session",
    event_type: "final",
    source_text: "Hello",
    translated_text: "你好",
    replaces_event_id: null,
    reason: null,
    ...overrides,
  };
}

describe("toFloatingSubtitleSnapshot", () => {
  it("keeps only the latest subtitle for the floating window", () => {
    const snapshot = toFloatingSubtitleSnapshot([
      event({ event_id: "older", source_text: "Hello", translated_text: "你好" }),
      event({ event_id: "latest", source_text: "How are you?", translated_text: "你好吗？" }),
    ]);

    expect(snapshot.current).toEqual({
      eventId: "latest",
      displayKey: "session:how are you",
      sourceText: "How are you?",
      translatedText: "你好吗？",
    });
  });

  it("uses null when no subtitle is available", () => {
    expect(toFloatingSubtitleSnapshot([]).current).toBeNull();
  });

  it("shows the latest completed pair, including a revised final before a pending partial", () => {
    const previous = event({ event_id: "previous" });
    const final = event({ event_id: "final", source_text: "A complete sentence", translated_text: "", translation_pending: true });
    const partial = event({ event_id: "partial", event_type: "partial", source_text: "Changing topics", translated_text: "", translation_pending: true });

    expect(toFloatingSubtitleSnapshot([previous, final, partial]).current?.eventId).toBe("previous");
    expect(toFloatingSubtitleSnapshot([
      previous,
      { ...final, translated_text: "一句完整的话", translation_pending: false },
      partial,
    ]).current).toMatchObject({ eventId: "final", sourceText: "A complete sentence", translatedText: "一句完整的话" });
  });

  it("keeps a new session from showing translated text from an earlier one", () => {
    const snapshot = toFloatingSubtitleSnapshot([
      event({}),
      event({ session_id: "new-session", source_text: "Next session", translated_text: "", translation_pending: true }),
    ]);

    expect(snapshot.sessionId).toBe("new-session");
    expect(snapshot.current).toMatchObject({ sourceText: "Next session", translatedText: "" });
  });

  it("distinguishes a failed translation from a usable pair", () => {
    const snapshot = toFloatingSubtitleSnapshot([event({ translated_text: "", translation_pending: false })]);
    expect(snapshot.current).toMatchObject({ translatedText: "", translationFailed: true });
  });

  it("uses the utterance id to keep similar sentences distinct", () => {
    expect(getFloatingSubtitleDisplayKey(event({ utterance_id: "one" }))).not.toBe(
      getFloatingSubtitleDisplayKey(event({ utterance_id: "two" })),
    );
  });

  it("keeps the same display key for realtime growth of the same sentence", () => {
    expect(
      getFloatingSubtitleDisplayKey(
        event({
          event_id: "session-asr-1",
          source_text: "Today we are very happy,",
        }),
      ),
    ).toBe(
      getFloatingSubtitleDisplayKey(
        event({
          event_id: "session-asr-2",
          source_text: "Today we are very happy, and we are going to the amusement park,",
        }),
      ),
    );
  });
});
