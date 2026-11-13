import { todayISO } from './dates';
import type { Account, BalanceAnchor } from './types';

const isLiability = (type: Account['type']) => type === 'credit' || type === 'loan';

/**
 * A statement balance as the app stores it. Banks sign balances from the holder's side, so a card
 * owing $500 says -500.00, while the app keeps what's owed as a positive number. "Flip signs" means
 * the bank signs this file the other way round, so it flips the balance too.
 */
export function storedBalanceCents(bankCents: number, type: Account['type'], invertAmounts: boolean): number {
  const signed = invertAmounts ? -bankCents : bankCents;
  return (isLiability(type) ? -signed : signed) || 0;
}

/**
 * balanceCents for a save from the account editor, from the amount typed and its "negative" tick: an
 * overdrawn asset, or a card or loan in credit (storedBalanceCents keeps a credit as negative owed).
 */
export function editedBalanceCents(cents: number, negative: boolean): number {
  return negative ? -cents || 0 : cents; // no -0 for a $0 balance
}

/**
 * balanceUpdatedAt for a save from the account editor: `now` when the balance was typed for a new account.
 * For an existing one, the editor shows the balance now (`shownCents`: the stored one plus the transactions
 * since). Left `touched` false (neither typed in nor its sign flipped), the stored balance is saved as it
 * was and keeps its day, whatever was shown: a rename isn't entering a balance, and anchorPatch reads it as
 * one, and a balance now that's off (rows not imported yet) isn't confirmed by it. Touched, it's `now` when
 * the figure saved isn't both the stored one and the one shown: typing the stored figure back over a
 * balance now that's off counts as entering it, and so does retyping the balance now.
 */
export function editedBalanceUpdatedAt(
  account: Pick<Account, 'balanceCents' | 'balanceUpdatedAt'> | null,
  balanceCents: number,
  typed: boolean,
  now: number,
  touched = true,
  shownCents: number = account?.balanceCents ?? 0,
  asOf?: string
): number | null {
  // A day picked for the balance ("Balance on"): it's entered as of the end of that day, whatever else changed.
  if (asOf && (account || typed)) return balanceAt(asOf, now);
  if (!account) return typed ? now : null;
  if (!touched) return account.balanceUpdatedAt;
  return balanceCents === account.balanceCents && balanceCents === shownCents ? account.balanceUpdatedAt : now;
}

/** balanceCents for a save from the account editor: the stored one when the balance field wasn't touched. */
export function editedBalanceToSave(account: Pick<Account, 'balanceCents'> | null, balanceCents: number, touched: boolean): number {
  return account && !touched ? account.balanceCents : balanceCents;
}

/**
 * balanceUpdatedAt for a balance as of the end of `date` (YYYY-MM-DD): `now` when it's today's, so a balance typed
 * today keeps the moment it was typed; else that day's noon (anchoredAt). computedBalance adds the rows dated after it.
 */
export function balanceAt(date: string, now: number): number {
  return date === todayISO(new Date(now)) ? now : anchoredAt(date);
}

// Noon local time, so "as of" shows the statement's day in any time zone near this one.
function anchoredAt(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, 12).getTime();
}

/**
 * The account fields to save for a statement's balance: always the anchor, unless a later one is stored;
 * and the balance itself only when the statement is from a later day than the balance last entered.
 * A balance saved from the stored anchor wasn't entered, so a statement from its day replaces it too.
 * Null when there's nothing to change.
 */
export function anchorPatch(
  account: Pick<Account, 'balanceAnchor' | 'balanceCents' | 'balanceUpdatedAt'>,
  anchor: BalanceAnchor
): Partial<Pick<Account, 'balanceAnchor' | 'balanceCents' | 'balanceUpdatedAt'>> | null {
  const stored = account.balanceAnchor;
  if (stored && stored.date > anchor.date) return null;
  const fromAnchor = !!stored && account.balanceCents === stored.cents && account.balanceUpdatedAt === anchoredAt(stored.date);
  const enteredOn = account.balanceUpdatedAt == null || fromAnchor ? null : todayISO(new Date(account.balanceUpdatedAt));
  if (enteredOn != null && enteredOn >= anchor.date) return { balanceAnchor: anchor };
  return { balanceAnchor: anchor, balanceCents: anchor.cents, balanceUpdatedAt: anchoredAt(anchor.date) };
}
