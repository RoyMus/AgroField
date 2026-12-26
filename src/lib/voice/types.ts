import type { CommandName, CommandWords } from './commands';

export interface VoiceRecordingConfig {
  speechLang: string;
  numberWords: { [word: string]: string };
  decimalWord: string;
  commands: CommandWords;
}

export type VoiceResult =
  | { kind: 'command'; command: CommandName; rest: string }
  | { kind: 'number'; value: string; /** What the recognizer returned. */ heard?: string }
  | { kind: 'text'; text: string };

export interface UseVoiceRecordingReturn {
  isRecording: boolean;
  startRecording: () => Promise<void>;
  stopRecording: () => Promise<void>;
  /**
   * Error code: a SpeechRecognition error ('not-allowed', 'service-not-allowed',
   * 'network', ...), 'unsupported' when the browser has no speech API,
   * 'stalled' when the engine keeps stopping without saying why, 'no-input'
   * when nothing was heard since voice mode started (still listening),
   * 'interrupted' when the microphone was taken away (e.g. by a phone call),
   * or 'mic-silent' when it opens but delivers no sound.
   */
  error: string | null;
  /** Live, not-yet-final transcript. */
  interim: string;
  /** True only while the engine is actually capturing speech (not between sessions). */
  isListening: boolean;
  /** The last final transcript, so the user can see what was heard. */
  lastHeard: { text: string; at: number } | null;
  onResult: (callback: (result: VoiceResult) => void) => void;
  /**
   * Mutes input while the app speaks (read-back). Muting may return a promise:
   * speak only once it resolves (the browser's recognizer must have let go of
   * the audio first).
   */
  setMuted: (muted: boolean) => void | Promise<void>;
}
