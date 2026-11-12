import { businessOf } from '@/lib/business';
import { freeDanglingLinks, freedSide, linkCategory, otherSide, partnerIdsOutside, type TransferPair } from '@/lib/transfers';
import { MAX_NOT_TRANSFER_WITH, type Account, type Business, type Category, type Transaction } from '@/lib/types';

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
 * One write: a side linked without the other would never be suggested again, nor show as linked.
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
  await store.updateTransactions([
    {
      id: pair.out.id,
      patch: {
        transferId: pair.in.id,
        categoryId: linkCategory(pair.out, outAccount, inAccount, categories, { own: outOwner, other: inOwner }),
        categoryBeforeTransfer: pair.out.categoryId,
        ...owners(shared, inOwner),
      },
    },
    {
      id: pair.in.id,
      patch: {
        transferId: pair.out.id,
        categoryId: linkCategory(pair.in, inAccount, outAccount, categories, { own: inOwner, other: outOwner }),
        categoryBeforeTransfer: pair.in.categoryId,
        ...owners(shared, outOwner),
      },
    },
  ]);
}

/** Never suggest these as transfers again. */
export async function markNotTransfer(store: FinanceStore, transactions: Transaction[]) {
  await store.updateTransactions(transactions.map((t) => ({ id: t.id, patch: { notTransfer: true } })));
}

/**
 * Never suggest these two as a pair again. Each can still pair with another transaction. In one write, as linkPair.
 * Past MAX_NOT_TRANSFER_WITH (which firestore.rules enforces) the oldest is dropped: it may be suggested again.
 */
export async function markNotPair(store: FinanceStore, pair: TransferPair) {
  await store.updateTransactions([
    { id: pair.out.id, patch: { notTransferWith: notPairedWith(pair.out, pair.in.id) } },
    { id: pair.in.id, patch: { notTransferWith: notPairedWith(pair.in, pair.out.id) } },
  ]);
}

/** A transaction's notTransferWith with `id` added, at most MAX_NOT_TRANSFER_WITH of them. */
export function notPairedWith(t: Pick<Transaction, 'notTransferWith'>, id: string): string[] {
  return [...(t.notTransferWith ?? []).filter((other) => other !== id), id].slice(-MAX_NOT_TRANSFER_WITH);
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
 * Neo Savings) and link the two, in one write. Adding needs the server, as imports do.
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
  await store.addTransferSide(
    { ...side, ...owners(shared, sides.own) },
    { id: t.id, patch: { transferId: side.id, categoryId: linkCategory(t, own, target, categories, sides), categoryBeforeTransfer: t.categoryId, ...owners(shared, sides.other) } }
  );
}

/**
 * Undo a link, before deleting a side or when the user unlinks it. Both sides are freed, never deleted: a
 * side this app created may since stand in for a statement's row (that import skipped the row as its twin),
 * so it stays as a row of its own. Each side gets back the category it had before the link if it's still
 * filed as a transfer, or as pay from a business, as linking files it (a category the user chose since stays). A created side had none before, so it keeps
 * its transfer category and stays out of the budget, which counts the money once, through the original's
 * category (freedSide). Both in one write, as linkPair. Reading the other side needs the server, as imports do.
 */
export async function unlink(store: FinanceStore, t: Transaction, categories: Category[]) {
  const otherId = t.transferId;
  if (!otherId) return;
  // By ID, wherever its date is now. One that's gone (deleted before deletes freed the other side) has nothing to
  // free, and writing to it would fail the whole write; one linked to another transaction since keeps that link.
  const [other] = await store.getTransactionsById([otherId]);
  const freeOther = other?.transferId === t.id ? [{ id: otherId, patch: freedSide(other, categories) }] : [];
  await store.updateTransactions([{ id: t.id, patch: freedSide(t, categories) }, ...freeOther]);
}

/**
 * Free every linked transaction whose other side is gone (freeDanglingLinks), as unlinking would: deleting an
 * account or undoing an import didn't free them before. Reads every linked row, and the partners not among
 * them, from the server, so a partner this device hasn't loaded is never taken for gone. Resolves to how many
 * were freed.
 */
export async function freeDanglingTransferLinks(store: FinanceStore, categories: Category[]): Promise<number> {
  const linked = await store.getLinkedTransactions();
  const missing = partnerIdsOutside(linked);
  if (!missing.length) return 0;
  const writes = freeDanglingLinks(linked, await store.getTransactionsById(missing), categories);
  if (writes.length) await store.updateTransactions(writes);
  return writes.length;
}
