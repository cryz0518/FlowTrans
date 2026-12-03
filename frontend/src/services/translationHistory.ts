import { parseSessionUsage, type SessionUsage, type SubtitleEvent } from "../types/events";

const STORAGE_KEY = "flowtrans.translationHistory.v1";

export type TranslationHistoryRecord = {
  id: string;
  title: string;
  createdAt: string;
  subtitles: SubtitleEvent[];
  durationMs?: number;
  usage?: SessionUsage;
};

type CreateTranslationHistoryRecordInput = {
  subtitles: SubtitleEvent[];
  id?: string;
  now?: Date;
  durationMs?: number;
  usage?: SessionUsage;
};

export function createTranslationHistoryRecord({
  subtitles,
  id,
  now = new Date(),
  durationMs,
  usage,
}: CreateTranslationHistoryRecordInput): TranslationHistoryRecord | null {
  const snapshot = subtitles.filter(hasText).map((subtitle) => ({ ...subtitle, translation_pending: false }));
  const first = snapshot[0];
  const stats = recordStats(durationMs, usage);
  if (!first && stats.durationMs === undefined && stats.usage === undefined) {
    return null;
  }

  const title = first ? first.translated_text.trim() || first.source_text.trim() : "翻译记录";
  return {
    id: id ?? crypto.randomUUID(),
    title: Array.from(title).slice(0, 32).join(""),
    createdAt: now.toISOString(),
    subtitles: snapshot,
    ...stats,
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
      const stats = recordStats(value.durationMs, value.usage);
      if (subtitles.length || (value.subtitles.length === 0 && (stats.durationMs !== undefined || stats.usage))) {
        records.set(value.id, {
          id: value.id, title: value.title, createdAt: value.createdAt, subtitles, ...stats,
        });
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

function recordStats(duration: unknown, candidateUsage: unknown) {
  const durationMs = typeof duration === "number" && Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined;
  const usage = parseSessionUsage(candidateUsage);
  return {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(usage ? { usage } : {}),
  };
}

type StoredRecord = Pick<TranslationHistoryRecord, "id" | "title" | "createdAt"> & {
  subtitles: unknown[];
  durationMs?: unknown;
  usage?: unknown;
};

function isHistoryRecord(value: unknown): value is StoredRecord {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Partial<StoredRecord>;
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
