import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TranslationHistoryRecord } from "../services/translationHistory";
import { TranslationHistorySidebar } from "./TranslationHistorySidebar";

const record: TranslationHistoryRecord = {
  id: "record-1",
  title: "测试录音",
  createdAt: "2026-12-02T10:00:00Z",
  subtitles: [],
};

describe("TranslationHistorySidebar", () => {
  afterEach(cleanup);

  it("opens, renames, deletes and creates records with clear control names", () => {
    const onNew = vi.fn();
    const onSelect = vi.fn();
    const onRename = vi.fn();
    const onDelete = vi.fn();
    render(
      <TranslationHistorySidebar
        records={[record]}
        selectedRecordId={record.id}
        recording={false}
        onNew={onNew}
        onSelect={onSelect}
        onRename={onRename}
        onDelete={onDelete}
      />,
    );

    const selection = screen.getByRole("button", { name: /^测试录音/ });
    expect(selection).toHaveAttribute("aria-current", "true");
    fireEvent.click(selection);
    expect(onSelect).toHaveBeenCalledWith(record.id);

    fireEvent.click(screen.getByRole("button", { name: "重命名 测试录音" }));
    const name = screen.getByRole("textbox", { name: "记录名称" });
    expect(name).toHaveFocus();
    fireEvent.change(name, { target: { value: "  会议复盘  " } });
    fireEvent.click(screen.getByRole("button", { name: "保存名称" }));
    expect(onRename).toHaveBeenCalledWith(record.id, "会议复盘");

    fireEvent.click(screen.getByRole("button", { name: "删除 测试录音" }));
    expect(onDelete).toHaveBeenCalledWith(record.id);
    fireEvent.click(screen.getByRole("button", { name: "新建记录" }));
    expect(onNew).toHaveBeenCalledOnce();
  });

  it("locks history controls while recording or finishing", () => {
    const unused = vi.fn();
    render(
      <TranslationHistorySidebar
        records={[record]}
        selectedRecordId={null}
        recording
        onNew={unused}
        onSelect={unused}
        onRename={unused}
        onDelete={unused}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("正在记录");
    for (const button of screen.getAllByRole("button")) {
      expect(button).toBeDisabled();
    }
  });
});
