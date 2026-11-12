import { eTransferName, isOwnName, normalizeDescription } from './categorize';
import { stableHash } from './hash';
import { isSplit } from './splits';
import { MAX_DESCRIPTION_LENGTH, type Account, type AccountType, type Category, type NewTransaction, type Transaction } from './types';

/**
 * Money moving between the user's own accounts: a card payment from chequing, a transfer to savings, an
 * e-Transfer to themselves. Linked transfers sit in the "transfer" group, which the budget leaves out, so
 * they count as neither spending nor income. A savings category on the side outside the savings account
 * stays, so the 50/30/20 split still counts money going to savings as saved, and money coming back as
 * taken out.
 */

/** Two transactions that look like the two sides of one transfer. */
export interface TransferPair {
  out: Transaction;
  in: Transaction;
  /** Days between them. */
  days: number;
}

/** How far apart the two sides can post: a card payment can take a few business days. */
export const MAX_TRANSFER_DAYS = 4;

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;

/** Words banks put on transfers: a pair with them is likelier one than two unrelated equal amounts. */
const TRANSFER_HINT = /\b(TRANSFER|TFR|XFER|PAYMENT|PAIEMENT|VIREMENT)\b/;

/**
 * Suggested pairs among these transactions: equal and opposite amounts in two different accounts, at most
 * MAX_TRANSFER_DAYS apart, neither linked already, split in parts (they're spending, not a transfer) nor
 * marked "not a transfer", and not a pair the user dismissed. Each transaction is in one pair at most: the closest dates win, then descriptions that mention
 * a transfer.
 */
export function findTransferPairs(transactions: Transaction[]): TransferPair[] {
  const open = transactions.filter((t) => t.amountCents !== 0 && !t.transferId && !t.notTransfer && !isSplit(t));
  const ins = new Map<number, Transaction[]>();
  for (const t of open) {
    if (t.amountCents <= 0) continue;
    const list = ins.get(t.amountCents);
    if (list) list.push(t);
    else ins.set(t.amountCents, [t]);
  }
  const candidates: (TransferPair & { hints: number })[] = [];
  for (const out of open) {
    if (out.amountCents > 0) continue;
    for (const inn of ins.get(-out.amountCents) ?? []) {
      if (inn.accountId === out.accountId || out.notTransferWith?.includes(inn.id) || inn.notTransferWith?.includes(out.id)) continue;
      const days = Math.abs(dayNumber(inn.date) - dayNumber(out.date));
      if (days > MAX_TRANSFER_DAYS) continue;
      const hints = [out, inn].filter((t) => TRANSFER_HINT.test(normalizeDescription(t.description))).length;
      candidates.push({ out, in: inn, days, hints });
    }
  }
  candidates.sort((a, b) => a.days - b.days || b.hints - a.hints || a.out.date.localeCompare(b.out.date) || a.out.id.localeCompare(b.out.id) || a.in.id.localeCompare(b.in.id));
  const used = new Set<string>();
  const pairs: TransferPair[] = [];
  for (const { out, in: inn, days } of candidates) {
    if (used.has(out.id) || used.has(inn.id)) continue;
    used.add(out.id);
    used.add(inn.id);
    pairs.push({ out, in: inn, days });
  }
  return pairs;
}

/** A transfer between two of the user's accounts at one bank, as its statement words it (Neo's "Transfer to Savings"). */
const OWN_ACCOUNT_TRANSFER = /^(?:INTERNET |ONLINE )?(?:TRANSFER|TFR) (?:TO|FROM|FR) (?:SAVINGS|CHEQUING|CHECKING|TFSA|RRSP|FHSA)\b|^INTERNET TRANSFER\b/;

/** Does the description say the money went to or came from one of the user's own accounts? */
export function looksLikeOwnTransfer(description: string, ownNames: string[]): boolean {
  const name = eTransferName(description);
  return name ? isOwnName(name, ownNames) : OWN_ACCOUNT_TRANSFER.test(normalizeDescription(description));
}

/**
 * Transactions that say they're transfers to or from the user's own accounts but have no other side here
 * (it's in an account with no statement, like Neo Savings). Leaves out ones in a transfer category already,
 * linked, split in parts, in a suggested pair, marked as a transfer with no other side here, or marked
 * "not a transfer".
 */
export function findOneSidedTransfers(transactions: Transaction[], pairs: TransferPair[], categories: Category[], ownNames: string[]): Transaction[] {
  const transferIds = new Set(categories.filter((c) => c.group === 'transfer').map((c) => c.id));
  const paired = new Set(pairs.flatMap((p) => [p.out.id, p.in.id]));
  return transactions.filter(
    (t) =>
      t.amountCents !== 0 &&
      !t.transferId &&
      !t.notTransfer &&
      !t.noOtherSide &&
      !isSplit(t) &&
      !paired.has(t.id) &&
      !(t.categoryId && transferIds.has(t.categoryId)) &&
      looksLikeOwnTransfer(t.description, ownNames)
  );
}

/** Accounts that hold savings: money moving inside them, or into them, isn't saved again. */
const SAVINGS_ACCOUNTS = new Set<AccountType>(['savings', 'tfsa', 'rrsp', 'fhsa', 'investment']);

/**
 * The category a side gets when linked: "Credit card payment" when the money goes into a card, otherwise
 * "Transfers between accounts". A transfer category chosen already stays, and so does a savings one on
 * the side outside a savings account, either way: money out was saved, money back in un-saves it. The
 * side in a savings account always gets a transfer category, so the money isn't counted twice.
 *
 * Between the user and their business (`owners`: each side's business ID, null for personal), the personal
 * side is pay drawn from the business ("owner-draw", income, unless an income category was chosen already)
 * or money put into it ("owner-contribution", still the user's money), and a business's side is a transfer.
 */
export function linkCategory(
  t: Transaction,
  own: Pick<Account, 'type'> | undefined,
  other: Pick<Account, 'type'> | undefined,
  categories: Category[],
  owners?: { own: string | null; other: string | null }
): string {
  const current = t.categoryId ? categories.find((c) => c.id === t.categoryId) : undefined;
  const betweenOwners = !!owners && owners.own !== owners.other;
  if (betweenOwners && owners.own === null) {
    if (t.amountCents > 0 && current?.group === 'income') return current.id;
    const wanted = t.amountCents > 0 ? 'owner-draw' : 'owner-contribution';
    if (categories.some((c) => c.id === wanted)) return wanted;
  }
  if (!betweenOwners && current && (current.group === 'transfer' || (current.group === 'savings' && !(own && SAVINGS_ACCOUNTS.has(own.type))))) return current.id;
  const intoCard = (t.amountCents < 0 ? other : own)?.type === 'credit';
  const wanted = intoCard && !betweenOwners ? 'cc-payment' : 'transfer';
  return categories.some((c) => c.id === wanted) ? wanted : (categories.find((c) => c.group === 'transfer')?.id ?? wanted);
}

/**
 * The other side of a one-sided transfer, in `account`: the same day, the opposite amount, linked back.
 * Its ID comes from the original's, so adding it twice can't create two.
 */
export function otherSide(t: Transaction, account: Pick<Account, 'id'>, fromAccountName: string, categoryId: string): NewTransaction {
  return {
    id: `xfer-${stableHash(`${t.id}|${account.id}`)}`,
    accountId: account.id,
    date: t.date,
    amountCents: -t.amountCents || 0,
    description: `Transfer ${t.amountCents < 0 ? 'from' : 'to'} ${fromAccountName}`.slice(0, MAX_DESCRIPTION_LENGTH),
    categoryId,
    notes: '',
    source: 'transfer',
    transferId: t.id,
  };
}
