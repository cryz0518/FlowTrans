import { afterEach, describe, expect, it, vi } from "vitest";

import type { SubtitleEvent } from "../types/events";
import { createTranslationHistoryRecord, loadTranslationHistory, writeTranslationHistory } from "./translationHistory";

const storageKey = "flowtrans.translationHistory.v1";
const subtitle: SubtitleEvent = {
  event_id: "subtitle-1",
  session_id: "session-1",
  event_type: "partial",
  source_text: "English caption",
  translated_text: "中文字幕",
  translation_pending: true,
  replaces_event_id: null,
  reason: null,
};

describe("translationHistory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("archives a copy of visible captions and gives each record its own id", () => {
    const input = { ...subtitle };
    const first = createTranslationHistoryRecord({ subtitles: [input] });
    const second = createTranslationHistoryRecord({ subtitles: [input] });
    input.translated_text = "Changed later";

    expect(first?.id).toBeTruthy();
    expect(first?.id).not.toBe(second?.id);
    expect(first?.title).toBe("中文字幕");
    expect(first?.subtitles).toEqual([{ ...subtitle, translation_pending: false }]);
    expect(createTranslationHistoryRecord({ subtitles: [] })).toBeNull();
  });

  it("loads intact captions and ignores invalid or duplicate entries", () => {
    const record = createTranslationHistoryRecord({ subtitles: [subtitle], id: "record-1" })!;
    localStorage.setItem(storageKey, JSON.stringify([
      { ...record, id: "broken-date", createdAt: "unknown" },
      { ...record, subtitles: [null, ...record.subtitles] },
      { ...record, title: "Duplicate" },
      { ...record, id: "broken-caption", subtitles: [{ translated_text: 17 }] },
    ]));

    expect(loadTranslationHistory()).toEqual([record]);

    localStorage.setItem(storageKey, "invalid JSON");
    expect(loadTranslationHistory()).toEqual([]);
  });

  it("loads old records and retains captions when optional usage values are invalid", () => {
    const legacy = createTranslationHistoryRecord({ subtitles: [subtitle], id: "old" })!;
    const statsOnly = createTranslationHistoryRecord({
      subtitles: [], id: "empty", durationMs: 0,
      usage: { total_tokens: 0, tokens_complete: true, estimated_cost_cny: 0, cost_complete: true },
    })!;
    localStorage.setItem(storageKey, JSON.stringify([
      legacy,
      { ...legacy, id: "bad-stats", durationMs: -1, usage: { total_tokens: -3, tokens_complete: true } },
      statsOnly,
    ]));

    expect(loadTranslationHistory()).toEqual([legacy, { ...legacy, id: "bad-stats" }, statsOnly]);
  });

  it("persists changes without touching meeting minutes and retains the previous value on failure", () => {
    const record = createTranslationHistoryRecord({ subtitles: [subtitle], id: "record-1" })!;
    const meetingKey = "flowtrans.meetingMinutesHistory.v1";
    localStorage.setItem(meetingKey, "[]");
    writeTranslationHistory([record]);
    const renamed = { ...record, title: "Renamed" };
    writeTranslationHistory([renamed]);
    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    });

    expect(() => writeTranslationHistory([])).toThrow();
    expect(loadTranslationHistory()).toEqual([renamed]);

    writeTranslationHistory([]);
    expect(loadTranslationHistory()).toEqual([]);
    expect(localStorage.getItem(meetingKey)).toBe("[]");
  });
});
