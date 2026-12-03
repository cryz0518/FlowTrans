import { synthesizeTts, synthesizeTtsStream } from "./ttsClient";

const PREFETCH_LIMIT = 2;
const QUEUE_LIMIT = 4;
const SYNTHESIS_TIMEOUT_MS = 10_000;
const NEXT_AUDIO_GRACE_MS = 350;
const PLAYBACK_START_TIMEOUT_MS = 3_000;
const STREAM_MIME = "audio/mpeg";
const SILENT_AUDIO = "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==";

type SpeechAudio = Blob | ReadableStream<Uint8Array>;
type Synthesis = { audio: SpeechAudio } | { error: unknown };
type SpeechRequest = {
  controller: AbortController;
  synthesis: Promise<Synthesis>;
  result?: Synthesis;
};
type TtsPlaybackQueueItem = { text: string; sessionId?: string; request?: SpeechRequest };

type TtsPlaybackQueueOptions = {
  synthesizeTts?: typeof synthesizeTts;
  playAudio?: (audio: Blob, signal: AbortSignal) => Promise<void>;
  onPlaybackActiveChange?: (active: boolean) => void;
  onError?: (message: string) => void;
};

export class TtsPlaybackQueue {
  private readonly queuedEventIds = new Set<string>();
  private readonly queue: TtsPlaybackQueueItem[] = [];
  private readonly requests = new Set<AbortController>();
  private run = new AbortController();
  private processing: Promise<void> | null = null;
  private queueChanged?: () => void;
  private player: HTMLAudioElement | null = null;
  private volume = 1;
  private volumeContext: AudioContext | null = null;
  private volumeNodes: { gain: GainNode; compressor: DynamicsCompressorNode } | null = null;
  private playbackActive = false;
  private unlocked = false;

  constructor(private readonly options: TtsPlaybackQueueOptions = {}) {}

  unlock() {
    if (this.options.playAudio || !navigator.userActivation?.isActive) {
      return;
    }
    const player = this.player ??= new Audio();
    this.prepareVolume(player);
    if (this.unlocked || this.playbackActive) return;
    player.src = SILENT_AUDIO;
    void player.play().then(() => {
      if (this.player === player) this.unlocked = true;
    }, () => undefined);
  }

  setVolume(percent: number) {
    if (!Number.isFinite(percent)) return;
    const wasAudible = this.volume > 0;
    this.volume = Math.min(200, Math.max(0, percent)) / 100;
    if (this.player) this.prepareVolume(this.player);
    if (this.playbackActive && wasAudible !== (this.volume > 0)) {
      this.options.onPlaybackActiveChange?.(this.volume > 0);
    }
  }

  enqueue(eventId: string, text: string, sessionId?: string) {
    if (!text.trim() || this.queuedEventIds.has(eventId)) {
      return;
    }
    this.queuedEventIds.add(eventId);
    if (this.queue.length === QUEUE_LIMIT) {
      // Keep audio already requested and discard the oldest unsynthesized subtitle.
      this.queue.splice(PREFETCH_LIMIT, 1);
      this.options.onError?.("中文播报积压，已跳过较早的待播字幕");
    }
    this.queue.push({ text, sessionId });
    this.prefetch(this.run.signal);
    this.notifyQueueChange();
    this.processing ??= this.processQueue(this.run.signal);
  }

  clear() {
    this.run.abort();
    this.run = new AbortController();
    for (const request of this.requests) request.abort();
    this.requests.clear();
    this.queue.length = 0;
    this.queuedEventIds.clear();
    this.notifyQueueChange();
    this.processing = null;
    this.setPlaybackActive(false);
  }

  dispose() {
    this.clear();
    this.releaseVolumeContext();
    this.player = null;
    this.unlocked = false;
  }

  async drainForTest() {
    await this.processing;
  }

  private prefetch(signal: AbortSignal) {
    for (const item of this.queue.slice(0, PREFETCH_LIMIT)) {
      if (item.request) continue;
      const controller = new AbortController();
      this.requests.add(controller);
      const synthesis = this.synthesize(item, controller);
      const request: SpeechRequest = { controller, synthesis };
      item.request = request;
      void synthesis.then((result) => {
        request.result = result;
        if (!signal.aborted) this.notifyQueueChange();
      });
    }
  }

  private notifyQueueChange() {
    const notify = this.queueChanged;
    this.queueChanged = undefined;
    notify?.();
  }

  private async synthesize(item: TtsPlaybackQueueItem, controller: AbortController): Promise<Synthesis> {
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(new Error("中文语音合成超时")), SYNTHESIS_TIMEOUT_MS);
    try {
      const options = { sessionId: item.sessionId, signal };
      const audio = !this.options.synthesizeTts && typeof MediaSource !== "undefined" &&
        MediaSource.isTypeSupported(STREAM_MIME)
        ? synthesizeTtsStream(item.text, options)
        : (this.options.synthesizeTts ?? synthesizeTts)(item.text, options).then((result) => result.audio);
      return { audio: await waitForAbort(audio, signal) };
    } catch (error) {
      return { error };
    } finally {
      clearTimeout(timeout);
    }
  }

  private releaseRequest(request: SpeechRequest) {
    request.controller.abort();
    this.requests.delete(request.controller);
  }

  private async nextRequest(signal: AbortSignal) {
    while (!signal.aborted && this.queue.length) {
      const [item, next] = this.queue;
      const request = item.request;
      if (request?.result) return request;
      const nextRequest = next?.request;
      const later = nextRequest?.result;
      if (nextRequest && later && "error" in later) {
        this.releaseRequest(nextRequest);
        this.queue.splice(1, 1);
        this.prefetch(signal);
        this.reportError("中文语音合成失败", later.error);
      } else if (request && later) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, NEXT_AUDIO_GRACE_MS);
          void request.synthesis.then(() => { clearTimeout(timer); resolve(); });
        });
        if (signal.aborted) return;
        if (!request.result) {
          this.releaseRequest(request);
          this.queue.shift();
          this.prefetch(signal);
          this.options.onError?.("中文播报等待过久，已跳过较早的待播字幕");
        }
      } else {
        await new Promise<void>((resolve) => { this.queueChanged = resolve; });
      }
    }
  }

  private async processQueue(signal: AbortSignal) {
    try {
      while (!signal.aborted && this.queue.length > 0) {
        const request = await this.nextRequest(signal);
        const result = request?.result;
        if (signal.aborted || !request || !result) return;
        this.queue.shift();
        this.prefetch(signal);
        if ("error" in result) {
          this.releaseRequest(request);
          this.reportError("中文语音合成失败", result.error);
          continue;
        }
        const playbackSignal = request.controller.signal;
        try {
          if (this.options.playAudio && !("getReader" in result.audio)) {
            this.setPlaybackActive(true);
            await waitForAbort(this.options.playAudio(result.audio, playbackSignal), playbackSignal);
          } else {
            await this.playAudioSource(result.audio, playbackSignal);
          }
        } catch (error) {
          if (!signal.aborted) this.reportError("中文音频播放失败", error);
        } finally {
          this.releaseRequest(request);
          if (!signal.aborted) this.setPlaybackActive(false);
        }
      }
    } finally {
      if (!signal.aborted) this.processing = null;
    }
  }

  private setPlaybackActive(active: boolean) {
    if (this.playbackActive !== active) {
      this.playbackActive = active;
      if (this.volume > 0) this.options.onPlaybackActiveChange?.(active);
    }
  }

  private reportError(label: string, error: unknown) {
    const isBlocked = error instanceof Error && error.name === "NotAllowedError";
    const detail = isBlocked ? "请在主窗口重新开启中文播报" : error instanceof Error ? error.message : "";
    if (this.options.onError) {
      this.options.onError(detail ? `${label}（${detail}）` : label);
    } else {
      console.warn(label, error);
    }
  }

  private prepareVolume(player: HTMLAudioElement) {
    this.applyVolume(player);
    const Context = window.AudioContext ?? window.webkitAudioContext;
    if (!Context || (!this.volumeContext && this.volume <= 1)) return;

    try {
      const context = this.volumeContext ??= new Context();
      if (context.state === "running") {
        this.connectVolume(player, context);
      } else if (navigator.userActivation?.isActive || this.volumeNodes) {
        void context.resume().then(() => this.connectVolume(player, context), () => undefined);
      }
    } catch {
      this.releaseVolumeContext();
    }
  }

  private connectVolume(player: HTMLAudioElement, context: AudioContext) {
    // Connecting early would mute native playback while autoplay keeps the context suspended.
    if (this.volumeNodes || this.player !== player || this.volumeContext !== context || context.state !== "running") return;
    try {
      const gain = context.createGain();
      const compressor = context.createDynamicsCompressor();
      compressor.knee.value = 0;
      compressor.ratio.value = 20;
      compressor.attack.value = 0;
      compressor.release.value = 0.08;
      gain.connect(compressor);
      compressor.connect(context.destination);
      context.createMediaElementSource(player).connect(gain);
      this.volumeNodes = { gain, compressor };
      this.applyVolume(player);
    } catch {
      this.releaseVolumeContext();
    }
  }

  private applyVolume(player: HTMLAudioElement) {
    if (this.volumeNodes) {
      this.volumeNodes.gain.gain.value = this.volume;
      this.volumeNodes.compressor.threshold.value = this.volume > 1 ? -3 : 0;
      player.volume = 1;
    } else {
      player.volume = Math.min(this.volume, 1);
    }
  }

  private releaseVolumeContext() {
    const context = this.volumeContext;
    this.volumeContext = null;
    this.volumeNodes = null;
    if (context && context.state !== "closed") void context.close().catch(() => undefined);
  }

  private async playAudioSource(audio: SpeechAudio, signal: AbortSignal) {
    const player = this.player ??= new Audio();
    this.prepareVolume(player);
    const stream = "getReader" in audio ? { audio, source: new MediaSource() } : null;
    const url = URL.createObjectURL(stream?.source ?? (audio as Blob));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const done = new Promise<void>((resolve, reject) => {
        let playing = false;
        const watchForEnd = () => {
          if (!playing || signal.aborted || (stream && stream.source.readyState !== "ended")) return;
          clearTimeout(timeout);
          const remaining = Number.isFinite(player.duration) ? Math.max(0, player.duration - player.currentTime) : 30;
          timeout = setTimeout(() => reject(new Error("中文音频播放未正常结束")),
            Math.min(remaining * 1_000 + 3_000, 120_000));
        };
        timeout = setTimeout(() => reject(new Error("中文音频播放启动超时")), PLAYBACK_START_TIMEOUT_MS);
        player.onended = () => resolve();
        player.onerror = () => reject(new Error("无法解码音频"));
        player.src = url;
        if (stream) {
          void appendMp3(stream.source, stream.audio, signal).then(watchForEnd, reject);
        }
        void player.play().then(() => {
          clearTimeout(timeout);
          if (!signal.aborted && player.src === url) {
            playing = true;
            this.setPlaybackActive(true);
            watchForEnd();
          }
        }, reject);
      });
      await waitForAbort(done, signal);
    } finally {
      clearTimeout(timeout);
      if (player.src === url) {
        player.onended = null;
        player.onerror = null;
        player.pause();
        player.removeAttribute("src");
      }
      URL.revokeObjectURL(url);
    }
  }
}

async function appendMp3(source: MediaSource, audio: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = audio.getReader();
  try {
    if (source.readyState !== "open") await waitForMediaEvent(source, "sourceopen", signal);
    const buffer = source.addSourceBuffer(STREAM_MIME);
    while (true) {
      const { value, done } = await waitForAbort(reader.read(), signal, PLAYBACK_START_TIMEOUT_MS);
      if (done) break;
      buffer.appendBuffer(new Uint8Array(value));
      await waitForMediaEvent(buffer, "updateend", signal);
    }
    if (source.readyState === "open") source.endOfStream();
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function waitForMediaEvent(target: EventTarget, event: string, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      target.removeEventListener(event, ready);
      target.removeEventListener("error", failed);
      signal.removeEventListener("abort", stopped);
    };
    const ready = () => { cleanup(); resolve(); };
    const failed = () => { cleanup(); reject(new Error("无法解码音频")); };
    const stopped = () => { cleanup(); reject(signal.reason); };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("语音音频流等待超时"));
    }, PLAYBACK_START_TIMEOUT_MS);
    target.addEventListener(event, ready, { once: true });
    target.addEventListener("error", failed, { once: true });
    signal.addEventListener("abort", stopped, { once: true });
    if (signal.aborted) stopped();
  });
}

function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const abort = () => fail(signal.reason);
    const timer = timeoutMs === undefined ? undefined : setTimeout(
      () => fail(new Error("语音音频流等待超时")), timeoutMs,
    );
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void promise.then((value) => { cleanup(); resolve(value); }, fail);
  });
}
