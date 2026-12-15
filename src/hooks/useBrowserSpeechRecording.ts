import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { logVoiceEvent as trace } from '@/lib/voice/missLog';
import { isReadBackEnabled } from '@/lib/voice/readBack';
import { classifyTranscript, joinSegments, Segment } from '@/lib/voice/classify';
import type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';

/*
 * How it works (kept deliberately simple)
 * ----------------------------------------
 * Voice mode is a loop of short listening sessions. Each session uses a new
 * recognizer, hears one utterance and ends by itself (continuous = false);
 * its transcript is delivered when it ends, and the next session starts a
 * moment later.
 *
 * The app never stops or aborts a working session (no read-back, no early
 * acceptance, no pausing): on iOS Safari, interrupting sessions and switching
 * audio is what left the mic deaf. The only exceptions are the user turning
 * voice mode off, and a watchdog that replaces a session that never starts
 * or reports nothing for a long time.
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

/** After a read-back, a short pause before listening again, so iOS can hand the audio back to the mic. */
const RESUME_AFTER_SPEECH_MS = 300;
/** Longest wait for a stopped session to end before speaking anyway. */
const RELEASE_TIMEOUT_MS = 800;
/** After the session ended, a moment more before the app speaks. */
const SPEAK_AFTER_RELEASE_MS = 150;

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
    muted: false,       // a value is being read aloud: no session meanwhile
    released: null as Promise<void> | null, // resolves once a muted session let go of the mic
    held: null as MediaStream | null, // mic kept open while voice mode is on (read-back)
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
  }).current;

  const ctl = useMemo(() => {
    const clearRestart = () => {
      if (s.restartTimer) clearTimeout(s.restartTimer);
      s.restartTimer = null;
    };

    const scheduleRestart = (delay: number) => {
      clearRestart();
      s.restartTimer = setTimeout(() => { s.restartTimer = null; startSession(); }, delay);
    };

    /** Drops the current recognizer immediately. Not used in the normal flow. */
    const kill = (why: string, waitFor?: SpeechRecognition) => {
      clearPhrase();
      const rec = s.rec;
      if (rec) trace('kill', { why, lived: Date.now() - s.startedAt, confirmed: s.confirmed });
      s.rec = null;
      setInterim('');
      setIsListening(false);
      if (!rec) return;
      rec.onstart = rec.onresult = null;
      // Keep the end/error handlers of a session the caller waits on.
      if (rec !== waitFor) rec.onerror = rec.onend = null;
      try { rec.abort(); } catch { /* already stopped */ }
    };

    /** Turns voice mode off and shows an error. */
    const fail = (code: string) => {
      console.error('Speech recognition stopped:', code);
      trace('fail', { code });
      s.wanted = false;
      clearRestart();
      kill('fail');
      releaseMic();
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
      trace('heard', { text: alternatives[0].trim() });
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
      trace('end', { lived, confirmed: s.confirmed, segments: segments.length });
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
      if (!s.wanted || s.muted || s.rec) return;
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
      trace('session', { continuous: rec.continuous });
      s.startedAt = s.lastEventAt = Date.now();
      s.confirmed = false;
      s.segments = [];
      s.deliveredWords = 0;
      clearPhrase();
      const current = () => s.rec === rec;

      rec.onstart = () => {
        if (!current()) return;
        s.confirmed = true;
        trace('onstart', { after: Date.now() - s.startedAt, held: !!s.held });
        s.lastEventAt = Date.now();
        setIsListening(true);
      };

      rec.onresult = (event) => {
        if (!current()) return;
        s.lastEventAt = Date.now();
        s.everWorked = true;
        s.emptySessions = 0;
        s.transientErrors = 0;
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
        trace('error', { code, lived: Date.now() - s.startedAt });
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
        trace('start-threw', { message: e instanceof Error ? e.message : String(e) });
        s.rec = null;
        scheduleRestart(1000);
      }
    };

    /** Safety net: replaces a session that never started or went quiet for long. */
    const watchdog = () => {
      if (!s.wanted || s.muted) return;
      if (!s.rec) {
        if (!s.restartTimer) startSession();
        return;
      }
      const now = Date.now();
      if (!s.confirmed && now - s.startedAt > START_TIMEOUT_MS) {
        kill('never-started');
        startSession();
      } else if (!s.rec.continuous && now - s.lastEventAt > SILENCE_TIMEOUT_MS) {
        // (A continuous session is quiet whenever the user is; leave it.)
        kill('silent');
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
      kill('restart-voice');
      trace('voice-on');
      Object.assign(s, { wanted: true, everWorked: false, quickEnds: 0, emptySessions: 0, transientErrors: 0 });
      setIsRecording(true);
      // start() must run synchronously in the tap handler (iOS needs the user
      // gesture), so check the microphone permission alongside it.
      navigator.permissions?.query({ name: 'microphone' as PermissionName })
        .then(status => { if (status.state === 'denied' && s.wanted && !s.everWorked) fail('not-allowed'); })
        .catch(() => { /* Permissions API or 'microphone' not supported */ });
      startSession();
      if (isReadBackEnabled()) holdMic();
    };

    /**
     * With read-back, keep a mic stream open while voice mode is on, like the
     * Whisper engine does (and read-back works there). Field log: once Safari
     * had spoken, every later recognition session on iPhone heard nothing.
     * Holding the mic should keep the page set up to record and play.
     */
    const holdMic = () => {
      if (s.held || !navigator.mediaDevices?.getUserMedia) return;
      const since = Date.now();
      navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
        if (!s.wanted) { stream.getTracks().forEach(t => t.stop()); return; }
        s.held = stream;
        const track = stream.getAudioTracks()[0];
        trace('mic-held', { after: Date.now() - since });
        if (track) {
          track.onmute = () => trace('held-mic-muted');
          track.onunmute = () => trace('held-mic-unmuted');
          track.onended = () => trace('held-mic-ended');
        }
        // A session started before the mic was held: start it afresh.
        if (s.rec && !s.muted && !s.everWorked) {
          kill('mic-held');
          scheduleRestart(RESUME_AFTER_SPEECH_MS);
        }
      }).catch(e => trace('mic-hold-failed', { name: e instanceof Error ? e.name : String(e) }));
    };

    const releaseMic = () => {
      s.held?.getTracks().forEach(t => t.stop());
      s.held = null;
    };

    const stop = () => {
      s.wanted = false;
      s.muted = false;
      clearRestart();
      kill('voice-off');
      releaseMic();
      trace('voice-off');
      setIsRecording(false);
    };

    /**
     * Read-back. Speaking while the recognizer listens left iOS deaf, so the
     * session is ended before the app speaks (what it heard was already
     * delivered) and a fresh one starts once it is done.
     */
    const setMuted = (muted: boolean): void | Promise<void> => {
      if (muted === s.muted) return s.released ?? undefined;
      s.muted = muted;
      trace(muted ? 'mute' : 'unmute');
      if (!muted) {
        if (s.wanted) scheduleRestart(RESUME_AFTER_SPEECH_MS);
        return;
      }
      clearRestart();
      const rec = s.rec;
      if (!rec) return;
      // Speaking before iOS has let go of the mic cut the speech short and
      // left every later session deaf (field log): wait for the session to
      // end, then a little more.
      const since = Date.now();
      const released = new Promise<void>(resolve => {
        let done = false;
        const finish = (how: string) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          trace('released', { how, after: Date.now() - since });
          setTimeout(() => { if (s.released === released) s.released = null; resolve(); }, SPEAK_AFTER_RELEASE_MS);
        };
        const timer = setTimeout(() => finish('timeout'), RELEASE_TIMEOUT_MS);
        rec.onend = () => finish('onend');
        rec.onerror = () => finish('onerror');
      });
      s.released = released;
      kill('mute', rec);
      return released;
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
