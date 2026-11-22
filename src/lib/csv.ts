import { categorize } from './categorize';
import { detectDateFormat, parseDate, type DateFormat } from './dates';
import { stableHash } from './hash';
import { parseAmountToCents } from './money';
import { MAX_DESCRIPTION_LENGTH, type Account, type NewTransaction, type Rule, type Transaction } from './types';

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

/** A CSV file's rows (parseCsvText, in csv-text.ts). */
export interface ParsedCsv {
  rows: string[][];
  columnCount: number;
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

/** A first row holding no date and no money amount is a header. */
function looksLikeHeader(parsed: ParsedCsv): boolean {
  const first = parsed.rows[0] ?? [];
  return first.length > 0 && !first.some(looksLikeDate) && !first.some((c) => looksLikeAmount(c) && /[.,]\d{2}$/.test(c));
}

/** Guess the column mapping from the file's header row and contents. */
export function detectMapping(parsed: ParsedCsv, accountType?: string): CsvMapping {
  const first = parsed.rows[0] ?? [];
  const hasHeader = looksLikeHeader(parsed);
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
  mapping.invertAmounts = detectInvertAmounts(parsed, mapping, accountType);
  return mapping;
}

/** Credit card exports often list purchases as positive numbers. Reads the columns as `mapping` has them. */
export function detectInvertAmounts(parsed: ParsedCsv, mapping: CsvMapping, accountType?: string): boolean {
  if (accountType !== 'credit' || mapping.amountMode !== 'single') return false;
  const rows = dataRows(parsed, mapping.hasHeader).slice(0, 200);
  const signs = rows.map((r) => parseAmountToCents(r[mapping.amountColumn] ?? '') ?? 0).filter((c) => c !== 0);
  const positive = signs.filter((c) => c > 0).length;
  return signs.length > 0 && positive / signs.length >= 0.6;
}

/**
 * Identifies a bank's export layout, so the column settings last used on it apply to the next file.
 * A header row names the columns. A file without one (CIBC, TD) is told apart only by what each column
 * holds, so two banks can share a signature; the preview still shows what the settings make of the file.
 */
export function importSignature(parsed: ParsedCsv): string {
  const cols = Array.from({ length: parsed.columnCount }, (_, i) => i);
  if (looksLikeHeader(parsed)) {
    const header = parsed.rows[0];
    return `${parsed.columnCount}|header|${cols.map((i) => (header[i] ?? '').toLowerCase().replace(/[^a-z0-9$]+/g, ' ').trim()).join('|')}`;
  }
  const rows = parsed.rows.slice(0, 200);
  // A debit or credit column can be empty all month, so an empty column counts as an amount column.
  const kind = (i: number) => (share(rows, i, looksLikeDate) > 0.5 ? 'date' : share(rows, i, (s) => s === '' || looksLikeAmount(s)) > 0.95 ? 'amount' : 'text');
  return `${parsed.columnCount}|columns|${cols.map(kind).join('|')}`;
}

/**
 * The column settings for a file: the account's own from its last import of this layout; else another
 * account's, with "Flip signs" guessed again for this account's type; else a fresh guess.
 * `from` is the account whose saved settings were used, null for a fresh guess.
 */
export function chooseMapping(
  parsed: ParsedCsv,
  account: Pick<Account, 'id' | 'importProfile'> & { type?: Account['type'] },
  accounts: Account[]
): { mapping: CsvMapping; from: string | null } {
  const signature = importSignature(parsed);
  if (account.importProfile?.signature === signature) return { mapping: account.importProfile.mapping, from: account.id };
  const other = accounts.find((a) => a.id !== account.id && a.importProfile?.signature === signature);
  if (other?.importProfile) {
    const { mapping } = other.importProfile;
    return { mapping: { ...mapping, invertAmounts: detectInvertAmounts(parsed, mapping, account.type) }, from: other.id };
  }
  return { mapping: detectMapping(parsed, account.type), from: null };
}

export interface MappedRow {
  rowIndex: number;
  date: string | null;
  description: string;
  amountCents: number | null;
  error: string | null;
  /** The bank's status column says the charge never went through (Declined). Its `error` says so too. */
  notCharged?: boolean;
}

/** What banks put in a status column. Neo's credit card CSV: "Posted" or "Declined". */
const STATUS_WORD = /^(posted|pending|declined|rejected|failed|cancell?ed|void(ed)?|reversed|authori[sz]ed|approved|completed|cleared|settled)$/i;
/** A status meaning no money moved, so the row isn't a transaction. A pending row is a real charge still settling. */
const NOT_CHARGED = /^(declined|rejected|failed|cancell?ed|void(ed)?)$/i;

/**
 * The file's status column: one the mapping doesn't use, holding only status words. Found by what it holds,
 * not its header, so column settings saved before this existed find it too.
 */
export function statusColumn(parsed: ParsedCsv, mapping: CsvMapping): number {
  const used = new Set([mapping.dateColumn, ...mapping.descriptionColumns, mapping.amountColumn, mapping.debitColumn, mapping.creditColumn]);
  const rows = dataRows(parsed, mapping.hasHeader);
  for (let i = 0; i < parsed.columnCount; i++) {
    if (used.has(i)) continue;
    const values = rows.map((r) => (r[i] ?? '').trim()).filter(Boolean);
    if (values.length && values.every((v) => STATUS_WORD.test(v))) return i;
  }
  return -1;
}

/**
 * The rules reject a longer description, failing its row's whole import batch and stopping the ones
 * after it. Cut here, before buildTransactions hashes it into the ID, and not inside an emoji.
 */
function capDescription(s: string): string {
  return s.length <= MAX_DESCRIPTION_LENGTH ? s : s.slice(0, MAX_DESCRIPTION_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

export function applyMapping(parsed: ParsedCsv, mapping: CsvMapping): MappedRow[] {
  const rows = dataRows(parsed, mapping.hasHeader);
  const offset = mapping.hasHeader ? 1 : 0;
  const status = statusColumn(parsed, mapping);
  return rows.map((r, i) => {
    const date = parseDate(r[mapping.dateColumn] ?? '', mapping.dateFormat);
    const description = capDescription(
      mapping.descriptionColumns
        .map((c) => r[c] ?? '')
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
    );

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
    const said = status >= 0 ? (r[status] ?? '').trim() : '';
    if (!error && NOT_CHARGED.test(said)) {
      return { rowIndex: i + offset, date, description, amountCents, error: `${said} by the bank, so never charged`, notCharged: true };
    }
    return { rowIndex: i + offset, date, description, amountCents, error };
  });
}

/** A row that gets an ID: one to import, or one the bank declined. */
const counted = (row: MappedRow) => (!row.error || !!row.notCharged) && !!row.date && row.amountCents != null;

/**
 * Each row's ID, or null for a row that didn't read. Identical rows on the same day (two $2.10 coffees)
 * get distinct IDs via an occurrence counter.
 *
 * A declined row gets one too, though it isn't imported: files imported before declined rows were skipped
 * counted them, so an identical row after one keeps the ID it got then, and a declined row imported then
 * can be found by its ID.
 *
 * `lossy`: the same rows mapped from lossyUtf8Text, for a file that isn't valid UTF-8. Rows keep the
 * IDs they got when such files were read that way, so those imported then are recognised. They're
 * counted first and in full, as they were then; a row that didn't read then gets its own ID.
 */
export function rowIds(mapped: MappedRow[], accountId: string, lossy?: MappedRow[] | null): (string | null)[] {
  const seen = new Map<string, number>();
  const idOf = (row: MappedRow) => {
    const base = `${accountId}|${row.date}|${row.amountCents}|${row.description.toUpperCase()}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `csv-${stableHash(`${base}|${occurrence}`)}`;
  };
  const lossyIds: (string | undefined)[] = [];
  if (lossy && lossy.length === mapped.length) {
    lossy.forEach((l, i) => {
      if (!counted(l)) return;
      const id = idOf(l);
      if (l.date === mapped[i].date && l.amountCents === mapped[i].amountCents) lossyIds[i] = id;
    });
  }
  return mapped.map((row, i) => (counted(row) ? (lossyIds[i] ?? idOf(row)) : null));
}

/**
 * The IDs the file's declined rows got when declined rows were imported, to find those still stored and offer
 * to delete them. `matchesCharge` marks one that shares its day, amount and description with a charge that
 * went through (a retry after a decline): identical rows are told apart only by their order in the file, so
 * its stored row may be the real charge, imported from an export that listed them in another order. Those are
 * still listed, so the extra copies aren't missed, but left to be sorted out by hand.
 */
export function declinedRowIds(mapped: MappedRow[], accountId: string, lossy?: MappedRow[] | null): { id: string; matchesCharge: boolean }[] {
  const key = (row: MappedRow) => `${row.date}|${row.amountCents}|${row.description.toUpperCase()}`;
  const charged = new Set(mapped.filter((row) => !row.error).map(key));
  const ids = rowIds(mapped, accountId, lossy);
  return ids.flatMap((id, i) => (id && mapped[i].notCharged ? [{ id, matchesCharge: charged.has(key(mapped[i])) }] : []));
}

/**
 * Turn mapped rows into transactions with deterministic IDs (rowIds), so importing the same (or an
 * overlapping) file twice doesn't create duplicates. Rows with an error, declined ones included, are left out.
 */
export function buildTransactions(
  mapped: MappedRow[],
  accountId: string,
  rules: Rule[],
  validCategoryIds: Set<string>,
  lossy?: MappedRow[] | null,
  ownNames: string[] = []
): NewTransaction[] {
  const ids = rowIds(mapped, accountId, lossy);
  const out: NewTransaction[] = [];
  for (const [i, row] of mapped.entries()) {
    const id = ids[i];
    if (row.error || !id || !row.date || row.amountCents == null) continue;
    out.push({
      id,
      accountId,
      date: row.date,
      amountCents: row.amountCents,
      description: row.description,
      categoryId: categorize(row.description, row.amountCents, rules, validCategoryIds, ownNames).categoryId,
      notes: '',
      source: 'csv',
    });
  }
  return out;
}

type Row = Pick<NewTransaction, 'accountId' | 'date' | 'amountCents' | 'description'>;

const rowKey = (t: Row, withDescription = true) =>
  `${t.accountId}|${t.date}|${t.amountCents}${withDescription ? `|${t.description.toUpperCase()}` : ''}`;

/**
 * Where a bank row lands under other column settings: "Flip signs", other description columns.
 * The other date order isn't checked: it moves rows into other months, where habits and repeat
 * purchases line up by chance, and skipping a real row is worse than a rare duplicate.
 */
const REMAPS: { shift: (t: Row) => Row | null; key: (t: Row) => string }[] = [
  { shift: (t) => (t.amountCents ? { ...t, amountCents: -t.amountCents } : null), key: (t) => rowKey(t) },
  { shift: (t) => t, key: (t) => rowKey(t, false) },
];

/** The days to load stored transactions for before calling findRemappedRows. */
export function remapLookupDates(incoming: Row[]): string[] {
  return [...new Set(incoming.map((t) => t.date))];
}

/**
 * IDs of incoming rows that look already imported into the account with other column settings.
 * Their IDs hash the remapped values, so the ID check alone would add the same bank rows again.
 *
 * A twin is a stored CSV row in the same account matching one of REMAPS (opposite sign with the
 * same date and description; or the same date and amount with another description). Each stored
 * row pairs once, and stored rows this file re-imports exactly can't pair, so a same-day refund of
 * a purchase that's also in the file still imports.
 *
 * A settings change moves every row, while a refund or a habitual purchase (the same coffee every
 * weekday) lines up only by chance, and skipping a real row is worse than a rare duplicate. So a
 * kind of twin counts only when:
 * - twins fall on 2+ days among rows that are one of a kind in the file (no other row shares what
 *   the twin matched on, bar the date), so a file sharing one day with an earlier import, or
 *   matching only habits, never counts; and
 * - on the days the file shares with stored rows in the account, they're more than half of the
 *   file's rows and more than half of the stored rows the file doesn't re-import exactly.
 */
export function findRemappedRows(incoming: NewTransaction[], stored: Transaction[]): Set<string> {
  const imported = stored.filter((s) => s.source === 'csv');
  const storedIds = new Set(stored.map((s) => s.id));
  const incomingIds = new Set(incoming.map((t) => t.id));
  const storedDays = new Set(imported.map((s) => `${s.accountId}|${s.date}`));
  const remapped = new Set<string>();
  for (const { shift, key } of REMAPS) {
    const pool = new Map<string, number>();
    for (const s of imported) if (!incomingIds.has(s.id)) pool.set(key(s), (pool.get(key(s)) ?? 0) + 1);
    const habit = (t: Row) => key({ ...t, date: '' });
    const repeats = new Map<string, number>();
    for (const t of incoming) repeats.set(habit(t), (repeats.get(habit(t)) ?? 0) + 1);
    let compared = 0;
    const days = new Set<string>();
    const twins: NewTransaction[] = [];
    for (const t of incoming) {
      const shifted = shift(t);
      if (!shifted || !storedDays.has(`${t.accountId}|${shifted.date}`)) continue;
      compared++;
      days.add(`${t.accountId}|${shifted.date}`);
      const left = pool.get(key(shifted)) ?? 0;
      if (storedIds.has(t.id) || !left) continue;
      pool.set(key(shifted), left - 1);
      twins.push(t);
    }
    const oneOffDays = new Set(twins.filter((t) => repeats.get(habit(t)) === 1).map((t) => t.date));
    const others = imported.filter((s) => !incomingIds.has(s.id) && days.has(`${s.accountId}|${s.date}`)).length;
    if (oneOffDays.size >= 2 && twins.length * 2 > Math.max(compared, others)) twins.forEach((t) => remapped.add(t.id));
  }
  return remapped;
}
