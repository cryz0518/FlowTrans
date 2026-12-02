import { synthesizeTts as defaultSynthesizeTts } from "./ttsClient";
import type { TtsAudioResult } from "./ttsClient";

type TtsPlaybackQueueItem = {
  eventId: string;
  text: string;
  audio: Promise<TtsAudioResult>;
};

type TtsPlaybackQueueOptions = {
  synthesizeTts?: typeof defaultSynthesizeTts;
  playAudio?: (audio: Blob) => Promise<void>;
  onPlaybackActiveChange?: (active: boolean) => void;
};

export class TtsPlaybackQueue {
  private readonly synthesizeTts: typeof defaultSynthesizeTts;
  private readonly playAudio: (audio: Blob) => Promise<void>;
  private readonly onPlaybackActiveChange?: (active: boolean) => void;
  private readonly queuedEventIds = new Set<string>();
  private queue: TtsPlaybackQueueItem[] = [];
  private processing: Promise<void> | null = null;

  constructor(options: TtsPlaybackQueueOptions = {}) {
    this.synthesizeTts = options.synthesizeTts ?? defaultSynthesizeTts;
    this.playAudio = options.playAudio ?? playBlobAudio;
    this.onPlaybackActiveChange = options.onPlaybackActiveChange;
  }

  enqueue(eventId: string, text: string, sessionId?: string) {
    if (!text.trim() || this.queuedEventIds.has(eventId)) {
      return;
    }

    this.queuedEventIds.add(eventId);
    const audio = sessionId ? this.synthesizeTts(text, { sessionId }) : this.synthesizeTts(text);
    this.queue.push({ eventId, text, audio });
    this.processing ??= this.processQueue();
  }

  clear() {
    this.queue = [];
    this.queuedEventIds.clear();
  }

  async drainForTest() {
    await this.processing;
  }

  private async processQueue() {
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift();
        if (!item) {
          continue;
        }

        try {
          const result = await item.audio;
          this.onPlaybackActiveChange?.(true);
          try {
            await this.playAudio(result.audio);
          } finally {
            this.onPlaybackActiveChange?.(false);
          }
        } catch (error) {
          console.warn("TTS playback skipped", error);
          continue;
        }
      }
    } finally {
      this.processing = null;
    }
  }
}

async function playBlobAudio(audio: Blob): Promise<void> {
  const url = URL.createObjectURL(audio);
  const element = new Audio(url);
  try {
    await new Promise<void>((resolve, reject) => {
      element.onended = () => resolve();
      element.onerror = () => reject(new Error("TTS audio playback failed"));
      const playResult = element.play();
      playResult.catch(reject);
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
