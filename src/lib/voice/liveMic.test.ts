// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createLiveMic } from './liveMic';

/** iOS's two capture units (with and without echo cancellation); one can be stuck silent. */
const unit = { stuck: new Set<boolean>(), current: true };
let asked: boolean[];

class FakeAudioContext {
  state = 'running';
  resume = async () => {};
  close = async () => {};
  createMediaStreamSource = () => ({ connect: () => {}, disconnect: () => {} });
  createAnalyser = () => ({
    fftSize: 32,
    getFloatTimeDomainData: (a: Float32Array) => a.fill(unit.stuck.has(unit.current) ? 0 : 0.01),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  unit.stuck.clear();
  vi.stubGlobal('AudioContext', FakeAudioContext);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getUserMedia: async (c: { audio: { echoCancellation: boolean } }) => {
      asked.push(unit.current = c.audio.echoCancellation);
      const track = { readyState: 'live', muted: false, stop: () => {} };
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const open = async (mic: ReturnType<typeof createLiveMic>) => {
  const result = mic.open(() => {});
  await vi.advanceTimersByTimeAsync(10000);
  return result;
};

describe('createLiveMic', () => {
  it('switches to the other audio unit when one is stuck silent, and stays with it', async () => {
    const mic = createLiveMic();
    mic.prepare();
    expect(await open(mic)).toBe('live');
    mic.close();
    unit.stuck.add(true);
    expect(await open(mic)).toBe('live');
    expect(asked).toEqual([true, true, false]);
    mic.release(); // voice mode off and on again
    mic.prepare();
    expect(await open(mic)).toBe('live');
    expect(asked).toEqual([true, true, false, false]);
  });

  it('reports a mic that is silent either way', async () => {
    unit.stuck.add(true).add(false);
    const mic = createLiveMic();
    mic.prepare();
    expect(await open(mic)).toBe('silent');
    expect(asked).toEqual([true, false, true, false]);
    expect(mic.isOpen()).toBe(false);
  });
});
