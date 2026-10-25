import { linkCategory, otherSide, type TransferPair } from '@/lib/transfers';
import type { Account, Category, Transaction } from '@/lib/types';

import type { FinanceStore } from './store';

/** The other sides this app creates (otherSide) have IDs starting with this. */
export const isCreatedSide = (id: string) => id.startsWith('xfer-');

/** Link two transactions as the two sides of one transfer, and file each in a transfer category. */
export async function linkPair(store: FinanceStore, pair: TransferPair, accountsById: Map<string, Account>, categories: Category[]) {
  const outAccount = accountsById.get(pair.out.accountId);
  const inAccount = accountsById.get(pair.in.accountId);
  await Promise.all([
    store.updateTransaction(pair.out.id, { transferId: pair.in.id, categoryId: linkCategory(pair.out, outAccount, inAccount, categories) }),
    store.updateTransaction(pair.in.id, { transferId: pair.out.id, categoryId: linkCategory(pair.in, inAccount, outAccount, categories) }),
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
 * File a transfer whose other side isn't tracked here the way linking would (money going out to savings
 * keeps its savings category), and stop listing it for review.
 */
export async function markOneSided(store: FinanceStore, t: Transaction, accountsById: Map<string, Account>, categories: Category[]) {
  await store.updateTransaction(t.id, { categoryId: linkCategory(t, accountsById.get(t.accountId), undefined, categories), noOtherSide: true });
}

/**
 * Add the other side of a one-sided transfer to `target` (an account with no statement of its own, like
 * Neo Savings) and link the two. Adding needs the server, as imports do.
 */
export async function addOtherSide(store: FinanceStore, t: Transaction, target: Account, accountsById: Map<string, Account>, categories: Category[]) {
  const own = accountsById.get(t.accountId);
  const side = otherSide(t, target, own?.name ?? 'another account', 'transfer');
  side.categoryId = linkCategory({ ...side, createdAt: 0 }, target, own, categories);
  await store.addTransactions([side]);
  await store.updateTransaction(t.id, { transferId: side.id, categoryId: linkCategory(t, own, target, categories) });
}

/**
 * Undo a link, before deleting a side or when the user unlinks it. A side this app created goes with it;
 * a real one is freed, keeping its category.
 */
export async function unlink(store: FinanceStore, t: Transaction) {
  const other = t.transferId;
  if (!other) return;
  await Promise.all([
    isCreatedSide(t.id) ? store.deleteTransaction(t.id) : store.updateTransaction(t.id, { transferId: null }),
    isCreatedSide(other) ? store.deleteTransaction(other) : store.updateTransaction(other, { transferId: null }),
  ]);
}
