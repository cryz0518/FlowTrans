import { useCallback, useEffect, useRef, useState } from "react";

import { ControlPanel } from "./components/ControlPanel";
import { MeetingMinutesPanel } from "./components/MeetingMinutesPanel";
import { StatusBar } from "./components/StatusBar";
import { SubtitlePanel } from "./components/SubtitlePanel";
import { useAudioCapture } from "./hooks/useAudioCapture";
import { useRealtimeSession } from "./hooks/useRealtimeSession";
import { shouldSendCapturedAudio } from "./services/audioSendGate";
import { toFloatingSubtitleSnapshot } from "./services/floatingSubtitles";
import { downloadMeetingMinutes } from "./services/meetingMinutes";
import { generateMeetingMinutes as generateMeetingMinutesWithAi } from "./services/meetingMinutesClient";
import {
  createMeetingMinutesHistoryRecord,
  deleteMeetingMinutesHistoryRecord,
  loadMeetingMinutesHistory,
  saveMeetingMinutesHistoryRecord,
  type MeetingMinutesHistoryRecord,
} from "./services/meetingMinutesHistory";
import "./types/desktop";
import type { InputSource, SubtitleEvent } from "./types/events";

type ActiveView = "subtitles" | "minutes";
type MeetingMinutesStatus = "idle" | "generating" | "ready";

export function App() {
  const [inputSource, setInputSource] = useState<InputSource>("microphone");
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [floatingEnabled, setFloatingEnabled] = useState(false);
  const [runningRequested, setRunningRequested] = useState(false);
  const [activeView, setActiveView] = useState<ActiveView>("subtitles");
  const [meetingMinutesStatus, setMeetingMinutesStatus] = useState<MeetingMinutesStatus>("idle");
  const [meetingMinutesProgress, setMeetingMinutesProgress] = useState(0);
  const [meetingMinutesContent, setMeetingMinutesContent] = useState("");
  const [meetingMinutesHistory, setMeetingMinutesHistory] = useState<MeetingMinutesHistoryRecord[]>(() =>
    loadMeetingMinutesHistory(),
  );
  const [selectedMeetingMinutesHistoryId, setSelectedMeetingMinutesHistoryId] = useState<string | null>(
    () => loadMeetingMinutesHistory()[0]?.id ?? null,
  );
  const activeSessionIdRef = useRef<string | null>(null);
  const latestSessionIdRef = useRef<string | undefined>();
  const stoppingRef = useRef(false);
  const ttsPlaybackActiveRef = useRef(false);
  const session = useRealtimeSession(undefined, { ttsEnabled });
  const capture = useAudioCapture();
  const isRunning = runningRequested;
  ttsPlaybackActiveRef.current = session.ttsPlaybackActive;
  const desktopControlsAvailable = window.flowtransDesktop !== undefined;

  const setFloatingWindowEnabled = async (enabled: boolean) => {
    setFloatingEnabled(enabled);
    if (enabled) {
      await window.flowtransDesktop?.openFloatingWindow();
    } else {
      await window.flowtransDesktop?.closeFloatingWindow();
    }
  };

  useEffect(() => {
    if (desktopControlsAvailable) {
      void window.flowtransDesktop?.sendFloatingSubtitles(toFloatingSubtitleSnapshot(session.subtitles));
    }
  }, [desktopControlsAvailable, session.subtitles]);

  useEffect(() => {
    if (desktopControlsAvailable) {
      void window.flowtransDesktop?.sendFloatingControlState({ isRunning, ttsEnabled });
    }
  }, [desktopControlsAvailable, isRunning, ttsEnabled]);

  useEffect(() => {
    if (session.connectionClosed && activeSessionIdRef.current && !stoppingRef.current) {
      activeSessionIdRef.current = null;
      capture.stop();
      setRunningRequested(false);
    }
  }, [capture, session.connectionClosed]);

  const start = useCallback(async () => {
    if (activeSessionIdRef.current) return;
    const sessionId = crypto.randomUUID();
    activeSessionIdRef.current = sessionId;
    latestSessionIdRef.current = sessionId;
    let chunkIndex = 0;
    setRunningRequested(true);
    session.connect();
    const started = await capture.start(inputSource, (audio) => {
      if (activeSessionIdRef.current !== sessionId || !shouldSendCapturedAudio(inputSource, ttsPlaybackActiveRef.current)) {
        return;
      }

      session.sendChunk({
        session_id: sessionId,
        chunk_index: chunkIndex,
        captured_at_ms: Date.now(),
        input_source: inputSource,
        mime_type: audio.mimeType,
        payload_b64: audio.payloadB64,
      });
      chunkIndex += 1;
    });
    if (!started && activeSessionIdRef.current === sessionId && !stoppingRef.current) {
      activeSessionIdRef.current = null;
      setRunningRequested(false);
      session.disconnect();
    }
  }, [capture, inputSource, session]);

  const generateMeetingMinutes = useCallback(async (subtitles: SubtitleEvent[], sessionId?: string) => {
    setActiveView("minutes");
    setMeetingMinutesStatus("generating");
    setMeetingMinutesProgress(35);
    setSelectedMeetingMinutesHistoryId(null);

    try {
      const markdown = await generateMeetingMinutesWithAi(subtitles, { sessionId });
      const record = createMeetingMinutesHistoryRecord({ markdown, subtitles });
      const nextHistory = saveMeetingMinutesHistoryRecord(record);
      setMeetingMinutesHistory(nextHistory);
      setSelectedMeetingMinutesHistoryId(record.id);
      setMeetingMinutesContent(markdown);
    } catch (error) {
      setMeetingMinutesContent(
        [
          "# 会议纪要生成失败",
          "",
          error instanceof Error ? error.message : "Meeting minutes generation failed",
        ].join("\n"),
      );
    }
    setMeetingMinutesProgress(100);
    setMeetingMinutesStatus("ready");
  }, []);

  const saveMeetingMinutes = useCallback(() => {
    if (meetingMinutesContent) {
      downloadMeetingMinutes(meetingMinutesContent);
    }
  }, [meetingMinutesContent]);

  const selectMeetingMinutesHistory = useCallback(
    (id: string) => {
      const record = meetingMinutesHistory.find((item) => item.id === id);
      if (!record) {
        return;
      }

      setSelectedMeetingMinutesHistoryId(id);
      setMeetingMinutesContent(record.minutesMarkdown);
      setMeetingMinutesProgress(100);
      setMeetingMinutesStatus("ready");
    },
    [meetingMinutesHistory],
  );

  const deleteMeetingMinutesHistory = useCallback(
    (id: string) => {
      const nextHistory = deleteMeetingMinutesHistoryRecord(id);
      setMeetingMinutesHistory(nextHistory);

      if (selectedMeetingMinutesHistoryId === id) {
        const nextRecord = nextHistory[0] ?? null;
        setSelectedMeetingMinutesHistoryId(nextRecord?.id ?? null);
        setMeetingMinutesContent(nextRecord?.minutesMarkdown ?? "");
        setMeetingMinutesStatus(nextRecord ? "ready" : "idle");
        setMeetingMinutesProgress(nextRecord ? 100 : 0);
      }
    },
    [selectedMeetingMinutesHistoryId],
  );

  const stop = useCallback(async (options: { askMeetingMinutes?: boolean } = {}) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || stoppingRef.current) return;
    stoppingRef.current = true;
    capture.stop({ flush: true });
    const { completed, subtitles } = await session.finish();
    activeSessionIdRef.current = null;
    stoppingRef.current = false;
    setRunningRequested(false);

    const prompt = completed ? "是否要生成会议纪要？" : "末尾字幕可能不完整。是否用已收到的字幕生成会议纪要？";
    if (options.askMeetingMinutes !== false && window.confirm(prompt)) {
      void generateMeetingMinutes(subtitles, sessionId);
    }
  }, [capture, generateMeetingMinutes, session]);

  useEffect(() => {
    if (!desktopControlsAvailable) {
      return undefined;
    }

    return window.flowtransDesktop?.onFloatingControlCommand((command) => {
      if (command === "start") {
        void start();
      } else if (command === "stop") {
        void stop({ askMeetingMinutes: false });
      } else if (command.type === "tts") {
        setTtsEnabled(command.enabled);
      }
    });
  }, [desktopControlsAvailable, start, stop]);

  return (
    <main className="app-shell">
      <header className="app-header">
        <div>
          <h1>FlowTrans</h1>
          <p>AI 实时同声传译助手</p>
        </div>
      </header>
      <StatusBar
        status={capture.captureStatus === "error" ? "error" : session.connectionStatus}
        detail={capture.captureError ?? session.connectionError ?? undefined}
      />
      <div className="workbench">
        <ControlPanel
          inputSource={inputSource}
          isConnected={isRunning}
          ttsEnabled={ttsEnabled}
          floatingEnabled={floatingEnabled}
          desktopControlsAvailable={desktopControlsAvailable}
          onSourceChange={setInputSource}
          onTtsChange={setTtsEnabled}
          onFloatingChange={setFloatingWindowEnabled}
          onTranslationOpen={() => setActiveView("subtitles")}
          onMeetingMinutesOpen={() => setActiveView("minutes")}
          onStart={start}
          onStop={stop}
        />
        {activeView === "minutes" ? (
          <MeetingMinutesPanel
            status={meetingMinutesStatus}
            progress={meetingMinutesProgress}
            content={meetingMinutesContent}
            historyRecords={meetingMinutesHistory}
            selectedHistoryId={selectedMeetingMinutesHistoryId}
            onGenerate={() => void generateMeetingMinutes(session.subtitles, latestSessionIdRef.current)}
            onSave={saveMeetingMinutes}
            onHistorySelect={selectMeetingMinutesHistory}
            onHistoryDelete={deleteMeetingMinutesHistory}
          />
        ) : (
          <SubtitlePanel subtitles={session.subtitles} />
        )}
      </div>
    </main>
  );
}
