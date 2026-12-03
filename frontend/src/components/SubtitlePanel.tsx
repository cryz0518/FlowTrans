import { useState } from "react";

import type { SessionUsage, SubtitleEvent } from "../types/events";

type Props = {
  subtitles: SubtitleEvent[];
  stats?: { durationMs?: number; usage?: SessionUsage };
};

const tokenNumber = new Intl.NumberFormat("zh-CN");
const costNumber = new Intl.NumberFormat("zh-CN", {
  style: "currency", currency: "CNY", maximumFractionDigits: 8,
});

function formatRecordDuration(durationMs: number | undefined) {
  if (durationMs === undefined) return "—";
  const seconds = Math.floor(durationMs / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, "0");
  const remainder = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${minutes}:${remainder}` : `${minutes}:${remainder}`;
}

function formatUsage(value: number | undefined, complete: boolean | undefined, formatter: Intl.NumberFormat) {
  if (value === undefined || (!complete && value === 0)) return "—";
  return `${formatter.format(value)}${complete ? "" : "（部分）"}`;
}

type SubtitleColumn = "source" | "translation";

type SelectionState = {
  eventId: string;
  column: SubtitleColumn;
} | null;

function segmentClassName(item: SubtitleEvent, column: SubtitleColumn, selection: SelectionState) {
  const classes = ["subtitle-segment", item.event_type];
  if (selection?.eventId === item.event_id) {
    classes.push(selection.column === column ? "selected-primary" : "selected-linked");
  }
  return classes.join(" ");
}

function translationText(item: SubtitleEvent) {
  if (item.translated_text.trim()) {
    return item.translated_text;
  }
  return item.translation_pending === false ? "翻译失败" : "翻译中...";
}

export function SubtitlePanel({ subtitles, stats }: Props) {
  const [selection, setSelection] = useState<SelectionState>(null);
  const usage = stats?.usage;

  return (
    <section className="panel subtitle-panel" aria-label="双语字幕">
      {stats && (
        <dl className="translation-stats" aria-label="翻译记录用量">
          <div>
            <dt>时长</dt>
            <dd>{formatRecordDuration(stats.durationMs)}</dd>
          </div>
          <div>
            <dt>Token</dt>
            <dd>{formatUsage(usage?.total_tokens, usage?.tokens_complete, tokenNumber)}</dd>
          </div>
          <div title="按百炼北京地域公开价估算语音识别、实时翻译和中文播报费用">
            <dt>估算费用</dt>
            <dd>{formatUsage(usage?.estimated_cost_cny, usage?.cost_complete, costNumber)}</dd>
          </div>
        </dl>
      )}
      <div className="subtitle-columns">
        <div className="subtitle-column" aria-label="英文列表">
          <h2>英文</h2>
          <div className="subtitle-list">
            {subtitles.length === 0 ? <p className="subtitle-empty">英文将在这里实时显示</p> : null}
            {subtitles.map((item) => (
              <button
                key={`${item.event_id}-source`}
                type="button"
                className={segmentClassName(item, "source", selection)}
                aria-label={`英文：${item.source_text}`}
                onClick={() => setSelection({ eventId: item.event_id, column: "source" })}
              >
                <span>{item.source_text}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="subtitle-column" aria-label="中文列表">
          <h2>中文</h2>
          <div className="subtitle-list">
            {subtitles.length === 0 ? <p className="subtitle-empty">中文将在这里实时显示</p> : null}
            {subtitles.map((item) => (
              <button
                key={`${item.event_id}-translation`}
                type="button"
                className={segmentClassName(item, "translation", selection)}
                aria-label={`中文：${translationText(item)}`}
                onClick={() => setSelection({ eventId: item.event_id, column: "translation" })}
              >
                <span>{translationText(item)}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
