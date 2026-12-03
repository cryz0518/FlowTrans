import { useRef, useState } from "react";

import type { InputSource } from "../types/events";
import { PCM_MIME_TYPE, PCM_SAMPLE_RATE, bytesToBase64, downsampleToMono, encodePcm16 } from "../utils/pcm";

declare global {
  interface Window {
    webkitAudioContext?: typeof AudioContext;
  }
}

type CaptureStatus = "idle" | "recording" | "error";
type RestrictOwnAudio = { restrictOwnAudio?: boolean };

export type PcmAudioChunk = {
  mimeType: string;
  payloadB64: string;
  excludesOwnAudio: boolean;
};

type CaptureRequest = {
  onChunk: (chunk: PcmAudioChunk) => void;
  excludesOwnAudio: boolean;
};

const CHUNK_DURATION_MS = 160;
const SCRIPT_PROCESSOR_SIZE = 4096;
const DISPLAY_AUDIO: MediaTrackConstraints & RestrictOwnAudio = { restrictOwnAudio: true };

export function useAudioCapture() {
  const [captureStatus, setCaptureStatus] = useState<CaptureStatus>("idle");
  const [captureError, setCaptureError] = useState<string | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const captureRequestRef = useRef<CaptureRequest | null>(null);
  const pendingSamplesRef = useRef<number[]>([]);

  const sendPcm = (samples: number[], request: CaptureRequest) => {
    const bytes = encodePcm16(Float32Array.from(samples));
    request.onChunk({
      mimeType: PCM_MIME_TYPE,
      payloadB64: bytesToBase64(bytes),
      excludesOwnAudio: request.excludesOwnAudio,
    });
  };

  const start = async (source: InputSource, onChunk: (chunk: PcmAudioChunk) => void) => {
    const request = { onChunk, excludesOwnAudio: false };
    // Browser-level exclusion can also remove the original audio from another browser tab.
    const requestIsolation = source === "system" && window.flowtransDesktop !== undefined;
    captureRequestRef.current = request;
    try {
      setCaptureError(null);
      const stream =
        source === "system"
          ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: requestIsolation ? DISPLAY_AUDIO : true })
          : await navigator.mediaDevices.getUserMedia({ audio: true });
      if (captureRequestRef.current !== request) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      streamRef.current = stream;
      const [audioTrack] = stream.getAudioTracks();
      if (!audioTrack) {
        throw new Error(source === "system" ? "System audio capture returned no audio track" : "Microphone capture returned no audio track");
      }
      if (requestIsolation) {
        const settings: MediaTrackSettings & RestrictOwnAudio = audioTrack.getSettings();
        request.excludesOwnAudio = settings.restrictOwnAudio === true && settings.deviceId === "loopbackWithoutChrome";
      }
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) {
        throw new Error("AudioContext is not supported");
      }
      const audioContext = new AudioContextCtor();
      audioContextRef.current = audioContext;
      const mediaSource = audioContext.createMediaStreamSource(stream);
      sourceRef.current = mediaSource;
      const processor = audioContext.createScriptProcessor(SCRIPT_PROCESSOR_SIZE, 1, 1);
      processorRef.current = processor;
      const samplesPerChunk = Math.floor((PCM_SAMPLE_RATE * CHUNK_DURATION_MS) / 1000);

      processor.onaudioprocess = (event) => {
        const channels = Array.from({ length: event.inputBuffer.numberOfChannels }, (_, index) =>
          event.inputBuffer.getChannelData(index),
        );
        const pcmSamples = downsampleToMono(channels, audioContext.sampleRate, PCM_SAMPLE_RATE);
        pendingSamplesRef.current.push(...pcmSamples);

        while (pendingSamplesRef.current.length >= samplesPerChunk) {
          sendPcm(pendingSamplesRef.current.splice(0, samplesPerChunk), request);
        }
      };

      mediaSource.connect(processor);
      processor.connect(audioContext.destination);

      setCaptureStatus("recording");
      return true;
    } catch (error) {
      if (captureRequestRef.current !== request) return false;
      stop();
      const message = error instanceof Error ? error.message : String(error);
      console.error("Audio capture failed", error);
      setCaptureError(message);
      setCaptureStatus("error");
      return false;
    }
  };

  const stop = ({ flush = false } = {}) => {
    const processor = processorRef.current;
    const audioContext = audioContextRef.current;
    const request = captureRequestRef.current;
    captureRequestRef.current = null;

    processorRef.current = null;
    sourceRef.current?.disconnect();
    sourceRef.current = null;
    if (processor) {
      processor.onaudioprocess = null;
      processor.disconnect();
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (flush && request && pendingSamplesRef.current.length) {
      sendPcm(pendingSamplesRef.current, request);
    }
    pendingSamplesRef.current = [];
    setCaptureError(null);
    void audioContext?.close();
    audioContextRef.current = null;
    setCaptureStatus("idle");
  };

  return {
    captureStatus,
    captureError,
    start,
    stop,
  };
}
