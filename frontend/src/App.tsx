import { useCallback, useEffect, useRef, useState } from "react";

import { ControlPanel } from "./components/ControlPanel";
import { MeetingMinutesPanel } from "./components/MeetingMinutesPanel";
import { StatusBar } from "./components/StatusBar";
import { SubtitlePanel } from "./components/SubtitlePanel";
import { TranslationHistorySidebar } from "./components/TranslationHistorySidebar";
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
import {
  createTranslationHistoryRecord,
  loadTranslationHistory,
  writeTranslationHistory,
  type TranslationHistoryRecord,
} from "./services/translationHistory";
import "./types/desktop";
import type { InputSource, SubtitleEvent } from "./types/events";

type ActiveView = "subtitles" | "minutes";
type MeetingMinutesStatus = "idle" | "generating" | "ready";
const EMPTY_SUBTITLES: SubtitleEvent[] = [];
const AUDIO_BALANCE_KEY = "flowtrans.audioBalance";

function loadAudioBalance() {
  const defaults = { speech: 100, system: 100 };
  try {
    const saved = JSON.parse(localStorage.getItem(AUDIO_BALANCE_KEY) ?? "null");
    if (!saved) return defaults;
    return {
      speech: Number.isInteger(saved.speech) && saved.speech >= 0 && saved.speech <= 200 ? saved.speech : 100,
      system: Number.isInteger(saved.system) && saved.system >= 0 && saved.system <= 100 ? saved.system : 100,
    };
  } catch {
    return defaults;
  }
}

export function App() {
  const [inputSource, setInputSource] = useState<InputSource>("microphone");
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [audioBalance, setAudioBalance] = useState<{ speech: number; system: number }>(loadAudioBalance);
  const [audioBalanceError, setAudioBalanceError] = useState<string | null>(null);
  const [floatingEnabled, setFloatingEnabled] = useState(false);
  const [runningRequested, setRunningRequested] = useState(false);
  const [activeView, setActiveView] = useState<ActiveView>("subtitles");
  const [translationHistory, setTranslationHistory] = useState(loadTranslationHistory);
  const [selectedTranslationId, setSelectedTranslationId] = useState<string | null>(null);
  const [translationHistoryError, setTranslationHistoryError] = useState<string | null>(null);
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
  const stoppingRef = useRef(false);
  const ttsPlaybackActiveRef = useRef(false);
  const session = useRealtimeSession(undefined, { ttsEnabled, ttsVolume: audioBalance.speech });
  const capture = useAudioCapture();
  const isRunning = runningRequested;
  const selectedTranslation = translationHistory.find((record) => record.id === selectedTranslationId);
  const displayedSubtitles = isRunning ? session.subtitles : selectedTranslation?.subtitles ?? EMPTY_SUBTITLES;
  ttsPlaybackActiveRef.current = session.ttsPlaybackActive;
  const desktopControlsAvailable = window.flowtransDesktop !== undefined;
  const setSystemPlaybackVolume = window.flowtransDesktop?.setSystemPlaybackVolume;
  const systemVolume = isRunning && ttsEnabled && audioBalance.speech > 0 ? audioBalance.system : 100;
  const duckSystemPlayback = systemVolume < 100 && session.ttsPlaybackActive;

  useEffect(() => {
    try {
      localStorage.setItem(AUDIO_BALANCE_KEY, JSON.stringify(audioBalance));
    } catch {
      // The controls still work in the current window if storage is unavailable.
    }
  }, [audioBalance]);

  useEffect(() => {
    if (!setSystemPlaybackVolume) return;
    let current = true;
    void setSystemPlaybackVolume(systemVolume, duckSystemPlayback)
      .then(() => {
        if (current) setAudioBalanceError(null);
      }, () => {
        if (current) setAudioBalanceError("系统音量调节失败，可在 Windows 音量混合器中调整");
      });
    return () => { current = false; };
  }, [duckSystemPlayback, setSystemPlaybackVolume, systemVolume]);

  const setFloatingWindowEnabled = async (enabled: boolean) => {
    setFloatingEnabled(enabled);
    if (enabled) {
      await window.flowtransDesktop?.openFloatingWindow();
    } else {
      await window.flowtransDesktop?.closeFloatingWindow();
    }
  };

  useEffect(() => window.flowtransDesktop?.onFloatingWindowClosed?.(() => setFloatingEnabled(false)), [desktopControlsAvailable]);

  useEffect(() => {
    if (desktopControlsAvailable) {
      void window.flowtransDesktop?.sendFloatingSubtitles(toFloatingSubtitleSnapshot(displayedSubtitles));
    }
  }, [desktopControlsAvailable, displayedSubtitles]);

  useEffect(() => {
    if (desktopControlsAvailable) {
      void window.flowtransDesktop?.sendFloatingControlState({ isRunning, ttsEnabled });
    }
  }, [desktopControlsAvailable, isRunning, ttsEnabled]);

  const updateTranslationHistory = useCallback((records: TranslationHistoryRecord[]) => {
    try {
      writeTranslationHistory(records);
      setTranslationHistoryError(null);
    } catch {
      setTranslationHistoryError("翻译记录写入本地失败，本次更改仅保留在当前窗口");
    }
    setTranslationHistory(records);
  }, []);

  const saveTranslation = useCallback((id: string, subtitles: SubtitleEvent[]) => {
    const record = createTranslationHistoryRecord({ id, subtitles });
    if (!record) return;
    updateTranslationHistory([record, ...translationHistory.filter((item) => item.id !== id)]);
    setSelectedTranslationId(id);
  }, [translationHistory, updateTranslationHistory]);

  const openTranslation = (id: string | null) => {
    if (activeSessionIdRef.current) return;
    setSelectedTranslationId(id);
    setActiveView("subtitles");
  };

  useEffect(() => {
    if (session.connectionClosed && activeSessionIdRef.current && !stoppingRef.current) {
      saveTranslation(activeSessionIdRef.current, session.subtitles);
      activeSessionIdRef.current = null;
      capture.stop();
      setRunningRequested(false);
    }
  }, [capture, saveTranslation, session.connectionClosed, session.subtitles]);

  const start = useCallback(async () => {
    if (activeSessionIdRef.current) return;
    const sessionId = crypto.randomUUID();
    activeSessionIdRef.current = sessionId;
    let chunkIndex = 0;
    setSelectedTranslationId(null);
    setActiveView("subtitles");
    setRunningRequested(true);
    if (ttsEnabled) session.unlockTts();
    session.connect();
    const started = await capture.start(inputSource, (audio) => {
      if (activeSessionIdRef.current !== sessionId ||
          !shouldSendCapturedAudio(inputSource, ttsPlaybackActiveRef.current, audio.excludesOwnAudio)) {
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
  }, [capture, inputSource, session, ttsEnabled]);

  const changeTtsEnabled = (enabled: boolean) => {
    if (enabled) session.unlockTts();
    setTtsEnabled(enabled);
  };

  const generateMeetingMinutes = useCallback(async (subtitles: SubtitleEvent[], sessionId?: string) => {
    setActiveView("minutes");
    setMeetingMinutesStatus("generating");
    setMeetingMinutesProgress(35);
    setSelectedMeetingMinutesHistoryId(null);

    try {
      const subtitlesForMinutes = subtitles.map((subtitle) => {
        const { translation_pending, translation_source_text, source_text } = subtitle;
        if (translation_pending || (translation_source_text && translation_source_text !== source_text)) {
          return { ...subtitle, translated_text: "" };
        }
        return subtitle;
      });
      const markdown = await generateMeetingMinutesWithAi(subtitlesForMinutes, { sessionId });
      const record = createMeetingMinutesHistoryRecord({ markdown, subtitles: subtitlesForMinutes });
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
    saveTranslation(sessionId, subtitles);
    activeSessionIdRef.current = null;
    stoppingRef.current = false;
    setRunningRequested(false);

    const prompt = completed ? "是否要生成会议纪要？" : "末尾字幕可能不完整。是否用已收到的字幕生成会议纪要？";
    if (options.askMeetingMinutes !== false && window.confirm(prompt)) {
      void generateMeetingMinutes(subtitles, sessionId);
    }
  }, [capture, generateMeetingMinutes, saveTranslation, session]);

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
        changeTtsEnabled(command.enabled);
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
        detail={capture.captureError ?? session.connectionError ?? session.ttsError ?? translationHistoryError ?? undefined}
      />
      <div className="workbench">
        <div className="workbench-sidebar">
          <TranslationHistorySidebar
            records={translationHistory}
            selectedRecordId={selectedTranslationId}
            recording={isRunning}
            onNew={() => openTranslation(null)}
            onSelect={openTranslation}
            onRename={(id, title) => updateTranslationHistory(translationHistory.map((record) =>
              record.id === id ? { ...record, title } : record,
            ))}
            onDelete={(id) => {
              if (!window.confirm("删除这条翻译记录？")) return;
              updateTranslationHistory(translationHistory.filter((record) => record.id !== id));
              if (selectedTranslationId === id) setSelectedTranslationId(null);
            }}
          />
          <ControlPanel
            inputSource={inputSource}
            isConnected={isRunning}
            ttsEnabled={ttsEnabled}
            ttsVolume={audioBalance.speech}
            systemVolume={setSystemPlaybackVolume ? audioBalance.system : undefined}
            audioBalanceError={audioBalanceError}
            floatingEnabled={floatingEnabled}
            desktopControlsAvailable={desktopControlsAvailable}
            onSourceChange={setInputSource}
            onTtsChange={changeTtsEnabled}
            onTtsVolumeChange={(speech) => setAudioBalance((balance) => ({ ...balance, speech }))}
            onSystemVolumeChange={(system) => setAudioBalance((balance) => ({ ...balance, system }))}
            onFloatingChange={setFloatingWindowEnabled}
            onTranslationOpen={() => setActiveView("subtitles")}
            onMeetingMinutesOpen={() => setActiveView("minutes")}
            onStart={start}
            onStop={stop}
          />
        </div>
        {activeView === "minutes" ? (
          <MeetingMinutesPanel
            status={meetingMinutesStatus}
            progress={meetingMinutesProgress}
            content={meetingMinutesContent}
            historyRecords={meetingMinutesHistory}
            selectedHistoryId={selectedMeetingMinutesHistoryId}
            onGenerate={() => void generateMeetingMinutes(displayedSubtitles, displayedSubtitles[0]?.session_id)}
            onSave={saveMeetingMinutes}
            onHistorySelect={selectMeetingMinutesHistory}
            onHistoryDelete={deleteMeetingMinutesHistory}
          />
        ) : (
          <SubtitlePanel subtitles={displayedSubtitles} />
        )}
      </div>
    </main>
  );
}
