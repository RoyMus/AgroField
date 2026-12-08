import { useState } from 'react';
import { useBrowserSpeechRecording } from './useBrowserSpeechRecording';
import { useWhisperRecording, isWhisperSupported } from './useWhisperRecording';
import type { VoiceRecordingConfig, UseVoiceRecordingReturn } from '@/lib/voice/types';

export type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';
export { classifyTranscript } from '@/lib/voice/classify';

export type VoiceEngine = 'whisper' | 'browser';

/**
 * Which speech-to-text engine to use: the app records the mic itself and
 * transcribes each utterance with Groq Whisper (edge function `transcribe`);
 * browsers that can't record that way fall back to their own Web Speech API.
 */
export const getVoiceEngine = (): VoiceEngine => (isWhisperSupported() ? 'whisper' : 'browser');

export const useVoiceRecording = (config: VoiceRecordingConfig): UseVoiceRecordingReturn => {
  // Chosen once per mount; both engines stay idle unless started.
  const [engine] = useState(getVoiceEngine);
  const browser = useBrowserSpeechRecording(config);
  const whisper = useWhisperRecording(config, { preload: engine === 'whisper' });
  return engine === 'whisper' ? whisper : browser;
};
