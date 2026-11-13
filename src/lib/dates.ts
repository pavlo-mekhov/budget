import type { DateRange } from './types';

export type DateFormat = 'YMD' | 'MDY' | 'DMY';

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  // French month abbreviations, for Quebec exports
  janv: 1, fevr: 2, févr: 2, mars: 3, avr: 4, mai: 5, juin: 6, juil: 7, aout: 8, août: 8, déc: 12,
};

const pad = (n: number) => String(n).padStart(2, '0');

export function toISODate(y: number, m: number, d: number): string | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y < 100) y += 2000;
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return null;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (d > daysInMonth) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/**
 * Parse a date string from a bank export. Numeric dates like 03/04/2026 are
 * ambiguous, so the caller passes the format detected for the whole column.
 */
export function parseDate(input: string, format: DateFormat = 'MDY'): string | null {
  const s = input.trim().replace(/\s+/g, ' ');
  if (!s) return null;

  // 20260105
  let m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return toISODate(+m[1], +m[2], +m[3]);

  // 2026-01-05, 2026/1/5, 2026.01.05 (optionally followed by a time)
  m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/);
  if (m) return toISODate(+m[1], +m[2], +m[3]);

  // a/b/yyyy or a-b-yy
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[ T].*)?$/);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    const y = +m[3];
    return format === 'DMY' ? toISODate(y, b, a) : toISODate(y, a, b);
  }

  // "Jan 5, 2026" / "Jan 5 2026"
  m = s.match(/^([A-Za-zéû]{3,5})\.? (\d{1,2}),? (\d{4})$/);
  if (m && MONTHS[m[1].toLowerCase()]) return toISODate(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);

  // "05 Jan 2026" / "5-Jan-2026" / "05-janv-26"
  m = s.match(/^(\d{1,2})[ -]([A-Za-zéû]{3,5})\.?[ -](\d{2}|\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return toISODate(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);

  // "2026-Jan-05"
  m = s.match(/^(\d{4})[ -]([A-Za-zéû]{3,5})[ -](\d{1,2})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return toISODate(+m[1], MONTHS[m[2].toLowerCase()], +m[3]);

  return null;
}

export interface DateFormatDetection {
  format: DateFormat;
  /** True when every sample fits both MDY and DMY — the user should confirm. */
  ambiguous: boolean;
}

/** Look at a whole column of dates to decide between MM/DD and DD/MM. */
export function detectDateFormat(samples: string[]): DateFormatDetection {
  let sawYearFirst = false;
  let firstOver12 = false;
  let secondOver12 = false;
  let sawSlashDate = false;

  for (const raw of samples) {
    const s = raw.trim();
    if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(s) || /^\d{8}$/.test(s)) {
      sawYearFirst = true;
      continue;
    }
    const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})/);
    if (m) {
      sawSlashDate = true;
      if (+m[1] > 12) firstOver12 = true;
      if (+m[2] > 12) secondOver12 = true;
    }
  }

  if (!sawSlashDate) return { format: sawYearFirst ? 'YMD' : 'MDY', ambiguous: false };
  if (firstOver12 && !secondOver12) return { format: 'DMY', ambiguous: false };
  if (secondOver12 && !firstOver12) return { format: 'MDY', ambiguous: false };
  return { format: 'MDY', ambiguous: true };
}

export function todayISO(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** "YYYY-MM" for a date string or Date. */
export function monthKey(date: string | Date): string {
  if (typeof date === 'string') return date.slice(0, 7);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

export function addMonths(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function monthRange(month: string): DateRange {
  return { from: `${month}-01`, to: `${month}-${pad(daysInMonth(month))}` };
}

/** Range covering `count` months ending with `month` (inclusive). */
export function monthsRange(month: string, count: number): DateRange {
  return { from: monthRange(addMonths(month, -(count - 1))).from, to: monthRange(month).to };
}

/**
 * Built once each and reused: toLocaleDateString with options builds a new Intl.DateTimeFormat on every call,
 * and lists format a day per row.
 */
const MONTH_FORMATS = {
  long: new Intl.DateTimeFormat('en-CA', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
  short: new Intl.DateTimeFormat('en-CA', { month: 'short', year: 'numeric', timeZone: 'UTC' }),
};
const DAY_FORMAT = new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const WEEKDAY_FORMAT = new Intl.DateTimeFormat('en-CA', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

export function formatMonth(month: string, style: 'long' | 'short' = 'long'): string {
  const [y, m] = month.split('-').map(Number);
  return MONTH_FORMATS[style].format(new Date(Date.UTC(y, m - 1, 1)));
}

export function formatDay(date: string, withWeekday = false): string {
  const [y, m, d] = date.split('-').map(Number);
  return (withWeekday ? WEEKDAY_FORMAT : DAY_FORMAT).format(new Date(Date.UTC(y, m - 1, d)));
}

/** Whole days from a to b (b - a). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000);
}

/** The day `days` after `date` (before it, when negative). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
