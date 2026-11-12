import { merchantKey } from './categorize';
import { addMonths, daysBetween, daysInMonth, monthKey, toISODate } from './dates';
import type { Transaction } from './types';

export interface RecurringCharge {
  key: string;
  /** A representative description (most recent). */
  description: string;
  categoryId: string | null;
  /** Typical amount, positive. */
  amountCents: number;
  /** Typical day of month the charge posts. */
  dayOfMonth: number;
  /** The months it was charged for, oldest first: one paid a few days either side of the month's end counts for the month it was due in. */
  months: string[];
  lastDate: string;
  /** Each charge (or deposit) found, oldest first: its row, account, day and amount (positive). */
  charges: { id: string; accountId: string; date: string; amountCents: number }[];
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

function monthSpan(first: string, last: string): number {
  const [fy, fm] = first.split('-').map(Number);
  const [ly, lm] = last.split('-').map(Number);
  return (ly - fy) * 12 + (lm - fm) + 1;
}

/** How many days off its typical day a charge can post and still count as on time. */
const DAY_TOLERANCE = 5;

/** The days of the month, going round from the 31st to the 1st. */
const MONTH_ROUND = 31;

/**
 * The typical day of the month, going round the month's end: the median of the days counted on from
 * just after the widest gap between them. Rent paid on the 30th, 31st, 1st and 1st is typically paid on
 * the 1st, where a plain median says the 16th, a day it never posts on.
 */
function typicalDayOf(days: number[]): number {
  const sorted = [...days].sort((a, b) => a - b);
  // The gap from the last day round to the first counts too: with none wider, the median is the plain one.
  let start = 0;
  let widest = sorted[0] + MONTH_ROUND - sorted[sorted.length - 1];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > widest) {
      widest = sorted[i] - sorted[i - 1];
      start = i;
    }
  }
  const day = median([...sorted.slice(start), ...sorted.slice(0, start).map((d) => d + MONTH_ROUND)]);
  return day > MONTH_ROUND ? day - MONTH_ROUND : day;
}

/** `day` in `month`, or its last day when the month is shorter. */
const dayIn = (month: string, day: number) => {
  const [y, m] = month.split('-').map(Number);
  return toISODate(y, m, Math.min(day, daysInMonth(month)))!;
};

/**
 * The month a charge on `date`, usually on `typicalDay`, is for: its own month, unless the typical day
 * in the month before or after is nearer, and within DAY_TOLERANCE. So rent due on the 1st paid on June
 * 30 is July's, and a bill usually on the 31st that posted on August 1 is July's: each month is still
 * charged once, and none looks missed.
 */
function monthFor(date: string, typicalDay: number): { month: string; daysOff: number } {
  const own = monthKey(date);
  let best = { month: own, daysOff: Math.abs(daysBetween(date, dayIn(own, typicalDay))) };
  for (const month of [addMonths(own, -1), addMonths(own, 1)]) {
    const daysOff = Math.abs(daysBetween(date, dayIn(month, typicalDay)));
    if (daysOff <= DAY_TOLERANCE && daysOff < best.daysOff) best = { month, daysOff };
  }
  return best;
}

/**
 * Find monthly bills/subscriptions: the same merchant charging a similar
 * amount on a similar day in at least two different months, no more than
 * ~twice a month (so a coffee shop you visit weekly doesn't count).
 * The day goes round the month's end, and so do the months: rent due on
 * the 1st and sometimes paid on the 30th or 31st is monthly (monthFor).
 * With direction 'in', the same for deposits: pay or a client paying monthly.
 * Only a monthly rhythm is found: pay every two weeks posts three times in
 * some months and on a different day each month, so it isn't.
 */
export function detectRecurring(transactions: Transaction[], direction: 'out' | 'in' = 'out'): RecurringCharge[] {
  const sign = direction === 'out' ? -1 : 1;
  const groups = new Map<string, Transaction[]>();
  for (const t of transactions) {
    if (t.amountCents * sign <= 0) continue;
    const key = merchantKey(t.description);
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }

  const result: RecurringCharge[] = [];
  for (const [key, txs] of groups) {
    // Months by when each was due, not the calendar: rent paid on June 30 and July 31 is July's and August's.
    const typicalDay = typicalDayOf(txs.map((t) => Number(t.date.slice(8, 10))));
    const due = txs.map((t) => monthFor(t.date, typicalDay));
    const months = [...new Set(due.map((d) => d.month))].sort();
    if (months.length < 2) continue;
    if (txs.length / months.length > 2) continue;
    // Allow at most one missing month between first and last sighting.
    if (monthSpan(months[0], months[months.length - 1]) - months.length > 1) continue;

    const amounts = txs.map((t) => t.amountCents * sign);
    const typical = median(amounts);
    const tolerance = Math.max(typical * 0.2, 200);
    const consistent = amounts.filter((a) => Math.abs(a - typical) <= tolerance).length;
    if (consistent / amounts.length < 0.75) continue;

    const dayConsistent = due.filter((d) => d.daysOff <= DAY_TOLERANCE).length;
    if (dayConsistent / due.length < 0.75) continue;

    const latest = [...txs].sort((a, b) => b.date.localeCompare(a.date))[0];
    result.push({
      key,
      description: latest.description,
      categoryId: latest.categoryId,
      amountCents: typical,
      dayOfMonth: typicalDay,
      months,
      lastDate: latest.date,
      charges: [...txs]
        .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
        .map((t) => ({ id: t.id, accountId: t.accountId, date: t.date, amountCents: t.amountCents * sign })),
    });
  }
  return result.sort((a, b) => a.dayOfMonth - b.dayOfMonth);
}

export interface UpcomingCharge extends RecurringCharge {
  expectedDate: string;
}

/**
 * Recurring charges expected later in `month` that haven't posted yet.
 * Only bills that also posted last month count (otherwise it may have been
 * cancelled), and bills more than a few days overdue are dropped rather than
 * guessed at.
 */
export function upcomingCharges(recurring: RecurringCharge[], month: string, todayISO: string): UpcomingCharge[] {
  if (monthKey(todayISO) !== month) return [];
  const today = Number(todayISO.slice(8, 10));
  const [y, m] = month.split('-').map(Number);
  return recurring
    .filter((r) => !r.months.includes(month) && r.months.includes(addMonths(month, -1)))
    .map((r) => {
      const day = Math.min(r.dayOfMonth, daysInMonth(month));
      return { ...r, expectedDate: toISODate(y, m, day)! };
    })
    .filter((r) => Number(r.expectedDate.slice(8, 10)) >= today - 3);
}
