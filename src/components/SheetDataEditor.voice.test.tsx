// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, Root } from 'react-dom/client';
import type { VoiceResult } from '@/lib/voice/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The voice engine, driven by the test: results are handed in directly. */
const voice = vi.hoisted(() => ({
  onResult: null as ((r: VoiceResult) => void) | null,
  busy: false,
  listeners: new Set<() => void>(),
  setBusy(b: boolean) { voice.busy = b; voice.listeners.forEach(l => l()); },
  muted: [] as boolean[],
}));
vi.mock('@/hooks/useVoiceRecording', async () => {
  const { useSyncExternalStore } = await import('react');
  const subscribe = (l: () => void) => { voice.listeners.add(l); return () => { voice.listeners.delete(l); }; };
  return { useVoiceRecording: () => ({
    isRecording: true,
    startRecording: async () => {},
    stopRecording: async () => {},
    error: null,
    interim: '',
    isListening: true,
    isProcessing: false,
    isHearingSpeech: useSyncExternalStore(subscribe, () => voice.busy),
    lastHeard: null,
    onResult: (cb: (r: VoiceResult) => void) => { voice.onResult = cb; },
    setMuted: (m: boolean) => { voice.muted.push(m); },
  }) };
});
/** Read-backs: recorded, and finished READ_MS after they start. */
const READ_MS = 1000;
const tts = vi.hoisted(() => ({ spoken: [] as string[] }));
vi.mock('@/lib/voice/speak', () => ({
  speak: (text: string, { onDone }: { onDone?: (r: string) => void }) => {
    tts.spoken.push(text);
    setTimeout(() => onDone?.('played'), 1000);
  },
  stopSpeaking: () => {},
  unlockSpeech: () => {},
}));
vi.mock('@/hooks/useGoogleDrive', () => ({ useGoogleDrive: () => ({ getAccessToken: async () => 'token' }) }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { functions: { invoke: async () => ({ data: null, error: null }) } } }));

import '@/i18n';
import { LanguageProvider } from '@/contexts/LanguageContext';
import SheetDataEditor from './SheetDataEditor';

const cell = (v: string) => ({ original: v, modified: null, formatting: {}, saved: false });
// Headers row, two data rows, then an empty row. Columns 6-8 are entered.
const makeSheet = () => ({
  sheetName: 'גיליון',
  values: [
    ['שורה', 'b', 'c', 'd', 'e', '', 'שתיל', 'חנקה', 'אשלגן', '', 'z'],
    ['1', '', '', '', '', '', '', '', '', '', ''],
    ['2', '', '', '', '', '', '', '', '', '', ''],
    ['', '', '', '', '', '', '', '', '', '', ''],
  ].map(r => r.map(cell)),
});

let root: Root;
let sheet: ReturnType<typeof makeSheet>;
let saves: number;
const flush = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const say = async (r: VoiceResult) => { await act(async () => { voice.onResult!(r); }); };
const value = (row: number, col: number) => {
  const c = sheet.values[row][col] as { original: string; modified: string | null };
  return c.modified ?? c.original;
};

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.setItem('agrofield_language', 'he');
  tts.spoken = [];
  voice.busy = false;
  voice.listeners.clear();
  voice.muted = [];
  saves = 0;
  sheet = makeSheet();
  const div = document.createElement('div');
  document.body.appendChild(div);
  root = createRoot(div);
  await act(async () => {
    root.render(createElement(LanguageProvider, null, createElement(SheetDataEditor, {
      sheetData: sheet as never,
      onSaveProgress: () => {}, onSaveToNewSheet: () => {}, onFetchSheetData: () => {},
      handleSaveProgress: () => { saves++; },
      copiedFileId: 'file',
    })));
  });
  await flush(2000); // the first column's announcement
  tts.spoken = [];
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

describe('voice entry: a spoken number is held briefly', () => {
  it('reads the number back, then saves it and announces the next column', async () => {
    await say({ kind: 'number', value: '7' });
    expect(tts.spoken).toEqual(['7']);
    expect(value(1, 6)).toBe('');      // held, not saved yet
    await flush(READ_MS + 1000);
    expect(value(1, 6)).toBe('');      // still in the hold
    await flush(300);
    expect(value(1, 6)).toBe('7');
    expect(tts.spoken).toEqual(['7', 'חנקה']);
  });

  it('a number said again during the hold replaces it', async () => {
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS + 1000);
    await say({ kind: 'number', value: '8' });
    await flush(READ_MS + 1300);
    expect(value(1, 6)).toBe('8');
    expect(value(1, 7)).toBe('');      // not pushed into the next column
    expect(tts.spoken).toEqual(['7', '8', 'חנקה']);
  });

  it('a number after the hold goes to the next column', async () => {
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS + 1300 + READ_MS);
    await say({ kind: 'number', value: '9' });
    await flush(READ_MS + 1300);
    expect(value(1, 6)).toBe('7');
    expect(value(1, 7)).toBe('9');
  });

  it('waits while speech is still being heard', async () => {
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS + 1000);
    await act(async () => { voice.setBusy(true); }); // the user started saying something
    await flush(2000);
    expect(value(1, 6)).toBe('');      // still waiting for it
    await say({ kind: 'number', value: '8' }); // it was a correction
    await act(async () => { voice.setBusy(false); });
    await flush(READ_MS + 1300);
    expect(value(1, 6)).toBe('8');
    expect(value(1, 7)).toBe('');
  });

  it('"דלג" during the hold saves it and moves on at once', async () => {
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS);
    await say({ kind: 'command', command: 'skip', rest: '' });
    expect(value(1, 6)).toBe('7');
    expect(tts.spoken).toEqual(['7', 'חנקה']);
  });

  it('"מחק" during the hold drops it and leaves the cell as it was', async () => {
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS);
    await say({ kind: 'command', command: 'delete', rest: '' });
    await flush(5000);
    expect(value(1, 6)).toBe('');
    expect(value(1, 7)).toBe('');
  });

  it('"חזור" during the hold keeps the number in its cell', async () => {
    await say({ kind: 'number', value: '7' });
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS + 1300 + READ_MS); // saved, now on חנקה
    await say({ kind: 'number', value: '5' });
    await flush(READ_MS);
    await say({ kind: 'command', command: 'back', rest: '' });
    await flush(5000);
    expect(value(1, 6)).toBe('7');
    expect(value(1, 7)).toBe('5');
  });

  it('text said during the hold replaces the number, as text', async () => {
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS);
    await say({ kind: 'text', text: 'עלה צהוב' });
    await flush(4000); // text waits 3 s of silence
    expect(value(1, 6)).toBe('עלה צהוב');
    expect(value(1, 7)).toBe('');
  });

  it('"עצור" during the hold keeps the number', async () => {
    await say({ kind: 'number', value: '7' });
    await flush(READ_MS);
    await say({ kind: 'command', command: 'stop', rest: '' });
    expect(value(1, 6)).toBe('7');
    await flush(5000);
    expect(value(1, 7)).toBe('');
  });

  it('waits for speech still going on at most 3 s past the hold', async () => {
    await say({ kind: 'number', value: '7' });
    await act(async () => { voice.setBusy(true); }); // noise that never ends
    await flush(READ_MS + 1200 + 2500);
    expect(value(1, 6)).toBe('');
    await flush(700);
    expect(value(1, 6)).toBe('7');
  });
});
