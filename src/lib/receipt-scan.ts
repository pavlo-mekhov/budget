import type { ReceiptLogEntry } from './receipt-log';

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

/** What a scan's receipt says, as confirmed onto a log entry. Amounts in integer cents. */
export interface ScannedReceipt {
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
  totalCents: number | null;
  gstNumber: string | null;
  /** The buyer's name, if printed: CRA wants it on receipts of $500 or more. */
  recipientName: string | null;
  paymentMethod: PaymentMethod | null;
  cardType: string | null;
  cardLast4: string | null;
  currency: string | null;
}

/** A model's reading (functions/src/scan/schema.ts): the receipt plus how sure it was. */
export interface ScanReading extends ScannedReceipt {
  confidence: 'high' | 'medium' | 'low';
  confidenceNote: string | null;
}

export interface ScanFlag {
  code: string;
  message: string;
  /** possible_duplicate: the other scan. */
  scanId?: string;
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
  createdAt: number;
}

export const MODEL_LABELS: Record<string, string> = {
  'claude-haiku-5-5': 'Haiku 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-sonnet-5': 'Sonnet 5',
};

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PAYMENT = Object.keys(PAYMENT_LABELS) as PaymentMethod[];

/** A receipt's fields from stored data: anything malformed is null. */
export function parseScannedReceipt(v: unknown): ScannedReceipt | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const date = str(r.date, 10);
  return {
    date: date && DATE.test(date) ? date : null,
    vendorName: str(r.vendorName, 120),
    vendorAddress: str(r.vendorAddress, 200),
    description: str(r.description, 200),
    subtotalCents: int(r.subtotalCents),
    taxCents: int(r.taxCents),
    otherTaxCents: int(r.otherTaxCents),
    tipCents: int(r.tipCents),
    totalCents: int(r.totalCents),
    gstNumber: str(r.gstNumber, 40),
    recipientName: str(r.recipientName, 120),
    paymentMethod: PAYMENT.includes(r.paymentMethod as PaymentMethod) ? (r.paymentMethod as PaymentMethod) : null,
    cardType: str(r.cardType, 30),
    cardLast4: str(r.cardLast4, 4),
    currency: str(r.currency, 3),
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

/** A scan's document as the app uses it, or null when it isn't one. */
export function parseScan(id: string, data: unknown): ReceiptScan | null {
  if (!data || typeof data !== 'object' || !/^[0-9a-f]{64}$/.test(id)) return null;
  const d = data as Record<string, unknown>;
  const status = STATUSES.find((s) => s === d.status);
  if (!status) return null;
  const extracted = parseScannedReceipt(d.extracted);
  const x = (d.extracted ?? {}) as Record<string, unknown>;
  const confidence = x.confidence === 'high' || x.confidence === 'medium' || x.confidence === 'low' ? x.confidence : 'low';
  const flags = Array.isArray(d.flags)
    ? d.flags.flatMap((f): ScanFlag[] => {
        const code = str((f as Record<string, unknown>)?.code, 40);
        const message = str((f as Record<string, unknown>)?.message, 400);
        const scanId = str((f as Record<string, unknown>)?.scanId, 64);
        return code && message ? [{ code, message, ...(scanId ? { scanId } : {}) }] : [];
      })
    : [];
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
    extracted: extracted ? { ...extracted, confidence, confidenceNote: str(x.confidenceNote, 300) } : null,
    flags,
    model: str(d.model, 60),
    calls,
    costMicros: typeof d.costMicros === 'number' ? d.costMicros : calls.reduce((s, c) => s + c.costMicros, 0),
    review: d.review === 'confirmed' ? 'confirmed' : 'needs_review',
    entryId: str(d.entryId, 128),
    createdAt: int(d.createdAt) ?? 0,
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
}

const ym = (year: number, month: number) => year * 12 + (month - 1);
const dollars = (c: number) => `$${(Math.abs(c) / 100).toFixed(2)}`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (m: number) => MONTHS[m - 1] ?? '';

function words(s: string | null | undefined): Set<string> {
  return new Set((s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
}

/**
 * How well a logged receipt fits a scan, or null when it can't be that receipt: its total must be the scan's total
 * (or, flagged, its subtotal: the two were mixed up somewhere), in the scan's month (or, flagged, the month either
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

/** How close two options' scores may be before the person is asked to pick. */
const UNSURE_MARGIN = 5;

/**
 * Pairs every read, unconfirmed scan with a logged receipt that has no scan yet. Strongest fits first, each receipt
 * once. A scan whose best two fits are within UNSURE_MARGIN is left for the person, unless one of them is taken by
 * a stronger pair. Pure: it runs again whenever the log or the scans change, so a receipt logged after its scan
 * was read is paired then.
 */
export function pairScans(entries: ReceiptLogEntry[], scans: ReceiptScan[]): Pairing {
  const open = entries.filter((e) => !e.scanId);
  const waiting = scans.filter((s) => s.status === 'read' && s.review === 'needs_review' && s.extracted);
  const options = new Map<string, PairOption[]>();
  for (const s of waiting) {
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
  const unmatched = waiting.filter((s) => !pairs.has(s.id) && !unsure.has(s.id)).map((s) => s.id);
  const missing = open.filter((e) => !taken.has(e.id)).map((e) => e.id);
  return { pairs, unsure, unmatched, missing };
}

/**
 * The writes that confirm a scan onto a log entry, from the fields as the person left them: the entry takes the
 * receipt's details, its total and (when the receipt has a date) its month; the scan is marked confirmed. `entry`
 * null adds the receipt to the log, filed under the given category, or the one it was uploaded under.
 */
export function confirmation(
  scan: Pick<ReceiptScan, 'id' | 'hint'>,
  fields: ScannedReceipt,
  entry: Pick<ReceiptLogEntry, 'year' | 'month' | 'categoryId' | 'businessId'> | null,
  fallback: { categoryId: string; businessId?: string | null }
): { entry: { year: number; month: number | null; categoryId: string; cents: number; receipt: ScannedReceipt; scanId: string; businessId?: string | null } } | string {
  if (fields.totalCents == null || fields.totalCents <= 0) return 'Type the receipt’s total before confirming.';
  if (fields.date && !DATE.test(fields.date)) return 'Type the date as YYYY-MM-DD.';
  const year = fields.date ? Number(fields.date.slice(0, 4)) : (entry?.year ?? scan.hint?.year ?? null);
  const month = fields.date ? Number(fields.date.slice(5, 7)) : (entry?.month ?? scan.hint?.month ?? null);
  if (year == null) return 'Type the receipt’s date before confirming.';
  const categoryId = entry?.categoryId ?? scan.hint?.categoryId ?? fallback.categoryId;
  const businessId = entry ? entry.businessId : fallback.businessId;
  return { entry: { year, month, categoryId, cents: fields.totalCents, receipt: fields, scanId: scan.id, ...(businessId ? { businessId } : {}) } };
}

/** The confirmable fields of a scan's reading: what the review form starts from. */
export function fieldsOf(reading: ScanReading | null): ScannedReceipt {
  const r = reading ?? ({} as Partial<ScanReading>);
  return {
    date: r.date ?? null,
    vendorName: r.vendorName ?? null,
    vendorAddress: r.vendorAddress ?? null,
    description: r.description ?? null,
    subtotalCents: r.subtotalCents ?? null,
    taxCents: r.taxCents ?? null,
    otherTaxCents: r.otherTaxCents ?? null,
    tipCents: r.tipCents ?? null,
    totalCents: r.totalCents ?? null,
    gstNumber: r.gstNumber ?? null,
    recipientName: r.recipientName ?? null,
    paymentMethod: r.paymentMethod ?? null,
    cardType: r.cardType ?? null,
    cardLast4: r.cardLast4 ?? null,
    currency: r.currency ?? 'CAD',
  };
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

/** Tokens a receipt takes before there's any history to go by: a ~1600 px photo, the prompt, thinking and the answer. */
export const DEFAULT_TOKENS = { input: 2300, output: 700 };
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
