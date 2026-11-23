import { stableHash } from './hash';
import { parseAmountToCents } from './money';
import type { ScannedReceipt } from './receipt-scan';

/**
 * The receipt log: a fast tally of paper receipts (gas, meals, materials…), each just a year, a category and an
 * amount, for totals at tax time. Brought over from Tracktable. Separate from the receipts read off a transaction
 * (receipts.ts): those are files attached to bank rows; these are amounts typed in, with no transaction behind them.
 *
 * Firestore: users/{uid}/receiptLog/{id}. The categories live on the profile (receiptCategories).
 */

export interface ReceiptLogCategory {
  /** Stable: entries point at it. Lowercase letters, digits and dashes. */
  id: string;
  label: string;
  /** The key that picks it on a keyboard: one lowercase character, not a digit, '.', ',' or a space. */
  key: string;
}

export interface ReceiptLogEntry {
  id: string;
  year: number;
  categoryId: string;
  /** Integer cents: positive for a purchase, negative for a refund (which takes it off the totals). */
  cents: number;
  /**
   * The business it's for. Unset or null: not assigned yet, so it's there for whichever business turns out to need it
   * (byBusiness counts those apart).
   */
  businessId?: string | null;
  /** 1–12: the month it's logged under. Unset on entries logged by year only (before months, or Tracktable's). */
  month?: number | null;
  /** A few words to know it by ("lumber for the deck"); pairing a scan uses them too. */
  note?: string | null;
  /** The scan confirmed onto it (receipt-scan.ts), and what the person confirmed from it. */
  scanId?: string | null;
  /**
   * The receipt's other scans, when it's more than one file (receipt-bundle.ts): its other pages and invoices, and the
   * card slip that paid it, which may be on several receipts it paid for together.
   */
  linkedScanIds?: string[] | null;
  receipt?: ScannedReceipt | null;
  /** A refund's: the logged sale it refunds (its entry's ID). */
  refundOf?: string | null;
  /** Epoch ms; orders the log. */
  createdAt: number;
}

export type NewReceiptLogEntry = Omit<ReceiptLogEntry, 'id' | 'createdAt'>;

/** Whether a receipt was confirmed onto the entry: its scan, or what was kept from it when the scan was deleted. */
export const hasConfirmedReceipt = (e: Pick<ReceiptLogEntry, 'scanId' | 'receipt'>): boolean => !!(e.scanId || e.receipt);

/** What an entry's business picker and filters use for "not assigned". */
export const UNASSIGNED = '';

/** The entry's business, or UNASSIGNED. */
export function businessOf(e: Pick<ReceiptLogEntry, 'businessId'>): string {
  return e.businessId || UNASSIGNED;
}

/** A business's name for the log, with "Not assigned" for none and a fallback for one that's gone (deleted, or no longer shared). */
export function businessLabeler(businesses: readonly { id: string; name: string }[]): (id: string) => string {
  const byId = new Map(businesses.map((b) => [b.id, b.name]));
  return (id) => (id === UNASSIGNED ? 'Not assigned' : (byId.get(id) ?? 'Removed business'));
}

/** Count and total per business (UNASSIGNED for those not assigned): the businesses listed first, in order, then any others. */
export function byBusiness(entries: ReceiptLogEntry[], businessIds: readonly string[] = []): { id: string; cents: number; count: number }[] {
  const totals = new Map<string, { id: string; cents: number; count: number }>();
  for (const e of entries) {
    const id = businessOf(e);
    const t = totals.get(id) ?? { id, cents: 0, count: 0 };
    t.cents += e.cents;
    t.count += 1;
    totals.set(id, t);
  }
  const order = (id: string) => (id === UNASSIGNED ? businessIds.length : businessIds.indexOf(id) === -1 ? businessIds.length + 1 : businessIds.indexOf(id));
  return [...totals.values()].sort((a, b) => order(a.id) - order(b.id) || (a.id < b.id ? -1 : 1));
}

/** firestore.rules rejects more, longer labels, or larger amounts. */
export const MAX_RECEIPT_CATEGORIES = 9;
export const MAX_RECEIPT_LABEL = 30;
export const MAX_RECEIPT_CENTS = 100_000_000 - 1;
export const MIN_RECEIPT_YEAR = 1900;
export const MAX_RECEIPT_YEAR = 2100;

/** Tracktable's four, with its keys. */
export const DEFAULT_RECEIPT_CATEGORIES: readonly ReceiptLogCategory[] = [
  { id: 'gas', label: 'Gas', key: 'g' },
  { id: 'food', label: 'Food', key: 'f' },
  { id: 'materials', label: 'Materials', key: 'm' },
  { id: 'personal', label: 'Personal', key: 'p' },
];

/** One colour per place in the list, from a categorical palette that reads in light and dark. */
const PALETTE = ['#e0832b', '#1baf7a', '#2a78d6', '#8e5bd6', '#c9a227', '#d23f8a', '#2aa5b5', '#7f8c2a', '#a0694a'];

export function receiptCategoryColor(index: number): string {
  return PALETTE[((index % PALETTE.length) + PALETTE.length) % PALETTE.length];
}

/** The profile's categories, or the defaults when it has none (or they don't hold up). */
export function receiptCategoriesOf(profile: { receiptCategories?: ReceiptLogCategory[] | null } | null): ReceiptLogCategory[] {
  const saved = profile?.receiptCategories;
  return saved && saved.length && !validateReceiptCategories(saved) ? saved : [...DEFAULT_RECEIPT_CATEGORIES];
}

/** Digits, separators and whitespace type amounts; named keys (Enter, arrows, Esc…) drive the log. */
export function isBindable(key: string): boolean {
  return key.length === 1 && !/[\d.,\s]/.test(key);
}

export function categoryForKey(categories: ReceiptLogCategory[], key: string): ReceiptLogCategory | undefined {
  const k = key.toLowerCase();
  return categories.find((c) => c.key === k);
}

/** What's wrong with a category list, or null when it can be saved. */
export function validateReceiptCategories(categories: ReceiptLogCategory[]): string | null {
  if (categories.length === 0) return 'Keep at least one category.';
  if (categories.length > MAX_RECEIPT_CATEGORIES) return `At most ${MAX_RECEIPT_CATEGORIES} categories.`;
  const ids = new Set<string>();
  const keys = new Set<string>();
  const labels = new Set<string>();
  for (const c of categories) {
    const label = c.label.trim();
    if (!label) return 'Every category needs a name.';
    if (label.length > MAX_RECEIPT_LABEL) return `“${label.slice(0, 20)}…” is too long: ${MAX_RECEIPT_LABEL} characters at most.`;
    if (labels.has(label.toLowerCase())) return `Two categories are called “${label}”.`;
    if (!/^[a-z0-9-]{1,40}$/.test(c.id) || ids.has(c.id)) return 'A category’s ID is missing or repeated.';
    if (!isBindable(c.key) || c.key !== c.key.toLowerCase()) return `“${c.key}” can’t be a key: digits, “.” and “,” type amounts.`;
    if (keys.has(c.key)) return `Two categories use the key ${c.key.toUpperCase()}.`;
    labels.add(label.toLowerCase());
    ids.add(c.id);
    keys.add(c.key);
  }
  return null;
}

/** An ID for a new category, from its label, not taken by any in the list. */
export function newCategoryId(label: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    label
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30) || 'category';
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** The first letter of the label that's free as a key, else any free letter. */
export function suggestKey(label: string, categories: ReceiptLogCategory[]): string {
  const used = new Set(categories.map((c) => c.key));
  const candidates = [...label.toLowerCase(), ...'abcdefghijklmnopqrstuvwxyz'];
  return candidates.find((ch) => /^[a-z]$/.test(ch) && !used.has(ch)) ?? '';
}

/** Keep digits and one decimal point (a comma counts as one), at most 2 decimals and 9 whole digits: for typing. */
export function sanitizeAmount(raw: string): string {
  const s = raw.replace(/,/g, '.').replace(/[^\d.]/g, '');
  const dot = s.indexOf('.');
  if (dot === -1) return s.slice(0, 9);
  return s.slice(0, Math.min(dot, 9)) + '.' + s.slice(dot + 1).replace(/\./g, '').slice(0, 2);
}

/** A typed amount in cents, or null when it isn't a positive amount the log takes. */
export function amountToCents(amount: string): number | null {
  const m = /^(\d*)(?:\.(\d{0,2}))?$/.exec(amount);
  if (!m || (!m[1] && !m[2])) return null;
  const cents = Number(m[1] || 0) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
  return cents > 0 && cents <= MAX_RECEIPT_CENTS ? cents : null;
}

/** firestore.rules rejects a longer note. */
export const MAX_RECEIPT_NOTE = 200;

/** firestore.rules rejects more scans linked to one receipt. */
export const MAX_LINKED_SCANS = 20;
const SCAN_ID = /^[0-9a-f]{64}$/;

export function isValidEntry(e: Pick<ReceiptLogEntry, 'year' | 'categoryId' | 'cents' | 'businessId' | 'month' | 'note' | 'scanId'> & { refundOf?: string | null; linkedScanIds?: unknown }): boolean {
  const linked = e.linkedScanIds;
  return (
    (linked == null ||
      (Array.isArray(linked) && linked.length >= 1 && linked.length <= MAX_LINKED_SCANS && linked.every((id) => typeof id === 'string' && SCAN_ID.test(id) && id !== e.scanId) && new Set(linked).size === linked.length)) &&
    (e.refundOf == null || (typeof e.refundOf === 'string' && e.refundOf.length > 0 && e.refundOf.length <= 128 && e.cents < 0)) &&
    (e.month == null || (Number.isInteger(e.month) && e.month >= 1 && e.month <= 12)) &&
    (e.note == null || (typeof e.note === 'string' && e.note.length <= MAX_RECEIPT_NOTE)) &&
    (e.scanId == null || (typeof e.scanId === 'string' && /^[0-9a-f]{64}$/.test(e.scanId))) &&
    (e.businessId == null || (typeof e.businessId === 'string' && e.businessId.length > 0 && e.businessId.length <= 128)) &&
    Number.isInteger(e.year) &&
    e.year >= MIN_RECEIPT_YEAR &&
    e.year <= MAX_RECEIPT_YEAR &&
    typeof e.categoryId === 'string' &&
    e.categoryId.length > 0 &&
    Number.isInteger(e.cents) &&
    e.cents !== 0 &&
    Math.abs(e.cents) <= MAX_RECEIPT_CENTS
  );
}

/** Oldest first, as logged. */
export function sortEntries(entries: ReceiptLogEntry[]): ReceiptLogEntry[] {
  return [...entries].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface SummaryRow {
  /** The year, or 'Total'. */
  label: string;
  byCategory: Record<string, number>;
  cents: number;
  count: number;
}

/**
 * One row per year (oldest first) plus a grand total. byCategory has every category ID that occurs, and the
 * ones asked for, so columns line up; an entry on a category no longer in the list still counts.
 */
export function summarize(entries: ReceiptLogEntry[], categoryIds: string[] = []): { rows: SummaryRow[]; total: SummaryRow } {
  const empty = (label: string): SummaryRow => ({ label, byCategory: Object.fromEntries(categoryIds.map((id) => [id, 0])), cents: 0, count: 0 });
  const byYear = new Map<number, SummaryRow>();
  const total = empty('Total');
  for (const e of entries) {
    let row = byYear.get(e.year);
    if (!row) byYear.set(e.year, (row = empty(String(e.year))));
    for (const r of [row, total]) {
      r.byCategory[e.categoryId] = (r.byCategory[e.categoryId] ?? 0) + e.cents;
      r.cents += e.cents;
      r.count += 1;
    }
  }
  const rows = [...byYear.entries()].sort(([a], [b]) => a - b).map(([, r]) => r);
  return { rows, total };
}

/** Each year that has entries, newest first. */
export function yearsOf(entries: ReceiptLogEntry[]): number[] {
  return [...new Set(entries.map((e) => e.year))].sort((a, b) => b - a);
}

const csvCell = (s: string | number) => {
  const v = String(s);
  // Quote what CSV needs quoted, and stop a spreadsheet reading a label as a formula. A plain negative number (a
  // refund's amount, or a total refunds took below zero) stays a number.
  const safe = /^[=+\-@\t\r]/.test(v) && typeof s === 'string' && !/^-\d+(\.\d+)?$/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const amount = (cents: number) => (cents / 100).toFixed(2);

/**
 * The log as one CSV: a year × category summary, then every entry (oldest year first, then as logged) with the
 * same Year,Category,Amount columns Tracktable exported, so the file imports back (parseTracktableCsv). An ID
 * column follows: a receipt typed here has a random ID, which nothing in its row could derive, so without it the
 * file imported back would add every such receipt again.
 */
export function receiptLogCsv(entries: ReceiptLogEntry[], categories: ReceiptLogCategory[], businesses: readonly { id: string; name: string }[] = []): string {
  const labelOf = categoryLabeler(categories);
  const businessLabel = businessLabeler(businesses);
  const ids = categoryColumns(entries, categories);
  const { rows, total } = summarize(entries, ids);
  const lines: (string | number)[][] = [
    ['Summary'],
    ['Year', ...ids.map(labelOf), 'Total', 'Count'],
    ...[...rows, total].map((r) => [r.label, ...ids.map((id) => amount(r.byCategory[id] ?? 0)), amount(r.cents), r.count]),
    [],
    ['Year', 'Category', 'Amount', 'ID', 'Business'],
    ...[...entries]
      .sort((a, b) => a.year - b.year || a.createdAt - b.createdAt)
      .map((e) => [e.year, labelOf(e.categoryId), amount(e.cents), e.id, e.businessId ? businessLabel(e.businessId) : '']),
  ];
  return lines.map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function receiptLogFileName(years: number[] | null): string {
  return `receipts_${years && years.length ? [...years].sort((a, b) => a - b).join('-') : 'all-years'}.csv`;
}

/** The categories' labels, and a fallback for an entry whose category was removed. */
export function categoryLabeler(categories: ReceiptLogCategory[]): (id: string) => string {
  const byId = new Map(categories.map((c) => [c.id, c.label]));
  return (id) => byId.get(id) ?? `Removed (${id})`;
}

/** Column order for a summary: the list's categories, then any removed ones that still have entries. */
export function categoryColumns(entries: ReceiptLogEntry[], categories: ReceiptLogCategory[]): string[] {
  const listed = categories.map((c) => c.id);
  const known = new Set(listed);
  const orphans = [...new Set(entries.map((e) => e.categoryId))].filter((id) => !known.has(id)).sort();
  return [...listed, ...orphans];
}

export interface TracktableImport {
  /** With the file's IDs, else deterministic ones, so a receipt already logged is known again (withoutLogged). */
  entries: ReceiptLogEntry[];
  /** Labels in the file with no category of that name: added to the list, if there's room. */
  newCategories: ReceiptLogCategory[];
  /** Rows that couldn't be read, with their line numbers. */
  skipped: string[];
}

/** Rows a file may have: more is surely the wrong file. */
export const MAX_IMPORT_ROWS = 50_000;

/**
 * An ID read from a file becomes a Firestore document ID, so it's held to the shapes this app makes (Firestore's
 * auto IDs, randomId's hex, tt-…, demo-receipt-…): no '/', no '.' or '..', no reserved __…__, and short.
 */
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/**
 * Reads a Tracktable CSV export, as parseCsvText's rows (Year,Category,Amount; or this app's own export, whose entries follow a summary).
 * A row with an ID (this app's export has an ID column) keeps it. Any other row's ID comes from the n-th identical
 * row without one (same year, category and amount), the same each time, so the receipts of an unchanged file are
 * known again, and a file with one more receipt has just that one new. Category labels match the list's by
 * name, ignoring case, else a category's ID made from the label (it was renamed here since the last import); others
 * become new categories while there's room, else their rows are skipped.
 * Entries keep the file's order (createdAt counts up from `now`), so the log reads as it did. A Business column (this
 * app's export) matches `businesses` by name, ignoring case; a name that matches none leaves the receipt not assigned.
 */
export function parseTracktableCsv(
  rows: string[][],
  categories: ReceiptLogCategory[],
  now: number = Date.now(),
  businesses: readonly { id: string; name: string }[] = []
): TracktableImport {
  // The entries table starts after the last Year,Category,Amount header (this app's export has a summary first).
  let start = -1;
  rows.forEach((r, i) => {
    if (r.length >= 3 && r[0].toLowerCase() === 'year' && r[1].toLowerCase() === 'category' && r[2].toLowerCase() === 'amount') start = i;
  });
  if (start === -1) throw new Error('This isn’t a Tracktable export: it needs Year, Category and Amount columns.');
  const body = rows.slice(start + 1);
  if (body.length > MAX_IMPORT_ROWS) throw new Error(`That file has over ${MAX_IMPORT_ROWS.toLocaleString()} rows. Is it the right file?`);
  const idColumn = rows[start].findIndex((c, i) => i >= 3 && c.trim().toLowerCase() === 'id');
  const businessColumn = rows[start].findIndex((c, i) => i >= 3 && c.trim().toLowerCase() === 'business');
  const businessByName = new Map(businesses.map((b) => [b.name.trim().toLowerCase(), b.id]));

  const list = [...categories];
  const byLabel = new Map(list.map((c) => [c.label.trim().toLowerCase(), c]));
  const newCategories: ReceiptLogCategory[] = [];
  const skipped: string[] = [];
  const seen = new Map<string, number>();
  const fileIds = new Set<string>();
  const entries: ReceiptLogEntry[] = [];

  body.forEach((r, i) => {
    const line = start + i + 2;
    const [yearText = '', labelText = '', amountText = ''] = r;
    const year = Number(yearText);
    const cents = parseAmountToCents(amountText);
    const label = labelText.trim();
    if (!Number.isInteger(year) || year < MIN_RECEIPT_YEAR || year > MAX_RECEIPT_YEAR) return void skipped.push(`Line ${line}: “${yearText}” isn’t a year.`);
    // Negative is a refund (this app's export has them); never zero, as for one typed in (isValidEntry).
    if (cents == null || cents === 0 || Math.abs(cents) > MAX_RECEIPT_CENTS) return void skipped.push(`Line ${line}: “${amountText}” isn’t an amount.`);
    if (!label) return void skipped.push(`Line ${line}: no category.`);
    const fileId = idColumn === -1 ? '' : (r[idColumn] ?? '').trim();
    if (fileId && !FILE_ID.test(fileId)) return void skipped.push(`Line ${line}: “${fileId.slice(0, 40)}” isn’t a receipt ID.`);
    if (fileId && fileIds.has(fileId)) return void skipped.push(`Line ${line}: the receipt ID ${fileId} is on an earlier line too.`);

    let category = byLabel.get(label.toLowerCase()) ?? categories.find((c) => c.id === newCategoryId(label, []));
    if (!category) {
      if (list.length >= MAX_RECEIPT_CATEGORIES || label.length > MAX_RECEIPT_LABEL) {
        return void skipped.push(`Line ${line}: no room for a new category “${label}”.`);
      }
      category = { id: newCategoryId(label, list.map((c) => c.id)), label, key: suggestKey(label, list) };
      if (!category.key) return void skipped.push(`Line ${line}: no key left for a new category “${label}”.`);
      list.push(category);
      newCategories.push(category);
      byLabel.set(label.toLowerCase(), category);
    }

    let id = fileId;
    if (id) fileIds.add(id);
    else {
      const signature = `${year}|${category.id}|${cents}`;
      const n = (seen.get(signature) ?? 0) + 1;
      seen.set(signature, n);
      id = `tt-${stableHash(`${signature}|${n}`)}`;
    }
    const businessId = businessColumn === -1 ? undefined : businessByName.get((r[businessColumn] ?? '').trim().toLowerCase());
    entries.push({ id, year, categoryId: category.id, cents, ...(businessId ? { businessId } : {}), createdAt: now + entries.length });
  });

  return { entries, newCategories, skipped };
}

/**
 * The import less the receipts already in the log, by ID. Those are left as they are: written again, an edit made
 * here would be undone and the import's createdAt would move them after everything logged since.
 */
export function withoutLogged(imported: TracktableImport, logged: ReceiptLogEntry[]): TracktableImport & { alreadyLogged: number } {
  const ids = new Set(logged.map((e) => e.id));
  const entries = imported.entries.filter((e) => !ids.has(e.id));
  const used = new Set(entries.map((e) => e.categoryId));
  return {
    ...imported,
    entries,
    newCategories: imported.newCategories.filter((c) => used.has(c.id)),
    alreadyLogged: imported.entries.length - entries.length,
  };
}
