// The speech-to-text services behind `transcribe`. No Deno APIs here, so the
// app's tests can run it.

export interface Clip {
  file: File;
  /** ISO-639-1 code. */
  language: string;
  /** The voice commands, comma separated ("דלג, הבא."). */
  prompt: string;
}

export interface Transcript {
  text: string;
  noSpeechProb: number;
  avgLogprob: number;
  duration: number | null;
  provider: "elevenlabs" | "groq";
}

export class ProviderError extends Error {
  constructor(public provider: string, public status: number, detail: string, public retryAfter?: number) {
    super(`${provider} ${status}: ${detail}`);
  }
}

export interface Keys {
  elevenLabs?: string;
  /** Overrides ELEVENLABS_MODEL. */
  elevenLabsModel?: string;
  groq?: string;
}

const ELEVENLABS_URL = "https://api.elevenlabs.io/v1/speech-to-text";
const ELEVENLABS_MODEL = "scribe_v3";
// Someone is waiting to say the next number: past this, use Groq instead.
const ELEVENLABS_TIMEOUT_MS = 6000;

const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
// The full model: noticeably more accurate in Hebrew than the turbo one.
const GROQ_MODEL = "whisper-large-v3";

const failure = async (provider: string, res: Response) =>
  new ProviderError(
    provider,
    res.status,
    (await res.text()).slice(0, 500),
    Number(res.headers.get("retry-after")) || undefined,
  );

const elevenLabs = async (clip: Clip, key: string, model: string): Promise<Transcript> => {
  const form = new FormData();
  form.append("file", clip.file, "speech.wav");
  form.append("model_id", model);
  form.append("language_code", clip.language);
  form.append("tag_audio_events", "false"); // no "(laughter)" in cells
  form.append("temperature", "0");
  // "7.2" rather than words; only v3 knows this option.
  if (model.startsWith("scribe_v3")) form.append("numbers_format", "digits");
  for (const term of clip.prompt.split(/[,.]/).map(t => t.trim()).filter(Boolean)) {
    form.append("keyterms", term);
  }
  const res = await fetch(ELEVENLABS_URL, {
    method: "POST",
    headers: { "xi-api-key": key },
    body: form,
    signal: AbortSignal.timeout(ELEVENLABS_TIMEOUT_MS),
  });
  if (!res.ok) throw await failure("elevenlabs", res);
  const data = (await res.json()) as {
    text?: string;
    audio_duration_secs?: number;
    words?: { type?: string; logprob?: number }[];
  };
  const words = (data.words ?? []).filter(w => w.type === "word");
  return {
    text: (data.text ?? "").trim(),
    noSpeechProb: 0, // not reported; silence comes back as empty text
    avgLogprob: words.length ? words.reduce((sum, w) => sum + (w.logprob ?? 0), 0) / words.length : 0,
    duration: data.audio_duration_secs ?? null,
    provider: "elevenlabs",
  };
};

const groq = async (clip: Clip, key: string): Promise<Transcript> => {
  const form = new FormData();
  form.append("file", clip.file, "speech.wav");
  form.append("model", GROQ_MODEL);
  form.append("language", clip.language);
  form.append("response_format", "verbose_json");
  form.append("temperature", "0");
  if (clip.prompt) form.append("prompt", clip.prompt);
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!res.ok) throw await failure("groq", res);
  const data = (await res.json()) as {
    text?: string;
    duration?: number;
    segments?: { no_speech_prob?: number; avg_logprob?: number }[];
  };
  const segments = data.segments ?? [];
  return {
    text: (data.text ?? "").trim(),
    // The clip is one utterance; take the most pessimistic segment.
    noSpeechProb: segments.length ? Math.max(...segments.map(s => s.no_speech_prob ?? 0)) : 0,
    avgLogprob: segments.length ? Math.min(...segments.map(s => s.avg_logprob ?? 0)) : 0,
    duration: data.duration ?? null,
    provider: "groq",
  };
};

/** ElevenLabs when its key is set, and Groq when it isn't or ElevenLabs fails. */
export const transcribeClip = async (clip: Clip, keys: Keys): Promise<Transcript> => {
  if (keys.elevenLabs) {
    try {
      return await elevenLabs(clip, keys.elevenLabs, keys.elevenLabsModel || ELEVENLABS_MODEL);
    } catch (e) {
      if (!keys.groq) throw e;
      console.error("ElevenLabs failed, using Groq:", e);
    }
  }
  return await groq(clip, keys.groq ?? "");
};
