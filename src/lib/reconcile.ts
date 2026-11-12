import { todayISO } from './dates';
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

/** The day a balance was entered: balanceUpdatedAt in local time. computedBalance needs the rows from it on. */
export const enteredOn = (account: Pick<Account, 'balanceUpdatedAt'>) => (account.balanceUpdatedAt == null ? null : todayISO(new Date(account.balanceUpdatedAt)));

export interface ComputedBalance {
  cents: number;
  /** The day the starting balance is from (it includes that day's transactions). */
  from: string;
  /** Transactions added on top of it. */
  since: number;
  /** Where the starting balance came from. */
  basis: 'statement' | 'entered';
}

/** A transaction as balances read it. createdAt is missing on rows saved before it was kept. */
type BalanceRow = Pick<Transaction, 'accountId' | 'date' | 'amountCents'> & { createdAt?: number };

/**
 * Whether a row dated on a statement's day was added after that statement was imported, so isn't in its
 * balance: an OFX balance is as of the moment the file was downloaded, and a row that posts later that day
 * comes in with the next file, dated the earlier balance's day. The statement's own rows were added at the
 * same moment as it (addTransactions gives both the same createdAt). A row without createdAt counts as in it.
 */
const addedAfter = (t: BalanceRow, importedAt: number) => t.createdAt != null && t.createdAt > importedAt;

/** Whether a statement's balance includes the row: one dated before its day, or on it and not added after it. */
const inStatement = (t: BalanceRow, s: { date: string; createdAt: number }) => t.date < s.date || (t.date === s.date && !addedAfter(t, s.createdAt));

/**
 * The account's balance now: its stored balance, which is as of the day it was entered or the statement's
 * day, plus the account's transactions dated after that. Null when the balance has no date to start from.
 * When the balance is a statement's, the rows on its day added after it was imported are added too (see
 * addedAfter); a typed balance is taken to include all of its day's rows.
 * A PDF statement's day is the latest transaction date it prints (statementBalanceDate), so this assumes
 * the rows after it are the ones dated after it: Neo seems to put rows on a statement by transaction date
 * (a row bought on the period's last day and posted the next is on it). To check against real statements.
 */
export function computedBalance(
  account: Pick<Account, 'id' | 'type' | 'balanceCents' | 'balanceUpdatedAt' | 'balanceAnchor'>,
  transactions: BalanceRow[],
  imports: Pick<ImportBatch, 'accountId' | 'statementBalance' | 'createdAt'>[] = []
): ComputedBalance | null {
  const from = enteredOn(account);
  if (!from) return null;
  const anchor = account.balanceAnchor;
  const basis = anchor && anchor.date === from && anchor.cents === account.balanceCents ? 'statement' : 'entered';
  // When the statement balance was imported: by the newest import stating it. A typed balance (or one whose
  // import isn't found) includes every row on its day.
  let importedAt = Infinity;
  if (basis === 'statement') {
    const stating = imports.filter((b) => b.accountId === account.id && b.statementBalance?.date === from && b.statementBalance.cents === account.balanceCents);
    if (stating.length) importedAt = Math.max(...stating.map((b) => b.createdAt));
  }
  let cents = account.balanceCents;
  let since = 0;
  for (const t of transactions) {
    if (t.accountId !== account.id || inStatement(t, { date: from, createdAt: importedAt })) continue;
    cents += balanceDelta(t, account.type);
    since++;
  }
  return { cents, from, since, basis };
}

/**
 * The earliest day computed balances need transactions from: the earliest of the accounts' balance days, and of
 * the statement days reconcileStatements checks from (those on or after `since`; all of them without it).
 */
export function balancesFrom(accounts: Pick<Account, 'balanceUpdatedAt'>[], imports: Pick<ImportBatch, 'statementBalance'>[], since?: string): string | null {
  const statements = imports.map((b) => b.statementBalance?.date ?? null).filter((d) => d && (!since || d >= since));
  const days = [...accounts.map(enteredOn), ...statements].filter((d): d is string => !!d);
  return days.length ? days.sort()[0] : null;
}

/** Two statements in a row that don't agree. */
export interface Mismatch {
  from: string;
  to: string;
  /** The earlier statement's balance plus the transactions between (or alone, against an opening balance). */
  expectedCents: number;
  /** What the later statement says: its balance, or its opening balance. */
  statedCents: number;
}

/**
 * Check each statement imported into the account against the one before. Two PDF statements in a row: the
 * later one's opening balance should be the earlier one's closing balance, which holds however the bank
 * splits the rows between them. Otherwise (OFX): the earlier balance plus the account's transactions dated
 * after its day, up to and including the later one's, should be the later one's balance. Rows dated on
 * either statement's own day go by when they were added (see addedAfter): on the earlier one's day, the
 * ones added after it was imported count; on the later one's, the ones added by the time it was.
 *
 * With `since`, only the pairs whose earlier statement is on or after it are checked (the transactions loaded
 * start there); `older` counts the pairs left out.
 */
export function reconcileStatements(
  account: Pick<Account, 'id' | 'type'>,
  imports: Pick<ImportBatch, 'accountId' | 'statementBalance' | 'createdAt'>[],
  transactions: BalanceRow[],
  since?: string
): StatementCheck {
  // One per day, the most recently imported (as the account's balance keeps it): the same statement
  // imported twice (say, once as each format) states the same balance.
  const byDay = new Map<string, NonNullable<ImportBatch['statementBalance']> & { createdAt: number }>();
  for (const b of imports) {
    if (b.accountId !== account.id || !b.statementBalance) continue;
    const kept = byDay.get(b.statementBalance.date);
    if (!kept || b.createdAt > kept.createdAt) byDay.set(b.statementBalance.date, { ...b.statementBalance, createdAt: b.createdAt });
  }
  const statements = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
  const rows = transactions.filter((t) => t.accountId === account.id);
  const mismatches: Mismatch[] = [];
  let older = 0;
  for (let i = 1; i < statements.length; i++) {
    const earlier = statements[i - 1];
    if (since && earlier.date < since) {
      older++;
      continue;
    }
    const later = statements[i];
    const [expected, stated] =
      earlier.openingCents != null && later.openingCents != null
        ? [earlier.cents, later.openingCents]
        : [rows.filter((t) => inStatement(t, later) && !inStatement(t, earlier)).reduce((sum, t) => sum + balanceDelta(t, account.type), earlier.cents), later.cents];
    if (expected !== stated) mismatches.push({ from: earlier.date, to: later.date, expectedCents: expected, statedCents: stated });
  }
  return { checked: Math.max(statements.length - 1, 0) - older, mismatches, older };
}

/** How an account's statements reconcile: the pairs checked, those that don't agree, and those left unchecked. */
export interface StatementCheck {
  checked: number;
  mismatches: Mismatch[];
  older: number;
}

/** What the Accounts tab shows for an account: its balance now and how its statements reconcile. */
export interface AccountBalanceInfo {
  now: ComputedBalance | null;
  statements: StatementCheck;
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
