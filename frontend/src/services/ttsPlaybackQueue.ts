import { synthesizeTts as defaultSynthesizeTts } from "./ttsClient";
import type { TtsAudioResult } from "./ttsClient";

const PREFETCH_LIMIT = 2;
const QUEUE_LIMIT = 4;
const SYNTHESIS_TIMEOUT_MS = 10_000;
const PLAYBACK_START_TIMEOUT_MS = 3_000;
const SILENT_AUDIO = "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==";

type Synthesis = { audio: Blob } | { error: unknown };
type TtsPlaybackQueueItem = { text: string; sessionId?: string; synthesis?: Promise<Synthesis> };

type TtsPlaybackQueueOptions = {
  synthesizeTts?: typeof defaultSynthesizeTts;
  playAudio?: (audio: Blob, signal: AbortSignal) => Promise<void>;
  onPlaybackActiveChange?: (active: boolean) => void;
  onError?: (message: string) => void;
};

export class TtsPlaybackQueue {
  private readonly synthesizeTts: typeof defaultSynthesizeTts;
  private readonly queuedEventIds = new Set<string>();
  private readonly queue: TtsPlaybackQueueItem[] = [];
  private run = new AbortController();
  private processing: Promise<void> | null = null;
  private player: HTMLAudioElement | null = null;
  private volume = 1;
  private volumeContext: AudioContext | null = null;
  private volumeNodes: { gain: GainNode; compressor: DynamicsCompressorNode } | null = null;
  private playbackActive = false;
  private unlocked = false;

  constructor(private readonly options: TtsPlaybackQueueOptions = {}) {
    this.synthesizeTts = options.synthesizeTts ?? defaultSynthesizeTts;
  }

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
    this.processing ??= this.processQueue(this.run.signal);
  }

  clear() {
    this.run.abort();
    this.run = new AbortController();
    this.queue.length = 0;
    this.queuedEventIds.clear();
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
      item.synthesis ??= this.synthesize(item, signal);
    }
  }

  private async synthesize(item: TtsPlaybackQueueItem, signal: AbortSignal): Promise<Synthesis> {
    const request = new AbortController();
    const abort = () => request.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => request.abort(new Error("中文语音合成超时")), SYNTHESIS_TIMEOUT_MS);
    try {
      const result: TtsAudioResult = await waitForAbort(
        this.synthesizeTts(item.text, { sessionId: item.sessionId, signal: request.signal }),
        request.signal,
      );
      return { audio: result.audio };
    } catch (error) {
      return { error };
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
  }

  private async processQueue(signal: AbortSignal) {
    try {
      while (!signal.aborted && this.queue.length > 0) {
        const item = this.queue[0];
        const result = await (item.synthesis ??= this.synthesize(item, signal));
        if (signal.aborted) return;
        if ("audio" in result) {
          try {
            if (this.options.playAudio) {
              this.setPlaybackActive(true);
              await waitForAbort(this.options.playAudio(result.audio, signal), signal);
            } else {
              await this.playBlobAudio(result.audio, signal);
            }
          } catch (error) {
            if (!signal.aborted) this.reportError("中文音频播放失败", error);
          } finally {
            if (!signal.aborted) this.setPlaybackActive(false);
          }
        } else {
          this.reportError("中文语音合成失败", result.error);
        }
        if (signal.aborted) return;
        this.queue.shift();
        this.prefetch(signal);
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

  private async playBlobAudio(audio: Blob, signal: AbortSignal) {
    const player = this.player ??= new Audio();
    this.prepareVolume(player);
    const url = URL.createObjectURL(audio);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const done = new Promise<void>((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("中文音频播放启动超时")), PLAYBACK_START_TIMEOUT_MS);
        player.onended = () => resolve();
        player.onerror = () => reject(new Error("无法解码音频"));
        player.src = url;
        void player.play().then(() => {
          clearTimeout(timeout);
          if (!signal.aborted && player.src === url) {
            this.setPlaybackActive(true);
            const expectedDuration = Number.isFinite(player.duration) ? player.duration * 1_000 : 30_000;
            timeout = setTimeout(
              () => reject(new Error("中文音频播放未正常结束")),
              Math.min(expectedDuration + 3_000, 120_000),
            );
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

function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
