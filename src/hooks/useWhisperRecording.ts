import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import type { MicVAD } from '@ricky0123/vad-web';
import { voiceLog } from '@/lib/voice/debugLog';
import { classifyTranscript } from '@/lib/voice/classify';
import { cleanTranscript, transcribe, TranscribeError, SAMPLE_RATE } from '@/lib/voice/whisper';
import type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';

/*
 * How it works
 * ------------
 * The app owns the microphone: one getUserMedia stream for as long as voice
 * mode is used, no speech-recognition sessions to start and restart. A
 * voice-activity detector (Silero VAD, running on the phone) cuts the stream
 * into utterances; each one is sent to the `transcribe` edge function (Groq
 * Whisper) and the transcripts are delivered in the order they were spoken.
 *
 * Turning voice mode off only pauses the detector; the microphone is released
 * after RELEASE_AFTER_MS, so turning it back on soon after is instant and
 * never has to reopen the mic.
 *
 * While the app reads a value aloud it mutes input (setMuted): the detector is
 * disconnected from the mic so the read-back isn't heard as input, but the mic
 * itself stays open (no audio-session switching, which used to leave iOS deaf).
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
// While listening, log the mic level and the detector's highest speech
// probability this often (diagnostics: "it doesn't hear me").
const LEVEL_LOG_MS = 4000;
// Longer clips are dropped (constant noise, not dictation): the server takes ~30 s.
const MAX_CLIP_SECONDS = 25;
// After a read-back ends, wait this long before listening again (echo tail).
const UNMUTE_DELAY_MS = 150;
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
    levelPeak: 0,             // loudest sample since the last level log
    levelProb: 0,             // highest speech probability since then
    levelLoggedAt: 0,
    muted: false,             // the app is speaking (read-back): ignore input
    unmuteTimer: null as ReturnType<typeof setTimeout> | null,
    ctx: null as AudioContext | null,
    stream: null as MediaStream | null,
    vad: null as MicVAD | null,
    loading: false,
    releaseTimer: null as ReturnType<typeof setTimeout> | null,
    // Transcripts are delivered in order: each clip waits for the one before.
    chain: Promise.resolve(),
    clip: 0,
    failures: 0,
    rateLimitedUntil: 0,
  }).current;

  const ctl = useMemo(() => {
    const clearRelease = () => {
      if (s.releaseTimer) clearTimeout(s.releaseTimer);
      s.releaseTimer = null;
    };

    /** Releases the microphone and everything built on it. */
    const release = (why: string) => {
      clearRelease();
      voiceLog(`release mic (${why})`);
      const { vad, stream, ctx } = s;
      s.vad = null;
      s.stream = null;
      s.ctx = null;
      setIsListening(false);
      vad?.destroy().catch(() => { /* already gone */ });
      stream?.getTracks().forEach(t => { t.onended = t.onmute = t.onunmute = null; t.stop(); });
      ctx?.close().catch(() => { /* already closed */ });
    };

    const fail = (code: string) => {
      console.error('Voice input stopped:', code);
      voiceLog(`FAIL: ${code} (voice mode off)`);
      s.wanted = false;
      release('fail');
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
      const id = ++s.clip;
      const seconds = audio.length / SAMPLE_RATE;
      if (seconds > MAX_CLIP_SECONDS) {
        voiceLog(`clip #${id} dropped: ${seconds.toFixed(1)}s is too long`);
        return;
      }
      if (Date.now() < s.rateLimitedUntil) {
        voiceLog(`clip #${id} dropped: rate limited`);
        setError('rate-limited');
        return;
      }
      voiceLog(`clip #${id}: ${seconds.toFixed(2)}s, sending`);
      const sentAt = Date.now();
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
          voiceLog(`clip #${id} (${Date.now() - sentAt}ms): ${JSON.stringify(result.text)}`
            + ` nsp=${result.noSpeechProb.toFixed(2)} lp=${result.avgLogprob.toFixed(2)}${text ? '' : ' -> ignored'}`);
          if (text) deliver(text);
          return;
        }
        const code = err instanceof TranscribeError ? err.code : 'network';
        voiceLog(`clip #${id} failed: ${code}`);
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
          voiceLog(`getUserMedia failed: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
          return fail(micErrorCode(e));
        }
        s.stream = stream;
        stream.getAudioTracks().forEach(track => {
          // The mic was taken away (phone call, another app, OS).
          // iOS mutes the track when something else takes the audio input.
          track.onmute = () => voiceLog('mic track muted (by the system)');
          track.onunmute = () => voiceLog('mic track unmuted');
          track.onended = () => {
            if (s.stream !== stream) return;
            voiceLog('mic track ended');
            if (s.wanted) fail('interrupted');
            else release('track ended');
          };
        });
        const { MicVAD } = await import('@ricky0123/vad-web');
        const vad = await MicVAD.new({
          ...VAD_OPTIONS,
          model: 'v5',
          baseAssetPath: ASSET_PATH,
          onnxWASMBasePath: ASSET_PATH,
          audioContext: ctx,
          getStream: async () => stream,
          // Pausing keeps the mic open; release() closes it.
          pauseStream: async () => {},
          resumeStream: async () => stream,
          startOnLoad: false,
          submitUserSpeechOnPause: false,
          ortConfig: (ort) => {
            ort.env.logLevel = 'error';
            ort.env.wasm.numThreads = 1;
          },
          onSpeechEnd: (audio) => { if (s.wanted && !s.muted) onClip(audio); },
          onVADMisfire: () => { if (s.wanted && !s.muted) voiceLog('speech too short, ignored'); },
          onFrameProcessed: (probs, frame) => {
            if (!s.wanted || s.muted) return;
            let peak = s.levelPeak;
            for (let i = 0; i < frame.length; i++) {
              const v = Math.abs(frame[i]);
              if (v > peak) peak = v;
            }
            s.levelPeak = peak;
            if (probs.isSpeech > s.levelProb) s.levelProb = probs.isSpeech;
            const now = Date.now();
            if (now - s.levelLoggedAt < LEVEL_LOG_MS) return;
            if (s.levelLoggedAt) voiceLog(`level: peak ${s.levelPeak.toFixed(3)}, speech ${s.levelProb.toFixed(2)}`);
            s.levelLoggedAt = now;
            s.levelPeak = 0;
            s.levelProb = 0;
          },
        });
        if (s.stream !== stream) {
          // Released while loading.
          vad.destroy().catch(() => {});
          return;
        }
        s.vad = vad;
        const settings = stream.getAudioTracks()[0]?.getSettings?.() ?? {};
        voiceLog(`detector ready (audio ${ctx.sampleRate} Hz, ${ctx.state}; mic ${JSON.stringify(settings)})`);
        if (s.wanted) await resume();
        else scheduleRelease();
      } catch (e) {
        console.error('Voice detector failed to load:', e);
        voiceLog(`detector failed: ${e instanceof Error ? e.message : String(e)}`);
        if (s.wanted) fail('unsupported');
        else release('load failed');
      } finally {
        s.loading = false;
      }
    };

    /** Connects the detector to the mic, unless voice mode is off or muted. */
    const resume = async () => {
      if (!s.vad || !s.ctx || !s.wanted || s.muted) return;
      if (s.ctx.state !== 'running') await s.ctx.resume().catch(() => {});
      await s.vad.start();
      if (!s.wanted || s.muted) {
        s.vad?.pause().catch(() => {});
        return;
      }
      setIsListening(true);
      voiceLog(`listening (audio ${s.ctx.state})`);
    };

    const setMuted = (muted: boolean) => {
      if (s.unmuteTimer) clearTimeout(s.unmuteTimer);
      s.unmuteTimer = null;
      if (muted) {
        if (!s.muted) voiceLog('mute (read-back)');
        s.muted = true;
        s.vad?.pause().catch(() => {});
        setIsListening(false);
        return;
      }
      if (!s.muted) return;
      s.unmuteTimer = setTimeout(() => {
        s.unmuteTimer = null;
        s.muted = false;
        voiceLog('unmute');
        void resume();
      }, UNMUTE_DELAY_MS);
    };

    const scheduleRelease = () => {
      clearRelease();
      s.releaseTimer = setTimeout(() => release('idle'), RELEASE_AFTER_MS);
    };

    const start = () => {
      setError(null);
      const Ctx = getAudioContextCtor();
      if (!isWhisperSupported() || !Ctx) {
        setError('unsupported');
        return;
      }
      voiceLog('== mic tapped: voice mode ON (whisper)');
      clearRelease();
      s.wanted = true;
      s.failures = 0;
      setIsRecording(true);
      if (s.vad) {
        // The mic is still open from earlier: just carry on listening.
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
      if (s.wanted) voiceLog('== voice mode OFF (whisper)');
      s.wanted = false;
      setIsRecording(false);
      setIsListening(false);
      s.vad?.pause().catch(() => {});
      scheduleRelease();
    };

    /** iOS suspends audio when the page is hidden; pick it up again on return. */
    const onVisible = () => {
      if (document.visibilityState === 'visible' && s.wanted && s.ctx && s.ctx.state !== 'running') {
        voiceLog(`page visible, audio was ${s.ctx.state}: resuming`);
        s.ctx.resume().catch(() => {});
      }
    };

    return { start, stop, release, onVisible, setMuted };
  }, [s]);

  useEffect(() => {
    document.addEventListener('visibilitychange', ctl.onVisible);
    return () => {
      document.removeEventListener('visibilitychange', ctl.onVisible);
      ctl.stop();
      ctl.release('unmount');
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
