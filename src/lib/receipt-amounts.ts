import type { ScanFlag, ScannedReceipt } from './receipt-scan';

/**
 * A digit misread off a receipt's amounts, put right by the receipt's own arithmetic. A till never adds wrong, so when
 * the subtotal, GST/HST and total read off a receipt disagree, one of them was misread: faded thermal print turns an 8
 * into a 3, a 6 into a 5. A copy of functions/src/scan/validate.ts settleAmounts, for scans read before the server put
 * them right: change both together.
 */

type Amounts = Pick<ScannedReceipt, 'subtotalCents' | 'taxCents' | 'otherTaxCents' | 'tipCents' | 'totalCents'>;

/** Ontario's HST and GST alone. */
const RATES = [0.13, 0.05];
const RATE_NAMES = new Map([
  [0.13, '13%'],
  [0.05, '5%'],
]);

/** The rate the GST/HST is of the subtotal to the cent, or null: what a till prints when the tax is on the whole subtotal. */
const exactRate = (tax: number, subtotal: number) => (subtotal > 0 && tax > 0 ? (RATES.find((r) => Math.abs(tax - Math.round(subtotal * r)) <= 1) ?? null) : null);

/** Whether two amounts differ in one digit alone, the same length both: one misread, not a sum gone wrong. */
export function oneDigitApart(a: number, b: number): boolean {
  const [x, y] = [String(Math.abs(a)), String(Math.abs(b))];
  return x.length === y.length && [...x].filter((d, i) => d !== y[i]).length === 1;
}

const money = (c: number) => `$${(Math.abs(c) / 100).toFixed(2)}`;

/**
 * The reading with a misread amount put right, and a flag saying so, when its subtotal, GST/HST and total disagree and
 * exactly one of the three, one digit changed, makes them agree with the GST/HST at 13% or 5% of the subtotal to the
 * cent. Otherwise the reading as it is, and no flag (checkMath flags what doesn't add up). A refund's are negative.
 */
export function settleAmounts<R extends Amounts>(r: R): { reading: R; flag: ScanFlag | null } {
  const none = { reading: r, flag: null };
  if (r.subtotalCents == null || r.taxCents == null || r.totalCents == null || r.taxCents === 0) return none;
  const sign = r.totalCents < 0 ? -1 : 1;
  const [s, t, x] = [Math.abs(r.subtotalCents), Math.abs(r.taxCents), Math.abs(r.totalCents)];
  const rest = Math.abs(r.otherTaxCents ?? 0) + Math.abs(r.tipCents ?? 0);
  if (Math.abs(s + t + rest - x) <= 2) return none;
  const fixes: { key: 'totalCents' | 'subtotalCents' | 'taxCents'; to: number; rate: number }[] = [];
  const total = s + t + rest;
  const totalRate = exactRate(t, s);
  if (totalRate && oneDigitApart(x, total)) fixes.push({ key: 'totalCents', to: total, rate: totalRate });
  const subtotal = x - t - rest;
  const subtotalRate = exactRate(t, subtotal);
  if (subtotalRate && oneDigitApart(s, subtotal)) fixes.push({ key: 'subtotalCents', to: subtotal, rate: subtotalRate });
  const tax = x - s - rest;
  const taxRate = exactRate(tax, s);
  if (taxRate && oneDigitApart(t, tax)) fixes.push({ key: 'taxCents', to: tax, rate: taxRate });
  if (fixes.length !== 1) return none;
  const [fix] = fixes;
  const rate = RATE_NAMES.get(fix.rate);
  const message =
    fix.key === 'totalCents'
      ? `The total was read as ${money(x)}, but the subtotal ${money(s)} and GST/HST ${money(t)} (${rate} of it, to the cent) add up to ${money(fix.to)}: one digit was misread. Taken as ${money(fix.to)}: check it on the receipt.`
      : fix.key === 'subtotalCents'
        ? `The subtotal was read as ${money(s)}, but the total less the GST/HST is ${money(fix.to)}, and the GST/HST is ${rate} of that to the cent: one digit was misread. Taken as ${money(fix.to)}: check it on the receipt.`
        : `The GST/HST was read as ${money(t)}, but ${rate} of the subtotal is ${money(fix.to)}, and so is the total less the subtotal: one digit was misread. Taken as ${money(fix.to)}: check it on the receipt.`;
  return { reading: { ...r, [fix.key]: sign * fix.to }, flag: { code: 'amount_misread', message } };
}
