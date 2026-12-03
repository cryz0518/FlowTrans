import { useEffect, useState } from "react";
import { Play, Square, X } from "lucide-react";

import { splitSubtitleLines, splitSubtitleSegments } from "../services/subtitleLineBreaks";
import type { FloatingControlState, FloatingSubtitleSnapshot } from "../types/desktop";

type DisplayMode = "bilingual" | "translation";

type Props = {
  initialSnapshot?: FloatingSubtitleSnapshot;
};

const emptySnapshot: FloatingSubtitleSnapshot = { current: null };
const idleControlState: FloatingControlState = { isRunning: false, ttsEnabled: false };
const minSegmentDurationMs = 650;
const maxSegmentDurationMs = 1200;

export function getFloatingSegmentDurationMs(segment: string) {
  return Math.min(maxSegmentDurationMs, Math.max(minSegmentDurationMs, 360 + segment.length * 24));
}

export function FloatingSubtitleWindow({ initialSnapshot = emptySnapshot }: Props) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [controlState, setControlState] = useState(idleControlState);
  const [displayMode, setDisplayMode] = useState<DisplayMode>("bilingual");
  const [fontSize, setFontSize] = useState(22);
  const [textColor, setTextColor] = useState("#ffffff");
  const [opacity, setOpacity] = useState(86);
  const [segmentIndex, setSegmentIndex] = useState(0);

  useEffect(() => {
    const desktop = window.flowtransDesktop;
    const unsubscribeSubtitles = desktop?.onFloatingSubtitles((next) => {
      setSnapshot((previous) => {
        const waitsWithoutPair = next.current && !next.current.translationFailed && !next.current.translatedText.trim();
        const current = previous.current;
        const wouldShowOlderPair = current && next.current?.displayKey !== current.displayKey &&
          next.pendingDisplayKeys?.includes(current.displayKey);
        if (next.sessionId && next.sessionId === previous.sessionId && current?.translatedText.trim() &&
            (waitsWithoutPair || wouldShowOlderPair)) {
          return previous;
        }
        return next;
      });
    });
    const unsubscribeControls = desktop?.onFloatingControlState((nextState) => {
      setControlState(nextState);
    });
    void desktop?.requestFloatingState?.();
    return () => {
      unsubscribeSubtitles?.();
      unsubscribeControls?.();
    };
  }, []);

  useEffect(() => {
    setSegmentIndex(0);
  }, [displayMode, snapshot.current?.displayKey]);

  const close = () => {
    void window.flowtransDesktop?.closeFloatingWindow();
  };

  const toggleRunning = () => {
    void window.flowtransDesktop?.sendFloatingControlCommand(controlState.isRunning ? "stop" : "start");
  };

  const toggleTts = (enabled: boolean) => {
    setControlState((currentState) => ({ ...currentState, ttsEnabled: enabled }));
    void window.flowtransDesktop?.sendFloatingControlCommand({ type: "tts", enabled });
  };

  const current = snapshot.current;
  const translation = current?.translatedText || (current?.translationFailed ? "翻译失败" : "翻译中...");
  const translationSegments = displayMode === "translation" && current ? splitSubtitleSegments(translation, 18) : [];
  const activeTranslationSegment = translationSegments[Math.min(segmentIndex, translationSegments.length - 1)] ?? "";
  const translationLines = activeTranslationSegment ? splitSubtitleLines(activeTranslationSegment, 18) : [];

  useEffect(() => {
    if (translationSegments.length <= 1 || segmentIndex >= translationSegments.length - 1) {
      return;
    }

    const timeout = window.setTimeout(() => {
      setSegmentIndex((currentIndex) => Math.min(currentIndex + 1, translationSegments.length - 1));
    }, getFloatingSegmentDurationMs(activeTranslationSegment));

    return () => window.clearTimeout(timeout);
  }, [activeTranslationSegment, segmentIndex, translationSegments.length]);

  return (
    <main className="floating-shell" aria-label="桌面悬浮翻译" style={{ opacity: opacity / 100 }}>
      <header className="floating-toolbar">
        <div className="floating-toolbar-main">
          <div className="floating-title-group">
            <span className="floating-title">FlowTrans 悬浮翻译</span>
            <button type="button" className="floating-run" onClick={toggleRunning}>
              {controlState.isRunning ? <Square size={14} /> : <Play size={14} />}
              {controlState.isRunning ? "停止" : "开始"}
            </button>
          </div>
          <div className="floating-actions">
            <button
              type="button"
              className={displayMode === "bilingual" ? "floating-mode active" : "floating-mode"}
              onClick={() => setDisplayMode("bilingual")}
            >
              对照
            </button>
            <button
              type="button"
              className={displayMode === "translation" ? "floating-mode active" : "floating-mode"}
              onClick={() => setDisplayMode("translation")}
            >
              只中文
            </button>
            <button type="button" className="floating-close" aria-label="关闭悬浮翻译" onClick={close}>
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="floating-settings">
          <label>
            字号
            <input
              type="range"
              min="16"
              max="40"
              value={fontSize}
              onChange={(event) => setFontSize(Number(event.target.value))}
            />
          </label>
          <label>
            文字颜色
            <input type="color" value={textColor} onChange={(event) => setTextColor(event.target.value)} />
          </label>
          <label>
            透明度
            <input
              type="range"
              min="40"
              max="100"
              value={opacity}
              onChange={(event) => setOpacity(Number(event.target.value))}
            />
          </label>
          <label className="floating-voice-toggle">
            中文播报
            <input
              type="checkbox"
              checked={controlState.ttsEnabled}
              onChange={(event) => toggleTts(event.target.checked)}
            />
          </label>
        </div>
      </header>
      <section className="floating-content" aria-label="悬浮字幕">
        {current === null ? (
          <p className="floating-empty">等待字幕同步</p>
        ) : (
          <article className="floating-current-subtitle">
            {displayMode === "bilingual" && current.sourceText && <p className="floating-source">{current.sourceText}</p>}
            <p className="floating-translation" style={{ color: textColor, fontSize }}>
              {displayMode === "bilingual"
                ? <span>{translation}</span>
                : translationLines.map((line, index) => <span key={index}>{line}</span>)}
            </p>
          </article>
        )}
      </section>
    </main>
  );
}
