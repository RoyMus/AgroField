import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import type { MicVAD } from '@ricky0123/vad-web';
import { classifyTranscript } from '@/lib/voice/classify';
import { matchCommand, tokenize } from '@/lib/voice/commands';
import { cleanTranscript, transcribe, TranscribeError, SAMPLE_RATE } from '@/lib/voice/whisper';
import type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';

/*
 * How it works
 * ------------
 * The app records the microphone itself (getUserMedia), with no
 * speech-recognition sessions to start and restart. A voice-activity detector
 * (Silero VAD, running on the phone) cuts the audio into utterances; each one
 * is sent to the `transcribe` edge function (Groq Whisper) and the
 * transcripts are delivered in the order they were spoken.
 *
 * While the app reads a value aloud (setMuted) the mic stays open but is
 * disconnected from the detector, so the read-back is never transcribed and
 * listening resumes at once afterwards. On iOS a mic left open across speech
 * synthesis can go dead (field log): if no sound arrives right after a
 * read-back, a fresh mic is opened (POST_SPEECH_CHECK_MS). Turning voice mode
 * off closes the mic; the detector and audio context stay loaded for
 * RELEASE_AFTER_MS so turning it on is quick.
 *
 * A watchdog reopens the mic if it delivers no audio, or only digital
 * silence, while listening; if that doesn't help, voice mode turns off and
 * asks for a tap (a tap lets iOS restart audio).
 */

// Where scripts/copy-vad-assets.mjs puts the model, worklet and ONNX runtime.
const ASSET_PATH = '/vad/';
// Keep the mic open this long after voice mode is turned off.
const RELEASE_AFTER_MS = 60_000;
// Utterance detection. Thresholds are the library's defaults for Silero v5
// (stricter ones missed most words on an iPhone, whose voice processing
// makes speech quiet). Generous padding before the detected start keeps the
// beginning of words; a short end-of-speech pause keeps number entry quick;
// a low minimum lets short words ("הבא", "די") through.
const VAD_OPTIONS = {
  positiveSpeechThreshold: 0.3,
  negativeSpeechThreshold: 0.25,
  redemptionMs: 700,
  preSpeechPadMs: 600,
  minSpeechMs: 90,
};
// Longer clips are dropped (constant noise, not dictation): the server takes ~30 s.
const MAX_CLIP_SECONDS = 25;
// After a read-back ends, wait this long before listening again (echo tail).
const UNMUTE_DELAY_MS = 150;
// After a read-back, a mic that has delivered no sound within this long is
// taken to have been killed by iOS and replaced with a fresh one.
const POST_SPEECH_CHECK_MS = 400;
// While listening, a mic that delivers no audio frames, or only digital
// silence, for this long is reopened; after MAX_REOPENS reopens that don't
// bring audio back, voice mode stops and asks for a tap.
const DEAD_MIC_MS = 2500;
const MAX_REOPENS = 2;
// A sample below this is digital silence (a live mic always has some noise).
const SILENCE_LEVEL = 1e-5;
// Failed requests in a row before telling the user.
const MAX_FAILURES = 2;

const AUDIO_CONSTRAINTS: MediaStreamConstraints = {
  audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

const getAudioContextCtor = (): typeof AudioContext | undefined =>
  typeof window === 'undefined'
    ? undefined
    : window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;

export const isWhisperSupported = () =>
  typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && !!getAudioContextCtor();

const micErrorCode = (e: unknown): string => {
  const name = e instanceof DOMException || e instanceof Error ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'not-allowed';
  if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'AbortError') return 'audio-capture';
  return 'audio-capture';
};

export const useWhisperRecording = (config: VoiceRecordingConfig): UseVoiceRecordingReturn => {
  const [isRecording, setIsRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isListening, setIsListening] = useState(false);
  const [pending, setPending] = useState(0);
  const [lastHeard, setLastHeard] = useState<{ text: string; at: number } | null>(null);

  const configRef = useRef(config);
  configRef.current = config;
  const resultCallbackRef = useRef<((result: VoiceResult) => void) | null>(null);

  const s = useRef({
    wanted: false,            // voice mode is on (user intent)
    listeningSince: 0,        // when the detector was last connected to a mic (0: not listening)
    lastFrameAt: 0,           // last audio frame processed
    silentSince: 0,           // start of the current run of all-silent frames (0: not silent)
    reopens: 0,               // mic reopens since audio was last heard
    reopening: false,
    heardSinceResume: false,  // the mic delivered sound since listening last resumed
    checkTimer: null as ReturnType<typeof setTimeout> | null,
    muted: false,             // the app is speaking (read-back): ignore input
    unmuteTimer: null as ReturnType<typeof setTimeout> | null,
    ctx: null as AudioContext | null,
    stream: null as MediaStream | null,
    vad: null as MicVAD | null,
    loading: false,
    releaseTimer: null as ReturnType<typeof setTimeout> | null,
    // Transcripts are delivered in order: each clip waits for the one before.
    chain: Promise.resolve(),
    failures: 0,
    rateLimitedUntil: 0,
  }).current;

  const ctl = useMemo(() => {
    const clearRelease = () => {
      if (s.releaseTimer) clearTimeout(s.releaseTimer);
      s.releaseTimer = null;
    };

    /** Releases the microphone and everything built on it. */
    const release = () => {
      clearRelease();
      const { vad, ctx } = s;
      s.vad = null;
      s.ctx = null;
      s.listeningSince = 0;
      setIsListening(false);
      closeMic();
      vad?.destroy().catch(() => { /* already gone */ });
      ctx?.close().catch(() => { /* already closed */ });
    };

    /** Makes a freshly opened stream the current one. */
    const attachMic = (stream: MediaStream) => {
      s.stream = stream;
      stream.getAudioTracks().forEach(track => {
        // The mic was taken away (phone call, another app, the OS).
        track.onended = () => {
          if (s.stream !== stream) return;
          if (s.wanted && !s.muted) void reopen();
        };
      });
      const m: MediaTrackSettings = stream.getAudioTracks()[0]?.getSettings?.() ?? {};
      return stream;
    };

    const openMic = async () => attachMic(await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS));

    const isLive = (stream: MediaStream | null) =>
      !!stream && stream.getAudioTracks().every(t => t.readyState !== 'ended');

    const closeMic = () => {
      const stream = s.stream;
      s.stream = null;
      stream?.getTracks().forEach(t => { t.onended = t.onmute = t.onunmute = null; t.stop(); });
    };

    const fail = (code: string) => {
      console.error('Voice input stopped:', code);
      s.wanted = false;
      release();
      setIsRecording(false);
      setError(code);
    };

    /** A one-word transcript that is a voice command ("דלג", or a near miss). */
    const isLoneCommand = (text: string) => {
      const { commands, speechLang } = configRef.current;
      return tokenize(text).length === 1 && matchCommand(text, commands, speechLang) !== null;
    };

    const deliver = (text: string) => {
      setLastHeard({ text, at: Date.now() });
      const classified = classifyTranscript([text], configRef.current);
      if (classified) resultCallbackRef.current?.(classified);
    };

    /** One utterance from the detector: transcribe it, deliver in order. */
    const onClip = (audio: Float32Array) => {
      const seconds = audio.length / SAMPLE_RATE;
      if (seconds > MAX_CLIP_SECONDS) {
        return;
      }
      if (Date.now() < s.rateLimitedUntil) {
        setError('rate-limited');
        return;
      }
      setPending(n => n + 1);
      const request = transcribe(audio, configRef.current).then(
        result => ({ result, err: null as unknown }),
        err => ({ result: null, err }),
      );
      s.chain = s.chain.then(async () => {
        const { result, err } = await request;
        setPending(n => n - 1);
        if (result) {
          s.failures = 0;
          setError(e => (e === 'network' || e === 'rate-limited' ? null : e));
          const text = cleanTranscript(result, isLoneCommand);
          if (text) deliver(text);
          return;
        }
        const code = err instanceof TranscribeError ? err.code : 'network';
        if (code === 'not-configured') return fail('transcribe-unavailable');
        if (code === 'unauthorized') return fail('signed-out');
        if (code === 'rate-limited') {
          s.rateLimitedUntil = Date.now() + ((err as TranscribeError).retryAfter ?? 20) * 1000;
          setError('rate-limited');
          return;
        }
        if (++s.failures >= MAX_FAILURES) setError('network');
      });
    };

    /** Loads the detector on the already-open mic; runs once per mic. */
    const load = async (ctx: AudioContext, streamPromise: Promise<MediaStream>) => {
      s.loading = true;
      try {
        let stream: MediaStream;
        try {
          stream = await streamPromise;
        } catch (e) {
          return fail(micErrorCode(e));
        }
        attachMic(stream);
        const { MicVAD } = await import('@ricky0123/vad-web');
        const vad = await MicVAD.new({
          ...VAD_OPTIONS,
          model: 'v5',
          baseAssetPath: ASSET_PATH,
          onnxWASMBasePath: ASSET_PATH,
          audioContext: ctx,
          // The stream opened in the tap, unless it was closed meanwhile.
          getStream: async () => s.stream ?? openMic(),
          // Pausing closes the mic; resuming opens a fresh one.
          // Pausing (during a read-back) keeps the mic open; resuming reuses
          // it unless it was closed or the system ended it.
          pauseStream: async () => {},
          resumeStream: async () => (isLive(s.stream) ? s.stream! : openMic()),
          startOnLoad: false,
          submitUserSpeechOnPause: false,
          ortConfig: (ort) => {
            ort.env.logLevel = 'error';
            ort.env.wasm.numThreads = 1;
          },
          onSpeechEnd: (audio) => { if (s.wanted && !s.muted) onClip(audio); },
          onFrameProcessed: (_probs, frame) => {
            if (!s.wanted || s.muted) return;
            const now = Date.now();
            let framePeak = 0;
            for (let i = 0; i < frame.length; i++) {
              const v = Math.abs(frame[i]);
              if (v > framePeak) framePeak = v;
            }
            s.lastFrameAt = now;
            if (framePeak < SILENCE_LEVEL) {
              if (!s.silentSince) s.silentSince = now;
            } else {
              s.silentSince = 0;
              s.reopens = 0;
              s.heardSinceResume = true;
            }
          },
        });
        if (s.ctx !== ctx) {
          // Released while loading.
          vad.destroy().catch(() => {});
          return;
        }
        s.vad = vad;
        if (s.wanted) {
          await resume();
        } else {
          closeMic();
          scheduleRelease();
        }
      } catch (e) {
        console.error('Voice detector failed to load:', e);
        if (s.wanted) fail('unsupported');
        else release();
      } finally {
        s.loading = false;
      }
    };

    /** Connects the detector to the mic (opening it), unless voice mode is off or muted. */
    const resume = async () => {
      if (!s.vad || !s.ctx || !s.wanted || s.muted) return;
      // Called first thing (synchronously) when this runs from a tap: iOS
      // only resumes interrupted audio from a user gesture.
      if (s.ctx.state !== 'running') await s.ctx.resume().catch(() => {});
      try {
        await s.vad.start();
      } catch (e) {
        return fail(micErrorCode(e) === 'not-allowed' ? 'not-allowed' : 'interrupted');
      }
      if (!s.wanted || s.muted) {
        s.vad?.pause().catch(() => {});
        return;
      }
      const now = Date.now();
      s.listeningSince = s.lastFrameAt = now;
      s.silentSince = 0;
      s.heardSinceResume = false;
      setIsListening(true);
    };

    /** Stops listening without closing the detector. */
    const pauseListening = () => {
      s.listeningSince = 0;
      setIsListening(false);
      return s.vad?.pause().catch(() => {});
    };

    /** The mic went dead while listening: close it and open a fresh one. */
    const reopen = async () => {
      if (s.reopening || !s.wanted || s.muted || !s.vad) return;
      if (++s.reopens > MAX_REOPENS) {
        return fail('interrupted');
      }
      s.reopening = true;
      try {
        await pauseListening();
        closeMic();
        await resume();
      } finally {
        s.reopening = false;
      }
    };

    /** Runs every second: catches a mic that stopped delivering audio. */
    const watchdog = () => {
      if (!s.wanted || s.muted || !s.vad || !s.listeningSince || s.reopening) return;
      const now = Date.now();
      if (now - s.lastFrameAt > DEAD_MIC_MS) void reopen();
      else if (s.silentSince && now - s.silentSince > DEAD_MIC_MS) void reopen();
    };

    /** Right after a read-back: replace the mic if iOS killed it while the app spoke. */
    const checkAfterSpeech = () => {
      if (s.checkTimer) clearTimeout(s.checkTimer);
      s.checkTimer = setTimeout(() => {
        s.checkTimer = null;
        if (s.wanted && !s.muted && s.listeningSince && !s.heardSinceResume) void reopen();
      }, POST_SPEECH_CHECK_MS);
    };

    const setMuted = (muted: boolean) => {
      if (s.unmuteTimer) clearTimeout(s.unmuteTimer);
      s.unmuteTimer = null;
      if (s.checkTimer) clearTimeout(s.checkTimer);
      s.checkTimer = null;
      if (muted) {
        s.muted = true;
        void pauseListening();
        return;
      }
      if (!s.muted) return;
      s.unmuteTimer = setTimeout(() => {
        s.unmuteTimer = null;
        s.muted = false;
        void resume().then(() => { if (s.listeningSince) checkAfterSpeech(); });
      }, UNMUTE_DELAY_MS);
    };

    const scheduleRelease = () => {
      clearRelease();
      s.releaseTimer = setTimeout(() => release(), RELEASE_AFTER_MS);
    };

    const start = () => {
      setError(null);
      const Ctx = getAudioContextCtor();
      if (!isWhisperSupported() || !Ctx) {
        setError('unsupported');
        return;
      }
      clearRelease();
      s.wanted = true;
      s.failures = 0;
      s.reopens = 0;
      setIsRecording(true);
      if (s.vad) {
        // The detector is still loaded from earlier: open the mic and listen.
        void resume();
        return;
      }
      if (s.loading) return;
      // Both must be created synchronously inside the tap (iOS user gesture).
      const ctx = new Ctx();
      s.ctx = ctx;
      void ctx.resume().catch(() => {});
      const streamPromise = navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
      void load(ctx, streamPromise);
    };

    const stop = () => {
      s.wanted = false;
      setIsRecording(false);
      void pauseListening();
      closeMic();
      scheduleRelease();
    };

    /** iOS suspends audio when the page is hidden; pick it up again on return. */
    const onVisible = () => {
      if (document.visibilityState === 'visible' && s.wanted && s.ctx && s.ctx.state !== 'running') {
        s.ctx.resume().catch(() => {});
      }
    };

    return { start, stop, release, onVisible, setMuted, watchdog };
  }, [s]);

  useEffect(() => {
    document.addEventListener('visibilitychange', ctl.onVisible);
    const timer = setInterval(ctl.watchdog, 1000);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', ctl.onVisible);
      ctl.stop();
      ctl.release();
    };
  }, [ctl]);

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
    // No live words with this engine; the UI shows "processing" instead.
    interim: '',
    isListening,
    isProcessing: isRecording && pending > 0,
    lastHeard,
    onResult,
    setMuted: ctl.setMuted,
  };
};
