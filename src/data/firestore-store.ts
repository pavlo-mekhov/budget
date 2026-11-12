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
import { getFunctions, httpsCallable } from 'firebase/functions';
import { getDownloadURL, getStorage, ref, uploadBytes } from 'firebase/storage';

import { ruleId } from '@/lib/business';
import { DEFAULT_TARGETS, defaultCategories } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import type { ReceiptTaxes } from '@/lib/hst';
import { accountRestore, importRecord } from '@/lib/imports';
import { webhookUrl } from '@/lib/invoice-sync';
import { isValidEntry, sortEntries, type ReceiptLogEntry } from '@/lib/receipt-log';
import { parseReceiptResult, parseSavedReceipt, receiptErrorMessage } from '@/lib/receipts';
import { assertRowId } from '@/lib/splits';
import type { Account, Category, DateRange, ImportBatch, Invoice, InvoicePayment, Profile, Rule, Transaction } from '@/lib/types';
import { rejectedWriteMessage } from '@/lib/write-errors';

import { createFirestoreSharing } from './sharing';
import { PERSONAL, spaceBase, type PersonalStore, type SpaceKey, type SpaceStore } from './space-store';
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
    sharing: createFirestoreSharing(db, uid, notices, app),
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
    name: 'accounts' | 'categories' | 'rules' | 'transactions' | 'imports' | 'receipts' | 'invoices' | 'invoicePayments' | 'webhookSecrets' | 'receiptLog'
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

  /**
   * Watch a collection the app only reads: a failure (the rules not deployed yet, say) shows as none, and onError
   * runs so a screen counting on them can say so. An invoice's or payment's stored `id` (the platform's) replaces
   * its document ID (`<businessId>:<id>`) in fromDoc.
   */
  function watchAll<T>(name: 'invoices' | 'invoicePayments', cb: (rows: T[]) => void, onError?: () => void) {
    return onSnapshot(
      col(name),
      (s) => cb(s.docs.map((d) => fromDoc<T>(d))),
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
    const token = {};
    logOverlay.set(id, { entry, token });
    publishLog();
    inBackground(write, action);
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
    return { year: e.year, categoryId: e.categoryId, cents: e.cents, createdAt: e.createdAt };
  }

  return {
    async ensureSetup(displayName) {
      const snap = await getDoc(userRef);
      if (snap.exists()) return;
      const batch = writeBatch(db);
      // A new user's businesses start in spaces of their own (shared businesses): there's nothing to migrate.
      const profile: Profile = { displayName, monthlyIncomeCents: null, targets: DEFAULT_TARGETS, layout: 2, createdAt: Date.now() };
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
      return onSnapshot(q, (s) => cb(s.docs.map((d) => fromDoc<Transaction>(d))), spaceFailed('transactions', cb));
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
      await commitInChunks([...txs.docs, ...imports.docs].map((d) => (b) => b.delete(d.ref)));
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
        ...txs.docs.map((d) => (b: ReturnType<typeof writeBatch>) => b.update(d.ref, { categoryId: null })),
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
        b.set(doc(col('transactions'), id), clean({ ...data, importId: record?.id, createdAt: now }));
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
      await commitInChunks(txs.docs.map((d) => (b) => b.delete(d.ref)));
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
      await deleteDoc(doc(col('imports'), id));
    },
    async updateTransaction(id, patch) {
      assertRowId(id);
      inBackground(updateDoc(doc(col('transactions'), id), clean(patch)), 'save the transaction');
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
        await uploadBytes(ref(getStorage(app), path), file.blob, { contentType: file.contentType });
        // Awaited: the function reads it from the server. The function, not the app, links the transaction to
        // it (a first receipt once claimed, a replacement once read), so a refused or failed read leaves any
        // earlier receipt linked.
        await setDoc(doc(col('receipts'), receiptId), { transactionId, path, contentType: file.contentType, status: 'pending', createdAt: Date.now() });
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
        return await getDownloadURL(ref(getStorage(app), `${base}/receipts/${receiptId}`));
      } catch {
        return null;
      }
    },
    async deleteTransaction(id) {
      assertRowId(id);
      inBackground(deleteDoc(doc(col('transactions'), id)), 'delete the transaction');
    },

    watchInvoices: (cb, onError) => watchAll<Invoice>('invoices', cb, onError),
    watchInvoicePayments: (cb, onError) => watchAll<InvoicePayment>('invoicePayments', cb, onError),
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
      // updateDoc: an entry deleted meanwhile (in another tab) stays deleted.
      trackLog(id, { id, ...data }, updateDoc(doc(col('receiptLog'), id), { year: data.year, categoryId: data.categoryId, cents: data.cents }), 'save the receipt');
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
  };
}
