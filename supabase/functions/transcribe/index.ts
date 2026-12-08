// Speech-to-text for voice input: forwards one short utterance (a WAV clip
// cut by the browser's voice-activity detector) to Groq's hosted Whisper and
// returns the transcript.
//
// Setup: supabase secrets set GROQ_API_KEY=gsk_...
//        supabase functions deploy transcribe
//
// Request: multipart/form-data with
//   file     audio/wav, at most MAX_BYTES
//   language ISO-639-1 code ("he", "en", "th")
//   prompt   optional vocabulary hint (command words, number formats)
// Response: { text, noSpeechProb, avgLogprob, duration }
//   or { error: "not-configured" | "rate-limited" | "bad-request" | "upstream", retryAfter? }

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const MODEL = "whisper-large-v3-turbo";
// 16 kHz, 16-bit mono WAV is 32 KB per second: this allows ~30 s.
const MAX_BYTES = 1_000_000;
const LANGUAGES = new Set(["he", "en", "th"]);
const MAX_PROMPT_CHARS = 400;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

interface GroqSegment { no_speech_prob?: number; avg_logprob?: number }
interface GroqResponse { text?: string; duration?: number; segments?: GroqSegment[] }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "bad-request" }, 405);

  const apiKey = Deno.env.get("GROQ_API_KEY");
  if (!apiKey) return json({ error: "not-configured" }, 503);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json({ error: "bad-request" }, 400);
  }
  const file = form.get("file");
  const language = String(form.get("language") ?? "");
  const prompt = String(form.get("prompt") ?? "").slice(0, MAX_PROMPT_CHARS);
  if (!(file instanceof File) || file.size === 0 || file.size > MAX_BYTES || !LANGUAGES.has(language)) {
    return json({ error: "bad-request" }, 400);
  }

  const upstream = new FormData();
  upstream.append("file", file, "speech.wav");
  upstream.append("model", MODEL);
  upstream.append("language", language);
  upstream.append("response_format", "verbose_json");
  upstream.append("temperature", "0");
  if (prompt) upstream.append("prompt", prompt);

  let res: Response;
  try {
    res = await fetch(GROQ_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upstream,
    });
  } catch (e) {
    console.error("Groq request failed:", e);
    return json({ error: "upstream" }, 502);
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get("retry-after")) || undefined;
    return json({ error: "rate-limited", retryAfter }, 429);
  }
  if (!res.ok) {
    console.error("Groq error", res.status, (await res.text()).slice(0, 500));
    return json({ error: "upstream" }, 502);
  }

  const data = (await res.json()) as GroqResponse;
  const segments = data.segments ?? [];
  // The clip is one utterance; take the most pessimistic segment.
  const noSpeechProb = segments.length ? Math.max(...segments.map(s => s.no_speech_prob ?? 0)) : 0;
  const avgLogprob = segments.length ? Math.min(...segments.map(s => s.avg_logprob ?? 0)) : 0;
  return json({
    text: (data.text ?? "").trim(),
    noSpeechProb,
    avgLogprob,
    duration: data.duration ?? null,
  });
});
