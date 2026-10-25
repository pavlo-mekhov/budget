import { categorize } from './categorize';
import { stableHash } from './hash';
import { parseAmountToCents } from './money';
import { MAX_DESCRIPTION_LENGTH, type NewTransaction, type Rule } from './types';

/**
 * Neo Everyday PDF statements (Peoples Bank of Canada). Page 1 has the period and the opening and closing
 * balances and totals; then a "Transactions" table: Transaction Date, Posted Date, Description, Credits,
 * Debits (printed negative), Balance. Dates have no year ("Sep 11"). Every row's running balance is
 * checked, so a misread row stops the import instead of slipping in.
 */

/** One piece of text as pdf.js places it: x and y of its baseline's start, in points from the bottom left. */
export interface PdfTextItem {
  str: string;
  x: number;
  y: number;
}

export interface NeoRow {
  /** Transaction date, "YYYY-MM-DD". */
  date: string;
  postedDate: string;
  description: string;
  amountCents: number;
  balanceCents: number;
  /** 1-based page, to point at the row when a check fails. */
  page: number;
}

export interface NeoStatement {
  from: string;
  to: string;
  openingCents: number;
  closingCents: number;
  totalCreditsCents: number;
  totalDebitsCents: number;
  rows: NeoRow[];
}

/** A statement that can't be read, or doesn't add up. `row` is the one it happened on, as printed. */
export class NeoStatementError extends Error {
  constructor(
    message: string,
    readonly row?: string
  ) {
    super(message);
    this.name = 'NeoStatementError';
  }
}

/** Does the file start like a PDF ("%PDF-")? */
export function looksLikePdf(bytes: ArrayBuffer): boolean {
  const head = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 5));
  return String.fromCharCode(...head) === '%PDF-';
}

interface Line {
  page: number;
  y: number;
  cells: { x: number; str: string }[];
  text: string;
}

/** Items closer than this vertically share a line. */
const LINE_TOLERANCE = 2.5;

function toLines(pages: PdfTextItem[][]): Line[] {
  const lines: Line[] = [];
  pages.forEach((items, p) => {
    const sorted = items.filter((i) => i.str.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
    const pageLines: Line[] = [];
    for (const item of sorted) {
      const line = pageLines.find((l) => Math.abs(l.y - item.y) <= LINE_TOLERANCE);
      if (line) line.cells.push({ x: item.x, str: item.str.trim() });
      else pageLines.push({ page: p + 1, y: item.y, cells: [{ x: item.x, str: item.str.trim() }], text: '' });
    }
    for (const l of pageLines) {
      l.cells.sort((a, b) => a.x - b.x);
      l.text = l.cells.map((c) => c.str).join(' ');
    }
    lines.push(...pageLines.sort((a, b) => b.y - a.y));
  });
  return lines;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const SHORT_DATE = /^([A-Za-z]{3})\.? (\d{1,2})$/;
const MONEY = /^[-−]?\$?\d{1,3}(?:,\d{3})*\.\d{2}$|^[-−]?\$?\d+\.\d{2}$/;

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

function monthOf(name: string): number | null {
  const i = MONTHS.indexOf(name.slice(0, 3).toLowerCase());
  return i < 0 ? null : i + 1;
}

function validDate(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? iso(y, m, d) : null;
}

/** "Sep 1, 2026 - Sep 30, 2026" anywhere on a line. */
const PERIOD = /([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})\s*(?:-|–|—|to)\s*([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})/;

/**
 * "Sep 11" in the year that puts it nearest the statement period: a December row on a January
 * statement is from the year before, a January row on a December one from the year after.
 */
export function dateInPeriod(short: string, from: string, to: string): string | null {
  const m = SHORT_DATE.exec(short.trim());
  const month = m ? monthOf(m[1]) : null;
  if (!m || !month) return null;
  const day = Number(m[2]);
  const ms = (s: string) => Date.parse(`${s}T00:00:00Z`);
  let best: { date: string; gap: number } | null = null;
  for (let y = Number(from.slice(0, 4)) - 1; y <= Number(to.slice(0, 4)) + 1; y++) {
    const date = validDate(y, month, day);
    if (!date) continue;
    const gap = Math.max(ms(from) - ms(date), ms(date) - ms(to), 0);
    if (!best || gap < best.gap) best = { date, gap };
  }
  return best?.date ?? null;
}

/** The money amount on the line after `label`, or on the line just below it. */
function labelledAmount(lines: Line[], label: RegExp): number | null {
  const at = lines.findIndex((l) => label.test(l.text));
  if (at < 0) return null;
  for (const line of [lines[at], lines[at + 1]]) {
    if (!line) continue;
    const labelX = lines[at].cells.find((c) => label.test(c.str))?.x ?? -Infinity;
    const money = line.cells.filter((c) => MONEY.test(c.str) && (line !== lines[at] || c.x > labelX));
    if (money.length) return parseAmountToCents(money[money.length - 1].str.replace('−', '-'));
  }
  return null;
}

const isHeader = (l: Line) => /\bDescription\b/i.test(l.text) && /\bBalance\b/i.test(l.text);

const money = (s: string) => parseAmountToCents(s.replace('−', '-'));

/** Read a Neo statement from its pages' text, and check that every row and total adds up. Throws NeoStatementError. */
export function parseNeoStatement(pages: PdfTextItem[][]): NeoStatement {
  const lines = toLines(pages);
  const period = lines.map((l) => PERIOD.exec(l.text)).find(Boolean);
  const from = period && monthOf(period[1]) ? validDate(Number(period[3]), monthOf(period[1])!, Number(period[2])) : null;
  const to = period && monthOf(period[4]) ? validDate(Number(period[6]), monthOf(period[4])!, Number(period[5])) : null;
  if (!from || !to) throw new NeoStatementError('Can’t find the statement period (like “Sep 1, 2026 - Sep 30, 2026”). Is this a Neo statement?');

  const opening = labelledAmount(lines, /^Opening balance/i);
  const closing = labelledAmount(lines, /^Closing balance/i);
  const credits = labelledAmount(lines, /^Total credits/i);
  const debits = labelledAmount(lines, /^Total debits/i);
  if (opening == null || closing == null) throw new NeoStatementError('Can’t find the opening and closing balances on the first page.');

  const headerAt = lines.findIndex(isHeader);
  if (headerAt < 0) throw new NeoStatementError('Can’t find the transactions table (the Description … Balance header).');
  const descriptionX = lines[headerAt].cells.find((c) => /^Description/i.test(c.str))?.x ?? 0;

  const rows: (NeoRow & { line: string })[] = [];
  let last: { page: number; y: number } | null = null;
  for (const line of lines.slice(headerAt + 1)) {
    // Each page repeats the header; its lines aren't rows.
    if (isHeader(line) || /^(Transaction|Posted)( Date)?$/i.test(line.text)) continue;
    const [first, second] = line.cells;
    if (first && SHORT_DATE.test(first.str)) {
      const amounts: string[] = [];
      for (let i = line.cells.length - 1; i >= 0 && MONEY.test(line.cells[i].str) && amounts.length < 2; i--) amounts.unshift(line.cells[i].str);
      const dateCells = second && SHORT_DATE.test(second.str) ? 2 : 1;
      const description = line.cells.slice(dateCells, line.cells.length - amounts.length).map((c) => c.str).join(' ');
      const date = dateInPeriod(first.str, from, to);
      const postedDate = dateCells === 2 ? dateInPeriod(second.str, from, to) : date;
      if (amounts.length < 2 || !date || !postedDate) throw new NeoStatementError('Can’t read this row (it needs dates, an amount and a balance).', line.text);
      rows.push({ date, postedDate, description, amountCents: money(amounts[0])!, balanceCents: money(amounts[1])!, page: line.page, line: line.text });
      last = { page: line.page, y: line.y };
      continue;
    }
    // A description too long for its cell wraps onto the next line, under the Description column.
    const prev = rows[rows.length - 1];
    const wrapped =
      prev &&
      last &&
      line.page === last.page &&
      last.y - line.y < 20 &&
      Math.abs((first?.x ?? 0) - descriptionX) < 15 &&
      !line.cells.some((c) => MONEY.test(c.str));
    if (wrapped) {
      prev.description = `${prev.description} ${line.text}`;
      prev.line = `${prev.line} ${line.text}`;
      last = { page: line.page, y: line.y };
    }
  }
  if (rows.length === 0) throw new NeoStatementError('No transactions found in this statement.');

  // Every row: the balance before it, plus its amount, is its balance.
  let balance = opening;
  for (const row of rows) {
    if (balance + row.amountCents !== row.balanceCents) {
      throw new NeoStatementError(
        `This row doesn’t add up: ${fmt(balance)} + ${fmt(row.amountCents)} should be ${fmt(balance + row.amountCents)}, but the statement says ${fmt(row.balanceCents)}. Nothing was imported.`,
        row.line
      );
    }
    balance = row.balanceCents;
  }
  if (balance !== closing) throw new NeoStatementError(`The rows end at ${fmt(balance)}, but the closing balance is ${fmt(closing)}. Nothing was imported.`);
  const sumCredits = rows.reduce((s, r) => s + Math.max(r.amountCents, 0), 0);
  const sumDebits = rows.reduce((s, r) => s + Math.min(r.amountCents, 0), 0);
  if (credits != null && Math.abs(credits) !== sumCredits) throw new NeoStatementError(`The credits add up to ${fmt(sumCredits)}, but the statement’s total is ${fmt(Math.abs(credits))}. Nothing was imported.`);
  if (debits != null && Math.abs(debits) !== -sumDebits) throw new NeoStatementError(`The debits add up to ${fmt(-sumDebits)}, but the statement’s total is ${fmt(Math.abs(debits))}. Nothing was imported.`);

  return {
    from,
    to,
    openingCents: opening,
    closingCents: closing,
    totalCreditsCents: sumCredits,
    totalDebitsCents: -sumDebits,
    rows: rows.map(({ line: _, ...r }) => ({ ...r, description: capDescription(r.description.replace(/\s+/g, ' ').trim()) })),
  };
}

const fmt = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`;

function capDescription(s: string): string {
  return s.length <= MAX_DESCRIPTION_LENGTH ? s : s.slice(0, MAX_DESCRIPTION_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/**
 * The day the closing balance is as of: the period's end, or a later transaction date if a row printed has
 * one. Neo seems to put rows on a statement by transaction date (a row from the period's last day, posted
 * the day after, is on it), so the rows dated after this day are taken as the ones the balance doesn't
 * include. That's to be checked against real statements; consecutive PDFs are checked by their opening
 * balance instead (reconcileStatements), which doesn't depend on it.
 */
export function statementBalanceDate(statement: Pick<NeoStatement, 'to' | 'rows'>): string {
  return statement.rows.reduce((latest, r) => (r.date > latest ? r.date : latest), statement.to);
}

/**
 * Transactions with IDs from what the statement prints. The running balance is part of the ID, so two
 * identical rows on one day (two $3.30 fares) stay apart, and a later statement overlapping this one
 * gives the shared rows the same IDs.
 */
export function buildPdfTransactions(
  statement: NeoStatement,
  accountId: string,
  rules: Rule[],
  validCategoryIds: Set<string>,
  ownNames: string[] = []
): NewTransaction[] {
  return statement.rows.map((r) => ({
    id: `pdf-${stableHash(`${accountId}|${r.date}|${r.amountCents}|${r.description.toUpperCase()}|${r.balanceCents}`)}`,
    accountId,
    date: r.date,
    amountCents: r.amountCents,
    description: r.description || 'Neo transaction',
    categoryId: categorize(r.description, r.amountCents, rules, validCategoryIds, ownNames).categoryId,
    notes: '',
    source: 'pdf',
  }));
}
