import type { Transaction } from '@/lib/types';

import type { FinanceStore } from './store';

/**
 * A space is where a set of accounts and their money lives: the user's own (users/{uid}) or a business's
 * (businesses/{id}). Both hold the same collections, so one store implementation serves either, given the path
 * it starts from; the IDs inside don't change when an account moves between spaces, so the links between rows
 * (transferId, importId, receiptId) survive the move.
 */

/** 'personal' for users/{uid}, else the business's ID. */
export type SpaceKey = string;
export const PERSONAL: SpaceKey = 'personal';

/** The space's path: users/{uid} or businesses/{id}. */
export function spaceBase(uid: string, space: SpaceKey): string {
  return space === PERSONAL ? `users/${uid}` : `businesses/${space}`;
}

/**
 * One space's data. The profile, the receipt log and receipt-reading permission are the person's, not a
 * space's, so only the personal store has them.
 */
export type SpaceStore = Omit<
  FinanceStore,
  | 'ensureSetup'
  | 'watchProfile'
  | 'updateProfile'
  | 'canReadReceipts'
  | 'watchReceiptLog'
  | 'addReceiptLogEntry'
  | 'updateReceiptLogEntry'
  | 'deleteReceiptLogEntry'
  | 'putReceiptLogEntries'
> & {
  /** One transaction by ID, or null where there's none: for a write to a row the merged store hasn't seen yet. */
  getTransaction(id: string): Promise<Transaction | null>;
  /**
   * Writes a row whole, by its ID, over any stored there: for a row moved here from another space, which keeps its
   * importId and createdAt (addTransactions would skip it if an old copy has the ID, or stamp it as new). Resolves
   * only once stored (and rejects if it isn't), as the row is then deleted from where it was.
   */
  putTransaction(row: Transaction): Promise<void>;
};

/** The user's own space, with what's theirs alone. */
export type PersonalStore = FinanceStore & SpaceStore;
