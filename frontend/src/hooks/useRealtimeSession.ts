import { useEffect, useRef, useState } from "react";

import { RealtimeClient } from "../services/realtimeClient";
import { TtsPlaybackQueue } from "../services/ttsPlaybackQueue";
import type { AudioChunkOut, SubtitleEvent } from "../types/events";

type ConnectionStatus = "idle" | "connecting" | "connected" | "disconnected" | "error";

type RealtimeSessionOptions = {
  ttsEnabled?: boolean;
  ttsVolume?: number;
};

const SPEECH_ORDER_GRACE_MS = 2500;

function realtimeUrl() {
  const url = new URL("/ws/realtime", window.flowtransDesktop?.backendUrl ?? window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export function useRealtimeSession(
  url: string | undefined = undefined,
  options: RealtimeSessionOptions = {},
) {
  const { ttsEnabled = false, ttsVolume = 100 } = options;
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("idle");
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [connectionClosed, setConnectionClosed] = useState(false);
  const [subtitles, setSubtitles] = useState<SubtitleEvent[]>([]);
  const subtitlesRef = useRef<SubtitleEvent[]>([]);
  const [ttsPlaybackActive, setTtsPlaybackActive] = useState(false);
  const [ttsError, setTtsError] = useState<string | null>(null);
  const clientRef = useRef<RealtimeClient | null>(null);
  const [playbackQueue] = useState(() => new TtsPlaybackQueue({
    onPlaybackActiveChange: (active) => {
      setTtsPlaybackActive(active);
      if (active) setTtsError(null);
    },
    onError: setTtsError,
  }));
  const ttsEnabledRef = useRef(ttsEnabled);
  const pendingSpeechRef = useRef(new Set<string>());
  const speechWaitRef = useRef<{ eventId: string; timer: number } | null>(null);
  const finishingRef = useRef(false);

  const clearSpeechWait = () => {
    if (speechWaitRef.current) window.clearTimeout(speechWaitRef.current.timer);
    speechWaitRef.current = null;
  };

  const clearSpeech = () => {
    clearSpeechWait();
    pendingSpeechRef.current.clear();
    playbackQueue.clear();
  };

  useEffect(() => {
    ttsEnabledRef.current = ttsEnabled;
    if (!ttsEnabled) {
      clearSpeech();
      setTtsError(null);
    }
  }, [ttsEnabled]);

  useEffect(() => {
    playbackQueue.setVolume(ttsVolume);
  }, [playbackQueue, ttsVolume]);

  useEffect(() => () => {
    clientRef.current?.close();
    clientRef.current = null;
    clearSpeechWait();
    pendingSpeechRef.current.clear();
    playbackQueue.dispose();
  }, []);

  const queueReadySpeech = (subtitles: SubtitleEvent[], skipBlocked = false) => {
    const pendingSpeech = pendingSpeechRef.current;
    if (pendingSpeech.size === 0) return;
    const candidates = subtitles.filter((item) => pendingSpeech.has(item.event_id));
    const lastReady = candidates.reduce((last, item, index) => (
      !item.translation_pending && item.translated_text.trim() ? index : last
    ), -1);
    for (const [index, item] of candidates.entries()) {
      if (item.translation_pending) {
        if (index >= lastReady) break;
        if (!skipBlocked) {
          if (speechWaitRef.current?.eventId !== item.event_id) {
            clearSpeechWait();
            speechWaitRef.current = {
              eventId: item.event_id,
              timer: window.setTimeout(() => queueReadySpeech(subtitlesRef.current, true), SPEECH_ORDER_GRACE_MS),
            };
          }
          return;
        }
      } else if (item.translated_text.trim()) {
        playbackQueue.enqueue(item.event_id, item.translated_text, item.session_id);
      }
      pendingSpeech.delete(item.event_id);
    }
    clearSpeechWait();
  };

  const applyEvents = (events: SubtitleEvent[]) => {
    let next = subtitlesRef.current;
    const pendingSpeech = pendingSpeechRef.current;
    for (const event of events) {
      if (event.event_type === "revision" && event.replaces_event_id) {
        next = next.map((item) =>
          item.event_id === event.replaces_event_id
            ? {
                ...item,
                translated_text: event.translated_text,
                translation_source_text: event.translation_source_text,
                translation_pending: event.translation_pending ?? item.translation_pending,
                reason: event.reason,
              }
            : item,
        );
      } else {
        next = next.filter((item) => item.event_id !== event.event_id && (
          item.event_type !== "partial" || (
            event.event_type === "final" && item.utterance_id && event.utterance_id && item.utterance_id !== event.utterance_id
          )
        ));
        const last = next[next.length - 1];
        next = last?.event_type === "partial" ? [...next.slice(0, -1), event, last] : [...next, event];
        if (event.event_type === "final" && ttsEnabledRef.current && !finishingRef.current) {
          pendingSpeech.add(event.event_id);
        }
      }

      queueReadySpeech(next);
    }
    subtitlesRef.current = next;
    setSubtitles(next);
  };

  const connect = () => {
    clientRef.current?.close();
    clearSpeech();
    setTtsError(null);
    finishingRef.current = false;
    subtitlesRef.current = [];
    setSubtitles(subtitlesRef.current);
    setConnectionError(null);
    setConnectionClosed(false);
    setConnectionStatus("connecting");
    const reportError = (message: string) => {
      setConnectionError(message);
      setConnectionStatus("error");
    };
    const client = new RealtimeClient(url ?? realtimeUrl(), {
      onOpen: () => setConnectionStatus("connected"),
      onClose: () => {
        clearSpeech();
        setConnectionClosed(true);
        setConnectionStatus((current) => current === "error" ? current : "disconnected");
      },
      onError: reportError,
      onMessage: (message) => {
        if (message.type === "subtitle_events") {
          applyEvents(message.events);
          setConnectionError(null);
          setConnectionStatus("connected");
        } else if (message.type === "error") {
          reportError(message.message);
        }
      },
    });
    clientRef.current = client;
    client.connect();
  };

  const disconnect = () => {
    const client = clientRef.current;
    clientRef.current = null;
    client?.close();
    clearSpeech();
    setTtsPlaybackActive(false);
    setConnectionStatus((current) => current === "error" ? current : "idle");
  };

  const finish = async () => {
    const client = clientRef.current;
    finishingRef.current = true;
    clearSpeech();
    const completed = (await client?.finish()) ?? false;
    if (client !== clientRef.current) return { completed: false, subtitles: [] };
    disconnect();
    if (client && !completed) {
      setConnectionError((current) => current ?? "未收到会话结束确认，末尾字幕可能不完整");
      setConnectionStatus("error");
    }
    return { completed, subtitles: subtitlesRef.current };
  };

  const sendChunk = (chunk: AudioChunkOut) => {
    clientRef.current?.sendChunk(chunk);
  };

  return {
    connectionStatus,
    connectionError,
    connectionClosed,
    subtitles,
    ttsPlaybackActive,
    ttsError,
    unlockTts: () => playbackQueue.unlock?.(),
    connect,
    disconnect,
    finish,
    sendChunk,
  };
}
