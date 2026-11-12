import { businessOf } from '@/lib/business';
import { linkCategory, MAX_TRANSFER_DAYS, otherSide, type TransferPair } from '@/lib/transfers';
import type { Account, Business, Category, Transaction } from '@/lib/types';

import type { FinanceStore } from './store';

/** The other sides this app creates (otherSide) have IDs starting with this. */
export const isCreatedSide = (id: string) => id.startsWith('xfer-');

/**
 * Link two transactions as the two sides of one transfer, and file each in a transfer category. Between
 * the user and their business, the personal side is pay from the business or money put into it (linkCategory).
 */
export async function linkPair(store: FinanceStore, pair: TransferPair, accountsById: Map<string, Account>, categories: Category[], businesses: Pick<Business, 'id'>[]) {
  const outAccount = accountsById.get(pair.out.accountId);
  const inAccount = accountsById.get(pair.in.accountId);
  const outOwner = businessOf(pair.out, accountsById, businesses);
  const inOwner = businessOf(pair.in, accountsById, businesses);
  await Promise.all([
    store.updateTransaction(pair.out.id, {
      transferId: pair.in.id,
      categoryId: linkCategory(pair.out, outAccount, inAccount, categories, { own: outOwner, other: inOwner }),
      categoryBeforeTransfer: pair.out.categoryId,
    }),
    store.updateTransaction(pair.in.id, {
      transferId: pair.out.id,
      categoryId: linkCategory(pair.in, inAccount, outAccount, categories, { own: inOwner, other: outOwner }),
      categoryBeforeTransfer: pair.in.categoryId,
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
  businesses: Pick<Business, 'id'>[]
) {
  const own = accountsById.get(t.accountId);
  const owners = { own: businessOf(t, accountsById, businesses), other: businessOf({ accountId: target.id }, accountsById, businesses) };
  // The new side starts from the original's category, so a savings one carries over when the new side is
  // the one outside the savings account (a TFSA statement's deposit gets a chequing side counted as saved).
  const side = otherSide(t, target, own?.name ?? 'another account', 'transfer');
  side.categoryId = linkCategory({ ...side, categoryId: t.categoryId, createdAt: 0 }, target, own, categories, { own: owners.other, other: owners.own });
  await store.addTransactions([side]);
  await store.updateTransaction(t.id, { transferId: side.id, categoryId: linkCategory(t, own, target, categories, owners), categoryBeforeTransfer: t.categoryId });
}

/** The dates a linked side's other side can be on: linked pairs post at most MAX_TRANSFER_DAYS apart. */
function datesAround(date: string): string[] {
  return Array.from({ length: 2 * MAX_TRANSFER_DAYS + 1 }, (_, i) => new Date(Date.parse(`${date}T00:00:00Z`) + (i - MAX_TRANSFER_DAYS) * 86_400_000).toISOString().slice(0, 10));
}

/** The linked other side of `t`, read from the server. Not found if its date was edited since. */
async function linkedSide(store: FinanceStore, t: Transaction): Promise<Transaction | undefined> {
  return (await store.getTransactionsOn(datesAround(t.date))).find((o) => o.id === t.transferId);
}

/**
 * Frees a linked side (`row`, as read; undefined if not found, when it's freed all the same, keeping its
 * category): it gets back the category it had before the link if it's still filed as a transfer, or as pay
 * from a business, as linking files it (a category the user chose since stays).
 */
function free(store: FinanceStore, id: string, row: Transaction | undefined, categories: Category[]) {
  const filedByLink = new Set([...categories.filter((c) => c.group === 'transfer').map((c) => c.id), 'owner-draw']);
  const before = row?.categoryBeforeTransfer;
  const restore = before !== undefined && !!row?.categoryId && filedByLink.has(row.categoryId);
  return store.updateTransaction(id, restore ? { transferId: null, categoryId: before } : { transferId: null });
}

/**
 * Undo a link, when the user unlinks it. Both sides are freed (see free), never deleted: a side this app
 * created may since stand in for a statement's row (that import skipped the row as its twin), so it stays as
 * a row of its own. A created side had no category before, so it keeps its transfer category and stays out
 * of the budget, which counts the money once, through the original's category. Reading the other side needs
 * the server, as imports do.
 */
export async function unlink(store: FinanceStore, t: Transaction, categories: Category[]) {
  const otherId = t.transferId;
  if (!otherId) return;
  const other = await linkedSide(store, t);
  await Promise.all([free(store, t.id, t, categories), free(store, otherId, other, categories)]);
}

/**
 * Delete a transaction now, freeing the other side of a transfer as unlink does (only this side goes: an
 * added other side stays, as it may stand in for a row its account's statement skipped). Returns the undo:
 * the row written back whole as it was, with the same ID and createdAt (restoreTransaction), and linked again
 * to its other side, which gets back the category it had just before. A linked row needs the server to read
 * its other side, as unlink does. Putting the row back doesn't, so an unlinked row deleted offline can be put
 * back offline too: addTransactions would look an imported row's ID up on the server first, and fail.
 *
 * `given` is the caller's copy, which may be older than the row: the editor keeps the one it opened with, so
 * a receipt the readReceipt function attached since, or an edit on another device, would be lost on Undo.
 * So the row is read from the server and that copy is what's freed and put back (the caller's if not found,
 * as when its date was moved away). A row the caller's copy shows unlinked is still deleted when the server
 * can't be reached, from that copy, as it was before reading it.
 */
export async function deleteTransaction(store: FinanceStore, given: Transaction, categories: Category[]): Promise<() => Promise<void>> {
  let around: Transaction[] | undefined;
  try {
    around = await store.getTransactionsOn(datesAround(given.date));
  } catch (e) {
    if (given.transferId) throw e;
  }
  const t = around?.find((o) => o.id === given.id) ?? given;
  const otherId = t.transferId;
  // The same read finds the other side, unless the row's date was edited since (its other side may be further off).
  const sides = otherId ? (around && t.date === given.date ? around : await store.getTransactionsOn(datesAround(t.date))) : [];
  const other = sides.find((o) => o.id === otherId);
  if (otherId) await free(store, otherId, other, categories);
  await store.deleteTransaction(t.id);
  return async () => {
    await store.restoreTransaction(t);
    // Not found: free only took its link, so that's all to put back.
    if (otherId) await store.updateTransaction(otherId, other ? { transferId: t.id, categoryId: other.categoryId } : { transferId: t.id });
  };
}

/*
 * Undo for the review's actions, from the rows as they were before (what the review listed). They write those
 * values back directly: linkPair's categoryBeforeTransfer stays, as unlink only reads it while linked.
 */

/** Takes back linkPair: both sides unlinked, with the categories they had. */
export async function undoLinkPair(store: FinanceStore, pair: TransferPair) {
  await Promise.all([
    store.updateTransaction(pair.out.id, { transferId: null, categoryId: pair.out.categoryId }),
    store.updateTransaction(pair.in.id, { transferId: null, categoryId: pair.in.categoryId }),
  ]);
}

/** Takes back markNotPair: each side's list of rows it isn't a transfer with, as it was. */
export async function undoNotPair(store: FinanceStore, pair: TransferPair) {
  await Promise.all([
    store.updateTransaction(pair.out.id, { notTransferWith: pair.out.notTransferWith ?? [] }),
    store.updateTransaction(pair.in.id, { notTransferWith: pair.in.notTransferWith ?? [] }),
  ]);
}

/** Takes back markNotTransfer. */
export async function undoNotTransfer(store: FinanceStore, transactions: Transaction[]) {
  await Promise.all(transactions.map((t) => store.updateTransaction(t.id, { notTransfer: false })));
}

/** Takes back markOneSided: its category as it was, and listed for review again. */
export async function undoOneSided(store: FinanceStore, t: Transaction) {
  await store.updateTransaction(t.id, { categoryId: t.categoryId, noOtherSide: false });
}
