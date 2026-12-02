import { postBackend } from "./backendPost";

export type TtsAudioResult = {
  audio: Blob;
  mimeType: string;
  format: string | null;
  sampleRate: number | null;
};

type SynthesizeTtsOptions = {
  apiBaseUrl?: string;
  sessionId?: string;
  signal?: AbortSignal;
};

export async function synthesizeTts(
  text: string,
  options: SynthesizeTtsOptions = {},
): Promise<TtsAudioResult> {
  if (!text.trim()) {
    throw new Error("TTS text must not be empty");
  }

  const response = await postBackend(
    "/api/tts/synthesize",
    { text, session_id: options.sessionId },
    options.apiBaseUrl,
    window.flowtransBackend?.synthesizeTts,
    options.signal,
  );

  if (!response.ok) {
    throw new Error(`TTS synthesis failed: ${await readErrorMessage(response)}`);
  }

  const mimeType = response.headers.get("Content-Type") ?? "application/octet-stream";
  const audio = await response.blob();
  if (audio.size === 0) {
    throw new Error("语音合成返回了空音频");
  }
  return {
    audio,
    mimeType,
    format: response.headers.get("X-Audio-Format"),
    sampleRate: parseSampleRate(response.headers.get("X-Sample-Rate")),
  };
}

function parseSampleRate(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { detail?: unknown };
    if (typeof payload.detail === "string" && payload.detail.trim()) {
      return payload.detail;
    }
  } catch {
    return response.statusText || String(response.status);
  }
  return response.statusText || String(response.status);
}
