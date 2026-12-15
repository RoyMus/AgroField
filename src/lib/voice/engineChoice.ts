import { useSyncExternalStore } from 'react';

/**
 * Which speech-to-text engine the user picked:
 * 'whisper' — the app records the mic and Groq Whisper transcribes it;
 * 'browser' — the browser's own recognizer (on iPhone, Apple's).
 * Whisper by default. Kept on this device.
 */
export type VoiceEngine = 'whisper' | 'browser';

const KEY = 'voiceEngine';
let choice: VoiceEngine = (() => {
  try { return localStorage.getItem(KEY) === 'browser' ? 'browser' : 'whisper'; } catch { return 'whisper'; }
})();
const listeners = new Set<() => void>();

export const getEngineChoice = () => choice;

export const setEngineChoice = (engine: VoiceEngine) => {
  choice = engine;
  try { localStorage.setItem(KEY, engine); } catch { /* ignore */ }
  listeners.forEach(l => l());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const useEngineChoice = () => useSyncExternalStore(subscribe, getEngineChoice);
