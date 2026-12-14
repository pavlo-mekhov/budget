import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  documentId,
  getDoc,
  getDocsFromServer,
  onSnapshot,
  orderBy,
  query,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';

import type { FirebaseApp } from 'firebase/app';

import { ruleId } from '@/lib/business';
import { DEFAULT_TARGETS, defaultCategories } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import type { ReceiptTaxes } from '@/lib/hst';
import { accountRestore, goesWithImport, importRecord, sidesTakenOver, statementRowsToClear } from '@/lib/imports';
import { webhookUrl } from '@/lib/invoice-sync';
import { isMirror } from '@/lib/mirrors';
import { PROJECT_VALIDATORS, normalizeProjectDoc, projectDocData, type ProjectDocs, type ProjectKind } from '@/lib/projects';
import { isValidEntry, sortEntries, type ReceiptLogEntry } from '@/lib/receipt-log';
import { confirmChanges, deletedScanChanges, isStuck, overlongField, parseScan, unconfirmChanges } from '@/lib/receipt-scan';
import { parseReceiptResult, parseSavedReceipt, receiptErrorMessage } from '@/lib/receipts';
import { assertRowId } from '@/lib/splits';
import { freePartners, partnerIdsOutside, SIDE_TAKEN } from '@/lib/transfers';
import { MAX_NAME_LENGTH, type Account, type Category, type DateRange, type ImportBatch, type Invoice, type InvoicePayment, type CreditNote, type Profile, type Rule, type Transaction } from '@/lib/types';
import { rejectedWriteMessage } from '@/lib/write-errors';

import { loadFunctions, loadStorage } from './firebase-lazy';
import { createFirestoreGroups } from './firestore-groups';
import { createFirestoreSharing } from './sharing';
import { PERSONAL, spaceBase, type CrossSpaceWrites, type PersonalStore, type SpaceKey, type SpaceStore } from './space-store';
import type { FinanceRoot } from './store';

/** Where the Cloud Functions run (functions/src/index.ts), next to the database. */
const FUNCTIONS_REGION = 'northamerica-northeast2';

const BATCH_LIMIT = 450; // Firestore allows 500 writes per batch
const IN_LIMIT = 30; // Firestore allows 30 values in an 'in' filter

/** How long setWebhookSecret waits for the server to confirm before saying it couldn't. */
const SECRET_WRITE_MS = 15_000;
/** How long putTransaction (a row moved between spaces) waits for the server to confirm before saying it couldn't. */
const MOVE_WRITE_MS = 15_000;

function chunked<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) chunks.push(values.slice(i, i + size));
  return chunks;
}

function fromDoc<T>(d: QueryDocumentSnapshot<DocumentData>): T {
  return { id: d.id, ...d.data() } as T;
}

/** Firestore rejects `undefined` fields. */
function clean<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/**
 * The fields firestore.rules (isValidTransaction) lets a transaction have. Keep the two lists the same. A mirror's
 * (mirrorOf, currency) aren't among them: only the functions write mirrors, and the app never puts one back.
 */
const TRANSACTION_FIELDS = new Set([
  'accountId', 'date', 'amountCents', 'description', 'categoryId', 'notes', 'source', 'notDuplicate', 'importId', 'transferId',
  'categoryBeforeTransfer', 'businessId', 'splits', 'receiptId', 'notTransfer', 'notTransferWith', 'noOtherSide', 'invoicePaymentIds',
  'invoiceIds', 'notInvoicePayment', 'notInvoiceMatch', 'createdAt', 'learnedPayerNameId', 'postedDate', 'statementRowId', 'transferOwner',
  'projectId',
]);

/**
 * For reads that decide what gets written or deleted. Offline, getDocs answers from the local
 * cache without an error, and that holds only what this device has loaded, so a stored doc would look missing.
 */
async function getDocsOnline(q: Query) {
  try {
    return await getDocsFromServer(q);
  } catch (e) {
    if ((e as { code?: string })?.code === 'unavailable') throw new Error('Can’t reach the server, so nothing was changed. Check your connection and try again.');
    throw e;
  }
}

/**
 * A callable function's own message (an HttpsError's, written for the user), or `fallback` where it has none: no
 * connection, a timeout, or a failure it didn't name, which come with just the code ("internal").
 */
function callableErrorMessage(e: unknown, fallback: string): string {
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message.replace(/\s*\[\d+\]$/, '') : '';
  const own = typeof code === 'string' && code.startsWith('functions/') && message && message.toLowerCase() !== code.slice('functions/'.length);
  return own && !message.startsWith('Backend error status') ? message : fallback;
}

/** How long a background write may wait for the server before onUnsynced runs. */
const UNSYNCED_AFTER_MS = 3000;

/** What the store tells the app about the writes it sends in the background (inBackground). */
export interface WriteNotices {
  /**
   * A write the screens already show is still waiting for the server after a few seconds. Once until the
   * server next confirms one (so once per offline spell, not per write).
   */
  onUnsynced?: () => void;
  /** The server turned a write down, and its change was undone: the message says which (rejectedWriteMessage). */
  onRejected?: (message: string) => void;
}

/**
 * The signed-in user's session: their own space, any business's space by ID (one store each, made once), and the
 * shared-business calls. FinanceProvider merges the spaces it can open (merged-store.ts).
 */
export function createFirestoreRoot(db: Firestore, uid: string, notices: WriteNotices = {}, app?: FirebaseApp): FinanceRoot {
  const spaces = new Map<string, SpaceStore>();
  return {
    uid,
    personal: createFirestoreStore(db, uid, notices, app),
    spaceFor(businessId) {
      let store = spaces.get(businessId);
      if (!store) spaces.set(businessId, (store = createFirestoreStore(db, uid, notices, app, businessId)));
      return store;
    },
    across: crossSpaceWrites(db, uid, notices),
    sharing: createFirestoreSharing(db, uid, notices, app),
    groups: createFirestoreGroups(db, uid, notices, app),
  };
}

/** One batch across spaces (CrossSpaceWrites), as each space's store writes within its own. */
function crossSpaceWrites(db: Firestore, uid: string, notices: WriteNotices): CrossSpaceWrites {
  const rowRef = (space: SpaceKey, id: string) => doc(db, spaceBase(uid, space), 'transactions', id);
  return {
    async updateTransactions(writes) {
      writes.forEach((w) => assertRowId(w.id));
      for (const chunk of chunked(writes, BATCH_LIMIT)) {
        const batch = writeBatch(db);
        chunk.forEach(({ space, id, patch }) => batch.update(rowRef(space, id), clean(patch)));
        // In the background, like a space's own updateTransactions: shown at once, a rejection undone and said.
        batch.commit().catch((e) => {
          console.error('Write failed', e);
          const message = rejectedWriteMessage(e, 'save the transactions');
          if (message) notices.onRejected?.(message);
        });
      }
    },
    async addTransferSide(side, sideSpace, original, originalSpace) {
      assertRowId(original.id);
      // Read online, as a space's addTransferSide does: set() on a side that's there would wipe its category and notes.
      const existing = await getDocsOnline(query(collection(db, spaceBase(uid, sideSpace), 'transactions'), where(documentId(), '==', side.id)));
      const found = existing.docs[0]?.data() as Transaction | undefined;
      if (found?.transferId && found.transferId !== side.transferId) throw new Error(SIDE_TAKEN);
      const batch = writeBatch(db);
      const { id, ...data } = side;
      if (found) batch.update(rowRef(sideSpace, id), { transferId: side.transferId });
      else batch.set(rowRef(sideSpace, id), clean({ ...data, createdAt: Date.now() }));
      batch.update(rowRef(originalSpace, original.id), clean(original.patch));
      await batch.commit();
    },
    async deleteTransaction(id, rowSpace, free, freeSpace) {
      assertRowId(id);
      assertRowId(free.id);
      // As a space's deleteTransaction with its other side: one background write.
      const batch = writeBatch(db);
      batch.delete(rowRef(rowSpace, id));
      batch.update(rowRef(freeSpace, free.id), clean(free.patch));
      batch.commit().catch((e) => {
        console.error('Write failed', e);
        const message = rejectedWriteMessage(e, 'delete the transaction');
        if (message) notices.onRejected?.(message);
      });
    },
    async restoreTransaction({ id, ...data }, rowSpace, relink, relinkSpace) {
      assertRowId(id);
      assertRowId(relink.id);
      // As a space's restoreTransaction: only the fields the rules take, in one background write.
      const kept = Object.fromEntries(Object.entries(data).filter(([key]) => TRANSACTION_FIELDS.has(key)));
      const batch = writeBatch(db);
      batch.set(rowRef(rowSpace, id), clean(kept));
      batch.update(rowRef(relinkSpace, relink.id), clean(relink.patch));
      batch.commit().catch((e) => {
        console.error('Write failed', e);
        const message = rejectedWriteMessage(e, 'put back the transaction');
        if (message) notices.onRejected?.(message);
      });
    },
  };
}

/**
 * One space's store: the user's own data under users/{uid}, or with `space`, a business's under businesses/{id}
 * (space-store.ts). Security rules let the user into the first, and into a business's as far as their role there
 * allows. See firestore.rules. The profile and the receipt log are only ever the user's own.
 */
export function createFirestoreStore(db: Firestore, uid: string, notices: WriteNotices = {}, app?: FirebaseApp, space: SpaceKey = PERSONAL): PersonalStore {
  const userRef = doc(db, 'users', uid);
  const base = spaceBase(uid, space);
  const businessSpace = space !== PERSONAL;
  const col = (
    name:
      | 'accounts'
      | 'categories'
      | 'rules'
      | 'transactions'
      | 'imports'
      | 'receipts'
      | 'invoices'
      | 'invoicePayments'
      | 'creditNotes'
      | 'webhookSecrets'
      | 'receiptLog'
      | 'receiptScans'
      | ProjectKind
  ) =>
    collection(db, base, name);
  // A business's space can close to the user (they're removed from it): its watches then show it as empty, rather
  // than leave the merged view waiting for it. Their own space's watches are as they always were.
  const spaceFailed = <T,>(what: string, cb: (rows: T[]) => void) =>
    businessSpace
      ? (e: unknown) => {
          console.error(`Watching a business's ${what} failed`, e);
          cb([]);
        }
      : undefined;
  const { onUnsynced, onRejected } = notices;
  let unsyncedNoticed = false;

  /**
   * For a write that needs no server read. Firestore applies it to the local cache, and the listeners,
   * at once, but settles its promise only when the server confirms it, which offline can be never, so
   * an editor waiting on it would never close. A later rejection (e.g. a rules denial) rolls the
   * local change back, so the screens show what's really stored, and onRejected says so: the caller
   * has moved on by then. `action` names the write for that message ("save your settings").
   */
  function inBackground(write: Promise<unknown>, action: string) {
    const timer = setTimeout(() => {
      if (unsyncedNoticed || !onUnsynced) return;
      unsyncedNoticed = true;
      onUnsynced();
    }, UNSYNCED_AFTER_MS);
    write
      .catch((e) => {
        console.error('Write failed', e);
        const message = rejectedWriteMessage(e, action);
        if (message) onRejected?.(message);
      })
      .finally(() => {
        // The server answered, so it's reachable again.
        clearTimeout(timer);
        unsyncedNoticed = false;
      });
  }

  async function commitInChunks(ops: ((batch: ReturnType<typeof writeBatch>) => void)[]) {
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db);
      ops.slice(i, i + BATCH_LIMIT).forEach((op) => op(batch));
      await batch.commit();
    }
  }

  /** Like commitInChunks, but a group's writes always go in the same batch, so a failure never leaves half of one. */
  async function commitInGroups(groups: ((batch: ReturnType<typeof writeBatch>) => void)[][]) {
    const chunks: ((batch: ReturnType<typeof writeBatch>) => void)[][] = [];
    for (const group of groups) {
      const last = chunks[chunks.length - 1];
      if (last && last.length + group.length <= BATCH_LIMIT) last.push(...group);
      else chunks.push([...group]);
    }
    for (const chunk of chunks) {
      const batch = writeBatch(db);
      chunk.forEach((op) => op(batch));
      await batch.commit();
    }
  }

  /** Read online: what's read decides what's written. Ones that don't exist are left out. */
  async function transactionsById(ids: string[]) {
    const snaps = await Promise.all(chunked(ids, IN_LIMIT).map((chunk) => getDocsOnline(query(col('transactions'), where(documentId(), 'in', chunk)))));
    return snaps.flatMap((s) => s.docs.map((d) => fromDoc<Transaction>(d)));
  }

  /**
   * Delete these rows, and free the other sides linked to them in other accounts or imports as unlinking frees
   * them (freePartners), each in the same batch as the row it links to: a side left linked to a row that's gone
   * would never be suggested again, and would count as an internal transfer for good.
   */
  async function deleteRowsFreeingPartners(rows: QueryDocumentSnapshot<DocumentData>[]) {
    const deleted = rows.map((d) => fromDoc<Transaction>(d));
    const partnerIds = partnerIdsOutside(deleted);
    const [partners, categories] = partnerIds.length
      ? await Promise.all([transactionsById(partnerIds), getDocsOnline(col('categories')).then((s) => s.docs.map((d) => fromDoc<Category>(d)))])
      : [[], []];
    const freed = freePartners(deleted, partners, categories);
    await commitInGroups(
      rows.map((d) => [
        (b: ReturnType<typeof writeBatch>) => b.delete(d.ref),
        ...freed.filter((f) => f.of === d.id).map((f) => (b: ReturnType<typeof writeBatch>) => b.update(doc(col('transactions'), f.id), f.patch)),
      ])
    );
  }

  /**
   * Watch a collection the app only reads: a failure (the rules not deployed yet, say) shows as none, and onError
   * runs so a screen counting on them can say so. An invoice's, payment's or credit note's stored `id` (the
   * platform's) replaces its document ID (`<businessId>:<id>`) in fromDoc. A payment the platform reversed
   * (`reversedAt`) and a void credit note are left out: they no longer count anywhere. (A void invoice stays: it's
   * listed as void.)
   */
  function watchAll<T>(name: 'invoices' | 'invoicePayments' | 'creditNotes', cb: (rows: T[]) => void, onError?: () => void) {
    const counts = (row: { reversedAt?: unknown; status?: unknown }) => row.reversedAt == null && !(name === 'creditNotes' && row.status === 'void');
    return onSnapshot(
      col(name),
      (s) => cb(s.docs.map((d) => fromDoc<T & { reversedAt?: unknown; status?: unknown }>(d)).filter(counts)),
      (e) => {
        console.error(`Watching ${name} failed`, e);
        cb([]);
        onError?.();
      }
    );
  }

  /**
   * The receipt log is typed into fast (amount, Enter, amount, Enter…), and with the persistent cache Firestore can
   * show a local write well after it's made, on a cold start most of all: an edit of "the last entry" would then pick
   * the wrong one. So this store's own writes are laid over the snapshot at once and kept there until the server
   * answers. A rejected write drops out, and the snapshot shows what's really stored. null: deleted.
   */
  const logOverlay = new Map<string, { entry: ReceiptLogEntry | null; token: object }>();
  let logSnapshot: ReceiptLogEntry[] | null = null;
  const logWatchers = new Set<(entries: ReceiptLogEntry[]) => void>();
  /**
   * The last createdAt given to an entry added here. Two adds in the same millisecond would tie, and sortEntries
   * would then order them by their random IDs, so ↑ could edit the older one. Each add is stamped at least 1 ms
   * after the one before.
   */
  let lastCreatedAt = 0;

  function currentLog(): ReceiptLogEntry[] {
    const byId = new Map((logSnapshot ?? []).map((e) => [e.id, e]));
    for (const [id, { entry }] of logOverlay) {
      if (entry) byId.set(id, entry);
      else byId.delete(id);
    }
    return sortEntries([...byId.values()]);
  }

  function publishLog() {
    if (!logSnapshot) return;
    const entries = currentLog();
    logWatchers.forEach((cb) => cb(entries));
  }

  function trackLog(id: string, entry: ReceiptLogEntry | null, write: Promise<unknown>, action: string) {
    inBackground(write, action);
    overlayLog(id, entry, write);
  }

  /** Shows the entry as `write` leaves it until the write is done (trackLog, for a write whose failure is reported elsewhere). */
  function overlayLog(id: string, entry: ReceiptLogEntry | null, write: Promise<unknown>) {
    const token = {};
    logOverlay.set(id, { entry, token });
    publishLog();
    write
      .catch(() => undefined)
      .finally(() => {
        // A newer write to the same entry keeps its own.
        if (logOverlay.get(id)?.token !== token) return;
        logOverlay.delete(id);
        publishLog();
      });
  }

  /** A business's invoice sync secret: businesses/{id}/secrets/webhook in its own space, users/{uid}/webhookSecrets/{id} before. */
  const secretRef = (businessId: string) => (businessSpace ? doc(db, base, 'secrets', 'webhook') : doc(col('webhookSecrets'), businessId));

  function receiptLogData(e: Omit<ReceiptLogEntry, 'id'>) {
    if (!isValidEntry(e)) throw new Error('That receipt can’t be saved: check the year and the amount.');
    if (e.receipt && overlongField(e.receipt)) throw new Error('That receipt can’t be saved: one of its details is too long.');
    // Not assigned is left unset, as on entries logged before receipts had a business; so are a month, a note and
    // a scan the entry doesn't have.
    return {
      year: e.year,
      categoryId: e.categoryId,
      cents: e.cents,
      ...(e.businessId ? { businessId: e.businessId } : {}),
      ...(e.month ? { month: e.month } : {}),
      ...(e.note?.trim() ? { note: e.note.trim() } : {}),
      ...(e.scanId ? { scanId: e.scanId } : {}),
      ...(e.linkedScanIds?.length ? { linkedScanIds: e.linkedScanIds } : {}),
      ...(e.receipt ? { receipt: e.receipt } : {}),
      ...(e.refundOf ? { refundOf: e.refundOf } : {}),
      createdAt: e.createdAt,
    };
  }

  /** An entry's scans and what was confirmed from them, as `e` has them (unset when it has none): for an updateDoc. */
  function logPatch(e: ReceiptLogEntry) {
    return {
      scanId: e.scanId ?? deleteField(),
      linkedScanIds: e.linkedScanIds?.length ? e.linkedScanIds : deleteField(),
      receipt: e.receipt ?? deleteField(),
    };
  }

  /** Calls a scanning function; its errors as messages for people. */
  async function callScan<T>(name: 'scanReceipts' | 'checkScanBatches', data: unknown): Promise<T> {
    if (!app) throw new Error('Scanning receipts needs a signed-in account.');
    try {
      const { getFunctions, httpsCallable } = await loadFunctions();
      // Longer than the function's own limit, so the app doesn't give up on a read that's still going.
      const { data: result } = await httpsCallable(getFunctions(app, FUNCTIONS_REGION), name, { timeout: name === 'scanReceipts' ? 310_000 : 550_000 })(data);
      return result as T;
    } catch (e) {
      throw new Error(receiptErrorMessage(e));
    }
  }

  return {
    async ensureSetup(displayName) {
      const snap = await getDoc(userRef);
      if (snap.exists()) return;
      const batch = writeBatch(db);
      // Clipped: a provider's name (or an email's) can be longer than firestore.rules takes. A new user's businesses
      // start in spaces of their own (shared businesses): there's nothing to migrate.
      const profile: Profile = { displayName: displayName.slice(0, MAX_NAME_LENGTH), monthlyIncomeCents: null, targets: DEFAULT_TARGETS, layout: 2, createdAt: Date.now() };
      batch.set(userRef, profile);
      for (const c of defaultCategories()) {
        const { id, ...data } = c;
        batch.set(doc(col('categories'), id), data);
      }
      await batch.commit();
    },

    watchProfile(cb) {
      return onSnapshot(userRef, (s) => cb(s.exists() ? (s.data() as Profile) : null));
    },
    watchAccounts(cb) {
      return onSnapshot(query(col('accounts'), orderBy('createdAt')), (s) => cb(s.docs.map((d) => fromDoc<Account>(d))), spaceFailed('accounts', cb));
    },
    watchCategories(cb) {
      return onSnapshot(query(col('categories'), orderBy('order')), (s) => cb(s.docs.map((d) => fromDoc<Category>(d))), spaceFailed('categories', cb));
    },
    watchRules(cb) {
      return onSnapshot(col('rules'), (s) => cb(s.docs.map((d) => fromDoc<Rule>(d))), spaceFailed('rules', cb));
    },
    watchImports(cb) {
      return onSnapshot(query(col('imports'), orderBy('createdAt', 'desc')), (s) => cb(s.docs.map((d) => fromDoc<ImportBatch>(d))), spaceFailed('imports', cb));
    },
    watchTransactions(range: DateRange, cb) {
      const q = query(col('transactions'), where('date', '>=', range.from), where('date', '<=', range.to), orderBy('date', 'desc'));
      // Only the rows that changed are read again: the others keep their objects, so screens' memos built on
      // them hold, and one categorized row doesn't mean decoding a year of them.
      const rows = new Map<string, Transaction>();
      return onSnapshot(
        q,
        (s) => {
          for (const change of s.docChanges()) {
            if (change.type === 'removed') rows.delete(change.doc.id);
            else rows.set(change.doc.id, fromDoc<Transaction>(change.doc));
          }
          cb(s.docs.map((d) => rows.get(d.id) ?? fromDoc<Transaction>(d)));
        },
        spaceFailed('transactions', cb)
      );
    },
    async getTransaction(id) {
      assertRowId(id);
      const snap = await getDoc(doc(col('transactions'), id));
      return snap.exists() ? ({ id: snap.id, ...snap.data() } as Transaction) : null;
    },
    async putTransaction({ id, ...data }) {
      assertRowId(id);
      // Awaited, unlike other writes: a row moved here is deleted from where it was only once this is stored, so a
      // refused or lost write can't take the row with it. A move between spaces needs a connection, like an import.
      const write = setDoc(doc(col('transactions'), id), clean(data));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Couldn’t reach the server, so the transaction wasn’t moved. Check your connection and try again.')), MOVE_WRITE_MS);
      });
      try {
        await Promise.race([write, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
    async getTransactionsOn(dates) {
      // Only one field filtered, so the automatic single-field index serves it (no composite index).
      const snaps = await Promise.all(chunked(dates, IN_LIMIT).map((chunk) => getDocsOnline(query(col('transactions'), where('date', 'in', chunk)))));
      return snaps.flatMap((s) => s.docs.map((d) => fromDoc<Transaction>(d)));
    },
    getTransactionsById: transactionsById,
    async getLinkedTransactions() {
      // One field filtered, so the automatic single-field index serves it. A row never linked has no transferId and isn't read.
      const snap = await getDocsOnline(query(col('transactions'), where('transferId', '!=', null)));
      return snap.docs.map((d) => fromDoc<Transaction>(d));
    },
    async getAccountTransactions(accountId) {
      // One field filtered, as deleteAccount reads them: the automatic single-field index serves it.
      const snap = await getDocsOnline(query(col('transactions'), where('accountId', '==', accountId)));
      return snap.docs.map((d) => fromDoc<Transaction>(d));
    },

    async updateProfile(patch) {
      inBackground(setDoc(userRef, clean(patch), { merge: true }), 'save your settings');
    },

    async saveAccount({ id, ...data }) {
      const accountId = id ?? randomId();
      const ref = doc(col('accounts'), accountId);
      inBackground(id ? updateDoc(ref, clean(data)) : setDoc(ref, { ...data, createdAt: Date.now() }), id ? 'save the account' : 'add the account');
      return accountId;
    },
    async updateAccount(id, patch) {
      // updateDoc, not a merging setDoc: that would bring back an account deleted meanwhile, holding only this patch.
      inBackground(updateDoc(doc(col('accounts'), id), clean(patch)), 'save the account');
    },
    async deleteAccount(id) {
      const [txs, imports] = await Promise.all([
        getDocsOnline(query(col('transactions'), where('accountId', '==', id))),
        getDocsOnline(query(col('imports'), where('accountId', '==', id))),
      ]);
      await deleteRowsFreeingPartners(txs.docs);
      await commitInChunks(imports.docs.map((d) => (b) => b.delete(d.ref)));
      await deleteDoc(doc(col('accounts'), id));
    },

    async saveCategory({ id, ...data }) {
      const categoryId = id ?? randomId();
      inBackground(setDoc(doc(col('categories'), categoryId), clean(data), { merge: true }), 'save the category');
      return categoryId;
    },
    async deleteCategory(id) {
      const [txs, rules] = await Promise.all([
        getDocsOnline(query(col('transactions'), where('categoryId', '==', id))),
        getDocsOnline(query(col('rules'), where('categoryId', '==', id))),
      ]);
      await commitInChunks([
        // Not a mirror: the rules refuse the app's writes to one, and the trigger clears it from its payer's row.
        ...txs.docs.filter((d) => !isMirror(fromDoc<Transaction>(d))).map((d) => (b: ReturnType<typeof writeBatch>) => b.update(d.ref, { categoryId: null })),
        ...rules.docs.map((d) => (b: ReturnType<typeof writeBatch>) => b.delete(d.ref)),
      ]);
      await deleteDoc(doc(col('categories'), id));
    },

    async saveRule(pattern, categoryId, side) {
      // One rule per pattern and side: the ID is derived from them, so re-saving overwrites.
      const id = ruleId(pattern, side) || randomId();
      inBackground(setDoc(doc(col('rules'), id), { pattern, categoryId, createdAt: Date.now() }), 'save the rule');
    },
    async deleteRule(id) {
      inBackground(deleteDoc(doc(col('rules'), id)), 'delete the rule');
    },

    async addTransactions(transactions, batch) {
      if (transactions.length === 0) return { added: 0, skipped: 0, importId: null };
      // Look the IDs up directly. A query on the file's date range would miss one whose date
      // the user has since edited, and set() would then wipe its category and notes. Manual IDs are
      // random and need no lookup, so adding one by hand still works offline.
      const ids = transactions.filter((t) => t.source !== 'manual').map((t) => t.id);
      const existing = await Promise.all(chunked(ids, IN_LIMIT).map((chunk) => getDocsOnline(query(col('transactions'), where(documentId(), 'in', chunk)))));
      const existingIds = new Set(existing.flatMap((s) => s.docs.map((d) => d.id)));
      const fresh = transactions.filter((t) => !existingIds.has(t.id));
      const now = Date.now();
      const record = batch ? importRecord(batch, fresh, randomId(), now) : null;
      const ops = fresh.map((t) => (b: ReturnType<typeof writeBatch>) => {
        const { id, ...data } = t;
        // A row added back without a batch keeps the import it came from, as the memory store's does.
        b.set(doc(col('transactions'), id), clean({ ...data, importId: record?.id ?? data.importId, createdAt: now }));
      });
      if (record) {
        const { id, ...data } = record;
        // In the first chunk: if a later one fails, the rows already written can still be undone.
        ops.unshift((b) => b.set(doc(col('imports'), id), data));
      }
      const commit = commitInChunks(ops);
      // An import already needs the server, and waits for it so a rejected batch shows. A manual add is a pure write.
      if (ids.length) await commit;
      else inBackground(commit, 'add the transaction');
      return { added: fresh.length, skipped: transactions.length - fresh.length, importId: record?.id ?? null };
    },
    async undoImport(id) {
      // Read online, like deleteAccount: the cache holds only the rows this device has loaded.
      const [txs, records] = await Promise.all([
        getDocsOnline(query(col('transactions'), where('importId', '==', id))),
        getDocsOnline(query(col('imports'), where(documentId(), '==', id))),
      ]);
      const record = records.docs[0] ? fromDoc<ImportBatch>(records.docs[0]) : null;
      // An added side that has become more than the import's (goesWithImport) stays, freed if its row goes.
      const gone = new Set(txs.docs.filter((d) => goesWithImport(fromDoc<Transaction>(d), record)).map((d) => d.id));
      await deleteRowsFreeingPartners(txs.docs.filter((d) => gone.has(d.id)));
      const kept = txs.docs.filter((d) => !gone.has(d.id)).map((d) => fromDoc<Transaction>(d)).filter((t) => t.statementRowId);
      if (kept.length) {
        // One kept because a statement was found to have it is that statement's import's row from now on
        // (sidesTakenOver). Before the record goes, so a failed write leaves the undo to try again.
        const accountIds = [...new Set(kept.map((t) => t.accountId))];
        const snaps = await Promise.all(chunked(accountIds, IN_LIMIT).map((chunk) => getDocsOnline(query(col('imports'), where('accountId', 'in', chunk)))));
        const others = snaps.flatMap((s) => s.docs.map((d) => fromDoc<ImportBatch>(d))).filter((b) => b.id !== id);
        await commitInChunks(sidesTakenOver(kept, others).map((o) => (b) => b.update(doc(col('transactions'), o.id), { importId: o.importId })));
      }
      if (record?.accountChange) {
        // Before the record goes, so a failed write leaves the undo to try again.
        const accounts = await getDocsOnline(query(col('accounts'), where(documentId(), '==', record.accountId)));
        const restore = accounts.docs[0] ? accountRestore(fromDoc<Account>(accounts.docs[0]), record.accountChange) : null;
        if (restore) {
          const unset = Object.fromEntries(restore.unset.map((k) => [k, deleteField()]));
          // updateDoc, like updateAccount: an account deleted meanwhile stays deleted.
          await updateDoc(doc(col('accounts'), record.accountId), { ...restore.set, ...unset });
        }
      }
      if (record?.statementRows) {
        // The added transfer sides it found to be its rows aren't those rows any more. Also before the record goes.
        const ids = Object.keys(record.statementRows);
        const snaps = await Promise.all(chunked(ids, IN_LIMIT).map((chunk) => getDocsOnline(query(col('transactions'), where(documentId(), 'in', chunk)))));
        // Not one just deleted with it: there's no document left to update.
        const clear = statementRowsToClear(record, snaps.flatMap((s) => s.docs.map((d) => fromDoc<Transaction>(d)))).filter((txId) => !gone.has(txId));
        await commitInChunks(clear.map((txId) => (b) => b.update(doc(col('transactions'), txId), { statementRowId: deleteField() })));
      }
      await deleteDoc(doc(col('imports'), id));
    },
    async updateTransaction(id, patch) {
      assertRowId(id);
      inBackground(updateDoc(doc(col('transactions'), id), clean(patch)), 'save the transaction');
    },
    async updateTransactions(writes) {
      writes.forEach((w) => assertRowId(w.id));
      // Every batch at once, as recategorize does.
      for (const chunk of chunked(writes, BATCH_LIMIT)) {
        const batch = writeBatch(db);
        chunk.forEach(({ id, patch }) => batch.update(doc(col('transactions'), id), clean(patch)));
        inBackground(batch.commit(), 'save the transactions');
      }
    },
    async addTransferSide(side, original) {
      assertRowId(original.id);
      // Read online, as an import does: set() on a side that's there would wipe its category and notes.
      const [existing] = await transactionsById([side.id]);
      if (existing?.transferId && existing.transferId !== side.transferId) throw new Error(SIDE_TAKEN);
      const batch = writeBatch(db);
      const { id, ...data } = side;
      if (existing) batch.update(doc(col('transactions'), id), { transferId: side.transferId });
      else batch.set(doc(col('transactions'), id), clean({ ...data, createdAt: Date.now() }));
      batch.update(doc(col('transactions'), original.id), clean(original.patch));
      // Awaited, as an import is: it needed the server already, and a rejected one then shows.
      await batch.commit();
    },
    async recategorize(ids, categoryId) {
      ids.forEach(assertRowId);
      // Issue every batch at once: commitInChunks holds each back until the server confirms the one before.
      for (const chunk of chunked(ids, BATCH_LIMIT)) {
        const batch = writeBatch(db);
        chunk.forEach((id) => batch.update(doc(col('transactions'), id), { categoryId }));
        inBackground(batch.commit(), 'recategorize the transactions');
      }
    },
    async canReadReceipts() {
      if (!app) return false;
      try {
        return (await getDoc(doc(db, 'receiptReaders', uid))).exists();
      } catch {
        return false;
      }
    },
    async readReceipt(transactionId, file) {
      if (!app) throw new Error('Reading receipts needs a signed-in account.');
      assertRowId(transactionId);
      const receiptId = randomId();
      const path = `${base}/receipts/${receiptId}`;
      try {
        const [{ deleteObject, getStorage, ref, uploadBytes }, { getFunctions, httpsCallable }] = await Promise.all([loadStorage(), loadFunctions()]);
        const fileRef = ref(getStorage(app), path);
        await uploadBytes(fileRef, file.blob, { contentType: file.contentType });
        // Awaited: the function reads it from the server. The function, not the app, links the transaction to
        // it (a first receipt once claimed, a replacement once read), so a refused or failed read leaves any
        // earlier receipt linked. A file no document names is deleted here if it can be (the daily sweep otherwise).
        await setDoc(doc(col('receipts'), receiptId), { transactionId, path, contentType: file.contentType, status: 'pending', createdAt: Date.now() }).catch(
          async (e: unknown) => {
            await deleteObject(fileRef).catch(() => undefined);
            throw e;
          }
        );
        // Longer than the function's own 300 s limit, so the app doesn't give up on a read that's still going.
        const { data } = await httpsCallable(getFunctions(app, FUNCTIONS_REGION), 'readReceipt', { timeout: 310_000 })(businessSpace ? { receiptId, businessId: space } : { receiptId });
        const result = parseReceiptResult((data as { result?: unknown } | null)?.result);
        if (!result) throw new Error('The receipt couldn’t be read. Try a clearer photo.');
        return { receiptId, result };
      } catch (e) {
        throw new Error(receiptErrorMessage(e));
      }
    },
    async getReceipt(receiptId) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(receiptId)) return null;
      const snap = await getDoc(doc(col('receipts'), receiptId));
      return snap.exists() ? parseSavedReceipt(snap.data()) : null;
    },
    watchReceiptTaxes(cb) {
      // Watched, not read once: a row's first receipt is linked when its read starts, and its result comes later.
      // One field filtered, so the automatic single-field index serves it.
      return onSnapshot(
        query(col('receipts'), where('status', '==', 'read')),
        (s) => {
          const taxes: ReceiptTaxes = new Map();
          for (const d of s.docs) {
            const saved = parseSavedReceipt(d.data());
            if (saved?.result) taxes.set(d.id, { taxCents: saved.result.taxCents, currency: saved.result.currency });
          }
          cb(taxes);
        },
        // The return then estimates, as with no receipts.
        (e) => {
          console.error('Watching receipts’ tax failed', e);
          cb(new Map());
        }
      );
    },
    async receiptUrl(receiptId) {
      if (!app) return null;
      try {
        const { getDownloadURL, getStorage, ref } = await loadStorage();
        return await getDownloadURL(ref(getStorage(app), `${base}/receipts/${receiptId}`));
      } catch {
        return null;
      }
    },
    async deleteTransaction(id, free) {
      assertRowId(id);
      if (!free) return inBackground(deleteDoc(doc(col('transactions'), id)), 'delete the transaction');
      assertRowId(free.id);
      // Both or neither: the server may turn down the other side's write (a row it can't change) and not the delete.
      const batch = writeBatch(db);
      batch.delete(doc(col('transactions'), id));
      batch.update(doc(col('transactions'), free.id), clean(free.patch));
      inBackground(batch.commit(), 'delete the transaction');
    },
    async restoreTransaction({ id, ...data }, relink) {
      assertRowId(id);
      if (relink) assertRowId(relink.id);
      // Only the fields firestore.rules lets a transaction have: a field an older version wrote and the rules no
      // longer take would fail the whole write.
      const kept = Object.fromEntries(Object.entries(data).filter(([key]) => TRANSACTION_FIELDS.has(key)));
      // Queued after the delete it takes back, so it lands after it even offline.
      const batch = writeBatch(db);
      batch.set(doc(col('transactions'), id), clean(kept));
      if (relink) batch.update(doc(col('transactions'), relink.id), clean(relink.patch));
      inBackground(batch.commit(), 'put back the transaction');
    },

    watchInvoices: (cb, onError) => watchAll<Invoice>('invoices', cb, onError),
    watchInvoicePayments: (cb, onError) => watchAll<InvoicePayment>('invoicePayments', cb, onError),
    watchCreditNotes: (cb, onError) => watchAll<CreditNote>('creditNotes', cb, onError),
    invoiceWebhookUrl(businessId) {
      const projectId = db.app.options.projectId;
      // A business in a space of its own is found by its ID alone; one still in the profile, by whose it is too.
      return projectId ? webhookUrl(projectId, businessId, FUNCTIONS_REGION, businessSpace ? undefined : uid) : null;
    },
    async setWebhookSecret(businessId, secret) {
      // Awaited, unlike other writes: a secret shown but never stored would make every request fail.
      const write = setDoc(secretRef(businessId), { secret, createdAt: Date.now() });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Couldn’t reach the server to save the secret. Check your connection, then make a new one: this one may or may not have been saved.')),
          SECRET_WRITE_MS
        );
      });
      try {
        await Promise.race([write, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
    async deleteWebhookSecret(businessId) {
      inBackground(deleteDoc(secretRef(businessId)), 'delete the invoice sync secret');
    },

    watchReceiptLog(cb, onError) {
      logWatchers.add(cb);
      if (logSnapshot) cb(currentLog());
      const unsubscribe = onSnapshot(
        col('receiptLog'),
        (s) => {
          logSnapshot = s.docs.map((d) => fromDoc<ReceiptLogEntry>(d)).filter(isValidEntry);
          publishLog();
        },
        (e) => {
          console.error('Watching the receipt log failed', e);
          onError?.('Couldn’t load your receipts. Check your connection and reload.');
        }
      );
      return () => {
        logWatchers.delete(cb);
        unsubscribe();
        if (logWatchers.size === 0) logSnapshot = null;
      };
    },
    async addReceiptLogEntry(entry) {
      const ref = doc(col('receiptLog'));
      const data = receiptLogData({ ...entry, createdAt: Math.max(Date.now(), lastCreatedAt + 1) });
      lastCreatedAt = data.createdAt;
      trackLog(ref.id, { id: ref.id, ...data }, setDoc(ref, data), 'save the receipt');
      return ref.id;
    },
    async updateReceiptLogEntry(id, patch) {
      const current = currentLog().find((e) => e.id === id);
      if (!current) return;
      const data = receiptLogData({ ...current, ...patch });
      // updateDoc: an entry deleted meanwhile (in another tab) stays deleted. A month, note, scan, receipt or refund
      // link only when the patch changes it: written back from this tab's copy, a stale one would wipe a receipt
      // confirmed on another device.
      const optional = ['month', 'note', 'scanId', 'linkedScanIds', 'receipt', 'refundOf'] as const;
      const fields = {
        year: data.year,
        categoryId: data.categoryId,
        cents: data.cents,
        businessId: data.businessId ?? deleteField(),
        ...Object.fromEntries(optional.filter((key) => key in patch).map((key) => [key, data[key] ?? deleteField()])),
      };
      trackLog(id, { id, ...data }, updateDoc(doc(col('receiptLog'), id), fields), 'save the receipt');
    },
    async deleteReceiptLogEntry(id) {
      trackLog(id, null, deleteDoc(doc(col('receiptLog'), id)), 'delete the receipt');
    },
    async putReceiptLogEntries(entries) {
      const rows = entries.map((e) => ({ id: e.id, data: receiptLogData(e) }));
      // Every batch at once, as recategorize does: commitInChunks would hold each back until the server confirmed the last.
      for (const chunk of chunked(rows, BATCH_LIMIT)) {
        const batch = writeBatch(db);
        chunk.forEach(({ id, data }) => batch.set(doc(col('receiptLog'), id), data));
        const write = batch.commit();
        chunk.forEach(({ id, data }) => {
          const token = {};
          logOverlay.set(id, { entry: { id, ...data }, token });
          write
            .catch(() => undefined)
            .finally(() => {
              if (logOverlay.get(id)?.token === token) logOverlay.delete(id);
            });
        });
        inBackground(write, 'import the receipts');
        void write.catch(() => undefined).finally(publishLog);
      }
      publishLog();
    },

    watchReceiptScans(cb, onError) {
      if (!app) {
        cb([]);
        return () => undefined;
      }
      return onSnapshot(
        col('receiptScans'),
        (s) => cb(s.docs.flatMap((d) => parseScan(d.id, d.data()) ?? []).sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))),
        (e) => {
          console.error('Watching scanned receipts failed', e);
          onError?.('Couldn’t load your scanned receipts. Check your connection and reload.');
        }
      );
    },
    async uploadScan(file, hint, onProgress) {
      if (!app) throw new Error('Scanning receipts needs a signed-in account.');
      if (!/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error('That file couldn’t be read.');
      const scanDoc = doc(col('receiptScans'), file.sha256);
      // From the server when it can be: a scan deleted on another device shouldn't count as already uploaded.
      const onServer = () => getDocsFromServer(query(col('receiptScans'), where(documentId(), '==', file.sha256))).catch(() => null);
      const existing = await onServer();
      const found = existing ? existing.docs[0] : await getDoc(scanDoc);
      if (found?.exists()) {
        // Uploaded before but never read (or its read was cut off): its file is there, so picking it again reads it.
        const scan = parseScan(found.id, found.data());
        if (!scan || !isStuck(scan, Date.now())) return 'duplicate';
        onProgress?.(1);
        return 'uploaded';
      }
      const path = `users/${uid}/receiptScans/${file.sha256}`;
      try {
        const { deleteObject, getStorage, ref, uploadBytesResumable } = await loadStorage();
        const fileRef = ref(getStorage(app), path);
        await new Promise<void>((resolve, reject) => {
          const task = uploadBytesResumable(fileRef, file.blob, { contentType: file.contentType });
          task.on('state_changed', (snap) => onProgress?.(snap.totalBytes ? snap.bytesTransferred / snap.totalBytes : 0), reject, () => resolve());
        });
        // Awaited: the function reads it from the server. A file no document names is deleted here if it can be. One
        // whose document is there after all was the same file uploaded at once (picked twice): that upload wrote first,
        // its document names this file, so it stays and this one is a duplicate.
        return await setDoc(scanDoc, {
          fileName: file.name.slice(0, 200) || 'receipt',
          path,
          contentType: file.contentType,
          bytes: file.blob.size,
          status: 'uploaded',
          review: 'needs_review',
          createdAt: Date.now(),
          ...(hint ? { hint } : {}),
        }).then(
          () => 'uploaded' as const,
          async (e: unknown) => {
            const now = await onServer();
            if (now?.docs.length) return 'duplicate' as const;
            if (now) await deleteObject(fileRef).catch(() => undefined);
            throw e;
          }
        );
      } catch (e) {
        throw new Error(receiptErrorMessage(e));
      }
    },
    async scanReceipts(scanIds, model, mode) {
      if (mode === 'batch') {
        await callScan('scanReceipts', { scanIds, model, mode });
        return { costMicros: 0 };
      }
      let costMicros = 0;
      for (const id of scanIds) {
        const result = await callScan<{ results?: { costMicros?: number }[] }>('scanReceipts', { scanIds: [id], model, mode });
        costMicros += result.results?.reduce((s, r) => s + (r.costMicros ?? 0), 0) ?? 0;
      }
      return { costMicros };
    },
    async checkScanBatches() {
      await callScan('checkScanBatches', {});
    },
    async confirmScan(scanId, entryId, entry) {
      const log = currentLog();
      const current = entryId ? log.find((e) => e.id === entryId) : null;
      if (entryId && !current) throw new Error('That receipt isn’t in the log any more.');
      const id = entryId ?? doc(col('receiptLog')).id;
      const createdAt = current?.createdAt ?? Math.max(Date.now(), lastCreatedAt + 1);
      if (!current) lastCreatedAt = createdAt;
      const data = receiptLogData({ ...(current ?? {}), ...entry, scanId, createdAt });
      const changes = confirmChanges(log, id, scanId, entry.linkedScanIds ?? []);
      const batch = writeBatch(db);
      batch.set(doc(col('receiptLog'), id), data);
      for (const s of changes.confirmed) batch.update(doc(col('receiptScans'), s), { review: 'confirmed', entryId: id });
      for (const s of changes.released) batch.update(doc(col('receiptScans'), s), { review: 'needs_review', entryId: null });
      for (const e of changes.others) batch.update(doc(col('receiptLog'), e.id), logPatch(e));
      const write = batch.commit();
      trackLog(id, { id, ...data }, write, 'confirm the receipt');
      for (const e of changes.others) overlayLog(e.id, e, write);
      return id;
    },
    async unconfirmScan(scanId, entryId) {
      const changes = unconfirmChanges(currentLog(), scanId, entryId);
      const batch = writeBatch(db);
      for (const s of changes.released) batch.update(doc(col('receiptScans'), s), { review: 'needs_review', entryId: null });
      for (const e of changes.others) batch.update(doc(col('receiptLog'), e.id), logPatch(e));
      const write = batch.commit();
      inBackground(write, 'take the scan off the receipt');
      for (const e of changes.others) overlayLog(e.id, e, write);
    },
    async refileScan(scanId, hint) {
      inBackground(updateDoc(doc(col('receiptScans'), scanId), { hint: hint ?? null }), 'refile the scan');
    },
    async turnScan(scanId, rotation) {
      inBackground(updateDoc(doc(col('receiptScans'), scanId), { rotation }), 'turn the receipt');
    },
    async keepScan(scanId) {
      inBackground(updateDoc(doc(col('receiptScans'), scanId), { kept: true }), 'keep the scan');
    },
    async deleteScan(scanId) {
      if (!app) return;
      // The entries keep what was confirmed from it.
      for (const e of deletedScanChanges(currentLog(), scanId)) trackLog(e.id, e, updateDoc(doc(col('receiptLog'), e.id), logPatch(e)), 'save the receipt');
      const { deleteObject, getStorage, ref } = await loadStorage();
      await deleteObject(ref(getStorage(app), `users/${uid}/receiptScans/${scanId}`)).catch(() => undefined);
      inBackground(deleteDoc(doc(col('receiptScans'), scanId)), 'delete the scan');
    },
    async scanUrl(scanId) {
      if (!app) return null;
      try {
        const { getDownloadURL, getStorage, ref } = await loadStorage();
        return await getDownloadURL(ref(getStorage(app), `users/${uid}/receiptScans/${scanId}`));
      } catch {
        return null;
      }
    },

    watchProjectDocs<K extends ProjectKind>(kind: K, cb: (rows: ProjectDocs[K][]) => void, onError?: (message: string) => void) {
      const valid = PROJECT_VALIDATORS[kind] as (row: ProjectDocs[K]) => boolean;
      return onSnapshot(
        col(kind),
        (s) => cb(s.docs.map((d) => normalizeProjectDoc(kind, fromDoc<ProjectDocs[K]>(d))).filter(valid)),
        (e) => {
          console.error(`Watching ${kind} failed`, e);
          onError?.('Couldn’t load your projects. Check your connection and reload.');
        }
      );
    },
    async writeProjectDocs(writes) {
      // Every document checked first, so nothing is written when one would be refused.
      const ops = writes.map((w) => ('put' in w ? { ref: doc(col(w.kind), w.put.id), data: projectDocData(w.kind, w.put) } : { ref: doc(col(w.kind), w.delete), data: null }));
      for (const chunk of chunked(ops, BATCH_LIMIT)) {
        const batch = writeBatch(db);
        chunk.forEach(({ ref, data }) => (data ? batch.set(ref, data) : batch.delete(ref)));
        inBackground(batch.commit(), 'save your projects');
      }
    },

    async exportMyData() {
      if (!app) throw new Error('Downloading your data needs a signed-in account.');
      try {
        const { getFunctions, httpsCallable } = await loadFunctions();
        // Longer than the function's own 120 s limit.
        const { data } = await httpsCallable(getFunctions(app, FUNCTIONS_REGION), 'exportMyData', { timeout: 130_000 })();
        return JSON.stringify(data, null, 2);
      } catch (e) {
        throw new Error(callableErrorMessage(e, 'Couldn’t get your data. Check your connection and try again.'));
      }
    },
    async deleteMyData() {
      if (!app) throw new Error('Deleting your account needs a signed-in account.');
      try {
        const { getFunctions, httpsCallable } = await loadFunctions();
        // Longer than the function's own 540 s limit: deleting years of rows takes a while.
        await httpsCallable(getFunctions(app, FUNCTIONS_REGION), 'deleteMyData', { timeout: 550_000 })();
      } catch (e) {
        throw new Error(callableErrorMessage(e, 'Couldn’t delete everything. Check your connection and try again: what’s already gone stays gone.'));
      }
    },
  };
}
