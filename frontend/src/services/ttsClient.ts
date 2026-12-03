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

const UNSUPPORTED_TTS_STREAM = new Set([404, 415, 501]);

type TtsStreamBridge = Required<Pick<NonNullable<Window["flowtransBackend"]>,
  "openTtsStream" | "readTtsStream" | "cancelTtsStream">>;

export async function synthesizeTtsStream(
  text: string,
  options: SynthesizeTtsOptions = {},
): Promise<ReadableStream<Uint8Array> | Blob> {
  if (!text.trim()) {
    throw new Error("TTS text must not be empty");
  }
  options.signal?.throwIfAborted();

  const bridge = window.flowtransBackend;
  if (globalThis.location?.protocol === "file:" && options.apiBaseUrl === undefined && bridge) {
    const { openTtsStream, readTtsStream, cancelTtsStream } = bridge;
    if (openTtsStream && readTtsStream && cancelTtsStream) {
      return openDesktopTtsStream({ openTtsStream, readTtsStream, cancelTtsStream }, text, options);
    }
    return (await synthesizeTts(text, options)).audio;
  }

  const response = await postBackend("/api/tts/stream", { text, session_id: options.sessionId },
    options.apiBaseUrl, undefined, options.signal);
  if (UNSUPPORTED_TTS_STREAM.has(response.status)) {
    if (response.body) void response.body.cancel().catch(() => undefined);
    return (await synthesizeTts(text, options)).audio;
  }
  if (!response.ok) {
    throw new Error(`TTS synthesis failed: ${await readErrorMessage(response)}`);
  }
  if (!response.body || !isMp3(response.headers.get("Content-Type"))) {
    if (response.body) void response.body.cancel().catch(() => undefined);
    throw new Error("语音合成未返回 MP3 音频流");
  }
  return response.body;
}

async function openDesktopTtsStream(
  bridge: TtsStreamBridge,
  text: string,
  options: SynthesizeTtsOptions,
): Promise<ReadableStream<Uint8Array> | Blob> {
  const id = crypto.randomUUID();
  const signal = options.signal;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;
  const finish = () => {
    closed = true;
    signal?.removeEventListener("abort", onAbort);
  };
  const cancel = async () => {
    if (closed) return;
    finish();
    await bridge.cancelTtsStream(id).catch(() => undefined);
  };
  const onAbort = () => {
    controller?.error(signal?.reason);
    void cancel();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const { status, statusText, contentType, hasBody } = await bridge.openTtsStream(id, { text, session_id: options.sessionId });
    signal?.throwIfAborted();
    if (UNSUPPORTED_TTS_STREAM.has(status)) {
      finish();
      return (await synthesizeTts(text, options)).audio;
    }
    if (status < 200 || status >= 300) {
      throw new Error(`TTS synthesis failed: ${statusText || status}`);
    }
    if (!hasBody || !isMp3(contentType)) {
      throw new Error("语音合成未返回 MP3 音频流");
    }
    return new ReadableStream<Uint8Array>({
      start(target) { controller = target; },
      async pull(target) {
        try {
          const bytes = await bridge.readTtsStream(id);
          if (closed) return;
          if (bytes === null) {
            finish();
            target.close();
          } else {
            target.enqueue(new Uint8Array(bytes));
          }
        } catch (error) {
          if (closed) return;
          target.error(error);
          void cancel();
        }
      },
      cancel,
    }, { highWaterMark: 0 });
  } catch (error) {
    void cancel();
    signal?.throwIfAborted();
    throw error;
  }
}

function isMp3(contentType: string | null): boolean {
  return contentType?.split(";", 1)[0].trim().toLowerCase() === "audio/mpeg";
}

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
