import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FloatingSubtitleWindow, getFloatingSegmentDurationMs } from "./FloatingSubtitleWindow";
import type { FloatingSubtitleSnapshot } from "../types/desktop";

describe("FloatingSubtitleWindow", () => {
  afterEach(() => {
    cleanup();
    delete window.flowtransDesktop;
    vi.useRealTimers();
  });

  it("renders the current bilingual subtitle", () => {
    const snapshot: FloatingSubtitleSnapshot = {
      current: { eventId: "event-1", displayKey: "event-1", sourceText: "Good morning", translatedText: "早上好" },
    };

    render(<FloatingSubtitleWindow initialSnapshot={snapshot} />);

    expect(screen.getByText("Good morning")).toBeInTheDocument();
    expect(screen.getByText("早上好")).toBeInTheDocument();
  });

  it("can switch to Chinese-only mode", () => {
    const snapshot: FloatingSubtitleSnapshot = {
      current: { eventId: "event-1", displayKey: "event-1", sourceText: "Good morning", translatedText: "早上好" },
    };

    render(<FloatingSubtitleWindow initialSnapshot={snapshot} />);
    fireEvent.click(screen.getByRole("button", { name: "只中文" }));

    expect(screen.queryByText("Good morning")).not.toBeInTheDocument();
    expect(screen.getByText("早上好")).toBeInTheDocument();
  });

  it("stacks the complete English and Chinese text for the same utterance", () => {
    const snapshot: FloatingSubtitleSnapshot = {
      current: {
        eventId: "event-1",
        displayKey: "event-1",
        sourceText: "This is a long English subtitle that should wrap softly",
        translatedText: "这是一段很长的中文字幕内容，需要像桌面歌词一样分成几行显示。",
      },
    };

    render(<FloatingSubtitleWindow initialSnapshot={snapshot} />);

    const pair = screen.getByRole("article");
    expect(pair.children[0]).toHaveTextContent(snapshot.current!.sourceText);
    expect(pair.children[1]).toHaveTextContent(snapshot.current!.translatedText);
  });

  it("advances long translated text quickly enough for realtime subtitles", () => {
    vi.useFakeTimers();
    const snapshot: FloatingSubtitleSnapshot = {
      current: {
        eventId: "event-1",
        displayKey: "event-1",
        sourceText: "",
        translatedText: "今天非常高兴，我们一起去游乐园，吃了棒棒糖，冰淇淋，过山车。",
      },
    };

    render(<FloatingSubtitleWindow initialSnapshot={snapshot} />);
    fireEvent.click(screen.getByRole("button", { name: "只中文" }));

    expect(screen.getByText("今天非常高兴，我们一起去游乐园，")).toBeInTheDocument();
    expect(screen.queryByText("吃了棒棒糖，冰淇淋，过山车。")).not.toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(900);
    });

    expect(screen.queryByText("今天非常高兴，我们一起去游乐园，")).not.toBeInTheDocument();
    expect(screen.getByText("吃了棒棒糖，冰淇淋，过山车。")).toBeInTheDocument();
  });

  it("does not jump back to the first segment when the same subtitle receives a translation revision", () => {
    vi.useFakeTimers();
    let subtitleListener: ((snapshot: FloatingSubtitleSnapshot) => void) | undefined;
    window.flowtransDesktop = {
      openFloatingWindow: vi.fn(),
      closeFloatingWindow: vi.fn(),
      sendFloatingControlState: vi.fn(),
      sendFloatingSubtitles: vi.fn(),
      onFloatingControlState: vi.fn(() => () => undefined),
      sendFloatingControlCommand: vi.fn(),
      onFloatingControlCommand: vi.fn(() => () => undefined),
      onFloatingSubtitles: vi.fn((listener) => {
        subtitleListener = listener;
        return vi.fn();
      }),
    };
    const snapshot: FloatingSubtitleSnapshot = {
      current: {
        eventId: "event-1",
        displayKey: "same-sentence",
        sourceText: "",
        translatedText: "今天非常高兴，我们一起去游乐园，吃了棒棒糖，冰淇淋，过山车。",
      },
    };

    render(<FloatingSubtitleWindow initialSnapshot={snapshot} />);
    fireEvent.click(screen.getByRole("button", { name: "只中文" }));
    act(() => {
      vi.advanceTimersByTime(900);
    });
    expect(screen.getByText("吃了棒棒糖，冰淇淋，过山车。")).toBeInTheDocument();

    act(() => {
      subtitleListener?.({
        current: {
          eventId: "event-2",
          displayKey: "same-sentence",
          sourceText: "",
          translatedText: "今天非常高兴，我们一起去游乐园，吃了棒棒糖，冰淇淋，还坐了过山车。",
        },
      });
    });

    expect(screen.queryByText("今天非常高兴，我们一起去游乐园，")).not.toBeInTheDocument();
    expect(screen.getByText("吃了棒棒糖，冰淇淋，还坐了过山车。")).toBeInTheDocument();
  });

  it("holds a translated preview through empty waits and clears it for a new session or record", () => {
    let subtitleListener: ((snapshot: FloatingSubtitleSnapshot) => void) | undefined;
    const requestFloatingState = vi.fn(async () => undefined);
    window.flowtransDesktop = {
      openFloatingWindow: vi.fn(),
      closeFloatingWindow: vi.fn(),
      sendFloatingControlState: vi.fn(),
      sendFloatingSubtitles: vi.fn(),
      onFloatingControlState: vi.fn(() => () => undefined),
      sendFloatingControlCommand: vi.fn(),
      onFloatingControlCommand: vi.fn(() => () => undefined),
      onFloatingSubtitles: vi.fn((listener) => {
        subtitleListener = listener;
        return vi.fn();
      }),
      requestFloatingState,
    };
    const prior = { eventId: "prior", displayKey: "prior", sourceText: "Old sentence", translatedText: "上一句" };
    const pending = { eventId: "next", displayKey: "next", sourceText: "New sentence", translatedText: "" };

    render(<FloatingSubtitleWindow initialSnapshot={{ sessionId: "session", current: prior }} />);
    expect(requestFloatingState).toHaveBeenCalledOnce();
    act(() => subtitleListener?.({ sessionId: "session", current: pending }));
    expect(screen.getByText("Old sentence")).toBeInTheDocument();
    expect(screen.getByText("上一句")).toBeInTheDocument();
    expect(screen.queryByText("New sentence")).not.toBeInTheDocument();

    const preview = { ...pending, sourceText: "New", translatedText: "接下来" };
    act(() => subtitleListener?.({ sessionId: "session", current: preview }));
    act(() => subtitleListener?.({ sessionId: "session", current: prior, pendingDisplayKeys: ["newer", preview.displayKey] }));
    expect(screen.getByText("New")).toBeInTheDocument();
    expect(screen.getByText("接下来")).toBeInTheDocument();
    expect(screen.queryByText("上一句")).not.toBeInTheDocument();

    act(() => subtitleListener?.({ sessionId: "session", current: { ...pending, translatedText: "下一句" } }));
    expect(screen.getByText("New sentence")).toBeInTheDocument();
    expect(screen.getByText("下一句")).toBeInTheDocument();
    act(() => subtitleListener?.({ sessionId: "another-session", current: pending }));
    expect(screen.getByText("翻译中...")).toBeInTheDocument();
    expect(screen.queryByText("下一句")).not.toBeInTheDocument();

    act(() => subtitleListener?.({ current: null }));
    expect(screen.getByText("等待字幕同步")).toBeInTheDocument();
  });

  it("shows the shared start state and sends start and stop commands", () => {
    let stateListener: ((state: { isRunning: boolean; ttsEnabled: boolean }) => void) | undefined;
    const sendFloatingControlCommand = vi.fn(async () => undefined);
    window.flowtransDesktop = {
      openFloatingWindow: vi.fn(),
      closeFloatingWindow: vi.fn(),
      sendFloatingControlState: vi.fn(),
      sendFloatingSubtitles: vi.fn(),
      onFloatingSubtitles: vi.fn(() => () => undefined),
      sendFloatingControlCommand,
      onFloatingControlCommand: vi.fn(() => () => undefined),
      onFloatingControlState: vi.fn((listener) => {
        stateListener = listener;
        return vi.fn();
      }),
    };

    render(<FloatingSubtitleWindow />);
    fireEvent.click(screen.getByRole("button", { name: "开始" }));
    expect(sendFloatingControlCommand).toHaveBeenLastCalledWith("start");

    act(() => {
      stateListener?.({ isRunning: true, ttsEnabled: false });
    });

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(sendFloatingControlCommand).toHaveBeenLastCalledWith("stop");
  });

  it("customizes font size color and window opacity", () => {
    const snapshot: FloatingSubtitleSnapshot = {
      current: { eventId: "event-1", displayKey: "event-1", sourceText: "Hello", translatedText: "你好" },
    };

    render(<FloatingSubtitleWindow initialSnapshot={snapshot} />);

    fireEvent.change(screen.getByLabelText("字号"), { target: { value: "30" } });
    fireEvent.change(screen.getByLabelText("文字颜色"), { target: { value: "#22c55e" } });
    fireEvent.change(screen.getByLabelText("透明度"), { target: { value: "70" } });

    expect(screen.getByLabelText("桌面悬浮翻译")).toHaveStyle({ opacity: "0.7" });
    expect(screen.getByText("你好").parentElement).toHaveStyle({ color: "#22c55e", fontSize: "30px" });
  });

  it("syncs Chinese voice state and sends voice toggle commands", () => {
    let stateListener: ((state: { isRunning: boolean; ttsEnabled: boolean }) => void) | undefined;
    const sendFloatingControlCommand = vi.fn(async () => undefined);
    window.flowtransDesktop = {
      openFloatingWindow: vi.fn(),
      closeFloatingWindow: vi.fn(),
      sendFloatingControlState: vi.fn(),
      sendFloatingSubtitles: vi.fn(),
      onFloatingSubtitles: vi.fn(() => () => undefined),
      sendFloatingControlCommand,
      onFloatingControlCommand: vi.fn(() => () => undefined),
      onFloatingControlState: vi.fn((listener) => {
        stateListener = listener;
        return vi.fn();
      }),
    };

    render(<FloatingSubtitleWindow />);
    act(() => {
      stateListener?.({ isRunning: false, ttsEnabled: true });
    });

    const voiceToggle = screen.getByRole("checkbox", { name: "中文播报" });
    expect(voiceToggle).toBeChecked();

    fireEvent.click(voiceToggle);
    expect(sendFloatingControlCommand).toHaveBeenLastCalledWith({ type: "tts", enabled: false });
  });
});

describe("getFloatingSegmentDurationMs", () => {
  it("keeps staged subtitle timing below realtime-hostile waits", () => {
    expect(getFloatingSegmentDurationMs("今天非常高兴，我们一起去游乐园，")).toBeLessThanOrEqual(1200);
    expect(getFloatingSegmentDurationMs("好")).toBeGreaterThanOrEqual(650);
  });
});
