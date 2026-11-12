import Papa from 'papaparse';

import type { ParsedCsv } from './csv';

/**
 * A CSV file's rows, trimmed, without blank ones. Kept apart from csv.ts so papaparse loads only when a file is
 * read: the screens import it with import(), and the rest of the app never needs it.
 */
export function parseCsvText(text: string): ParsedCsv {
  const result = Papa.parse<string[]>(text.replace(/^﻿/, ''), { skipEmptyLines: 'greedy' });
  const rows = result.data
    .map((r) => r.map((c) => (c ?? '').toString().trim()))
    .filter((r) => r.some((c) => c !== ''));
  const columnCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  return { rows, columnCount };
}
