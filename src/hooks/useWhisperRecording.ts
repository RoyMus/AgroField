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
 * The mic is open only while listening. It is closed while the app reads a
 * value aloud (setMuted) and opened afresh afterwards: on iOS, a mic stream
 * left open across speech synthesis kept "listening" but delivered nothing
 * (field log), every time. Turning voice mode off closes the mic too; the
 * detector and audio context stay loaded for RELEASE_AFTER_MS so turning it
 * on is quick.
 *
 * isListening turns on only once the mic actually
 * delivers audio: on an iPhone a fresh mic sometimes delivers only digital
 * silence (field log), so connecting to it doesn't mean it is listening.
 * A watchdog reopens a mic that delivers no audio, or only digital silence;
 * if that doesn't help, voice mode turns off and asks for a tap (a tap lets
 * iOS restart audio).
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
// After a read-back ends, wait this long before opening the mic (echo tail).
const UNMUTE_DELAY_MS = 150;
// While listening, a mic that delivers no audio frames, or only digital
// silence, for this long is reopened (a live mic always has some noise, so
// this is not quiet but a broken mic); after MAX_REOPENS reopens that don't
// bring audio back, voice mode stops and asks for a tap.
const DEAD_MIC_MS = 1500;
const WATCHDOG_INTERVAL_MS = 250;
const MAX_REOPENS = 2;
// A sample below this is digital silence (a live mic always has some noise).
const SILENCE_LEVEL = 1e-5;
// Sound counts as the mic hearing once it lasts this many detector frames
// (32 ms each): the detector's first frame on a fresh mic starts with the
// last few milliseconds of the previous mic, so it has sound even when the
// new mic delivers only silence.
const MIN_AUDIBLE_FRAMES = 2;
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
  const [hearingSpeech, setHearingSpeech] = useState(false);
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
    audibleFrames: 0,         // frames with sound in a row, on the current mic
    reopens: 0,               // mic reopens since audio was last heard
    reopening: false,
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

    const stopTracks = (stream: MediaStream) =>
      stream.getTracks().forEach(t => { t.onended = t.onmute = t.onunmute = null; t.stop(); });

    const closeMic = () => {
      const stream = s.stream;
      s.stream = null;
      if (stream) stopTracks(stream);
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
          pauseStream: async () => closeMic(),
          resumeStream: async () => openMic(),
          startOnLoad: false,
          submitUserSpeechOnPause: false,
          ortConfig: (ort) => {
            ort.env.logLevel = 'error';
            ort.env.wasm.numThreads = 1;
          },
          onSpeechStart: () => { if (s.wanted && !s.muted) setHearingSpeech(true); },
          onVADMisfire: () => setHearingSpeech(false),
          onSpeechEnd: (audio) => {
            setHearingSpeech(false);
            if (s.wanted && !s.muted) onClip(audio);
          },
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
              s.audibleFrames = 0;
              if (!s.silentSince) s.silentSince = now;
              return;
            }
            s.silentSince = 0;
            if (++s.audibleFrames < MIN_AUDIBLE_FRAMES) return;
            s.reopens = 0;
            if (s.awaitingAudio && s.listeningSince) {
              // The mic delivers sound: now it really listens.
              s.awaitingAudio = false;
              setIsListening(true);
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
        // Turned off, or a read-back started, while the mic was opening.
        s.vad?.pause().catch(() => {});
        closeMic();
        return;
      }
      const now = Date.now();
      s.listeningSince = s.lastFrameAt = now;
      s.silentSince = 0;
      s.audibleFrames = 0;
      // isListening turns on once the mic delivers sound.
      s.awaitingAudio = true;
    };

    /** Stops listening without closing the detector. */
    const pauseListening = () => {
      s.listeningSince = 0;
      s.awaitingAudio = false;
      setIsListening(false);
      setHearingSpeech(false);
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

    /** Runs every WATCHDOG_INTERVAL_MS: catches a mic that stopped delivering audio. */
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
    const timer = setInterval(ctl.watchdog, WATCHDOG_INTERVAL_MS);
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
    isHearingSpeech: isRecording && hearingSpeech,
    lastHeard,
    onResult,
    setMuted: ctl.setMuted,
  };
};
