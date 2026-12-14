import type { ReceiptTaxes } from '@/lib/hst';
import type { ProjectDocs, ProjectKind, ProjectWrite } from '@/lib/projects';
import type { NewReceiptLogEntry, ReceiptLogEntry } from '@/lib/receipt-log';
import type { ConfirmedEntry, ReceiptScan, ScanHint, ScanMode, ScanModelChoice } from '@/lib/receipt-scan';
import type { ReceiptResult, SavedReceipt } from '@/lib/receipts';
import type { Account, BusinessDoc, Category, CreditNote, DateRange, ImportBatch, Invite, Invoice, InvoicePayment, NewImportBatch, NewTransaction, Profile, Role, Rule, RuleSide, Transaction } from '@/lib/types';

import type { GroupStore } from './group-store';
import type { CrossSpaceWrites, PersonalStore, SpaceStore } from './space-store';

export type Unsubscribe = () => void;

export type AccountInput = Omit<Account, 'id' | 'createdAt'> & { id?: string };
export type AccountPatch = Partial<Omit<Account, 'id' | 'createdAt'>>;
export type CategoryInput = Omit<Category, 'id'> & { id?: string };
export type TransactionPatch = Partial<Omit<Transaction, 'id' | 'createdAt' | 'importId'>>;

/**
 * Everything the UI needs from storage. Firestore implements it for real
 * use; the in-memory store powers demo mode. Keeping this seam also means a
 * bank-sync backend (Flinks/Plaid, later Canada's open banking APIs) only
 * has to produce `NewTransaction`s — the UI doesn't change.
 *
 * Writes resolve once applied locally, without waiting for the server (which offline may be never),
 * so editors close at once. One the server later turns down is undone, and said so by the Firestore
 * store's onRejected (WriteNotices), not by its promise. Those that read the server first (deleteAccount, deleteCategory,
 * addTransactions of imported rows, addTransferSide, undoImport) resolve once the server has the writes, and fail offline.
 */
export interface FinanceStore {
  /** Create the profile and starter categories on first sign-in. */
  ensureSetup(displayName: string): Promise<void>;

  watchProfile(cb: (profile: Profile | null) => void): Unsubscribe;
  watchAccounts(cb: (accounts: Account[]) => void): Unsubscribe;
  watchCategories(cb: (categories: Category[]) => void): Unsubscribe;
  watchRules(cb: (rules: Rule[]) => void): Unsubscribe;
  /** Every account's imports, newest first. */
  watchImports(cb: (imports: ImportBatch[]) => void): Unsubscribe;
  watchTransactions(range: DateRange, cb: (transactions: Transaction[]) => void): Unsubscribe;
  /** One-off read of the transactions dated on any of these days, in every account. */
  getTransactionsOn(dates: string[]): Promise<Transaction[]>;
  /** One-off read of these transactions, from the server (it fails offline); ones that don't exist are left out. */
  getTransactionsById(ids: string[]): Promise<Transaction[]>;
  /** One-off read of every transaction linked as a side of a transfer, from the server (it fails offline). */
  getLinkedTransactions(): Promise<Transaction[]>;
  /**
   * One-off read of every transaction in this account, from the server (it fails offline): turning on an
   * auto-transfer links the transfers already there (applyAutoTransfers).
   */
  getAccountTransactions(accountId: string): Promise<Transaction[]>;

  updateProfile(patch: Partial<Profile>): Promise<void>;

  saveAccount(input: AccountInput): Promise<string>;
  /** Changes only the fields given, and never recreates a deleted account. */
  updateAccount(id: string, patch: AccountPatch): Promise<void>;
  /**
   * Deletes the account, all of its transactions and its import history. The other sides of transfers linked
   * to them, in other accounts, are freed in the same writes, as unlinking frees them (freePartners).
   */
  deleteAccount(id: string): Promise<void>;

  saveCategory(input: CategoryInput): Promise<string>;
  /** Transactions in the category become uncategorized; rules pointing at it are removed. */
  deleteCategory(id: string): Promise<void>;

  /**
   * One rule per pattern and side: re-saving overwrites, and a business's rule for a merchant doesn't
   * replace the personal one (see ruleSide). Personal rules keep the pattern's slug as their ID. With
   * `businessId`, learned from that business's money: on layout 2 it's kept in the business's space.
   */
  saveRule(pattern: string, categoryId: string, side: RuleSide, businessId?: string | null): Promise<void>;
  /**
   * With `businessId` (null: the user's own), from the space saveRule keeps that business's rules in, as taking back
   * a rule just learned does. Without, from every one of the user's own spaces it's in (Settings), never a business
   * shared with them: a business's rule IDs are the same in every business.
   */
  deleteRule(id: string, businessId?: string | null): Promise<void>;

  /**
   * Insert transactions, skipping IDs that already exist. With `batch`, the ones added are recorded
   * as one import (importId is its ID); none is recorded when every row was already there. Without
   * it, a row's own importId stays.
   */
  addTransactions(transactions: NewTransaction[], batch?: NewImportBatch): Promise<{ added: number; skipped: number; importId: string | null }>;
  /**
   * Deletes the transactions the import added, edited or not, then the import itself. Those include the other
   * sides its auto-transfers added to other accounts, unless one has become more than that (goesWithImport). The
   * other sides of transfers linked to them are freed in the same writes, as unlinking frees them (freePartners).
   * One kept because a statement was found to have it goes to that statement's import instead (sidesTakenOver).
   */
  undoImport(id: string): Promise<void>;
  updateTransaction(id: string, patch: TransactionPatch): Promise<void>;
  /**
   * Many updates as one write each up to Firestore's batch limit, so a bulk action recomputes the screens once,
   * not once per row, and two sides of a transfer change together or not at all: a rejected batch undoes all
   * of its writes. Like updateTransaction, it never recreates a deleted row: one missing fails its batch.
   */
  updateTransactions(writes: { id: string; patch: TransactionPatch }[]): Promise<void>;
  /**
   * Add `side`, the other side of a one-sided transfer (otherSide, linked to the original by its transferId),
   * and update the original with `original.patch` (its link) in one write, so neither is linked without the
   * other. A side added before (its ID comes from the original's) and since unlinked is linked back instead,
   * keeping its category; one linked to another transaction since is left, and this fails. Needs the server.
   */
  addTransferSide(side: NewTransaction, original: { id: string; patch: TransactionPatch }): Promise<void>;
  /** Set a category on many transactions at once (used when a new rule is learned). */
  recategorize(ids: string[], categoryId: string | null): Promise<void>;
  /**
   * `free`: its transfer's other side, freed in the same write (transfer-actions deleteTransaction), so the row is
   * never gone while the other side stays linked to it, nor freed while the row stays.
   */
  deleteTransaction(id: string, free?: { id: string; patch: TransactionPatch }): Promise<void>;
  /**
   * Writes a just-deleted row back whole, by its ID, as it was read (its importId, receiptId, splits, link and
   * createdAt kept): deleting one's undo. Unlike addTransactions it doesn't look the ID up first, so it's a
   * background write that works offline, and one already there is overwritten. `relink`: its transfer's other
   * side, linked back in the same write, so the two come back together or not at all.
   */
  restoreTransaction(row: Transaction, relink?: { id: string; patch: TransactionPatch }): Promise<void>;

  /** Whether this account may read receipts: the owner turns it on per user (receiptReaders/{uid}). */
  canReadReceipts(): Promise<boolean>;
  /**
   * Attach a receipt (a JPEG/PNG/WebP photo or a PDF) to the transaction and read it: merchant, date,
   * totals, tax and lines. Needs a signed-in account and a connection; the demo can't.
   */
  readReceipt(transactionId: string, file: { blob: Blob; contentType: string }): Promise<{ receiptId: string; result: ReceiptResult }>;
  /**
   * What's saved for an attached receipt: its status ('pending' and 'reading' until the function is done,
   * then 'read' or 'failed'), the result once read, and the reason it failed. Null where there is none.
   */
  getReceipt(receiptId: string): Promise<SavedReceipt | null>;
  /** The tax on every receipt that was read, by receipt ID (the others are left out); empty if watching fails. */
  watchReceiptTaxes(cb: (taxes: ReceiptTaxes) => void): Unsubscribe;
  /** A link to view an attached receipt's file, or null where there is none. */
  receiptUrl(receiptId: string): Promise<string | null>;

  /**
   * Every business's invoices, the payments recorded on them and the credit notes against them, as the invoicing
   * platform sent them (only the invoiceWebhook function writes them; the app reads). A payment the platform reversed
   * and a void credit note are left out. Empty if watching fails (onError then runs), and in the demo.
   */
  watchInvoices(cb: (invoices: Invoice[]) => void, onError?: () => void): Unsubscribe;
  watchInvoicePayments(cb: (payments: InvoicePayment[]) => void, onError?: () => void): Unsubscribe;
  watchCreditNotes(cb: (creditNotes: CreditNote[]) => void, onError?: () => void): Unsubscribe;
  /** Where the invoicing platform posts a business's invoices and payments; null where sync isn't available (the demo). */
  invoiceWebhookUrl(businessId: string): string | null;
  /**
   * Replace the business's invoice sync secret (users/{uid}/webhookSecrets/{businessId}, which the app can write
   * but never read). Resolves once the server has it, so the secret shown is the one stored; fails offline.
   */
  setWebhookSecret(businessId: string, secret: string): Promise<void>;
  /** Delete it, so nothing more comes in for the business. */
  deleteWebhookSecret(businessId: string): Promise<void>;

  /**
   * The receipt log (receipt-log.ts), oldest first. Open to every user, the demo included. A change made here shows
   * at once, before the server has it. onError runs if watching fails.
   */
  watchReceiptLog(cb: (entries: ReceiptLogEntry[]) => void, onError?: (message: string) => void): Unsubscribe;
  /** Adds an entry and returns its ID. Works offline: it syncs when the connection is back. */
  addReceiptLogEntry(entry: NewReceiptLogEntry): Promise<string>;
  updateReceiptLogEntry(id: string, patch: Partial<NewReceiptLogEntry>): Promise<void>;
  deleteReceiptLogEntry(id: string): Promise<void>;
  /**
   * Writes these entries whole, by ID (an import, or putting back deleted ones): one already there is overwritten.
   * Like the other writes, resolves once applied locally and syncs in the background.
   */
  putReceiptLogEntries(entries: ReceiptLogEntry[]): Promise<void>;

  /**
   * Scanned receipts (receipt-scan.ts), newest first: what each was read as, its flags and what it cost. Needs a
   * signed-in account; empty in the demo. onError runs if watching fails.
   */
  watchReceiptScans(cb: (scans: ReceiptScan[]) => void, onError?: (message: string) => void): Unsubscribe;
  /**
   * Uploads a scan (a JPEG/PNG/WebP image or a PDF, already shrunk) named by `sha256`, the hash of the file as picked,
   * and files it under `hint`. 'duplicate' when that file was uploaded before: nothing is uploaded again. A file
   * uploaded before but never read (isStuck) is 'uploaded' without uploading it again, so it gets read this time.
   */
  uploadScan(file: { blob: Blob; contentType: string; name: string; sha256: string }, hint: ScanHint | null, onProgress?: (fraction: number) => void): Promise<'uploaded' | 'duplicate'>;
  /**
   * Has the server read scans: 'live' one at a time, now (resolves once it's read); 'batch' all at once at half price
   * (resolves once sent; the readings land within the hour, usually minutes).
   */
  scanReceipts(scanIds: string[], model: ScanModelChoice, mode: ScanMode): Promise<{ costMicros: number }>;
  /** Saves the readings of any batches that have ended (the server also does this every 10 minutes). */
  checkScanBatches(): Promise<void>;
  /**
   * Confirms a scan onto a receipt log entry (`entryId`), or onto a new one (null), with the receipt's fields as the
   * person left them. Returns the entry's ID. Reading the scan again later never changes the entry. `scanId` null:
   * an entry whose own scan was deleted, saved again with its files all in `entry.linkedScanIds` (confirmChanges).
   */
  confirmScan(scanId: string | null, entryId: string | null, entry: ConfirmedEntry): Promise<string>;
  /**
   * Takes a confirmed scan off its entry: the entry keeps its total and month, and loses the receipt's details.
   * `entryId`: unpairs that entry's receipt whole, all its files, whichever one `scanId` is (unconfirmChanges).
   */
  unconfirmScan(scanId: string, entryId?: string): Promise<void>;
  /** Changes the month and category a scan was filed under. */
  refileScan(scanId: string, hint: ScanHint | null): Promise<void>;
  /** Sets how far a scan's file turns to be upright (degrees clockwise): how it's shown, and sent when read again. */
  turnScan(scanId: string, rotation: 0 | 90 | 180 | 270): Promise<void>;
  /** Keeps a scan whose photo has a problem (not a receipt, blurry…) as it is: it's paired and reviewed as any other. */
  keepScan(scanId: string): Promise<void>;
  /** Deletes a scan and its file (an entry it was confirmed onto keeps what was confirmed). */
  deleteScan(scanId: string): Promise<void>;
  /** A link to view a scan's file, or null where there is none. */
  scanUrl(scanId: string): Promise<string | null>;

  /**
   * One of the projects' collections (projects.ts): the projects, their time entries or their typed-in costs, in no
   * order. The user's own, whichever business a project is for; open to every user, the demo included. A change
   * made here shows at once. onError runs if watching fails.
   */
  watchProjectDocs<K extends ProjectKind>(kind: K, cb: (rows: ProjectDocs[K][]) => void, onError?: (message: string) => void): Unsubscribe;
  /**
   * Puts documents whole (by ID) and deletes others, together: a project deleted with its time and costs, or put
   * back by Undo; clocking in on one project while another runs. Resolves once applied locally, and syncs in the
   * background, offline too. Throws, before writing anything, if one wouldn't be accepted.
   */
  writeProjectDocs(writes: ProjectWrite[]): Promise<void>;

  /**
   * Everything stored for this user, as JSON text to save as a file: the profile, every collection under it and
   * the receipt files' names (the exportMyData function; an invoice sync secret is left out). In the demo, the
   * demo's data. Needs a connection.
   */
  exportMyData(): Promise<string>;
  /**
   * Deletes every document and file stored for this user, and the account itself (the deleteMyData function, which
   * needs the user to have signed in again in the last few minutes: useAuth's deleteMyData does that first). In the
   * demo, clears the demo's data. Can't be undone.
   */
  deleteMyData(): Promise<void>;
}

/** A business's settings its owner can change from the app (firestore.rules lists the same keys). */
export type BusinessPatch = Partial<
  Pick<BusinessDoc, 'name' | 'revenueBasis' | 'revenueBasisFrom' | 'hst' | 'webhookSecretAt' | 'dismissedPaymentChecks' | 'ownerName' | 'ownerNames' | 'putInBeforeCents' | 'takenOutBeforeCents'>
>;

/** Where the shared-business migration (migrateToSharedBusinesses) is: users/{uid}/meta/migration, written by the function. */
export interface MigrationStatus {
  state: 'running' | 'done' | 'failed' | 'rolledBack';
  /** What it's doing now, for the progress line ("Copying Studio’s transactions"). */
  step: string;
  /** What's been copied so far, by kind ("accounts", "transactions", …). */
  counts: Record<string, number>;
  /** Rows on a business's account that the user filed to another business: listed, not moved (they stay where they are). */
  skipped?: { transactionId: string; accountId: string; businessId: string }[];
  error?: string;
  updatedAt: number;
}

/** What inviteMember answers: the invitation, and the link the owner sends the person (nothing is emailed). */
export interface InviteLink {
  inviteId: string;
  url: string;
}

/**
 * Shared businesses (businesses/{id}): which ones the user can open, and the changes only the Cloud Functions can
 * make (who owns or can open a business, moving accounts between spaces, the migration, inviting people and their
 * roles). The calls to the functions resolve once the server has done it, and fail offline.
 */
export interface SharingStore {
  /**
   * Invitations to the business (its owner only): every one, waiting or not (pendingInvites picks the open ones).
   * [] when watching fails.
   */
  watchInvites(businessId: string, cb: (invites: Invite[]) => void): Unsubscribe;
  /**
   * Invitations sent to `email`, any business, any status: the user's own address, confirmed (firestore.rules shows
   * them nothing else). [] when watching fails, as it does before the address is confirmed.
   */
  watchMyInvites(email: string, cb: (invites: Invite[]) => void): Unsubscribe;
  /** One invitation, for the join screen: null where there's none, or it isn't the user's to see. */
  getInvite(businessId: string, inviteId: string): Promise<Invite | null>;
  /** The owner invites someone by email as a bookkeeper ('editor') or an accountant ('viewer'). */
  inviteMember(businessId: string, email: string, role: Exclude<Role, 'owner'>): Promise<InviteLink>;
  revokeInvite(businessId: string, inviteId: string): Promise<void>;
  /** The person invited takes their place: signed in with the invitation's address, confirmed. */
  acceptInvite(businessId: string, inviteId: string): Promise<{ businessId: string; businessName: string; role: Exclude<Role, 'owner'> }>;
  /** The owner takes a member out; their access ends. */
  removeMember(businessId: string, uid: string): Promise<void>;
  setMemberRole(businessId: string, uid: string, role: Exclude<Role, 'owner'>): Promise<void>;
  /** A member (not the owner) leaves a business shared with them. */
  leaveBusiness(businessId: string): Promise<void>;
  /** The owner hands the business on to a member; they stay on as a bookkeeper, and its GST/HST registration is cleared. */
  transferOwnership(businessId: string, uid: string): Promise<void>;

  /** The businesses the user is a member of (any status), as stored; [] when watching fails (the rules not deployed yet). */
  watchBusinesses(cb: (businesses: BusinessDoc[]) => void): Unsubscribe;
  /** A new business owned by the user, with these categories in it. Resolves with its ID once the server has it. */
  createBusiness(name: string, categories: Category[]): Promise<string>;
  /** The owner's settings for the business. Resolves once applied locally, like the stores' other writes. */
  updateBusiness(id: string, patch: BusinessPatch): Promise<void>;
  /** Moves its accounts back to the owner's personal space (with their transactions, imports and receipts), then deletes it. */
  deleteBusiness(id: string): Promise<void>;
  /** Moves an account, its transactions, imports and receipts from one space to another (null: personal). */
  moveAccount(accountId: string, from: string | null, to: string | null): Promise<void>;
  /** Copies every business out of the profile into a space of its own (migrateToSharedBusinesses). */
  migrate(): Promise<MigrationStatus>;
  /** The migration's progress; null before it's ever run. */
  watchMigration(cb: (status: MigrationStatus | null) => void): Unsubscribe;
  /**
   * Once the owner has compared the numbers: deletes the old copies the migration left in their own space
   * (cleanupLegacyBusinessData). Can't be undone, and the rollback then has nothing of the old layout to fall back on.
   */
  cleanupLegacy(): Promise<LegacyResult>;
  /** Puts the businesses back in the profile, as before the migration (rollbackSharedBusinesses). */
  rollback(): Promise<LegacyResult>;
  /**
   * Mirrors every one of the user's own rows filed to a business into it (the syncMirrors function: README, "Mirrors"),
   * and stamps each business they own `mirrorsSyncedAt`. The trigger keeps them in step after; this is the backfill.
   */
  syncMirrors(): Promise<MirrorSync>;
}

/** What cleanupLegacyBusinessData or rollbackSharedBusinesses did: the businesses it went through, and documents by kind. */
export interface LegacyResult {
  businesses: number;
  counts: Record<string, number>;
}

/** What syncMirrors did: rows looked at, mirrors written and deleted, receipts shared. */
export interface MirrorSync {
  rows: number;
  written: number;
  removed: number;
  shared: number;
}

/**
 * What a signed-in session starts from: the user's own space (users/{uid}, with the profile and receipt log), any
 * business's space by ID, and the shared-business calls. FinanceProvider merges the spaces into one FinanceStore
 * (merged-store.ts).
 */
export interface FinanceRoot {
  uid: string;
  personal: PersonalStore;
  spaceFor(businessId: string): SpaceStore;
  /** Transaction writes across spaces in one batch: the two sides of a transfer between them. */
  across: CrossSpaceWrites;
  sharing: SharingStore;
  /** Shared groups (lib/groups.ts): costs split with other people and businesses. */
  groups: GroupStore;
}
