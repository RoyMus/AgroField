// Speech-to-text for voice input: forwards one short utterance (a WAV clip
// cut by the browser's voice-activity detector) to ElevenLabs Scribe or Groq's
// hosted Whisper (see providers.ts) and returns the transcript.
//
// Setup: supabase secrets set ELEVENLABS_API_KEY=... GROQ_API_KEY=gsk_...
//        Either is enough; with both, Groq is the fallback.
//        ELEVENLABS_STT_MODEL optionally picks another Scribe model.
//        supabase functions deploy transcribe
// Also uses GOOGLE_DRIVE_CLIENT_ID (set for google-drive-auth).
//
// Only signed-in users can use it (the quota is shared): the request
// must carry the user's Google access token in the X-Google-Token header,
// and Google must confirm the token was issued to this app's client ID.
//
// Request: multipart/form-data with
//   file     audio/wav, at most MAX_BYTES
//   language ISO-639-1 code ("he", "en", "th")
//   prompt   optional vocabulary hint (command words, number formats)
// Response: { text, noSpeechProb, avgLogprob, duration, provider }
//   or { error: "not-configured" | "unauthorized" | "rate-limited" | "bad-request" | "upstream", retryAfter? }

import { ProviderError, transcribeClip } from "./providers.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-google-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// 16 kHz, 16-bit mono WAV is 32 KB per second: this allows ~30 s.
const MAX_BYTES = 1_000_000;
const LANGUAGES = new Set(["he", "en", "th"]);
const MAX_PROMPT_CHARS = 400;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

// Tokens Google confirmed, by SHA-256, with when to check again. Saves a
// round trip to Google for every utterance.
const verifiedTokens = new Map<string, number>();
const RECHECK_MS = 10 * 60 * 1000;

const sha256 = async (text: string) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
};

/** True if Google says the access token is live and was issued to our app. */
const isSignedIn = async (token: string, clientId: string): Promise<boolean> => {
  if (!token || token.length > 4096) return false;
  const key = await sha256(token);
  const until = verifiedTokens.get(key);
  if (until && until > Date.now()) return true;
  verifiedTokens.delete(key);

  let info: { aud?: string; azp?: string; expires_in?: string };
  try {
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
    if (!res.ok) return false; // invalid or expired
    info = await res.json();
  } catch (e) {
    console.error("Google tokeninfo failed:", e);
    return false;
  }
  if (info.aud !== clientId && info.azp !== clientId) return false;

  const expiresInMs = Number(info.expires_in ?? 0) * 1000;
  if (verifiedTokens.size > 1000) verifiedTokens.clear();
  verifiedTokens.set(key, Date.now() + Math.min(expiresInMs, RECHECK_MS));
  return true;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "bad-request" }, 405);

  const keys = {
    elevenLabs: Deno.env.get("ELEVENLABS_API_KEY"),
    elevenLabsModel: Deno.env.get("ELEVENLABS_STT_MODEL"),
    groq: Deno.env.get("GROQ_API_KEY"),
  };
  const clientId = Deno.env.get("GOOGLE_DRIVE_CLIENT_ID");
  if ((!keys.elevenLabs && !keys.groq) || !clientId) return json({ error: "not-configured" }, 503);

  if (!(await isSignedIn(req.headers.get("x-google-token") ?? "", clientId))) {
    return json({ error: "unauthorized" }, 401);
  }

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

  try {
    return json(await transcribeClip({ file, language, prompt }, keys));
  } catch (e) {
    console.error("Transcription failed:", e);
    if (e instanceof ProviderError && e.status === 429) {
      return json({ error: "rate-limited", retryAfter: e.retryAfter }, 429);
    }
    return json({ error: "upstream" }, 502);
  }
});
