import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TtsPlaybackQueue } from "../services/ttsPlaybackQueue";
import type { SubtitleEvent } from "../types/events";
import { useRealtimeSession } from "./useRealtimeSession";

vi.mock("../services/ttsPlaybackQueue", () => {
  const TtsPlaybackQueue = vi.fn(() => ({
    enqueue: vi.fn(),
    clear: vi.fn(),
    setVolume: vi.fn(),
    dispose: vi.fn(),
  }));
  return { TtsPlaybackQueue };
});

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  static OPEN = 1;

  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  readyState = MockWebSocket.OPEN;
  sent: string[] = [];

  constructor() {
    MockWebSocket.instances.push(this);
  }

  send(value: string) {
    this.sent.push(value);
  }

  close() {
    this.onclose?.();
  }
}

describe("useRealtimeSession", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.mocked(TtsPlaybackQueue).mockClear();
  });

  it("updates speech volume without rebuilding the playback queue", () => {
    const { rerender, unmount } = renderHook(({ ttsVolume }) => useRealtimeSession(undefined, { ttsVolume }), {
      initialProps: { ttsVolume: 100 },
    });
    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    rerender({ ttsVolume: 160 });

    expect(TtsPlaybackQueue).toHaveBeenCalledOnce();
    expect(queue.setVolume).toHaveBeenLastCalledWith(160);
    unmount();
    expect(queue.dispose).toHaveBeenCalledOnce();
  });

  it("stores final subtitles and applies revisions", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test"));

    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    act(() => socket.onopen?.());
    act(() =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "subtitle_events",
            events: [
              {
                event_id: "a-0",
                session_id: "a",
                event_type: "final",
                source_text: "Welcome",
                translated_text: "Welcome.",
                replaces_event_id: null,
                reason: null,
              },
              {
                event_id: "a-1",
                session_id: "a",
                event_type: "revision",
                source_text: "",
                translated_text: "Welcome to FlowTrans.",
                replaces_event_id: "a-0",
                reason: "context revision",
              },
            ],
          }),
        }),
      ),
    );

    expect(result.current.connectionStatus).toBe("connected");
    expect(result.current.subtitles[0].translated_text).toBe("Welcome to FlowTrans.");
    vi.unstubAllGlobals();
  });

  it("speaks finals in source order when their revisions arrive in the same batch", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test", { ttsEnabled: true }));
    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    const final: SubtitleEvent = {
      event_id: "first",
      session_id: "meeting",
      event_type: "final",
      utterance_id: "first-utterance",
      source_text: "First sentence",
      translated_text: "",
      translation_pending: true,
      replaces_event_id: null,
      reason: null,
    };
    const receive = (...events: SubtitleEvent[]) => act(() => {
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "subtitle_events", events }) }));
    });
    const second = { ...final, event_id: "second", utterance_id: "second-utterance", source_text: "Second sentence" };
    receive({ ...second, event_type: "partial" }, final);
    expect(result.current.subtitles.map(({ event_type }) => event_type)).toEqual(["final", "partial"]);
    receive(second);
    const revision: SubtitleEvent = {
      ...final, event_id: "second-translation", event_type: "revision", replaces_event_id: "second",
      translated_text: "第二句", translation_pending: false,
    };
    receive(revision, { ...revision, event_id: "first-translation", replaces_event_id: "first", translated_text: "第一句" });
    expect(result.current.subtitles.map(({ translated_text }) => translated_text)).toEqual(["第一句", "第二句"]);
    expect(queue.enqueue.mock.calls).toEqual([["first", "第一句", "meeting"], ["second", "第二句", "meeting"]]);
    vi.unstubAllGlobals();
  });

  it("speaks the ready final immediately and only displays a late older translation", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test", { ttsEnabled: true }));
    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    const first: SubtitleEvent = {
      event_id: "first", session_id: "session", event_type: "final", source_text: "First sentence",
      translated_text: "", translation_pending: true, replaces_event_id: null, reason: null,
    };
    const receive = (...events: SubtitleEvent[]) => act(() => {
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "subtitle_events", events }) }));
    });
    receive(first, { ...first, event_id: "later", translated_text: "下一句", translation_pending: false });
    expect(queue.enqueue.mock.calls).toEqual([["later", "下一句", "session"]]);
    expect(result.current.subtitles.map(({ translated_text }) => translated_text)).toEqual(["", "下一句"]);

    receive(first, {
      ...first, event_id: "revision", event_type: "revision", replaces_event_id: "first",
      translated_text: "第一句", translation_pending: false,
    });
    expect(queue.enqueue).toHaveBeenCalledOnce();
    expect(result.current.subtitles.map(({ translated_text }) => translated_text)).toEqual(["第一句", "下一句"]);
    vi.unstubAllGlobals();
  });

  it("speaks consecutive confirmed segments once and removes a withdrawn draft", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test", { ttsEnabled: true }));
    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    const first: SubtitleEvent = {
      session_id: "session", event_id: "first", event_type: "final", utterance_id: "asr:first",
      source_text: "Let's begin.", translated_text: "开始吧。", replaces_event_id: null, reason: null,
    };
    const next = { ...first, event_id: "part-1", utterance_id: "asr:next", source_text: "We are ready,", translated_text: "我们准备好了，" };
    const after = {
      ...first, event_id: "part-2", utterance_id: "asr:next:segment:1",
      source_text: "and can start.", translated_text: "可以开始了。",
    };
    const draft: SubtitleEvent = {
      ...first, event_id: "draft", event_type: "partial", utterance_id: "asr:next:segment:2",
      source_text: "um", translated_text: "",
    };
    const receive = (...events: SubtitleEvent[]) => act(() => {
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "subtitle_events", events }) }));
    });

    receive(first);
    receive(next);
    receive(after, draft);
    expect(result.current.subtitles.slice(-1)[0]?.source_text).toBe("um");
    receive({ ...draft, event_id: "clear", source_text: "" });

    expect(queue.enqueue.mock.calls).toEqual([
      ["first", "开始吧。", "session"],
      ["part-1", "我们准备好了，", "session"],
      ["part-2", "可以开始了。", "session"],
    ]);
    expect(result.current.subtitles.map(({ event_id }) => event_id)).toEqual(["first", "part-1", "part-2"]);
    vi.unstubAllGlobals();
  });

  it("speaks a full cached final once while keeping a translated prefix out of speech", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test", { ttsEnabled: true }));
    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    const first: SubtitleEvent = {
      event_id: "first", session_id: "session", event_type: "final", source_text: "Hello.",
      translated_text: "你好。", translation_source_text: "Hello.", translation_pending: true,
      replaces_event_id: null, reason: null,
    };
    const receive = (...events: SubtitleEvent[]) => act(() => {
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "subtitle_events", events }) }));
    });
    receive({ ...first, event_type: "partial" });
    expect(queue.enqueue).not.toHaveBeenCalled();
    receive(first);
    expect(queue.enqueue.mock.calls).toEqual([["first", "你好。", "session"]]);

    const second = {
      ...first, event_id: "second", source_text: "The second sentence.", translated_text: "第二",
      translation_source_text: "The second", translation_pending: false,
    };
    receive(second, {
      ...first, event_id: "first-polished", event_type: "revision", replaces_event_id: "first",
      translated_text: "您好。", translation_pending: false,
    });
    expect(queue.enqueue).toHaveBeenCalledOnce();
    expect(result.current.subtitles[0].translated_text).toBe("您好。");

    receive({
      ...second, event_id: "second-polished", event_type: "revision", replaces_event_id: "second",
      translated_text: "第二句。", translation_source_text: second.source_text,
    });
    expect(queue.enqueue.mock.calls).toEqual([["first", "你好。", "session"], ["second", "第二句。", "session"]]);
    vi.unstubAllGlobals();
  });

  it("does not queue final subtitles when TTS playback is disabled", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test"));

    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    act(() => socket.onopen?.());
    act(() =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "subtitle_events",
            events: [
              {
                event_id: "a-partial",
                session_id: "a",
                event_type: "partial",
                source_text: "Wel",
                translated_text: "Wel",
                replaces_event_id: null,
                reason: null,
              },
              {
                event_id: "a-final",
                session_id: "a",
                event_type: "final",
                source_text: "Welcome",
                translated_text: "Welcome.",
                replaces_event_id: null,
                reason: null,
              },
              {
                event_id: "a-revision",
                session_id: "a",
                event_type: "revision",
                source_text: "",
                translated_text: "Welcome to FlowTrans.",
                replaces_event_id: "a-final",
                reason: "context revision",
              },
            ],
          }),
        }),
      ),
    );

    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    expect(queue.enqueue).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("replaces duplicate subtitle events with the same event id", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test"));

    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    act(() => socket.onopen?.());
    act(() =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "subtitle_events",
            events: [
              {
                event_id: "browser-session-asr-28",
                session_id: "browser-session",
                event_type: "final",
                source_text: "Welcome",
                translated_text: "Welcome.",
                replaces_event_id: null,
                reason: null,
              },
            ],
          }),
        }),
      ),
    );
    act(() =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "subtitle_events",
            events: [
              {
                event_id: "browser-session-asr-28",
                session_id: "browser-session",
                event_type: "final",
                source_text: "Welcome again",
                translated_text: "Welcome again.",
                replaces_event_id: null,
                reason: null,
              },
            ],
          }),
        }),
      ),
    );

    expect(result.current.subtitles).toHaveLength(1);
    expect(result.current.subtitles[0].event_id).toBe("browser-session-asr-28");
    expect(result.current.subtitles[0].translated_text).toBe("Welcome again.");
    vi.unstubAllGlobals();
  });

  it("queues final subtitles when TTS playback is enabled and clears playback on disconnect", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test", { ttsEnabled: true }));

    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    act(() => socket.onopen?.());
    act(() =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "subtitle_events",
            events: [
              {
                event_id: "a-partial",
                session_id: "a",
                event_type: "partial",
                source_text: "Wel",
                translated_text: "Wel",
                replaces_event_id: null,
                reason: null,
              },
              {
                event_id: "a-final",
                session_id: "a",
                event_type: "final",
                source_text: "Welcome",
                translated_text: "Welcome.",
                replaces_event_id: null,
                reason: null,
              },
              {
                event_id: "a-revision",
                session_id: "a",
                event_type: "revision",
                source_text: "",
                translated_text: "Welcome to FlowTrans.",
                replaces_event_id: "a-final",
                reason: "context revision",
              },
            ],
          }),
        }),
      ),
    );

    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    expect(queue.enqueue).toHaveBeenCalledOnce();
    expect(queue.enqueue).toHaveBeenCalledWith("a-final", "Welcome to FlowTrans.", "a");

    queue.clear.mockClear();
    act(() => result.current.disconnect());

    expect(queue.clear).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("queues final subtitles after TTS playback is enabled on an active connection", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result, rerender } = renderHook(
      ({ ttsEnabled }) => useRealtimeSession("ws://test", { ttsEnabled }),
      { initialProps: { ttsEnabled: false } },
    );

    act(() => result.current.connect());
    const socket = MockWebSocket.instances[0];
    act(() => socket.onopen?.());

    rerender({ ttsEnabled: true });

    act(() =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "subtitle_events",
            events: [
              {
                event_id: "a-final",
                session_id: "a",
                event_type: "final",
                source_text: "Welcome",
                translated_text: "欢迎。",
                replaces_event_id: null,
                reason: null,
              },
            ],
          }),
        }),
      ),
    );

    const queue = vi.mocked(TtsPlaybackQueue).mock.results[0].value;
    expect(queue.enqueue).toHaveBeenCalledWith("a-final", "欢迎。", "a");
    vi.unstubAllGlobals();
  });

  it("keeps acknowledgments healthy and ignores messages from a replaced socket", () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    const { result } = renderHook(() => useRealtimeSession("ws://test"));
    act(() => result.current.connect());
    const first = MockWebSocket.instances[0];
    const deliver = (message: object) => first.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
    act(() => first.onopen?.());
    act(() => deliver({ type: "audio_chunk_accepted", session_id: "a", chunk_index: 0 }));
    expect(result.current.connectionStatus).toBe("connected");

    const subtitle = {
      event_id: "first",
      session_id: "a",
      event_type: "final",
      source_text: "Previous meeting",
      translated_text: "上一次会议",
      replaces_event_id: null,
      reason: null,
    };
    act(() => deliver({ type: "subtitle_events", events: [subtitle] }));
    expect(result.current.subtitles).toEqual([subtitle]);
    act(() => deliver({ type: "error", message: "Provider unavailable" }));
    act(() => first.onclose?.());
    expect(result.current.connectionStatus).toBe("error");
    expect(result.current.connectionError).toBe("Provider unavailable");

    act(() => result.current.connect());
    act(() => {
      deliver({ type: "subtitle_events", events: [subtitle] });
      first.onclose?.();
    });
    expect(result.current.subtitles).toEqual([]);
    expect(result.current.connectionStatus).toBe("connecting");
    vi.unstubAllGlobals();
  });

  it("releases a legacy server that never acknowledges finishing", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWebSocket);
    try {
      const { result } = renderHook(() => useRealtimeSession("ws://test"));
      act(() => result.current.connect());
      await act(async () => {
        const finished = result.current.finish();
        await vi.runAllTimersAsync();
        expect(await finished).toEqual({ completed: false, subtitles: [] });
      });
      expect(result.current.connectionStatus).toBe("error");
      expect(result.current.connectionError).toContain("末尾字幕可能不完整");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("accepts a finish acknowledgement even if its optional usage is malformed", async () => {
    vi.stubGlobal("WebSocket", MockWebSocket);
    try {
      const { result } = renderHook(() => useRealtimeSession("ws://test"));
      act(() => result.current.connect());
      await act(async () => {
        const finished = result.current.finish();
        MockWebSocket.instances[0].onmessage?.(new MessageEvent("message", {
          data: JSON.stringify({
            type: "session_finished",
            usage: { total_tokens: 0, tokens_complete: 1, estimated_cost_cny: 0, cost_complete: true },
          }),
        }));
        expect(await finished).toEqual({ completed: true, subtitles: [] });
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
