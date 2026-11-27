import { formatMoney } from './money';
import { settleAmounts } from './receipt-amounts';
import { amountRelation, bundleScans, CLOSE_SCORE, SAME_TOTAL_SCORE, sameNumberRead, sameReceipt, slipVendorAgrees, splitUnit, subsetsSumming, TRANSACTION_KEY_DIGITS, transactionKey, type Unit } from './receipt-bundle';
import { hasConfirmedReceipt, MAX_LINKED_SCANS, type ReceiptLogEntry } from './receipt-log';

/**
 * Scanned receipts (docs/receipt-scanning.md). The receipt log is the ledger: a receipt is logged with its month,
 * category and total, and later its scan, read by a model on the server (functions/src/scan), is paired with it here
 * and confirmed by the person. Pairing is code, not a model: a scan pairs with a logged receipt of the same total
 * (within 2 cents) in the month of the scan's date, the closest first; two that fit equally are left for the person.
 *
 * Firestore: users/{uid}/receiptScans/{sha256 of the file}. What the person confirms is copied onto their entry
 * (ReceiptLogEntry.receipt), so reading the scan again never changes it.
 */

export type PaymentMethod = 'card' | 'debit' | 'cash' | 'e_transfer' | 'cheque' | 'other';
export const PAYMENT_LABELS: Record<PaymentMethod, string> = {
  card: 'Credit card',
  debit: 'Debit',
  cash: 'Cash',
  e_transfer: 'e-Transfer',
  cheque: 'Cheque',
  other: 'Other',
};

export type ReceiptKind = 'purchase' | 'refund';
/** A store's receipt, a full-page invoice, or a card terminal's slip that shows only the payment (functions/src/scan/schema.ts). */
export type DocumentType = 'receipt' | 'invoice' | 'payment_slip';
/** What's wrong with the photo itself, that taking it again would fix (functions/src/scan/schema.ts). */
export type PhotoProblem = 'none' | 'not_a_receipt' | 'blurry' | 'cut_off' | 'too_dark' | 'glare';
export const PHOTO_PROBLEMS: PhotoProblem[] = ['none', 'not_a_receipt', 'blurry', 'cut_off', 'too_dark', 'glare'];
/** What Review says about each, as its heading. */
export const PHOTO_PROBLEM_TITLES: Record<Exclude<PhotoProblem, 'none'>, string> = {
  not_a_receipt: 'This doesn’t look like a receipt',
  blurry: 'This photo is blurry',
  cut_off: 'Part of the receipt is cut off',
  too_dark: 'This photo is too dark',
  glare: 'A reflection hides part of it',
};

/** What a scan's receipt says, as confirmed onto a log entry. Amounts in integer cents; a refund's are negative. */
export interface ScannedReceipt {
  /** A refund, return or credit note, or a purchase (the default for receipts confirmed before refunds were read). */
  kind: ReceiptKind;
  date: string | null;
  vendorName: string | null;
  vendorAddress: string | null;
  description: string | null;
  subtotalCents: number | null;
  /** GST/HST only: what an input tax credit can claim. */
  taxCents: number | null;
  /** PST, QST. */
  otherTaxCents: number | null;
  tipCents: number | null;
  /** What was paid in the end the usual way (card, cash), after tax, tip and any store money. */
  totalCents: number | null;
  /**
   * Store money, a gift card or points used to pay after the total and tax (Canadian Tire Money): the till's total is
   * totalCents plus this. Positive (a refund's negative); null when none, or confirmed before it was read.
   */
  redeemedCents: number | null;
  gstNumber: string | null;
  /** The buyer's name, if printed: CRA wants it on receipts of $500 or more. */
  recipientName: string | null;
  paymentMethod: PaymentMethod | null;
  cardType: string | null;
  cardLast4: string | null;
  currency: string | null;
  /** This receipt's own number (invoice, transaction, refund), as printed. */
  documentNumber: string | null;
  /** A refund's: what it says about the sale it refunds (its number, store, register), and that sale's date. */
  originalReference: string | null;
  originalDate: string | null;
}

/** The longest each text field of a confirmed receipt can be: firestore.rules isValidScannedReceipt refuses longer. */
export const RECEIPT_TEXT_LIMITS = {
  vendorName: 120,
  vendorAddress: 200,
  description: 200,
  gstNumber: 40,
  recipientName: 120,
  cardType: 30,
  cardLast4: 4,
  currency: 3,
  documentNumber: 80,
  originalReference: 120,
} as const satisfies Partial<Record<keyof ScannedReceipt, number>>;

const TEXT_LABELS: Record<keyof typeof RECEIPT_TEXT_LIMITS, string> = {
  vendorName: 'The vendor',
  vendorAddress: 'The vendor’s address',
  description: 'What was bought',
  gstNumber: 'The GST/HST number',
  recipientName: 'Your name on it',
  cardType: 'The card',
  cardLast4: 'The card’s last 4',
  currency: 'The currency',
  documentNumber: 'The receipt or invoice no.',
  originalReference: 'The original receipt or invoice no.',
};

/** The first text field of a receipt longer than the rules allow, or null when none is. */
export function overlongField(r: ScannedReceipt): keyof typeof RECEIPT_TEXT_LIMITS | null {
  return (Object.keys(RECEIPT_TEXT_LIMITS) as (keyof typeof RECEIPT_TEXT_LIMITS)[]).find((k) => (r[k]?.length ?? 0) > RECEIPT_TEXT_LIMITS[k]) ?? null;
}

/** A model's reading (functions/src/scan/schema.ts): the receipt plus how sure it was, and what isn't confirmed. */
export interface ScanReading extends ScannedReceipt {
  confidence: 'high' | 'medium' | 'low';
  confidenceNote: string | null;
  /** The date as printed ("06/11/26"). */
  dateText: string | null;
  /** The time of the sale as printed, "HH:MM" (24-hour), or null: for telling two photos of one receipt (receipt-bundle.ts sameReceipt). */
  time: string | null;
  /**
   * A long transaction ID printed on its own, often under the barcode, digits only (null on scans read before it was
   * asked): what a refund's "ORIG TRN ID" names, and what tells two photos of one receipt.
   */
  transactionId?: string | null;
  /** Anything handwritten on it, never read as an amount. */
  handwriting: string | null;
  /** What it is: a receipt for scans read before it was asked. */
  documentType: DocumentType;
  /** The page it is and how many there are, as printed; 0 when not printed. */
  page: number;
  pageCount: number;
  /** What's wrong with the photo, if anything; none for scans read before it was asked. */
  photoProblem: PhotoProblem;
}

export interface ScanFlag {
  code: string;
  message: string;
  /** possible_duplicate: the other scan. */
  scanId?: string;
  /** date_ambiguous: the other way the printed date can be read. */
  date?: string;
  /** amount_misread: the amount put right (receipt-amounts.ts settleAmounts), and what it was read as, signed (asLogged). */
  field?: 'subtotalCents' | 'taxCents' | 'totalCents';
  readCents?: number;
}

export interface ScanCall {
  model: string;
  batch: boolean;
  inputTokens: number;
  outputTokens: number;
  costMicros: number;
  at: number;
}

export interface ScanHint {
  year: number;
  month: number | null;
  categoryId: string | null;
}

export type ScanModelChoice = 'auto' | 'haiku' | 'sonnet';
export type ScanMode = 'live' | 'batch';

export interface ReceiptScan {
  id: string;
  fileName: string;
  path: string;
  contentType: string;
  bytes: number;
  /** 'uploaded' until claimed; 'reading' (live) or 'queued' (in a batch); then 'read' or 'failed'. */
  status: 'uploaded' | 'reading' | 'queued' | 'read' | 'failed';
  error: string | null;
  hint: ScanHint | null;
  extracted: ScanReading | null;
  flags: ScanFlag[];
  /** The model whose reading this is. */
  model: string | null;
  calls: ScanCall[];
  costMicros: number;
  review: 'needs_review' | 'confirmed';
  /** The log entry it was confirmed onto. */
  entryId: string | null;
  /** Degrees clockwise to turn the file upright: from its reading, or the person's turn. */
  rotation: 0 | 90 | 180 | 270;
  createdAt: number;
  /** The person kept it as it is, whatever is wrong with the photo (photoProblem): it's paired as any other. */
  kept: boolean;
  /** When the server last claimed it for reading, and the batch it was sent in: for telling a read that was cut off. */
  claimedAt: number | null;
  batchId: string | null;
}

/** As the server's (functions/src/scan/process.ts claimable): a read cut off this long ago can be claimed again. */
const READING_STALE_MS = 10 * 60 * 1000;
const QUEUED_STALE_MS = 25 * 60 * 60 * 1000;

/**
 * Whether a scan is waiting on nothing: uploaded but never claimed (the read was refused, over the day's allowance
 * say, or the app closed first), or claimed by a read or batch that was cut off. Nothing on the server picks those
 * up, so Review offers to read them now, and scanReceipts claims them (process.ts claimable agrees).
 */
export function isStuck(scan: Pick<ReceiptScan, 'status' | 'claimedAt' | 'batchId'>, now: number): boolean {
  if (scan.status === 'uploaded') return true;
  if (scan.status === 'reading') return now - (scan.claimedAt ?? 0) > READING_STALE_MS;
  if (scan.status === 'queued') return now - (scan.claimedAt ?? 0) > (scan.batchId ? QUEUED_STALE_MS : READING_STALE_MS);
  return false;
}

/** Every scan a logged receipt names: its own first, then those linked to it (other pages, invoices, the card slip). */
export const scansOf = (e: Pick<ReceiptLogEntry, 'scanId' | 'linkedScanIds'>): string[] => [...(e.scanId ? [e.scanId] : []), ...(e.linkedScanIds ?? [])];

/**
 * The logged receipt a confirmed scan shows as: `entryId`'s when it names the scan (opened from its ledger row), else
 * the one it's the own scan of, else the first it's linked to. A card slip can be linked to several receipts, so one
 * opened through its slip is opened by its entry.
 */
export function confirmedEntryOf<E extends Pick<ReceiptLogEntry, 'id' | 'scanId' | 'linkedScanIds'>>(entries: E[], scanId: string, entryId?: string | null): E | undefined {
  const naming = entries.filter((e) => scansOf(e).includes(scanId));
  return naming.find((e) => e.id === entryId) ?? naming.find((e) => e.scanId === scanId) ?? naming[0];
}

/** The scans a logged receipt names, its own and those linked to it: the confirmed ones (scanStanding). */
export function namedScans(entries: Pick<ReceiptLogEntry, 'scanId' | 'linkedScanIds'>[]): Set<string> {
  return new Set(entries.flatMap(scansOf));
}

/**
 * Where a scan stands. Confirmed when a logged receipt names it (`named`, namedScans): the log says, not the scan's
 * `review`, which a confirm writes after the log and nothing resets when the receipt is deleted. So a scan whose
 * receipt was deleted, or no longer names it, is back in Review however it was confirmed, read or typed by hand.
 * Otherwise 'read' waits to be paired (pairScans), 'failed' and 'unread' (isStuck) wait in Review in sections of
 * their own, and 'reading' isn't in Review until its read ends.
 */
export function scanStanding(
  scan: Pick<ReceiptScan, 'id' | 'status' | 'extracted' | 'claimedAt' | 'batchId'> & { kept?: boolean },
  named: ReadonlySet<string>,
  now = Date.now()
): 'confirmed' | 'read' | 'problem' | 'failed' | 'unread' | 'reading' {
  if (named.has(scan.id)) return 'confirmed';
  // Not a receipt, or a photo to take again: the person says what to do with it before it's paired with anything.
  if (scan.status === 'read' && scan.extracted && photoProblemOf(scan) !== 'none') return 'problem';
  if (scan.status === 'read') return scan.extracted ? 'read' : 'failed';
  if (scan.status === 'failed') return 'failed';
  return isStuck(scan, now) ? 'unread' : 'reading';
}

/** What's wrong with a scan's photo that the person hasn't said to keep: none once they have, or when nothing is. */
export function photoProblemOf(scan: Pick<ReceiptScan, 'extracted'> & { kept?: boolean }): PhotoProblem {
  return scan.kept ? 'none' : (scan.extracted?.photoProblem ?? 'none');
}

export const MODEL_LABELS: Record<string, string> = {
  'claude-haiku-5-5': 'Haiku 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-sonnet-5': 'Sonnet 5',
};

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateOrNull = (v: unknown) => {
  const d = str(v, 10);
  return d && DATE.test(d) ? d : null;
};
export const ROTATIONS = [0, 90, 180, 270] as const;
export const rotationOf = (v: unknown): 0 | 90 | 180 | 270 => (ROTATIONS.includes(v as 0) ? (v as 0 | 90 | 180 | 270) : 0);
const PAYMENT = Object.keys(PAYMENT_LABELS) as PaymentMethod[];

/** A receipt's fields from stored data: anything malformed is null. */
export function parseScannedReceipt(v: unknown): ScannedReceipt | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  // Store money with the receipt's sign, on a reading the server stored before it gave it one ("CTM REDEEMED -2.62").
  const stored = int(r.redeemedCents);
  const redeemed = (stored && (r.kind === 'refund' ? -Math.abs(stored) : Math.abs(stored))) || null;
  // Store money that paid for it all is read at the till's total, as parseExtraction reads it: also when the total was
  // read as that same amount and the subtotal and taxes add up to it (or none are printed to say it's half).
  const total = int(r.totalCents);
  const sub = int(r.subtotalCents);
  const parts = sub == null ? null : Math.abs(sub) + Math.abs(int(r.taxCents) ?? 0) + Math.abs(int(r.otherTaxCents) ?? 0) + Math.abs(int(r.tipCents) ?? 0);
  const paidAll = redeemed != null && (!total || (Math.abs(Math.abs(redeemed) - Math.abs(total)) <= 2 && (parts == null || Math.abs(parts - Math.abs(total)) <= 2)));
  return {
    kind: r.kind === 'refund' ? 'refund' : 'purchase',
    date: dateOrNull(r.date),
    vendorName: str(r.vendorName, RECEIPT_TEXT_LIMITS.vendorName),
    vendorAddress: str(r.vendorAddress, RECEIPT_TEXT_LIMITS.vendorAddress),
    description: str(r.description, RECEIPT_TEXT_LIMITS.description),
    subtotalCents: int(r.subtotalCents),
    taxCents: int(r.taxCents),
    otherTaxCents: int(r.otherTaxCents),
    tipCents: int(r.tipCents),
    totalCents: paidAll ? total || redeemed : total,
    redeemedCents: paidAll ? null : redeemed,
    gstNumber: str(r.gstNumber, RECEIPT_TEXT_LIMITS.gstNumber),
    recipientName: str(r.recipientName, RECEIPT_TEXT_LIMITS.recipientName),
    paymentMethod: PAYMENT.includes(r.paymentMethod as PaymentMethod) ? (r.paymentMethod as PaymentMethod) : null,
    cardType: str(r.cardType, RECEIPT_TEXT_LIMITS.cardType),
    cardLast4: str(r.cardLast4, RECEIPT_TEXT_LIMITS.cardLast4),
    currency: str(r.currency, RECEIPT_TEXT_LIMITS.currency),
    documentNumber: str(r.documentNumber, RECEIPT_TEXT_LIMITS.documentNumber),
    originalReference: str(r.originalReference, RECEIPT_TEXT_LIMITS.originalReference),
    originalDate: dateOrNull(r.originalDate),
  };
}

function parseHint(v: unknown): ScanHint | null {
  if (!v || typeof v !== 'object') return null;
  const h = v as Record<string, unknown>;
  const year = int(h.year);
  if (year == null) return null;
  const month = int(h.month);
  return { year, month: month && month >= 1 && month <= 12 ? month : null, categoryId: str(h.categoryId, 40) };
}

const STATUSES = ['uploaded', 'reading', 'queued', 'read', 'failed'] as const;
const DOCUMENT_TYPES: DocumentType[] = ['receipt', 'invoice', 'payment_slip'];
/**
 * "HH:MM" (24-hour) from the first time in some text ("18:55", "11/03/2026 6:55 PM"), or null. A scan read before times
 * were asked has one only in its dateText, when printed with the date.
 */
export function clockTime(v: unknown): string | null {
  const m = typeof v === 'string' ? /(?:^|[^\d:])(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*([ap])\.?m\b\.?)?/i.exec(v) : null;
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  const half = m[3]?.toLowerCase();
  if (half && (h < 1 || h > 12)) return null;
  if (half === 'p' && h < 12) h += 12;
  if (half === 'a' && h === 12) h = 0;
  return h <= 23 && min <= 59 ? `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` : null;
}

/** A transaction ID's digits (functions/src/scan/schema.ts parseExtraction), or null when there aren't enough to say anything. */
const transactionIdOf = (v: unknown) => {
  const digits = typeof v === 'string' ? v.replace(/\D/g, '').slice(0, 40) : '';
  return digits.length >= 8 ? digits : null;
};

const MISREAD_FIELDS = ['subtotalCents', 'taxCents', 'totalCents'] as const;

const pageOf = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 999 ? v : 0);

/** A scan's document as the app uses it, or null when it isn't one. */
export function parseScan(id: string, data: unknown): ReceiptScan | null {
  if (!data || typeof data !== 'object' || !/^[0-9a-f]{64}$/.test(id)) return null;
  const d = data as Record<string, unknown>;
  const status = STATUSES.find((s) => s === d.status);
  if (!status) return null;
  const read = parseScannedReceipt(d.extracted);
  // A total misread off faded print, put right by the receipt's own subtotal and tax: for scans read before the
  // server did it (functions/src/scan/validate.ts settleAmounts), which change nothing on those read since.
  const settled = read ? settleAmounts(read) : null;
  const extracted = settled?.reading ?? read;
  const x = (d.extracted ?? {}) as Record<string, unknown>;
  const confidence = x.confidence === 'high' || x.confidence === 'medium' || x.confidence === 'low' ? x.confidence : 'low';
  const flags = Array.isArray(d.flags)
    ? d.flags.flatMap((f): ScanFlag[] => {
        const code = str((f as Record<string, unknown>)?.code, 40);
        const message = str((f as Record<string, unknown>)?.message, 400);
        const scanId = str((f as Record<string, unknown>)?.scanId, 64);
        const date = dateOrNull((f as Record<string, unknown>)?.date);
        const field = MISREAD_FIELDS.find((k) => k === (f as Record<string, unknown>)?.field);
        const readCents = int((f as Record<string, unknown>)?.readCents);
        const misread = field && readCents != null ? { field, readCents } : {};
        return code && message ? [{ code, message, ...(scanId ? { scanId } : {}), ...(date ? { date } : {}), ...misread }] : [];
      })
    : [];
  if (settled?.flag && !flags.some((f) => f.code === settled.flag!.code)) flags.push(settled.flag);
  const calls = Array.isArray(d.calls)
    ? d.calls.flatMap((c): ScanCall[] => {
        const r = (c ?? {}) as Record<string, unknown>;
        return typeof r.model === 'string' && typeof r.costMicros === 'number'
          ? [{ model: r.model, batch: r.batch === true, inputTokens: Number(r.inputTokens) || 0, outputTokens: Number(r.outputTokens) || 0, costMicros: r.costMicros, at: Number(r.at) || 0 }]
          : [];
      })
    : [];
  return {
    id,
    fileName: str(d.fileName, 200) ?? 'receipt',
    path: typeof d.path === 'string' ? d.path : '',
    contentType: typeof d.contentType === 'string' ? d.contentType : '',
    bytes: int(d.bytes) ?? 0,
    status,
    error: str(d.error, 300),
    hint: parseHint(d.hint),
    extracted: extracted ? { ...extracted, confidence, confidenceNote: str(x.confidenceNote, 300), dateText: str(x.dateText, 40), time: clockTime(x.time) ?? clockTime(x.dateText), transactionId: transactionIdOf(x.transactionId), handwriting: str(x.handwriting, 200),
          documentType: DOCUMENT_TYPES.includes(x.documentType as DocumentType) ? (x.documentType as DocumentType) : 'receipt',
          page: pageOf(x.page),
          pageCount: pageOf(x.pageCount),
          photoProblem: PHOTO_PROBLEMS.includes(x.photoProblem as PhotoProblem) ? (x.photoProblem as PhotoProblem) : 'none',
        }
      : null,
    flags,
    model: str(d.model, 60),
    calls,
    costMicros: typeof d.costMicros === 'number' ? d.costMicros : calls.reduce((s, c) => s + c.costMicros, 0),
    review: d.review === 'confirmed' ? 'confirmed' : 'needs_review',
    entryId: str(d.entryId, 128),
    rotation: rotationOf(d.rotation),
    kept: d.kept === true,
    createdAt: int(d.createdAt) ?? 0,
    claimedAt: int(d.claimedAt),
    batchId: str(d.batchId, 200),
  };
}

// ——— Pairing scans with logged receipts ———

/** A logged total this close to a scan's counts as the same receipt (rounding). */
export const PAIR_TOLERANCE_CENTS = 2;

export interface PairOption {
  entryId: string;
  score: number;
  /** What a person should look at before confirming this pair: it's still the likeliest. */
  flags: ScanFlag[];
}

export interface Pairing {
  /** Scan → the logged receipt it's paired with. */
  pairs: Map<string, PairOption>;
  /** Scans that fit two or more logged receipts equally well: the person picks. */
  unsure: Map<string, PairOption[]>;
  /** Read scans no logged receipt fits: confirming one adds it to the log. */
  unmatched: string[];
  /** Logged receipts with no scan confirmed or paired. */
  missing: string[];
  /** Scans a logged receipt names: the confirmed ones (scanStanding). */
  confirmed: Set<string>;
  /**
   * Every receipt waiting, by its lead scan (the key in pairs, unsure and unmatched): one scan, or the scans that are
   * one receipt, such as an invoice's pages, several invoices and the card slip that paid them (receipt-bundle.ts).
   */
  units: Map<string, Unit>;
  /** A waiting scan → the lead of the receipt it's part of (a card slip shared by several: the first). */
  leadOf: Map<string, string>;
  /**
   * Logged receipts nothing pairs with → waiting receipts whose amounts say what may have been logged instead of
   * their total (their subtotal, one invoice of several, a slip of the keys), best first: for the person to check.
   */
  suggestions: Map<string, Suggestion[]>;
  /**
   * Waiting receipts that are another photo of a file a logged receipt names (sameReceipt), by their lead: for adding
   * to it (withPhotos). Not in pairs, unsure or unmatched.
   */
  photos: Map<string, PhotoOf>;
}

/** The logged receipt a waiting one is another photo of, and the file of it that it's a photo of. */
export interface PhotoOf {
  entryId: string;
  scanId: string;
  /**
   * What says it's the same paper: the same time printed on both, to the minute ('time'), else the same receipt or
   * invoice number or transaction ID ('number'), or nothing ('alike': the same vendor, date and total, with no time or
   * number on both to tell them apart, or the same card alone). An 'alike' one is for the person to look at, never
   * added in bulk.
   */
  by: 'time' | 'number' | 'alike';
}

export interface Suggestion {
  /** The waiting receipt's lead scan. */
  lead: string;
  score: number;
  /** How the logged amount relates to the receipt, in words. */
  why: string;
}

/** The most suggestions kept for one logged receipt. */
const MAX_SUGGESTIONS = 3;

const ym = (year: number, month: number) => year * 12 + (month - 1);
const dollars = (c: number) => `$${(Math.abs(c) / 100).toFixed(2)}`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (m: number) => MONTHS[m - 1] ?? '';

function words(s: string | null | undefined): Set<string> {
  return new Set((s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
}

/**
 * How well a logged receipt fits a scan, or null when it can't be that receipt: its total must be the scan's total
 * (or, flagged, its subtotal: the two were mixed up somewhere), the sign included, so a refund pairs only with a
 * refund logged as one (never with the sale it refunds, which a full refund matches in amount), in the scan's month (or, flagged, the month either
 * side: a receipt from the 31st logged with the next month), and in the category the scan was uploaded under.
 */
export function pairOption(entry: Pick<ReceiptLogEntry, 'id' | 'year' | 'month' | 'categoryId' | 'cents' | 'note'>, scan: Pick<ReceiptScan, 'extracted' | 'hint'>): PairOption | null {
  const e = scan.extracted;
  if (!e) return null;
  if (scan.hint?.categoryId && scan.hint.categoryId !== entry.categoryId) return null;
  const flags: ScanFlag[] = [];
  let score: number;
  if (e.totalCents != null && Math.abs(entry.cents - e.totalCents) <= PAIR_TOLERANCE_CENTS) {
    score = entry.cents === e.totalCents ? 100 : 95;
  } else if (e.subtotalCents != null && e.totalCents != null && Math.abs(entry.cents - e.subtotalCents) <= PAIR_TOLERANCE_CENTS) {
    score = 60;
    flags.push({ code: 'logged_subtotal', message: `You logged ${dollars(entry.cents)}, the receipt’s subtotal. Its total is ${dollars(e.totalCents)}: confirming logs the total.` });
  } else if (e.redeemedCents && e.totalCents != null && Math.abs(entry.cents - (e.totalCents + e.redeemedCents)) <= PAIR_TOLERANCE_CENTS) {
    score = 60;
    flags.push({ code: 'logged_before_redeemed', message: `You logged ${dollars(entry.cents)}, the receipt’s total before ${dollars(e.redeemedCents)} of store money or a gift card. What was paid is ${dollars(e.totalCents)}: confirming logs that.` });
  } else return null;

  if (e.date) {
    const year = Number(e.date.slice(0, 4));
    const month = Number(e.date.slice(5, 7));
    if (entry.month) {
      const gap = Math.abs(ym(year, month) - ym(entry.year, entry.month));
      if (gap > 1) return null;
      if (gap === 0) score += 30;
      else {
        score += 10;
        flags.push({ code: 'logged_month', message: `Logged under ${monthName(entry.month)} ${entry.year}, but the receipt is dated ${e.date}.` });
      }
    } else if (year === entry.year) score += 5;
    else return null;
  }
  if (scan.hint?.categoryId) score += 10;
  const note = words(entry.note);
  if (note.size) {
    const seen = words(`${e.vendorName ?? ''} ${e.description ?? ''}`);
    const common = [...note].filter((w) => seen.has(w)).length;
    score += Math.min(20, common * 10);
  }
  return { entryId: entry.id, score, flags };
}

/**
 * Every logged receipt the person can say a scan is, in Review: those pairOption fits, best first (the pairing's own
 * choice leading), then any other open one of the receipt's month or either side (its year, with no month to go by),
 * or within a year of it at the receipt's total, nearest first, with what differs flagged. Pairing stays strict; this is for what it can't see: a receipt in another
 * currency logged in CAD, an amount mistyped, a scan uploaded under another category. Refunds are offered refunds
 * only, purchases purchases, as pairing does. A scan with no reading (it failed, or was never read), or one whose
 * reading has nothing to go by (a photo kept that wasn't read as a receipt), goes by `typed`, the fields as the person
 * types them (amounts signed), and the month it was filed under: its receipt is most likely logged already, and
 * confirming it as a new one would count it twice.
 */
export function reviewOptions(entries: ReceiptLogEntry[], scan: Pick<ReceiptScan, 'id' | 'extracted' | 'hint'>, paired?: PairOption, typed?: ScannedReceipt, unit?: Pick<Unit, 'scanIds' | 'parts'>): PairOption[] {
  const mine = new Set(unit?.scanIds ?? [scan.id]);
  const open = entries.filter((e) => !hasConfirmedReceipt(e) || (!!e.scanId && mine.has(e.scanId)));
  const fits = open.flatMap((e) => pairOption(e, scan) ?? []).sort((a, b) => b.score - a.score);
  const scored = paired ? [paired, ...fits.filter((o) => o.entryId !== paired.entryId)] : fits;
  const r = typed ?? scan.extracted ?? fieldsOf(null);
  // A typed date counts once it's a whole one.
  const date = r.date && DATE.test(r.date) ? r.date : null;
  const when = date ? { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) } : scan.hint;
  if (!when) return scored;
  const listed = new Set(scored.map((o) => o.entryId));
  const refund = r.kind === 'refund';
  const foreign = (r.currency ?? 'CAD') !== 'CAD';
  const near = open.flatMap((e) => {
    if (listed.has(e.id) || (refund ? e.cents >= 0 : e.cents <= 0)) return [];
    const gap = e.month && when.month ? Math.abs(ym(e.year, e.month) - ym(when.year, when.month)) : e.year === when.year ? 0 : Infinity;
    // Further off, within a year, only one logged at the receipt's total: a shoebox logged under the month the Log
    // was on, months after the receipts' dates.
    if (gap > 1 && (gap > 12 || foreign || r.totalCents == null || Math.abs(e.cents - r.totalCents) > PAIR_TOLERANCE_CENTS)) return [];
    const flags: ScanFlag[] = [];
    // What the logged amount may have been instead of the total: its subtotal, one of its invoices, a slip of the keys.
    const relation = !foreign && r.totalCents != null ? amountRelation(e.cents, { scan: { extracted: r }, parts: unit?.parts ?? [] }) : null;
    if (foreign) {
      const own = r.totalCents != null ? ` (${(Math.abs(r.totalCents) / 100).toFixed(2)} ${r.currency})` : '';
      flags.push({ code: 'logged_cad', message: `You logged ${dollars(e.cents)} CAD; the receipt is in ${r.currency}${own}. Confirming logs the amount in CAD below.` });
    } else if (r.totalCents == null || Math.abs(e.cents - r.totalCents) > PAIR_TOLERANCE_CENTS) {
      const total = r.totalCents != null ? dollars(r.totalCents) : null;
      const said = relation ? `: ${relation.why}${total ? `. The receipt’s total is ${total}` : ''}` : total ? `, but the receipt’s total is ${total}` : '';
      flags.push({ code: 'logged_amount', message: `You logged ${dollars(e.cents)}${said}: confirming logs the receipt’s total.` });
    }
    if (gap >= 1 && date) flags.push({ code: 'logged_month', message: `Logged under ${monthName(e.month!)} ${e.year}, but the receipt is dated ${date}.` });
    const otherCategory = !!scan.hint?.categoryId && scan.hint.categoryId !== e.categoryId;
    if (otherCategory) flags.push({ code: 'logged_category', message: 'Logged under another category than the scan was uploaded under: confirming keeps the logged one.' });
    return [{ option: { entryId: e.id, score: 0, flags }, gap, otherCategory, related: relation && relation.score > CLOSE_SCORE && relation.score < SAME_TOTAL_SCORE ? relation.score : 0, off: Math.abs(e.cents - (r.totalCents ?? 0)) }];
  });
  // Below every fit; among themselves the nearest month first, then an amount that says what was logged instead (its
  // subtotal, one of its invoices, a slip of the keys), then the category it was uploaded under, then the amount.
  near.sort((a, b) => a.gap - b.gap || b.related - a.related || Number(a.otherCategory) - Number(b.otherCategory) || a.off - b.off || (a.option.entryId < b.option.entryId ? -1 : 1));
  return [...scored, ...near.map((x) => x.option)];
}

/** The most logged receipts one payment is offered as paying for, of how many nearest it, and how many such sets. */
const MAX_PAID_TOGETHER = 4;
const MAX_PAID_TOGETHER_CANDIDATES = 24;
const MAX_PAID_TOGETHER_SETS = 3;

export interface PaidTogether {
  /** The logged receipts, in the log's order. */
  entryIds: string[];
  /** Every one of them is the scan's vendor's (by its receipt, or the scan paired with it): likely, not a coincidence of sums. */
  sure: boolean;
}

/**
 * Sets of logged receipts that a scan may be the one payment for, logged one by one: a card slip that paid two
 * invoices logged as two entries. Two to MAX_PAID_TOGETHER of them, of the scan's kind (a refund's, refunds), whose
 * logged amounts come to its total, logged in its month or either side (its year, with no month), none another
 * vendor's (`vendorOf`: what its receipt, or the scan paired with it, says) or paid by another card slip already.
 * Sure sets first, then those of its own month, then the fewest. For Review: confirming one puts the scan's files on
 * each of them (withPhotos), each keeping its own amount. None for a receipt in another currency (the log is CAD).
 * `files`: the scan's files, which the logged receipts mustn't have already.
 */
export function paidTogether(
  entries: ReceiptLogEntry[],
  scan: Pick<ReceiptScan, 'id' | 'extracted' | 'hint'>,
  byId: ReadonlyMap<string, Pick<ReceiptScan, 'extracted'>>,
  files: string[] = [scan.id],
  vendorOf: (e: ReceiptLogEntry) => string | null = (e) => e.receipt?.vendorName ?? null
): PaidTogether[] {
  const r = scan.extracted;
  if (!r || r.totalCents == null || r.totalCents === 0 || (r.currency ?? 'CAD') !== 'CAD') return [];
  const date = r.date && DATE.test(r.date) ? r.date : null;
  const when = date ? { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) } : scan.hint;
  if (!when) return [];
  const total = Math.abs(r.totalCents);
  const refund = r.kind === 'refund';
  const mine = new Set(files);
  const slipOn = (e: ReceiptLogEntry) => scansOf(e).some((id) => !mine.has(id) && byId.get(id)?.extracted?.documentType === 'payment_slip');
  const candidates = entries
    .flatMap((e) => {
      if ((refund ? e.cents >= 0 : e.cents <= 0) || Math.abs(e.cents) >= total || scansOf(e).some((id) => mine.has(id)) || slipOn(e)) return [];
      const gap = e.month && when.month ? Math.abs(ym(e.year, e.month) - ym(when.year, when.month)) : e.year === when.year ? 0 : Infinity;
      if (gap > 1) return [];
      const vendor = vendorOf(e);
      if (vendor && r.vendorName && !slipVendorAgrees(r.vendorName, vendor)) return [];
      return [{ e, gap, ours: !!vendor && !!r.vendorName }];
    })
    // The scan's vendor's first, then the nearest month: they're the likeliest, kept when there are many.
    .sort((a, b) => Number(b.ours) - Number(a.ours) || a.gap - b.gap || a.e.createdAt - b.e.createdAt || (a.e.id < b.e.id ? -1 : 1))
    .slice(0, MAX_PAID_TOGETHER_CANDIDATES);
  const sets = subsetsSumming(
    candidates.map((c) => Math.abs(c.e.cents)),
    total,
    MAX_PAID_TOGETHER,
    MAX_PAID_TOGETHER_SETS * 4
  ).filter((set) => set.length >= 2);
  const order = new Map(entries.map((e, i) => [e.id, i]));
  return sets
    .map((set) => {
      const picked = set.map((k) => candidates[k]);
      return {
        entryIds: picked.map((c) => c.e.id).sort((a, b) => order.get(a)! - order.get(b)!),
        sure: picked.every((c) => c.ours),
        gap: picked.reduce((s, c) => s + c.gap, 0),
      };
    })
    .sort((a, b) => Number(b.sure) - Number(a.sure) || a.gap - b.gap || a.entryIds.length - b.entryIds.length)
    .slice(0, MAX_PAID_TOGETHER_SETS)
    .map(({ entryIds, sure }) => ({ entryIds, sure }));
}

/**
 * The scans as the log says they were paid. A total put right off the receipt's own subtotal and tax (settleAmounts,
 * flagged amount_misread) may not have been misread: cents taken off after the tax (store money) make what was paid
 * differ from what the till added up by a look-alike digit too ($47.87 less $0.50 Canadian Tire Money is $47.37). The
 * log decides. With a receipt logged at the total as read (of its sign, within a year of its month, not confirmed with
 * other files) and none at the total put right, it's taken as read: its misread flag goes, and the sum is flagged
 * (math) as any that doesn't add up. Otherwise it stays put right: the Home Depot's $563.73, logged at $563.78 or not
 * at all, is $563.78. Unchanged, the same array.
 */
export function asLogged(scans: ReceiptScan[], entries: ReceiptLogEntry[]): ReceiptScan[] {
  const out = scans.map((s) => {
    const flag = s.flags.find((f) => f.code === 'amount_misread' && f.field === 'totalCents' && f.readCents != null);
    const r = s.extracted;
    if (!flag || !r || r.totalCents == null || (r.currency ?? 'CAD') !== 'CAD') return s;
    const date = r.date && DATE.test(r.date) ? r.date : null;
    const when = date ? { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) } : s.hint;
    if (!when) return s;
    // As reviewOptions offers one logged at the receipt's total.
    const logged = (cents: number) =>
      entries.some((e) => {
        if ((hasConfirmedReceipt(e) && !scansOf(e).includes(s.id)) || Math.abs(e.cents - cents) > PAIR_TOLERANCE_CENTS) return false;
        return (e.month && when.month ? Math.abs(ym(e.year, e.month) - ym(when.year, when.month)) : e.year === when.year ? 0 : Infinity) <= 12;
      });
    if (!logged(flag.readCents!) || logged(r.totalCents)) return s;
    const reading = { ...r, totalCents: flag.readCents! };
    const flags = s.flags.filter((f) => f !== flag);
    const math = flags.some((f) => f.code === 'math') ? undefined : liveFlags(reading).find((f) => f.code === 'math');
    return { ...s, extracted: reading, flags: math ? [...flags, { code: 'math', message: math.message }] : flags };
  });
  return out.some((s, i) => s !== scans[i]) ? out : scans;
}

/** How close two options' scores may be before the person is asked to pick. */
const UNSURE_MARGIN = 5;

/** The fields a confirmed receipt has that tell its paper: those it has, for laying over its scan's reading. */
function knownOf(r: ScannedReceipt): Partial<ScanReading> {
  const out: Partial<ScanReading> = {};
  for (const k of ['date', 'vendorName', 'totalCents', 'documentNumber', 'cardLast4'] as const) if (r[k] != null) (out as Record<string, unknown>)[k] = r[k];
  return out;
}

/**
 * Pairs every read, unconfirmed scan with a logged receipt that has no scan yet. Strongest fits first, each receipt
 * once. A scan whose best two fits are within UNSURE_MARGIN is left for the person, unless one of them is taken by
 * a stronger pair. Pure: it runs again whenever the log or the scans change, so a receipt logged after its scan
 * was read is paired then. A scan confirmed onto a receipt since deleted from the log is unconfirmed again here, so
 * it's back in review; an Undo of the delete puts the receipt back, and the scan with it. So is one whose receipt no
 * longer names it (put back from an older copy, or the scan taken off it). The log says what's confirmed, not the
 * scan's `review` (scanStanding): a confirm shows in the log at once, while the scan's own write lands later, and a
 * scan a receipt names counted as waiting until then would pair again with another. `entries` is the whole log.
 */
export function pairScans(entries: ReceiptLogEntry[], scans: ReceiptScan[]): Pairing {
  const open = entries.filter((e) => !hasConfirmedReceipt(e));
  const named = namedScans(entries);
  const waiting = scans.filter((s) => scanStanding(s, named) === 'read');
  const byScan = new Map(scans.map((s) => [s.id, s]));
  // A card slip linked to a logged receipt (not its own scan) may have paid for more still waiting: what's left of it.
  const leads = new Set(entries.flatMap((e) => (e.scanId ? [e.scanId] : [])));
  const paidSlips = [...named].flatMap((id) => {
    const s = byScan.get(id);
    const total = s?.extracted?.documentType === 'payment_slip' ? s.extracted.totalCents : null;
    if (!s || total == null || leads.has(id)) return [];
    const covered = entries.filter((e) => e.linkedScanIds?.includes(id)).reduce((sum, e) => sum + (e.receipt?.totalCents ?? e.cents), 0);
    return [{ scan: s, remainingCents: total - covered }];
  });
  // The scans that are one receipt, together. Paid at once but logged one by one: each invoice is its own receipt,
  // the card slip on each.
  const units = bundleScans(waiting, paidSlips).flatMap((u) => {
    if (!u.slips.length || u.documents.length < 2 || open.some((e) => pairOption(e, u.scan))) return [u];
    const parts = splitUnit(u, byScan);
    return parts.some((p) => open.some((e) => pairOption(e, p.scan))) ? parts : [u];
  });
  const unitOf = new Map(units.map((u) => [u.lead, u]));
  const leadOf = new Map<string, string>();
  for (const u of units) for (const id of u.scanIds) if (!leadOf.has(id)) leadOf.set(id, u.lead);
  // Another photo of a logged receipt's paper. Telling by the time or number printed, it's that, not paired with
  // anything; alike in all else (read before times were asked, say), it's offered only when nothing logged fits it.
  const logged = [...named].flatMap((id) => (byScan.get(id)?.extracted ? [byScan.get(id)!] : []));
  const photoOf = (u: Unit, loose: boolean): PhotoOf | null => {
    const lead = byScan.get(u.lead);
    if (!lead || u.documents.length + u.slips.length !== 1) return null;
    // A total put right off the till's math may be what was paid as read: another photo of a receipt confirmed at that
    // (store money off it) stays put right (asLogged goes by open receipts), so it's tried as read too.
    const misread = lead.flags.find((f) => f.code === 'amount_misread' && f.field === 'totalCents' && f.readCents != null);
    const asRead = misread && lead.extracted ? [lead, { ...lead, extracted: { ...lead.extracted, totalCents: misread.readCents! } }] : [lead];
    for (const c of logged) {
      const e = confirmedEntryOf(entries, c.id);
      if (!e || !hasConfirmedReceipt(e) || scansOf(e).length + u.scanIds.length > MAX_LINKED_SCANS + 1) continue;
      // What the person confirmed beats what was read: a total they put right ($563.73 read, $563.78 printed).
      const confirmed = e.scanId === c.id && e.receipt ? { ...c, extracted: { ...c.extracted!, ...knownOf(e.receipt) } } : null;
      const match = [c, confirmed].find((k): k is ReceiptScan => !!k && asRead.some((l) => sameReceipt(k, l, loose)));
      if (!match) continue;
      const [x, y] = [match.extracted!, lead.extracted!];
      // The same card alone (a big total) isn't added in bulk: the person looks first.
      const by = x.time && x.time === y.time ? 'time' : sameNumberRead(x, y) ? 'number' : 'alike';
      return { entryId: e.id, scanId: c.id, by };
    }
    return null;
  };
  const photos = new Map<string, PhotoOf>();
  for (const u of units) {
    const p = photoOf(u, false);
    if (p) photos.set(u.lead, p);
  }
  const options = new Map<string, PairOption[]>();
  for (const { scan: s } of units.filter((u) => !photos.has(u.lead))) {
    const list = open.flatMap((e) => pairOption(e, s) ?? []).sort((a, b) => b.score - a.score || (a.entryId < b.entryId ? -1 : 1));
    options.set(s.id, list);
  }
  const all = [...options.entries()].flatMap(([scanId, list]) => list.map((o) => ({ scanId, ...o }))).sort((a, b) => b.score - a.score || (a.scanId < b.scanId ? -1 : 1));
  // Two entries alike in everything pairing looks at are the same choice: either way round is right.
  const byId = new Map(open.map((e) => [e.id, e]));
  const alike = (a: string, b: string) => {
    const x = byId.get(a);
    const y = byId.get(b);
    return !!x && !!y && x.year === y.year && x.month === y.month && x.categoryId === y.categoryId && x.cents === y.cents && (x.note ?? '') === (y.note ?? '') && (x.businessId ?? null) === (y.businessId ?? null);
  };
  const pairs = new Map<string, PairOption>();
  const unsure = new Map<string, PairOption[]>();
  const taken = new Set<string>();
  for (const o of all) {
    if (pairs.has(o.scanId) || unsure.has(o.scanId) || taken.has(o.entryId)) continue;
    const rivals = (options.get(o.scanId) ?? []).filter((r) => !taken.has(r.entryId) && r.entryId !== o.entryId && !alike(r.entryId, o.entryId) && o.score - r.score < UNSURE_MARGIN);
    if (rivals.length) {
      unsure.set(o.scanId, [{ entryId: o.entryId, score: o.score, flags: o.flags }, ...rivals]);
      continue;
    }
    pairs.set(o.scanId, { entryId: o.entryId, score: o.score, flags: o.flags });
    taken.add(o.entryId);
  }
  for (const u of units) {
    const p = photos.has(u.lead) || pairs.has(u.lead) || unsure.has(u.lead) ? null : photoOf(u, true);
    if (p) photos.set(u.lead, p);
  }
  const unmatched = units.filter((u) => !pairs.has(u.lead) && !unsure.has(u.lead) && !photos.has(u.lead)).map((u) => u.lead);
  const missing = open.filter((e) => !taken.has(e.id)).map((e) => e.id);
  const suggestions = new Map<string, Suggestion[]>();
  for (const id of missing) {
    const entry = byId.get(id)!;
    const list = unmatched
      .flatMap((lead) => suggestionFor(entry, unitOf.get(lead)!) ?? [])
      .sort((a, b) => b.score - a.score || (a.lead < b.lead ? -1 : 1))
      .slice(0, MAX_SUGGESTIONS);
    if (list.length) suggestions.set(id, list);
  }
  return { pairs, unsure, unmatched, missing, confirmed: named, units: unitOf, leadOf, suggestions, photos };
}

/**
 * A waiting receipt a logged one could be though their totals differ, or null: the same kind (a refund for a refund),
 * dated in the logged month or either side (its year, logged with no month), in CAD, and with an amount that says
 * what was logged instead of its total (amountRelation). Its own month and a note naming the vendor count for it.
 */
function suggestionFor(entry: ReceiptLogEntry, unit: Unit): Suggestion | null {
  const r = unit.scan.extracted;
  if (!r || r.totalCents == null || (r.currency ?? 'CAD') !== 'CAD') return null;
  if (r.kind === 'refund' ? entry.cents >= 0 : entry.cents <= 0) return null;
  const date = r.date && DATE.test(r.date) ? r.date : null;
  const when = date ? { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) } : unit.scan.hint;
  if (!when) return null;
  const gap = entry.month && when.month ? Math.abs(ym(entry.year, entry.month) - ym(when.year, when.month)) : entry.year === when.year ? 0 : Infinity;
  if (gap > 1) return null;
  const relation = amountRelation(entry.cents, unit);
  if (!relation) return null;
  let score = relation.score + (gap === 0 ? 10 : 0);
  if (unit.scan.hint?.categoryId && unit.scan.hint.categoryId !== entry.categoryId) score -= 10;
  const note = words(entry.note);
  if (note.size) {
    const seen = words(`${r.vendorName ?? ''} ${r.description ?? ''}`);
    score += Math.min(20, [...note].filter((w) => seen.has(w)).length * 10);
  }
  return { lead: unit.lead, score, why: relation.why };
}

const AMOUNTS = ['subtotalCents', 'taxCents', 'otherTaxCents', 'tipCents', 'totalCents', 'redeemedCents'] as const;

/**
 * A receipt's amounts with the sign its kind says: a refund's negative, a purchase's positive, however they were typed.
 * A refund's 0 stays 0, not -0: Firestore writes -0 as a double, and the rules take only whole cents.
 */
export function signed(r: ScannedReceipt): ScannedReceipt {
  const out = { ...r };
  for (const k of AMOUNTS) if (out[k] != null) out[k] = r.kind === 'refund' ? -Math.abs(out[k]!) || 0 : Math.abs(out[k]!);
  return out;
}

/** The details another photo can fill in on a confirmed receipt that lacks them: not its date or amounts. */
const FILLABLE = ['vendorAddress', 'description', 'gstNumber', 'recipientName', 'documentNumber', 'paymentMethod', 'cardType', 'cardLast4'] as const;

/**
 * A logged receipt with more files of it (another photo of its paper: Pairing.photos; the card slip that paid for it
 * and others: paidTogether), as confirmScan takes it: what its receipt lacks filled in from `readings` (the photos'), all else as it was, its own scan kept, and one with no receipt
 * confirmed yet still without one. Files past what a receipt can have are left off. With none, it's as it was (for
 * undoing the add).
 */
export function withPhotos(entry: ReceiptLogEntry, scanIds: string[], readings: (ScanReading | null | undefined)[] = []): ConfirmedEntry {
  const linked = [...(entry.linkedScanIds ?? [])];
  for (const id of scanIds) if (id !== entry.scanId && !linked.includes(id) && linked.length < MAX_LINKED_SCANS) linked.push(id);
  // What the confirmed receipt lacks, the other photo may have read (its GST/HST number, say): filled in, never changed.
  const receipt = entry.receipt ? { ...entry.receipt } : null;
  if (receipt) {
    for (const k of FILLABLE) {
      if (receipt[k] != null && receipt[k] !== '') continue;
      const v = readings.find((r) => r?.[k] != null && r[k] !== '')?.[k];
      if (v != null) (receipt as Record<string, unknown>)[k] = v;
    }
  }
  return {
    year: entry.year,
    month: entry.month ?? null,
    categoryId: entry.categoryId,
    cents: entry.cents,
    receipt,
    scanId: entry.scanId ?? null,
    linkedScanIds: linked.length ? linked : null,
    businessId: entry.businessId ?? null,
    refundOf: entry.refundOf ?? null,
  };
}

export interface ConfirmedEntry {
  year: number;
  month: number | null;
  categoryId: string;
  cents: number;
  /** What was confirmed: null on a logged receipt given only a file (its card slip) before its own receipt. */
  receipt: ScannedReceipt | null;
  scanId: string | null;
  /** The receipt's other scans: its other pages and invoices, the card slip that paid it. */
  linkedScanIds?: string[] | null;
  businessId?: string | null;
  refundOf?: string | null;
}

/**
 * The writes that confirm a scan onto a log entry, from the fields as the person left them: the entry takes the
 * receipt's details, its total (negative for a refund) and (when the receipt has a date) its month; the scan is marked
 * confirmed. `entry` null adds the receipt to the log, filed under the given category (the person's pick, which starts
 * at the one it was uploaded under); a refund added so goes under its original's category and business. `original`: the logged sale a refund
 * refunds, linked from it. The log counts CAD, so a receipt in another currency is logged at `cadCents`, what it cost
 * in CAD (the card's charge), or else at what was logged for it; its own amounts stay on the receipt, in its currency.
 * `linked`: the receipt's other scans (receipt-bundle.ts), named by the entry with it, and any already on an entry with
 * no receipt yet (its card slip, put there by paidTogether).
 */
export function confirmation(
  scan: Pick<ReceiptScan, 'id' | 'hint'>,
  typed: ScannedReceipt,
  entry: Pick<ReceiptLogEntry, 'year' | 'month' | 'categoryId' | 'businessId' | 'cents' | 'scanId' | 'linkedScanIds' | 'receipt'> | null,
  fallback: { categoryId: string; businessId?: string | null },
  original: Pick<ReceiptLogEntry, 'id' | 'categoryId' | 'businessId'> | null = null,
  cadCents: number | null = null,
  linked: string[] = []
): { entry: ConfirmedEntry } | string {
  if (linked.length > MAX_LINKED_SCANS) return `A receipt can have at most ${MAX_LINKED_SCANS + 1} files.`;
  const fields = signed(typed);
  // A refund never goes onto a logged sale, or a purchase onto a logged refund: it would turn the one logged around.
  // The receipt already confirmed onto an entry can be put right, the entry with it.
  if (entry && entry.scanId !== scan.id && (fields.kind === 'refund' ? entry.cents > 0 : entry.cents < 0)) {
    return fields.kind === 'refund' ? 'That’s a purchase in the log: pick the refund logged for this, or add it as a new one.' : 'That’s a refund in the log: pick the purchase logged for this, or add it as a new one.';
  }
  if (fields.totalCents == null || fields.totalCents === 0) return 'Type the receipt’s total before confirming.';
  const foreign = (fields.currency ?? 'CAD') !== 'CAD';
  const cad = foreign ? (cadCents ?? entry?.cents ?? null) : fields.totalCents;
  if (cad == null || cad === 0) return `Type what it cost in CAD before confirming: the log counts CAD, and this receipt is in ${fields.currency}.`;
  if (fields.date && !DATE.test(fields.date)) return 'Type the date as YYYY-MM-DD.';
  if (fields.originalDate && !DATE.test(fields.originalDate)) return 'Type the original sale’s date as YYYY-MM-DD.';
  const receipt = fields.kind === 'refund' ? fields : { ...fields, originalReference: null, originalDate: null };
  // Checked here so it shows on the form: the rules would refuse the write after the form has moved on.
  const long = overlongField(receipt);
  if (long) return `${TEXT_LABELS[long]} can be at most ${RECEIPT_TEXT_LIMITS[long]} characters.`;
  // A year and its month from the same place: an entry logged with a year only takes the month it was uploaded
  // under only when that's in the same year.
  const hint = scan.hint && (!entry || scan.hint.year === entry.year) ? scan.hint : null;
  const year = fields.date ? Number(fields.date.slice(0, 4)) : (entry?.year ?? hint?.year ?? null);
  const month = fields.date ? Number(fields.date.slice(5, 7)) : (entry?.month ?? hint?.month ?? null);
  if (year == null) return 'Type the receipt’s date before confirming.';
  const refundOf = fields.kind === 'refund' ? (original?.id ?? null) : null;
  const like = entry ?? (refundOf ? original : null);
  const categoryId = like?.categoryId ?? fallback.categoryId;
  const businessId = like ? like.businessId : fallback.businessId;
  const cents = fields.kind === 'refund' ? -Math.abs(cad) : Math.abs(cad);
  // A logged receipt with no receipt yet keeps the files already on it: the card slip of a payment for it and others.
  const kept = entry && !entry.scanId && !entry.receipt ? (entry.linkedScanIds ?? []) : [];
  const others = [...new Set([...linked, ...kept])].filter((id) => id !== scan.id);
  if (others.length > MAX_LINKED_SCANS) return `A receipt can have at most ${MAX_LINKED_SCANS + 1} files.`;
  return { entry: { year, month, categoryId, cents, receipt, scanId: scan.id, linkedScanIds: others.length ? others : null, ...(businessId ? { businessId } : {}), refundOf } };
}

// ——— What confirming, unpairing and deleting a scan change (both stores) ———

export interface ScanLinkChanges {
  /** Scans now on the receipt confirmed. */
  confirmed: string[];
  /** Scans no receipt names any more: back to review. */
  released: string[];
  /** Other log entries the change reaches, as they are after it. */
  others: ReceiptLogEntry[];
}

const releasedBy = (before: ReceiptLogEntry[], after: ReceiptLogEntry[]) => {
  const still = namedScans(after);
  return [...namedScans(before)].filter((s) => !still.has(s));
};

/**
 * Confirming `scanId`, with `linked`, onto entry `id`. A scan is one receipt's own: any of these that's another
 * receipt's own scan comes off it, with what was confirmed from it (and what was linked to it); this one's own scan
 * comes off any receipt it was linked to. A card slip linked to several receipts it paid for stays on each.
 * `scanId` null: a receipt whose own scan was deleted, saved again with what's left all linked, so a card slip it
 * shares with another receipt stays on that one too.
 */
export function confirmChanges(log: ReceiptLogEntry[], id: string, scanId: string | null, linked: string[]): ScanLinkChanges {
  const mine = new Set([...(scanId ? [scanId] : []), ...linked]);
  const others: ReceiptLogEntry[] = [];
  for (const e of log) {
    if (e.id === id) continue;
    if (e.scanId && mine.has(e.scanId)) others.push({ ...e, scanId: null, receipt: null, linkedScanIds: null });
    else if (scanId && e.linkedScanIds?.includes(scanId)) others.push(withoutLinked(e, scanId));
  }
  const changed = new Map(others.map((e) => [e.id, e]));
  const current = log.find((e) => e.id === id);
  const after = [...log.filter((e) => e.id !== id).map((e) => changed.get(e.id) ?? e), { ...(current ?? ({ id } as ReceiptLogEntry)), scanId, linkedScanIds: linked }];
  return { confirmed: [...mine], released: releasedBy(log, after), others };
}

/**
 * Taking `scanId` off the log: off the receipt it's its own scan of, with what was confirmed and linked, and off any it's linked to.
 * `entryId`: unpairing that logged receipt whole instead (Unpair), whichever of its files is shown. One whose own scan was
 * deleted loses what was confirmed and every file it names; a card slip it shares stays on the others.
 */
export function unconfirmChanges(log: ReceiptLogEntry[], scanId: string, entryId?: string): ScanLinkChanges {
  const entry = entryId ? log.find((e) => e.id === entryId) : undefined;
  if (entry?.scanId) scanId = entry.scanId;
  else if (entry) {
    const cleared = { ...entry, receipt: null, linkedScanIds: null };
    return { confirmed: [], released: releasedBy(log, log.map((e) => (e.id === entry.id ? cleared : e))), others: [cleared] };
  }
  const others = log.flatMap((e) => (e.scanId === scanId ? [{ ...e, scanId: null, receipt: null, linkedScanIds: null }] : e.linkedScanIds?.includes(scanId) ? [withoutLinked(e, scanId)] : []));
  const changed = new Map(others.map((e) => [e.id, e]));
  return { confirmed: [], released: [...new Set([scanId, ...releasedBy(log, log.map((e) => changed.get(e.id) ?? e))])], others };
}

/**
 * A deleted log entry put back (Undo) into `log`. Its scans went back to review with the delete (pairScans): those
 * confirmed onto another receipt since stay there. Its own scan gone so, the entry comes back with no receipt and none
 * linked; a linked one gone so comes off it. A card slip (`scans` says) stays on every receipt it paid for.
 */
export function restoredEntry(entry: ReceiptLogEntry, log: ReceiptLogEntry[], scans: Pick<ReceiptScan, 'id' | 'extracted'>[]): ReceiptLogEntry {
  const named = namedScans(log);
  if (entry.scanId && named.has(entry.scanId)) return { ...entry, scanId: null, receipt: null, linkedScanIds: null };
  if (!entry.linkedScanIds?.length) return entry;
  const slips = new Set(scans.filter((s) => s.extracted?.documentType === 'payment_slip').map((s) => s.id));
  const linked = entry.linkedScanIds.filter((id) => !named.has(id) || slips.has(id));
  return linked.length === entry.linkedScanIds.length ? entry : { ...entry, linkedScanIds: linked.length ? linked : null };
}

/** The log entries a deleted scan comes off, as they are after: each keeps what was confirmed from it. */
export function deletedScanChanges(log: ReceiptLogEntry[], scanId: string): ReceiptLogEntry[] {
  return log.flatMap((e) => (e.scanId === scanId ? [{ ...e, scanId: null }] : e.linkedScanIds?.includes(scanId) ? [withoutLinked(e, scanId)] : []));
}

function withoutLinked(e: ReceiptLogEntry, scanId: string): ReceiptLogEntry {
  const rest = (e.linkedScanIds ?? []).filter((s) => s !== scanId);
  return { ...e, linkedScanIds: rest.length ? rest : null };
}

/** A check shown in Review; `addToSubtotal`: a fee before tax to put into the subtotal, in one tap. */
export type LiveFlag = ScanFlag & { addToSubtotal?: number };

/** The checks the reading's own flags give that go by the amounts: shown as the amounts are now (liveFlags), not as read. */
export const AMOUNT_FLAGS = new Set(['math', 'tax_rate', 'store_money']);

/** GST/HST is 13% (HST) or 5% (GST alone) of `base`, give or take rounding per line (functions/src/scan/validate.ts checkTaxRate). */
const taxFits = (tax: number, base: number) => base > 0 && [0.13, 0.05].some((rate) => Math.abs(tax - Math.round(base * rate)) <= Math.max(2, Math.round(base * 0.002)));

/**
 * The checks that can change as the person types: the sum, the GST/HST rate, store money, and CRA's paperwork. A total that's more
 * than the parts by what the GST/HST is charged on too is a fee before tax (delivery, freight) printed after the
 * subtotal: `addToSubtotal` says how much, for one tap to put it in.
 */
export function liveFlags(r: ScannedReceipt): LiveFlag[] {
  const flags: LiveFlag[] = [];
  const subtotal = r.subtotalCents == null ? null : Math.abs(r.subtotalCents);
  const tax = Math.abs(r.taxCents ?? 0);
  const redeemed = Math.abs(r.redeemedCents ?? 0);
  let fee = 0;
  if (subtotal != null && r.totalCents != null) {
    const parts = subtotal + tax + Math.abs(r.otherTaxCents ?? 0) + Math.abs(r.tipCents ?? 0) - redeemed;
    const gap = Math.abs(r.totalCents) - parts;
    if (Math.abs(gap) > 2) {
      fee = gap > 0 && tax > 0 && taxFits(tax, subtotal + gap) ? gap : 0;
      flags.push(
        fee
          ? { code: 'math', addToSubtotal: fee, message: `The total is ${receiptMoney(fee, r.currency)} more than the subtotal and tax: a delivery, freight or other fee charged before tax, taxed with the rest. It belongs in the subtotal.` }
          : { code: 'math', message: `The parts${redeemed ? `, less the store money,` : ''} add up to ${receiptMoney(parts, r.currency)}, not the total of ${receiptMoney(Math.abs(r.totalCents), r.currency)}.` }
      );
    }
  }
  // As checkTaxRate: of the subtotal, or with none printed, of the total less the taxes and tip.
  const base = subtotal != null ? subtotal + fee : r.totalCents != null ? Math.abs(r.totalCents) + redeemed - tax - Math.abs(r.otherTaxCents ?? 0) - Math.abs(r.tipCents ?? 0) : null;
  if (tax > 0 && base != null && base > 0 && !taxFits(tax, base)) {
    flags.push({ code: 'tax_rate', message: `GST/HST is ${((tax / base) * 100).toFixed(1)}% of the subtotal, not 13% or 5%. Some items may be exempt or zero-rated: check before claiming it.` });
  }
  // As checkStoreMoney: store money takes the total down, so it's checked on the receipt, and goes when it's cleared.
  if (redeemed) {
    const left = r.totalCents == null ? '' : `: the total, ${receiptMoney(Math.abs(r.totalCents), r.currency)}, is what was left to ${r.kind === 'refund' ? 'refund' : 'pay'}`;
    flags.push({ code: 'store_money', message: `${receiptMoney(redeemed, r.currency)} of store money or a gift card used${left}. Check it on the receipt.` });
  }
  // By the till's total, store money and all, as checkCraDocuments.
  if (r.kind !== 'refund' && (r.currency ?? 'CAD') === 'CAD' && (r.taxCents ?? 0) > 0 && r.totalCents != null && Math.abs(r.totalCents) + redeemed >= 10000 && !r.gstNumber) {
    flags.push({ code: 'no_gst_number', message: 'CRA needs the vendor’s GST/HST number to allow the HST on $100 or more.' });
  }
  return flags;
}

/** The confirmable fields of a scan's reading: what the review form starts from. */
export function fieldsOf(reading: ScanReading | null): ScannedReceipt {
  const r = reading ?? ({} as Partial<ScanReading>);
  return {
    kind: r.kind ?? 'purchase',
    date: r.date ?? null,
    vendorName: r.vendorName ?? null,
    vendorAddress: r.vendorAddress ?? null,
    description: r.description ?? null,
    subtotalCents: r.subtotalCents ?? null,
    taxCents: r.taxCents ?? null,
    otherTaxCents: r.otherTaxCents ?? null,
    tipCents: r.tipCents ?? null,
    totalCents: r.totalCents ?? null,
    redeemedCents: r.redeemedCents ?? null,
    gstNumber: r.gstNumber ?? null,
    recipientName: r.recipientName ?? null,
    paymentMethod: r.paymentMethod ?? null,
    cardType: r.cardType ?? null,
    cardLast4: r.cardLast4 ?? null,
    currency: r.currency ?? 'CAD',
    documentNumber: r.documentNumber ?? null,
    originalReference: r.originalReference ?? null,
    originalDate: r.originalDate ?? null,
  };
}

/**
 * One of a receipt's own amounts, in its currency: CAD as the app shows money, USD as US$, any other with its code
 * after ("45.00 EUR"). Its amounts stay in its currency while the log counts CAD, so one from away mustn't read as CAD.
 */
export function receiptMoney(cents: number, currency: string | null | undefined): string {
  const code = (currency ?? 'CAD').toUpperCase();
  if (code === 'CAD' || code === 'USD') return formatMoney(cents, { currency: code });
  return `${(cents / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${code}`;
}

// ——— Refunds and their sales ———

/**
 * A vendor's name for comparing: lowercase letters and digits only, without store numbers and legal suffixes. A copy
 * of functions/src/scan/validate.ts's: change both together.
 */
export function vendorKey(name: string | null): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/#\s*\d+/g, ' ')
    .replace(/\b(inc|ltd|llc|corp|co|the|store)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, '');
}

/** Same vendor when one name holds the other once cleaned up ("RONA+ N.W. London" and "RONA Inc."). */
export function sameVendor(a: string | null, b: string | null): boolean {
  const x = vendorKey(a);
  const y = vendorKey(b);
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x)));
}

/** The numbers in a reference, without leading zeros ("Orig Str 82641 Trx 0028" → 82641, 28); single digits say too little. */
function numbersIn(s: string | null): Set<string> {
  return new Set((s ?? '').match(/\d+/g)?.map((n) => n.replace(/^0+/, '')).filter((n) => n.length >= 2) ?? []);
}

export interface RefundOption {
  entryId: string;
  score: number;
  /** What made it fit, in words, for the person to judge. */
  why: string[];
}

/** A refund this close to its sale's match counts as linked; below it, the person picks. */
export const REFUND_LINK_SCORE = 50;

/** A logged sale with what its receipt says, and the transaction IDs its scans print (salesOf). */
export interface Sale {
  entry: ReceiptLogEntry;
  receipt: ScannedReceipt;
  transactionIds?: string[];
}

/** Words that say nothing about which items a refund returns. */
const REFUND_WORDS = new Set(['return', 'returned', 'returns', 'refund', 'refunded', 'credit', 'the', 'and', 'for', 'with', 'item', 'items']);

/**
 * The logged sales a refund could be for, best first: from the same vendor, not after the refund, for at least the
 * refund's amount. The refund's own word decides: the sale's transaction ID it prints ("ORIG TRN ID", the number under
 * the sale's barcode: settles it), the sale's receipt or invoice numbers it prints found in the sale's number
 * (strongest of the rest), the sale's date it prints (strong), the same card, and the items both name (which of two
 * sales that day had the oil filters). `sales`: each logged entry with what its receipt says (confirmed, or read
 * from its paired scan).
 */
export function refundOptions(refund: ScannedReceipt, sales: Sale[]): RefundOption[] {
  if (refund.kind !== 'refund') return [];
  const wanted = numbersIn(refund.originalReference);
  const wantedId = transactionKey(refund.originalReference);
  const returned = [...words(refund.description)].filter((w) => !REFUND_WORDS.has(w));
  const out: RefundOption[] = [];
  for (const { entry, receipt: sale, transactionIds } of sales) {
    if (sale.kind === 'refund' || entry.cents < 0 || !sameVendor(sale.vendorName, refund.vendorName)) continue;
    if (sale.date && refund.date && sale.date > refund.date) continue;
    if (refund.totalCents != null && sale.totalCents != null && Math.abs(refund.totalCents) > sale.totalCents + PAIR_TOLERANCE_CENTS) continue;
    let score = 10;
    const why = ['same vendor'];
    if (refund.originalDate && sale.date === refund.originalDate) {
      score += 50;
      why.push(`the sale’s date, ${sale.date}`);
    }
    const found = [...numbersIn(sale.documentNumber)].filter((n) => wanted.has(n));
    if (found.length) {
      score += Math.min(80, found.length * 40);
      why.push(`its number${found.length > 1 ? 's' : ''} ${found.join(', ')}`);
    }
    const ids = (transactionIds ?? []).map(transactionKey).filter((k) => k.length >= TRANSACTION_KEY_DIGITS);
    if (wantedId.length >= TRANSACTION_KEY_DIGITS && ids.some((k) => wantedId.includes(k))) {
      score += 100;
      why.push('its transaction ID');
    }
    if (refund.cardLast4 && sale.cardLast4 === refund.cardLast4) {
      score += 10;
      why.push(`the same card …${sale.cardLast4}`);
    }
    const bought = words(sale.description);
    const both = returned.filter((w) => bought.has(w));
    if (both.length) {
      score += Math.min(15, both.length * 5);
      why.push(`what it returns (${both.join(', ')})`);
    }
    out.push({ entryId: entry.id, score, why });
  }
  return out.sort((a, b) => b.score - a.score || (a.entryId < b.entryId ? -1 : 1));
}

/** The sale a refund is for when one fits clearly (REFUND_LINK_SCORE, and no rival within UNSURE_MARGIN), else null. */
export function refundLink(options: RefundOption[]): RefundOption | null {
  const [best, next] = options;
  if (!best || best.score < REFUND_LINK_SCORE) return null;
  return next && best.score - next.score < UNSURE_MARGIN ? null : best;
}

/**
 * Every logged sale with what its receipt says: confirmed onto it, or read from the scan paired with it (so a refund
 * can be linked before its sale is confirmed).
 */
export function salesOf(entries: ReceiptLogEntry[], scans: ReceiptScan[], pairing: Pairing): Sale[] {
  const byId = new Map(scans.map((s) => [s.id, s]));
  const proposed = new Map<string, { read: ScannedReceipt; scanIds: string[] }>();
  for (const [scanId, o] of pairing.pairs) {
    const unit = pairing.units.get(scanId);
    const read = (unit?.scan ?? byId.get(scanId))?.extracted;
    if (read) proposed.set(o.entryId, { read, scanIds: unit?.scanIds ?? [scanId] });
  }
  const idsOf = (scanIds: string[]) => [...new Set(scanIds.flatMap((id) => byId.get(id)?.extracted?.transactionId ?? []))];
  return entries.flatMap((entry) => {
    const paired = proposed.get(entry.id);
    const receipt = entry.receipt ?? paired?.read;
    if (!receipt) return [];
    return [{ entry, receipt, transactionIds: idsOf(entry.receipt ? scansOf(entry) : (paired?.scanIds ?? [])) }];
  });
}

// ——— Cost ———

/**
 * Dollars per million tokens, input and output; the Message Batches API bills half. A copy of
 * functions/src/scan/pricing.ts, for estimates before anything is sent: change both together.
 */
export const SCAN_PRICES: Record<string, { input: number; output: number }> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
};

/**
 * Tokens a receipt takes before there's any history to go by: a ~1600 px photo (or a strip's parts), the prompt,
 * thinking and the answer. Measured on six real receipts with Haiku 5.5 (2026-11-21): 5,298 in, 1,524 out on average.
 */
export const DEFAULT_TOKENS = { input: 5300, output: 1500 };
/** How often Auto reads again with Sonnet, before there's history to go by. */
export const DEFAULT_ESCALATION = 0.15;

/** Average input and output tokens per call of a model, from the scans so far (at least 3 calls), else the default. */
export function averageTokens(scans: ReceiptScan[], model: string): { input: number; output: number; calls: number } {
  const calls = scans.flatMap((s) => s.calls).filter((c) => c.model === model);
  if (calls.length < 3) return { ...DEFAULT_TOKENS, calls: calls.length };
  return {
    input: Math.round(calls.reduce((s, c) => s + c.inputTokens, 0) / calls.length),
    output: Math.round(calls.reduce((s, c) => s + c.outputTokens, 0) / calls.length),
    calls: calls.length,
  };
}

function callMicros(model: string, tokens: { input: number; output: number }, batch: boolean): number {
  const p = SCAN_PRICES[model] ?? SCAN_PRICES['claude-sonnet-5-5'];
  const micros = tokens.input * p.input + tokens.output * p.output;
  return batch ? micros / 2 : micros;
}

/** What scanning `count` receipts should cost, in µ$, by what earlier scans took. */
export function estimateMicros(count: number, choice: ScanModelChoice, mode: ScanMode, history: ReceiptScan[]): number {
  const batch = mode === 'batch';
  const haiku = callMicros('claude-haiku-5-5', averageTokens(history, 'claude-haiku-5-5'), batch);
  const sonnet = callMicros('claude-sonnet-5-5', averageTokens(history, 'claude-sonnet-5-5'), batch);
  if (choice === 'haiku') return count * haiku;
  if (choice === 'sonnet') return count * sonnet;
  const auto = history.filter((s) => s.calls.some((c) => c.model === 'claude-haiku-5-5'));
  const rate = auto.length >= 5 ? auto.filter((s) => s.calls.some((c) => c.model.startsWith('claude-sonnet'))).length / auto.length : DEFAULT_ESCALATION;
  return count * (haiku + rate * sonnet);
}

/** A cost in µ$ as dollars, with enough places to show a fraction of a cent. */
export function formatMicros(micros: number): string {
  const d = micros / 1_000_000;
  if (d === 0) return '$0.00';
  if (d < 0.01) return `$${d.toFixed(4)}`;
  if (d < 1) return `$${d.toFixed(3)}`;
  return `$${d.toFixed(2)}`;
}

/** What scanning has cost so far: in all, per receipt read, and per model. */
export function scanCosts(scans: ReceiptScan[]): { totalMicros: number; read: number; perReceiptMicros: number; byModel: { model: string; calls: number; inputTokens: number; outputTokens: number; micros: number }[] } {
  const byModel = new Map<string, { model: string; calls: number; inputTokens: number; outputTokens: number; micros: number }>();
  for (const c of scans.flatMap((s) => s.calls)) {
    const m = byModel.get(c.model) ?? { model: c.model, calls: 0, inputTokens: 0, outputTokens: 0, micros: 0 };
    m.calls += 1;
    m.inputTokens += c.inputTokens;
    m.outputTokens += c.outputTokens;
    m.micros += c.costMicros;
    byModel.set(c.model, m);
  }
  const totalMicros = scans.reduce((s, x) => s + x.costMicros, 0);
  const read = scans.filter((s) => s.calls.length > 0).length;
  return { totalMicros, read, perReceiptMicros: read ? totalMicros / read : 0, byModel: [...byModel.values()] };
}

// ——— Files ———

/** A file's SHA-256 as hex: the scan's ID, so the same file uploaded twice is one scan. */
export async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const SCAN_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;

/**
 * How much to shrink a photo before it's uploaded: the server's rule (functions/src/scan/prepare.ts scanScale, which
 * a test pins this to), so a long receipt strip keeps the width the server needs to read it in parts. By the short
 * and long sides: a strip photographed sideways is still a strip.
 */
const SCAN_MAX_EDGE = 1600;
const STRIP_RATIO = 2.2;
const STRIP_WIDTH = 900;
const MAX_STRIP_LENGTH = 4 * (SCAN_MAX_EDGE - 128) + 128;
export function scanScale(width: number, height: number): number {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  if (short <= 0) return 1;
  if (long / short < STRIP_RATIO) return Math.min(1, SCAN_MAX_EDGE / long);
  return Math.min(1, STRIP_WIDTH / short, MAX_STRIP_LENGTH / long);
}
