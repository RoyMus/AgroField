import { useState } from 'react';
import { useBrowserSpeechRecording } from './useBrowserSpeechRecording';
import { useWhisperRecording, isWhisperSupported } from './useWhisperRecording';
import type { VoiceRecordingConfig, UseVoiceRecordingReturn } from '@/lib/voice/types';

export type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';
export { classifyTranscript } from '@/lib/voice/classify';

export type VoiceEngine = 'whisper' | 'browser';

/**
 * Which speech-to-text engine to use:
 * - 'whisper' (default): the app records the mic itself and transcribes each
 *   utterance with Groq Whisper (edge function `transcribe`).
 * - 'browser': the browser's own Web Speech API, the old engine.
 * Switch by opening the app once with ?voice=browser or ?voice=whisper; the
 * choice is remembered on the device.
 */
export const getVoiceEngine = (): VoiceEngine => {
  let choice: string | null = null;
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('voice');
    if (fromUrl === 'browser' || fromUrl === 'whisper') localStorage.setItem('voiceEngine', fromUrl);
    choice = localStorage.getItem('voiceEngine');
  } catch { /* storage unavailable */ }
  if (choice === 'browser') return 'browser';
  return isWhisperSupported() ? 'whisper' : 'browser';
};

export const useVoiceRecording = (config: VoiceRecordingConfig): UseVoiceRecordingReturn => {
  // Chosen once per mount; both engines stay idle unless started.
  const [engine] = useState(getVoiceEngine);
  const browser = useBrowserSpeechRecording(config);
  const whisper = useWhisperRecording(config);
  return engine === 'whisper' ? whisper : browser;
};
