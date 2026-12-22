/**
 * Helpers for the server speech-to-text engine (ElevenLabs Scribe or Groq
 * Whisper, through the Supabase edge function `transcribe`).
 */
import { FunctionsHttpError } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { normalizeHebrew } from './hebrewNumbers';
import type { CommandWords } from './commands';
import type { VoiceRecordingConfig } from './types';

/** Sample rate of the audio the voice-activity detector hands over. */
export const SAMPLE_RATE = 16000;

/**
 * Whisper treats the prompt as text said just before the clip: listing the
 * command words makes it spell commands the way we match them.
 * No sample numbers: Whisper copied their shape into what it heard (230
 * written as 2.230, a stray 0.5 after "7.5. 0.25." in the prompt).
 */
export const buildPrompt = (commands: CommandWords): string => {
  const words = [commands.skip, commands.back, commands.delete, commands.save, commands.stop].flat();
  return `${words.join(', ')}.`;
};

/** Phrases Whisper invents for silence or noise (learned from subtitles). */
const HALLUCINATIONS = [
  'תודה רבה', 'תודה', 'תודה שצפיתם', 'תודה על הצפייה', 'כתוביות', 'תרגום', 'מוזיקה',
  'thank you', 'thanks for watching', 'thank you for watching', 'you', 'bye', 'music',
  'ขอบคุณ', 'ขอบคุณครับ', 'ขอบคุณค่ะ',
];
const normalizeForCompare = (text: string) =>
  normalizeHebrew(text).toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, ' ').trim();
const HALLUCINATION_SET = new Set(HALLUCINATIONS.map(normalizeForCompare));

export interface TranscriptResult {
  text: string;
  noSpeechProb: number;
  avgLogprob: number;
}

/**
 * Turns Whisper's output into something the command/number parsers accept,
 * or null when it is most likely not real speech.
 */
export const cleanTranscript = (
  result: TranscriptResult,
  /** A transcript that is a voice command: kept even when Whisper is unsure it was speech. */
  isCommand: (text: string) => boolean = () => false,
): string | null => {
  let text = result.text.trim();
  // Thai digits (๐–๙) as ASCII digits, which the number parser understands.
  text = text.replace(/[\u0E50-\u0E59]/g, d => String(d.charCodeAt(0) - 0x0E50));
  // Whisper writes 1250 as "1,250"; the number parser would read 1.250.
  text = text.replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  // Said twice, as two sentences ("שבע. שבע."): keep one. Without the final
  // period, "שבע. שבע" would read as 7.7.
  text = text.replace(/^(.+?)[.!?]\s+\1[.!?]$/u, '$1');
  // Whisper ends sentences with punctuation; a field value shouldn't have it.
  text = text.replace(/[.,!?;:\u2026\u05C3]+$/u, '').trim();
  if (HALLUCINATION_SET.has(normalizeForCompare(text))) return null;
  // The usual Whisper rule for "this was silence". Whisper is often unsure
  // about a single short word, so a lone command word is kept: dropping a
  // real "דלג" costs more than a rare misheard one.
  if (result.noSpeechProb > 0.6 && result.avgLogprob < -1 && !isCommand(text)) return null;
  return text;
};

// Quiet clips are raised to this peak level, by at most MAX_GAIN.
const TARGET_PEAK = 0.9;
const MAX_GAIN = 10;

/**
 * Raises a quiet clip to a normal level. iPhone voice processing, and
 * speaking from a distance, make speech quiet, and Whisper recognizes quiet
 * speech less well.
 */
export const normalizeLevel = (samples: Float32Array): Float32Array => {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  if (peak === 0 || peak >= TARGET_PEAK) return samples;
  const gain = Math.min(TARGET_PEAK / peak, MAX_GAIN);
  return samples.map(v => v * gain);
};

/** Encodes mono float samples (-1..1) as a 16-bit PCM WAV file. */
export const encodeWav = (samples: Float32Array, sampleRate = SAMPLE_RATE): Blob => {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);      // fmt chunk size
  view.setUint16(20, 1, true);       // PCM
  view.setUint16(22, 1, true);       // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true);       // block align
  view.setUint16(34, 16, true);      // bits per sample
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
};

export class TranscribeError extends Error {
  constructor(public code: 'not-configured' | 'unauthorized' | 'rate-limited' | 'network' | 'upstream', public retryAfter?: number) {
    super(code);
  }
}

let lastProvider: string | null = null;
/** The service that transcribed the last utterance ("elevenlabs", "groq"), for the voice log. */
export const getLastProvider = () => lastProvider;

/** Sends one utterance to the `transcribe` edge function. */
export const transcribe = async (
  samples: Float32Array,
  config: VoiceRecordingConfig,
): Promise<TranscriptResult> => {
  const wav = encodeWav(normalizeLevel(samples));
  try {
    return await transcribeOnce(wav, config, false);
  } catch (e) {
    // The saved token may have expired or been revoked: refresh it once.
    if (e instanceof TranscribeError && e.code === 'unauthorized' && config.getAuthToken) {
      return await transcribeOnce(wav, config, true);
    }
    throw e;
  }
};

const transcribeOnce = async (
  wav: Blob,
  config: VoiceRecordingConfig,
  forceRefresh: boolean,
): Promise<TranscriptResult> => {
  const token = await config.getAuthToken?.(forceRefresh);
  if (!token) throw new TranscribeError('unauthorized');
  const form = new FormData();
  form.append('file', wav, 'speech.wav');
  form.append('language', config.speechLang.split('-')[0]);
  form.append('prompt', buildPrompt(config.commands));

  const { data, error } = await supabase.functions.invoke('transcribe', {
    body: form,
    headers: { 'X-Google-Token': token },
  });
  if (error) {
    if (error instanceof FunctionsHttpError) {
      let body: { error?: string; retryAfter?: number } = {};
      try { body = await (error.context as Response).json(); } catch { /* not JSON */ }
      if (body.error === 'not-configured') throw new TranscribeError('not-configured');
      if (body.error === 'unauthorized') throw new TranscribeError('unauthorized');
      if (body.error === 'rate-limited') throw new TranscribeError('rate-limited', body.retryAfter);
      // 404: the function isn't deployed.
      if ((error.context as Response).status === 404) throw new TranscribeError('not-configured');
      throw new TranscribeError('upstream');
    }
    throw new TranscribeError('network');
  }
  lastProvider = data?.provider ?? null;
  return {
    text: String(data?.text ?? ''),
    noSpeechProb: Number(data?.noSpeechProb ?? 0),
    avgLogprob: Number(data?.avgLogprob ?? 0),
  };
};
