import type { Split, Transaction } from './types';

/**
 * A receipt as read by the readReceipt function (functions/src/receipt.ts asks for this shape), checked
 * again here before anything uses it, and turned into the parts of a split.
 */

export interface ReceiptLine {
  description: string;
  amountCents: number;
}

export interface ReceiptResult {
  merchant: string | null;
  /** "YYYY-MM-DD" */
  date: string | null;
  currency: string | null;
  totalCents: number | null;
  subtotalCents: number | null;
  taxCents: number | null;
  lines: ReceiptLine[];
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
const cents = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

/** The result if it has the expected shape (extra or malformed fields dropped), else null. */
export function parseReceiptResult(value: unknown): ReceiptResult | null {
  if (!value || typeof value !== 'object') return null;
  const r = value as Record<string, unknown>;
  const lines = Array.isArray(r.lines)
    ? r.lines.flatMap((l): ReceiptLine[] => {
        const line = l as Record<string, unknown> | null;
        const description = text(line?.description);
        const amountCents = cents(line?.amountCents);
        return description && amountCents != null ? [{ description, amountCents }] : [];
      })
    : [];
  const date = text(r.date);
  return {
    merchant: text(r.merchant),
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
    currency: text(r.currency)?.toUpperCase() ?? null,
    totalCents: cents(r.totalCents),
    subtotalCents: cents(r.subtotalCents),
    taxCents: cents(r.taxCents),
    lines,
  };
}

/** A receipt's document as saved (users/{uid}/receipts/{id}): the function sets status, result and error. */
export interface SavedReceipt {
  /** 'pending' until the function claims it, 'reading' while it does, then 'read' or 'failed'. */
  status: 'pending' | 'reading' | 'read' | 'failed';
  result: ReceiptResult | null;
  error: string | null;
}

/**
 * The function gives up on Claude well inside its 300 s limit and marks the receipt failed; one still 'reading'
 * this long after it was claimed was left so by a function that crashed or was stopped.
 */
const READING_GIVEN_UP_MS = 10 * 60 * 1000;

/**
 * The saved receipt from its document's data; a 'read' one whose result doesn't check out counts as failed,
 * and so does one 'reading' for longer than the function can run.
 */
export function parseSavedReceipt(data: unknown, now = Date.now()): SavedReceipt | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const status = d.status === 'pending' || d.status === 'reading' || d.status === 'read' || d.status === 'failed' ? d.status : null;
  if (!status) return null;
  if (status === 'reading' && typeof d.readingAt === 'number' && now - d.readingAt > READING_GIVEN_UP_MS) {
    return { status: 'failed', result: null, error: 'The receipt couldn’t be read. Replace it to try again.' };
  }
  const error = text(d.error);
  if (status !== 'read') return { status, result: null, error: status === 'failed' ? (error ?? 'The receipt couldn’t be read.') : null };
  const result = parseReceiptResult(d.result);
  return result ? { status, result, error: null } : { status: 'failed', result: null, error: 'The receipt couldn’t be read. Try a clearer photo.' };
}

/** Shown when the read may still be going on the server: the result is saved there when it's done. */
export const STILL_READING = 'The receipt is still being read. Reopen this transaction in a minute to see it.';

/** STILL_READING for a replacement: the function links it only once it's read, so the earlier one shows till then. */
export const STILL_READING_REPLACEMENT = 'The new receipt may still be being read. If it is, this transaction will show it once it’s done; until then it keeps the earlier one.';

/**
 * What to tell the person when reading a receipt fails. Callable errors come as `functions/<code>` with the
 * function's own message (written for people) plus " [<HTTP status>]"; without one, the message is just the
 * code or "Backend error status: …". A timeout or a lost connection doesn't mean the function stopped, so
 * those say the read may still finish.
 */
export function receiptErrorMessage(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : '';
  const status = /\[(\d+)\]$/.exec(message)?.[1];
  const raw = message.replace(/\s*\[\d+\]$/, '');
  if (code === 'storage/retry-limit-exceeded' || code === 'unavailable') return 'Can’t reach the server, so the receipt wasn’t read. Check your connection and try again.';
  // storage.rules refused the upload: reading receipts isn't on for this account, or the file isn't one it takes.
  if (code === 'storage/unauthorized') return 'That receipt wasn’t accepted. Reading receipts may not be turned on for this account, or the file isn’t a JPEG, PNG, WebP or PDF under 10 MB.';
  if (typeof code !== 'string' || !code.startsWith('functions/')) return raw || 'The receipt couldn’t be read.';
  const own = raw && raw.toLowerCase() !== code.slice('functions/'.length) && !raw.startsWith('Backend error status') ? raw : null;
  if (code === 'functions/deadline-exceeded') return STILL_READING;
  // No answer at all (status 0: the connection dropped), or the service rather than the function said it's unavailable.
  if (status === '0' || (code === 'functions/unavailable' && !own)) return STILL_READING;
  if (code === 'functions/resource-exhausted' && !own) return 'Too many receipts at once. Try again in a minute.';
  return own ?? 'The receipt couldn’t be read.';
}

/** A receipt total this close to the transaction's counts as the same purchase (rounding, a tip typed later). */
const TOLERANCE_CENTS = 5;

/**
 * The parts for a transaction of `rowAmountCents` (signed) from the receipt's lines: each line's share of the
 * whole amount, so tax and any difference are spread in proportion and the parts add up exactly. Lines that
 * get the same category are one part. A string says why it can't be done.
 */
export function receiptParts(
  receipt: ReceiptResult,
  rowAmountCents: number,
  categoryFor: (line: ReceiptLine) => string | null,
  maxParts = 20
): Split[] | string {
  const total = Math.abs(rowAmountCents);
  if (receipt.totalCents != null && Math.abs(receipt.totalCents - total) > TOLERANCE_CENTS) {
    return `The receipt’s total is $${(receipt.totalCents / 100).toFixed(2)}, but this transaction is $${(total / 100).toFixed(2)}.`;
  }
  // By category first: refunds and discounts within one category net out before shares are taken.
  const byCategory = new Map<string | null, number>();
  for (const line of receipt.lines) {
    const category = categoryFor(line);
    byCategory.set(category, (byCategory.get(category) ?? 0) + line.amountCents);
  }
  const groups = [...byCategory.entries()].filter(([, c]) => c > 0);
  const linesTotal = groups.reduce((s, [, c]) => s + c, 0);
  if (groups.length < 2) return 'The receipt’s lines don’t divide this purchase into two or more categories.';
  if (groups.length > maxParts) return `The receipt has more than ${maxParts} categories of items.`;
  // Shares of the total by each group's weight; the cents left by rounding down go to the largest remainders.
  const exact = groups.map(([, c]) => (c * total) / linesTotal);
  const floors = exact.map(Math.floor);
  let left = total - floors.reduce((s, c) => s + c, 0);
  const order = exact.map((e, i) => ({ i, rem: e - floors[i] })).sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i]++;
    left--;
  }
  const sign = rowAmountCents < 0 ? -1 : 1;
  return groups.map(([categoryId], i) => ({ amountCents: sign * floors[i], categoryId }));
}

/** How many rows a shared receipt is offered for. */
export const LIKELY_RECEIPT_ROWS = 5;

/**
 * The rows a receipt shared to the app is most likely for: money out with no receipt attached, newest first (a
 * receipt is usually shared soon after paying). A linked transfer isn't a purchase.
 */
export function likelyReceiptRows<T extends Pick<Transaction, 'id' | 'date' | 'amountCents' | 'receiptId' | 'transferId' | 'createdAt'>>(rows: T[]): T[] {
  return rows
    .filter((t) => t.amountCents < 0 && !t.receiptId && !t.transferId)
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt)
    .slice(0, LIKELY_RECEIPT_ROWS);
}
