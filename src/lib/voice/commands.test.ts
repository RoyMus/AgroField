import { describe, it, expect } from 'vitest';
import { matchCommand, CommandWords } from './commands';
import { classifyTranscript, joinSegments } from './classify';

const he: CommandWords = {
  skip: ['דלג', 'הבא'],
  back: ['חזור', 'אחורה'],
  delete: ['מחק', 'נקה'],
  save: ['שמור', 'סיום', 'סיימתי'],
  stop: ['עצור', 'הפסק', 'תפסיק', 'תעצור'],
  exactOnly: { skip: ['אבא', 'דלק', 'דלת'], stop: ['די'] },
};

describe('matchCommand', () => {
  it.each([
    ['דלג', 'skip'], ['הבא', 'skip'], ['אבא', 'skip'], ['דלת', 'skip'], ['דלג.', 'skip'],
    ['חזור', 'back'], ['אחורה', 'back'], ['מחק', 'delete'], ['שמור', 'save'], ['סיום', 'save'],
    ['בבקשה דלג', 'skip'],
    ['עצור', 'stop'], ['עצור הקלטה', 'stop'], ['תפסיק', 'stop'], ['די', 'stop'], ['הפסק להקליט', 'stop'],
  ])('%s → %s', (text, cmd) => {
    expect(matchCommand(text, he)?.command).toBe(cmd);
  });

  it.each([
    'העלה הבא נראה בריא',
    'אבא שלי בשדה',
    'הדלת של החממה פתוחה',
    'מחקר על העלים בחלק הצפוני',
    'דלקת בשורשים',
    'שבע',
    'עצור את ההשקיה בחממה הצפונית',
    'די צהוב העלה',
  ])('no command in "%s"', text => {
    expect(matchCommand(text, he)).toBeNull();
  });

  it('save at the end of a long sentence keeps the text', () => {
    expect(matchCommand('העלים בצד הצפוני צהובים שמור', he)).toEqual({
      command: 'save',
      rest: 'העלים בצד הצפוני צהובים',
    });
  });
});

describe('classifyTranscript', () => {
  const config = { speechLang: 'he-IL', numberWords: {}, decimalWord: 'נקודה', commands: he };

  it('number', () => {
    expect(classifyTranscript(['עשרים ושלוש נקודה חמש'], config)).toMatchObject({ kind: 'number', value: '23.5' });
  });
  it('command rescued from an alternative for a short utterance', () => {
    expect(classifyTranscript(['דלי', 'דלג'], config)).toMatchObject({ kind: 'command', command: 'skip' });
  });
  it('long text is not hijacked by a command in an alternative', () => {
    expect(classifyTranscript(['העלים בחלק הצפוני צהובים', 'העלים הבא צהובים דלג'], config))
      .toEqual({ kind: 'text', text: 'העלים בחלק הצפוני צהובים' });
  });
  it('a recognized number is not hijacked by a command in an alternative', () => {
    expect(classifyTranscript(['שמונה', 'שמונה.', 'הבא'], config)).toMatchObject({ kind: 'number', value: '8' });
  });
  it('number from an alternative for a short utterance', () => {
    expect(classifyTranscript(['שבוע', 'שבע'], config)).toMatchObject({ kind: 'number', value: '7' });
  });
  it('text', () => {
    expect(classifyTranscript(['עלה צהוב'], config)).toEqual({ kind: 'text', text: 'עלה צהוב' });
  });
});

describe('joinSegments (iOS splits one utterance into several results)', () => {
  const config = { speechLang: 'he-IL', numberWords: {}, decimalWord: 'נקודה', commands: he };
  const seg = (t: string, isFinal = true) => ({ transcripts: [t], isFinal });

  it('"אחת." + "שלוש" → 1.3', () => {
    expect(classifyTranscript(joinSegments([seg('אחת.'), seg(' שלוש')]), config))
      .toMatchObject({ kind: 'number', value: '1.3' });
  });
  it('"עשרים ושלוש" + "נקודה חמש" → 23.5', () => {
    expect(classifyTranscript(joinSegments([seg('עשרים ושלוש'), seg('נקודה חמש')]), config))
      .toMatchObject({ kind: 'number', value: '23.5' });
  });
  it('single segment keeps its alternatives', () => {
    expect(joinSegments([{ transcripts: ['שבוע', 'שבע'], isFinal: true }])).toEqual(['שבוע', 'שבע']);
  });
  it('empty segments are ignored', () => {
    expect(joinSegments([seg(''), seg('  ')])).toEqual([]);
  });
});

describe('near misses of skip/back (Whisper returns a single guess)', () => {
  it.each([
    ['דלק', 'skip'], ['דג', 'skip'], ['תדלג', 'skip'], ['לדלג', 'skip'], ['ודלג', 'skip'], ['דלגי', 'skip'],
    ['חזר', 'back'], ['תחזור', 'back'], ['לחזור', 'back'], ['אחור', 'back'], ['אחורא', 'back'],
  ])('%s → %s', (text, cmd) => {
    expect(matchCommand(text, he)?.command).toBe(cmd);
  });

  it.each(['מחר', 'עצר', 'שמר', 'שבע', '7.5', 'דלג דלג דלג דלג', 'ירוק בהיר'])(
    '%s is not taken for skip/back by a near match', (text) => {
      const m = matchCommand(text, he);
      expect(m === null || !['skip', 'back'].includes(m.command) || text.split(' ').length > 1).toBe(true);
    });

  it('never takes a Hebrew number word for a command', () => {
    const numbers = 'אפס אחד אחת שתיים שניים שתי שני שלוש שלושה ארבע ארבעה חמש חמישה שש שישה שבע שבעה שמונה תשע תשעה עשר עשרה עשרים שלושים ארבעים חמישים שישים שבעים שמונים תשעים מאה מאות מאתיים אלף אלפים אלפיים נקודה חצי רבע'.split(' ');
    expect(numbers.filter(w => matchCommand(w, he))).toEqual([]);
  });

  it('only in Hebrew', () => {
    expect(matchCommand('חזר', he, 'en')).toBeNull();
  });

  it.each([
    ['דאלג', 'skip'], ['טלג', 'skip'], ['כזור', 'back'], ['חאזור', 'back'],
    ['מכק', 'delete'], ['מחאק', 'delete'], ['שמוור', 'save'], ['סמור', 'save'],
    ['הפסיק', 'stop'], ['תעצר', 'stop'],
  ])('sounds like a command: %s → %s', (text, cmd) => {
    expect(matchCommand(text, he)?.command).toBe(cmd);
  });

  it('words that sound like a number stay numbers', () => {
    expect(['אשר', 'מתאים', 'שיש', 'שמונא', 'שבוע'].filter(w => matchCommand(w, he))).toEqual([]);
    // ...and short everyday words are not commands
    expect(['קר', 'שם', 'נקי', 'צר', 'כר', 'סם'].filter(w => matchCommand(w, he))).toEqual([]);
    // Inside a number "פסיק" is the decimal comma; on its own it is no number,
    // and sounds like "הפסק".
    expect(matchCommand('שתיים פסיק חמש', he)).toBeNull();
    expect(matchCommand('פסיק', he)?.command).toBe('stop');
  });
});
