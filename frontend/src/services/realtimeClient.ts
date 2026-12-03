import { parseSessionUsage, type AudioChunkOut, type RealtimeMessage, type SessionUsage } from "../types/events";

type Handlers = {
  onOpen: () => void;
  onClose: () => void;
  onError: (message: string) => void;
  onMessage: (message: RealtimeMessage) => void;
};

const FINISH_TIMEOUT_MS = 7000;
type FinishResult = { completed: boolean; usage?: SessionUsage };

export class RealtimeClient {
  private socket: WebSocket | null = null;
  private finishPromise: Promise<FinishResult> | null = null;
  private completeFinish: ((result: FinishResult) => void) | null = null;

  constructor(
    private readonly url: string,
    private readonly handlers: Handlers,
  ) {}

  connect() {
    this.close();
    const socket = new WebSocket(this.url);
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket === socket) this.handlers.onOpen();
    };
    socket.onerror = () => {
      if (this.socket === socket) this.handlers.onError("无法连接实时翻译服务");
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.completeFinish?.({ completed: false });
      this.handlers.onClose();
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let message: RealtimeMessage;
      try {
        message = JSON.parse(event.data) as RealtimeMessage;
      } catch {
        this.handlers.onError("实时翻译服务响应格式无效");
        return;
      }
      if (message?.type === "session_finished") {
        const usage = parseSessionUsage(message.usage);
        this.completeFinish?.(usage ? { completed: true, usage } : { completed: true });
      } else if (message) {
        this.handlers.onMessage(message);
      }
    };
  }

  sendChunk(chunk: AudioChunkOut) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(chunk));
    }
  }

  finish(): Promise<FinishResult> {
    if (this.finishPromise) return this.finishPromise;
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return Promise.resolve({ completed: false });

    const pending = new Promise<FinishResult>((resolve) => {
      const timeout = setTimeout(() => this.completeFinish?.({ completed: false }), FINISH_TIMEOUT_MS);
      this.completeFinish = (result) => {
        clearTimeout(timeout);
        this.completeFinish = null;
        this.finishPromise = null;
        resolve(result);
      };
    });
    this.finishPromise = pending;
    try {
      socket.send(JSON.stringify({ type: "finish" }));
    } catch {
      this.completeFinish?.({ completed: false });
    }
    return pending;
  }

  close() {
    const socket = this.socket;
    this.socket = null;
    this.completeFinish?.({ completed: false });
    socket?.close();
  }
}
