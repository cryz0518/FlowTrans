import type { InputSource } from "../types/events";

export function shouldSendCapturedAudio(inputSource: InputSource, ttsPlaybackActive: boolean, excludesOwnAudio: boolean) {
  // shortcut: mixed system audio pauses during speech until the capture track can exclude it.
  return inputSource !== "system" || !ttsPlaybackActive || excludesOwnAudio;
}
