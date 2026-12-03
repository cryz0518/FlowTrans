import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { generateMeetingMinutes } from "./services/meetingMinutesClient";
import { loadTranslationHistory } from "./services/translationHistory";
import type { FlowTransDesktopApi } from "./types/desktop";
import type { RealtimeMessage, SubtitleEvent } from "./types/events";

vi.mock("./services/meetingMinutesClient", () => ({
  generateMeetingMinutes: vi.fn(async () => "# 会议纪要\n\n## 要点摘要\n- 已生成"),
}));

function createDesktopApiMock(overrides: Partial<FlowTransDesktopApi> = {}): FlowTransDesktopApi {
  return {
    openFloatingWindow: vi.fn(async () => undefined),
    closeFloatingWindow: vi.fn(async () => undefined),
    sendFloatingSubtitles: vi.fn(async () => undefined),
    sendFloatingControlState: vi.fn(async () => undefined),
    sendFloatingControlCommand: vi.fn(async () => undefined),
    onFloatingSubtitles: vi.fn(() => () => undefined),
    onFloatingControlState: vi.fn(() => () => undefined),
    onFloatingControlCommand: vi.fn(() => () => undefined),
    ...overrides,
  };
}

function installAudioMocks(restrictOwnAudio?: boolean) {
  const processor = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null,
  };
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const stream = {
    getTracks: () => [{ stop: vi.fn() }],
    getAudioTracks: () => [{
      stop: vi.fn(),
      getSettings: () => ({ restrictOwnAudio, deviceId: restrictOwnAudio ? "loopbackWithoutChrome" : "loopback" }),
    }],
  };

  vi.stubGlobal(
    "AudioContext",
    class {
      sampleRate = 16000;
      createMediaStreamSource = vi.fn(() => source);
      createScriptProcessor = vi.fn(() => processor);
      destination = {};
      close = vi.fn(async () => {});
    },
  );
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn().mockResolvedValue(stream),
      getDisplayMedia: vi.fn().mockResolvedValue(stream),
    },
  });
  return processor;
}

function installRealtimeMocks() {
  const sockets: MockSocket[] = [];
  class MockSocket {
    static OPEN = 1;
    readyState = MockSocket.OPEN;
    send = vi.fn<[string], void>();
    close = vi.fn();
    onclose: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;

    constructor() {
      sockets.push(this);
    }

    receive(message: RealtimeMessage) {
      this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
    }
  }
  vi.stubGlobal("WebSocket", MockSocket);
  return sockets;
}

describe("App", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    localStorage.clear();
    delete window.flowtransDesktop;
    vi.mocked(generateMeetingMinutes).mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the interpretation workbench", () => {
    render(<App />);

    expect(screen.getByRole("heading", { name: "FlowTrans" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新建记录" })).toBeInTheDocument();
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(screen.getByRole("slider", { name: "中文播报音量" })).toHaveValue("100");
    expect(screen.queryByRole("slider", { name: "播报时系统音量" })).not.toBeInTheDocument();
  });

  it.each([true, false])("balances Windows playback and gates system PCM according to track isolation (%s)", async (isolated) => {
    const processor = installAudioMocks(isolated);
    const sockets = installRealtimeMocks();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1]))));
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = () => "blob:tts";
      static revokeObjectURL = vi.fn();
    });
    let player: HTMLMediaElement | undefined;
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
      player = this;
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const setSystemPlaybackVolume = vi.fn(async () => undefined);
    window.flowtransDesktop = createDesktopApiMock({ setSystemPlaybackVolume });
    const firstApp = render(<App />);
    await act(async () => {
      fireEvent.change(screen.getByRole("slider", { name: "中文播报音量" }), { target: { value: "150" } });
      fireEvent.change(screen.getByRole("slider", { name: "播报时系统音量" }), { target: { value: "40" } });
    });
    firstApp.unmount();

    render(<App />);
    expect(screen.getByRole("slider", { name: "中文播报音量" })).toHaveValue("150");
    expect(screen.getByRole("slider", { name: "播报时系统音量" })).toHaveValue("40");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "系统音频" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "中文语音" }));
      fireEvent.click(screen.getByRole("button", { name: "开始" }));
    });
    expect(setSystemPlaybackVolume).toHaveBeenLastCalledWith(40, false);
    const sendCapturedPcm = () => act(() => processor.onaudioprocess?.({
      inputBuffer: { numberOfChannels: 1, getChannelData: () => new Float32Array(2560) },
    } as unknown as AudioProcessingEvent));
    sendCapturedPcm();
    expect(sockets[0].send).toHaveBeenCalledTimes(1);

    await act(async () => sockets[0].receive({ type: "subtitle_events", events: [{
      session_id: "audio", event_id: "audio-1", event_type: "final", source_text: "Hello",
      translated_text: "你好", replaces_event_id: null, reason: null,
    }] }));
    expect(setSystemPlaybackVolume).toHaveBeenLastCalledWith(40, true);
    sendCapturedPcm();
    expect(sockets[0].send).toHaveBeenCalledTimes(isolated ? 2 : 1);

    await act(async () => player?.dispatchEvent(new Event("ended")));
    expect(setSystemPlaybackVolume).toHaveBeenLastCalledWith(40, false);
    sendCapturedPcm();
    expect(sockets[0].send.mock.calls.map(([data]) => JSON.parse(data).chunk_index)).toEqual(
      isolated ? [0, 1, 2] : [0, 1],
    );

    await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: "中文语音" })));
    expect(setSystemPlaybackVolume).toHaveBeenLastCalledWith(100, false);
  });

  it("opens and closes the desktop floating subtitle window", () => {
    const openFloatingWindow = vi.fn(async () => undefined);
    const closeFloatingWindow = vi.fn(async () => undefined);
    window.flowtransDesktop = createDesktopApiMock({
      openFloatingWindow,
      closeFloatingWindow,
    });
    render(<App />);

    const floatingToggle = screen.getByRole("checkbox", { name: "desktop-floating-translation" });
    fireEvent.click(floatingToggle);
    fireEvent.click(floatingToggle);

    expect(openFloatingWindow).toHaveBeenCalledOnce();
    expect(closeFloatingWindow).toHaveBeenCalledOnce();
  });

  it("unchecks the floating toggle when its window closes", () => {
    let notifyClosed: (() => void) | undefined;
    window.flowtransDesktop = createDesktopApiMock({
      onFloatingWindowClosed: (listener) => {
        notifyClosed = listener;
        return vi.fn();
      },
    });
    render(<App />);

    const floatingToggle = screen.getByRole("checkbox", { name: "desktop-floating-translation" });
    fireEvent.click(floatingToggle);
    expect(floatingToggle).toBeChecked();
    act(() => notifyClosed?.());
    expect(floatingToggle).not.toBeChecked();
  });

  it("saves recordings, reopens and renames them, and starts with empty subtitles", async () => {
    const processor = installAudioMocks();
    const sockets = installRealtimeMocks();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const firstApp = render(<App />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "开始" })));
    act(() => {
      processor.onaudioprocess?.({
        inputBuffer: { numberOfChannels: 1, getChannelData: () => new Float32Array(3200) },
      } as unknown as AudioProcessingEvent);
    });
    const { session_id } = JSON.parse(sockets[0].send.mock.calls[0][0]);
    await act(async () => {
      sockets[0].receive({ type: "subtitle_events", events: [{
        session_id, event_id: "original", event_type: "final", source_text: "Earlier meeting",
        translated_text: "上次会议", replaces_event_id: null, reason: null,
      }] });
      fireEvent.click(screen.getByRole("button", { name: "停止" }));
      sockets[0].receive({ type: "session_finished" });
    });
    expect(screen.getByText("Earlier meeting")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重命名 上次会议" }));
    fireEvent.change(screen.getByRole("textbox", { name: "记录名称" }), { target: { value: "我的会议" } });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    fireEvent.click(screen.getByRole("button", { name: "新建记录" }));
    expect(screen.queryByText("Earlier meeting")).not.toBeInTheDocument();

    firstApp.unmount();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^我的会议\s/ }));
    expect(screen.getByText("Earlier meeting")).toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "开始" })));
    expect(screen.queryByText("Earlier meeting")).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "停止" }));
      sockets[1].receive({ type: "session_finished" });
    });
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "删除 我的会议" }));
    fireEvent.click(screen.getByRole("button", { name: "删除 翻译记录" }));
    expect(screen.getByText("暂无翻译记录")).toBeInTheDocument();
    expect(localStorage.getItem("flowtrans.translationHistory.v1")).toBe("[]");
  });

  it("saves and reopens usage for an empty session without counting the Stop acknowledgement wait", async () => {
    installAudioMocks();
    const sockets = installRealtimeMocks();
    vi.spyOn(window, "confirm").mockReturnValue(false);
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const firstApp = render(<App />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "开始" })));
    now = 4_500;
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(loadTranslationHistory()).toEqual([]);

    now = 9_000;
    const usage = { total_tokens: 1234, tokens_complete: false, estimated_cost_cny: 0, cost_complete: true };
    await act(async () => sockets[0].receive({ type: "session_finished", usage }));
    expect(loadTranslationHistory()).toEqual([
      expect.objectContaining({ title: "翻译记录", durationMs: 3500, usage, subtitles: [] }),
    ]);

    firstApp.unmount();
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^翻译记录\s/ }));
    const stats = within(screen.getByLabelText("翻译记录用量"));
    expect(stats.getByText("00:03")).toBeInTheDocument();
    expect(stats.getByText("1,234（部分）")).toBeInTheDocument();
    expect(stats.getByText("¥0.00")).toBeInTheDocument();
  });

  it("archives duration once on connection loss with usage unavailable", async () => {
    installAudioMocks();
    const sockets = installRealtimeMocks();
    let now = 2_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    render(<App />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "开始" })));
    now = 8_000;
    act(() => sockets[0].onclose?.());
    act(() => sockets[0].onclose?.());

    const saved = loadTranslationHistory();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ durationMs: 6000, subtitles: [] });
    expect(saved[0].usage).toBeUndefined();
    const stats = within(screen.getByLabelText("翻译记录用量"));
    expect(stats.getByText("00:06")).toBeInTheDocument();
    expect(stats.getAllByText("—")).toHaveLength(2);
  });

  it("syncs realtime control state and handles floating window start and stop commands", async () => {
    installAudioMocks();
    const sockets = installRealtimeMocks();
    let commandListener: ((command: "start" | "stop") => void) | undefined;
    const sendFloatingControlState = vi.fn(async () => undefined);
    window.flowtransDesktop = createDesktopApiMock({
      sendFloatingControlState,
      onFloatingControlCommand: vi.fn((listener) => {
        commandListener = listener;
        return vi.fn();
      }),
    });

    render(<App />);

    expect(sendFloatingControlState).toHaveBeenLastCalledWith({ isRunning: false, ttsEnabled: false });
    await act(async () => {
      commandListener?.("start");
    });
    expect(sendFloatingControlState).toHaveBeenLastCalledWith({ isRunning: true, ttsEnabled: false });

    await act(async () => {
      commandListener?.("stop");
      sockets[0].receive({ type: "session_finished" });
    });
    expect(sendFloatingControlState).toHaveBeenLastCalledWith({ isRunning: false, ttsEnabled: false });
  });

  it("syncs Chinese voice state and handles floating window voice commands", () => {
    let commandListener: ((command: "start" | "stop" | { type: "tts"; enabled: boolean }) => void) | undefined;
    const sendFloatingControlState = vi.fn(async () => undefined);
    window.flowtransDesktop = createDesktopApiMock({
      sendFloatingControlState,
      onFloatingControlCommand: vi.fn((listener) => {
        commandListener = listener;
        return vi.fn();
      }),
    });

    render(<App />);

    expect(sendFloatingControlState).toHaveBeenLastCalledWith({ isRunning: false, ttsEnabled: false });
    act(() => {
      commandListener?.({ type: "tts", enabled: true });
    });
    expect(sendFloatingControlState).toHaveBeenLastCalledWith({ isRunning: false, ttsEnabled: true });
  });

  it("opens the meeting minutes view from the left controls", () => {
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "会议纪要" }));

    expect(screen.getByRole("heading", { name: "会议纪要" })).toBeInTheDocument();
  });

  it("returns to the translation view from the meeting minutes view", () => {
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "会议纪要" }));
    fireEvent.click(screen.getByRole("button", { name: "实时翻译" }));

    expect(screen.getByText("中文将在这里实时显示")).toBeInTheDocument();
  });

  it("asks to generate meeting minutes after stopping and switches to the minutes view", async () => {
    installAudioMocks();
    const sockets = installRealtimeMocks();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "开始" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "停止" }));
      sockets[0].receive({ type: "session_finished" });
    });

    expect(window.confirm).toHaveBeenCalledWith("是否要生成会议纪要？");
    expect(screen.getByRole("heading", { name: "会议纪要" })).toBeInTheDocument();
  });

  it("drains remaining audio and includes the final subtitle in the meeting minutes", async () => {
    const processor = installAudioMocks();
    const sockets = installRealtimeMocks();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "开始" }));
    });
    act(() => {
      processor.onaudioprocess?.({
        inputBuffer: { numberOfChannels: 1, getChannelData: () => new Float32Array(1200) },
      } as unknown as AudioProcessingEvent);
      fireEvent.click(screen.getByRole("button", { name: "停止" }));
      fireEvent.click(screen.getByRole("button", { name: "停止" }));
    });
    const socket = sockets[0];
    const sent = socket.send.mock.calls.map(([message]) => JSON.parse(message));
    expect(sent).toEqual([
      expect.objectContaining({ session_id: expect.stringMatching(/^[\da-f-]{36}$/), chunk_index: 0, payload_b64: expect.any(String) }),
      { type: "finish" },
    ]);
    expect(confirm).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
    const subtitle: SubtitleEvent = {
      event_id: "tail",
      session_id: sent[0].session_id,
      event_type: "final",
      source_text: "Last sentence",
      translated_text: "最后一句",
      replaces_event_id: null,
      reason: null,
    };
    await act(async () => {
      socket.receive({ type: "subtitle_events", events: [subtitle] });
      socket.receive({ type: "session_finished" });
    });

    expect(socket.close).toHaveBeenCalledOnce();
    expect(generateMeetingMinutes).toHaveBeenCalledWith([subtitle], { sessionId: subtitle.session_id });
    expect(screen.getByText(/已生成/)).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "历史会议纪要" })).toHaveTextContent("会议纪要");
  });

  it("uses the full English and omits an archived clause preview when generating minutes", async () => {
    const preview: SubtitleEvent = {
      event_id: "sentence", session_id: "record", event_type: "final", source_text: "I see, let's begin.",
      translated_text: "我明白了", translation_source_text: "I see,", translation_pending: false,
      replaces_event_id: null, reason: null,
    };
    localStorage.setItem("flowtrans.translationHistory.v1", JSON.stringify([{
      id: "record", title: "部分译文", createdAt: "2026-12-02T11:00:00Z", subtitles: [preview],
    }]));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^部分译文\s/ }));
    fireEvent.click(screen.getByRole("button", { name: "会议纪要" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "生成会议纪要" })));

    expect(generateMeetingMinutes).toHaveBeenCalledWith([{ ...preview, translated_text: "" }], { sessionId: "record" });
  });

  it("loads local meeting minutes history with bilingual transcript pairs", () => {
    localStorage.setItem(
      "flowtrans.meetingMinutesHistory.v1",
      JSON.stringify([
        {
          id: "history-1",
          title: "发布计划",
          createdAt: "2026-06-07T09:00:00.000Z",
          minutesMarkdown: "# 会议纪要\n\n## 会议主题\n发布计划",
          subtitles: [
            {
              eventId: "event-1",
              sourceText: "We confirmed the next plan.",
              translatedText: "我们确认了下一步计划。",
            },
          ],
        },
      ]),
    );
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "会议纪要" }));

    expect(screen.getByRole("button", { name: /^发布计划/ })).toBeInTheDocument();
    expect(screen.getByText("We confirmed the next plan.")).toBeInTheDocument();
    expect(screen.getByText("我们确认了下一步计划。")).toBeInTheDocument();
  });
});
