import { businessOf } from '@/lib/business';
import { linkCategory, MAX_TRANSFER_DAYS, otherSide, type TransferPair } from '@/lib/transfers';
import type { Account, Business, Category, Transaction } from '@/lib/types';

import type { FinanceStore } from './store';

/** The other sides this app creates (otherSide) have IDs starting with this. */
export const isCreatedSide = (id: string) => id.startsWith('xfer-');

/**
 * How a link is written. `shared`: the businesses live in spaces of their own (layout 2), so each side also says whose
 * the other is (transferOwner), as a member of a business may not see the owner's side. Moving an account there goes
 * through the moveAccount function, which keeps it right. In legacy mode an account's owner is changed in place,
 * which would leave it stale, so it isn't written: the other side is looked up, as before.
 */
export interface LinkOptions {
  shared?: boolean;
}

/** transferOwner for each side, when it's written. */
const owners = (shared: boolean | undefined, ownerOfOther: string | null) => (shared ? { transferOwner: ownerOfOther } : {});

/**
 * Link two transactions as the two sides of one transfer, and file each in a transfer category. Between
 * the user and their business, the personal side is pay from the business or money put into it (linkCategory).
 */
export async function linkPair(
  store: FinanceStore,
  pair: TransferPair,
  accountsById: Map<string, Account>,
  categories: Category[],
  businesses: Pick<Business, 'id'>[],
  { shared }: LinkOptions = {}
) {
  const outAccount = accountsById.get(pair.out.accountId);
  const inAccount = accountsById.get(pair.in.accountId);
  const outOwner = businessOf(pair.out, accountsById, businesses);
  const inOwner = businessOf(pair.in, accountsById, businesses);
  await Promise.all([
    store.updateTransaction(pair.out.id, {
      transferId: pair.in.id,
      categoryId: linkCategory(pair.out, outAccount, inAccount, categories, { own: outOwner, other: inOwner }),
      categoryBeforeTransfer: pair.out.categoryId,
      ...owners(shared, inOwner),
    }),
    store.updateTransaction(pair.in.id, {
      transferId: pair.out.id,
      categoryId: linkCategory(pair.in, inAccount, outAccount, categories, { own: inOwner, other: outOwner }),
      categoryBeforeTransfer: pair.in.categoryId,
      ...owners(shared, outOwner),
    }),
  ]);
}

/** Never suggest these as transfers again. */
export async function markNotTransfer(store: FinanceStore, transactions: Transaction[]) {
  await Promise.all(transactions.map((t) => store.updateTransaction(t.id, { notTransfer: true })));
}

/** Never suggest these two as a pair again. Each can still pair with another transaction. */
export async function markNotPair(store: FinanceStore, pair: TransferPair) {
  await Promise.all([
    store.updateTransaction(pair.out.id, { notTransferWith: [...(pair.out.notTransferWith ?? []), pair.in.id] }),
    store.updateTransaction(pair.in.id, { notTransferWith: [...(pair.in.notTransferWith ?? []), pair.out.id] }),
  ]);
}

/**
 * File a transfer whose other side isn't tracked here the way linking would (outside a savings account,
 * a savings category stays), and stop listing it for review.
 */
export async function markOneSided(store: FinanceStore, t: Transaction, accountsById: Map<string, Account>, categories: Category[]) {
  await store.updateTransaction(t.id, { categoryId: linkCategory(t, accountsById.get(t.accountId), undefined, categories), noOtherSide: true });
}

/**
 * Add the other side of a one-sided transfer to `target` (an account with no statement of its own, like
 * Neo Savings) and link the two. Adding needs the server, as imports do.
 */
export async function addOtherSide(
  store: FinanceStore,
  t: Transaction,
  target: Account,
  accountsById: Map<string, Account>,
  categories: Category[],
  businesses: Pick<Business, 'id'>[],
  { shared }: LinkOptions = {}
) {
  const own = accountsById.get(t.accountId);
  const sides = { own: businessOf(t, accountsById, businesses), other: businessOf({ accountId: target.id }, accountsById, businesses) };
  // The new side starts from the original's category, so a savings one carries over when the new side is
  // the one outside the savings account (a TFSA statement's deposit gets a chequing side counted as saved).
  const side = otherSide(t, target, own?.name ?? 'another account', 'transfer');
  side.categoryId = linkCategory({ ...side, categoryId: t.categoryId, createdAt: 0 }, target, own, categories, { own: sides.other, other: sides.own });
  await store.addTransactions([{ ...side, ...owners(shared, sides.own) }]);
  await store.updateTransaction(t.id, {
    transferId: side.id,
    categoryId: linkCategory(t, own, target, categories, sides),
    categoryBeforeTransfer: t.categoryId,
    ...owners(shared, sides.other),
  });
}

/** The dates a linked side's other side can be on: linked pairs post at most MAX_TRANSFER_DAYS apart. */
function datesAround(date: string): string[] {
  return Array.from({ length: 2 * MAX_TRANSFER_DAYS + 1 }, (_, i) => new Date(Date.parse(`${date}T00:00:00Z`) + (i - MAX_TRANSFER_DAYS) * 86_400_000).toISOString().slice(0, 10));
}

/**
 * Undo a link, before deleting a side or when the user unlinks it. Both sides are freed, never deleted: a
 * side this app created may since stand in for a statement's row (that import skipped the row as its twin),
 * so it stays as a row of its own. Each side gets back the category it had before the link if it's still
 * filed as a transfer, or as pay from a business, as linking files it (a category the user chose since stays). A created side had none before, so it keeps
 * its transfer category and stays out of the budget, which counts the money once, through the original's
 * category. Reading the other side needs the server, as imports do.
 */
export async function unlink(store: FinanceStore, t: Transaction, categories: Category[]) {
  const otherId = t.transferId;
  if (!otherId) return;
  // Not found if its date was edited since: it's freed all the same, keeping its category.
  const other = (await store.getTransactionsOn(datesAround(t.date))).find((o) => o.id === otherId);
  const filedByLink = new Set([...categories.filter((c) => c.group === 'transfer').map((c) => c.id), 'owner-draw']);
  const free = (id: string, row: Transaction | undefined) => {
    const before = row?.categoryBeforeTransfer;
    const restore = before !== undefined && !!row?.categoryId && filedByLink.has(row.categoryId);
    // A side that said whose the other was says it no more (null, as a patch can't remove a field; unlinked, it's unread).
    const owner = row?.transferOwner !== undefined ? { transferOwner: null } : {};
    return store.updateTransaction(id, restore ? { transferId: null, categoryId: before, ...owner } : { transferId: null, ...owner });
  };
  await Promise.all([free(t.id, t), free(otherId, other)]);
}
