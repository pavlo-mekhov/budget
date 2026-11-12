import { ruleId } from '@/lib/business';
import { DEFAULT_TARGETS, defaultCategories } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import type { ReceiptTaxes } from '@/lib/hst';
import { sortEntries, type ReceiptLogEntry } from '@/lib/receipt-log';
import { accountRestore, importRecord, statementRowsToClear } from '@/lib/imports';
import { assertRowId } from '@/lib/splits';
import { freePartners, SIDE_TAKEN } from '@/lib/transfers';
import { MAX_NAME_LENGTH, type Account, type Category, type DateRange, type ImportBatch, type Invoice, type InvoicePayment, type Profile, type Rule, type Transaction } from '@/lib/types';

import type { FinanceStore, TransactionPatch } from './store';

interface State {
  profile: Profile | null;
  accounts: Account[];
  categories: Category[];
  rules: Rule[];
  transactions: Transaction[];
  imports: ImportBatch[];
  /**
   * The demo has no invoicing platform to sync with, so these start empty. Saved demo data can hold some
   * (put there by hand, to try the Invoices screen), and they're kept like the rest.
   */
  invoices?: Invoice[];
  invoicePayments?: InvoicePayment[];
  /** Missing in demo data saved before the receipt log existed. */
  receiptLog?: ReceiptLogEntry[];
}

const STORAGE_KEY = 'budget-demo-v1';

const NO_RECEIPT_TAXES: ReceiptTaxes = new Map();

function load(): State | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    // Demo data saved before import history existed has no imports.
    return raw ? { imports: [], ...(JSON.parse(raw) as Omit<State, 'imports'>) } : null;
  } catch {
    return null;
  }
}

function persist(state: State) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Private mode / storage full: demo still works, it just won't survive a reload.
  }
}

export function clearDemoData() {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

/**
 * In-browser store for demo mode. Same contract as the Firestore store, so
 * every screen can be exercised without a Firebase project.
 */
export function createMemoryStore(seed: () => Omit<State, 'profile' | 'imports'>): FinanceStore {
  let state: State = load() ?? { profile: null, accounts: [], categories: [], rules: [], transactions: [], imports: [] };
  const listeners = new Set<() => void>();
  /**
   * The last createdAt given to a receipt-log entry. Two adds in the same millisecond would tie, and sortEntries
   * would then order them by their random IDs, so ↑ could edit the older one. Each add is stamped at least 1 ms
   * after the one before.
   */
  let lastCreatedAt = 0;

  const commit = (next: State) => {
    state = next;
    persist(state);
    // Notify async so callers behave like they would with Firestore snapshots.
    queueMicrotask(() => listeners.forEach((l) => l()));
  };

  function watch<T>(select: () => T, cb: (value: T) => void) {
    const listener = () => cb(select());
    listeners.add(listener);
    queueMicrotask(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * The transactions left once `gone` are deleted, with the other sides linked to them freed as unlinking
   * frees them (freePartners), as the Firestore store does.
   */
  function withoutRows(gone: (t: Transaction) => boolean): Transaction[] {
    const deleted = state.transactions.filter(gone);
    const freed = new Map(freePartners(deleted, state.transactions, state.categories).map((f) => [f.id, f.patch]));
    return state.transactions.flatMap((t) => (gone(t) ? [] : [freed.has(t.id) ? { ...t, ...freed.get(t.id) } : t]));
  }

  return {
    async ensureSetup(displayName) {
      if (state.profile) return;
      const seeded = seed();
      commit({
        profile: { displayName: displayName.slice(0, MAX_NAME_LENGTH), monthlyIncomeCents: null, targets: DEFAULT_TARGETS, createdAt: Date.now() },
        imports: [],
        ...seeded,
        categories: seeded.categories.length ? seeded.categories : defaultCategories(),
      });
    },

    watchProfile: (cb) => watch(() => state.profile, cb),
    watchAccounts: (cb) => watch(() => [...state.accounts].sort((a, b) => a.createdAt - b.createdAt), cb),
    watchCategories: (cb) => watch(() => [...state.categories].sort((a, b) => a.order - b.order), cb),
    watchRules: (cb) => watch(() => state.rules, cb),
    watchImports: (cb) => watch(() => [...state.imports].sort((a, b) => b.createdAt - a.createdAt), cb),
    watchTransactions: (range: DateRange, cb) =>
      watch(
        () =>
          state.transactions
            .filter((t) => t.date >= range.from && t.date <= range.to)
            .sort((a, b) => b.date.localeCompare(a.date)),
        cb
      ),
    async getTransactionsOn(dates) {
      const days = new Set(dates);
      return state.transactions.filter((t) => days.has(t.date));
    },
    async getTransactionsById(ids) {
      const wanted = new Set(ids);
      return state.transactions.filter((t) => wanted.has(t.id));
    },
    async getLinkedTransactions() {
      return state.transactions.filter((t) => t.transferId);
    },

    async updateProfile(patch) {
      if (state.profile) commit({ ...state, profile: { ...state.profile, ...patch } });
    },

    async saveAccount({ id, ...data }) {
      if (id) {
        commit({ ...state, accounts: state.accounts.map((a) => (a.id === id ? { ...a, ...data } : a)) });
        return id;
      }
      const account: Account = { ...data, id: randomId(), createdAt: Date.now() };
      commit({ ...state, accounts: [...state.accounts, account] });
      return account.id;
    },
    async updateAccount(id, patch) {
      commit({ ...state, accounts: state.accounts.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
    },
    async deleteAccount(id) {
      commit({
        ...state,
        accounts: state.accounts.filter((a) => a.id !== id),
        transactions: withoutRows((t) => t.accountId === id),
        imports: state.imports.filter((b) => b.accountId !== id),
      });
    },

    async saveCategory({ id, ...data }) {
      if (id && state.categories.some((c) => c.id === id)) {
        commit({ ...state, categories: state.categories.map((c) => (c.id === id ? { ...c, ...data } : c)) });
        return id;
      }
      const category: Category = { ...data, id: id ?? randomId() };
      commit({ ...state, categories: [...state.categories, category] });
      return category.id;
    },
    async deleteCategory(id) {
      commit({
        ...state,
        categories: state.categories.filter((c) => c.id !== id),
        rules: state.rules.filter((r) => r.categoryId !== id),
        transactions: state.transactions.map((t) => (t.categoryId === id ? { ...t, categoryId: null } : t)),
      });
    },

    async saveRule(pattern, categoryId, side) {
      const rule: Rule = { id: ruleId(pattern, side), pattern, categoryId, createdAt: Date.now() };
      commit({ ...state, rules: [...state.rules.filter((r) => r.id !== rule.id), rule] });
    },
    async deleteRule(id) {
      commit({ ...state, rules: state.rules.filter((r) => r.id !== id) });
    },

    async addTransactions(transactions, batch) {
      const existing = new Set(state.transactions.map((t) => t.id));
      const fresh = transactions.filter((t) => !existing.has(t.id));
      const now = Date.now();
      const record = batch ? importRecord(batch, fresh, randomId(), now) : null;
      commit({
        ...state,
        transactions: [...state.transactions, ...fresh.map((t) => ({ ...t, ...(record && { importId: record.id }), createdAt: now }))],
        imports: record ? [...state.imports, record] : state.imports,
      });
      return { added: fresh.length, skipped: transactions.length - fresh.length, importId: record?.id ?? null };
    },
    async undoImport(id) {
      const record = state.imports.find((b) => b.id === id);
      const accounts = state.accounts.map((a) => {
        const restore = a.id === record?.accountId ? accountRestore(a, record.accountChange) : null;
        if (!restore) return a;
        const restored = { ...a, ...restore.set };
        restore.unset.forEach((k) => delete restored[k]);
        return restored;
      });
      // The added transfer sides it found to be its rows aren't those rows any more.
      const clear = new Set(record ? statementRowsToClear(record, state.transactions) : []);
      const transactions = withoutRows((t) => t.importId === id).map((t) => {
        if (!clear.has(t.id)) return t;
        const cleared = { ...t };
        delete cleared.statementRowId;
        return cleared;
      });
      commit({ ...state, accounts, transactions, imports: state.imports.filter((b) => b.id !== id) });
    },
    async updateTransaction(id, patch) {
      assertRowId(id);
      commit({ ...state, transactions: state.transactions.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
    },
    async updateTransactions(writes) {
      writes.forEach((w) => assertRowId(w.id));
      // In order, so a later patch to the same row wins, as with separate writes.
      const patches = new Map<string, TransactionPatch>();
      for (const { id, patch } of writes) patches.set(id, { ...patches.get(id), ...patch });
      commit({ ...state, transactions: state.transactions.map((t) => (patches.has(t.id) ? { ...t, ...patches.get(t.id) } : t)) });
    },
    async addTransferSide(side, original) {
      assertRowId(original.id);
      const existing = state.transactions.find((t) => t.id === side.id);
      if (existing?.transferId && existing.transferId !== side.transferId) throw new Error(SIDE_TAKEN);
      const transactions = existing
        ? state.transactions.map((t) => (t.id === side.id ? { ...t, transferId: side.transferId } : t))
        : [...state.transactions, { ...side, createdAt: Date.now() }];
      commit({ ...state, transactions: transactions.map((t) => (t.id === original.id ? { ...t, ...original.patch } : t)) });
    },
    async recategorize(ids, categoryId) {
      ids.forEach(assertRowId);
      const set = new Set(ids);
      commit({ ...state, transactions: state.transactions.map((t) => (set.has(t.id) ? { ...t, categoryId } : t)) });
    },
    async canReadReceipts() {
      return false;
    },
    async readReceipt() {
      throw new Error('Reading receipts needs a signed-in account. It isn’t available in the demo.');
    },
    async getReceipt() {
      return null;
    },
    // The demo can't read receipts, so there are none.
    watchReceiptTaxes: (cb) => watch(() => NO_RECEIPT_TAXES, cb),
    async receiptUrl() {
      return null;
    },
    async deleteTransaction(id) {
      assertRowId(id);
      commit({ ...state, transactions: state.transactions.filter((t) => t.id !== id) });
    },
    async restoreTransaction(row, relink) {
      assertRowId(row.id);
      if (relink) assertRowId(relink.id);
      const others = state.transactions.filter((t) => t.id !== row.id).map((t) => (t.id === relink?.id ? { ...t, ...relink.patch } : t));
      commit({ ...state, transactions: [...others, row] });
    },

    watchInvoices: (cb) => watch(() => state.invoices ?? [], cb),
    watchInvoicePayments: (cb) => watch(() => state.invoicePayments ?? [], cb),
    // There's no function to post to in the demo.
    invoiceWebhookUrl: () => null,
    async setWebhookSecret() {
      throw new Error('Invoice sync needs a signed-in account. It isn’t available in the demo.');
    },
    async deleteWebhookSecret() {},

    watchReceiptLog: (cb) => watch(() => sortEntries(state.receiptLog ?? []), cb),
    async addReceiptLogEntry(entry) {
      const id = randomId();
      lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
      commit({ ...state, receiptLog: [...(state.receiptLog ?? []), { ...entry, id, createdAt: lastCreatedAt }] });
      return id;
    },
    async updateReceiptLogEntry(id, patch) {
      commit({ ...state, receiptLog: (state.receiptLog ?? []).map((e) => (e.id === id ? { ...e, ...patch } : e)) });
    },
    async deleteReceiptLogEntry(id) {
      commit({ ...state, receiptLog: (state.receiptLog ?? []).filter((e) => e.id !== id) });
    },
    async putReceiptLogEntries(entries) {
      const byId = new Map((state.receiptLog ?? []).map((e) => [e.id, e]));
      for (const e of entries) byId.set(e.id, e);
      commit({ ...state, receiptLog: [...byId.values()] });
    },

    async exportMyData() {
      return JSON.stringify({ exportedAt: new Date().toISOString(), demo: true, ...state }, null, 2);
    },
    async deleteMyData() {
      clearDemoData();
      // Not commit: that would save the emptied state again. The app exits the demo next (useAuth's deleteMyData).
      state = { profile: null, accounts: [], categories: [], rules: [], transactions: [], imports: [] };
      queueMicrotask(() => listeners.forEach((l) => l()));
    },
  };
}
