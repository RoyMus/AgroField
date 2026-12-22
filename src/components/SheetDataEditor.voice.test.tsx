// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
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
  /** What muting returns: the engine letting go of the audio. */
  released: undefined as Promise<void> | undefined,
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
    setMuted: (m: boolean) => { voice.muted.push(m); return m ? voice.released : undefined; },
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
const misses = vi.hoisted(() => ({ logged: [] as unknown[] }));
vi.mock('@/lib/voice/missLog', () => ({ logMiss: (m: unknown, sheet?: string) => { misses.logged.push({ ...(m as object), sheet }); }, logVoiceEvent: () => {} }));
vi.mock('@/integrations/supabase/client', () => ({ supabase: { functions: { invoke: async () => ({ data: null, error: null }) } } }));

import '@/i18n';
import { LanguageProvider } from '@/contexts/LanguageContext';
import SheetDataEditor from './SheetDataEditor';

const cell = (v: string) => ({ original: v, modified: null, formatting: {}, saved: false });
// Headers row, two data rows, then an empty row. Columns 6-8 are entered.
let stateColumn = ['', ''];
const makeSheet = () => ({
  sheetName: 'גיליון',
  values: [
    ['שורה', 'b', 'c', 'd', 'e', '', 'שתיל', 'מצב', 'הערות', '', 'z'],
    ['1', '', '', '', '', '', '', stateColumn[0], '', '', ''],
    ['2', '', '', '', '', '', '', stateColumn[1], '', '', ''],
    ['3', '', '', '', '', '', '', '', '', '', ''],
    ['יעד', '', '', '', '', '', '5-10', '', '', '', ''],
    ['ממוצע', '', '', '', '', '', '', '', '', '', ''],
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

/** Number formats the sheet has per row of column 6 ("שתיל"), for the Sheets API stub. */
let sheetPatterns: (string | undefined)[] = [];
const fetchMock = vi.fn(async (_url: string) => ({
  ok: true,
  json: async () => ({ sheets: [{ data: [{ rowData: sheetPatterns.map(p => ({ values: [p ? { userEnteredFormat: { numberFormat: { type: 'NUMBER', pattern: p } } } : {}] })) }] }] }),
}));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  localStorage.setItem('agrofield_language', 'he');
  tts.spoken = [];
  voice.busy = false;
  voice.listeners.clear();
  voice.muted = [];
  saves = 0;
  misses.logged = [];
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
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); sheetPatterns = []; });

describe('voice entry in number columns', () => {
  afterEach(() => { stateColumn = ['', '']; });

  it('a number is saved and the next column announced', async () => {
    await say({ kind: 'number', value: '7' });
    expect(value(1, 6)).toBe('7');
    expect(tts.spoken).toEqual(['7, מצב']);
  });

  it('words that are no number are not written: "לא הבנתי", logged, same cell', async () => {
    await say({ kind: 'text', text: 'מתי אם ועשו' });
    await flush(5000);
    expect(value(1, 6)).toBe('');
    expect(tts.spoken).toHaveLength(1);
    expect(tts.spoken[0]).toMatch(/לא הבנתי|catch that/); // "say it again", in the UI language
    expect(misses.logged).toEqual([{ heard: 'מתי אם ועשו', column: 'שתיל', sheet: 'file' }]);
    await flush(READ_MS);
    await say({ kind: 'number', value: '210' }); // said again: same cell
    expect(value(1, 6)).toBe('210');
  });

  it('a number written by voice is logged with what was heard', async () => {
    await say({ kind: 'number', value: '100', heard: 'מהיה' });
    expect(value(1, 6)).toBe('100');
    expect(misses.logged).toEqual([{ heard: 'מהיה', column: 'שתיל', wrote: '100', sheet: 'file' }]);
  });

  it('a notes column takes text', async () => {
    await say({ kind: 'command', command: 'skip', rest: '' });
    await flush(READ_MS);
    await say({ kind: 'command', command: 'skip', rest: '' });
    await flush(READ_MS);
    await say({ kind: 'text', text: 'עלה צהוב' });
    await flush(4000); // text waits for 3 s of silence
    expect(value(1, 8)).toBe('עלה צהוב');
    expect(misses.logged).toEqual([]);
  });
});

describe('read-back', () => {
  it('waits for the engine to let go of the audio, then listens again', async () => {
    let release = () => {};
    voice.released = new Promise<void>(r => { release = r; });
    tts.spoken = []; voice.muted = [];
    await say({ kind: 'number', value: '7' });
    await flush(100);
    expect(voice.muted).toEqual([true]);
    expect(tts.spoken).toEqual([]);
    release();
    await flush(10);
    expect(tts.spoken).toEqual(['7, מצב']);
    await flush(READ_MS);
    expect(voice.muted).toEqual([true, false]);
    voice.released = undefined;
  });
});

describe('voice entry in a column of words', () => {
  beforeAll(() => { stateColumn = ['תקין', 'פגום']; });
  afterAll(() => { stateColumn = ['', '']; });

  it('takes text', async () => {
    await say({ kind: 'command', command: 'skip', rest: '' });
    await flush(READ_MS);
    await say({ kind: 'text', text: 'תקין' });
    await flush(4000);
    expect(value(1, 7)).toBe('תקין');
    expect(misses.logged).toEqual([]);
  });
});

describe('averages', () => {
  it('finishing a row writes no average', async () => {
    for (const v of ['1', '2', '3']) await say({ kind: 'number', value: v }); // row 1: שתיל, מצב, הערות
    await flush(5000);
    expect(value(2, 6)).toBe('');           // now on row 2
    expect(value(5, 6)).toBe('');           // the average row is left alone
    expect((sheet.values[5][6] as { formatting: object }).formatting).toEqual({});
  });
});

describe('decimal places per column', () => {
  const choices = () => [...document.querySelectorAll('[role="group"] button')] as HTMLButtonElement[];
  const pressed = () => choices().filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent);

  it('shows what the sheet has for the column', async () => {
    sheetPatterns = [undefined, '0.0'];
    act(() => root.unmount());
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
    await flush(100);
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain(encodeURIComponent("'גיליון'!G2:G4"));
    expect(pressed()).toEqual(['1']);
  });

  it('choosing one formats every data cell of the column, and only those', async () => {
    const before = saves;
    const two = choices().find(b => b.textContent === '2')!;
    await act(async () => { two.click(); });
    const fmt = (r: number, c: number) => (sheet.values[r][c] as { formatting: { type?: string; pattern?: string }; saved: boolean });
    for (const r of [1, 2, 3]) {
      expect(fmt(r, 6).formatting).toMatchObject({ type: 'number', pattern: '0.00' });
      expect(fmt(r, 6).saved).toBe(false);
    }
    expect(fmt(4, 6).formatting).toEqual({}); // target row
    expect(fmt(5, 6).formatting).toEqual({}); // average row
    expect(fmt(1, 7).formatting).toEqual({}); // other column
    expect(saves).toBe(before + 1);
    expect(pressed()).toEqual(['2']);
  });
});

