import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { transcribeClip, ProviderError } from './providers';

const clip = { file: new File(['x'], 'speech.wav'), language: 'he', prompt: 'דלג, הבא.' };
const reply = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const fetchMock = vi.fn();
const sent = (call: number) => ({
  url: fetchMock.mock.calls[call][0] as string,
  init: fetchMock.mock.calls[call][1] as RequestInit,
  form: fetchMock.mock.calls[call][1].body as FormData,
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('transcribeClip', () => {
  it('uses Groq alone when ElevenLabs has no key', async () => {
    fetchMock.mockResolvedValueOnce(reply({ text: ' 7.2 ', duration: 1, segments: [{ no_speech_prob: 0.1, avg_logprob: -0.2 }] }));
    expect(await transcribeClip(clip, { groq: 'g' })).toEqual(
      { text: '7.2', noSpeechProb: 0.1, avgLogprob: -0.2, duration: 1, provider: 'groq' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sent(0).url).toContain('groq.com');
    expect(sent(0).form.get('prompt')).toBe('דלג, הבא.');
  });

  it('prefers ElevenLabs, with the commands as key terms and numbers as digits', async () => {
    fetchMock.mockResolvedValueOnce(reply({ text: '7.2', words: [
      { type: 'word', logprob: -0.2 }, { type: 'spacing', logprob: -9 }, { type: 'word', logprob: -0.4 }] }));
    const result = await transcribeClip(clip, { elevenLabs: 'e', groq: 'g' });
    expect(result).toMatchObject({ text: '7.2', provider: 'elevenlabs', noSpeechProb: 0 });
    expect(result.avgLogprob).toBeCloseTo(-0.3);
    expect(sent(0).init.headers).toEqual({ 'xi-api-key': 'e' });
    expect(sent(0).form.getAll('keyterms')).toEqual(['דלג', 'הבא']);
    expect(sent(0).form.get('numbers_format')).toBe('digits');
  });

  it('leaves out the digits option for models without it', async () => {
    fetchMock.mockResolvedValueOnce(reply({ text: '7' }));
    await transcribeClip(clip, { elevenLabs: 'e', elevenLabsModel: 'scribe_v2' });
    expect(sent(0).form.get('model_id')).toBe('scribe_v2');
    expect(sent(0).form.has('numbers_format')).toBe(false);
  });

  it.each([
    ['refuses', () => Promise.resolve(reply({ detail: 'quota' }, 401))],
    ['times out', () => Promise.reject(new DOMException('timeout', 'TimeoutError'))],
  ])('falls back to Groq when ElevenLabs %s', async (_name, answer) => {
    fetchMock.mockImplementationOnce(answer).mockResolvedValueOnce(reply({ text: '8' }));
    expect(await transcribeClip(clip, { elevenLabs: 'e', groq: 'g' })).toMatchObject({ text: '8', provider: 'groq' });
  });

  it('reports the status and wait time when the last service fails', async () => {
    fetchMock.mockResolvedValueOnce(reply({}, 429, { 'retry-after': '12' }));
    const error = await transcribeClip(clip, { groq: 'g' }).catch(e => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ status: 429, retryAfter: 12 });
  });
});
