import { merchantKey } from './categorize';
import { addMonths, daysInMonth, monthKey, toISODate } from './dates';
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

/**
 * Find monthly bills/subscriptions: the same merchant charging a similar
 * amount on a similar day in at least two different months, no more than
 * ~twice a month (so a coffee shop you visit weekly doesn't count).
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
    const months = [...new Set(txs.map((t) => monthKey(t.date)))].sort();
    if (months.length < 2) continue;
    if (txs.length / months.length > 2) continue;
    // Allow at most one missing month between first and last sighting.
    if (monthSpan(months[0], months[months.length - 1]) - months.length > 1) continue;

    const amounts = txs.map((t) => t.amountCents * sign);
    const typical = median(amounts);
    const tolerance = Math.max(typical * 0.2, 200);
    const consistent = amounts.filter((a) => Math.abs(a - typical) <= tolerance).length;
    if (consistent / amounts.length < 0.75) continue;

    const days = txs.map((t) => Number(t.date.slice(8, 10)));
    const typicalDay = median(days);
    const dayConsistent = days.filter((d) => Math.min(Math.abs(d - typicalDay), 31 - Math.abs(d - typicalDay)) <= 5).length;
    if (dayConsistent / days.length < 0.75) continue;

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
