import type { CommandName, CommandWords } from './commands';

export interface VoiceRecordingConfig {
  speechLang: string;
  numberWords: { [word: string]: string };
  decimalWord: string;
  commands: CommandWords;
  /**
   * The signed-in user's Google access token, refreshed if expired (or always
   * with forceRefresh). The speech server only serves signed-in users.
   */
  getAuthToken?: (forceRefresh?: boolean) => Promise<string | null>;
}

export type VoiceResult =
  | { kind: 'command'; command: CommandName; rest: string }
  | { kind: 'number'; value: string }
  | { kind: 'text'; text: string };

export interface UseVoiceRecordingReturn {
  isRecording: boolean;
  startRecording: () => Promise<void>;
  stopRecording: () => Promise<void>;
  /**
   * Error code: a SpeechRecognition error ('not-allowed', 'service-not-allowed',
   * 'network', ...), 'unsupported' when the browser has no speech API, or
   * 'stalled' when the engine keeps stopping without saying why, or
   * 'no-input' when nothing was heard since voice mode started (still listening).
   * The Whisper engine adds 'transcribe-unavailable' (server not set up),
   * 'signed-out' (the speech server didn't accept the Google sign-in),
   * 'rate-limited' (free quota used up for now) and 'interrupted' (the
   * microphone was taken away, e.g. by a phone call).
   */
  error: string | null;
  /** Live, not-yet-final transcript. */
  interim: string;
  /** True only while the engine is actually capturing speech (not between sessions). */
  isListening: boolean;
  /** Speech was captured and is being transcribed (server engine only). */
  isProcessing: boolean;
  /** Someone is speaking right now, before the utterance ends (server engine only). */
  isHearingSpeech?: boolean;
  /** The last final transcript, so the user can see what was heard. */
  lastHeard: { text: string; at: number } | null;
  onResult: (callback: (result: VoiceResult) => void) => void;
  /**
   * Mutes input while the app speaks (read-back), without touching the mic.
   * Null when the engine can't do it safely (Web Speech): no read-back then.
   */
  setMuted: ((muted: boolean) => void) | null;
}
