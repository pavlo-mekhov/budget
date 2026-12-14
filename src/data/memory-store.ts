import { ruleId } from '@/lib/business';
import { DEFAULT_TARGETS, defaultCategories } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import type { ReceiptTaxes } from '@/lib/hst';
import { PROJECT_VALIDATORS, normalizeProjectDoc, type ProjectDocs, type ProjectKind } from '@/lib/projects';
import { sortEntries, type ReceiptLogEntry } from '@/lib/receipt-log';
import { confirmChanges, deletedScanChanges, unconfirmChanges, type ReceiptScan } from '@/lib/receipt-scan';
import { accountRestore, goesWithImport, importRecord, sidesTakenOver, statementRowsToClear } from '@/lib/imports';
import { isMirror } from '@/lib/mirrors';
import { assertRowId } from '@/lib/splits';
import { freePartners, SIDE_TAKEN } from '@/lib/transfers';
import { MAX_NAME_LENGTH, type Account, type BusinessDoc, type Category, type DateRange, type ImportBatch, type Invite, type Invoice, type InvoicePayment, type CreditNote, type Profile, type Rule, type Transaction } from '@/lib/types';

import type { GroupStore } from './group-store';
import { clearDemoGroups, createMemoryGroups } from './memory-groups';
import { createMergedStore } from './merged-store';
import { PERSONAL, type CrossSpaceWrites, type PersonalStore, type SpaceKey, type SpaceStore } from './space-store';
import type { FinanceRoot, FinanceStore, SharingStore, TransactionPatch } from './store';

/** One space's data (space-store.ts): the user's own, or a business's. */
interface SpaceState {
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
  creditNotes?: CreditNote[];
}

interface State {
  profile: Profile | null;
  /** By space: PERSONAL, and each business's ID. */
  spaces: Record<SpaceKey, SpaceState>;
  /** The businesses (businesses/{id}), by ID. */
  businesses: Record<string, BusinessDoc>;
  receiptLog?: ReceiptLogEntry[];
  /** The demo's scanned receipts, as if read already (demo-data.ts). */
  receiptScans?: ReceiptScan[];
  /** The projects, their time and their typed-in costs (projects.ts). */
  projectDocs?: { [K in ProjectKind]?: ProjectDocs[K][] };
}

/** What a business in the demo starts with. */
export interface SeedBusiness {
  id: string;
  name: string;
  accounts: Account[];
  categories: Category[];
  transactions: Transaction[];
}

/** What a new demo user starts with: their own space's data, the receipt log, and any businesses. */
export type Seed = Omit<SpaceState, 'imports'> & { receiptLog?: ReceiptLogEntry[]; receiptScans?: ReceiptScan[]; businesses?: SeedBusiness[]; projectDocs?: State['projectDocs'] };

/** v2: spaces. Demo data saved before shared businesses is left behind, and the demo starts afresh. */
const STORAGE_KEY = 'budget-demo-v2';

/** A collection with nothing in it yet: one array, so a watch of it answers the same rows each time. */
const NO_DOCS: never[] = [];
const NO_SCANS: ReceiptScan[] = [];

/** The demo's pretend accountant, a member of its business: there's no one to sign in as them. */
const DEMO_ACCOUNTANT = 'demo-accountant';

/** What the sharing calls that need other people's accounts say in the demo. */
const NOT_IN_DEMO = 'Not available in the demo: inviting people needs real accounts.';

const NO_RECEIPT_TAXES: ReceiptTaxes = new Map();
const EMPTY_SPACE: SpaceState = { accounts: [], categories: [], rules: [], transactions: [], imports: [] };

function load(): State | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as State) : null;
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
    // And the demo's data from before shared businesses, if it's still there.
    globalThis.localStorage?.removeItem('budget-demo-v1');
  } catch {
    // ignore
  }
  clearDemoGroups();
}

/** Whose money a row is, in this space: its own setting, else the space's (null: personal). */
const ownerIn = (t: Pick<Transaction, 'businessId'>, space: SpaceKey) => (t.businessId !== undefined ? t.businessId : space === PERSONAL ? null : space);

/**
 * Moves an account, its rows and its imports to another space, as the moveAccount function does
 * (functions/src/spaces.ts). Each side of a linked transfer the move splits across spaces says whose the other is.
 */
export function moveAccountBetween(spaces: Record<SpaceKey, SpaceState>, accountId: string, from: SpaceKey, to: SpaceKey): Record<SpaceKey, SpaceState> {
  const source = spaces[from] ?? EMPTY_SPACE;
  const account = source.accounts.find((a) => a.id === accountId);
  if (!account) throw new Error('That account isn’t there any more.');
  const moving = source.transactions.filter((t) => t.accountId === accountId);
  const movingIds = new Set(moving.map((t) => t.id));
  // Each moved row's other side (if it isn't moving too), by the other side's ID.
  const partnerOf = new Map(moving.filter((t) => t.transferId && !movingIds.has(t.transferId)).map((t) => [t.transferId!, t]));
  const partnerOwner = new Map<string, string | null>();
  const next: Record<SpaceKey, SpaceState> = {};
  for (const [key, space] of Object.entries(spaces)) {
    next[key] = {
      ...space,
      transactions: space.transactions.flatMap((t) => {
        if (key === from && movingIds.has(t.id)) return [];
        const moved = partnerOf.get(t.id);
        if (!moved) return [t];
        partnerOwner.set(moved.id, ownerIn(t, key));
        return [{ ...t, transferOwner: ownerIn(moved, to) }];
      }),
    };
  }
  const { businessId: _, ...fields } = account;
  const target = next[to] ?? EMPTY_SPACE;
  // The user's own space may still hold a migration's old copy of the account, its rows and its imports: the
  // moved ones replace it, and the rest (deleted from the business since) go, as on the server.
  const withoutOld = <T extends { accountId: string }>(rows: T[]) => (to === PERSONAL ? rows.filter((r) => r.accountId !== accountId) : rows);
  next[from] = { ...next[from], accounts: source.accounts.filter((a) => a.id !== accountId), imports: source.imports.filter((b) => b.accountId !== accountId) };
  next[to] = {
    ...target,
    accounts: [...target.accounts.filter((a) => a.id !== accountId), to === PERSONAL ? { ...fields, businessId: null } : fields],
    transactions: [...withoutOld(target.transactions), ...moving.map((t) => (partnerOwner.has(t.id) ? { ...t, transferOwner: partnerOwner.get(t.id)! } : t))],
    imports: [...withoutOld(target.imports), ...source.imports.filter((b) => b.accountId === accountId)],
  };
  return next;
}

/**
 * In-browser store for demo mode. Same contract as the Firestore store, so every screen can be exercised without
 * a Firebase project: the user's space and each business's, merged by the same createMergedStore, and the sharing
 * calls that work on one device (adding, changing and deleting a business, moving an account). The migration
 * needs the server: there's nothing to migrate in the demo.
 */
/**
 * `groups`: the shared groups (memory-groups.ts); none, kept in memory only, unless given. The demo passes its own,
 * which it keeps in the browser's storage like the rest of its data.
 */
export function createMemoryRoot(seed: () => Seed, uid = 'demo', groups: GroupStore = createMemoryGroups(uid, () => ({ groups: [], docs: {} }), false)): FinanceRoot {
  let state: State = load() ?? { profile: null, spaces: {}, businesses: {} };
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

  const spaceOf = (key: SpaceKey): SpaceState => state.spaces[key] ?? EMPTY_SPACE;
  /** Commit a change to one space's data. */
  const update = (key: SpaceKey, patch: Partial<SpaceState>) => commit({ ...state, spaces: { ...state.spaces, [key]: { ...spaceOf(key), ...patch } } });

  function spaceStore(key: SpaceKey): SpaceStore {
    const s = () => spaceOf(key);
    /**
     * The space's transactions left once `gone` are deleted, with the other sides linked to them freed as unlinking
     * frees them (freePartners), as the Firestore store does.
     */
    function withoutRows(gone: (t: Transaction) => boolean): Transaction[] {
      const deleted = s().transactions.filter(gone);
      const freed = new Map(freePartners(deleted, s().transactions, s().categories).map((f) => [f.id, f.patch]));
      return s().transactions.flatMap((t) => (gone(t) ? [] : [freed.has(t.id) ? { ...t, ...freed.get(t.id) } : t]));
    }
    return {
      watchAccounts: (cb) => watch(() => [...s().accounts].sort((a, b) => a.createdAt - b.createdAt), cb),
      watchCategories: (cb) => watch(() => [...s().categories].sort((a, b) => a.order - b.order), cb),
      watchRules: (cb) => watch(() => s().rules, cb),
      watchImports: (cb) => watch(() => [...s().imports].sort((a, b) => b.createdAt - a.createdAt), cb),
      watchTransactions: (range: DateRange, cb) =>
        watch(
          () =>
            s()
              .transactions.filter((t) => t.date >= range.from && t.date <= range.to)
              .sort((a, b) => b.date.localeCompare(a.date)),
          cb
        ),
      async getTransactionsOn(dates) {
        const days = new Set(dates);
        return s().transactions.filter((t) => days.has(t.date));
      },
      async getTransactionsById(ids) {
        const wanted = new Set(ids);
        return s().transactions.filter((t) => wanted.has(t.id));
      },
      async getLinkedTransactions() {
        return s().transactions.filter((t) => t.transferId);
      },
      async getAccountTransactions(accountId) {
        return s().transactions.filter((t) => t.accountId === accountId);
      },
      async getTransaction(id) {
        return s().transactions.find((t) => t.id === id) ?? null;
      },
      async putTransaction(row) {
        assertRowId(row.id);
        update(key, { transactions: [...s().transactions.filter((t) => t.id !== row.id), row] });
      },

      async saveAccount({ id, ...data }) {
        if (id) {
          update(key, { accounts: s().accounts.map((a) => (a.id === id ? { ...a, ...data } : a)) });
          return id;
        }
        const account: Account = { ...data, id: randomId(), createdAt: Date.now() };
        update(key, { accounts: [...s().accounts, account] });
        return account.id;
      },
      async updateAccount(id, patch) {
        update(key, { accounts: s().accounts.map((a) => (a.id === id ? { ...a, ...patch } : a)) });
      },
      async deleteAccount(id) {
        update(key, {
          accounts: s().accounts.filter((a) => a.id !== id),
          transactions: withoutRows((t) => t.accountId === id),
          imports: s().imports.filter((b) => b.accountId !== id),
        });
      },

      async saveCategory({ id, ...data }) {
        if (id && s().categories.some((c) => c.id === id)) {
          update(key, { categories: s().categories.map((c) => (c.id === id ? { ...c, ...data } : c)) });
          return id;
        }
        const category: Category = { ...data, id: id ?? randomId() };
        update(key, { categories: [...s().categories, category] });
        return category.id;
      },
      async deleteCategory(id) {
        update(key, {
          categories: s().categories.filter((c) => c.id !== id),
          rules: s().rules.filter((r) => r.categoryId !== id),
          // A mirror keeps it, as in Firestore: only the trigger writes one, from its payer's row.
          transactions: s().transactions.map((t) => (t.categoryId === id && !isMirror(t) ? { ...t, categoryId: null } : t)),
        });
      },

      async saveRule(pattern, categoryId, side) {
        const rule: Rule = { id: ruleId(pattern, side), pattern, categoryId, createdAt: Date.now() };
        update(key, { rules: [...s().rules.filter((r) => r.id !== rule.id), rule] });
      },
      async deleteRule(id) {
        update(key, { rules: s().rules.filter((r) => r.id !== id) });
      },

      async addTransactions(transactions, batch) {
        const existing = new Set(s().transactions.map((t) => t.id));
        const fresh = transactions.filter((t) => !existing.has(t.id));
        const now = Date.now();
        const record = batch ? importRecord(batch, fresh, randomId(), now) : null;
        update(key, {
          transactions: [...s().transactions, ...fresh.map((t) => ({ ...t, ...(record && { importId: record.id }), createdAt: now }))],
          imports: record ? [...s().imports, record] : s().imports,
        });
        return { added: fresh.length, skipped: transactions.length - fresh.length, importId: record?.id ?? null };
      },
      async undoImport(id) {
        const record = s().imports.find((b) => b.id === id);
        const accounts = s().accounts.map((a) => {
          const restore = a.id === record?.accountId ? accountRestore(a, record.accountChange) : null;
          if (!restore) return a;
          const restored = { ...a, ...restore.set };
          restore.unset.forEach((k) => delete restored[k]);
          return restored;
        });
        // The added transfer sides it found to be its rows aren't those rows any more.
        const clear = new Set(record ? statementRowsToClear(record, s().transactions) : []);
        // A side it keeps because a statement was found to have it is that statement's import's row from now on.
        const kept = s().transactions.filter((t) => t.importId === id && !goesWithImport(t, record));
        const takenOver = new Map(sidesTakenOver(kept, s().imports.filter((b) => b.id !== id)).map((o) => [o.id, o.importId]));
        const transactions = withoutRows((t) => t.importId === id && goesWithImport(t, record)).map((t) => {
          const importId = takenOver.get(t.id);
          if (!clear.has(t.id) && !importId) return t;
          const cleared = { ...t, ...(importId && { importId }) };
          if (clear.has(t.id)) delete cleared.statementRowId;
          return cleared;
        });
        update(key, { accounts, transactions, imports: s().imports.filter((b) => b.id !== id) });
      },
      async updateTransaction(id, patch) {
        assertRowId(id);
        update(key, { transactions: s().transactions.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
      },
      async updateTransactions(writes) {
        writes.forEach((w) => assertRowId(w.id));
        // In order, so a later patch to the same row wins, as with separate writes.
        const patches = new Map<string, TransactionPatch>();
        for (const { id, patch } of writes) patches.set(id, { ...patches.get(id), ...patch });
        update(key, { transactions: s().transactions.map((t) => (patches.has(t.id) ? { ...t, ...patches.get(t.id) } : t)) });
      },
      async addTransferSide(side, original) {
        assertRowId(original.id);
        const existing = s().transactions.find((t) => t.id === side.id);
        if (existing?.transferId && existing.transferId !== side.transferId) throw new Error(SIDE_TAKEN);
        const transactions = existing
          ? s().transactions.map((t) => (t.id === side.id ? { ...t, transferId: side.transferId } : t))
          : [...s().transactions, { ...side, createdAt: Date.now() }];
        update(key, { transactions: transactions.map((t) => (t.id === original.id ? { ...t, ...original.patch } : t)) });
      },
      async recategorize(ids, categoryId) {
        ids.forEach(assertRowId);
        const set = new Set(ids);
        update(key, { transactions: s().transactions.map((t) => (set.has(t.id) ? { ...t, categoryId } : t)) });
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
      async deleteTransaction(id, free) {
        assertRowId(id);
        if (free) assertRowId(free.id);
        update(key, { transactions: s().transactions.filter((t) => t.id !== id).map((t) => (t.id === free?.id ? { ...t, ...free.patch } : t)) });
      },
      async restoreTransaction(row, relink) {
        assertRowId(row.id);
        if (relink) assertRowId(relink.id);
        const others = s()
          .transactions.filter((t) => t.id !== row.id)
          .map((t) => (t.id === relink?.id ? { ...t, ...relink.patch } : t));
        update(key, { transactions: [...others, row] });
      },

      watchInvoices: (cb) => watch(() => s().invoices ?? [], cb),
      watchInvoicePayments: (cb) => watch(() => s().invoicePayments ?? [], cb),
      watchCreditNotes: (cb) => watch(() => (s().creditNotes ?? []).filter((c) => c.status !== 'void'), cb),
      // There's no function to post to in the demo.
      invoiceWebhookUrl: () => null,
      async setWebhookSecret() {
        throw new Error('Invoice sync needs a signed-in account. It isn’t available in the demo.');
      },
      async deleteWebhookSecret() {},
    };
  }

  /** A business document as the createBusiness function makes it, with its owner as its only member. */
  function newBusiness(id: string, name: string, ownerName: string, hst: BusinessDoc['hst'], now: number): BusinessDoc {
    return {
      id,
      name,
      ownerUid: uid,
      ownerName,
      ownerNames: [...new Set([ownerName, ...(state.profile?.ownNames ?? [])].filter((n) => n.trim()))],
      members: { [uid]: { role: 'owner', email: null, name: ownerName, since: now, addedBy: uid } },
      memberUids: [uid],
      hst,
      registrationCovers: 1,
      status: 'active',
      createdAt: now,
      schema: 1,
    };
  }

  /** The owner's registration covers all their businesses: each says how many there are. */
  const withCovers = (docs: Record<string, BusinessDoc>) => {
    const count = Object.values(docs).filter((b) => b.ownerUid === uid).length;
    return Object.fromEntries(Object.entries(docs).map(([id, b]) => [id, b.ownerUid === uid ? { ...b, registrationCovers: count } : b]));
  };

  const personal: PersonalStore = {
    ...spaceStore(PERSONAL),

    async ensureSetup(displayName) {
      if (state.profile) return;
      const { receiptLog, receiptScans, businesses = [], projectDocs, ...own } = seed();
      const now = Date.now();
      const spaces: Record<SpaceKey, SpaceState> = { [PERSONAL]: { ...own, imports: [], categories: own.categories.length ? own.categories : defaultCategories() } };
      const docs: Record<string, BusinessDoc> = {};
      for (const b of businesses) {
        spaces[b.id] = { ...EMPTY_SPACE, accounts: b.accounts, categories: b.categories, transactions: b.transactions };
        const doc = newBusiness(b.id, b.name, displayName, null, now);
        // A pretend accountant, so the business shows as shared with someone.
        doc.members[DEMO_ACCOUNTANT] = { role: 'viewer', email: 'accountant@example.com', name: 'Sam (accountant)', since: now, addedBy: uid };
        doc.memberUids.push(DEMO_ACCOUNTANT);
        docs[b.id] = doc;
      }
      commit({
        profile: { displayName: displayName.slice(0, MAX_NAME_LENGTH), monthlyIncomeCents: null, targets: DEFAULT_TARGETS, layout: 2, createdAt: now },
        spaces,
        businesses: withCovers(docs),
        receiptLog,
        receiptScans,
        projectDocs,
      });
    },

    watchProfile: (cb) => watch(() => state.profile, cb),
    async updateProfile(patch) {
      if (state.profile) commit({ ...state, profile: { ...state.profile, ...patch } });
    },
    async canReadReceipts() {
      return false;
    },

    watchReceiptLog: (cb) => watch(() => sortEntries(state.receiptLog ?? []), cb),
    async addReceiptLogEntry(entry) {
      const id = randomId();
      lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
      commit({ ...state, receiptLog: [...(state.receiptLog ?? []), { ...entry, id, createdAt: lastCreatedAt }] });
      return id;
    },
    async updateReceiptLogEntry(id, patch) {
      // A field taken off (null) is left unset, as Firestore's store does.
      const merge = (e: ReceiptLogEntry) => Object.fromEntries(Object.entries({ ...e, ...patch }).filter(([, v]) => v != null)) as unknown as ReceiptLogEntry;
      commit({ ...state, receiptLog: (state.receiptLog ?? []).map((e) => (e.id === id ? merge(e) : e)) });
    },
    async deleteReceiptLogEntry(id) {
      commit({ ...state, receiptLog: (state.receiptLog ?? []).filter((e) => e.id !== id) });
    },
    async putReceiptLogEntries(entries) {
      const byId = new Map((state.receiptLog ?? []).map((e) => [e.id, e]));
      for (const e of entries) byId.set(e.id, e);
      commit({ ...state, receiptLog: [...byId.values()] });
    },

    // Scanning reads on the server, so the demo can't upload or read; its sample scans can be confirmed.
    watchReceiptScans: (cb) => watch(() => state.receiptScans ?? NO_SCANS, cb),
    async uploadScan() {
      throw new Error('Scanning receipts needs a signed-in account.');
    },
    async scanReceipts() {
      throw new Error('Scanning receipts needs a signed-in account.');
    },
    async checkScanBatches() {},
    async confirmScan(scanId, entryId, entry) {
      const log = state.receiptLog ?? [];
      const current = entryId ? log.find((e) => e.id === entryId) : undefined;
      if (entryId && !current) throw new Error('That receipt isn’t in the log any more.');
      const id = entryId ?? randomId();
      if (!current) lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
      const next = { ...(current ?? { createdAt: lastCreatedAt }), ...entry, id, scanId } as ReceiptLogEntry;
      const changes = confirmChanges(log, id, scanId, entry.linkedScanIds ?? []);
      const changed = new Map(changes.others.map((e) => [e.id, e]));
      commit({
        ...state,
        receiptLog: [...log.filter((e) => e.id !== id).map((e) => changed.get(e.id) ?? e), next],
        receiptScans: (state.receiptScans ?? []).map((s) =>
          changes.confirmed.includes(s.id) ? { ...s, review: 'confirmed', entryId: id } : changes.released.includes(s.id) ? { ...s, review: 'needs_review', entryId: null } : s
        ),
      });
      return id;
    },
    async unconfirmScan(scanId, entryId) {
      const changes = unconfirmChanges(state.receiptLog ?? [], scanId, entryId);
      const changed = new Map(changes.others.map((e) => [e.id, e]));
      commit({
        ...state,
        receiptLog: (state.receiptLog ?? []).map((e) => changed.get(e.id) ?? e),
        receiptScans: (state.receiptScans ?? []).map((s) => (changes.released.includes(s.id) ? { ...s, review: 'needs_review', entryId: null } : s)),
      });
    },
    async refileScan(scanId, hint) {
      commit({ ...state, receiptScans: (state.receiptScans ?? []).map((s) => (s.id === scanId ? { ...s, hint } : s)) });
    },
    async turnScan(scanId, rotation) {
      commit({ ...state, receiptScans: (state.receiptScans ?? []).map((s) => (s.id === scanId ? { ...s, rotation } : s)) });
    },
    async keepScan(scanId) {
      commit({ ...state, receiptScans: (state.receiptScans ?? []).map((s) => (s.id === scanId ? { ...s, kept: true } : s)) });
    },
    async deleteScan(scanId) {
      commit({
        ...state,
        receiptLog: (() => {
          const changed = new Map(deletedScanChanges(state.receiptLog ?? [], scanId).map((e) => [e.id, e]));
          return (state.receiptLog ?? []).map((e) => changed.get(e.id) ?? e);
        })(),
        receiptScans: (state.receiptScans ?? []).filter((s) => s.id !== scanId),
      });
    },
    async scanUrl() {
      return null;
    },

    watchProjectDocs: (kind, cb) => watch(() => (state.projectDocs?.[kind] ?? NO_DOCS) as never, cb),
    async writeProjectDocs(writes) {
      for (const w of writes) {
        if ('put' in w && !(PROJECT_VALIDATORS[w.kind] as (row: unknown) => boolean)(normalizeProjectDoc(w.kind, w.put))) {
          throw new Error('That can’t be saved: check the name, times and amounts.');
        }
      }
      const docs = { ...state.projectDocs };
      for (const w of writes) {
        const rows = (docs[w.kind] ?? []) as { id: string }[];
        const id = 'put' in w ? w.put.id : w.delete;
        const without = rows.filter((r) => r.id !== id);
        (docs as Record<string, unknown[]>)[w.kind] = 'put' in w ? [...without, normalizeProjectDoc(w.kind, w.put)] : without;
      }
      commit({ ...state, projectDocs: docs });
    },

    async exportMyData() {
      return JSON.stringify({ exportedAt: new Date().toISOString(), demo: true, ...state }, null, 2);
    },
    async deleteMyData() {
      clearDemoData();
      // Not commit: that would save the emptied state again. The app exits the demo next (useAuth's deleteMyData).
      state = { profile: null, spaces: {}, businesses: {} };
      queueMicrotask(() => listeners.forEach((l) => l()));
    },
  };

  const sharing: SharingStore = {
    watchBusinesses: (cb) => watch(() => Object.values(state.businesses).filter((b) => b.memberUids.includes(uid)), cb),
    async createBusiness(name, categories) {
      const id = randomId();
      const doc = newBusiness(id, name.trim(), state.profile?.displayName ?? '', state.profile?.hst ?? null, Date.now());
      commit({
        ...state,
        profile: state.profile && { ...state.profile, layout: 2 },
        businesses: withCovers({ ...state.businesses, [id]: doc }),
        spaces: { ...state.spaces, [id]: { ...EMPTY_SPACE, categories } },
      });
      return id;
    },
    async updateBusiness(id, patch) {
      const doc = state.businesses[id];
      if (doc) commit({ ...state, businesses: { ...state.businesses, [id]: { ...doc, ...patch } } });
    },
    async deleteBusiness(id) {
      let spaces = state.spaces;
      for (const a of spaceOf(id).accounts) spaces = moveAccountBetween(spaces, a.id, id, PERSONAL);
      const { [id]: _space, ...kept } = spaces;
      const { [id]: _doc, ...businesses } = state.businesses;
      commit({ ...state, spaces: kept, businesses: withCovers(businesses) });
    },
    async moveAccount(accountId, from, to) {
      commit({ ...state, spaces: moveAccountBetween(state.spaces, accountId, from ?? PERSONAL, to ?? PERSONAL) });
    },
    async migrate() {
      throw new Error('Not available in the demo.');
    },
    async cleanupLegacy() {
      throw new Error('Not available in the demo.');
    },
    async rollback() {
      throw new Error('Not available in the demo.');
    },
    watchMigration: (cb) => watch(() => null, cb),

    // There's no one else to sign in as in the demo: inviting, accepting and handing a business on need real
    // accounts. Its pretend accountant can still be given another role or removed.
    watchInvites: (_b, cb) => watch((): Invite[] => [], cb),
    watchMyInvites: (_email, cb) => watch((): Invite[] => [], cb),
    async getInvite() {
      return null;
    },
    async inviteMember() {
      throw new Error(NOT_IN_DEMO);
    },
    async revokeInvite() {},
    async acceptInvite() {
      throw new Error(NOT_IN_DEMO);
    },
    async removeMember(businessId, memberUid) {
      const doc = state.businesses[businessId];
      const member = doc?.members[memberUid];
      if (!doc || !member) return;
      if (doc.ownerUid !== uid) throw new Error('Only the business’s owner can remove people.');
      if (member.role === 'owner') throw new Error('The owner can’t be removed.');
      const { [memberUid]: _, ...members } = doc.members;
      commit({ ...state, businesses: { ...state.businesses, [businessId]: { ...doc, members, memberUids: doc.memberUids.filter((m) => m !== memberUid) } } });
    },
    async setMemberRole(businessId, memberUid, role) {
      const doc = state.businesses[businessId];
      const member = doc?.members[memberUid];
      if (!doc || !member) throw new Error('That person isn’t a member any more.');
      if (doc.ownerUid !== uid) throw new Error('Only the business’s owner can change roles.');
      if (member.role === 'owner') throw new Error('To hand the business on, make someone else its owner.');
      commit({ ...state, businesses: { ...state.businesses, [businessId]: { ...doc, members: { ...doc.members, [memberUid]: { ...member, role } } } } });
    },
    async leaveBusiness() {
      throw new Error(NOT_IN_DEMO);
    },
    async transferOwnership() {
      throw new Error(NOT_IN_DEMO);
    },
    // The demo has one person, whose own rows are never mirrored to them: there's nothing to copy.
    async syncMirrors() {
      return { rows: 0, written: 0, removed: 0, shared: 0 };
    },
  };

  const across: CrossSpaceWrites = {
    async updateTransactions(writes) {
      writes.forEach((w) => assertRowId(w.id));
      // In order, so a later patch to the same row wins, as with separate writes; one commit, as one batch.
      const patches = new Map<string, Map<string, TransactionPatch>>();
      for (const { space, id, patch } of writes) {
        const inSpace = patches.get(space) ?? new Map<string, TransactionPatch>();
        inSpace.set(id, { ...inSpace.get(id), ...patch });
        patches.set(space, inSpace);
      }
      const next = { ...state.spaces };
      for (const [space, byId] of patches) {
        const s = spaceOf(space);
        next[space] = { ...s, transactions: s.transactions.map((t) => (byId.has(t.id) ? { ...t, ...byId.get(t.id) } : t)) };
      }
      commit({ ...state, spaces: next });
    },
    async addTransferSide(side, sideSpace, original, originalSpace) {
      assertRowId(original.id);
      const target = spaceOf(sideSpace);
      const existing = target.transactions.find((t) => t.id === side.id);
      if (existing?.transferId && existing.transferId !== side.transferId) throw new Error(SIDE_TAKEN);
      const sideRows = existing
        ? target.transactions.map((t) => (t.id === side.id ? { ...t, transferId: side.transferId } : t))
        : [...target.transactions, { ...side, createdAt: Date.now() }];
      const next = { ...state.spaces, [sideSpace]: { ...target, transactions: sideRows } };
      const source = next[originalSpace] ?? EMPTY_SPACE;
      next[originalSpace] = { ...source, transactions: source.transactions.map((t) => (t.id === original.id ? { ...t, ...original.patch } : t)) };
      commit({ ...state, spaces: next });
    },
    async deleteTransaction(id, rowSpace, free, freeSpace) {
      assertRowId(id);
      assertRowId(free.id);
      const target = spaceOf(rowSpace);
      const next = { ...state.spaces, [rowSpace]: { ...target, transactions: target.transactions.filter((t) => t.id !== id) } };
      const other = next[freeSpace] ?? EMPTY_SPACE;
      next[freeSpace] = { ...other, transactions: other.transactions.map((t) => (t.id === free.id ? { ...t, ...free.patch } : t)) };
      commit({ ...state, spaces: next });
    },
    async restoreTransaction(row, rowSpace, relink, relinkSpace) {
      assertRowId(row.id);
      assertRowId(relink.id);
      const target = spaceOf(rowSpace);
      const next = { ...state.spaces, [rowSpace]: { ...target, transactions: [...target.transactions.filter((t) => t.id !== row.id), row] } };
      const other = next[relinkSpace] ?? EMPTY_SPACE;
      next[relinkSpace] = { ...other, transactions: other.transactions.map((t) => (t.id === relink.id ? { ...t, ...relink.patch } : t)) };
      commit({ ...state, spaces: next });
    },
  };

  const spaces = new Map<string, SpaceStore>();
  return {
    uid,
    personal,
    spaceFor(businessId) {
      let store = spaces.get(businessId);
      if (!store) spaces.set(businessId, (store = spaceStore(businessId)));
      return store;
    },
    across,
    sharing,
    groups,
  };
}

/** The user's own space as one store, with no business spaces (legacy mode): what the tests of a single store use. */
export function createMemoryStore(seed: () => Seed): FinanceStore {
  const root = createMemoryRoot(seed);
  return createMergedStore(root.personal, new Map(), { layout: 1, roles: new Map(), moveAccount: root.sharing.moveAccount, across: root.across });
}
