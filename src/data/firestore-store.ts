import {
  collection,
  deleteDoc,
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

import { DEFAULT_TARGETS, defaultCategories } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import type { Account, Category, DateRange, Profile, Rule, Transaction } from '@/lib/types';

import type { FinanceStore } from './store';

const BATCH_LIMIT = 450; // Firestore allows 500 writes per batch
const IN_LIMIT = 30; // Firestore allows 30 values in an 'in' filter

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

/**
 * All data lives under users/{uid}/… so security rules can simply require
 * request.auth.uid == uid. See firestore.rules.
 */
export function createFirestoreStore(db: Firestore, uid: string): FinanceStore {
  const userRef = doc(db, 'users', uid);
  const col = (name: 'accounts' | 'categories' | 'rules' | 'transactions') => collection(db, 'users', uid, name);

  async function commitInChunks(ops: ((batch: ReturnType<typeof writeBatch>) => void)[]) {
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
      const batch = writeBatch(db);
      ops.slice(i, i + BATCH_LIMIT).forEach((op) => op(batch));
      await batch.commit();
    }
  }

  return {
    async ensureSetup(displayName) {
      const snap = await getDoc(userRef);
      if (snap.exists()) return;
      const batch = writeBatch(db);
      const profile: Profile = { displayName, monthlyIncomeCents: null, targets: DEFAULT_TARGETS, createdAt: Date.now() };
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
      return onSnapshot(query(col('accounts'), orderBy('createdAt')), (s) => cb(s.docs.map((d) => fromDoc<Account>(d))));
    },
    watchCategories(cb) {
      return onSnapshot(query(col('categories'), orderBy('order')), (s) => cb(s.docs.map((d) => fromDoc<Category>(d))));
    },
    watchRules(cb) {
      return onSnapshot(col('rules'), (s) => cb(s.docs.map((d) => fromDoc<Rule>(d))));
    },
    watchTransactions(range: DateRange, cb) {
      const q = query(col('transactions'), where('date', '>=', range.from), where('date', '<=', range.to), orderBy('date', 'desc'));
      return onSnapshot(q, (s) => cb(s.docs.map((d) => fromDoc<Transaction>(d))));
    },
    async getTransactionsOn(dates) {
      // Only one field filtered, so the automatic single-field index serves it (no composite index).
      const snaps = await Promise.all(chunked(dates, IN_LIMIT).map((chunk) => getDocsOnline(query(col('transactions'), where('date', 'in', chunk)))));
      return snaps.flatMap((s) => s.docs.map((d) => fromDoc<Transaction>(d)));
    },

    async updateProfile(patch) {
      await setDoc(userRef, clean(patch), { merge: true });
    },

    async saveAccount({ id, ...data }) {
      const accountId = id ?? randomId();
      const ref = doc(col('accounts'), accountId);
      if (id) await updateDoc(ref, clean(data));
      else await setDoc(ref, { ...data, createdAt: Date.now() });
      return accountId;
    },
    async deleteAccount(id) {
      const txs = await getDocsOnline(query(col('transactions'), where('accountId', '==', id)));
      await commitInChunks(txs.docs.map((d) => (b) => b.delete(d.ref)));
      await deleteDoc(doc(col('accounts'), id));
    },

    async saveCategory({ id, ...data }) {
      const categoryId = id ?? randomId();
      await setDoc(doc(col('categories'), categoryId), clean(data), { merge: true });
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

    async saveRule(pattern, categoryId) {
      // One rule per pattern: the ID is derived from it, so re-saving overwrites.
      const id = pattern.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 120) || randomId();
      await setDoc(doc(col('rules'), id), { pattern, categoryId, createdAt: Date.now() });
    },
    async deleteRule(id) {
      await deleteDoc(doc(col('rules'), id));
    },

    async addTransactions(transactions) {
      if (transactions.length === 0) return { added: 0, skipped: 0 };
      // Look the IDs up directly. A query on the file's date range would miss one whose date
      // the user has since edited, and set() would then wipe its category and notes. Manual IDs are
      // random and need no lookup, so adding one by hand still works offline.
      const ids = transactions.filter((t) => t.source !== 'manual').map((t) => t.id);
      const existing = await Promise.all(chunked(ids, IN_LIMIT).map((chunk) => getDocsOnline(query(col('transactions'), where(documentId(), 'in', chunk)))));
      const existingIds = new Set(existing.flatMap((s) => s.docs.map((d) => d.id)));
      const fresh = transactions.filter((t) => !existingIds.has(t.id));
      const now = Date.now();
      await commitInChunks(
        fresh.map((t) => (b) => {
          const { id, ...data } = t;
          b.set(doc(col('transactions'), id), clean({ ...data, createdAt: now }));
        })
      );
      return { added: fresh.length, skipped: transactions.length - fresh.length };
    },
    async updateTransaction(id, patch) {
      await updateDoc(doc(col('transactions'), id), clean(patch));
    },
    async recategorize(ids, categoryId) {
      await commitInChunks(ids.map((id) => (b) => b.update(doc(col('transactions'), id), { categoryId })));
    },
    async deleteTransaction(id) {
      await deleteDoc(doc(col('transactions'), id));
    },
  };
}
