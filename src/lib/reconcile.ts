import { addMonths, monthKey, todayISO } from './dates';
import type { Account, Currency, ImportBatch, Transaction } from './types';

/**
 * Balances worked out from transactions: the last known balance (one entered, or a statement's) plus
 * what's happened since. And statements checked against each other: each one's balance, plus the
 * transactions between it and the next, should be the next one's. A gap means a missing or doubled row.
 */

const isLiability = (type: Account['type']) => type === 'credit' || type === 'loan';

/** How a transaction moves the account's stored balance: owed goes up when a card is spent on. */
export function balanceDelta(t: Pick<Transaction, 'amountCents'>, type: Account['type']): number {
  return (isLiability(type) ? -t.amountCents : t.amountCents) || 0;
}

/**
 * The day a row reached the account: a statement's balance covers the rows it prints by when they posted,
 * which can be days after the transaction date (only PDF rows keep both).
 */
const postedOn = (t: Pick<Transaction, 'date' | 'postedDate'>) => t.postedDate ?? t.date;

/** The day a balance was entered: balanceUpdatedAt in local time. */
const enteredOn = (account: Pick<Account, 'balanceUpdatedAt'>) => (account.balanceUpdatedAt == null ? null : todayISO(new Date(account.balanceUpdatedAt)));

export interface ComputedBalance {
  cents: number;
  /** The day the starting balance is from (it includes that day's transactions). */
  from: string;
  /** Transactions added on top of it. */
  since: number;
  /** Where the starting balance came from. */
  basis: 'statement' | 'entered';
}

/**
 * The account's balance now: its stored balance, which is as of the day it was entered or the statement's
 * day, plus the account's transactions posted after that. Null when the balance has no date to start from.
 */
export function computedBalance(
  account: Pick<Account, 'id' | 'type' | 'balanceCents' | 'balanceUpdatedAt' | 'balanceAnchor'>,
  transactions: Pick<Transaction, 'accountId' | 'date' | 'postedDate' | 'amountCents'>[]
): ComputedBalance | null {
  const from = enteredOn(account);
  if (!from) return null;
  let cents = account.balanceCents;
  let since = 0;
  for (const t of transactions) {
    if (t.accountId !== account.id || postedOn(t) <= from) continue;
    cents += balanceDelta(t, account.type);
    since++;
  }
  const anchor = account.balanceAnchor;
  const basis = anchor && anchor.date === from && anchor.cents === account.balanceCents ? 'statement' : 'entered';
  return { cents, from, since, basis };
}

/**
 * The earliest day computed balances need transactions from: a month before the earliest balance or
 * statement day, since a row posted after that day can carry an earlier transaction date.
 */
export function balancesFrom(accounts: Pick<Account, 'balanceUpdatedAt'>[], imports: Pick<ImportBatch, 'statementBalance'>[]): string | null {
  const days = [...accounts.map(enteredOn), ...imports.map((b) => b.statementBalance?.date ?? null)].filter((d): d is string => !!d);
  return days.length ? `${addMonths(monthKey(days.sort()[0]), -1)}-01` : null;
}

/** Two statements in a row that don't agree. */
export interface Mismatch {
  from: string;
  to: string;
  /** The earlier statement's balance plus the transactions between. */
  expectedCents: number;
  /** What the later statement says. */
  statedCents: number;
}

/**
 * Check each statement imported into the account against the one before: its balance plus the account's
 * transactions posted after its day, up to and including the next one's, should be the next one's balance.
 */
export function reconcileStatements(
  account: Pick<Account, 'id' | 'type'>,
  imports: Pick<ImportBatch, 'accountId' | 'statementBalance' | 'createdAt'>[],
  transactions: Pick<Transaction, 'accountId' | 'date' | 'postedDate' | 'amountCents'>[]
): { checked: number; mismatches: Mismatch[] } {
  // One per day, the most recently imported (as the account's balance keeps it): the same statement
  // imported twice (say, once as each format) states the same balance.
  const byDay = new Map<string, { cents: number; createdAt: number }>();
  for (const b of imports) {
    if (b.accountId !== account.id || !b.statementBalance) continue;
    const kept = byDay.get(b.statementBalance.date);
    if (!kept || b.createdAt > kept.createdAt) byDay.set(b.statementBalance.date, { cents: b.statementBalance.cents, createdAt: b.createdAt });
  }
  const statements = [...byDay.entries()].map(([day, b]) => [day, b.cents] as const).sort(([a], [b]) => a.localeCompare(b));
  const rows = transactions.filter((t) => t.accountId === account.id);
  const mismatches: Mismatch[] = [];
  for (let i = 1; i < statements.length; i++) {
    const [from, start] = statements[i - 1];
    const [to, stated] = statements[i];
    const expected = rows.filter((t) => postedOn(t) > from && postedOn(t) <= to).reduce((sum, t) => sum + balanceDelta(t, account.type), start);
    if (expected !== stated) mismatches.push({ from, to, expectedCents: expected, statedCents: stated });
  }
  return { checked: Math.max(statements.length - 1, 0), mismatches };
}

/** What the Accounts tab shows for an account: its balance now and how its statements reconcile. */
export interface AccountBalanceInfo {
  now: ComputedBalance | null;
  statements: { checked: number; mismatches: Mismatch[] };
}

/** Net worth per currency: what's in assets less what's owed, from each account's balance now. */
export function netWorth(accounts: Pick<Account, 'id' | 'type' | 'currency' | 'balanceCents'>[], now: Map<string, number>): { currency: Currency; assets: number; debts: number }[] {
  const byCurrency = new Map<Currency, { currency: Currency; assets: number; debts: number }>();
  for (const a of accounts) {
    const t = byCurrency.get(a.currency) ?? { currency: a.currency, assets: 0, debts: 0 };
    const cents = now.get(a.id) ?? a.balanceCents;
    if (isLiability(a.type)) t.debts += cents;
    else t.assets += cents;
    byCurrency.set(a.currency, t);
  }
  return [...byCurrency.values()];
}
