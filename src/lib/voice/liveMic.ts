/**
 * A microphone known to deliver sound, for the iPhone's own recognizer.
 *
 * On iOS the page's speech is played on the audio session the mic uses, and
 * interrupts it (WebKit bug 218815; fixed in WebKit in November 2026, not yet
 * in Safari 27.3). A recognizer started afterwards can end up on a muted mic:
 * it reports that it started, hears nothing, and WebKit tells the page nothing.
 * getUserMedia uses the same capture unit but can be checked. So after the
 * app has spoken, open a fresh mic, see that it delivers sound, and only then
 * start the recognizer, which joins the running unit.
 */

// A sample below this is digital silence (a live mic always has some noise).
const SILENCE_LEVEL = 1e-5;
const POLL_MS = 50;
// A mic that delivers no sound for this long is replaced.
const LIVE_TIMEOUT_MS = 1200;
const RETRY_DELAY_MS = 300;
const MAX_TRIES = 4;

const CHECK_KEY = 'voiceMicCheck';
/**
 * Field-test switch: "?mic=simple" goes by the mic's muted state alone, with
 * no Web Audio; "?mic=check" (the default) also measures the sound. Kept on
 * the device.
 */
const measuresSound = (() => {
  try {
    const asked = new URLSearchParams(location.search).get('mic');
    if (asked === 'simple' || asked === 'check') localStorage.setItem(CHECK_KEY, asked);
    return localStorage.getItem(CHECK_KEY) !== 'simple';
  } catch { return true; }
})();

const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

/** 'silent': the mic opens but delivers no sound, whatever is tried. */
export type OpenResult = 'live' | 'silent' | 'dead' | 'denied' | 'cancelled';
type Trace = (event: string, detail?: Record<string, unknown>) => void;

export const createLiveMic = (trace: Trace = () => {}) => {
  let ctx: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  let samples = new Float32Array(0);
  // With or without echo cancellation: iOS has a separate audio unit for each,
  // and asking for the other one makes it build a new unit. That is the way
  // out when the current one is stuck delivering silence (field log: opening
  // the same one again never helped). What worked last is tried first.
  let echoCancellation = true;
  // Raised by close() and open(): an open() still under way gives up.
  let generation = 0;

  /** Call inside a tap: iOS lets Web Audio run only from a gesture. */
  const prepare = () => {
    if (!measuresSound || ctx) return;
    try {
      ctx = new AudioContext();
      void ctx.resume().catch(() => {});
    } catch { ctx = null; }
  };

  const drop = () => {
    source?.disconnect();
    source = null;
    analyser = null;
    stream?.getTracks().forEach(t => { t.onmute = t.onended = null; t.stop(); });
    stream = null;
  };

  /** Closes the mic. */
  const close = () => { generation++; drop(); };

  /** Closes the mic and Web Audio (on iOS, Web Audio alone deafens the recognizer). */
  const release = () => {
    close();
    void ctx?.close().catch(() => {});
    ctx = null;
  };

  /** Sound right now? Null when it can't be measured. */
  const hasSound = (): boolean | null => {
    if (!analyser || ctx?.state !== 'running') return null;
    analyser.getFloatTimeDomainData(samples);
    return samples.some(v => Math.abs(v) > SILENCE_LEVEL);
  };

  /** False when the mic is known to deliver nothing. */
  const isAlive = (): boolean => {
    const track = stream?.getAudioTracks()[0];
    if (!track || track.readyState !== 'live' || track.muted) return false;
    return hasSound() !== false;
  };

  /** Opens a fresh mic and resolves once it delivers sound; onLost: it stopped later. */
  const open = async (onLost: () => void): Promise<OpenResult> => {
    drop();
    const mine = ++generation;
    let silent = false;
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      let opened: MediaStream;
      try {
        opened = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation } });
      } catch (e) {
        if (mine !== generation) return 'cancelled';
        const name = (e as { name?: string } | null)?.name;
        trace('mic-error', { attempt, name });
        if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied';
        await wait(RETRY_DELAY_MS);
        if (mine !== generation) return 'cancelled';
        continue;
      }
      if (mine !== generation) {
        opened.getTracks().forEach(t => t.stop());
        return 'cancelled';
      }
      stream = opened;
      if (ctx) {
        if (ctx.state !== 'running') void ctx.resume().catch(() => {});
        source = ctx.createMediaStreamSource(opened);
        analyser = ctx.createAnalyser();
        samples = new Float32Array(analyser.fftSize);
        source.connect(analyser);
      }
      const openedAt = Date.now();
      let good = 0;
      while (Date.now() - openedAt < LIVE_TIMEOUT_MS) {
        await wait(POLL_MS);
        if (mine !== generation) return 'cancelled';
        // Twice in a row: the first samples may be left over from the last mic.
        good = isAlive() ? good + 1 : 0;
        if (good < 2) continue;
        trace('mic-live', { attempt, echoCancellation, after: Date.now() - openedAt, measured: hasSound() !== null });
        const track = opened.getAudioTracks()[0];
        track.onmute = track.onended = () => { if (mine === generation) onLost(); };
        return 'live';
      }
      silent = !opened.getAudioTracks()[0]?.muted;
      trace('mic-dead', { attempt, echoCancellation, muted: opened.getAudioTracks()[0]?.muted, audio: ctx?.state ?? 'none' });
      drop();
      echoCancellation = !echoCancellation;
      await wait(RETRY_DELAY_MS);
      if (mine !== generation) return 'cancelled';
    }
    return silent ? 'silent' : 'dead';
  };

  return { prepare, open, close, release, isAlive, isOpen: () => stream !== null };
};
