import { describe, it, expect, vi } from 'vitest';

vi.mock('@/integrations/supabase/client', () => ({ supabase: {} }));
import { buildPrompt, cleanTranscript, encodeWav } from './whisper';
import { classifyTranscript } from './classify';

const result = (text: string, noSpeechProb = 0.01, avgLogprob = -0.2) => ({ text, noSpeechProb, avgLogprob });

const heConfig = {
  speechLang: 'he-IL',
  numberWords: {},
  decimalWord: 'נקודה',
  commands: { skip: ['דלג', 'הבא'], back: ['חזור'], delete: ['מחק'], save: ['שמור'], stop: ['עצור'] },
};

describe('cleanTranscript', () => {
  it('keeps normal speech', () => {
    expect(cleanTranscript(result('שמונה.'))).toBe('שמונה.');
    expect(cleanTranscript(result(' 7.5 '))).toBe('7.5');
  });
  it('removes thousands separators', () => {
    expect(cleanTranscript(result('1,250'))).toBe('1250');
    expect(cleanTranscript(result('1,250,000.'))).toBe('1250000.');
    expect(cleanTranscript(result('3,5'))).toBe('3,5');
  });
  it('drops silence and subtitle hallucinations', () => {
    expect(cleanTranscript(result('תודה רבה.'))).toBeNull();
    expect(cleanTranscript(result('Thank you.'))).toBeNull();
    expect(cleanTranscript(result('...'))).toBeNull();
    expect(cleanTranscript(result('שלום', 0.9, -1.5))).toBeNull();
  });
});

describe('Whisper output through the classifier', () => {
  it.each([
    ['12.', { kind: 'number', value: '12' }],
    ['7.5', { kind: 'number', value: '7.5' }],
    ['שמונה.', { kind: 'number', value: '8' }],
    ['הבא.', { kind: 'command', command: 'skip' }],
    ['שמור!', { kind: 'command', command: 'save' }],
  ])('%s', (text, expected) => {
    expect(classifyTranscript([cleanTranscript(result(text))!], heConfig)).toMatchObject(expected);
  });
});

describe('buildPrompt', () => {
  it('lists the command words', () => {
    const prompt = buildPrompt(heConfig.commands);
    for (const w of ['דלג', 'הבא', 'חזור', 'מחק', 'שמור', 'עצור']) expect(prompt).toContain(w);
  });
});

describe('encodeWav', () => {
  it('writes a 16-bit mono PCM header', async () => {
    const blob = encodeWav(new Float32Array([0, 1, -1]), 16000);
    const view = new DataView(await blob.arrayBuffer());
    expect(blob.size).toBe(44 + 6);
    expect(String.fromCharCode(...new Uint8Array(await blob.slice(0, 4).arrayBuffer()))).toBe('RIFF');
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getInt16(46, true)).toBe(32767);
    expect(view.getInt16(48, true)).toBe(-32768);
  });
});
