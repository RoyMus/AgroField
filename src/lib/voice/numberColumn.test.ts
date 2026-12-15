import { describe, it, expect } from 'vitest';
import { isNumberColumn } from './numberColumn';

describe('isNumberColumn', () => {
  it.each([
    ['חנקה', [], true],
    ['חנקה', ['7.5', '12', '', '0,25'], true],
    ['זמן השקיה', ['1:30', '0:45'], true],
    ['אחוז', ['12%', '8%'], true],
    ['מצב', ['תקין', 'פגום', '3'], false],
    ['הערות', [], false],
    ['Notes', ['1'], false],
    ['חנקה', ['7', '8', 'לא נמדד'], true],
  ] as [string, string[], boolean][])('%s %j → %s', (header, values, expected) => {
    expect(isNumberColumn(header, values)).toBe(expected);
  });
});
