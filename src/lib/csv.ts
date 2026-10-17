import Papa from 'papaparse';

import { categorize } from './categorize';
import { detectDateFormat, parseDate, type DateFormat } from './dates';
import { stableHash } from './hash';
import { parseAmountToCents } from './money';
import type { NewTransaction, Rule } from './types';

/**
 * How the columns of a bank CSV map onto a transaction. Every Canadian bank
 * exports a slightly different layout (some with headers, some without; some
 * with one signed amount column, some with separate debit/credit columns),
 * so we detect a mapping and let the user adjust it.
 */
export interface CsvMapping {
  hasHeader: boolean;
  dateColumn: number;
  dateFormat: DateFormat;
  /** One or more columns joined with " " (e.g. RBC's "Description 1" + "Description 2"). */
  descriptionColumns: number[];
  amountMode: 'single' | 'split';
  amountColumn: number;
  debitColumn: number;
  creditColumn: number;
  /** Flip signs, e.g. for credit card exports that list purchases as positive. */
  invertAmounts: boolean;
}

export interface ParsedCsv {
  rows: string[][];
  columnCount: number;
}

export function parseCsvText(text: string): ParsedCsv {
  const result = Papa.parse<string[]>(text.replace(/^﻿/, ''), { skipEmptyLines: 'greedy' });
  const rows = result.data
    .map((r) => r.map((c) => (c ?? '').toString().trim()))
    .filter((r) => r.some((c) => c !== ''));
  const columnCount = rows.reduce((max, r) => Math.max(max, r.length), 0);
  return { rows, columnCount };
}

const looksLikeDate = (s: string) => parseDate(s, 'MDY') !== null || parseDate(s, 'DMY') !== null;
const looksLikeAmount = (s: string) => /\d/.test(s) && parseAmountToCents(s) !== null;

export function columnLabels(parsed: ParsedCsv, hasHeader: boolean): string[] {
  return Array.from({ length: parsed.columnCount }, (_, i) => {
    const header = hasHeader ? parsed.rows[0]?.[i] : '';
    return header ? header : `Column ${i + 1}`;
  });
}

function dataRows(parsed: ParsedCsv, hasHeader: boolean): string[][] {
  return hasHeader ? parsed.rows.slice(1) : parsed.rows;
}

function share(rows: string[][], col: number, test: (s: string) => boolean, ignoreEmpty = false): number {
  let hits = 0;
  let total = 0;
  for (const r of rows) {
    const v = r[col] ?? '';
    if (ignoreEmpty && v === '') continue;
    total++;
    if (test(v)) hits++;
  }
  return total === 0 ? 0 : hits / total;
}

function findHeader(headers: string[], patterns: RegExp[], exclude: Set<number> = new Set()): number {
  for (const p of patterns) {
    const idx = headers.findIndex((h, i) => !exclude.has(i) && p.test(h));
    if (idx >= 0) return idx;
  }
  return -1;
}

/** Guess the column mapping from the file's header row and contents. */
export function detectMapping(parsed: ParsedCsv, accountType?: string): CsvMapping {
  const first = parsed.rows[0] ?? [];
  const hasHeader = first.length > 0 && !first.some(looksLikeDate) && !first.some((c) => looksLikeAmount(c) && /[.,]\d{2}$/.test(c));
  const rows = dataRows(parsed, hasHeader).slice(0, 200);
  const cols = Array.from({ length: parsed.columnCount }, (_, i) => i);

  let dateColumn = -1;
  let descriptionColumns: number[] = [];
  let amountColumn = -1;
  let debitColumn = -1;
  let creditColumn = -1;

  if (hasHeader) {
    const h = first.map((c) => c.toLowerCase());
    dateColumn = findHeader(h, [/transaction date/, /^date$/, /date/]);
    const descs = cols.filter((i) => /desc|merchant|payee|details|narrative|memo|name/.test(h[i]) && i !== dateColumn);
    // Prefer real description columns over memo/name when both exist.
    const strong = descs.filter((i) => /desc|merchant|payee|details|narrative/.test(h[i]));
    descriptionColumns = strong.length ? strong : descs.slice(0, 1);
    const used = new Set([dateColumn, ...descriptionColumns]);
    debitColumn = findHeader(h, [/debit/, /withdraw/, /money out/, /^out$/, /paid out/], used);
    creditColumn = findHeader(h, [/credit(?! card)/, /deposit/, /money in/, /^in$/, /paid in/], used);
    amountColumn = findHeader(h, [/amount/, /^cad\$?$/, /cad/, /value/], used);
  }

  // Fall back to content-based detection for anything the headers didn't give us.
  if (dateColumn < 0) {
    dateColumn = cols.reduce((best, i) => (share(rows, i, looksLikeDate) > share(rows, best, looksLikeDate) ? i : best), 0);
  }

  const amountish = cols.filter(
    (i) => i !== dateColumn && share(rows, i, (s) => s === '' || looksLikeAmount(s)) > 0.95 && share(rows, i, looksLikeAmount) > 0
  );

  if (amountColumn < 0 && (debitColumn < 0 || creditColumn < 0)) {
    // Two amount columns that are never filled on the same row → debit/credit split (e.g. TD: date, desc, debit, credit, balance).
    outer: for (const a of amountish) {
      for (const b of amountish) {
        if (b <= a) continue;
        const exclusive = rows.filter((r) => {
          const hasA = (r[a] ?? '') !== '';
          const hasB = (r[b] ?? '') !== '';
          return hasA !== hasB;
        }).length;
        if (rows.length > 0 && exclusive / rows.length >= 0.9) {
          debitColumn = a;
          creditColumn = b;
          break outer;
        }
      }
    }
    if (debitColumn < 0 || creditColumn < 0) {
      debitColumn = -1;
      creditColumn = -1;
      amountColumn = amountish.find((i) => share(rows, i, looksLikeAmount) > 0.95) ?? amountish[0] ?? -1;
    }
  }

  if (descriptionColumns.length === 0) {
    const used = new Set([dateColumn, amountColumn, debitColumn, creditColumn]);
    const textCols = cols.filter((i) => !used.has(i) && !amountish.includes(i));
    const avgLen = (i: number) => rows.reduce((s, r) => s + (r[i]?.length ?? 0), 0) / Math.max(rows.length, 1);
    const best = textCols.sort((a, b) => avgLen(b) - avgLen(a))[0];
    descriptionColumns = best == null ? [] : [best];
  }

  const amountMode: CsvMapping['amountMode'] = amountColumn < 0 && debitColumn >= 0 && creditColumn >= 0 ? 'split' : 'single';
  const dateFormat = detectDateFormat(rows.map((r) => r[dateColumn] ?? '')).format;

  const mapping: CsvMapping = {
    hasHeader,
    dateColumn,
    dateFormat,
    descriptionColumns,
    amountMode,
    amountColumn: amountMode === 'single' ? Math.max(amountColumn, 0) : -1,
    debitColumn,
    creditColumn,
    invertAmounts: false,
  };

  // Credit card exports often list purchases as positive numbers.
  if (accountType === 'credit' && amountMode === 'single') {
    const signs = rows.map((r) => parseAmountToCents(r[mapping.amountColumn] ?? '') ?? 0).filter((c) => c !== 0);
    const positive = signs.filter((c) => c > 0).length;
    if (signs.length > 0 && positive / signs.length >= 0.6) mapping.invertAmounts = true;
  }
  return mapping;
}

export interface MappedRow {
  rowIndex: number;
  date: string | null;
  description: string;
  amountCents: number | null;
  error: string | null;
}

export function applyMapping(parsed: ParsedCsv, mapping: CsvMapping): MappedRow[] {
  const rows = dataRows(parsed, mapping.hasHeader);
  const offset = mapping.hasHeader ? 1 : 0;
  return rows.map((r, i) => {
    const date = parseDate(r[mapping.dateColumn] ?? '', mapping.dateFormat);
    const description = mapping.descriptionColumns
      .map((c) => r[c] ?? '')
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    let amountCents: number | null;
    if (mapping.amountMode === 'single') {
      amountCents = parseAmountToCents(r[mapping.amountColumn] ?? '');
    } else {
      const debit = parseAmountToCents(r[mapping.debitColumn] ?? '');
      const credit = parseAmountToCents(r[mapping.creditColumn] ?? '');
      amountCents = debit == null && credit == null ? null : Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
    }
    // `|| 0`: flipping a $0.00 row gives -0, which Firestore stores as a double and the rules reject.
    if (amountCents != null && mapping.invertAmounts) amountCents = -amountCents || 0;

    let error: string | null = null;
    if (!date) error = `Can't read date "${r[mapping.dateColumn] ?? ''}"`;
    else if (amountCents == null) error = 'Missing amount';
    else if (!description) error = 'Missing description';
    return { rowIndex: i + offset, date, description, amountCents, error };
  });
}

/**
 * Turn mapped rows into transactions with deterministic IDs, so importing the
 * same (or an overlapping) file twice doesn't create duplicates. Identical
 * rows on the same day (two $2.10 coffees) get distinct IDs via an
 * occurrence counter.
 */
export function buildTransactions(
  mapped: MappedRow[],
  accountId: string,
  rules: Rule[],
  validCategoryIds: Set<string>
): NewTransaction[] {
  const seen = new Map<string, number>();
  const out: NewTransaction[] = [];
  for (const row of mapped) {
    if (row.error || !row.date || row.amountCents == null) continue;
    const base = `${accountId}|${row.date}|${row.amountCents}|${row.description.toUpperCase()}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    out.push({
      id: `csv-${stableHash(`${base}|${occurrence}`)}`,
      accountId,
      date: row.date,
      amountCents: row.amountCents,
      description: row.description,
      categoryId: categorize(row.description, row.amountCents, rules, validCategoryIds).categoryId,
      notes: '',
      source: 'csv',
    });
  }
  return out;
}
