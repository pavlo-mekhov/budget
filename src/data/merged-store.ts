import { defaultCategories, OWNER_CATEGORIES } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import type { ReceiptTaxes } from '@/lib/hst';
import { isMirror, withoutOwnMirrors } from '@/lib/mirrors';
import type { Account, Category, CreditNote, DateRange, ImportBatch, Invoice, InvoicePayment, NewTransaction, Role, Rule, Transaction } from '@/lib/types';

import { PERSONAL, type CrossSpaceWrites, type PersonalStore, type SpaceKey, type SpaceStore } from './space-store';
import type { FinanceStore, TransactionPatch, Unsubscribe } from './store';
import { freeDanglingTransferLinks } from './transfer-actions';

/**
 * The user's spaces (space-store.ts) as one FinanceStore: everything above it sees the data as it always has, with
 * every account a business's space holds stamped with that business's ID (so businessOf, the Business tab and the
 * budget work as before). Reads combine the spaces; each write goes to the space the thing it's about is in.
 *
 * With no business spaces (legacy mode: the businesses still in the profile, or none), it's the personal store.
 */

export interface MergedOptions {
  /**
   * 2: businesses live in their spaces. Invoices are read there and not from the profile's old copies, and
   * business category definitions are written to each business the user owns. 1: as before shared businesses.
   */
  layout: 1 | 2;
  /** The user's role in each business space given, by business ID. */
  roles: Map<string, Role>;
  /** Moves an account and everything on it to another space (SharingStore.moveAccount; null: personal). */
  moveAccount?: (accountId: string, from: string | null, to: string | null) => Promise<void>;
  /** The signed-in user's uid: their own rows' mirrors in a business (lib/mirrors.ts) are left out, as their rows count. */
  viewer?: string;
  /**
   * Writes across spaces in one batch (FinanceRoot.across): the two sides of a transfer between them. Required, so
   * a store can't be made that writes such a pair as two separate writes, or can't add one at all.
   */
  across: CrossSpaceWrites;
  /**
   * Watches one space's transactions in a range. The provider passes its per-space TransactionCache, so every merged
   * store of a session shares one listener per space and range. Unset: the space store's own watch.
   */
  watchTransactions?: (space: SpaceKey, range: DateRange, cb: (rows: Transaction[]) => void) => Unsubscribe;
}

export interface MergedStore extends FinanceStore {
  /** Each space's categories, by space (PERSONAL and the business IDs), for categoriesOf; mergeCategories makes the combined list. */
  watchCategoriesBySpace(cb: (bySpace: Map<SpaceKey, Category[]>) => void): Unsubscribe;
  /** Each space's learned rules, by space, for rulesOf; mergeRules makes the combined list. */
  watchRulesBySpace(cb: (bySpace: Map<SpaceKey, Rule[]>) => void): Unsubscribe;
}

/**
 * Rows of every space by ID. A business's copy wins over a personal one with the same ID: until the owner runs
 * cleanupLegacyBusinessData, the migration's source rows are still in their personal space, under the same IDs.
 */
export function mergeById<T extends { id: string }>(bySpace: Map<SpaceKey, T[]>): { rows: T[]; spaceOf: Map<string, SpaceKey> } {
  const byId = new Map<string, T>();
  const spaceOf = new Map<string, SpaceKey>();
  const keys = [...bySpace.keys()].sort((a, b) => (a === PERSONAL ? -1 : b === PERSONAL ? 1 : 0));
  for (const key of keys) {
    for (const row of bySpace.get(key) ?? []) {
      byId.set(row.id, row);
      spaceOf.set(row.id, key);
    }
  }
  return { rows: [...byId.values()], spaceOf };
}

/**
 * On layout 2, until cleanupLegacyBusinessData, the user's own space still holds the migration's sources under the
 * same IDs: each moved account (its stored businessId names one of the business spaces), with its rows and imports.
 * mergeById hides one only while the business's copy is there, so one deleted or moved since would show through, as
 * it was before the migration: these are left out instead. A row on a personal account filed to a business stays, and
 * so does an account moved back to the user (moveAccountDocs stores it with no business).
 */
export function legacyAccountIds(personalAccounts: Account[], businesses: { has(id: string): boolean }): Set<string> {
  return new Set(personalAccounts.filter((a) => typeof a.businessId === 'string' && businesses.has(a.businessId)).map((a) => a.id));
}

/** The spaces' rows or imports, less the user's own space's on the accounts in `legacy` (legacyAccountIds). */
export function withoutLegacy<T extends { accountId: string }>(bySpace: Map<SpaceKey, T[]>, legacy: Set<string>): Map<SpaceKey, T[]> {
  if (!legacy.size) return bySpace;
  return new Map([...bySpace].map(([key, rows]) => [key, key === PERSONAL ? rows.filter((r) => !legacy.has(r.accountId)) : rows]));
}

/** A business space's accounts carry its ID, as a business's accounts in the profile's days did. */
export function stampAccounts(bySpace: Map<SpaceKey, Account[]>): Map<SpaceKey, Account[]> {
  return new Map([...bySpace].map(([key, accounts]) => [key, key === PERSONAL ? accounts : accounts.map((a) => ({ ...a, businessId: key }))]));
}

/**
 * One list of categories. The same ID in several spaces is one category: a business category's definition is the
 * business spaces' (each business of an owner has the same, as every save goes to all of them), any other's the
 * personal space's. In order.
 */
export function mergeCategories(bySpace: Map<SpaceKey, Category[]>): Category[] {
  const preferred = (c: Category, key: SpaceKey) => (c.group === 'business' ? key !== PERSONAL : key === PERSONAL);
  const byId = new Map<string, { c: Category; key: SpaceKey }>();
  for (const [key, categories] of bySpace) {
    for (const c of categories) {
      const kept = byId.get(c.id);
      if (!kept || (preferred(c, key) && !preferred(kept.c, kept.key))) byId.set(c.id, { c, key });
    }
  }
  return [...byId.values()].map(({ c }) => c).sort((a, b) => a.order - b.order);
}

/** Every space's rules; the same rule ID in several spaces (the migration's copies) is the one saved last. */
export function mergeRules(bySpace: Map<SpaceKey, Rule[]>): Rule[] {
  const byId = new Map<string, Rule>();
  for (const rules of bySpace.values()) {
    for (const r of rules) {
      const kept = byId.get(r.id);
      if (!kept || r.createdAt > kept.createdAt) byId.set(r.id, r);
    }
  }
  return [...byId.values()];
}

/** The built-in personal categories' IDs: every user has them from setup (and an owner the owner ones with a business). */
const BUILT_IN_PERSONAL = new Set([...defaultCategories(), ...OWNER_CATEGORIES].map((c) => c.id));

/**
 * The categories a business's money is filed with: its own space's, then the personal ones it doesn't have. For a
 * business shared with the user (`shared`), of the user's personal ones only the built-in ones: its owner's own are
 * in their personal space, which the user can't read, and money on its accounts filed as the owner's own must be on
 * an ID the owner has too, not on one of the user's own (their business categories, copies their own businesses'
 * migration left in their space, or one they added), which the owner would see as deleted.
 */
export function categoriesOfSpace(bySpace: Map<SpaceKey, Category[]>, space: SpaceKey, shared = false): Category[] {
  const personal = bySpace.get(PERSONAL) ?? [];
  return mergeCategories(new Map([[space, bySpace.get(space) ?? []], [PERSONAL, shared ? personal.filter((c) => c.group !== 'business' && BUILT_IN_PERSONAL.has(c.id)) : personal]]));
}

/**
 * One person's spaces of `bySpace`: a business shared with the user (`business`, one not in `owned`) alone, else the
 * user's own (personal and the businesses they own). Categories and learned rules are a person's: someone who keeps
 * the books of another's business as well as their own keeps two people's, and one's rules and categories mustn't
 * file the other's money.
 */
export function personSpaces<T>(bySpace: Map<SpaceKey, T>, business: string | null, owned: ReadonlySet<string>): Map<SpaceKey, T> {
  const theirs = business && !owned.has(business) ? bySpace.get(business) : undefined;
  if (business && theirs) return new Map([[business, theirs]]);
  return new Map([...bySpace].filter(([key]) => key === PERSONAL || owned.has(key)));
}

const byCreatedAt = (a: { createdAt: number }, b: { createdAt: number }) => a.createdAt - b.createdAt;
const byDateDesc = (a: { date: string }, b: { date: string }) => b.date.localeCompare(a.date);

export function createMergedStore(personal: PersonalStore, spaces: Map<string, SpaceStore>, options: MergedOptions): MergedStore {
  const { layout, roles, moveAccount, across, viewer } = options;
  const watchSpaceRows = options.watchTransactions ?? ((space: SpaceKey, range: DateRange, cb: (rows: Transaction[]) => void) => storeOf(space).watchTransactions(range, cb));
  const keys: SpaceKey[] = [PERSONAL, ...spaces.keys()];
  const storeOf = (key: SpaceKey): SpaceStore => (key === PERSONAL ? personal : (spaces.get(key) ?? personal));
  /** The business spaces the user owns: where a business category's definition is written. */
  const owned = [...spaces.keys()].filter((b) => roles.get(b) === 'owner');
  /** The space a business's own things go to: its space, else (legacy, or a business not open to the user) personal. */
  const spaceForBusiness = (businessId: string | null | undefined): SpaceKey => (businessId && spaces.has(businessId) ? businessId : PERSONAL);
  const asOwner = (key: SpaceKey) => (key === PERSONAL ? null : key);
  /** The user's own money's spaces: personal, and the businesses they own. */
  const ownSpace = (key: SpaceKey) => key === PERSONAL || roles.get(key) === 'owner';
  /**
   * Refuses a transfer link between spaces `a` and `b` unless they're one person's money: the user's own spaces, or
   * one business. A bookkeeper's own −$500 linked to the business's +$500 would turn the owner's income into a
   * transfer from the bookkeeper, with its other side in a space the owner can't open; the rules can't tell, as each
   * side is a write the user may make. TransfersReview offers no such pair (moneyHolder); this keeps any caller from
   * writing one. Unlinking stays open, so a link made before (the old owner's, after handing a business on) can go.
   */
  const refuseLinkAcross = (a: SpaceKey, b: SpaceKey) => {
    if (a !== b && !(ownSpace(a) && ownSpace(b))) {
      throw new Error('Only one person’s money links as a transfer: your own accounts with each other, or a business’s accounts with each other.');
    }
  };

  /**
   * Whether the other side of a transfer linked in space `key` is in a space the user can read. In their own spaces it
   * is (refuseLinkAcross). In a business shared with them, only when the row says it's in a business open to them
   * (transferOwner): one in the owner's own money (null) or in a business they aren't in can't be read, so it would
   * look gone, and freeing it would unlink the owner's draws and contributions, by a bookkeeper (an accountant's write
   * is refused). Unset there, it's unknown, and left alone too.
   */
  const otherSideReadable = (key: SpaceKey, t: Pick<Transaction, 'transferOwner'>) =>
    ownSpace(key) || (typeof t.transferOwner === 'string' && spaces.has(t.transferOwner));

  // Where each thing is, from what the watches and reads have shown, for routing writes to its space.
  const txSpace = new Map<string, SpaceKey>();
  const accountSpace = new Map<string, SpaceKey>();
  const importSpace = new Map<string, SpaceKey>();
  const receiptSpace = new Map<string, SpaceKey>();
  const ruleSpaces = new Map<string, Set<SpaceKey>>();
  /** The spaces each category is in, from the latest of every space's (null: not watched yet). */
  let categoryIndex: Map<string, Set<SpaceKey>> | null = null;
  const indexCategories = (bySpace: Map<SpaceKey, Category[]>) => {
    categoryIndex = new Map();
    for (const [key, categories] of bySpace) for (const c of categories) categoryIndex.set(c.id, new Set([...(categoryIndex.get(c.id) ?? []), key]));
  };

  /**
   * Watch `subscribe` in every space (`only`: those), calling `emit` with each space's latest once every one has
   * answered, and again on every change after. A space that fails answers empty (createFirestoreStore).
   */
  function watchEach<T>(subscribe: (store: SpaceStore, key: SpaceKey, cb: (value: T) => void) => Unsubscribe, emit: (bySpace: Map<SpaceKey, T>) => void, only = keys): Unsubscribe {
    const latest = new Map<SpaceKey, T>();
    const subs = only.map((key) =>
      subscribe(storeOf(key), key, (value) => {
        latest.set(key, value);
        if (latest.size === only.length) emit(new Map(only.map((k) => [k, latest.get(k)!])));
      })
    );
    return () => subs.forEach((unsub) => unsub());
  }

  /** Read every space's current value once (a one-off watch), for routing a write to something no watch has shown yet. */
  function readEach<T>(subscribe: (store: SpaceStore, cb: (value: T) => void) => Unsubscribe): Promise<Map<SpaceKey, T>> {
    return new Promise((resolve) => {
      let stop: Unsubscribe | null = null;
      let done = false;
      stop = watchEach<T>(
        (store, _key, cb) => subscribe(store, cb),
        (bySpace) => {
          if (done) return;
          done = true;
          resolve(bySpace);
          // Called from inside the first emit: unsubscribe once watchEach has returned.
          queueMicrotask(() => stop?.());
        }
      );
      if (done) stop();
    });
  }

  /** The user's own accounts that are a migration's old copies (legacyAccountIds); none outside layout 2. */
  const legacyOf = (personalAccounts: Account[]) => (layout === 2 && spaces.size ? legacyAccountIds(personalAccounts, spaces) : new Set<string>());
  /** Every space's accounts, less the user's own old copies. */
  function withoutLegacyAccounts(bySpace: Map<SpaceKey, Account[]>): Map<SpaceKey, Account[]> {
    const legacy = legacyOf(bySpace.get(PERSONAL) ?? []);
    if (!legacy.size) return bySpace;
    return new Map([...bySpace].map(([key, accounts]) => [key, key === PERSONAL ? accounts.filter((a) => !legacy.has(a.id)) : accounts]));
  }

  /**
   * `watch` (every space's rows or imports, by space) less the user's own old copies on a migration's accounts: the
   * user's accounts are watched alongside, and `cb` runs once both have answered, and on every change after.
   */
  function watchWithoutLegacy<T extends { accountId: string }>(watch: (emit: (bySpace: Map<SpaceKey, T[]>) => void) => Unsubscribe, cb: (bySpace: Map<SpaceKey, T[]>) => void): Unsubscribe {
    if (layout !== 2 || !spaces.size) return watch(cb);
    let legacy: Set<string> | null = null;
    let latest: Map<SpaceKey, T[]> | null = null;
    const emit = () => {
      if (legacy && latest) cb(withoutLegacy(latest, legacy));
    };
    const stopAccounts = personal.watchAccounts((accounts) => {
      legacy = legacyOf(accounts);
      emit();
    });
    const stop = watch((bySpace) => {
      latest = bySpace;
      emit();
    });
    return () => {
      stopAccounts();
      stop();
    };
  }

  const indexAccounts = (bySpace: Map<SpaceKey, Account[]>) => mergeById(bySpace).spaceOf.forEach((key, id) => accountSpace.set(id, key));
  /** Mirrors shown: read-only, so a write to one is refused here with a reason rather than by the rules. */
  const mirrorIds = new Set<string>();
  const indexTransactions = (spaceOf: Map<string, SpaceKey>, rows: Transaction[]) => {
    spaceOf.forEach((key, id) => txSpace.set(id, key));
    for (const t of rows) {
      if (t.receiptId) receiptSpace.set(t.receiptId, spaceOf.get(t.id) ?? PERSONAL);
      if (isMirror(t)) mirrorIds.add(t.id);
    }
  };
  /** Each space's rows less the mirrors of the viewer's own rows, which count among the viewer's (lib/mirrors.ts). */
  const withoutOwn = (bySpace: Map<SpaceKey, Transaction[]>) =>
    viewer ? new Map([...bySpace].map(([key, rows]) => [key, key === PERSONAL ? rows : withoutOwnMirrors(rows, viewer)])) : bySpace;
  const assertNotMirror = (id: string) => {
    if (mirrorIds.has(id)) throw new Error('This is a copy of a business expense someone paid personally: only they can change it, from their own transactions.');
  };

  async function accountSpaceOf(accountId: string): Promise<SpaceKey> {
    if (!spaces.size) return PERSONAL;
    if (!accountSpace.has(accountId)) indexAccounts(withoutLegacyAccounts(await readEach<Account[]>((s, cb) => s.watchAccounts(cb))));
    return accountSpace.get(accountId) ?? PERSONAL;
  }

  async function importSpaceOf(importId: string): Promise<SpaceKey> {
    if (!spaces.size) return PERSONAL;
    if (!importSpace.has(importId)) mergeById(await readEach<ImportBatch[]>((s, cb) => s.watchImports(cb))).spaceOf.forEach((key, id) => importSpace.set(id, key));
    return importSpace.get(importId) ?? PERSONAL;
  }

  async function txSpaceOf(id: string): Promise<SpaceKey> {
    if (!spaces.size) return PERSONAL;
    const known = txSpace.get(id);
    if (known !== undefined && (known === PERSONAL || spaces.has(known))) return known;
    // Not shown by any watch yet: look it up, a business's copy first (as mergeById prefers it).
    for (const key of [...spaces.keys(), PERSONAL]) {
      if (await storeOf(key).getTransaction(id)) {
        txSpace.set(id, key);
        return key;
      }
    }
    return PERSONAL;
  }

  /** The spaces a category is written to: a business category's to each business the user owns (none: personal). */
  function categorySpaces(group: Category['group'] | undefined): SpaceKey[] {
    if (layout !== 2 || !owned.length) return [PERSONAL];
    if (group === 'business') return owned;
    // Transfer categories are used on both sides of a transfer, so each space has them.
    if (group === 'transfer') return [PERSONAL, ...owned];
    return [PERSONAL];
  }

  /** An account's fields as stored in `key`: a business's space knows whose its accounts are, so they don't say. */
  function accountFields<T extends { businessId?: string | null }>(data: T, key: SpaceKey): T {
    if (key !== PERSONAL) {
      const { businessId: _, ...rest } = data;
      return rest as T;
    }
    // On layout 2 a personal account is no business's.
    return layout === 2 && spaces.size && 'businessId' in data ? { ...data, businessId: null } : data;
  }

  /**
   * Moves the account to the space its new owner's money is kept in, if an edit with these fields changes it to
   * another one (layout 2), and answers the space the account is in after.
   */
  async function moveIfOwnerChanged(id: string, from: SpaceKey, data: { businessId?: string | null }): Promise<SpaceKey> {
    if (layout !== 2 || !spaces.size || !('businessId' in data)) return from;
    const to = spaceForBusiness(data.businessId);
    if (to === from) return from;
    if (!moveAccount) throw new Error('Moving an account to another owner isn’t available here.');
    await moveAccount(id, asOwner(from), asOwner(to));
    accountSpace.set(id, to);
    return to;
  }

  /**
   * A row moved to an account in another space: written there, then deleted here once the server has stored it
   * (putTransaction waits for it), so a write refused there doesn't lose the row; such a move needs a connection. A
   * linked transfer stays put, as its other side's owner would change under it; so does a row with a receipt, whose
   * document and file are in the row's space and would stay behind (moveAccount and deleteBusiness, which move a
   * space's receipts with their rows, look for them only there). A split's space stays with the row's old one.
   * Only between the user's own spaces (personal, and the businesses they own): a bookkeeper taking a row out of a
   * business would take it from the owner's books, and putting the user's own money into someone else's business
   * isn't theirs to do; the rules allow both, as a bookkeeper may add and delete the business's rows (moveTargets
   * keeps the form from offering it).
   */
  async function moveRow(id: string, from: SpaceKey, to: SpaceKey, patch: TransactionPatch) {
    if (!ownSpace(from) || !ownSpace(to)) throw new Error('Only the business’s owner can move its money in or out: pick one of its own accounts.');
    const row = await storeOf(from).getTransaction(id);
    if (!row) throw new Error('That transaction isn’t there any more.');
    if (row.transferId) throw new Error('Unlink this transfer first: a linked transfer can’t move between your own and a business’s accounts.');
    if (row.receiptId) throw new Error('This transaction has a receipt attached: it can’t move between your own and a business’s accounts, or to another business’s.');
    // Whole, by ID: an old copy the migration left in the user's space has the same ID, and an import's dedupe
    // would skip the row for it.
    await storeOf(to).putTransaction({ ...row, ...patch });
    await storeOf(from).deleteTransaction(id);
    txSpace.set(id, to);
  }

  /** Runs `write` on each space's share of `ids`, by the space each row is in. */
  async function bySpace(ids: string[], write: (store: SpaceStore, ids: string[]) => Promise<void>) {
    const groups = new Map<SpaceKey, string[]>();
    for (const id of ids) {
      const key = await txSpaceOf(id);
      groups.set(key, [...(groups.get(key) ?? []), id]);
    }
    await Promise.all([...groups].map(([key, group]) => write(storeOf(key), group)));
  }

  /** The first of these spaces that has the receipt answers: the one its row is in first. */
  async function firstWith<T>(receiptId: string, read: (store: SpaceStore) => Promise<T | null>): Promise<T | null> {
    const first = receiptSpace.get(receiptId);
    const order = [...new Set([...(first !== undefined ? [first] : []), PERSONAL, ...spaces.keys()])].filter((k) => k === PERSONAL || spaces.has(k));
    for (const key of order) {
      const found = await read(storeOf(key));
      if (found) return found;
    }
    return null;
  }

  function watchCategoriesBySpace(cb: (bySpace: Map<SpaceKey, Category[]>) => void): Unsubscribe {
    return watchEach<Category[]>(
      (s, _k, next) => s.watchCategories(next),
      (bySpace) => {
        indexCategories(bySpace);
        cb(bySpace);
      }
    );
  }

  function watchRulesBySpace(cb: (bySpace: Map<SpaceKey, Rule[]>) => void): Unsubscribe {
    return watchEach<Rule[]>(
      (s, _k, next) => s.watchRules(next),
      (bySpace) => {
        for (const [key, rules] of bySpace) for (const r of rules) ruleSpaces.set(r.id, new Set([...(ruleSpaces.get(r.id) ?? []), key]));
        cb(bySpace);
      }
    );
  }

  /** Every space's answer to a one-off read of rows, less the user's old copies, merged by ID (as watchTransactions). */
  async function readRows(read: (store: SpaceStore, key: SpaceKey) => Promise<Transaction[]>): Promise<Transaction[]> {
    const found = await Promise.all(keys.map(async (key) => [key, await read(storeOf(key), key)] as const));
    const legacy = layout === 2 && spaces.size ? legacyOf((await readEach<Account[]>((s, cb) => s.watchAccounts(cb))).get(PERSONAL) ?? []) : new Set<string>();
    const { rows, spaceOf } = mergeById(withoutOwn(withoutLegacy(new Map(found), legacy)));
    indexTransactions(spaceOf, rows);
    return rows;
  }

  /**
   * After rows go (a deleted account, an undone import): each space frees the other sides linked to them within it,
   * and this frees those in the user's other spaces (freeDanglingTransferLinks over every space), so no row is left
   * linked to one that's gone. Only with business spaces: alone, the space has done it already.
   */
  async function freeAcrossSpaces() {
    if (!spaces.size) return;
    const categories = mergeCategories(await readEach<Category[]>((s, cb) => s.watchCategories(cb)));
    await freeDanglingTransferLinks(merged, categories);
  }

  /** Invoices live with their business: in its space on layout 2, else (legacy) under the user. */
  const invoiceSpaces = layout === 2 ? [...spaces.keys()] : [PERSONAL];

  const merged: MergedStore = {
    ensureSetup: (displayName) => personal.ensureSetup(displayName),
    watchProfile: (cb) => personal.watchProfile(cb),
    updateProfile: (patch) => personal.updateProfile(patch),

    watchAccounts(cb) {
      return watchEach<Account[]>(
        (s, _k, next) => s.watchAccounts(next),
        (all) => {
          const bySpace = withoutLegacyAccounts(all);
          indexAccounts(bySpace);
          cb(mergeById(stampAccounts(bySpace)).rows.sort(byCreatedAt));
        }
      );
    },
    watchCategories: (cb) => watchCategoriesBySpace((bySpace) => cb(mergeCategories(bySpace))),
    watchCategoriesBySpace,
    watchRules: (cb) => watchRulesBySpace((bySpace) => cb(mergeRules(bySpace))),
    watchRulesBySpace,
    watchImports(cb) {
      return watchWithoutLegacy<ImportBatch>(
        (emit) => watchEach<ImportBatch[]>((s, _k, next) => s.watchImports(next), emit),
        (bySpace) => {
          const { rows, spaceOf } = mergeById(bySpace);
          spaceOf.forEach((key, id) => importSpace.set(id, key));
          cb(rows.sort((a, b) => b.createdAt - a.createdAt));
        }
      );
    },
    watchTransactions(range, cb) {
      return watchWithoutLegacy<Transaction>(
        (emit) => watchEach<Transaction[]>((_s, key, next) => watchSpaceRows(key, range, next), emit),
        (bySpace) => {
          const { rows, spaceOf } = mergeById(withoutOwn(bySpace));
          indexTransactions(spaceOf, rows);
          cb(rows.sort(byDateDesc));
        }
      );
    },
    getTransactionsOn: (dates) => readRows((s) => s.getTransactionsOn(dates)),
    getTransactionsById: (ids) => readRows((s) => s.getTransactionsById(ids)),
    // Only the linked rows whose other side the user can read (otherSideReadable): freeDanglingTransferLinks takes a
    // partner it can't find for one that's gone, and frees the row.
    getLinkedTransactions: () => readRows(async (s, key) => (await s.getLinkedTransactions()).filter((t) => otherSideReadable(key, t))),
    async getAccountTransactions(accountId) {
      // From the account's space only: the user's own space may still hold a migration's old copies under its ID.
      const key = await accountSpaceOf(accountId);
      const rows = await storeOf(key).getAccountTransactions(accountId);
      indexTransactions(new Map(rows.map((t) => [t.id, key])), rows);
      return rows;
    },

    async saveAccount({ id, ...data }) {
      if (!id) {
        const key = spaceForBusiness(data.businessId);
        const created = await storeOf(key).saveAccount(accountFields(data, key));
        accountSpace.set(created, key);
        return created;
      }
      // Moved first, then edited where it is now. Written before the move, the edit could still be on its way to the
      // server while the moveAccount function copies the account and deletes it: the copy would miss it, or the write
      // would fail on the deleted account.
      const key = await moveIfOwnerChanged(id, await accountSpaceOf(id), data);
      await storeOf(key).saveAccount({ id, ...accountFields(data, key) });
      return id;
    },
    async updateAccount(id, patch) {
      // As saveAccount: moved first, then edited.
      const key = await moveIfOwnerChanged(id, await accountSpaceOf(id), patch);
      await storeOf(key).updateAccount(id, accountFields(patch, key));
    },
    async deleteAccount(id) {
      await storeOf(await accountSpaceOf(id)).deleteAccount(id);
      await freeAcrossSpaces();
    },

    async saveCategory(input) {
      let targets = categorySpaces(input.group);
      // A category already saved also goes to every other space it's in that the user may write to. Moved between
      // the business group and a personal one, the copy its old group put there would otherwise keep the old group,
      // and be the definition mergeCategories (and a business's categoriesOf) prefers for it.
      if (input.id && layout === 2 && owned.length) {
        if (!categoryIndex) indexCategories(await readEach<Category[]>((s, cb) => s.watchCategories(cb)));
        const held = [...(categoryIndex?.get(input.id) ?? [])].filter((k) => k === PERSONAL || owned.includes(k));
        targets = [...new Set([...targets, ...held])];
      }
      if (targets.length === 1) return storeOf(targets[0]).saveCategory(input);
      // One ID in every space, so the definitions stay one category.
      const id = input.id ?? randomId();
      await Promise.all(targets.map((key) => storeOf(key).saveCategory({ ...input, id })));
      return id;
    },
    async deleteCategory(id) {
      // Wherever it's used: rows in every space the user owns lose it, and the rules pointing at it go.
      const targets = layout === 2 ? [PERSONAL, ...owned] : [PERSONAL];
      for (const key of targets) await storeOf(key).deleteCategory(id);
    },

    async saveRule(pattern, categoryId, side, businessId) {
      await storeOf(layout === 2 ? spaceForBusiness(businessId) : PERSONAL).saveRule(pattern, categoryId, side);
    },
    async deleteRule(id, businessId) {
      if (businessId !== undefined) return storeOf(layout === 2 ? spaceForBusiness(businessId) : PERSONAL).deleteRule(id);
      // Only from the user's own spaces. A business's rule IDs are the same in every business (business--staples), so
      // the user's own rule would take the one with that ID in a business they keep the books for, which is its owner's.
      const where = [...(ruleSpaces.get(id) ?? [PERSONAL])].filter((k) => k === PERSONAL || (spaces.has(k) && ownSpace(k)));
      await Promise.all((where.length ? where : [PERSONAL]).map((key) => storeOf(key).deleteRule(id)));
    },

    async addTransactions(transactions, batch) {
      if (!spaces.size) return personal.addTransactions(transactions, batch);
      const groups = new Map<SpaceKey, NewTransaction[]>();
      for (const t of transactions) {
        const key = await accountSpaceOf(t.accountId);
        groups.set(key, [...(groups.get(key) ?? []), t]);
      }
      const batchSpace = batch ? await accountSpaceOf(batch.accountId) : null;
      const result = { added: 0, skipped: 0, importId: null as string | null };
      for (const [key, rows] of groups) {
        const r = await storeOf(key).addTransactions(rows, key === batchSpace ? batch : undefined);
        result.added += r.added;
        result.skipped += r.skipped;
        if (r.importId) {
          result.importId = r.importId;
          importSpace.set(r.importId, key);
        }
        rows.forEach((t) => txSpace.set(t.id, key));
      }
      return result;
    },
    async undoImport(id) {
      const key = await importSpaceOf(id);
      // The other sides its auto-transfers added in the user's other spaces (their personal chequing filling an account
      // of a business they own; a business's account fills only its own, canAutoTransferTo) go too, as in its own
      // (goesWithImport): there they're the only rows with its ID, and there's no record to undo. Those first, so a
      // failure leaves the record, and the undo can be tried again.
      for (const other of keys) if (other !== key && ownSpace(other)) await storeOf(other).undoImport(id);
      await storeOf(key).undoImport(id);
      await freeAcrossSpaces();
    },
    async updateTransaction(id, patch) {
      assertNotMirror(id);
      const from = await txSpaceOf(id);
      if (patch.accountId !== undefined && spaces.size) {
        const to = await accountSpaceOf(patch.accountId);
        if (to !== from) return moveRow(id, from, to, patch);
      }
      await storeOf(from).updateTransaction(id, patch);
    },
    async updateTransactions(writes) {
      writes.forEach((w) => assertNotMirror(w.id));
      if (!spaces.size) return personal.updateTransactions(writes);
      const placed = await Promise.all(writes.map(async (w) => ({ ...w, space: await txSpaceOf(w.id) })));
      const inSpaces = new Set(placed.map((w) => w.space));
      const placedSpace = new Map(placed.map((w) => [w.id, w.space]));
      for (const { space, patch } of placed) if (patch.transferId) refuseLinkAcross(space, placedSpace.get(patch.transferId) ?? (await txSpaceOf(patch.transferId)));
      if (inSpaces.size === 1) return storeOf(placed[0].space).updateTransactions(writes);
      // The two sides of a transfer between the user's money and a business's: one batch, as within a space.
      return across.updateTransactions(placed);
    },
    async addTransferSide(side, original) {
      if (!spaces.size) return personal.addTransferSide(side, original);
      const [sideSpace, originalSpace] = await Promise.all([accountSpaceOf(side.accountId), txSpaceOf(original.id)]);
      refuseLinkAcross(sideSpace, originalSpace);
      if (sideSpace === originalSpace) await storeOf(sideSpace).addTransferSide(side, original);
      else await across.addTransferSide(side, sideSpace, original, originalSpace);
      txSpace.set(side.id, sideSpace);
    },
    async restoreTransaction(row, relink) {
      if (!spaces.size) return personal.restoreTransaction(row, relink);
      // Back in its account's space (where it was deleted from), and its other side relinked where that is.
      const rowSpace = await accountSpaceOf(row.accountId);
      const relinkSpace = relink ? await txSpaceOf(relink.id) : rowSpace;
      if (!relink || relinkSpace === rowSpace) await storeOf(rowSpace).restoreTransaction(row, relink);
      else await across.restoreTransaction(row, rowSpace, relink, relinkSpace);
      txSpace.set(row.id, rowSpace);
    },
    async recategorize(ids, categoryId) {
      // A rule learned from a row re-files the rows like it on screen; a mirror among them is its payer's to file.
      await bySpace(ids.filter((id) => !mirrorIds.has(id)), (store, group) => store.recategorize(group, categoryId));
    },
    async deleteTransaction(id, free) {
      assertNotMirror(id);
      if (free) assertNotMirror(free.id);
      const rowSpace = await txSpaceOf(id);
      // Its other side freed where that is: in the same space's write, or one across the two.
      const freeSpace = free ? await txSpaceOf(free.id) : rowSpace;
      if (!free || freeSpace === rowSpace) await storeOf(rowSpace).deleteTransaction(id, free);
      else await across.deleteTransaction(id, rowSpace, free, freeSpace);
    },

    canReadReceipts: () => personal.canReadReceipts(),
    async readReceipt(transactionId, file) {
      assertNotMirror(transactionId);
      const key = await txSpaceOf(transactionId);
      const read = await storeOf(key).readReceipt(transactionId, file);
      receiptSpace.set(read.receiptId, key);
      return read;
    },
    getReceipt: (receiptId) => firstWith(receiptId, (s) => s.getReceipt(receiptId)),
    receiptUrl: (receiptId) => firstWith(receiptId, (s) => s.receiptUrl(receiptId)),
    watchReceiptTaxes(cb) {
      return watchEach<ReceiptTaxes>(
        (s, _k, next) => s.watchReceiptTaxes(next),
        (bySpace) => cb(new Map([...bySpace.values()].flatMap((taxes) => [...taxes])))
      );
    },

    watchInvoices(cb, onError) {
      if (!invoiceSpaces.length) return emptyWatch(cb);
      return watchEach<Invoice[]>((s, _k, next) => s.watchInvoices(next, onError), (bySpace) => cb([...bySpace.values()].flat()), invoiceSpaces);
    },
    watchInvoicePayments(cb, onError) {
      if (!invoiceSpaces.length) return emptyWatch(cb);
      return watchEach<InvoicePayment[]>((s, _k, next) => s.watchInvoicePayments(next, onError), (bySpace) => cb([...bySpace.values()].flat()), invoiceSpaces);
    },
    watchCreditNotes(cb, onError) {
      if (!invoiceSpaces.length) return emptyWatch(cb);
      return watchEach<CreditNote[]>((s, _k, next) => s.watchCreditNotes(next, onError), (bySpace) => cb([...bySpace.values()].flat()), invoiceSpaces);
    },
    invoiceWebhookUrl: (businessId) => storeOf(spaceForBusiness(businessId)).invoiceWebhookUrl(businessId),
    setWebhookSecret: (businessId, secret) => storeOf(spaceForBusiness(businessId)).setWebhookSecret(businessId, secret),
    deleteWebhookSecret: (businessId) => storeOf(spaceForBusiness(businessId)).deleteWebhookSecret(businessId),

    watchReceiptLog: (cb, onError) => personal.watchReceiptLog(cb, onError),
    addReceiptLogEntry: (entry) => personal.addReceiptLogEntry(entry),
    updateReceiptLogEntry: (id, patch) => personal.updateReceiptLogEntry(id, patch),
    deleteReceiptLogEntry: (id) => personal.deleteReceiptLogEntry(id),
    putReceiptLogEntries: (entries) => personal.putReceiptLogEntries(entries),

    watchReceiptScans: (cb, onError) => personal.watchReceiptScans(cb, onError),
    uploadScan: (file, hint, onProgress) => personal.uploadScan(file, hint, onProgress),
    scanReceipts: (ids, model, mode) => personal.scanReceipts(ids, model, mode),
    checkScanBatches: () => personal.checkScanBatches(),
    confirmScan: (scanId, entryId, entry) => personal.confirmScan(scanId, entryId, entry),
    unconfirmScan: (scanId, entryId) => personal.unconfirmScan(scanId, entryId),
    refileScan: (scanId, hint) => personal.refileScan(scanId, hint),
    turnScan: (scanId, rotation) => personal.turnScan(scanId, rotation),
    keepScan: (scanId) => personal.keepScan(scanId),
    deleteScan: (scanId) => personal.deleteScan(scanId),
    scanUrl: (scanId) => personal.scanUrl(scanId),

    watchProjectDocs: (kind, cb, onError) => personal.watchProjectDocs(kind, cb, onError),
    writeProjectDocs: (writes) => personal.writeProjectDocs(writes),

    exportMyData: () => personal.exportMyData(),
    deleteMyData: () => personal.deleteMyData(),
  };
  return merged;
}

/** A watch with nothing to watch: answers empty, on a microtask like the stores' own first answer. */
function emptyWatch<T>(cb: (rows: T[]) => void): Unsubscribe {
  let live = true;
  queueMicrotask(() => live && cb([]));
  return () => {
    live = false;
  };
}
