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
    volume: 1,
    duration: 0.1,
    currentTime: 0,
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

  it("appends the first MP3 segment before the stream finishes and then plays the next clip", async () => {
    const { player } = mockMediaPlayer();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const audio = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(audio, { headers: { "Content-Type": "audio/mpeg" } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([2]), { headers: { "Content-Type": "audio/mpeg" } }));
    vi.stubGlobal("fetch", fetchMock);

    const buffer = new EventTarget();
    const appendBuffer = vi.fn(() => queueMicrotask(() => buffer.dispatchEvent(new Event("updateend"))));
    const endOfStream = vi.fn();
    vi.stubGlobal("MediaSource", class {
      static isTypeSupported = () => true;
      readyState = "open";
      addSourceBuffer() { return Object.assign(buffer, { appendBuffer }); }
      endOfStream() { this.readyState = "ended"; endOfStream(); }
    });
    const queue = new TtsPlaybackQueue();
    queue.enqueue("event-1", "第一句");
    queue.enqueue("event-2", "第二句");
    source.enqueue(new Uint8Array([1]));

    await vi.waitFor(() => expect(appendBuffer).toHaveBeenCalledOnce());
    expect(player.play).toHaveBeenCalledOnce();
    expect(endOfStream).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    source.close();
    await vi.waitFor(() => expect(endOfStream).toHaveBeenCalledOnce());
    player.onended?.();
    await vi.waitFor(() => expect(endOfStream).toHaveBeenCalledTimes(2));
    player.onended?.();
    await queue.drainForTest();
    expect(player.play).toHaveBeenCalledTimes(2);
  });

  it("releases active streaming playback when a later MP3 append stalls", async () => {
    vi.useFakeTimers();
    const { player, revokeObjectURL } = mockMediaPlayer();
    const cancel = vi.fn();
    const audio = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.enqueue(new Uint8Array([2]));
      },
      cancel,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(audio, { headers: { "Content-Type": "audio/mpeg" } })));

    const buffer = new EventTarget();
    const removeListener = vi.spyOn(buffer, "removeEventListener");
    const appendBuffer = vi.fn().mockImplementationOnce(() => {
      queueMicrotask(() => buffer.dispatchEvent(new Event("updateend")));
    });
    vi.stubGlobal("MediaSource", class {
      static isTypeSupported = () => true;
      readyState = "open";
      addSourceBuffer() { return Object.assign(buffer, { appendBuffer }); }
    });
    const onPlaybackActiveChange = vi.fn();
    const onError = vi.fn();
    const queue = new TtsPlaybackQueue({ onPlaybackActiveChange, onError });
    queue.enqueue("event-1", "正在播报的字幕");

    await vi.advanceTimersByTimeAsync(0);
    expect(appendBuffer).toHaveBeenCalledTimes(2);
    expect(onPlaybackActiveChange.mock.calls).toEqual([[true]]);

    await vi.advanceTimersByTimeAsync(3_000);
    await queue.drainForTest();

    expect(onPlaybackActiveChange.mock.calls).toEqual([[true], [false]]);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("语音音频流等待超时"));
    expect(removeListener).toHaveBeenCalledWith("updateend", expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith("error", expect.any(Function));
    expect(cancel).toHaveBeenCalledOnce();
    expect(player.pause).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:tts");
    expect(vi.getTimerCount()).toBe(0);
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

  it("skips stalled older audio as soon as a newer clip is available", async () => {
    vi.useFakeTimers();
    const synthesizeTts = vi.fn((text: string, _options?: { signal?: AbortSignal }) =>
      text === "stalled" ? new Promise<TtsAudioResult>(() => undefined) : Promise.resolve(makeAudioResult(text)),
    );
    const playAudio = vi.fn(async () => undefined);
    const onError = vi.fn();
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio, onError });
    queue.enqueue("event-1", "stalled");
    await vi.advanceTimersByTimeAsync(50);
    queue.enqueue("event-2", "ready");

    await vi.advanceTimersByTimeAsync(400);
    await queue.drainForTest();

    expect(synthesizeTts.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("等待过久"));
    expect(playAudio).toHaveBeenCalledOnce();
  });

  it("allows an isolated slow request to finish within the original timeout", async () => {
    vi.useFakeTimers();
    let complete!: (result: TtsAudioResult) => void;
    const synthesizeTts = vi.fn(() => new Promise<TtsAudioResult>((resolve) => { complete = resolve; }));
    const playAudio = vi.fn(async () => undefined);
    const queue = new TtsPlaybackQueue({ synthesizeTts, playAudio });
    queue.enqueue("event-1", "slow");

    await vi.advanceTimersByTimeAsync(2_000);
    complete(makeAudioResult("only clip"));
    await queue.drainForTest();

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

  it("uses native volume when Web Audio is unavailable and leaves system audio active while muted", async () => {
    const { player } = mockMediaPlayer();
    vi.stubGlobal("AudioContext", undefined);
    vi.stubGlobal("webkitAudioContext", undefined);
    const onPlaybackActiveChange = vi.fn();
    const queue = new TtsPlaybackQueue({ synthesizeTts: async () => makeAudioResult("spoken"), onPlaybackActiveChange });
    queue.setVolume(40);
    queue.enqueue("event-1", "spoken");
    await vi.waitFor(() => expect(onPlaybackActiveChange).toHaveBeenCalledWith(true));
    expect(player.volume).toBe(0.4);

    queue.setVolume(140);
    expect(player.volume).toBe(1);
    queue.setVolume(-5);
    expect(player.volume).toBe(0);
    expect(onPlaybackActiveChange).toHaveBeenLastCalledWith(false);
    queue.setVolume(50);
    expect(player.volume).toBe(0.5);
    expect(onPlaybackActiveChange).toHaveBeenLastCalledWith(true);

    player.onended?.();
    await queue.drainForTest();
  });

  it("resumes one gain and compressor chain, updates live, and releases it on dispose", async () => {
    const { player } = mockMediaPlayer();
    const gain = { gain: { value: 1 }, connect: vi.fn() };
    const compressor = {
      threshold: { value: -24 },
      knee: { value: 30 },
      ratio: { value: 12 },
      attack: { value: 0.003 },
      release: { value: 0.25 },
      connect: vi.fn(),
    };
    const source = { connect: vi.fn() };
    const context = {
      state: "suspended" as AudioContextState,
      destination: {},
      createGain: vi.fn(() => gain),
      createDynamicsCompressor: vi.fn(() => compressor),
      createMediaElementSource: vi.fn(() => source),
      resume: vi.fn(async () => { context.state = "running"; }),
      close: vi.fn(async () => { context.state = "closed"; }),
    };
    vi.stubGlobal("AudioContext", vi.fn(function Context() { return context; }));
    vi.stubGlobal("navigator", { userActivation: { isActive: false } });
    const queue = new TtsPlaybackQueue({ synthesizeTts: async () => makeAudioResult("spoken") });
    queue.setVolume(150);
    queue.enqueue("event-1", "spoken");
    await vi.waitFor(() => expect(player.play).toHaveBeenCalledOnce());
    expect(context.createMediaElementSource).not.toHaveBeenCalled();
    expect(player.volume).toBe(1);

    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    queue.unlock();
    await vi.waitFor(() => expect(gain.gain.value).toBe(1.5));
    expect(context.resume).toHaveBeenCalledOnce();
    expect(context.createMediaElementSource).toHaveBeenCalledWith(player);
    expect(source.connect).toHaveBeenCalledWith(gain);
    expect(gain.connect).toHaveBeenCalledWith(compressor);
    expect(compressor.connect).toHaveBeenCalledWith(context.destination);
    expect(compressor.threshold.value).toBe(-3);

    queue.setVolume(300);
    expect(gain.gain.value).toBe(2);
    queue.setVolume(100);
    expect(gain.gain.value).toBe(1);
    expect(compressor.threshold.value).toBe(0);
    expect(context.createMediaElementSource).toHaveBeenCalledOnce();
    queue.clear();
    expect(context.close).not.toHaveBeenCalled();
    queue.dispose();
    expect(context.close).toHaveBeenCalledOnce();
  });
});
