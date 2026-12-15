// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/** Minimal speechSynthesis: tests decide when utterances start and end. */
class FakeUtterance {
  lang = ''; voice: unknown = null; volume = 1; rate = 1;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((e: { error: string }) => void) | null = null;
  constructor(public text: string) {}
}
const spoken: FakeUtterance[] = [];
const synth = {
  speaking: false,
  speak: vi.fn((u: FakeUtterance) => { spoken.push(u); }),
  cancel: vi.fn(),
  getVoices: () => [{ lang: 'he-IL', name: 'Carmit' }, { lang: 'en-US', name: 'Sam' }],
};
Object.assign(window, { speechSynthesis: synth, SpeechSynthesisUtterance: FakeUtterance });

const { speak, stopSpeaking, unlockSpeech } = await import('./speak');
const opts = { lang: 'he-IL', langPrefixes: ['he', 'iw'] };

beforeEach(() => { vi.useFakeTimers(); spoken.length = 0; });
afterEach(() => { stopSpeaking(); vi.useRealTimers(); });

describe('speak', () => {
  it('uses a Hebrew voice and reports played', () => {
    const onDone = vi.fn();
    speak('7.5, חנקה', { ...opts, onDone });
    const u = spoken[0];
    expect(u.lang).toBe('he-IL');
    expect(u.voice).toMatchObject({ name: 'Carmit' });
    expect(u.rate).toBe(1.1); // a little faster than normal: less waiting between values
    u.onstart?.();
    u.onend?.();
    expect(onDone).toHaveBeenCalledWith('played');
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('reports failed when speech never starts', () => {
    const onDone = vi.fn();
    speak('שמונה', { ...opts, onDone });
    vi.advanceTimersByTime(1300);
    expect(onDone).toHaveBeenCalledWith('failed');
  });

  it('reports replaced when another read-back takes over, once', () => {
    const first = vi.fn();
    const second = vi.fn();
    speak('אחת', { ...opts, onDone: first });
    spoken[0].onstart?.();
    speak('שתיים', { ...opts, onDone: second });
    spoken[0].onerror?.({ error: 'interrupted' }); // late event from the browser
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith('replaced');
    expect(second).not.toHaveBeenCalled();
  });

  it('stopSpeaking settles the current read-back', () => {
    const onDone = vi.fn();
    speak('אחת', { ...opts, onDone });
    stopSpeaking();
    expect(onDone).toHaveBeenCalledWith('replaced');
  });
});

describe('unlockSpeech', () => {
  const unlocks = () => spoken.filter(u => u.text === ' ');

  it('speaks the silent unlock once per page, and again after a read-back failed to start', () => {
    unlockSpeech();
    unlockSpeech();
    expect(unlocks()).toHaveLength(1);
    expect(unlocks()[0].volume).toBe(0);

    // A read-back that plays keeps the page unlocked.
    speak('אחת', opts);
    spoken[spoken.length - 1].onstart?.();
    spoken[spoken.length - 1].onend?.();
    unlockSpeech();
    expect(unlocks()).toHaveLength(1);

    // One that never starts may mean the page lost the right to speak.
    speak('שתיים', opts);
    vi.advanceTimersByTime(1300);
    unlockSpeech();
    expect(unlocks()).toHaveLength(2);
  });

  it('tells when the unlock has played, once; also if onend never comes', () => {
    stopSpeaking();
    speak('x', opts);
    vi.advanceTimersByTime(1300); // never started: unlock again allowed
    const done = vi.fn();
    expect(unlockSpeech(done)).toBe(true);
    expect(done).not.toHaveBeenCalled();
    unlocks()[unlocks().length - 1].onend?.();
    unlocks()[unlocks().length - 1].onend?.();
    expect(done).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(done).toHaveBeenCalledTimes(1);
    expect(unlockSpeech(done)).toBe(false); // already unlocked: nothing played

    speak('y', opts);
    vi.advanceTimersByTime(1300);
    const late = vi.fn();
    unlockSpeech(late);
    vi.advanceTimersByTime(1000);         // no onend: the timeout settles it
    expect(late).toHaveBeenCalledTimes(1);
  });
});
