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
 * balanceUpdatedAt for a save from the account editor: `now` when the balance changed, or was typed for a
 * new account; otherwise what it was. A rename isn't entering a balance, and anchorPatch reads it as one.
 */
export function editedBalanceUpdatedAt(
  account: Pick<Account, 'balanceCents' | 'balanceUpdatedAt'> | null,
  balanceCents: number,
  typed: boolean,
  now: number
): number | null {
  if (!account) return typed ? now : null;
  return balanceCents === account.balanceCents ? account.balanceUpdatedAt : now;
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
