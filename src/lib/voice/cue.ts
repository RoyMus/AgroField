/**
 * The "you can speak now" sound: a short, soft rising chime, played when the
 * microphone starts delivering audio (voice mode turned on, after each
 * read-back, after the mic was reopened).
 *
 * It is played through the voice detector's own audio context, which is
 * running whenever the mic is: no extra permission or unlock is needed. It is
 * a pure tone, short and quiet, which the speech detector does not take for
 * speech.
 */

const VOLUME = 0.3;
// Two notes a fifth apart (A5, E6): reads as "ready", not as an error.
const NOTES = [
  { frequency: 880, start: 0, length: 0.08 },
  { frequency: 1320, start: 0.06, length: 0.1 },
];

export const playReadyCue = (ctx: AudioContext | null | undefined) => {
  if (!ctx || ctx.state !== 'running' || typeof ctx.createOscillator !== 'function') return;
  try {
    const t0 = ctx.currentTime + 0.01;
    const out = ctx.createGain();
    out.gain.value = VOLUME;
    out.connect(ctx.destination);
    let playing = NOTES.length;
    for (const note of NOTES) {
      const osc = ctx.createOscillator();
      const envelope = ctx.createGain();
      const start = t0 + note.start;
      const end = start + note.length;
      osc.type = 'sine';
      osc.frequency.value = note.frequency;
      envelope.gain.setValueAtTime(0, start);
      envelope.gain.linearRampToValueAtTime(1, start + 0.01);
      envelope.gain.exponentialRampToValueAtTime(0.001, end);
      osc.connect(envelope);
      envelope.connect(out);
      osc.onended = () => {
        osc.disconnect();
        envelope.disconnect();
        if (--playing === 0) out.disconnect();
      };
      osc.start(start);
      osc.stop(end + 0.02);
    }
  } catch {
    // A missing chime is not worth interrupting voice input for.
  }
};
