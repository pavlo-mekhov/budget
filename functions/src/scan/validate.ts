import type { DocumentType, Extraction, PhotoProblem } from './schema';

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
  | 'store_money'
  | 'amount_misread'
  | 'tax_rate'
  | 'date_outside_month'
  | 'possible_duplicate'
  | 'no_gst_number'
  | 'gst_number_format'
  | 'gst_number_check'
  | 'date_ambiguous'
  | 'refund_dates'
  | 'large_purchase_details'
  | 'foreign_currency'
  | 'not_a_receipt'
  | 'photo_problem';

/** What the app says about a photo the person can take again (photoProblem). */
export const PHOTO_MESSAGES: Record<Exclude<PhotoProblem, 'none' | 'not_a_receipt'>, string> = {
  blurry: 'The photo is blurry, so parts of it may be misread.',
  cut_off: 'Part of the receipt is cut off in the photo.',
  too_dark: 'The photo is too dark to read all of it.',
  glare: 'A reflection hides part of the receipt.',
};

export interface Flag {
  code: FlagCode;
  message: string;
  /** possible_duplicate: the other scan. */
  scanId?: string;
  /** date_ambiguous: the other way the date can be read, YYYY-MM-DD. */
  date?: string;
  /** amount_misread: the amount put right, and what it was read as (signed), so the app can take it as read. */
  field?: 'subtotalCents' | 'taxCents' | 'totalCents';
  readCents?: number;
}

/** How far apart sums may be and still agree: a rounding cent either way, as the spec allows. */
export const MATH_TOLERANCE_CENTS = 2;

/** Ontario's HST, and GST alone (a GST-only supply, or a province with PST on top). */
export const HST_RATE = 0.13;
export const GST_RATE = 0.05;

/** CRA's tiers for an input tax credit's paperwork (SOR/91-45 s. 3): from $100, the vendor's GST/HST number; from $500, also the buyer's name, terms and a description. */
export const GST_NUMBER_FROM_CENTS = 100_00;
export const BUYER_DETAILS_FROM_CENTS = 500_00;

const dollars = (c: number) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;

/** The amounts settleAmounts and checkMath go by. Store money (redeemedCents) is unset on scans read before it was asked. */
type Amounts = Pick<Extraction, 'subtotalCents' | 'taxCents' | 'otherTaxCents' | 'tipCents' | 'totalCents'> & { redeemedCents?: number | null };

/** subtotal + GST/HST + other tax + tip - store money ≈ total. Unchecked when there's no subtotal (a total-only receipt). */
export function checkMath(e: Amounts): Flag[] {
  if (e.totalCents == null) return [{ code: 'missing_total', message: 'No total was read. Type it in from the receipt.' }];
  if (e.subtotalCents == null) return [];
  const parts = e.subtotalCents + (e.taxCents ?? 0) + (e.otherTaxCents ?? 0) + (e.tipCents ?? 0) - (e.redeemedCents ?? 0);
  if (Math.abs(parts - e.totalCents) <= MATH_TOLERANCE_CENTS) return [];
  const pieces = [`subtotal ${dollars(e.subtotalCents)}`];
  if (e.taxCents) pieces.push(`GST/HST ${dollars(e.taxCents)}`);
  if (e.otherTaxCents) pieces.push(`other tax ${dollars(e.otherTaxCents)}`);
  if (e.tipCents) pieces.push(`tip ${dollars(e.tipCents)}`);
  const less = e.redeemedCents ? ` - store money ${dollars(e.redeemedCents)}` : '';
  return [{ code: 'math', message: `${pieces.join(' + ')}${less} = ${dollars(parts)}, but the total read is ${dollars(e.totalCents)}.` }];
}

/**
 * Store money read is never taken as read silently: it takes the total down (parseExtraction), so checkMath adds up
 * either way, and a line like "CTM EARNED" read as it would pass unseen. Not a misread for needsEscalation: every
 * genuine Canadian Tire Money receipt would be read twice. Shown as the amounts are typed in Review (src/lib/receipt-scan.ts liveFlags).
 */
export function checkStoreMoney(e: Pick<Amounts, 'totalCents' | 'redeemedCents'> & { kind?: Extraction['kind'] }): Flag[] {
  if (!e.redeemedCents) return [];
  const left = e.totalCents == null ? '' : `: the total, ${dollars(Math.abs(e.totalCents))}, is what was left to ${e.kind === 'refund' ? 'refund' : 'pay'}`;
  return [{ code: 'store_money', message: `Read ${dollars(Math.abs(e.redeemedCents))} of store money or a gift card used${left}. Check it on the receipt.` }];
}

/** The rate the GST/HST is of the subtotal to the cent, or null: what a till prints when the tax is on the whole subtotal. */
const exactRate = (tax: number, subtotal: number) => (subtotal > 0 && tax > 0 ? ([HST_RATE, GST_RATE].find((r) => Math.abs(tax - Math.round(subtotal * r)) <= 1) ?? null) : null);

/** Digits faded receipt print turns into one another (3 and 8, 5 and 6…): a misread, not any other digit. */
const LOOK_ALIKE = new Set(['38', '56', '68', '08', '17', '89', '58', '06']);

/**
 * Whether two amounts differ in one digit alone, the same length both, and that digit one print misreads as the other:
 * a misread, not a sum gone wrong (a $10 redemption off a $47.86 total is $37.86: a 4 isn't misread as a 3).
 */
export function misreadDigit(a: number, b: number): boolean {
  const [x, y] = [String(Math.abs(a)), String(Math.abs(b))];
  const at = [...x].flatMap((d, i) => (d !== y[i] ? [i] : []));
  return x.length === y.length && at.length === 1 && LOOK_ALIKE.has([x[at[0]], y[at[0]]].sort().join(''));
}

/**
 * A digit misread off the amounts, put right by the receipt's own arithmetic: a till never adds wrong, so when the
 * subtotal, GST/HST and total read disagree, one was misread (faded print turns an 8 into a 3, a 6 into a 5). Put right
 * when exactly one of the three, one digit changed to a look-alike (misreadDigit), makes them agree with the GST/HST at
 * 13% or 5% of the subtotal to the cent, and a total isn't off by whole dollars; flagged, for the person to check. Otherwise left as read, and checkMath flags it. A refund's are negative.
 * The flag keeps what was read (`field`, `readCents`): a total can also be less than what it adds up to by cents taken
 * off after the tax (store money), and a receipt logged at the total as read takes it as read (src/lib/receipt-scan.ts
 * asLogged). Store money read (redeemedCents) is part of what the till added up: the total is what's left of it.
 * Copied in src/lib/receipt-amounts.ts for scans read before this: change both together.
 */
export function settleAmounts<E extends Amounts>(e: E): { extraction: E; flag: Flag | null } {
  const none = { extraction: e, flag: null };
  if (e.subtotalCents == null || e.taxCents == null || e.totalCents == null || e.taxCents === 0) return none;
  const sign = e.totalCents < 0 ? -1 : 1;
  const redeemed = Math.abs(e.redeemedCents ?? 0);
  // x: the till's total, before the store money.
  const [s, t, x] = [Math.abs(e.subtotalCents), Math.abs(e.taxCents), Math.abs(e.totalCents) + redeemed];
  const rest = Math.abs(e.otherTaxCents ?? 0) + Math.abs(e.tipCents ?? 0);
  if (Math.abs(s + t + rest - x) <= MATH_TOLERANCE_CENTS) return none;
  const fixes: { key: 'totalCents' | 'subtotalCents' | 'taxCents'; to: number; rate: number }[] = [];
  const total = s + t + rest;
  const totalRate = exactRate(t, s);
  // A total off by whole dollars is likelier paid in part another way (store money, a gift card) than misread.
  if (totalRate && misreadDigit(x - redeemed, total - redeemed) && (total - x) % 100 !== 0) fixes.push({ key: 'totalCents', to: total, rate: totalRate });
  const subtotal = x - t - rest;
  const subtotalRate = exactRate(t, subtotal);
  if (subtotalRate && misreadDigit(s, subtotal)) fixes.push({ key: 'subtotalCents', to: subtotal, rate: subtotalRate });
  const tax = x - s - rest;
  const taxRate = exactRate(tax, s);
  if (taxRate && misreadDigit(t, tax)) fixes.push({ key: 'taxCents', to: tax, rate: taxRate });
  if (fixes.length !== 1) return none;
  const [fix] = fixes;
  const rate = fix.rate === HST_RATE ? '13%' : '5%';
  // The total is what's left after the store money.
  if (fix.key === 'totalCents') fix.to -= redeemed;
  const read = x - redeemed;
  const less = redeemed ? ` less ${dollars(redeemed)} store money` : '';
  const message =
    fix.key === 'totalCents'
      ? `The total was read as ${dollars(read)}, but the subtotal ${dollars(s)} and GST/HST ${dollars(t)} (${rate} of it, to the cent)${less} add up to ${dollars(fix.to)}: one digit was misread. Taken as ${dollars(fix.to)}: check it on the receipt. If ${dollars(read)} is what was paid (store money taken off after the tax), log that and it's taken as read.`
      : fix.key === 'subtotalCents'
        ? `The subtotal was read as ${dollars(s)}, but the total less the GST/HST is ${dollars(fix.to)}, and the GST/HST is ${rate} of that to the cent: one digit was misread. Taken as ${dollars(fix.to)}: check it on the receipt.`
        : `The GST/HST was read as ${dollars(t)}, but ${rate} of the subtotal is ${dollars(fix.to)}, and so is the total less the subtotal: one digit was misread. Taken as ${dollars(fix.to)}: check it on the receipt.`;
  return { extraction: { ...e, [fix.key]: sign * fix.to }, flag: { code: 'amount_misread', message, field: fix.key, readCents: e[fix.key]! } };
}

/**
 * GST/HST should be 13% (HST), 5% (GST only) or nothing (exempt, zero-rated, or not registered) of the subtotal.
 * Anything else is flagged, not rejected: a receipt mixing taxable and exempt items lands in between. With no
 * subtotal printed (a gas station's "HST included"), it's the total less the taxes and tip. A refund's are negative.
 */
export function checkTaxRate(e: Pick<Extraction, 'subtotalCents' | 'taxCents'> & Partial<Pick<Extraction, 'otherTaxCents' | 'tipCents' | 'totalCents' | 'redeemedCents'>>): Flag[] {
  if (e.taxCents == null || e.taxCents === 0) return [];
  const printed = e.subtotalCents ?? (e.totalCents == null ? null : e.totalCents + (e.redeemedCents ?? 0) - e.taxCents - (e.otherTaxCents ?? 0) - (e.tipCents ?? 0));
  if (printed == null) return [];
  const subtotal = Math.abs(printed);
  const tax = Math.abs(e.taxCents);
  if (subtotal === 0) return [];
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

/**
 * Whether 9 digits pass a business number's check digit (the Luhn algorithm, as CRA's numbers are made): one digit
 * read wrong always fails it, so a number that fails was misread (or misprinted).
 */
export function businessNumberChecks(digits: string): boolean {
  if (!/^\d{9}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let d = Number(digits[8 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * What CRA asks to see before it allows the GST/HST paid as an input tax credit, by the receipt's total. The number
 * may be the full one (123456789 RT0001) or the business number alone; either is checked against its check digit.
 */
export function checkCraDocuments(e: Pick<Extraction, 'kind' | 'totalCents' | 'taxCents' | 'gstNumber' | 'recipientName' | 'currency'> & { redeemedCents?: number | null }): Flag[] {
  const flags: Flag[] = [];
  if (e.gstNumber) {
    if (!/^\d{9}( RT\d{4})?$/.test(e.gstNumber)) {
      flags.push({ code: 'gst_number_format', message: `“${e.gstNumber}” doesn’t look like a GST/HST number (9 digits, then RT and 4 digits). Check it on the receipt.` });
    } else if (!businessNumberChecks(e.gstNumber.slice(0, 9))) {
      flags.push({ code: 'gst_number_check', message: `GST/HST number ${e.gstNumber} fails its check digit: a digit was probably misread. Check it on the receipt.` });
    }
  }
  // Only a claim needs them: a refund, a receipt with no GST/HST on it, or one in another currency has none to claim.
  if (e.kind === 'refund' || e.currency !== 'CAD' || !e.taxCents || e.taxCents <= 0 || e.totalCents == null) return flags;
  // By the till's total: store money or a gift card pays part of it, it doesn't take it down.
  const total = Math.abs(e.totalCents) + Math.abs(e.redeemedCents ?? 0);
  if (total >= GST_NUMBER_FROM_CENTS && !e.gstNumber) {
    flags.push({ code: 'no_gst_number', message: 'No GST/HST number was read. CRA needs the vendor’s number to allow the HST on a purchase of $100 or more as a credit.' });
  }
  if (total >= BUYER_DETAILS_FROM_CENTS && !e.recipientName) {
    flags.push({ code: 'large_purchase_details', message: 'For $500 or more, CRA also needs your name or business name on the receipt, the payment terms and a description of what was bought.' });
  }
  return flags;
}

export interface OtherScan {
  id: string;
  vendorName: string | null;
  date: string | null;
  totalCents: number | null;
  /** Unset on scans read before it was asked: a receipt. */
  documentType?: DocumentType;
  /** The time printed, "HH:MM"; null or unset when none is (or it was read before times were asked). */
  time?: string | null;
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

/**
 * Another scan (not this file: an exact copy is skipped before reading) with the same vendor, date and total, both
 * card slips or neither: an invoice and the card slip that paid it show the same vendor, date and total, and go
 * together. A receipt and an invoice are still compared: two photos of one paper can be read as either. Two that
 * print different times are two sales (the same coffee twice a day). The app puts two photos of one receipt together
 * (src/lib/receipt-bundle.ts copiesOf), which answers this flag.
 */
export function checkDuplicates(e: Pick<Extraction, 'vendorName' | 'date' | 'totalCents'> & { documentType?: DocumentType; time?: string | null }, others: OtherScan[], selfId: string): Flag[] {
  if (!e.date || e.totalCents == null) return [];
  const slip = e.documentType === 'payment_slip';
  return others
    .filter((o) => o.id !== selfId && o.date === e.date && o.totalCents === e.totalCents && sameVendor(o.vendorName, e.vendorName) && (o.documentType === 'payment_slip') === slip && !(o.time && e.time && o.time !== e.time))
    .slice(0, 3)
    .map((o) => ({ code: 'possible_duplicate' as const, scanId: o.id, message: `Looks like a receipt already scanned: same vendor, date and total (${dollars(e.totalCents!)}).` }));
}

type YearMonth = { year: number; month: number };

const realDay = (y: number, m: number, d: number) => {
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : null;
};

/**
 * The order the dates printed on a receipt prove: day first when one has a first number over 12 ("17/08/26"), month
 * first when one has a second over 12 ("10/26/2026"); null when none does, or they disagree. Only for a receipt not
 * read year first (settleDate has settled those), whose "26/11/10" would be taken for day first.
 */
export function provenOrder(texts: (string | null | undefined)[]): 'dmy' | 'mdy' | null {
  const found = new Set<'dmy' | 'mdy'>();
  for (const t of texts) {
    const m = /(?<!\d)(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?!\d)/.exec(t ?? '');
    if (!m) continue;
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a > 12 && b <= 12) found.add('dmy');
    else if (b > 12 && a <= 12) found.add('mdy');
  }
  return found.size === 1 ? [...found][0] : null;
}

/** The ways a printed date like "06/11/26" can be read: day first and month first (the same day when they agree). */
export function readingsOf(dateText: string | null): { dmy: string | null; mdy: string | null } | null {
  const m = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})(?!\d)/.exec(dateText ?? '');
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return { dmy: realDay(year, b, a), mdy: realDay(year, a, b) };
}

/** A printed date read year first, as Moneris and other card terminals print it ("26/11/10" is 10 November 2026). */
export function yearFirstOf(dateText: string | null): string | null {
  const m = /^\s*(\d{2}|\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?!\d)/.exec(dateText ?? '');
  if (!m) return null;
  return realDay(m[1].length === 2 ? 2000 + Number(m[1]) : Number(m[1]), Number(m[2]), Number(m[3]));
}

/** Whether the receipt prints its date year first: the model says so, or isn't sure and gave the printed one read that way. */
const isYearFirst = (e: Pick<Extraction, 'date' | 'dateText' | 'dateOrder'>) => {
  const ymd = yearFirstOf(e.dateText);
  return ymd != null && (e.dateOrder === 'ymd' || (e.dateOrder === 'unclear' && e.date === ymd));
};

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const longDate = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS_SHORT[m - 1]} ${y}`;
};

/** How long before its scan a date read year first is still taken as one: further back, it's likely day first. */
const YEAR_FIRST_STALE_DAYS = 400;
const days = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/** The dates among those printed (`otherDates`, "; " between) that print the year in full, both ways a day and month could go. */
function fullYearDates(text: string | null): Set<string> {
  const out = new Set<string>();
  for (const part of (text ?? '').split(';')) {
    const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(part);
    if (iso) {
      const d = realDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
      if (d) out.add(d);
      continue;
    }
    const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?!\d)/.exec(part);
    if (!m) continue;
    for (const d of [realDay(Number(m[3]), Number(m[2]), Number(m[1])), realDay(Number(m[3]), Number(m[1]), Number(m[2]))]) if (d) out.add(d);
  }
  return out;
}

/**
 * The date of a receipt. The month it's filed under (picked at upload) comes first, as the person asks: of the ways its
 * printed date can be read (day or month first, year first) and of the other dates it prints for the sale (an order's
 * "Ordered 07/22", "Delivery 08/25", "Printed 08/31"), one in that month is taken (the latest, of several), flagged
 * when the receipt alone says otherwise. With none there, settleOrder: what the receipt shows. A refund's other dates
 * are its sale's, so only its own is read so (settleRefundDates).
 */
export function settleDate(e: Extraction, context: { month: YearMonth | null; scannedAt: number }): { extraction: Extraction; flags: Flag[] } {
  const own = settleOrder(e, context);
  if (!context.month) return own;
  const filed = `${context.month.year}-${String(context.month.month).padStart(2, '0')}`;
  const scanned = new Date(context.scannedAt).toISOString().slice(0, 10);
  const inFiled = (d: string | null | undefined): d is string => !!d && d.startsWith(filed) && d <= scanned;
  const chosen = own.extraction.date;
  if (inFiled(chosen)) return own;
  const ways = readingsOf(e.dateText);
  const readings = [...new Set([yearFirstOf(e.dateText), ways?.dmy, ways?.mdy].filter(inFiled))];
  const withFlag = (date: string, message: string): { extraction: Extraction; flags: Flag[] } => ({ extraction: { ...e, date }, flags: [{ code: 'date_ambiguous', ...(chosen ? { date: chosen } : {}), message }] });
  if (readings.length === 1) {
    return withFlag(readings[0], `“${e.dateText}” read as ${longDate(readings[0])}, in the month it was filed under${chosen ? `, not ${longDate(chosen)}` : ''}: check it.`);
  }
  // The filed month's day in another year: the year misread (a fold through "08/31/26" read as 2008).
  const read = own.extraction.date;
  const filedYear = read && read.slice(5, 7) === filed.slice(5, 7) ? realDay(context.month.year, Number(read.slice(5, 7)), Number(read.slice(8, 10))) : null;
  if (read && filedYear && inFiled(filedYear)) {
    return withFlag(filedYear, `Read as ${longDate(read)}, but filed under ${MONTHS_SHORT[context.month.month - 1]} ${context.month.year}: taken as ${longDate(filedYear)}, the year misread. Check it.`);
  }
  if (e.kind === 'refund') return own;
  const printed = (e.otherDates ?? '')
    .split(';')
    .map((t) => t.trim())
    .filter(Boolean)
    .flatMap((t) => {
      const w = readingsOf(t);
      const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(t);
      return [yearFirstOf(t), w?.dmy, w?.mdy, iso ? realDay(Number(iso[1]), Number(iso[2]), Number(iso[3])) : null];
    })
    .filter(inFiled)
    .sort();
  const latest = printed[printed.length - 1];
  if (!latest) return own;
  return withFlag(latest, `Dated ${longDate(latest)}, the date it prints in the month it was filed under${chosen ? `, not ${longDate(chosen)}` : ''}: check it.`);
}

/**
 * Settles a date printed with day and month both 12 or under ("06/11/26": 6 November or June 11?) by what the receipt
 * shows. Canadian receipts use both orders. The same date printed with its year in full settles it; a date read year
 * first ("26/11/10", as card terminals print it) is that when it's a likely day; a date printed on it whose day is
 * over 12 proves the order, else the model's word; else the reading in the month it was filed under; else the latest
 * one that isn't after it was scanned (a receipt is scanned after it's printed, usually soon after), flagged with the
 * other one for the person to pick.
 */
function settleOrder(e: Extraction, context: { month: YearMonth | null; scannedAt: number }): { extraction: Extraction; flags: Flag[] } {
  const scanned = new Date(context.scannedAt).toISOString().slice(0, 10);
  const ways = readingsOf(e.dateText);
  const pick = (date: string, flags: Flag[] = []) => ({ extraction: { ...e, date }, flags });
  const yearFirst = yearFirstOf(e.dateText);
  const others = [ways?.dmy, ways?.mdy].filter((d): d is string => d != null && d !== yearFirst);
  // The same date printed again with its year in full ("17/08/2026" under the barcode, for "17/08/26") settles it.
  const full = fullYearDates(e.otherDates);
  const confirmed = [...new Set([yearFirst, ...others].filter((d): d is string => d != null && full.has(d)))];
  if (confirmed.length === 1) return pick(confirmed[0]);
  if (isYearFirst(e)) {
    // Year first only when that's a day it could be: not after it was scanned, nor years before when the other way
    // round is in the month it was filed under, or not long before it was scanned ("17/08/26" is 2026, not 2017).
    const filed = context.month ? `${context.month.year}-${String(context.month.month).padStart(2, '0')}` : null;
    const likely = (d: string) => d <= scanned && ((filed != null && d.startsWith(filed)) || days(scanned, d) <= YEAR_FIRST_STALE_DAYS);
    const instead = others.filter(likely);
    if (likely(yearFirst!) || !instead.length) return pick(yearFirst!);
    if (instead.length === 1) {
      return pick(instead[0], [{ code: 'date_ambiguous', date: yearFirst!, message: `“${e.dateText}” read as ${longDate(instead[0])}, not ${longDate(yearFirst!)} (year first): check it.` }]);
    }
  }
  if (!ways) return { extraction: e, flags: [] };
  const options = [...new Set([ways.dmy, ways.mdy].filter((d): d is string => d != null))];
  if (!options.length) return { extraction: e, flags: [] };
  if (options.length === 1) return pick(options[0]);
  const filed = context.month ? `${context.month.year}-${String(context.month.month).padStart(2, '0')}` : null;
  const inMonth = filed ? options.filter((d) => d.startsWith(filed)) : [];
  // A date printed on it whose day is over 12 proves the order; the model's word alone gives way to the month it was
  // filed under (Copp's "08/05/2026", filed under August, with "8/5/26" and "08/06/2026" beside it: 5 August).
  const proven = provenOrder([e.dateText, ...(e.otherDates ?? '').split(';')]);
  const order = proven ?? (e.dateOrder === 'dmy' || e.dateOrder === 'mdy' ? e.dateOrder : null);
  const said = order === 'dmy' ? ways.dmy : order === 'mdy' ? ways.mdy : null;
  if (said) {
    if (proven || inMonth.length !== 1 || inMonth[0] === said) return pick(said);
    return pick(inMonth[0], [{ code: 'date_ambiguous', date: said, message: `“${e.dateText}” could be ${longDate(inMonth[0])} or ${longDate(said)}. Read as ${longDate(inMonth[0])}, in the month it was filed under: check it.` }]);
  }
  if (inMonth.length === 1) return pick(inMonth[0]);
  const past = options.filter((d) => d <= scanned).sort();
  const chosen = past.length ? past[past.length - 1] : [...options].sort()[0];
  const other = options.find((d) => d !== chosen)!;
  return pick(chosen, [{ code: 'date_ambiguous', date: other, message: `“${e.dateText}” could be ${longDate(chosen)} or ${longDate(other)}. Read as ${longDate(chosen)}: check it.` }]);
}

/** A printed date read the receipt's way: its order, else the latest reading not after `latest` (YYYY-MM-DD), else the earliest. */
function readPrinted(text: string, order: Extraction['dateOrder'], latest: string): string | null {
  if (order === 'ymd' && yearFirstOf(text)) return yearFirstOf(text);
  const ways = readingsOf(text);
  if (!ways) {
    const iso = /(\d{4})-(\d{2})-(\d{2})/.exec(text);
    return iso ? realDay(Number(iso[1]), Number(iso[2]), Number(iso[3])) : null;
  }
  if (order === 'dmy' && ways.dmy) return ways.dmy;
  if (order === 'mdy' && ways.mdy) return ways.mdy;
  const options = [ways.dmy, ways.mdy].filter((d): d is string => d != null).sort();
  return options.filter((d) => d <= latest).pop() ?? options[0] ?? null;
}

/**
 * A refund comes after the sale it refunds, so its own date is the latest transaction date it prints (not after it
 * was scanned). A model reading "Orig Str 82641 Trx 28 10/26/2026" as the refund's date, when the refund's own is in a
 * transaction line ("11/03/26 18:55"), is put right here: the later date is the refund's, the earlier the sale's.
 */
export function settleRefundDates(e: Extraction, scannedAt: number): { extraction: Extraction; flags: Flag[] } {
  if (e.kind !== 'refund' || !e.date) return { extraction: e, flags: [] };
  const latest = new Date(scannedAt).toISOString().slice(0, 10);
  const order = isYearFirst(e) ? 'ymd' : e.dateOrder;
  const printed = (e.otherDates ?? '')
    .split(';')
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => readPrinted(t, order, latest))
    .filter((d): d is string => d != null && d <= latest);
  const refundDate = [e.date, ...printed].sort().pop()!;
  if (refundDate === e.date) return { extraction: e, flags: [] };
  const originalDate = e.originalDate ?? e.date;
  return {
    extraction: { ...e, date: refundDate, originalDate },
    flags: [{ code: 'refund_dates', message: `Read the refund as dated ${longDate(refundDate)} and its sale ${longDate(originalDate)}: a refund comes after its sale. Check both.` }],
  };
}

/** Every check that needs nothing but the reading, its filing month, and the user's other scans. */
export function validateExtraction(
  e: Extraction,
  context: { month: { year: number; month: number } | null; others: OtherScan[]; selfId: string }
): Flag[] {
  // Not a receipt at all: nothing else about it is worth saying.
  if (e.photoProblem === 'not_a_receipt') return [{ code: 'not_a_receipt', message: `This doesn’t look like a receipt${e.confidenceNote ? `: ${e.confidenceNote.replace(/\.$/, '')}` : ''}.` }];
  const flags: Flag[] = [];
  if (e.photoProblem !== 'none') flags.push({ code: 'photo_problem', message: PHOTO_MESSAGES[e.photoProblem] });
  if (e.confidence === 'low') flags.push({ code: 'low_confidence', message: e.confidenceNote ? `Hard to read: ${e.confidenceNote}` : 'Parts of this receipt were hard to read. Check every field.' });
  // A page before an invoice's last has no total, and one after its first often no date: the app puts its pages
  // together (src/lib/receipt-bundle.ts), and the total and date come from the pages that print them.
  const earlyPage = e.page > 0 && e.pageCount > e.page;
  const laterPage = e.page > 1;
  flags.push(...checkMath(e).filter((f) => !(earlyPage && f.code === 'missing_total')));
  flags.push(...checkStoreMoney(e));
  if (!e.date && !context.month && !laterPage) flags.push({ code: 'missing_date', message: 'No date was read. Type it in from the receipt.' });
  if (!laterPage || e.date) flags.push(...checkMonth(e.date, context.month));
  flags.push(...checkTaxRate(e));
  // A card slip only shows the payment: the invoice or receipt it paid for carries what CRA asks to see.
  if (e.documentType !== 'payment_slip') flags.push(...checkCraDocuments(e));
  flags.push(...checkDuplicates(e, context.others, context.selfId));
  if (e.currency !== 'CAD') flags.push({ code: 'foreign_currency', message: `Amounts are in ${e.currency}. The ledger’s totals count CAD only.` });
  return flags;
}

/**
 * The reading with its dates settled (settleDate, settleRefundDates), and what was flagged doing it: the date stored
 * on the scan, so the one to look its other scans up by (checkDuplicates).
 */
export function settleDates(e: Extraction, context: { month: YearMonth | null; scannedAt: number }): { extraction: Extraction; flags: Flag[] } {
  const settled = settleDate(e, context);
  const refund = settleRefundDates(settled.extraction, context.scannedAt);
  return { extraction: refund.extraction, flags: [...settled.flags, ...refund.flags] };
}

/**
 * The reading as it's stored on the scan: its dates and amounts settled (settleDates, settleAmounts), and what was
 * flagged doing it; so the one to look its other scans up by (checkDuplicates). `pages`: as checkReading's.
 */
export function settleReading(e: Extraction, context: { month: YearMonth | null; scannedAt: number; pages?: number }): { extraction: Extraction; flags: Flag[] } {
  const settled = settleDates((context.pages ?? 1) > 1 ? { ...e, page: 0, pageCount: 0 } : e, context);
  const amounts = settleAmounts(settled.extraction);
  return { extraction: amounts.extraction, flags: [...settled.flags, ...(amounts.flag ? [amounts.flag] : [])] };
}

/**
 * The reading settled (settleReading), and every flag on it: what's stored on the scan. `scannedAt`: when the file was
 * uploaded, which a receipt can't postdate. `others`: the user's other scans like it, by the settled date and total.
 * `pages`: how many the file has (filePages). A PDF of several is a whole document, read whole or cut to its first
 * page, not one page of an invoice whose others come as files of their own: its printed page goes, so it's checked
 * (a missing total flagged) and put together in the app as a document of its own.
 */
export function checkReading(
  e: Extraction,
  context: { month: YearMonth | null; others: OtherScan[]; selfId: string; scannedAt: number; pages?: number }
): { extraction: Extraction; flags: Flag[] } {
  const settled = settleReading(e, context);
  return { extraction: settled.extraction, flags: [...settled.flags, ...validateExtraction(settled.extraction, context)] };
}

/**
 * Whether the reading itself looks wrong, so 'auto' reads it again with the stronger model: the model wasn't sure,
 * the numbers don't add up, the total or date is missing, or the GST/HST number has the wrong shape or fails its check
 * digit (a digit misread: "10309624RT0001" for 103039624 RT0001). A tax rate, month, duplicate or date-order flag is usually a true reading of an unusual receipt, which
 * another model would read the same, so those go straight to review.
 */
const MISREAD: FlagCode[] = ['low_confidence', 'math', 'missing_total', 'missing_date', 'gst_number_check', 'gst_number_format'];
export function needsEscalation(flags: Flag[]): boolean {
  // Something that isn't a receipt reads no better with a stronger model.
  if (flags.some((f) => f.code === 'not_a_receipt')) return false;
  return flags.some((f) => MISREAD.includes(f.code));
}
