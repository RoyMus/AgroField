import { useBrowserSpeechRecording, isBrowserSpeechSupported } from './useBrowserSpeechRecording';
import { useWhisperRecording, isWhisperSupported } from './useWhisperRecording';
import type { VoiceRecordingConfig, UseVoiceRecordingReturn } from '@/lib/voice/types';
import { getEngineChoice, useEngineChoice, type VoiceEngine } from '@/lib/voice/engineChoice';

export type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';
export { classifyTranscript } from '@/lib/voice/classify';

export type { VoiceEngine } from '@/lib/voice/engineChoice';

/** Both engines work here, so the user can pick one. */
export const canChooseEngine = () => isWhisperSupported() && isBrowserSpeechSupported();

/**
 * Which speech-to-text engine to use: the one the user picked (Groq Whisper
 * through the edge function `transcribe`, or the browser's own recognizer,
 * Apple's on iPhone), or the one this browser has.
 */
const resolveEngine = (choice: VoiceEngine): VoiceEngine => {
  if (!isWhisperSupported()) return 'browser';
  if (choice === 'browser' && isBrowserSpeechSupported()) return 'browser';
  return 'whisper';
};

/** The engine voice input uses now. */
export const getVoiceEngine = (): VoiceEngine => resolveEngine(getEngineChoice());

export const useVoiceRecording = (config: VoiceRecordingConfig): UseVoiceRecordingReturn => {
  // Both engines stay idle unless started; the picker is only shown while
  // neither is recording, so switching never leaves one running.
  const engine = resolveEngine(useEngineChoice());
  const browser = useBrowserSpeechRecording(config);
  const whisper = useWhisperRecording(config);
  return engine === 'whisper' ? whisper : browser;
};
