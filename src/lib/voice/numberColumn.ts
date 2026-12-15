/**
 * Whether a column takes numbers, so voice input there accepts only numbers
 * (anything else is a misheard number, not a value to write).
 * A column is for numbers unless its header names notes, or most of the
 * values it already has are not numbers. An empty column counts as numbers:
 * nearly every column in these sheets is.
 */
const NOTE_HEADERS = /הער|תיאור|פירוט|note|comment|remark|หมายเหตุ/i;
const NUMERIC = /^[-+]?\d+(?:[.,:]\d+)*%?$/;

export const isNumberColumn = (header: string, values: string[]): boolean => {
  if (NOTE_HEADERS.test(header)) return false;
  const filled = values.map(v => v.trim()).filter(Boolean);
  if (filled.length === 0) return true;
  const numbers = filled.filter(v => NUMERIC.test(v.replace(/\s/g, ''))).length;
  return numbers / filled.length >= 0.6;
};
