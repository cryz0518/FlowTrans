import { afterEach, describe, expect, it, vi } from "vitest";

import { TtsPlaybackQueue } from "./ttsPlaybackQueue";
import type { TtsAudioResult } from "./ttsClient";

function makeAudioResult(label: string): TtsAudioResult {
  return {
    audio: new Blob([label], { type: "audio/mpeg" }),
    mimeType: "audio/mpeg",
    format: "mp3",
    sampleRate: 24000,
  };
}

function mockMediaPlayer() {
  const player = {
    src: "",
    duration: 0.1,
    onended: null as (() => void) | null,
    onerror: null as (() => void) | null,
    play: vi.fn(async () => undefined),
    pause: vi.fn(),
    removeAttribute: vi.fn(() => { player.src = ""; }),
  };
  const audio = vi.fn(function AudioPlayer() { return player; });
  const revokeObjectURL = vi.fn();
  class ObjectUrl extends URL {
    static createObjectURL = () => "blob:tts";
    static revokeObjectURL = revokeObjectURL;
  }
  vi.stubGlobal("Audio", audio);
  vi.stubGlobal("URL", ObjectUrl);
  return { player, audio, revokeObjectURL };
}

describe("TtsPlaybackQueue", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("plays final subtitles in enqueue order", async () => {
    const played: string[] = [];
    const synthesizeTts = vi.fn(async (text: string) => makeAudioResult(text));
    const playAudio = vi.fn(async (audio: Blob) => {
      played.push(audio.type);
    });
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio });

    queue.enqueue("event-1", "first subtitle");
    queue.enqueue("event-2", "second subtitle");
    await queue.drainForTest();

    expect(synthesizeTts.mock.calls.map(([text]) => text)).toEqual(["first subtitle", "second subtitle"]);
    expect(playAudio).toHaveBeenCalledTimes(2);
    expect(played).toEqual(["audio/mpeg", "audio/mpeg"]);
  });

  it("does not enqueue the same event twice", async () => {
    const synthesizeTts = vi.fn(async (text: string) => makeAudioResult(text));
    const queue = new TtsPlaybackQueue({
      synthesizeTts,
      playAudio: vi.fn(async () => undefined),
    });

    queue.enqueue("event-1", "first subtitle");
    queue.enqueue("event-1", "first subtitle");
    await queue.drainForTest();

    expect(synthesizeTts).toHaveBeenCalledOnce();
  });

  it("continues playback after synthesis fails", async () => {
    const onError = vi.fn();
    const synthesizeTts = vi
      .fn()
      .mockRejectedValueOnce(new Error("TTS failed"))
      .mockResolvedValueOnce(makeAudioResult("second subtitle"));
    const playAudio = vi.fn(async () => undefined);
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio, onError });

    queue.enqueue("event-1", "first subtitle");
    queue.enqueue("event-2", "second subtitle");
    await queue.drainForTest();

    expect(synthesizeTts).toHaveBeenCalledTimes(2);
    expect(playAudio).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("TTS failed"));
  });

  it("preloads the next subtitle while the current audio is playing", async () => {
    const playbackControl: { release: (() => void) | null } = { release: null };
    const synthesizeTts = vi.fn(async (text: string) => makeAudioResult(text));
    const playAudio = vi.fn(
      () => {
        if (playAudio.mock.calls.length > 1) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          playbackControl.release = resolve;
        });
      },
    );
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio });

    queue.enqueue("event-1", "first subtitle");
    queue.enqueue("event-2", "second subtitle");
    await vi.waitFor(() => expect(playAudio).toHaveBeenCalledOnce());

    expect(synthesizeTts).toHaveBeenCalledTimes(2);
    expect(synthesizeTts).toHaveBeenNthCalledWith(2, "second subtitle", expect.objectContaining({ signal: expect.any(AbortSignal) }));

    const release = playbackControl.release;
    if (release === null) {
      throw new Error("Playback did not start");
    }
    release();
    await queue.drainForTest();
  });

  it("reports playback activity while audio is playing", async () => {
    const playbackControl: { release: (() => void) | null } = { release: null };
    let finishSynthesis!: (audio: TtsAudioResult) => void;
    const synthesis = new Promise<TtsAudioResult>((resolve) => {
      finishSynthesis = resolve;
    });
    const onPlaybackActiveChange = vi.fn();
    const playAudio = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          playbackControl.release = resolve;
        }),
    );
    const queue = new TtsPlaybackQueue({
      synthesizeTts: vi.fn(() => synthesis),
      playAudio,
      onPlaybackActiveChange,
    });

    queue.enqueue("event-1", "first subtitle");
    expect(onPlaybackActiveChange).not.toHaveBeenCalled();
    finishSynthesis(makeAudioResult("first subtitle"));
    await vi.waitFor(() => expect(onPlaybackActiveChange).toHaveBeenCalledWith(true));
    await vi.waitFor(() => expect(playAudio).toHaveBeenCalledOnce());

    const release = playbackControl.release;
    if (release === null) {
      throw new Error("Playback did not start");
    }
    release();
    await queue.drainForTest();

    expect(onPlaybackActiveChange).toHaveBeenLastCalledWith(false);
  });

  it("clears pending subtitles", async () => {
    const playbackControl: { release: (() => void) | null } = { release: null };
    const synthesizeTts = vi.fn(async (text: string) => makeAudioResult(text));
    const playAudio = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          playbackControl.release = resolve;
        }),
    );
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio });

    queue.enqueue("event-1", "first subtitle");
    queue.enqueue("event-2", "second subtitle");
    await vi.waitFor(() => expect(playAudio).toHaveBeenCalledOnce());
    queue.clear();
    const release = playbackControl.release;
    if (release === null) {
      throw new Error("Playback did not start");
    }
    release();
    await queue.drainForTest();

    expect(synthesizeTts).toHaveBeenCalledTimes(2);
    expect(playAudio).toHaveBeenCalledOnce();
  });

  it("limits requests in flight and discards older unsynthesized subtitles when overloaded", async () => {
    const requests = new Map<string, (result: TtsAudioResult) => void>();
    const synthesizeTts = vi.fn((text: string) => new Promise<TtsAudioResult>((resolve) => requests.set(text, resolve)));
    const playAudio = vi.fn(async () => undefined);
    const onError = vi.fn();
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio, onError });
    for (const number of [1, 2, 3, 4, 5, 6]) {
      queue.enqueue(`event-${number}`, `subtitle-${number}`);
    }
    expect([...requests.keys()]).toEqual(["subtitle-1", "subtitle-2"]);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("积压"));

    requests.get("subtitle-1")?.(makeAudioResult("first"));
    await vi.waitFor(() => expect(requests.has("subtitle-5")).toBe(true));
    requests.get("subtitle-2")?.(makeAudioResult("second"));
    await vi.waitFor(() => expect(requests.has("subtitle-6")).toBe(true));
    requests.get("subtitle-5")?.(makeAudioResult("fifth"));
    requests.get("subtitle-6")?.(makeAudioResult("sixth"));
    await queue.drainForTest();

    expect([...requests.keys()]).toEqual(["subtitle-1", "subtitle-2", "subtitle-5", "subtitle-6"]);
    expect(playAudio).toHaveBeenCalledTimes(4);
  });

  it("moves past a timed-out request even when the request ignores abort", async () => {
    vi.useFakeTimers();
    const synthesizeTts = vi.fn((text: string, _options?: { signal?: AbortSignal }) =>
      text === "stalled" ? new Promise<TtsAudioResult>(() => undefined) : Promise.resolve(makeAudioResult(text)),
    );
    const playAudio = vi.fn(async () => undefined);
    const onError = vi.fn();
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio, onError });
    queue.enqueue("event-1", "stalled");
    queue.enqueue("event-2", "ready");

    await vi.advanceTimersByTimeAsync(10_000);
    await queue.drainForTest();

    expect(synthesizeTts.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("超时"));
    expect(playAudio).toHaveBeenCalledOnce();
  });

  it("aborts playback and prefetch immediately on clear, then accepts new audio", async () => {
    const synthesizeTts = vi.fn((text: string, _options?: { signal?: AbortSignal }) =>
      text === "prefetch" ? new Promise<TtsAudioResult>(() => undefined) : Promise.resolve(makeAudioResult(text)),
    );
    const playAudio = vi.fn((_audio: Blob, _signal: AbortSignal) => new Promise<void>(() => undefined));
    const onPlaybackActiveChange = vi.fn();
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio, onPlaybackActiveChange });
    queue.enqueue("event-1", "playing");
    queue.enqueue("event-2", "prefetch");
    await vi.waitFor(() => expect(playAudio).toHaveBeenCalledOnce());

    queue.clear();
    expect(playAudio.mock.calls[0][1].aborted).toBe(true);
    expect(synthesizeTts.mock.calls[1][1]?.signal?.aborted).toBe(true);
    expect(onPlaybackActiveChange).toHaveBeenLastCalledWith(false);
    queue.enqueue("event-3", "new clip");
    await vi.waitFor(() => expect(playAudio).toHaveBeenCalledTimes(2));
    queue.clear();
  });

  it("primes one player during a user gesture and reuses it for audio", async () => {
    const { player, audio, revokeObjectURL } = mockMediaPlayer();
    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    const queue = new TtsPlaybackQueue({ synthesizeTts: async () => makeAudioResult("spoken") });

    queue.unlock();
    expect(player.play).toHaveBeenCalledOnce();
    expect(player.src).toMatch(/^data:audio\/wav/);
    queue.enqueue("event-1", "spoken");
    await vi.waitFor(() => expect(player.play).toHaveBeenCalledTimes(2));
    expect(audio).toHaveBeenCalledOnce();
    expect(player.src).toBe("blob:tts");
    player.onended?.();
    await queue.drainForTest();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:tts");
  });

  it("releases playback activity if the player starts but never ends", async () => {
    vi.useFakeTimers();
    const { player } = mockMediaPlayer();
    const onPlaybackActiveChange = vi.fn();
    const onError = vi.fn();
    const queue = new TtsPlaybackQueue({
      synthesizeTts: async () => makeAudioResult("spoken"),
      onError,
      onPlaybackActiveChange,
    });
    queue.enqueue("event-1", "spoken");

    await vi.advanceTimersByTimeAsync(3_100);
    await queue.drainForTest();

    expect(player.pause).toHaveBeenCalledOnce();
    expect(onPlaybackActiveChange.mock.calls).toEqual([[true], [false]]);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("未正常结束"));
  });
});
