// Parses spoken numbers (as returned by speech-to-text) into numeric strings.
// Hebrew is fully supported (units, teens, tens, hundreds, thousands, fractions,
// decimals with "נקודה"); other languages get a simple digit-word fallback.

// Hebrew niqqud and cantillation marks (iOS adds these to transcripts).
const NIQQUD = /[֑-ֽֿ-ׇ]/g;
// Geresh / gershayim and ASCII quotes used in Hebrew abbreviations.
const QUOTES = /[׳״"'`]/g;

// Invisible bidi/direction marks (iOS inserts these around Hebrew words).
const BIDI_MARKS = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\u061C\uFEFF]/g;

export const normalizeHebrew = (text: string): string =>
  text
    .replace(BIDI_MARKS, '')
    .replace(/[\u00A0\u2007\u202F]/g, ' ') // non-breaking spaces
    .replace(/[\u3002\u2024\uFF0E]/g, '.') // other "dot" characters
    .replace(NIQQUD, '')
    .replace(/־/g, ' ') // maqaf (Hebrew hyphen)
    .replace(QUOTES, '')
    .trim();

type Lex =
  | { kind: 'unit'; value: number }      // 0–9: may combine with עשר/מאות/אלפים
  | { kind: 'add'; value: number }       // 10, tens, 100, 200, 2000 …
  | { kind: 'hundreds' }                 // "מאות" (multiplies the preceding unit)
  | { kind: 'thousands' }                // "אלף"/"אלפים" (multiplies everything before)
  | { kind: 'fraction'; value: number }  // חצי, רבע
  | { kind: 'quarters' }                 // "רבעי"/"רבעים" as in "שלושת רבעי"
  | { kind: 'decimal' }
  | { kind: 'minus' };

const HE_LEXICON: Record<string, Lex> = {};
const add = (words: string[], lex: Lex) => words.forEach(w => { HE_LEXICON[w] = lex; });

add(['אפס'], { kind: 'unit', value: 0 });
add(['אחת', 'אחד'], { kind: 'unit', value: 1 });
add(['שתיים', 'שתים', 'שניים', 'שנים', 'שני', 'שתי'], { kind: 'unit', value: 2 });
add(['שלוש', 'שלושה', 'שלושת', 'שלש', 'שלשה'], { kind: 'unit', value: 3 });
add(['ארבע', 'ארבעה', 'ארבעת'], { kind: 'unit', value: 4 });
add(['חמש', 'חמישה', 'חמשה', 'חמשת', 'חמישת'], { kind: 'unit', value: 5 });
add(['שש', 'שישה', 'ששה', 'ששת', 'שישת'], { kind: 'unit', value: 6 });
add(['שבע', 'שבעה', 'שבעת'], { kind: 'unit', value: 7 });
add(['שמונה', 'שמונת'], { kind: 'unit', value: 8 });
add(['תשע', 'תשעה', 'תשעת'], { kind: 'unit', value: 9 });
add(['עשר', 'עשרה', 'עשרת'], { kind: 'add', value: 10 });
add(['עשרים'], { kind: 'add', value: 20 });
add(['שלושים', 'שלשים'], { kind: 'add', value: 30 });
add(['ארבעים'], { kind: 'add', value: 40 });
add(['חמישים', 'חמשים'], { kind: 'add', value: 50 });
add(['שישים', 'ששים'], { kind: 'add', value: 60 });
add(['שבעים'], { kind: 'add', value: 70 });
add(['שמונים'], { kind: 'add', value: 80 });
add(['תשעים'], { kind: 'add', value: 90 });
add(['מאה', 'מאת'], { kind: 'add', value: 100 });
add(['מאתיים', 'מאתים'], { kind: 'add', value: 200 });
add(['מאות'], { kind: 'hundreds' });
add(['אלף', 'אלפים'], { kind: 'thousands' });
add(['אלפיים'], { kind: 'add', value: 2000 });
add(['חצי'], { kind: 'fraction', value: 0.5 });
add(['רבע'], { kind: 'fraction', value: 0.25 });
add(['רבעי', 'רבעים'], { kind: 'quarters' });
add(['נקודה', 'פסיק'], { kind: 'decimal' });
add(['מינוס'], { kind: 'minus' });

// Number words as they are sometimes misheard: real words that sound
// like the number. In a data-entry field the number is the likelier meaning.
add(['מה', 'מא', 'מהיה', 'מאיה', 'מיאה', 'מהא', 'מאא'], { kind: 'add', value: 100 });                          // מאה
add(['מתאים', 'מתיים', 'מאטיים', 'מתאיים', 'מטאים'], { kind: 'add', value: 200 }); // מאתיים
add(['מעות'], { kind: 'hundreds' });                                     // מאות
add(['אשר', 'אשרה'], { kind: 'add', value: 10 });                        // עשר, עשרה
add(['אשרים'], { kind: 'add', value: 20 });                              // עשרים
add(['שיש'], { kind: 'unit', value: 6 });                                // שש
add(['ארבה'], { kind: 'unit', value: 4 });                               // ארבע
add(['תישע'], { kind: 'unit', value: 9 });                               // תשע
add(['תישעים'], { kind: 'add', value: 90 });                             // תשעים
add(['נקודא', 'נקדה'], { kind: 'decimal' });                              // נקודה

// Number words sometimes split in two ("מה אתיים" for מאתיים).
const SPLIT_WORDS: [RegExp, string][] = [
  [/(^|\s)(ו?)מ[הא] ?(אתיים|אתים|תיים)(?=\s|$)/g, '$1$2מאתיים'],
];
const joinSplitWords = (text: string) =>
  SPLIT_WORDS.reduce((t, [pattern, word]) => t.replace(pattern, word), text);

type Token = Lex | { kind: 'digits'; text: string };

/*
 * Matching by sound: a recognizer often writes a number as a word that sounds
 * like it (מתאים for מאתיים, אשר for עשר, שיש for שש). A word's skeleton
 * keeps only its consonants, with letters that sound alike merged; a word
 * whose skeleton is that of exactly one number word is read as that number.
 * This runs only for words that are not number words themselves, and a
 * transcript is a number only if every word in it is: in a data-entry field
 * a number is the likelier meaning.
 */
const SOUND_ALIKE: Record<string, string> = {
  ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ',
  ק: 'כ', ח: 'כ', ט: 'ת', ס: 'ש',
};
export const skeleton = (word: string): string =>
  [...word].map(c => SOUND_ALIKE[c] ?? c).filter(c => !'אעהוי'.includes(c)).join('');

// Skeleton → number word; skeletons shared by different meanings
// (מאת 100 / מאות hundreds) are left out.
const BY_SOUND = new Map<string, Lex | null>();
const indexBySound = () => {
  for (const [word, lex] of Object.entries(HE_LEXICON)) {
    const key = skeleton(word);
    if (key.length < 2) continue; // too short to tell apart (מה, מי…)
    const seen = BY_SOUND.get(key);
    if (seen === undefined) BY_SOUND.set(key, lex);
    else if (seen && JSON.stringify(seen) !== JSON.stringify(lex)) BY_SOUND.set(key, null);
  }
};

const soundsLike = (word: string): Lex | undefined => {
  if (!/^[א-ת]+$/.test(word)) return undefined;
  if (BY_SOUND.size === 0) indexBySound();
  const key = skeleton(word);
  const lex = BY_SOUND.get(key);
  if (lex !== null) return lex;
  // Sounds like several (ארבא: ארבע or רבע): the one spelled closest, if
  // only one is a letter away.
  const near = Object.entries(HE_LEXICON)
    .filter(([w]) => skeleton(w) === key && editDistance(w, word) <= 1)
    .map(([, l]) => JSON.stringify(l));
  return new Set(near).size === 1 ? JSON.parse(near[0]) as Lex : undefined;
};

const lookupHebrew = (word: string): Lex | undefined => {
  if (HE_LEXICON[word]) return HE_LEXICON[word];
  // Conjunction prefix: "ושלוש", "וחצי", "ועשרים"
  if (word.length > 1 && word.startsWith('ו')) {
    const rest = word.slice(1);
    if (HE_LEXICON[rest]) return HE_LEXICON[rest];
    // "ושש" may be written "וששה" etc.; also handle a doubled vav ("וו")
    if (rest.startsWith('ו') && HE_LEXICON[rest.slice(1)]) return HE_LEXICON[rest.slice(1)];
  }
  return soundsLike(word);
};

/** Splits a transcript into raw words, turning literal decimal dots into a marker. */
// Speech engines write "שתיים וחצי" as a clock time ("2:30"). Turn :30/:15/:45
// back into a fraction marker so "שמונים ו2:30" → 82.5.
const TIME_FRACTIONS: Record<string, string> = { '30': '0.5', '15': '0.25', '45': '0.75' };
const FRACTION_MARKER = '__frac';

const splitWords = (text: string): string[] => {
  const words: string[] = [];
  const raw = text
    .replace(
      /(^|\s)ו?-?(\d{1,2}):(15|30|45)(?=$|[\s.,])/g,
      (_m, pre, hour, minutes) => `${pre}${parseInt(hour, 10)} ${FRACTION_MARKER}${TIME_FRACTIONS[minutes]}`,
    )
    .replace(/(\d),(\d)/g, '$1.$2') // "2,5" → "2.5"
    .replace(/[!?;:()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  raw.forEach((w, i) => {
    const isLast = i === raw.length - 1;
    // A word ending in a comma, followed by more words, is a spoken decimal
    // separator on iOS ("אחת, שלוש" → 1.3)
    if (/[^\d,],$/.test(w) && !isLast) {
      const bare = w.replace(/,+$/, '');
      if (bare) { words.push(bare, '.'); return; }
    }
    // Strip edge commas/dashes
    const word = w.replace(/^[,\-–]+|[,\-–]+$/g, '');
    if (!word) return;
    if (word === '.') { words.push('.'); return; }
    // Conjunction before digits: "ו2", "ו-2"
    // A prefix before digits: "ו2", "ו-2", "ב-12", "ל-7.5"
    const vavDigits = word.match(/^[ובהלמש]-?(\d+(?:\.\d+)?)$/);
    if (vavDigits) { words.push(vavDigits[1]); return; }
    // A pure numeric token (possibly with a decimal point) stays intact.
    if (/^\d+(\.\d+)?$/.test(word)) { words.push(word); return; }
    if (/^\d+\.$/.test(word)) {
      words.push(word.slice(0, -1));
      if (!isLast) words.push('.');
      return;
    }
    if (/^\.\d+$/.test(word)) { words.push('.', word.slice(1)); return; }
    // "אחת." / "אחת.9" → word + decimal marker (+ rest)
    const dot = word.indexOf('.');
    if (dot > 0) {
      const before = word.slice(0, dot);
      const after = word.slice(dot + 1).replace(/\.+$/, '');
      words.push(before);
      if (after) words.push('.', after);
      else if (!isLast) words.push('.');
      return;
    }
    words.push(word);
  });
  return words;
};

/** A number word one letter away from word, if exactly one meaning is. */
const oneLetterOff = (word: string): Lex | undefined => {
  const forms = word.length > 2 && word.startsWith('ו') ? [word, word.slice(1)] : [word];
  let found: Lex | undefined;
  for (const [known, lex] of Object.entries(HE_LEXICON)) {
    if (known.length < 3) continue;
    if (!forms.some(f => f.length >= 3 && editDistance(f, known) === 1)) continue;
    if (found && JSON.stringify(found) !== JSON.stringify(lex)) return undefined; // ambiguous
    found = lex;
  }
  return found;
};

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

/** Splits a word made of two number words, spelled exactly; else undefined. */
const splitGlued = (word: string): Lex[] | undefined => {
  const exact = (w: string) =>
    HE_LEXICON[w] ?? (w.length > 1 && w.startsWith('ו') ? HE_LEXICON[w.slice(1)] : undefined);
  for (let i = 2; i <= word.length - 2; i++) {
    const a = exact(word.slice(0, i));
    const b = exact(word.slice(i));
    if (a && b) return [a, b];
  }
  return undefined;
};

const tokenizeHebrew = (text: string): Token[] | null => {
  const words = splitWords(joinSplitWords(normalizeHebrew(text)));
  // First pass: what each word is on its own (undefined: not a number word).
  const found: (Token | undefined)[] = words.map(word => {
    if (word === '.') return { kind: 'decimal' };
    if (word.startsWith(FRACTION_MARKER)) {
      return { kind: 'fraction', value: parseFloat(word.slice(FRACTION_MARKER.length)) };
    }
    if (/^\d+(\.\d+)?$/.test(word)) return { kind: 'digits', text: word };
    return lookupHebrew(word);
  });
  const unknown = new Map<number, string>();
  // A number word may come split in two ("מתי אם" for מאתיים): join
  // neighbours that are no number words on their own.
  const joined: (Token | undefined)[] = [];
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1];
    if (!found[i] && next !== undefined && !found[i + 1]) {
      const lex = lookupHebrew(words[i] + next);
      if (lex) { joined.push(lex); i++; continue; }
    }
    // Two number words written as one ("עשריםושלוש", "שלושמאות").
    const glued = found[i] ? undefined : splitGlued(words[i]);
    if (glued) { joined.push(...glued); continue; }
    joined.push(found[i] ?? undefined);
    if (!found[i]) unknown.set(joined.length - 1, words[i]);
  }
  if (joined.every(t => t === undefined)) return null;

  // Beside other number words, a word one letter off counts ("עשו" for
  // עשר); never on its own, so ordinary text is not read as a number.
  const tokens: Token[] = [];
  for (let i = 0; i < joined.length; i++) {
    const tok = joined[i] ?? oneLetterOff(unknown.get(i)!);
    if (!tok) return null; // a non-number word → not a number utterance
    tokens.push(tok);
  }
  return tokens;
};

interface IntResult { value: number; fraction: number; }

/** Evaluates a run of tokens (no decimal markers) as an integer plus an optional fraction. */
const evalInteger = (tokens: Token[]): IntResult | null => {
  if (tokens.length === 0) return null;
  let total = 0;     // completed thousands
  let current = 0;   // value below 1000
  let lastUnit: number | null = null;
  let fraction = 0;
  // Place-value check: the next unit/digits must be smaller than this
  // (after "שמונים"/"80" only 1–9 fits; after "מאה" only 1–99; after "שלוש"
  // or "23" nothing does, so "אחת שלוש" and "9 30" are rejected).
  let addLimit = Infinity;

  for (const tok of tokens) {
    switch (tok.kind) {
      case 'digits': {
        if (tok.text.includes('.')) return null;
        const n = parseInt(tok.text, 10);
        if (n >= addLimit) return null;
        current += n;
        lastUnit = null;
        addLimit = n > 0 && n % 100 === 0 ? 100 : n >= 10 && n % 10 === 0 ? 10 : 1;
        break;
      }
      case 'unit':
        // Two units in a row ("אחת שלוש") is not a Hebrew number
        if (lastUnit !== null || tok.value >= addLimit) return null;
        current += tok.value;
        lastUnit = tok.value;
        addLimit = 1;
        break;
      case 'add':
        current += tok.value;
        lastUnit = null;
        addLimit = tok.value >= 100 ? 100 : 10;
        break;
      case 'hundreds':
        if (lastUnit === null) return null;
        current += lastUnit * 100 - lastUnit;
        lastUnit = null;
        addLimit = 100;
        break;
      case 'thousands':
        total += (current || 1) * 1000;
        current = 0;
        lastUnit = null;
        addLimit = 1000;
        break;
      case 'fraction':
        fraction += tok.value;
        lastUnit = null;
        break;
      case 'quarters':
        if (lastUnit === null) return null;
        current -= lastUnit;
        fraction += lastUnit * 0.25;
        lastUnit = null;
        break;
      default:
        return null;
    }
  }
  return { value: total + current, fraction };
};

/** Evaluates the part after "נקודה": single digits are read one by one ("אפס חמש" → "05"). */
const evalDecimalPart = (tokens: Token[]): string | null => {
  if (tokens.length === 0) return null;
  const allDigits = tokens.every(
    t => (t.kind === 'unit') || (t.kind === 'digits' && !t.text.includes('.'))
  );
  if (allDigits) {
    return tokens.map(t => (t.kind === 'unit' ? String(t.value) : (t as { text: string }).text)).join('');
  }
  const r = evalInteger(tokens);
  if (!r || r.fraction) return null;
  return String(r.value);
};

const formatNumber = (n: number): string =>
  Number.isInteger(n) ? String(n) : String(parseFloat(n.toFixed(6)));

/*
 * What a recognizer adds around a spoken number, removed before parsing:
 * hesitation before it ("אה, שבע"), a unit after it ("12 אחוז"), the
 * subtitle sign-off it invents ("שבע. תודה."), and the number said twice.
 */
const LEADING_FILLERS = new Set(['אה', 'אהה', 'אההה', 'אמ', 'אממ', 'אמממ', 'אממממ', 'הממ', 'אמ', 'נו', 'אז', 'טוב', 'אוקיי', 'אוקי', 'בערך', 'זה', 'יש', 'רשום', 'תרשום', 'תכתוב', 'כתוב']);
const TRAILING_WORDS = new Set([
  'אחוז', 'אחוזים', 'ליטר', 'ליטרים', 'מעלות', 'מעלה', 'קוב', 'קילו', 'קילוגרם', 'גרם', 'טון',
  'דקות', 'דקה', 'שניות', 'שעות', 'שעה', 'סמ', 'סנטימטר', 'מטר', 'מטרים', 'ממ', 'מל', 'מיליליטר',
  'יחידות', 'בערך', 'תודה', 'רבה', 'תודה רבה',
]);
/**
 * A single digit twice with nothing between ("שש שש"): 6 repeated, 66, or 6.6
 * with the point unheard (field log). Not a number, so the user is asked again.
 */
const isRepeatedDigit = (words: string[]) =>
  words.length === 2 && words[0] === words[1]
  && (/^\d$/.test(words[0]) || HE_LEXICON[words[0]]?.kind === 'unit');

const tidy = (text: string): string => {
  let t = normalizeHebrew(text)
    .replace(/[\u2026]/g, '.') // "…"
    .replace(/([א-ת])-([א-ת])/g, '$1 $2') // "אחת-עשרה"
    .replace(/(^|[^\d.])([1-9]\d{0,2}),(\d{3})(?![\d,])/g, '$1$2$3') // "1,200": a thousands comma
    .replace(/(\d)\s*%/g, '$1 אחוז');
  const words = t.split(/\s+/).filter(Boolean);
  const bare = (w: string) => w.replace(/^[.,!?…"]+|[.,!?…"]+$/g, '');
  while (words.length > 1 && LEADING_FILLERS.has(bare(words[0]))) words.shift();
  while (words.length > 1 && TRAILING_WORDS.has(bare(words[words.length - 1]))) words.pop();
  // Said twice: "12 12", "שבע. שבע.". Not when it may be a decimal: iPhones
  // write "שש נקודה שש" as "שש. שש" (field log: pH 6.6 was saved as 6).
  const half = words.length / 2;
  const isDecimal = /[.,]$/.test(words[half - 1] ?? '') && !/[.,]$/.test(words[words.length - 1]);
  if (words.length % 2 === 0 && !isDecimal && !isRepeatedDigit(words) && words.slice(0, half).map(bare).join(' ') === words.slice(half).map(bare).join(' ')) {
    words.splice(half);
  }
  t = words.join(' ').replace(/[.,!?]+$/, '');
  return t;
};

export const parseHebrewNumber = (input: string): string | null => {
  const text = tidy(input);
  const whole = text.replace(/(\d),(\d)/g, '$1.$2').replace(/\.$/, '').trim();
  if (/^-?\d+(\.\d+)?$/.test(whole)) return whole;

  const tokens = tokenizeHebrew(text);
  if (!tokens || tokens.length === 0) return null;

  let negative = false;
  if (tokens[0].kind === 'minus') { negative = true; tokens.shift(); }
  if (tokens.some(t => t.kind === 'minus')) return null;
  // A lone "נקודה"/"." is not a number
  if (tokens.every(t => t.kind === 'decimal')) return null;

  const sign = negative ? '-' : '';
  const decIdx = tokens.findIndex(t => t.kind === 'decimal');

  if (decIdx === -1) {
    // A single numeric token like "2.5" is already handled above.
    if (tokens.length === 1 && tokens[0].kind === 'digits') return sign + tokens[0].text;
    const r = evalInteger(tokens);
    if (!r) return null;
    return sign + formatNumber(r.value + r.fraction);
  }

  const left = tokens.slice(0, decIdx);
  const right = tokens.slice(decIdx + 1);
  if (right.some(t => t.kind === 'decimal')) return null;

  let leftStr = '0';
  if (left.length > 0) {
    const r = evalInteger(left);
    if (!r || r.fraction) return null;
    leftStr = String(r.value);
  }
  const rightStr = evalDecimalPart(right);
  if (rightStr === null) return null;
  return `${sign}${leftStr}.${rightStr}`;
};

/** Fallback for languages without a full grammar: maps digit words and a decimal word. */
export const parseSimpleNumber = (
  text: string,
  numberWords: Record<string, string>,
  decimalWord: string,
): string | null => {
  const cleaned = text.toLowerCase().replace(/(\d),(\d)/g, '$1.$2').replace(/[!?;:]/g, '').trim().replace(/\.$/, '');
  if (/^-?\d+(\.\d+)?$/.test(cleaned)) return cleaned;

  const words = cleaned.split(/\s+/).filter(Boolean);
  let left = '';
  let right = '';
  let seenDecimal = false;
  for (const w of words) {
    if (w === decimalWord.toLowerCase() || w === '.') {
      if (seenDecimal) return null;
      seenDecimal = true;
      continue;
    }
    const digit = /^\d+$/.test(w) ? w : numberWords[w];
    if (digit === undefined) return null;
    if (seenDecimal) right += digit; else left += digit;
  }
  if (!left && !right) return null;
  if (seenDecimal) {
    if (!right) return null;
    return `${left || '0'}.${right}`;
  }
  return left;
};

export const parseNumber = (
  text: string,
  lang: string,
  numberWords: Record<string, string> = {},
  decimalWord = '',
): string | null => {
  if (lang.startsWith('he')) return parseHebrewNumber(text);
  return parseSimpleNumber(text, numberWords, decimalWord);
};
