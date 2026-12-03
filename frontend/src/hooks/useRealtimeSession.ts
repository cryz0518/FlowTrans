import { useEffect, useRef, useState } from "react";

import { RealtimeClient } from "../services/realtimeClient";
import { TtsPlaybackQueue } from "../services/ttsPlaybackQueue";
import type { AudioChunkOut, SessionUsage, SubtitleEvent } from "../types/events";

type ConnectionStatus = "idle" | "connecting" | "connected" | "disconnected" | "error";

type RealtimeSessionOptions = {
  ttsEnabled?: boolean;
  ttsVolume?: number;
};

function realtimeUrl() {
  const url = new URL("/ws/realtime", window.flowtransDesktop?.backendUrl ?? window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

function hasSpeechTranslation(item: SubtitleEvent) {
  if (!item.translated_text.trim()) return false;
  if (item.translation_source_text !== undefined) {
    return Boolean(item.source_text.trim()) && item.translation_source_text === item.source_text;
  }
  return !item.translation_pending;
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
  const finishingRef = useRef(false);

  const clearSpeech = () => {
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
    pendingSpeechRef.current.clear();
    playbackQueue.dispose();
  }, []);

  const queueReadySpeech = (subtitles: SubtitleEvent[]) => {
    const pendingSpeech = pendingSpeechRef.current;
    if (pendingSpeech.size === 0) return;
    const candidates = subtitles.filter((item) => pendingSpeech.has(item.event_id));
    const lastReady = candidates.reduce((last, item, index) => hasSpeechTranslation(item) ? index : last, -1);
    for (const [index, item] of candidates.entries()) {
      if (index <= lastReady || (!item.translation_pending && !item.translated_text.trim())) {
        pendingSpeech.delete(item.event_id);
      }
      if (hasSpeechTranslation(item)) {
        playbackQueue.enqueue(item.event_id, item.translated_text, item.session_id);
      }
    }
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
        if (event.event_type === "partial" && !event.source_text) {
          // The provider omitted this draft suffix from its final transcript.
          next = next.filter((item) => item.event_type !== "partial" || item.utterance_id !== event.utterance_id);
          continue;
        }
        if (event.event_type === "final" && next.some((item) => item.event_type === "final" && item.event_id === event.event_id)) {
          next = next.map((item) => item.event_id === event.event_id ? event : item);
          continue;
        }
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
    }
    subtitlesRef.current = next;
    setSubtitles(next);
    queueReadySpeech(next);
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

  const finish = async (): Promise<{ completed: boolean; subtitles: SubtitleEvent[]; usage?: SessionUsage }> => {
    const client = clientRef.current;
    finishingRef.current = true;
    clearSpeech();
    const outcome = (await client?.finish()) ?? { completed: false };
    if (client !== clientRef.current) return { completed: false, subtitles: [] };
    disconnect();
    if (client && !outcome.completed) {
      setConnectionError((current) => current ?? "未收到会话结束确认，末尾字幕可能不完整");
      setConnectionStatus("error");
    }
    return { ...outcome, subtitles: subtitlesRef.current };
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
