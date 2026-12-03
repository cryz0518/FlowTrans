import type { SubtitleEvent } from "./events";

export type FloatingSubtitleItem = {
  eventId: string;
  displayKey: string;
  sourceText: string;
  translatedText: string;
  translationFailed?: boolean;
};

export type FloatingSubtitleSnapshot = {
  current: FloatingSubtitleItem | null;
  sessionId?: string;
  pendingDisplayKeys?: string[];
};

export type FloatingControlState = {
  isRunning: boolean;
  ttsEnabled: boolean;
};

export type FloatingControlCommand = "start" | "stop" | { type: "tts"; enabled: boolean };

export type FlowTransDesktopApi = {
  backendUrl?: string;
  setSystemPlaybackVolume?: (percent: number, playing: boolean) => Promise<void>;
  openFloatingWindow: () => Promise<void>;
  closeFloatingWindow: () => Promise<void>;
  sendFloatingSubtitles: (snapshot: FloatingSubtitleSnapshot) => Promise<void>;
  sendFloatingControlState: (state: FloatingControlState) => Promise<void>;
  sendFloatingControlCommand: (command: FloatingControlCommand) => Promise<void>;
  requestFloatingState?: () => Promise<void>;
  onFloatingWindowClosed?: (listener: () => void) => () => void;
  onFloatingSubtitles: (listener: (snapshot: FloatingSubtitleSnapshot) => void) => () => void;
  onFloatingControlState: (listener: (state: FloatingControlState) => void) => () => void;
  onFloatingControlCommand: (listener: (command: FloatingControlCommand) => void) => () => void;
};

export type DesktopBackendResponse = {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: ArrayBuffer;
};

type FlowTransBackendApi = {
  synthesizeTts: (body: { text: string; session_id?: string }) => Promise<DesktopBackendResponse>;
  generateMeetingMinutes: (body: {
    session_id?: string;
    subtitles: Pick<SubtitleEvent, "event_id" | "event_type" | "source_text" | "translated_text">[];
  }) => Promise<DesktopBackendResponse>;
};

declare global {
  interface Window {
    flowtransDesktop?: FlowTransDesktopApi;
    flowtransBackend?: FlowTransBackendApi;
  }
}

export {};
