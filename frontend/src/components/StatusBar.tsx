type Props = {
  status: string;
  detail?: string;
};

export function StatusBar({ status, detail }: Props) {
  const labels: Record<string, string> = {
    connecting: "正在连接后端",
    connected: "实时连接中",
    disconnected: "实时连接已断开",
    error: "连接或采集失败",
  };
  const label = labels[status] ?? "等待音频输入";

  return (
    <section className="status-bar" aria-label="状态">
      <span className="status-dot" />
      <span>{label}</span>
      {detail ? <span className="status-detail">{detail}</span> : null}
    </section>
  );
}
