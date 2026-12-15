/**
 * Decimal places shown in a column, as Google Sheets number formats.
 * The choice is stored in the sheet itself (each cell's number format), so
 * the sheet shows values that way everywhere; the values are not changed.
 */

export const DECIMAL_CHOICES = [0, 1, 2, 3] as const;

/** "0.00" → 2, "#,##0.0" → 1, "0" → 0; null for no fixed decimals ("General"). */
export const decimalsFromPattern = (pattern?: string | null): number | null => {
  if (!pattern) return null;
  const first = pattern.split(';')[0];
  if (!/[0#]/.test(first)) return null;
  const dot = first.indexOf('.');
  if (dot === -1) return 0;
  return (first.slice(dot + 1).match(/0/g) ?? []).length;
};

export const patternForDecimals = (decimals: number): string =>
  decimals > 0 ? `0.${'0'.repeat(decimals)}` : '0';

/** Column letters for a 0-based column index (0 → A, 27 → AB). */
export const columnLetter = (index: number): string => {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

/**
 * Reads the decimals a column shows: the first number format with a pattern
 * among its data cells (0-based rows fromRow..toRow). Null if none is set.
 */
export const fetchColumnDecimals = async (
  token: string,
  fileId: string,
  sheetName: string,
  col: number,
  fromRow: number,
  toRow: number,
): Promise<number | null> => {
  const letter = columnLetter(col);
  const range = `'${sheetName.replace(/'/g, "''")}'!${letter}${fromRow + 1}:${letter}${toRow + 1}`;
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(fileId)}`
    + `?ranges=${encodeURIComponent(range)}`
    + `&fields=${encodeURIComponent('sheets(data(rowData(values(userEnteredFormat/numberFormat))))')}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Sheets API ${res.status}`);
  const data = await res.json();
  const rows: { values?: { userEnteredFormat?: { numberFormat?: { pattern?: string } } }[] }[] =
    data.sheets?.[0]?.data?.[0]?.rowData ?? [];
  for (const row of rows) {
    const decimals = decimalsFromPattern(row.values?.[0]?.userEnteredFormat?.numberFormat?.pattern);
    if (decimals !== null) return decimals;
  }
  return null;
};
