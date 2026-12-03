export type InputSource = "microphone" | "system";
export type SubtitleEventType = "partial" | "final" | "revision";

export type SubtitleEvent = {
  event_id: string;
  session_id: string;
  event_type: SubtitleEventType;
  utterance_id?: string;
  source_text: string;
  translated_text: string;
  translation_source_text?: string;
  translation_pending?: boolean;
  replaces_event_id: string | null;
  reason: string | null;
};

export type AudioChunkOut = {
  session_id: string;
  chunk_index: number;
  captured_at_ms: number;
  input_source: InputSource;
  mime_type: string;
  payload_b64: string;
};

export type SessionUsage = {
  total_tokens: number;
  tokens_complete: boolean;
  estimated_cost_cny: number;
  cost_complete: boolean;
};

export function parseSessionUsage(value: unknown): SessionUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { total_tokens, tokens_complete, estimated_cost_cny, cost_complete } = value as Partial<SessionUsage>;
  if (typeof total_tokens !== "number" || !Number.isSafeInteger(total_tokens) || total_tokens < 0 ||
      typeof estimated_cost_cny !== "number" || !Number.isFinite(estimated_cost_cny) || estimated_cost_cny < 0 ||
      typeof tokens_complete !== "boolean" || typeof cost_complete !== "boolean") {
    return undefined;
  }
  return { total_tokens, tokens_complete, estimated_cost_cny, cost_complete };
}

export type RealtimeMessage =
  | { type: "subtitle_events"; events: SubtitleEvent[] }
  | { type: "audio_chunk_accepted"; session_id: string; chunk_index: number }
  | { type: "session_finished"; usage?: SessionUsage }
  | { type: "error"; message: string };
