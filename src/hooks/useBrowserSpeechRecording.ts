import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { classifyTranscript, joinSegments, Segment } from '@/lib/voice/classify';
import { createLiveMic } from '@/lib/voice/liveMic';
import { isReadBackEnabled } from '@/lib/voice/readBack';
import { hasSpoken, unlockSpeech } from '@/lib/voice/speak';
import { logVoiceEvent } from '@/lib/voice/missLog';
import type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';

/*
 * How it works (kept deliberately simple)
 * ----------------------------------------
 * Voice mode is a loop of short listening sessions. Each session uses a new
 * recognizer, hears one utterance and ends by itself (continuous = false);
 * its transcript is delivered when it ends, and the next session starts a
 * moment later.
 *
 * The app never stops or aborts a working session, except when the user turns
 * voice mode off, around a read-back, and for a watchdog that replaces a
 * session that never starts or reports nothing for a long time.
 *
 * Read-back: the session ends and the mic is let go before the app speaks
 * (setMuted(true) resolves then), and a fresh session starts afterwards. On
 * iOS that session starts only on top of a mic checked to deliver sound (see
 * liveMic.ts), and a mic that goes dead later is replaced. That holds
 * for as long as the page is open, also once read-back is turned off: starting
 * unchecked after the page had spoken left the mic silent for good (field log).
 * A page that never spoke uses neither: nothing disturbs the recognizer then.
 */

// Errors after which retrying is pointless.
const FATAL_ERRORS = ['service-not-allowed', 'language-not-supported'];
// Fatal only if voice input never worked since the user tapped the mic; once
// it has worked, Android also reports these briefly while the mic is busy.
const FATAL_UNTIL_WORKING = ['not-allowed', 'audio-capture'];
// Normal session endings, not worth reporting.
const SILENT_ERRORS = ['no-speech', 'aborted'];
// Pause between one session ending and the next starting.
const RESTART_DELAY_MS = 250;
// A session that hasn't started after this long, or has reported nothing for
// this long, is replaced.
const START_TIMEOUT_MS = 5000;
const SILENCE_TIMEOUT_MS = 30000;
// Continuous mode (iOS): a phrase is delivered this long after its words
// stop changing, or shortly after the recognizer marks it final (iOS may
// split one phrase into several final segments: "אחת." + "שלוש").
const PHRASE_PAUSE_MS = 1200;
const FINAL_SETTLE_MS = 600;
// Read-back: wait at most this long for the session to end, then a little more
// before speaking; and this long after speaking before listening again.
const RELEASE_TIMEOUT_MS = 800;
const SPEAK_AFTER_RELEASE_MS = 150;
const LISTEN_AFTER_SPEECH_MS = 150;
// A held mic without sound for this long is replaced; after this many in a row
// with nothing recognized in between, voice mode stops and asks for a tap.
// (Longer than a pause: noise suppression can make a quiet mic fully silent.)
const DEAD_MIC_MS = 6000;
const MAX_MIC_LOSSES = 3;
// A session shorter than this "ended instantly".
const QUICK_END_MS = 500;
// Instant ends in a row, before anything was recognized, before giving up
// (iOS does this, without an error, when the mic was denied on the page).
const MAX_QUICK_ENDS = 5;
// Sessions in a row that heard nothing, before the first result, before
// telling the user we can't hear them.
const MAX_EMPTY_SESSIONS = 2;
// Unexpected errors in a row before telling the user.
const MAX_TRANSIENT_ERRORS = 3;

/**
 * Use one continuous session for the whole of voice mode? On iOS Safari,
 * starting a new session after the previous one ended often gives a deaf
 * session (field logs), so iOS uses a single continuous session and splits
 * phrases itself. Elsewhere one session per utterance works.
 */
const shouldUseContinuousMode = (): boolean => {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
};

const wordsOf = (segments: Segment[]) =>
  segments.flatMap(seg => (seg.transcripts[0] ?? '').trim().split(/\s+/).filter(Boolean));

/** True if the text has an actual letter or digit (iOS sometimes shows just "."). */
const hasContent = (text: string) => /[\p{L}\p{N}]/u.test(text);

const getRecognitionCtor = () =>
  typeof window === 'undefined' ? undefined : window.SpeechRecognition || window.webkitSpeechRecognition;

/** The browser has its own speech recognizer (on iPhone, Apple's). */
export const isBrowserSpeechSupported = () => !!getRecognitionCtor();

/** Voice input through the browser's Web Speech API (SpeechRecognition). */
export const useBrowserSpeechRecording = (config: VoiceRecordingConfig): UseVoiceRecordingReturn => {
  const [isRecording, setIsRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [interim, setInterim] = useState('');
  const [isListening, setIsListening] = useState(false);
  const [lastHeard, setLastHeard] = useState<{ text: string; at: number } | null>(null);

  const configRef = useRef(config);
  configRef.current = config;
  const resultCallbackRef = useRef<((result: VoiceResult) => void) | null>(null);

  // All mutable state lives here, so the controller below is created once.
  const s = useRef({
    wanted: false,      // voice mode is on (user intent)
    rec: null as SpeechRecognition | null, // the current session's recognizer
    startedAt: 0,
    lastEventAt: 0,
    confirmed: false,   // current session fired onstart
    segments: [] as Segment[], // what the current session has heard so far
    deliveredWords: 0,  // words of the current session already delivered
    phraseTimer: null as ReturnType<typeof setTimeout> | null,
    everWorked: false,  // something was recognized since the user tapped the mic
    quickEnds: 0,
    emptySessions: 0,
    transientErrors: 0,
    restartTimer: null as ReturnType<typeof setTimeout> | null,
    muted: false,       // the app is speaking
    released: null as Promise<void> | null, // resolves when the app may speak
    holdMic: false,     // iOS, if the page speaks: listen only on a checked mic
    opening: false,     // that mic is being opened
    aliveAt: 0,         // the held mic last had sound
    micLosses: 0,
    run: 0,             // counts taps on the mic
  }).current;

  const ctl = useMemo(() => {
    const mic = createLiveMic(logVoiceEvent);

    const clearRestart = () => {
      if (s.restartTimer) clearTimeout(s.restartTimer);
      s.restartTimer = null;
    };

    const scheduleRestart = (delay: number) => {
      clearRestart();
      s.restartTimer = setTimeout(() => { s.restartTimer = null; startSession(); }, delay);
    };

    /** Drops the current recognizer immediately. Not used in the normal flow. */
    const kill = () => {
      clearPhrase();
      const rec = s.rec;
      s.rec = null;
      setInterim('');
      setIsListening(false);
      if (!rec) return;
      rec.onstart = rec.onresult = rec.onerror = rec.onend = null;
      try { rec.abort(); } catch { /* already stopped */ }
    };

    /** Turns voice mode off and shows an error. */
    const fail = (code: string) => {
      console.error('Speech recognition stopped:', code);
      s.wanted = false;
      clearRestart();
      kill();
      mic.release();
      setIsRecording(false);
      setError(code);
    };

    const clearPhrase = () => {
      if (s.phraseTimer) clearTimeout(s.phraseTimer);
      s.phraseTimer = null;
    };

    /** Delivers what the current session heard since the last delivery. */
    const deliverPending = () => {
      clearPhrase();
      const words = wordsOf(s.segments);
      const from = Math.min(s.deliveredWords, words.length);
      // Punctuation only: not a phrase yet, and don't count it as delivered
      // (the recognizer usually replaces it with the real word).
      if (!hasContent(words.slice(from).join(' '))) return;
      s.deliveredWords = words.length;
      setInterim('');
      // Keep the recognizer's alternatives when the new part is exactly one
      // whole segment (they help with misheard commands); otherwise top text.
      let alternatives = [words.slice(from).join(' ')];
      let at = 0;
      for (const seg of s.segments) {
        const n = wordsOf([seg]).length;
        if (at === from && at + n === words.length) alternatives = seg.transcripts;
        at += n;
      }
      if (from === 0 && s.segments.length > 1) alternatives = joinSegments(s.segments);
      deliver(alternatives);
    };

    const deliver = (alternatives: string[]) => {
      if (!alternatives.length || !alternatives[0]?.trim()) return;
      setLastHeard({ text: alternatives[0].trim(), at: Date.now() });
      const classified = classifyTranscript(alternatives, configRef.current);
      if (classified) resultCallbackRef.current?.(classified);
    };

    /** The session ended by itself (or errored): deliver what it heard, start the next. */
    const endSession = () => {
      const rec = s.rec;
      if (!rec) return;
      const lived = Date.now() - s.startedAt;
      const segments = s.segments;
      rec.onstart = rec.onresult = rec.onerror = rec.onend = null;
      s.rec = null;
      setIsListening(false);
      deliverPending();
      if (!s.wanted) return;

      s.quickEnds = lived < QUICK_END_MS ? s.quickEnds + 1 : 0;
      if (!s.everWorked) {
        if (s.quickEnds >= MAX_QUICK_ENDS) return fail('stalled');
        if (segments.length === 0 && lived >= QUICK_END_MS && ++s.emptySessions === MAX_EMPTY_SESSIONS) setError('no-input');
      }
      // Back off if the engine keeps ending instantly.
      scheduleRestart(s.quickEnds ? Math.min(2000, 100 * 2 ** s.quickEnds) : RESTART_DELAY_MS);
    };

    const startSession = () => {
      clearRestart();
      if (!s.wanted || s.rec || s.muted || s.opening) return;
      if (s.holdMic && !mic.isOpen()) { void openMicAndListen(); return; }
      const Ctor = getRecognitionCtor();
      if (!Ctor) return fail('unsupported');

      const rec = new Ctor();
      // One utterance per session (it ends by itself), or on iOS a single
      // continuous session for the whole of voice mode.
      rec.continuous = shouldUseContinuousMode();
      rec.interimResults = true;
      rec.lang = configRef.current.speechLang;
      rec.maxAlternatives = 5;

      s.rec = rec;
      s.startedAt = s.lastEventAt = Date.now();
      s.confirmed = false;
      s.segments = [];
      s.deliveredWords = 0;
      clearPhrase();
      const current = () => s.rec === rec;

      rec.onstart = () => {
        if (!current()) return;
        s.confirmed = true;
        s.lastEventAt = Date.now();
        setIsListening(true);
      };

      rec.onresult = (event) => {
        if (!current()) return;
        s.lastEventAt = s.aliveAt = Date.now();
        s.everWorked = true;
        s.emptySessions = 0;
        s.transientErrors = 0;
        s.micLosses = 0;
        // Keep every segment (resultIndex is unreliable on iOS); all of them
        // are delivered together when the session ends.
        const segments: Segment[] = [];
        for (let i = 0; i < event.results.length; i++) {
          const result = event.results[i];
          const transcripts: string[] = [];
          for (let j = 0; j < result.length; j++) transcripts.push(result[j].transcript);
          segments.push({ transcripts, isFinal: result.isFinal });
        }
        s.segments = segments;
        const words = wordsOf(segments);
        if (s.deliveredWords > words.length) {
          s.deliveredWords = words.length;
        }
        const pending = words.slice(s.deliveredWords).join(' ');
        const allFinal = segments.every(p => p.isFinal);
        setInterim(pending);
        // In continuous mode the session doesn't end after a phrase: deliver
        // it once it is final, or once the words stop changing.
        if (rec.continuous) {
          clearPhrase();
          if (hasContent(pending)) {
            s.phraseTimer = setTimeout(
              () => { if (current()) deliverPending(); },
              allFinal ? FINAL_SETTLE_MS : PHRASE_PAUSE_MS,
            );
          }
        }
      };

      rec.onerror = (event) => {
        if (!current()) return;
        const code = event.error;
        if (FATAL_ERRORS.includes(code) || (FATAL_UNTIL_WORKING.includes(code) && !s.everWorked)) return fail(code);
        if (!SILENT_ERRORS.includes(code)) {
          console.warn('Speech recognition error:', code);
          if (++s.transientErrors === MAX_TRANSIENT_ERRORS) setError(code);
        }
        endSession(); // don't rely on onend following an error
      };

      rec.onend = () => { if (current()) endSession(); };

      try {
        rec.start();
      } catch (e) {
        s.rec = null;
        scheduleRestart(1000);
      }
    };

    /** iOS with read-back: listens once a fresh mic is known to deliver sound. */
    const openMicAndListen = async () => {
      s.opening = true;
      const result = await mic.open(() => micLost('muted'));
      if (result === 'cancelled') return; // whoever cancelled it goes on
      s.opening = false;
      if (!s.wanted || s.muted) return;
      if (result === 'denied') return fail('not-allowed');
      if (result === 'silent') return fail('mic-silent');
      if (result === 'dead') return fail('interrupted');
      s.aliveAt = Date.now();
      startSession();
    };

    /** The held mic stopped delivering sound: the recognizer hears nothing either. */
    const micLost = (why: string) => {
      if (!s.wanted || s.muted || s.opening) return;
      logVoiceEvent('mic-lost', { why });
      deliverPending(); // may start a read-back, which opens a fresh mic itself
      if (!s.wanted || s.muted) return;
      kill();
      mic.close();
      if (++s.micLosses > MAX_MIC_LOSSES) return fail('interrupted');
      startSession();
    };

    /**
     * Stops listening while the app speaks. Muting resolves once the
     * recognizer and the mic are let go: speak only then.
     */
    const setMuted = (muted: boolean): void | Promise<void> => {
      if (muted === s.muted) return s.released ?? undefined;
      s.muted = muted;
      clearRestart();
      if (!muted) {
        // Before the release was over: what it was about to close is closed now.
        if (s.released) { s.released = null; mic.close(); }
        if (s.wanted) scheduleRestart(LISTEN_AFTER_SPEECH_MS);
        return;
      }
      // Turned on while voice mode runs: hold a mic from here on.
      s.holdMic = shouldUseContinuousMode();
      if (s.holdMic) mic.prepare();
      const rec = s.rec;
      kill();
      s.opening = false;
      const released = new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          if (rec) rec.onend = rec.onerror = null;
          if (s.released === released) mic.close();
          setTimeout(() => { if (s.released === released) s.released = null; resolve(); }, SPEAK_AFTER_RELEASE_MS);
        };
        const timer = setTimeout(finish, rec ? RELEASE_TIMEOUT_MS : 0);
        if (rec) rec.onend = rec.onerror = finish;
      });
      s.released = released;
      return released;
    };

    /** Safety net: replaces a session that never started or went quiet for long. */
    const watchdog = () => {
      if (!s.wanted || s.muted || s.opening) return;
      if (s.holdMic && mic.isOpen()) {
        if (mic.isAlive()) s.aliveAt = Date.now();
        else if (Date.now() - s.aliveAt > DEAD_MIC_MS) return micLost('silent');
      }
      if (!s.rec) {
        if (!s.restartTimer) startSession();
        return;
      }
      const now = Date.now();
      if (!s.confirmed && now - s.startedAt > START_TIMEOUT_MS) {
        kill();
        startSession();
      } else if (!s.rec.continuous && now - s.lastEventAt > SILENCE_TIMEOUT_MS) {
        // (A continuous session is quiet whenever the user is; leave it.)
        kill();
        startSession();
      }
    };

    const start = () => {
      setError(null);
      if (!getRecognitionCtor()) {
        setError('unsupported');
        return;
      }
      clearRestart();
      kill();
      Object.assign(s, { wanted: true, muted: false, released: null, opening: false, micLosses: 0, everWorked: false, quickEnds: 0, emptySessions: 0, transientErrors: 0 });
      setIsRecording(true);
      s.holdMic = shouldUseContinuousMode() && (isReadBackEnabled() || hasSpoken());
      if (s.holdMic) mic.prepare(); else mic.release();
      logVoiceEvent('voice-on', { holdMic: s.holdMic });
      // iOS only lets the page speak after it spoke from a tap. Listen once
      // that has played: it would interrupt the mic like any speech.
      if (isReadBackEnabled()) {
        const run = ++s.run;
        if (unlockSpeech(() => { if (s.run === run) setMuted(false); })) s.muted = true;
      }
      // Start in the tap where possible; check the permission alongside.
      navigator.permissions?.query({ name: 'microphone' as PermissionName })
        .then(status => { if (status.state === 'denied' && s.wanted && !s.everWorked) fail('not-allowed'); })
        .catch(() => { /* Permissions API or 'microphone' not supported */ });
      startSession();
    };

    const stop = () => {
      s.wanted = false;
      s.run++;
      s.muted = s.opening = false;
      clearRestart();
      kill();
      mic.release();
      setIsRecording(false);
    };

    return { start, stop, watchdog, setMuted };
  }, [s]);

  useEffect(() => {
    const timer = setInterval(ctl.watchdog, 1000);
    return () => {
      clearInterval(timer);
      ctl.stop();
    };
  }, [ctl]);

  // A language change takes effect from the next session.

  const onResult = useCallback((callback: (result: VoiceResult) => void) => {
    resultCallbackRef.current = callback;
  }, []);

  const startRecording = useCallback(async () => ctl.start(), [ctl]);
  const stopRecording = useCallback(async () => ctl.stop(), [ctl]);

  return {
    isRecording,
    startRecording,
    stopRecording,
    error,
    interim,
    isListening,
    lastHeard,
    isProcessing: false,
    onResult,
    setMuted: ctl.setMuted,
  };
};
