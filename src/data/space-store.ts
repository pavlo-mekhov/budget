import type { NewTransaction, Transaction } from '@/lib/types';

import type { FinanceStore, TransactionPatch } from './store';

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
 * One space's data. The profile, the receipt log, the projects and receipt-reading permission are the person's,
 * not a space's, so only the personal store has them.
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
  | 'watchReceiptScans'
  | 'uploadScan'
  | 'scanReceipts'
  | 'checkScanBatches'
  | 'confirmScan'
  | 'unconfirmScan'
  | 'refileScan'
  | 'turnScan'
  | 'keepScan'
  | 'deleteScan'
  | 'scanUrl'
  | 'watchProjectDocs'
  | 'writeProjectDocs'
  | 'exportMyData'
  | 'deleteMyData'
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

/**
 * Writes that span spaces in one batch (Firestore allows a batch across any documents the rules let through), so the
 * two sides of a transfer between the user's own money and a business's are linked or freed together, as within one.
 */
export interface CrossSpaceWrites {
  /** As FinanceStore.updateTransactions, each write in the space given. */
  updateTransactions(writes: { space: SpaceKey; id: string; patch: TransactionPatch }[]): Promise<void>;
  /** As FinanceStore.addTransferSide, with the new side in one space and the original in another. Needs the server. */
  addTransferSide(side: NewTransaction, sideSpace: SpaceKey, original: { id: string; patch: TransactionPatch }, originalSpace: SpaceKey): Promise<void>;
  /** As FinanceStore.deleteTransaction, with the row deleted in one space and its other side freed in another. */
  deleteTransaction(id: string, rowSpace: SpaceKey, free: { id: string; patch: TransactionPatch }, freeSpace: SpaceKey): Promise<void>;
  /** As FinanceStore.restoreTransaction, with the row put back in one space and its other side relinked in another. */
  restoreTransaction(row: Transaction, rowSpace: SpaceKey, relink: { id: string; patch: TransactionPatch }, relinkSpace: SpaceKey): Promise<void>;
}
