import { describe, it, expect } from 'vitest';
import { decimalsFromPattern, patternForDecimals, columnLetter } from './decimals';

describe('decimals', () => {
  it.each([
    ['0.00', 2], ['0.0', 1], ['0', 0], ['#,##0.000', 3], ['0.00;-0.00', 2], ['0.0#', 1],
    ['General', null], ['', null], [undefined, null], ['@', null],
  ] as [string | undefined, number | null][])('%s → %s', (pattern, expected) => {
    expect(decimalsFromPattern(pattern)).toBe(expected);
  });

  it('writes a pattern that reads back the same', () => {
    for (const n of [0, 1, 2, 3]) expect(decimalsFromPattern(patternForDecimals(n))).toBe(n);
  });

  it('column letters', () => {
    expect([0, 1, 25, 26, 27, 51, 52].map(columnLetter)).toEqual(['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA']);
  });
});
