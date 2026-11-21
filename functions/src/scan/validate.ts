import type { Extraction } from './schema';

/**
 * The checks every scan's reading goes through on the server before it's stored (docs/receipt-scanning.md). Each
 * finds something for a person to look at; none rejects a receipt. A scan with any flag waits in the review queue
 * with the reasons shown. Pure, so they're tested on fixed readings (scan/__tests__).
 *
 * Checks that need a logged receipt (its total, its month) run in the app once a scan is paired with one
 * (src/lib/receipt-scan.ts): a batch of scans is read before anything knows which logged receipt each is.
 */

export type FlagCode =
  | 'low_confidence'
  | 'missing_total'
  | 'missing_date'
  | 'math'
  | 'tax_rate'
  | 'date_outside_month'
  | 'possible_duplicate'
  | 'no_gst_number'
  | 'gst_number_format'
  | 'large_purchase_details'
  | 'foreign_currency';

export interface Flag {
  code: FlagCode;
  message: string;
  /** possible_duplicate: the other scan. */
  scanId?: string;
}

/** How far apart sums may be and still agree: a rounding cent either way, as the spec allows. */
export const MATH_TOLERANCE_CENTS = 2;

/** Ontario's HST, and GST alone (a GST-only supply, or a province with PST on top). */
export const HST_RATE = 0.13;
export const GST_RATE = 0.05;

/** CRA's tiers for an input tax credit's paperwork (SOR/91-45 s. 3): from $100, the vendor's GST/HST number; from $500, also the buyer's name, terms and a description. */
export const GST_NUMBER_FROM_CENTS = 100_00;
export const BUYER_DETAILS_FROM_CENTS = 500_00;

const dollars = (c: number) => `$${(c / 100).toFixed(2)}`;

/** subtotal + GST/HST + other tax + tip ≈ total. Unchecked when there's no subtotal (a total-only receipt). */
export function checkMath(e: Pick<Extraction, 'subtotalCents' | 'taxCents' | 'otherTaxCents' | 'tipCents' | 'totalCents'>): Flag[] {
  if (e.totalCents == null) return [{ code: 'missing_total', message: 'No total was read. Type it in from the receipt.' }];
  if (e.subtotalCents == null) return [];
  const parts = e.subtotalCents + (e.taxCents ?? 0) + (e.otherTaxCents ?? 0) + (e.tipCents ?? 0);
  if (Math.abs(parts - e.totalCents) <= MATH_TOLERANCE_CENTS) return [];
  const pieces = [`subtotal ${dollars(e.subtotalCents)}`];
  if (e.taxCents) pieces.push(`GST/HST ${dollars(e.taxCents)}`);
  if (e.otherTaxCents) pieces.push(`other tax ${dollars(e.otherTaxCents)}`);
  if (e.tipCents) pieces.push(`tip ${dollars(e.tipCents)}`);
  return [{ code: 'math', message: `${pieces.join(' + ')} = ${dollars(parts)}, but the total read is ${dollars(e.totalCents)}.` }];
}

/**
 * GST/HST should be 13% (HST), 5% (GST only) or nothing (exempt, zero-rated, or not registered) of the subtotal.
 * Anything else is flagged, not rejected: a receipt mixing taxable and exempt items lands in between.
 */
export function checkTaxRate(e: Pick<Extraction, 'subtotalCents' | 'taxCents'>): Flag[] {
  const { subtotalCents: subtotal, taxCents: tax } = e;
  if (subtotal == null || tax == null || subtotal <= 0 || tax === 0) return [];
  // Tax is rounded per line on some receipts, so allow a little more than a cent on big ones.
  const tolerance = Math.max(MATH_TOLERANCE_CENTS, Math.round(subtotal * 0.002));
  if ([HST_RATE, GST_RATE].some((rate) => Math.abs(tax - Math.round(subtotal * rate)) <= tolerance)) return [];
  const rate = ((tax / subtotal) * 100).toFixed(1);
  return [{ code: 'tax_rate', message: `GST/HST is ${rate}% of the subtotal, not 13% or 5%. Some items may be exempt or zero-rated: check before claiming it.` }];
}

/** The receipt's date should be in the month it was filed under (its folder, or the month picked at upload). */
export function checkMonth(date: string | null, month: { year: number; month: number } | null): Flag[] {
  if (!month) return [];
  if (!date) return [{ code: 'missing_date', message: 'No date was read. Type it in from the receipt.' }];
  const filed = `${month.year}-${String(month.month).padStart(2, '0')}`;
  if (date.slice(0, 7) === filed) return [];
  return [{ code: 'date_outside_month', message: `The receipt is dated ${date}, but it was filed under ${filed}.` }];
}

/** What CRA asks to see before it allows the GST/HST paid as an input tax credit, by the receipt's total. */
export function checkCraDocuments(e: Pick<Extraction, 'totalCents' | 'taxCents' | 'gstNumber' | 'recipientName' | 'currency'>): Flag[] {
  const flags: Flag[] = [];
  if (e.gstNumber && !/^\d{9} RT\d{4}$/.test(e.gstNumber)) {
    flags.push({ code: 'gst_number_format', message: `“${e.gstNumber}” doesn’t look like a GST/HST number (9 digits, RT, 4 digits). Check it on the receipt.` });
  }
  // Only a claim needs them: a receipt with no GST/HST on it, or in another currency, has none to claim.
  if (e.currency !== 'CAD' || !e.taxCents || e.taxCents <= 0 || e.totalCents == null) return flags;
  if (e.totalCents >= GST_NUMBER_FROM_CENTS && !e.gstNumber) {
    flags.push({ code: 'no_gst_number', message: 'No GST/HST number was read. CRA needs the vendor’s number to allow the HST on a purchase of $100 or more as a credit.' });
  }
  if (e.totalCents >= BUYER_DETAILS_FROM_CENTS && !e.recipientName) {
    flags.push({ code: 'large_purchase_details', message: 'For $500 or more, CRA also needs your name or business name on the receipt, the payment terms and a description of what was bought.' });
  }
  return flags;
}

export interface OtherScan {
  id: string;
  vendorName: string | null;
  date: string | null;
  totalCents: number | null;
}

/** A vendor's name for comparing: lowercase letters and digits only, without store numbers and legal suffixes. */
export function vendorKey(name: string | null): string {
  return (name ?? '')
    .toLowerCase()
    .replace(/#\s*\d+/g, ' ')
    .replace(/\b(inc|ltd|llc|corp|co|the|store)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, '');
}

/** Same vendor when one name holds the other once cleaned up ("HOME DEPOT #7012" and "The Home Depot"). */
export function sameVendor(a: string | null, b: string | null): boolean {
  const x = vendorKey(a);
  const y = vendorKey(b);
  if (!x || !y) return false;
  return x === y || (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x)));
}

/** Another scan (not this file: an exact copy is skipped before reading) with the same vendor, date and total. */
export function checkDuplicates(e: Pick<Extraction, 'vendorName' | 'date' | 'totalCents'>, others: OtherScan[], selfId: string): Flag[] {
  if (!e.date || e.totalCents == null) return [];
  return others
    .filter((o) => o.id !== selfId && o.date === e.date && o.totalCents === e.totalCents && sameVendor(o.vendorName, e.vendorName))
    .slice(0, 3)
    .map((o) => ({ code: 'possible_duplicate' as const, scanId: o.id, message: `Looks like a receipt already scanned: same vendor, date and total (${dollars(e.totalCents!)}).` }));
}

/** Every check that needs nothing but the reading, its filing month, and the user's other scans. */
export function validateExtraction(
  e: Extraction,
  context: { month: { year: number; month: number } | null; others: OtherScan[]; selfId: string }
): Flag[] {
  const flags: Flag[] = [];
  if (e.confidence === 'low') flags.push({ code: 'low_confidence', message: e.confidenceNote ? `Hard to read: ${e.confidenceNote}` : 'Parts of this receipt were hard to read. Check every field.' });
  flags.push(...checkMath(e));
  if (!e.date && !context.month) flags.push({ code: 'missing_date', message: 'No date was read. Type it in from the receipt.' });
  flags.push(...checkMonth(e.date, context.month));
  flags.push(...checkTaxRate(e));
  flags.push(...checkCraDocuments(e));
  flags.push(...checkDuplicates(e, context.others, context.selfId));
  if (e.currency !== 'CAD') flags.push({ code: 'foreign_currency', message: `Amounts are in ${e.currency}. The ledger’s totals count CAD only.` });
  return flags;
}

/**
 * Whether the reading itself looks wrong, so 'auto' reads it again with the stronger model: the model wasn't sure,
 * the numbers don't add up, or the total or date is missing. A tax rate, month or duplicate flag is usually a true
 * reading of an unusual receipt, which another model would read the same, so those go straight to review.
 */
export function needsEscalation(flags: Flag[]): boolean {
  return flags.some((f) => f.code === 'low_confidence' || f.code === 'math' || f.code === 'missing_total' || f.code === 'missing_date');
}
