// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, Root } from 'react-dom/client';
import type { VoiceRecordingConfig, VoiceResult, UseVoiceRecordingReturn } from '@/lib/voice/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Stand-in for MicVAD: tests call speak() to hand over an utterance. */
const vadState = vi.hoisted(() => ({
  instances: [] as Array<{ started: number; paused: number; destroyed: boolean; speak: (n?: number) => void }>,
}));
vi.mock('@ricky0123/vad-web', () => ({
  MicVAD: {
    new: async (opts: { onSpeechEnd: (a: Float32Array) => void }) => {
      const vad = {
        started: 0, paused: 0, destroyed: false,
        start: async () => { vad.started++; },
        pause: async () => { vad.paused++; },
        destroy: async () => { vad.destroyed = true; },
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

const startVoice = async () => {
  await act(async () => { await hook.startRecording(); });
  await flush();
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
    expect(hook.lastHeard?.text).toBe('שמונה.');
  });

  it('delivers in the order spoken even if replies come back out of order', async () => {
    await startVoice();
    server.replies.push(ok('12', 500), ok('הבא', 50));
    act(() => { vadState.instances[0].speak(); vadState.instances[0].speak(); });
    await flush(600);
    expect(results).toEqual([{ kind: 'number', value: '12' }, { kind: 'command', command: 'skip', rest: '' }]);
  });

  it('ignores Whisper hallucinations on noise', async () => {
    await startVoice();
    server.replies.push(ok('תודה רבה.'));
    act(() => vadState.instances[0].speak());
    await flush(10);
    expect(results).toEqual([]);
  });

  it('turning off and on again reuses the open mic', async () => {
    await startVoice();
    await act(async () => { await hook.stopRecording(); });
    expect(hook.isRecording).toBe(false);
    expect(vadState.instances[0].paused).toBe(1);
    await flush(5000);
    await startVoice();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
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
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(hook.isListening).toBe(true);
  });

  it('releases the mic a minute after voice mode is turned off', async () => {
    await startVoice();
    await act(async () => { await hook.stopRecording(); });
    await flush(60_000);
    expect(tracks[0].stop).toHaveBeenCalled();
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

  it('mutes input while the app speaks, without touching the mic', async () => {
    await startVoice();
    const vad = vadState.instances[0];
    act(() => hook.setMuted!(true));
    expect(vad.paused).toBe(1);
    expect(hook.isListening).toBe(false);
    act(() => vad.speak()); // the read-back itself
    await flush(10);
    expect(server.calls).toBe(0);
    act(() => hook.setMuted!(false));
    await flush(100);
    expect(vad.started).toBe(1); // not yet: echo tail
    await flush(100);
    expect(vad.started).toBe(2);
    expect(hook.isListening).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(tracks[0].stop).not.toHaveBeenCalled();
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

  it('a phone call taking the mic stops voice mode', async () => {
    await startVoice();
    act(() => tracks[0].onended?.());
    expect(hook.isRecording).toBe(false);
    expect(hook.error).toBe('interrupted');
  });
});
