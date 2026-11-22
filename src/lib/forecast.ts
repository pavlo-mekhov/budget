import { merchantKey } from './categorize';
import { addDays, addMonths, daysBetween, monthKey } from './dates';
import { SHARED_OTHERS_ID } from './group-money';
import { dayIn, isCounted, type RecurringItem } from './subscriptions';
import type { TaxReserveItem } from './tax-reserve';
import type { Account, AccountType, Category, Transaction } from './types';

/**
 * A cash-flow forecast for the next 30, 60 or 90 days, day by day, from today's balances. It's an estimate
 * built from patterns, not a plan of what will happen:
 *
 * - The money: the user's CAD chequing, savings and cash accounts, personal and business alike (a sole
 *   proprietor's business money is theirs), less what's owed on CAD credit cards. A card charge counts on
 *   the day it's made and what's owed on the card already counts from today, so paying the card off is a
 *   transfer between the user's own accounts and changes nothing: it's never counted. Loans, investment
 *   and registered accounts (TFSA, RRSP, FHSA) and USD accounts are left out, and so is the tax savings
 *   account, as its money is kept for tax. A monthly transfer into a loan, investment, registered or
 *   USD account (a mortgage payment, a TFSA contribution) is a charge, and one out of them a deposit
 *   (findRecurring); one into the tax savings account isn't, whatever its type, as the tax counts on its
 *   due date (transferAccountIds).
 * - What's expected: the monthly charges and deposits findRecurring found, not dismissed and not looking
 *   cancelled, on the forecast's accounts. A charge that's late (expected on or before today, not seen) is
 *   counted tomorrow, once; a late deposit isn't counted until it shows up, so the forecast errs low.
 * - Tax: each amount the tax set-aside (taxReserve) has due within the forecast, on its due date, less what
 *   the tax savings account covers (it pays the earliest first). One still under way counts what it is so
 *   far, so it's low: it grows until its period ends.
 * - Everyday spending: optionally, the household's average a day of needs and wants that aren't recurring,
 *   and of what they covered for others in shared costs less what was paid back, over each account's last
 *   90 days of imports (everydaySpending), taken off every day.
 *
 * Left out: spending that isn't monthly or everyday (a trip, a repair, a yearly renewal), anything paid
 * every two weeks or yearly (detectRecurring only finds a monthly rhythm, so pay every two weeks isn't
 * expected at all), a business's irregular spending and sales, and interest. Rows not imported yet are
 * missing from today's balances too.
 */

export const FORECAST_HORIZONS = [30, 60, 90] as const;

/** Accounts whose money the forecast counts: assets in it as they are, cards as what's owed. */
export const CASH_TYPES: ReadonlySet<AccountType> = new Set<AccountType>(['chequing', 'savings', 'cash']);

/** The accounts the forecast adds up: CAD chequing, savings, cash and credit cards, but not the tax savings account. */
export function forecastAccounts<A extends Pick<Account, 'id' | 'type' | 'currency'>>(accounts: A[], taxSavingsAccountId?: string | null): A[] {
  return accounts.filter((a) => a.currency === 'CAD' && (CASH_TYPES.has(a.type) || a.type === 'credit') && a.id !== taxSavingsAccountId);
}

/**
 * findRecurring's cashAccountIds: the forecast's accounts and the tax savings account, whatever its type (a
 * TFSA, an investment account). A transfer into it isn't a charge: that money pays tax, which counts on its due date.
 */
export function transferAccountIds(accounts: Pick<Account, 'id' | 'type' | 'currency'>[], taxSavingsAccountId?: string | null): Set<string> {
  const ids = new Set(forecastAccounts(accounts).map((a) => a.id));
  if (taxSavingsAccountId) ids.add(taxSavingsAccountId);
  return ids;
}

/** The forecast's starting point: each account's balance now (`now`, else its stored one), what's owed on a card taken off. */
export function startingBalance(accounts: Pick<Account, 'id' | 'type' | 'balanceCents'>[], now: Map<string, number>): { cents: number; accounts: { id: string; cents: number }[] } {
  const each = accounts.map((a) => {
    const cents = now.get(a.id) ?? a.balanceCents;
    return { id: a.id, cents: (a.type === 'credit' ? -cents : cents) || 0 };
  });
  return { cents: each.reduce((s, a) => s + a.cents, 0), accounts: each };
}

/**
 * The days a monthly item is expected from its nextDate up to `end`: after today, and `late`, the first day
 * it was expected on or before today (null when it isn't late).
 */
export function occurrences(item: Pick<RecurringItem, 'nextDate' | 'dayOfMonth'>, today: string, end: string): { dates: string[]; late: string | null } {
  let month = monthKey(item.nextDate);
  let date = item.nextDate;
  let late: string | null = null;
  while (date <= today) {
    late ??= date;
    month = addMonths(month, 1);
    date = dayIn(month, item.dayOfMonth);
  }
  const dates: string[] = [];
  while (date <= end) {
    dates.push(date);
    month = addMonths(month, 1);
    date = dayIn(month, item.dayOfMonth);
  }
  return { dates, late };
}

export interface ForecastEvent {
  date: string;
  kind: 'charge' | 'income' | 'tax';
  label: string;
  /** Money out is negative. */
  cents: number;
  /** The RecurringItem's id, or the tax item's kind and period. */
  sourceId: string;
  /** A late charge, counted tomorrow: the day it was expected. */
  lateSince?: string;
  /** Tax: still under way, so it's what's owed so far. */
  sofar?: boolean;
  /** Tax: what the tax savings account covers of it, already taken off `cents`. */
  coveredCents?: number;
}

export interface ForecastDay {
  date: string;
  /** The total at the end of the day. */
  cents: number;
}

export interface Forecast {
  /** Today (the starting balance) and each day after it, to the horizon. */
  days: ForecastDay[];
  /** The lowest day, the earliest if several are. */
  lowest: ForecastDay;
  /** In date order, money out before money in on a day. */
  events: ForecastEvent[];
  /** Everyday spending taken off each day (0 when it's off), and all of it over the forecast. */
  everydayPerDayCents: number;
  everydayTotalCents: number;
}

type TaxItem = Pick<TaxReserveItem, 'kind' | 'period' | 'open' | 'dueDate' | 'cents'>;

export function forecast(input: {
  today: string;
  /** Days after today. */
  horizonDays: number;
  startCents: number;
  /** forecastAccounts' IDs: an item charged to another account doesn't change the total. */
  accountIds: Set<string>;
  /** findRecurring's charges and deposits; the ones not counted (isCounted) are skipped. */
  recurring: RecurringItem[];
  /** taxReserve's items, and the tax savings account's balance now (null without one). */
  tax: { items: TaxItem[]; savingsCents: number | null } | null;
  /** everydaySpending's average a day, or null to leave it out. */
  everydayPerDayCents: number | null;
}): Forecast {
  const { today, horizonDays } = input;
  const end = addDays(today, horizonDays);
  const tomorrow = addDays(today, 1);
  const events: ForecastEvent[] = [];

  for (const item of input.recurring) {
    if (!isCounted(item) || !input.accountIds.has(item.accountId)) continue;
    const kind = item.direction === 'out' ? 'charge' : 'income';
    const cents = item.direction === 'out' ? -item.monthlyCents : item.monthlyCents;
    const { dates, late } = occurrences(item, today, end);
    if (late && kind === 'charge') events.push({ date: tomorrow, kind, label: item.description, cents, sourceId: item.id, lateSince: late });
    for (const date of dates) events.push({ date, kind, label: item.description, cents, sourceId: item.id });
  }

  // The tax savings account pays the earliest due first; only what it can't cover comes out of the forecast's money.
  let savings = Math.max(input.tax?.savingsCents ?? 0, 0);
  for (const item of [...(input.tax?.items ?? [])].sort((a, b) => a.dueDate.localeCompare(b.dueDate))) {
    const covered = Math.min(savings, item.cents);
    savings -= covered;
    const owing = item.cents - covered;
    if (owing <= 0 || item.dueDate > end) continue;
    events.push({
      date: item.dueDate > today ? item.dueDate : tomorrow,
      kind: 'tax',
      label: `${item.period.label} ${item.kind === 'hst' ? 'GST/HST' : 'income tax and CPP'}`,
      cents: -owing,
      sourceId: `${item.kind}|${item.period.label}`,
      ...(item.open && { sofar: true }),
      ...(covered > 0 && { coveredCents: covered }),
    });
  }

  events.sort((a, b) => a.date.localeCompare(b.date) || a.cents - b.cents || a.sourceId.localeCompare(b.sourceId));
  const byDay = new Map<string, number>();
  for (const e of events) byDay.set(e.date, (byDay.get(e.date) ?? 0) + e.cents);

  const perDay = Math.max(input.everydayPerDayCents ?? 0, 0);
  const days: ForecastDay[] = [{ date: today, cents: input.startCents }];
  let cents = input.startCents;
  for (let d = 1; d <= horizonDays; d++) {
    const date = addDays(today, d);
    cents += (byDay.get(date) ?? 0) - perDay;
    days.push({ date, cents });
  }
  const lowest = days.reduce((low, day) => (day.cents < low.cents ? day : low));
  return { days, lowest, events, everydayPerDayCents: perDay, everydayTotalCents: perDay * horizonDays };
}

export interface EverydaySpending {
  /** The accounts' averages added up. */
  perDayCents: number;
  /** The most days any account's average is over. */
  days: number;
  /** Each account averaged, and the days (inclusive) its average is over. */
  accounts: { accountId: string; perDayCents: number; from: string; to: string; days: number }[];
}

/** Fewer days of history than this in an account, and there's no average to go by. */
export const MIN_EVERYDAY_DAYS = 28;

/**
 * The household's everyday spending a day: needs and wants, refunds taken off, each account's averaged over
 * its own imports, and the averages added up. An account's are the 90 days up to the latest day it has rows
 * for (not today, so imports a few weeks behind, like a monthly statement, don't read as weeks of no
 * spending), or from its first row loaded when there's less. An account with under MIN_EVERYDAY_DAYS of
 * that, or nothing in the 90 days up to the latest day any account has (a card closed months ago), is
 * left out. `loaded` is every row loaded, of every category and owner, for how far each account's imports
 * go; `parts` are householdTransactions' parts: personal, in CAD, split rows as their parts. Rows of the
 * merchants in `recurringKeys` (the personal charges the forecast counts already, and the ones that look
 * cancelled) and linked transfers are left out, and so are accounts outside `accountIds`. Null when no
 * account is averaged.
 *
 * Shared costs (group-money.ts) count as the bank has them: what the user covered of others' shares, less what
 * was paid back to them (or plus what they paid back), all on SHARED_OTHERS_ID. Only their own share is their
 * spending, but the rest leaves the account until it's paid back. A payback that comes monthly (in
 * `depositKeys`) is a deposit the forecast counts already.
 */
export function everydaySpending(input: {
  parts: Transaction[];
  loaded: Pick<Transaction, 'accountId' | 'date'>[];
  categories: Pick<Category, 'id' | 'group'>[];
  accountIds: Set<string>;
  recurringKeys: Set<string>;
  /** The personal deposits the forecast counts already (recurringKeysToSkip, 'in'): a payback that comes monthly. */
  depositKeys?: Set<string>;
  today: string;
}): EverydaySpending | null {
  const spans = new Map<string, { from: string; to: string }>();
  for (const t of input.loaded) {
    if (!input.accountIds.has(t.accountId) || t.date > input.today) continue;
    const span = spans.get(t.accountId);
    if (!span) spans.set(t.accountId, { from: t.date, to: t.date });
    else if (t.date < span.from) span.from = t.date;
    else if (t.date > span.to) span.to = t.date;
  }
  const latest = [...spans.values()].reduce<string | null>((l, s) => (l === null || s.to > l ? s.to : l), null);
  if (latest === null) return null;
  const windows = new Map<string, { from: string; to: string; days: number }>();
  for (const [accountId, span] of spans) {
    if (span.to < addDays(latest, -89)) continue;
    const earliest = addDays(span.to, -89);
    const from = span.from > earliest ? span.from : earliest;
    const days = daysBetween(from, span.to) + 1;
    if (days >= MIN_EVERYDAY_DAYS) windows.set(accountId, { from, to: span.to, days });
  }
  if (!windows.size) return null;

  const groups = new Map(input.categories.map((c) => [c.id, c.group]));
  const spent = new Map<string, number>();
  for (const t of input.parts) {
    const window = windows.get(t.accountId);
    if (!window || t.date < window.from || t.date > window.to || t.transferId) continue;
    const group = t.categoryId ? groups.get(t.categoryId) : undefined;
    const shared = t.categoryId === SHARED_OTHERS_ID;
    if (group !== 'needs' && group !== 'wants' && !shared) continue;
    const key = merchantKey(t.description);
    if (input.recurringKeys.has(key) || (shared && input.depositKeys?.has(key))) continue;
    spent.set(t.accountId, (spent.get(t.accountId) ?? 0) - t.amountCents);
  }
  // A refund can land on another card than the purchase: only the total is kept from going below zero.
  const accounts = [...windows].map(([accountId, w]) => ({ accountId, perDayCents: Math.round((spent.get(accountId) ?? 0) / w.days), ...w }));
  return {
    perDayCents: Math.max(accounts.reduce((s, a) => s + a.perDayCents, 0), 0),
    days: Math.max(...accounts.map((a) => a.days)),
    accounts,
  };
}

/**
 * The merchants everydaySpending leaves out: personal charges counted already, or looking cancelled (they've stopped).
 * With 'in', the personal deposits the same way, for its depositKeys.
 */
export function recurringKeysToSkip(items: Pick<RecurringItem, 'key' | 'owner' | 'direction' | 'dismissed'>[], direction: 'out' | 'in' = 'out'): Set<string> {
  return new Set(items.filter((r) => r.owner === null && r.direction === direction && !r.dismissed).map((r) => r.key));
}
