import type { Currency } from './types';

/**
 * Parse a bank-export amount string into integer cents.
 *
 * Handles: "$1,234.56", "-12.00", "(12.00)", "12.00-", "12.00 CR" / "DR",
 * "CAD 5", unicode minus, and French-Canadian "1 234,56".
 * Returns null for blank or unparseable input.
 */
export function parseAmountToCents(input: string | null | undefined): number | null {
  if (input == null) return null;
  let s = String(input).trim();
  if (!s) return null;

  let negative = false;

  s = s.replace(/−/g, '-'); // unicode minus
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  const crdr = s.match(/\s*(CR|DR)\.?$/i);
  if (crdr) {
    if (crdr[1].toUpperCase() === 'DR') negative = !negative;
    s = s.slice(0, crdr.index);
  }
  if (s.endsWith('-')) {
    negative = !negative;
    s = s.slice(0, -1);
  }
  s = s.replace(/CAD|USD|C\$|US\$|\$/gi, '').trim();
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  s = s.replace(/[\s  ']/g, ''); // thousands separators: spaces, nbsp, apostrophe

  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // Whichever separator comes last is the decimal mark.
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    // "1234,56" → decimal comma; "1,234" / "1,234,567" → thousands.
    const decimals = s.length - lastComma - 1;
    const commaCount = (s.match(/,/g) ?? []).length;
    if (commaCount === 1 && decimals !== 3) s = s.replace(',', '.');
    else s = s.replace(/,/g, '');
  }

  if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') return null;

  const [whole = '', frac = ''] = s.split('.');
  let cents = Number(whole || '0') * 100;
  if (frac.length > 0) {
    const two = Number((frac + '00').slice(0, 2));
    const roundUp = frac.length > 2 && Number(frac[2]) >= 5 ? 1 : 0;
    cents += two + roundUp;
  }
  if (!Number.isSafeInteger(cents)) return null;
  return negative && cents !== 0 ? -cents : cents;
}

const formatters = new Map<string, Intl.NumberFormat>();

function getFormatter(currency: Currency, compact: boolean, signed: boolean) {
  const key = `${currency}|${compact}|${signed}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.NumberFormat('en-CA', {
      style: 'currency',
      currency,
      maximumFractionDigits: compact ? 0 : 2,
      minimumFractionDigits: compact ? 0 : 2,
      signDisplay: signed ? 'exceptZero' : 'auto',
    });
    formatters.set(key, f);
  }
  return f;
}

export function formatMoney(
  cents: number,
  options: { currency?: Currency; compact?: boolean; signed?: boolean } = {}
): string {
  const { currency = 'CAD', compact = false, signed = false } = options;
  return getFormatter(currency, compact, signed).format(cents / 100);
}

/** Cents kept apart by currency: amounts in CAD and USD don't add up. */
export type CurrencyTotals = Partial<Record<Currency, number>>;

/** Add each item's cents to its currency's total. */
export function totalsByCurrency<T>(items: T[], currencyOf: (item: T) => Currency, centsOf: (item: T) => number): CurrencyTotals {
  const totals: CurrencyTotals = {};
  for (const item of items) totals[currencyOf(item)] = (totals[currencyOf(item)] ?? 0) + centsOf(item);
  return totals;
}

/** Each currency's total, CAD first: "$1,000.00 + US$500.00". Zero in CAD when there are none. */
export function formatTotals(totals: CurrencyTotals): string {
  const shown = (['CAD', 'USD'] as const).filter((c) => totals[c]);
  return shown.length ? shown.map((c) => formatMoney(totals[c] ?? 0, { currency: c })).join(' + ') : formatMoney(0);
}

/** Parse what a user typed into a money field. Always returns a non-negative value or null. */
export function parseUserMoney(input: string): number | null {
  const cents = parseAmountToCents(input);
  return cents == null ? null : Math.abs(cents);
}

export function centsToInput(cents: number | null | undefined): string {
  if (cents == null) return '';
  return (Math.abs(cents) / 100).toFixed(2);
}
