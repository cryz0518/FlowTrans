import type { SubtitleEvent } from "../types/events";

const STORAGE_KEY = "flowtrans.translationHistory.v1";

export type TranslationHistoryRecord = {
  id: string;
  title: string;
  createdAt: string;
  subtitles: SubtitleEvent[];
};

type CreateTranslationHistoryRecordInput = {
  subtitles: SubtitleEvent[];
  id?: string;
  now?: Date;
};

export function createTranslationHistoryRecord({
  subtitles,
  id,
  now = new Date(),
}: CreateTranslationHistoryRecordInput): TranslationHistoryRecord | null {
  const snapshot = subtitles.filter(hasText).map((subtitle) => ({ ...subtitle, translation_pending: false }));
  const first = snapshot[0];
  if (!first) {
    return null;
  }

  const title = first.translated_text.trim() || first.source_text.trim();
  return {
    id: id ?? crypto.randomUUID(),
    title: Array.from(title).slice(0, 32).join(""),
    createdAt: now.toISOString(),
    subtitles: snapshot,
  };
}

export function loadTranslationHistory(): TranslationHistoryRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) {
      return [];
    }

    const records = new Map<string, TranslationHistoryRecord>();
    for (const value of parsed) {
      if (!isHistoryRecord(value) || records.has(value.id)) {
        continue;
      }
      const subtitles = value.subtitles.filter(isStoredSubtitle);
      if (subtitles.length) {
        records.set(value.id, { id: value.id, title: value.title, createdAt: value.createdAt, subtitles });
      }
    }
    return [...records.values()];
  } catch {
    return [];
  }
}

export function writeTranslationHistory(records: TranslationHistoryRecord[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
}

function hasText(subtitle: SubtitleEvent): boolean {
  return Boolean(subtitle.source_text.trim() || subtitle.translated_text.trim());
}

function isHistoryRecord(value: unknown): value is Omit<TranslationHistoryRecord, "subtitles"> & { subtitles: unknown[] } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Partial<TranslationHistoryRecord>;
  return typeof record.id === "string" && record.id.trim().length > 0 &&
    typeof record.title === "string" && record.title.trim().length > 0 &&
    typeof record.createdAt === "string" && Number.isFinite(Date.parse(record.createdAt)) &&
    Array.isArray(record.subtitles);
}

function isStoredSubtitle(value: unknown): value is SubtitleEvent {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const subtitle = value as SubtitleEvent;
  return typeof subtitle.event_id === "string" && subtitle.event_id.trim().length > 0 &&
    typeof subtitle.session_id === "string" && subtitle.session_id.trim().length > 0 &&
    (subtitle.event_type === "partial" || subtitle.event_type === "final" || subtitle.event_type === "revision") &&
    typeof subtitle.source_text === "string" && typeof subtitle.translated_text === "string" && hasText(subtitle) &&
    (typeof subtitle.replaces_event_id === "string" || subtitle.replaces_event_id === null) &&
    (typeof subtitle.reason === "string" || subtitle.reason === null) &&
    (subtitle.utterance_id === undefined || typeof subtitle.utterance_id === "string") &&
    (subtitle.translation_source_text === undefined || typeof subtitle.translation_source_text === "string") &&
    (subtitle.translation_pending === undefined || typeof subtitle.translation_pending === "boolean");
}
