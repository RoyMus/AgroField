import { normalizeHebrew, parseHebrewNumber, skeleton } from './hebrewNumbers';

export type CommandName = 'skip' | 'back' | 'delete' | 'save' | 'stop';

export interface CommandWords {
  skip: string[];
  back: string[];
  delete: string[];
  save: string[];
  /** Turns voice mode off. */
  stop: string[];
  /** Mis-recognitions that count as a command only when they are the entire utterance. */
  exactOnly?: Partial<Record<CommandName, string[]>>;
}

export interface CommandMatch {
  command: CommandName;
  /** The utterance with the command word removed (e.g. dictated text before "שמור"). */
  rest: string;
}

const COMMAND_ORDER: CommandName[] = ['stop', 'skip', 'back', 'delete', 'save'];

/** Utterances up to this many words may contain a command anywhere. */
export const SHORT_UTTERANCE_WORDS = 3;

const normalizeWord = (w: string) =>
  normalizeHebrew(w).toLowerCase().replace(/^[.,!?;:-]+|[.,!?;:-]+$/g, '');

export const tokenize = (text: string): string[] =>
  text.split(/\s+/).map(normalizeWord).filter(Boolean);

/*
 * Near misses. Whisper returns a single guess, so a slightly misheard
 * command would otherwise be typed into the cell. A one-word utterance
 * counts as a command when:
 * - it sounds like a command word: same consonant skeleton (at least three
 *   consonants), with letters that sound alike merged (as for numbers):
 *   "דאלג", "חאזור", "סמור";
 * - or it is one letter away from "skip" or "back" ("דלק", "דלת", "חזר",
 *   "אחור"); only these two, since moving is easily undone;
 * - either of the above after a prefix ("תדלג", "לחזור", "ודלג").
 * A word that reads as a number is never a command: numbers come first.
 */
const FUZZY_COMMANDS: CommandName[] = ['skip', 'back'];
const SOUND_COMMANDS: CommandName[] = ['stop', 'skip', 'back', 'delete', 'save'];
const HEBREW_PREFIXES = /^[ותל]/;

const editDistance = (a: string, b: string): number => {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
};

const fuzzyCommand = (
  token: string,
  lists: Record<CommandName, string[]>,
): CommandName | null => {
  if (/\d/.test(token) || token.length < 2) return null;
  const forms = [token];
  if (HEBREW_PREFIXES.test(token) && token.length > 3) forms.push(token.slice(1));
  for (const c of FUZZY_COMMANDS) {
    for (const word of lists[c]) {
      if (word.length < 3) continue;
      if (forms.some(f => f === word)) return c;
    }
  }
  // Two consonants match too many words (קר, שם, נקי): at least three.
  const sounds = forms.map(skeleton).filter(k => k.length >= 3);
  for (const c of SOUND_COMMANDS) {
    for (const word of lists[c]) {
      const key = skeleton(word);
      if (key.length >= 3 && sounds.includes(key)) return c;
    }
  }
  for (const c of FUZZY_COMMANDS) {
    for (const word of lists[c]) {
      if (word.length < 3) continue;
      if (forms.some(f => editDistance(f, word) <= 1)) return c;
    }
  }
  return null;
};

// Languages written without spaces between words (Thai) can't be tokenized,
// so short utterances fall back to substring matching.
const NO_SPACE_LANGS = ['th'];

/**
 * Detects a voice command in a transcript.
 * - Commands are matched on whole words, never substrings ("הבא" in "העלה הבא נראה בריא" mid-sentence is ignored).
 * - Short utterances (≤ 3 words) match a command word anywhere.
 * - Long utterances match only "save" as the last word, so a dictated sentence
 *   can be ended with "… שמור".
 */
export const matchCommand = (
  text: string,
  words: CommandWords,
  lang = 'he',
): CommandMatch | null => {
  const rawWords = text.split(/\s+/).filter(w => normalizeWord(w));
  const tokens = rawWords.map(normalizeWord);
  if (tokens.length === 0) return null;

  const lists = Object.fromEntries(
    COMMAND_ORDER.map(c => [c, words[c].map(w => normalizeWord(w))]),
  ) as Record<CommandName, string[]>;

  if (NO_SPACE_LANGS.includes(lang.slice(0, 2))) {
    const joined = tokens.join('');
    if (joined.length <= 15) {
      for (const c of COMMAND_ORDER) {
        const hit = lists[c].find(w => joined.includes(w));
        if (hit) return { command: c, rest: joined.replace(hit, '').trim() };
      }
    }
    return null;
  }

  if (tokens.length === 1 && words.exactOnly) {
    for (const c of COMMAND_ORDER) {
      if (words.exactOnly[c]?.map(normalizeWord).includes(tokens[0])) {
        return { command: c, rest: '' };
      }
    }
  }

  const restWithout = (idx: number) =>
    rawWords.filter((_, i) => i !== idx).join(' ').trim();

  if (tokens.length <= SHORT_UTTERANCE_WORDS) {
    for (let i = 0; i < tokens.length; i++) {
      for (const c of COMMAND_ORDER) {
        if (lists[c].includes(tokens[i])) return { command: c, rest: restWithout(i) };
      }
    }
    if (tokens.length === 1 && lang.startsWith('he') && parseHebrewNumber(tokens[0]) === null) {
      const near = fuzzyCommand(tokens[0], lists);
      if (near) return { command: near, rest: '' };
    }
    return null;
  }

  const last = tokens.length - 1;
  if (lists.save.includes(tokens[last])) {
    return { command: 'save', rest: restWithout(last) };
  }
  return null;
};
