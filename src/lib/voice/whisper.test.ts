import { describe, it, expect, vi } from 'vitest';

vi.mock('@/integrations/supabase/client', () => ({ supabase: {} }));
import { buildPrompt, cleanTranscript, encodeWav, normalizeLevel } from './whisper';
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
    expect(cleanTranscript(result('שמונה.'))).toBe('שמונה');
    expect(cleanTranscript(result('העלים צהובים.'))).toBe('העלים צהובים');
    expect(cleanTranscript(result('7.5.'))).toBe('7.5');
    expect(cleanTranscript(result(' 7.5 '))).toBe('7.5');
  });
  it('removes thousands separators', () => {
    expect(cleanTranscript(result('1,250'))).toBe('1250');
    expect(cleanTranscript(result('1,250,000.'))).toBe('1250000');
    expect(cleanTranscript(result('3,5'))).toBe('3,5');
  });
  it('converts Thai digits', () => {
    expect(cleanTranscript(result('๑๒.๕'))).toBe('12.5');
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

describe('short commands Whisper is unsure about', () => {
  const isCommand = (t: string) => t === 'דלג';
  it('keeps a lone command word even when Whisper doubts it was speech', () => {
    expect(cleanTranscript(result('דלג.', 0.8, -1.3), isCommand)).toBe('דלג');
  });
  it('still drops other unsure text', () => {
    expect(cleanTranscript(result('שלום', 0.8, -1.3), isCommand)).toBeNull();
  });
  it('still drops known hallucinations', () => {
    expect(cleanTranscript(result('תודה רבה', 0.8, -1.3), () => true)).toBeNull();
  });
});

describe('a number said twice', () => {
  const clean = (text: string) => cleanTranscript({ text, noSpeechProb: 0, avgLogprob: 0 });
  it.each([
    ['שבע. שבע.', 'שבע'], ['12. 12.', '12'], ['7.5. 7.5.', '7.5'],
    ['שבע. שמונה.', 'שבע. שמונה'], ['6.6.', '6.6'],
  ])('%s → %s', (heard, expected) => { expect(clean(heard)).toBe(expected); });
});

describe('normalizeLevel', () => {
  const peak = (a: Float32Array) => Math.max(...Array.from(a, Math.abs));
  it('raises quiet speech to a normal level', () => {
    expect(peak(normalizeLevel(new Float32Array([0.1, -0.2, 0.05])))).toBeCloseTo(0.9);
  });
  it('raises very quiet audio by at most 10x', () => {
    expect(peak(normalizeLevel(new Float32Array([0.01, -0.02])))).toBeCloseTo(0.2);
  });
  it('leaves loud audio and silence alone', () => {
    const loud = new Float32Array([0.95, -0.5]);
    expect(normalizeLevel(loud)).toBe(loud);
    expect(peak(normalizeLevel(new Float32Array(4)))).toBe(0);
  });
});

describe('buildPrompt', () => {
  it('lists the command words', () => {
    const prompt = buildPrompt(heConfig.commands);
    for (const w of ['דלג', 'הבא', 'חזור', 'מחק', 'שמור', 'עצור']) expect(prompt).toContain(w);
  });
  it('has no numbers, which Whisper copies into what it hears', () => {
    expect(buildPrompt(heConfig.commands)).not.toMatch(/\d/);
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

describe('transcribe (sign-in)', () => {
  const samples = new Float32Array(1600);
  const okResponse = { data: { text: '8', noSpeechProb: 0, avgLogprob: 0 }, error: null };
  const unauthorized = async () => {
    const { FunctionsHttpError } = await import('@supabase/supabase-js');
    return { data: null, error: new FunctionsHttpError(new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })) };
  };

  it('sends the Google token in a header', async () => {
    const { supabase } = await import('@/integrations/supabase/client');
    const invoke = vi.fn(async () => okResponse);
    Object.assign(supabase, { functions: { invoke } });
    const { transcribe } = await import('./whisper');
    const result = await transcribe(samples, { ...heConfig, getAuthToken: async () => 'tok-1' });
    expect(result.text).toBe('8');
    expect(invoke).toHaveBeenCalledWith('transcribe', expect.objectContaining({ headers: { 'X-Google-Token': 'tok-1' } }));
  });

  it('refreshes the token once when the server rejects it', async () => {
    const { supabase } = await import('@/integrations/supabase/client');
    const invoke = vi.fn().mockResolvedValueOnce(await unauthorized()).mockResolvedValueOnce(okResponse);
    Object.assign(supabase, { functions: { invoke } });
    const getAuthToken = vi.fn(async (force?: boolean) => (force ? 'fresh' : 'stale'));
    const { transcribe } = await import('./whisper');
    await transcribe(samples, { ...heConfig, getAuthToken });
    expect(getAuthToken).toHaveBeenLastCalledWith(true);
    expect(invoke).toHaveBeenLastCalledWith('transcribe', expect.objectContaining({ headers: { 'X-Google-Token': 'fresh' } }));
  });

  it('gives up as unauthorized when still rejected, or when not signed in', async () => {
    const { supabase } = await import('@/integrations/supabase/client');
    Object.assign(supabase, { functions: { invoke: vi.fn(unauthorized) } });
    const { transcribe } = await import('./whisper');
    await expect(transcribe(samples, { ...heConfig, getAuthToken: async () => 'x' })).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(transcribe(samples, { ...heConfig, getAuthToken: async () => null })).rejects.toMatchObject({ code: 'unauthorized' });
  });
});
