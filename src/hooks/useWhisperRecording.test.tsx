// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, Root } from 'react-dom/client';
import type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Stand-in for MicVAD, behaving like the library: the first start() takes
 * getStream(), later ones resumeStream(); pause() calls pauseStream(). While
 * listening it reports a frame of mic noise every 100 ms (mic: 'live'), of
 * digital silence ('silent'), or nothing ('dead'). Like the library, the first
 * frame on a resumed mic starts with leftover samples from the previous one,
 * so it has sound if that mic was live. speak() hands over an utterance.
 */
type FakeVad = {
  started: number; paused: number; destroyed: boolean; listening: boolean;
  mic: 'live' | 'silent' | 'dead';
  speak: (n?: number) => void;
};
const vadState = vi.hoisted(() => ({ instances: [] as FakeVad[] }));
vi.mock('@ricky0123/vad-web', () => ({
  MicVAD: {
    new: async (opts: {
      onSpeechEnd: (a: Float32Array) => void;
      onFrameProcessed: (p: { isSpeech: number; notSpeech: number }, f: Float32Array) => void;
      getStream: () => Promise<unknown>;
      pauseStream: (s: unknown) => Promise<void>;
      resumeStream: (s: unknown) => Promise<unknown>;
    }) => {
      let stream: unknown = null;
      let timer: ReturnType<typeof setInterval> | null = null;
      let leftover = false;
      const vad = {
        started: 0, paused: 0, destroyed: false, listening: false, mic: 'live' as FakeVad['mic'],
        start: async () => {
          if (vad.listening) return;
          vad.listening = true;
          stream = vad.started++ === 0 ? await opts.getStream() : await opts.resumeStream(stream);
          timer = setInterval(() => {
            if (vad.mic === 'dead') return;
            const sound = vad.mic === 'live' || leftover;
            leftover = false;
            opts.onFrameProcessed({ isSpeech: 0.01, notSpeech: 0.99 }, new Float32Array(512).fill(sound ? 0.01 : 0));
          }, 100);
        },
        pause: async () => {
          if (!vad.listening) return;
          vad.listening = false;
          vad.paused++;
          if (timer) clearInterval(timer);
          leftover = vad.mic === 'live';
          await opts.pauseStream(stream);
        },
        destroy: async () => { vad.destroyed = true; if (timer) clearInterval(timer); },
        speak: (samples = 16000) => opts.onSpeechEnd(new Float32Array(samples)),
      };
      vadState.instances.push(vad);
      return vad;
    },
  },
}));

/** Scripted server replies, keyed by call order. */
const server = vi.hoisted(() => ({ replies: [] as Array<() => Promise<unknown>>, calls: 0 }));
vi.mock('@/lib/voice/whisper', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/voice/whisper')>();
  return {
    ...real,
    transcribe: vi.fn(() => {
      const reply = server.replies[server.calls++];
      return reply ? reply() : Promise.reject(new real.TranscribeError('network'));
    }),
  };
});
vi.mock('@/integrations/supabase/client', () => ({ supabase: {} }));
const cue = vi.hoisted(() => ({ played: 0 }));
vi.mock('@/lib/voice/cue', () => ({ playReadyCue: () => { cue.played++; } }));

import { useWhisperRecording } from './useWhisperRecording';
import { TranscribeError } from '@/lib/voice/whisper';

const config: VoiceRecordingConfig = {
  speechLang: 'he-IL',
  numberWords: {},
  decimalWord: 'נקודה',
  commands: { skip: ['דלג', 'הבא'], back: ['חזור'], delete: ['מחק'], save: ['שמור'], stop: ['עצור'] },
};

const ok = (text: string, delay = 0) => () =>
  new Promise(r => setTimeout(() => r({ text, noSpeechProb: 0, avgLogprob: -0.1 }), delay));

let hook: UseVoiceRecordingReturn;
let results: VoiceResult[];
let root: Root;
let getUserMedia: ReturnType<typeof vi.fn>;
let tracks: Array<{ stop: ReturnType<typeof vi.fn>; onended: (() => void) | null }>;

const Harness = () => {
  hook = useWhisperRecording(config);
  hook.onResult(r => results.push(r));
  return null;
};

const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  vadState.instances = [];
  server.replies = [];
  server.calls = 0;
  cue.played = 0;
  results = [];
  tracks = [];
  getUserMedia = vi.fn(async () => {
    const track = { stop: vi.fn(), onended: null as (() => void) | null };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  (window as unknown as { AudioContext: unknown }).AudioContext = class {
    state = 'running'; sampleRate = 48000;
    resume = vi.fn(async () => {}); close = vi.fn(async () => {});
  };
  root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Harness)));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

// Starts voice mode and waits until the mic is heard (two frames of sound).
const startVoice = async () => {
  await act(async () => { await hook.startRecording(); });
  await flush(250);
};

describe('useWhisperRecording', () => {
  it('opens the mic once and listens', async () => {
    await startVoice();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(hook.isRecording).toBe(true);
    expect(hook.isListening).toBe(true);
    expect(vadState.instances[0].started).toBe(1);
  });

  it('transcribes an utterance and classifies it', async () => {
    await startVoice();
    server.replies.push(ok('שמונה.', 300));
    act(() => vadState.instances[0].speak());
    await flush();
    expect(hook.isProcessing).toBe(true);
    await flush(300);
    expect(results).toEqual([{ kind: 'number', value: '8' }]);
    expect(hook.isProcessing).toBe(false);
    expect(hook.lastHeard?.text).toBe('שמונה');
  });

  it('delivers in the order spoken even if replies come back out of order', async () => {
    await startVoice();
    server.replies.push(ok('12', 500), ok('הבא', 50));
    act(() => { vadState.instances[0].speak(); vadState.instances[0].speak(); });
    await flush(600);
    expect(results).toEqual([{ kind: 'number', value: '12' }, { kind: 'command', command: 'skip', rest: '' }]);
  });

  it('a misheard, unsure "skip" still moves on', async () => {
    await startVoice();
    server.replies.push(() => Promise.resolve({ text: 'דלק.', noSpeechProb: 0.8, avgLogprob: -1.3 }));
    act(() => vadState.instances[0].speak(8000));
    await flush(10);
    expect(results).toEqual([{ kind: 'command', command: 'skip', rest: '' }]);
  });

  it('ignores Whisper hallucinations on noise', async () => {
    await startVoice();
    server.replies.push(ok('תודה רבה.'));
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(results).toEqual([]);
  });

  it('turning off closes the mic; on again opens a fresh one with the detector still loaded', async () => {
    await startVoice();
    await act(async () => { await hook.stopRecording(); });
    expect(hook.isRecording).toBe(false);
    expect(tracks[0].stop).toHaveBeenCalled();
    await flush(5000);
    await startVoice();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(vadState.instances).toHaveLength(1);
    expect(vadState.instances[0].started).toBe(2);
    expect(hook.isListening).toBe(true);
  });

  it('rapid on/off/on taps while loading end up listening with one mic', async () => {
    await act(async () => {
      await hook.startRecording();
      await hook.stopRecording();
      await hook.startRecording();
    });
    await flush(250);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(hook.isListening).toBe(true);
  });

  it('unloads the detector a minute after voice mode is turned off', async () => {
    await startVoice();
    await act(async () => { await hook.stopRecording(); });
    await flush(60_000);
    expect(vadState.instances[0].destroyed).toBe(true);
    await startVoice();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(hook.isListening).toBe(true);
  });

  it('speech after turning off is not sent', async () => {
    await startVoice();
    await act(async () => { await hook.stopRecording(); });
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(server.calls).toBe(0);
  });

  it('reports a denied microphone', async () => {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    await startVoice();
    expect(hook.error).toBe('not-allowed');
    expect(hook.isRecording).toBe(false);
  });

  it('turns off with a clear error when the server is not set up', async () => {
    await startVoice();
    server.replies.push(() => Promise.reject(new TranscribeError('not-configured')));
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(hook.error).toBe('transcribe-unavailable');
    expect(hook.isRecording).toBe(false);
  });

  it('reports network trouble after repeated failures and recovers', async () => {
    await startVoice();
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(hook.error).toBeNull();
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(hook.error).toBe('network');
    expect(hook.isRecording).toBe(true);
    server.replies[2] = ok('5');
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(hook.error).toBeNull();
    expect(results).toEqual([{ kind: 'number', value: '5' }]);
  });

  it('turns off and asks to sign in again when the server rejects the sign-in', async () => {
    await startVoice();
    server.replies.push(() => Promise.reject(new TranscribeError('unauthorized')));
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(hook.error).toBe('signed-out');
    expect(hook.isRecording).toBe(false);
  });

  it('pauses sending while rate limited', async () => {
    await startVoice();
    server.replies.push(() => Promise.reject(new TranscribeError('rate-limited', 10)));
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(hook.error).toBe('rate-limited');
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(server.calls).toBe(1);
    await flush(10_000);
    server.replies[1] = ok('3');
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(results).toEqual([{ kind: 'number', value: '3' }]);
  });

  it('closes the mic while the app speaks and listens on a fresh one after', async () => {
    await startVoice();
    const vad = vadState.instances[0];
    act(() => hook.setMuted!(true));
    await flush();
    expect(vad.paused).toBe(1);
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(hook.isListening).toBe(false);
    act(() => vad.speak()); // the read-back itself
    await flush(10);
    expect(server.calls).toBe(0);
    act(() => hook.setMuted!(false));
    await flush(100);
    expect(vad.started).toBe(1); // not yet: echo tail
    await flush(100);
    expect(vad.started).toBe(2);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(hook.isListening).toBe(false); // connected, no audio yet
    await flush(200);
    expect(hook.isListening).toBe(true);
    expect(cue.played).toBe(2); // voice on, and again after the read-back
    // ...and stays listening (the watchdog sees audio).
    await flush(10_000);
    expect(hook.isListening).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('shows listening, and chimes, only once the mic delivers audio', async () => {
    await act(async () => { await hook.startRecording(); });
    await flush();
    expect(hook.isRecording).toBe(true);
    expect(hook.isListening).toBe(false);
    expect(cue.played).toBe(0);
    await flush(100); // one frame of sound: not yet
    expect(hook.isListening).toBe(false);
    await flush(100);
    expect(hook.isListening).toBe(true);
    expect(cue.played).toBe(1);
    await flush(5000); // once per start, not per frame
    expect(cue.played).toBe(1);
  });

  it('a mic that delivers only silence never shows listening or chimes', async () => {
    await act(async () => { await hook.startRecording(); });
    vadState.instances[0].mic = 'silent';
    await flush(1000);
    expect(hook.isListening).toBe(false);
    expect(cue.played).toBe(0);
  });

  it('a fresh mic after a read-back that delivers only silence never shows listening, despite leftover sound', async () => {
    await startVoice();
    const vad = vadState.instances[0];
    act(() => hook.setMuted!(true));
    await flush(1000);
    vad.mic = 'silent'; // the iPhone glitch: the mic opened after the read-back is silent
    act(() => hook.setMuted!(false));
    await flush(1000);
    expect(vad.started).toBe(2);
    expect(hook.isListening).toBe(false); // its first frame had sound from the last mic
    expect(cue.played).toBe(1); // only the one for voice on
    await flush(1500); // the watchdog reopens the silent mic
    expect(getUserMedia).toHaveBeenCalledTimes(3);
    vad.mic = 'live'; // ...and the fresh one works
    await flush(250);
    expect(hook.isListening).toBe(true);
    expect(cue.played).toBe(2);
  });

  it('a read-back starting while the mic is still opening leaves no mic open', async () => {
    await startVoice();
    act(() => hook.setMuted!(true));
    await flush();
    // A slow mic: opens 400 ms after it is requested.
    getUserMedia.mockImplementationOnce(() => new Promise(r => setTimeout(() => {
      const track = { stop: vi.fn(), onended: null as (() => void) | null };
      tracks.push(track);
      r({ getTracks: () => [track], getAudioTracks: () => [track] });
    }, 400)));
    act(() => hook.setMuted!(false));
    await flush(200); // listening resumes and waits for the mic
    act(() => hook.setMuted!(true)); // the next read-back
    await flush(500);
    expect(tracks).toHaveLength(2);
    expect(tracks[1].stop).toHaveBeenCalled();
    expect(hook.isListening).toBe(false);
  });

  it('reports a mic that can no longer be opened after a read-back', async () => {
    await startVoice();
    act(() => hook.setMuted!(true));
    await flush();
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('busy'), { name: 'NotReadableError' }));
    act(() => hook.setMuted!(false));
    await flush(300);
    expect(hook.isRecording).toBe(false);
    expect(hook.error).toBe('interrupted');
  });

  it('mute then mute again before unmuting stays muted', async () => {
    await startVoice();
    act(() => { hook.setMuted!(true); hook.setMuted!(false); hook.setMuted!(true); });
    await flush(500);
    expect(vadState.instances[0].started).toBe(1);
    expect(hook.isListening).toBe(false);
  });

  it('turning voice off during a read-back keeps it off after', async () => {
    await startVoice();
    act(() => hook.setMuted!(true));
    await act(async () => { await hook.stopRecording(); });
    act(() => hook.setMuted!(false));
    await flush(500);
    expect(vadState.instances[0].started).toBe(1);
    expect(hook.isListening).toBe(false);
  });

  it('reopens the mic when it delivers only silence', async () => {
    await startVoice();
    vadState.instances[0].mic = 'silent';
    await flush(1000);
    expect(getUserMedia).toHaveBeenCalledTimes(1); // brief silence is fine
    await flush(1000);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(hook.isListening).toBe(false);
    vadState.instances[0].mic = 'live'; // the fresh mic works
    await flush(250);
    expect(hook.isListening).toBe(true);
    expect(cue.played).toBe(2); // "speak now" again
    await flush(10_000);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(hook.isRecording).toBe(true);
  });

  it('reopens the mic when audio stops coming, and asks for a tap if that does not help', async () => {
    await startVoice();
    vadState.instances[0].mic = 'dead';
    await flush(2000);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(hook.isRecording).toBe(true);
    await flush(10_000);
    expect(hook.isRecording).toBe(false);
    expect(hook.error).toBe('interrupted');
    // A tap starts over and works.
    await startVoice();
    vadState.instances.at(-1)!.mic = 'live';
    await flush(5000);
    expect(hook.isListening).toBe(true);
  });

  it('a phone call taking the mic: tries a fresh mic', async () => {
    await startVoice();
    act(() => tracks[0].onended?.());
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(hook.isRecording).toBe(true);
  });

  it('a phone call taking the mic for good stops voice mode', async () => {
    await startVoice();
    getUserMedia.mockRejectedValue(Object.assign(new Error('busy'), { name: 'NotReadableError' }));
    act(() => tracks[0].onended?.());
    await flush();
    expect(hook.isRecording).toBe(false);
    expect(hook.error).toBe('interrupted');
  });
});
