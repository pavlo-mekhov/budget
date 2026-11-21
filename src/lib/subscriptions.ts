import { businessOf } from './business';
import { addDays, addMonths, daysBetween, daysInMonth, monthKey } from './dates';
import { SHARED_OTHERS_ID } from './group-money';
import { rowCurrency } from './mirrors';
import { detectRecurring, type RecurringCharge } from './recurring';
import { expandSplits, isSplit } from './splits';
import { MAX_DISMISSED_RECURRING, type Account, type Business, type Category, type Transaction } from './types';

/**
 * Subscriptions and bills, and money that comes in monthly, for the Plan tab: what each costs a month and a
 * year, when it last posted and when it's next expected, whether its price changed, and whether it looks
 * cancelled. Personal and business money alike (each item is one owner's), in CAD accounts only: there's no
 * FX conversion yet. Found by detectRecurring, so only a monthly rhythm: a yearly renewal or pay every two
 * weeks isn't found.
 */

/** Days past its expected date with no charge before an item looks cancelled (or, for money in, stopped). */
export const LOOKS_CANCELLED_DAYS = 45;

/** A change smaller than this is the same price: 2% of it, and at least 50 cents (rounding, a currency's cents). */
export const priceTolerance = (cents: number) => Math.max(Math.round(Math.abs(cents) * 0.02), 50);

export interface PriceChange {
  fromCents: number;
  toCents: number;
  /** The first charge at the new price. */
  since: string;
}

export interface RecurringItem extends RecurringCharge {
  /** `${owner ?? 'personal'}|${key}`: one merchant can be a personal bill and a business's. */
  id: string;
  direction: 'out' | 'in';
  /** The business whose money it is, or null: personal. */
  owner: string | null;
  /** The account of the latest charge. */
  accountId: string;
  /** A month of it: the new price after a price change, else the typical amount; twice that when it posts twice a month. */
  monthlyCents: number;
  /** monthlyCents × 12. */
  yearlyCents: number;
  /** When the next one is expected, after lastDate. Can be on or before today when it's late. */
  nextDate: string;
  priceChange: PriceChange | null;
  /** No charge for over LOOKS_CANCELLED_DAYS past nextDate, going by the account's latest imported day. */
  looksCancelled: boolean;
  /** The user said it isn't recurring (Profile.dismissedRecurring). */
  dismissed: boolean;
}

/** Whether the forecast and the totals count it: not dismissed, and not looking cancelled. */
export const isCounted = (r: Pick<RecurringItem, 'dismissed' | 'looksCancelled'>) => !r.dismissed && !r.looksCancelled;

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
};

/** `day` in `month`, or its last day when the month is shorter. */
export const dayIn = (month: string, day: number) => `${month}-${String(Math.min(day, daysInMonth(month))).padStart(2, '0')}`;

/**
 * The next time a monthly charge on `dayOfMonth` is expected after one on `lastDate`: that day in the same
 * month or a later one, at least 15 days on. So a charge usually on the 30th that posted on the 1st is
 * next expected on the 30th, not a month later, and one usually on the 1st that posted early on the 30th
 * is next expected on the 1st after next.
 */
export function nextExpectedDate(lastDate: string, dayOfMonth: number): string {
  let month = monthKey(lastDate);
  for (;;) {
    const date = dayIn(month, dayOfMonth);
    if (daysBetween(lastDate, date) >= 15) return date;
    month = addMonths(month, 1);
  }
}

/**
 * A new price: the latest charges are the same amount, at least two before were steady at another (all
 * within priceTolerance of each other), and the two differ by more than it. A bill whose amount varies
 * anyway (hydro, gas) has no steady price before, so it isn't flagged, and one earlier charge alone can't
 * show a price was steady.
 */
export function priceChange(charges: Pick<RecurringCharge['charges'][number], 'date' | 'amountCents'>[]): PriceChange | null {
  if (charges.length < 2) return null;
  const latest = charges[charges.length - 1].amountCents;
  let start = charges.length - 1;
  while (start > 0 && Math.abs(charges[start - 1].amountCents - latest) <= priceTolerance(latest)) start--;
  const before = charges.slice(0, start).map((c) => c.amountCents);
  if (before.length < 2) return null;
  const old = median(before);
  if (before.some((a) => Math.abs(a - old) > priceTolerance(old))) return null;
  if (Math.abs(latest - old) <= priceTolerance(old)) return null;
  return { fromCents: old, toCents: latest, since: charges[start].date };
}

/** Charges: spending, savings put away, and a business's expenses. Not transfers, income or a business's sales. */
export const isChargeCategory = (c: Pick<Category, 'group' | 't2125'>) =>
  c.group === 'needs' || c.group === 'wants' || c.group === 'savings' || (c.group === 'business' && c.t2125?.kind !== 'income');

/**
 * Money in: income, and a business's sales. Not pay drawn from the user's own business, which is money moving
 * between their own accounts.
 */
export const isIncomeCategory = (c: Pick<Category, 'id' | 'group' | 't2125'>) =>
  (c.group === 'income' && c.id !== 'owner-draw') || (c.group === 'business' && c.t2125?.kind === 'income');

/**
 * Each row in a CAD account as each owner's share of it on categories `accept` takes: a bill split with
 * the business is a personal charge and a business one, each on the row's ID, with businessId set to its
 * owner. Rows with no such category, or none at all, are left out.
 *
 * A linked transfer is money between the user's own accounts: it's left out when both sides are in
 * `cashAccountIds` (a card payment, a move to savings), as it changes nothing there, and when this side
 * isn't. One from there to an account outside it (a mortgage or loan payment, a TFSA contribution), or in
 * from one (from a USD or investment account), or whose other side isn't loaded, is kept whatever its
 * category, as money out or in, named for its category unless that's a transfer one: "Transfer" says
 * nothing, and the bank's words for it can be the same for different accounts. One marked as having no
 * other side here (noOtherSide: to or from an account not tracked, like Neo Savings) is kept the same way.
 */
export function ownedRows<T extends Transaction>(
  transactions: T[],
  categoriesById: Map<string, Category>,
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  businesses: Pick<Business, 'id'>[],
  accept: (category: Category) => boolean,
  cashAccountIds: Set<string>
): T[] {
  const byId = new Map(transactions.map((t) => [t.id, t]));
  const result: T[] = [];
  for (const t of transactions) {
    if (rowCurrency(t, accountsById) !== 'CAD') continue;
    if (t.transferId || t.noOtherSide) {
      const other = t.transferId ? byId.get(t.transferId) : undefined;
      if (!cashAccountIds.has(t.accountId) || (other && cashAccountIds.has(other.accountId))) continue;
      const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
      const description = category && category.group !== 'transfer' ? category.name : t.description;
      result.push({ ...t, description, businessId: businessOf(t, accountsById, businesses), splits: undefined });
      continue;
    }
    const byOwner = new Map<string | null, T[]>();
    for (const p of expandSplits([t])) {
      const category = p.categoryId ? categoriesById.get(p.categoryId) : undefined;
      // Others' share of a shared cost the user paid (group-money.ts costFiling) is a transfer, but it left the
      // account all the same, as a whole row of it does (noOtherSide, above): it stays with the user's own share, and
      // the paybacks for it are money in.
      const othersShare = p.categoryId === SHARED_OTHERS_ID && isSplit(t);
      if (!othersShare && (!category || !accept(category))) continue;
      const owner = businessOf(p, accountsById, businesses);
      const list = byOwner.get(owner);
      if (list) list.push(p);
      else byOwner.set(owner, [p]);
    }
    for (const [owner, parts] of byOwner) {
      const own = parts.filter((p) => p.categoryId !== SHARED_OTHERS_ID);
      const largest = (own.length ? own : parts).reduce((a, b) => (Math.abs(b.amountCents) > Math.abs(a.amountCents) ? b : a));
      result.push({ ...t, amountCents: parts.reduce((s, p) => s + p.amountCents, 0), categoryId: largest.categoryId, businessId: owner, splits: undefined });
    }
  }
  return result;
}

/** How far back the Plan tab looks for the transfers ownedRows leaves out (unlinkedTransfers). */
export const UNLINKED_TRANSFER_DAYS = 90;

export interface UnlinkedTransfers {
  count: number;
  /** Money out of the accounts, as a positive amount, and money into them. */
  outCents: number;
  inCents: number;
  /** The latest one's date, to review them from; null when there are none. */
  latestDate: string | null;
}

/**
 * The rows ownedRows leaves out for being in a transfer category with no other side: neither linked to it
 * (transferId) nor marked as having none here (noOtherSide). Without the other side the forecast can't tell
 * a card payment, which changes nothing, from a payment into a loan or a TFSA, which is money out, so it
 * counts neither, even monthly. The ones in `accountIds` (the forecast's accounts), dated in the
 * UNLINKED_TRANSFER_DAYS up to `today`. Split rows aren't counted: they can't be linked.
 */
export function unlinkedTransfers(
  transactions: Pick<Transaction, 'accountId' | 'date' | 'amountCents' | 'categoryId' | 'transferId' | 'noOtherSide' | 'splits'>[],
  categories: Pick<Category, 'id' | 'group'>[],
  accountIds: Set<string>,
  today: string
): UnlinkedTransfers {
  const transferIds = new Set(categories.filter((c) => c.group === 'transfer').map((c) => c.id));
  const from = addDays(today, -(UNLINKED_TRANSFER_DAYS - 1));
  const found: UnlinkedTransfers = { count: 0, outCents: 0, inCents: 0, latestDate: null };
  for (const t of transactions) {
    if (!accountIds.has(t.accountId) || t.date < from || t.date > today) continue;
    if (t.transferId || t.noOtherSide || isSplit(t) || t.amountCents === 0 || !t.categoryId || !transferIds.has(t.categoryId)) continue;
    found.count++;
    if (t.amountCents < 0) found.outCents -= t.amountCents;
    else found.inCents += t.amountCents;
    if (!found.latestDate || t.date > found.latestDate) found.latestDate = t.date;
  }
  return found;
}

/**
 * The latest day each account has rows for, up to `today`: how far its imports go. A charge that's "missing"
 * after it may just not be imported yet.
 */
export function importedThrough(transactions: Pick<Transaction, 'accountId' | 'date'>[], today: string): Map<string, string> {
  const latest = new Map<string, string>();
  for (const t of transactions) {
    if (t.date > today) continue;
    const kept = latest.get(t.accountId);
    if (!kept || t.date > kept) latest.set(t.accountId, t.date);
  }
  return latest;
}

/**
 * The monthly charges (direction 'out') or deposits ('in') in these transactions, each owner's apart, biggest
 * first. `transactions` should be every row loaded, of every category: the ones that aren't charges or
 * deposits still show how far each account's imports go (importedThrough), which decides looksCancelled,
 * and where a linked transfer's other side is. `cashAccountIds` are the accounts whose money the forecast
 * counts: a regular transfer out of them is a charge, and one into them a deposit (ownedRows).
 */
export function findRecurring(input: {
  transactions: Transaction[];
  categories: Category[];
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>;
  businesses: Pick<Business, 'id'>[];
  cashAccountIds: Set<string>;
  direction: 'out' | 'in';
  dismissed?: string[];
  today: string;
}): RecurringItem[] {
  const { direction, today } = input;
  const categoriesById = new Map(input.categories.map((c) => [c.id, c]));
  const accept = direction === 'out' ? isChargeCategory : isIncomeCategory;
  const rows = ownedRows(input.transactions, categoriesById, input.accountsById, input.businesses, accept, input.cashAccountIds);
  const through = importedThrough(input.transactions, today);
  const dismissed = new Set(input.dismissed ?? []);
  const byOwner = new Map<string | null, Transaction[]>();
  for (const t of rows) {
    const list = byOwner.get(t.businessId ?? null);
    if (list) list.push(t);
    else byOwner.set(t.businessId ?? null, [t]);
  }

  const items: RecurringItem[] = [];
  for (const [owner, ownerRows] of byOwner) {
    for (const r of detectRecurring(ownerRows, direction)) {
      const change = priceChange(r.charges);
      const perMonth = Math.max(1, Math.round(r.charges.length / r.months.length));
      const monthlyCents = (change ? change.toCents : r.amountCents) * perMonth;
      const nextDate = nextExpectedDate(r.lastDate, r.dayOfMonth);
      // How far the imports go, in any account it was charged to (a card replaced keeps the merchant).
      const asOf = r.charges.map((c) => through.get(c.accountId) ?? r.lastDate).sort().pop()!;
      items.push({
        ...r,
        id: `${owner ?? 'personal'}|${r.key}`,
        direction,
        owner,
        accountId: r.charges[r.charges.length - 1].accountId,
        monthlyCents,
        yearlyCents: monthlyCents * 12,
        nextDate,
        priceChange: change,
        looksCancelled: daysBetween(nextDate, asOf) > LOOKS_CANCELLED_DAYS,
        dismissed: dismissed.has(r.key),
      });
    }
  }
  return items.sort((a, b) => b.monthlyCents - a.monthlyCents || a.id.localeCompare(b.id));
}

export interface RecurringTotals {
  /** A month of what's counted (isCounted): personal, all the businesses', and both. */
  monthly: { personalCents: number; businessCents: number; totalCents: number };
  /** The same × 12. */
  yearly: { personalCents: number; businessCents: number; totalCents: number };
  /** A month of each business's, for the businesses with any. */
  byBusiness: { businessId: string; monthlyCents: number }[];
}

export function recurringTotals(items: RecurringItem[]): RecurringTotals {
  const counted = items.filter(isCounted);
  const personalCents = counted.filter((r) => r.owner === null).reduce((s, r) => s + r.monthlyCents, 0);
  const byBusiness = new Map<string, number>();
  for (const r of counted) if (r.owner !== null) byBusiness.set(r.owner, (byBusiness.get(r.owner) ?? 0) + r.monthlyCents);
  const businessCents = [...byBusiness.values()].reduce((s, c) => s + c, 0);
  return {
    monthly: { personalCents, businessCents, totalCents: personalCents + businessCents },
    yearly: { personalCents: personalCents * 12, businessCents: businessCents * 12, totalCents: (personalCents + businessCents) * 12 },
    byBusiness: [...byBusiness].map(([businessId, monthlyCents]) => ({ businessId, monthlyCents })),
  };
}

/**
 * Profile.dismissedRecurring with `key` dismissed or brought back. Over MAX_DISMISSED_RECURRING (which
 * firestore.rules enforces), the earliest dismissed are dropped and show again.
 */
export function withDismissed(list: string[] | undefined, key: string, dismissed: boolean): string[] {
  const rest = (list ?? []).filter((k) => k !== key);
  return dismissed ? [...rest, key].slice(-MAX_DISMISSED_RECURRING) : rest;
}
