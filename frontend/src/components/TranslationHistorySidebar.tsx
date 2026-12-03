import { useState, type FormEvent } from "react";

import type { TranslationHistoryRecord } from "../services/translationHistory";
import "./translationHistorySidebar.css";

type Props = {
  records: TranslationHistoryRecord[];
  selectedRecordId: string | null;
  recording: boolean;
  onNew: () => void;
  onSelect: (id: string) => void;
  onRename: (id: string, title: string) => boolean | void;
  onDelete: (id: string) => void;
};

const recordDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

export function TranslationHistorySidebar({
  records,
  selectedRecordId,
  recording,
  onNew,
  onSelect,
  onRename,
  onDelete,
}: Props) {
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);

  const submitRename = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editing || recording || !editing.title.trim()) {
      return;
    }
    if (onRename(editing.id, editing.title.trim()) !== false) {
      setEditing(null);
    }
  };

  return (
    <aside className="panel translation-history-sidebar" aria-label="翻译记录">
      <div className="translation-history-header">
        <h2>翻译记录</h2>
        <button type="button" className="source-button" onClick={onNew} disabled={recording}>
          新建记录
        </button>
      </div>
      {recording ? <p className="translation-history-state" role="status">正在记录</p> : null}
      {records.length === 0 ? <p className="translation-history-state">暂无翻译记录</p> : null}
      <ul className="translation-history-list">
        {records.map((record) => (
          <li className="translation-history-entry" key={record.id} data-selected={record.id === selectedRecordId}>
            {editing?.id === record.id ? (
              <form className="translation-history-rename" onSubmit={submitRename}>
                <input
                  aria-label="记录名称"
                  value={editing.title}
                  onChange={(event) => setEditing({ id: record.id, title: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setEditing(null);
                  }}
                  disabled={recording}
                  required
                  autoFocus
                />
                <div className="translation-history-actions">
                  <button type="submit" disabled={recording || !editing.title.trim()}>保存名称</button>
                  <button type="button" onClick={() => setEditing(null)}>取消</button>
                </div>
              </form>
            ) : (
              <>
                <button
                  type="button"
                  className="translation-history-select"
                  aria-current={record.id === selectedRecordId ? "true" : undefined}
                  onClick={() => onSelect(record.id)}
                  disabled={recording}
                >
                  <span>{record.title}</span>
                  <time dateTime={record.createdAt}>{recordDate.format(new Date(record.createdAt))}</time>
                </button>
                <div className="translation-history-actions">
                  <button
                    type="button"
                    aria-label={`重命名 ${record.title}`}
                    onClick={() => setEditing({ id: record.id, title: record.title })}
                    disabled={recording}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    aria-label={`删除 ${record.title}`}
                    onClick={() => onDelete(record.id)}
                    disabled={recording}
                  >
                    删除
                  </button>
                </div>
              </>
            )}
          </li>
        ))}
      </ul>
    </aside>
  );
}
