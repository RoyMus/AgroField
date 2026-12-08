import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import type { MicVAD } from '@ricky0123/vad-web';
import { classifyTranscript } from '@/lib/voice/classify';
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
 * The mic is open only while listening. It is closed while the app reads a
 * value aloud (setMuted) and opened afresh afterwards: on iOS, a mic stream
 * left open across speech synthesis kept "listening" but delivered nothing
 * (field log). Turning voice mode off closes the mic too.
 *
 * Loading the detector (a 15 MB speech runtime and a 2 MB model) takes
 * seconds on a phone, so with `preload` it is loaded as soon as the editor
 * opens, before the first tap, and kept while the editor stays open; the
 * audio is suspended IDLE_SUSPEND_MS after voice mode is turned off.
 * isListening turns on only once real audio arrives from the mic, so the UI
 * shows "listening" only when it is.
 *
 * A watchdog reopens the mic if it delivers no audio, or only digital
 * silence, while listening; if that doesn't help, voice mode turns off and
 * asks for a tap (a tap lets iOS restart audio).
 */

// Where scripts/copy-vad-assets.mjs puts the model, worklet and ONNX runtime.
const ASSET_PATH = '/vad/';
// Suspend the audio this long after voice mode is turned off.
const IDLE_SUSPEND_MS = 60_000;
// With preload, start loading the detector this long after the editor opens.
const PRELOAD_DELAY_MS = 500;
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

export interface WhisperRecordingOptions {
  /** Load the detector ahead of the first tap, so voice mode starts quickly. */
  preload?: boolean;
}

export const useWhisperRecording = (
  config: VoiceRecordingConfig,
  { preload = false }: WhisperRecordingOptions = {},
): UseVoiceRecordingReturn => {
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
    awaitingAudio: false,     // connected, but no audio from the mic yet
    lastFrameAt: 0,           // last audio frame processed
    silentSince: 0,           // start of the current run of all-silent frames (0: not silent)
    reopens: 0,               // mic reopens since audio was last heard
    reopening: false,
    muted: false,             // the app is speaking (read-back): ignore input
    unmuteTimer: null as ReturnType<typeof setTimeout> | null,
    ctx: null as AudioContext | null,
    stream: null as MediaStream | null,
    vad: null as MicVAD | null,
    loading: null as Promise<void> | null,
    // Mic opened in the tap while the detector was still loading.
    earlyMic: null as Promise<void> | null,
    idleTimer: null as ReturnType<typeof setTimeout> | null,
    // Transcripts are delivered in order: each clip waits for the one before.
    chain: Promise.resolve(),
    failures: 0,
    rateLimitedUntil: 0,
  }).current;

  const ctl = useMemo(() => {
    const clearIdle = () => {
      if (s.idleTimer) clearTimeout(s.idleTimer);
      s.idleTimer = null;
    };

    /** Releases the microphone and everything built on it. */
    const release = () => {
      clearIdle();
      const { vad, ctx } = s;
      s.vad = null;
      s.ctx = null;
      s.loading = null;
      s.listeningSince = 0;
      s.awaitingAudio = false;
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
      return stream;
    };

    const openMic = async () => attachMic(await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS));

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
          const text = cleanTranscript(result);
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

    /** Loads the detector on an audio context; no mic is needed for that. */
    const load = (ctx: AudioContext) => {
      s.ctx = ctx;
      const loading = (async () => {
        try {
          const { MicVAD } = await import('@ricky0123/vad-web');
          const vad = await MicVAD.new({
            ...VAD_OPTIONS,
            model: 'v5',
            baseAssetPath: ASSET_PATH,
            onnxWASMBasePath: ASSET_PATH,
            audioContext: ctx,
            // The mic opened in the tap, if any, else a fresh one.
            getStream: async () => {
              if (s.earlyMic) await s.earlyMic;
              if (!s.wanted) throw new Error('voice mode turned off');
              return s.stream ?? openMic();
            },
            // Pausing closes the mic; resuming opens a fresh one.
            pauseStream: async () => closeMic(),
            resumeStream: async () => openMic(),
            startOnLoad: false,
            submitUserSpeechOnPause: false,
            ortConfig: (ort) => {
              ort.env.logLevel = 'error';
              ort.env.wasm.numThreads = 1;
            },
            onSpeechEnd: (audio) => { if (s.wanted && !s.muted) onClip(audio); },
            onFrameProcessed: (_probs, frame) => onFrame(frame),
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
            scheduleIdle();
          }
        } catch (e) {
          console.error('Voice detector failed to load:', e);
          if (s.ctx !== ctx) return;
          if (s.wanted) fail('unsupported');
          else release(); // try again on the next tap
        } finally {
          if (s.loading === loading) s.loading = null;
        }
      })();
      s.loading = loading;
    };

    const onFrame = (frame: Float32Array) => {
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
        return;
      }
      s.silentSince = 0;
      s.reopens = 0;
      if (s.awaitingAudio && s.listeningSince) {
        // The mic delivers sound: now it is really listening.
        s.awaitingAudio = false;
        setIsListening(true);
      }
    };

    /** Loads the detector ahead of the first tap (the audio stays suspended). */
    const preload = () => {
      const Ctx = getAudioContextCtor();
      if (!isWhisperSupported() || !Ctx || s.ctx) return;
      let ctx: AudioContext;
      try {
        ctx = new Ctx();
      } catch {
        return; // created in the tap instead
      }
      void ctx.suspend?.().catch(() => {});
      load(ctx);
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
        if (!s.wanted) return;
        return fail(micErrorCode(e) === 'not-allowed' ? 'not-allowed' : 'interrupted');
      }
      if (!s.wanted || s.muted) {
        s.vad?.pause().catch(() => {});
        return;
      }
      const now = Date.now();
      s.listeningSince = s.lastFrameAt = now;
      s.silentSince = 0;
      // isListening turns on with the first audio from the mic (onFrame).
      s.awaitingAudio = true;
    };

    /** Stops listening without closing the detector. */
    const pauseListening = () => {
      s.listeningSince = 0;
      s.awaitingAudio = false;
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

    const setMuted = (muted: boolean) => {
      if (s.unmuteTimer) clearTimeout(s.unmuteTimer);
      s.unmuteTimer = null;
      if (muted) {
        s.muted = true;
        void pauseListening();
        return;
      }
      if (!s.muted) return;
      s.unmuteTimer = setTimeout(() => {
        s.unmuteTimer = null;
        s.muted = false;
        void resume();
      }, UNMUTE_DELAY_MS);
    };

    /** A while after voice mode is turned off, let the audio hardware rest. */
    const scheduleIdle = () => {
      clearIdle();
      s.idleTimer = setTimeout(() => {
        s.idleTimer = null;
        if (!s.wanted) s.ctx?.suspend?.().catch(() => {});
      }, IDLE_SUSPEND_MS);
    };

    const start = () => {
      setError(null);
      const Ctx = getAudioContextCtor();
      if (!isWhisperSupported() || !Ctx) {
        setError('unsupported');
        return;
      }
      clearIdle();
      s.wanted = true;
      s.failures = 0;
      s.reopens = 0;
      setIsRecording(true);
      if (s.ctx) {
        // Synchronously, in the tap: iOS resumes audio only from a user gesture.
        if (s.ctx.state !== 'running') s.ctx.resume().catch(() => {});
      } else {
        // Created synchronously inside the tap (iOS user gesture).
        const ctx = new Ctx();
        void ctx.resume().catch(() => {});
        load(ctx);
      }
      if (s.vad) {
        // The detector is loaded: open the mic and listen.
        void resume();
        return;
      }
      // Still loading: open the mic now, so a permission prompt shows at once
      // and the mic is ready when the detector is.
      if (!s.stream && !s.earlyMic) {
        const early = navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS).then(
          stream => {
            // The detector waits for this mic (getStream).
            if (s.wanted) {
              closeMic();
              attachMic(stream);
            } else {
              stream.getTracks().forEach(t => t.stop());
            }
          },
          e => { if (s.wanted) fail(micErrorCode(e)); },
        ).finally(() => { if (s.earlyMic === early) s.earlyMic = null; });
        s.earlyMic = early;
      }
    };

    const stop = () => {
      s.wanted = false;
      setIsRecording(false);
      void pauseListening();
      if (!s.vad) closeMic(); // opened in the tap, detector still loading
      scheduleIdle();
    };

    /** iOS suspends audio when the page is hidden; pick it up again on return. */
    const onVisible = () => {
      if (document.visibilityState === 'visible' && s.wanted && s.ctx && s.ctx.state !== 'running') {
        s.ctx.resume().catch(() => {});
      }
    };

    return { start, stop, release, preload, onVisible, setMuted, watchdog };
  }, [s]);

  useEffect(() => {
    if (!preload) return;
    const timer = setTimeout(ctl.preload, PRELOAD_DELAY_MS);
    return () => clearTimeout(timer);
  }, [ctl, preload]);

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
