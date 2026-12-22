/**
 * Reads text aloud with the browser's speech synthesis (read-back of recorded
 * values and column names).
 */

export type SpeakResult = 'played' | 'failed' | 'replaced';

interface SpeakOptions {
  /** BCP-47 language, e.g. "he-IL". */
  lang: string;
  /** Voice language prefixes to fall back to, e.g. ["he", "iw"]. */
  langPrefixes: string[];
  /** Called once speech has actually started. */
  onStart?: () => void;
  /**
   * Called exactly once: 'played' (ended or timed out while speaking),
   * 'failed' (never started or errored) or 'replaced' (another speak() or
   * stopSpeaking() took over).
   */
  onDone?: (result: SpeakResult) => void;
}

// Read-backs are spoken this much faster than normal (1): the mic ignores
// input while the app speaks, so a shorter read-back means less waiting
// between values. 1.25 was too fast to follow on an iPhone (field test).
export const READ_BACK_RATE = 1.1;

// If speech hasn't started this long after asking, it isn't going to.
const START_TIMEOUT_MS = 1200;

let active: ((result: SpeakResult) => void) | null = null;
// The page has been allowed to speak (see unlockSpeech).
let unlocked = false;
// The page has spoken at all, even silently.
let spoken = false;
// Holding a reference stops Chrome from garbage-collecting the utterance
// (a known cause of onend never firing).
const speaking = new Set<SpeechSynthesisUtterance>();

/** Has the page spoken since it was loaded? (On iOS that can leave the mic silent.) */
export const hasSpoken = () => spoken;

export const canSpeak = () => typeof window !== 'undefined' && 'speechSynthesis' in window;

const pickVoice = (lang: string, prefixes: string[]) => {
  const voices = window.speechSynthesis.getVoices();
  // Android reports Hebrew with the legacy code "iw".
  const norm = (v: SpeechSynthesisVoice) => v.lang.replace('_', '-').toLowerCase();
  return voices.find(v => norm(v) === lang.toLowerCase())
    ?? voices.find(v => prefixes.some(p => norm(v).startsWith(p)));
};

/** Speaks text, replacing anything still being spoken. */
export const speak = (text: string, { lang, langPrefixes, onStart, onDone }: SpeakOptions) => {
  // Settle the previous utterance (its end/error events are not always delivered).
  active?.('replaced');
  if (!canSpeak() || !text.trim()) {
    onDone?.('failed');
    return;
  }
  window.speechSynthesis.cancel();

  const utterance = new SpeechSynthesisUtterance(text);
  // Always set the language so the engine never falls back to an English voice.
  utterance.lang = lang;
  const voice = pickVoice(lang, langPrefixes);
  if (voice) utterance.voice = voice;
  utterance.rate = READ_BACK_RATE;

  let started = false;
  let finished = false;
  const finish = (result: SpeakResult) => {
    if (finished) return;
    finished = true;
    clearTimeout(startTimer);
    clearTimeout(safetyTimer);
    speaking.delete(utterance);
    if (active === finish) active = null;
    // Never started: unlock again on the next tap, in case that is why.
    if (result === 'failed' && !started) unlocked = false;
    onDone?.(result);
  };
  active = finish;
  speaking.add(utterance);

  const startTimer = setTimeout(() => {
    if (started || window.speechSynthesis.speaking) return;
    finish('failed');
  }, START_TIMEOUT_MS);
  // Generous bound on speaking time, in case onend never comes.
  const safetyTimer = setTimeout(() => finish('played'), 5000 + text.length * 150);

  utterance.onstart = () => { started = true; onStart?.(); };
  utterance.onend = () => finish('played');
  utterance.onerror = (e) => {
    // "interrupted"/"canceled": another utterance or stopSpeaking() took over.
    finish(e.error === 'interrupted' || e.error === 'canceled' ? 'replaced' : 'failed');
  };
  spoken = true;
  window.speechSynthesis.speak(utterance);
};

/** Stops anything being spoken. */
export const stopSpeaking = () => {
  active?.('replaced');
  if (canSpeak()) window.speechSynthesis.cancel();
};

/** Longest the silent unlock utterance is taken to last. */
const UNLOCK_DONE_MS = 1000;

/**
 * iOS only lets a page speak after it has spoken from a tap: speak a silent
 * utterance from the mic tap. Once per page: this speech, played while the
 * mic was starting, left the new mic delivering only silence on an iPhone
 * (field log, voice mode turned off and on again). onDone runs once it has
 * played; returns whether it plays (false when already unlocked).
 */
export const unlockSpeech = (onDone?: () => void): boolean => {
  if (!canSpeak() || unlocked) return false;
  unlocked = true;
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    onDone?.();
  };
  const timer = setTimeout(finish, UNLOCK_DONE_MS); // onend is not always delivered
  u.onend = u.onerror = finish;
  spoken = true;
  window.speechSynthesis.speak(u);
  return true;
};

// Voices load asynchronously in some browsers; touch the list early.
if (canSpeak()) window.speechSynthesis.getVoices();
