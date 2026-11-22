import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PropsWithChildren } from 'react';

import { averageMonthlyIncome, computeSafeToSpend, summarizeMonth } from '@/lib/budget';
import { accessibleBusinesses, legacyBusinesses } from '@/lib/business';
import { expandSplits, householdTransactions, rowsAsSpent } from '@/lib/splits';
import { balancesFrom, computedBalance, reconcileStatements, type AccountBalanceInfo, type ComputedBalance } from '@/lib/reconcile';
import { addDays, addMonths, monthKey, monthsRange, todayISO } from '@/lib/dates';
import { everydaySpending, forecast, forecastAccounts, recurringKeysToSkip, startingBalance, transferAccountIds } from '@/lib/forecast';
import type { ReceiptTaxes } from '@/lib/hst';
import { myShareParts } from '@/lib/group-money';
import { generateInsights } from '@/lib/insights';
import { CHEQUE_DAYS_BEFORE, ETRANSFER_DAYS, MATCH_MARGIN_DAYS, reviewInvoices } from '@/lib/invoice-match';
import { paidByAccounts } from '@/lib/mirrors';
import { detectRecurring, upcomingCharges } from '@/lib/recurring';
import { ownAccounts as ownAccountsOf, ownerNamesUpdate, ownRows, withFormerMembers } from '@/lib/members';
import { receiptCategoriesOf, type ReceiptLogCategory, type ReceiptLogEntry } from '@/lib/receipt-log';
import type { ReceiptScan } from '@/lib/receipt-scan';
import { revenueBasisOf } from '@/lib/revenue-basis';
import { reuse } from '@/lib/stable';
import { findRecurring, recurringTotals, unlinkedTransfers } from '@/lib/subscriptions';
import { taxReserve, taxReserveYears, taxYears } from '@/lib/tax-reserve';
import { MAX_TRANSFER_DAYS } from '@/lib/transfers';
import {
  ownNamesOf,
  type Account,
  type BusinessAccess,
  type BusinessDoc,
  type Category,
  type CreditNote,
  type DateRange,
  type ImportBatch,
  type Invoice,
  type InvoicePayment,
  type Profile,
  type Role,
  type Rule,
  type Transaction,
} from '@/lib/types';

import { useAuth } from './auth';
import { useGroups } from './groups';
import { categoriesOfSpace, createMergedStore, mergeCategories, mergeRules, personSpaces, type MergedStore } from './merged-store';
import { PERSONAL, type SpaceKey } from './space-store';
import type { FinanceRoot, FinanceStore, MigrationStatus, SharingStore } from './store';
import { OWN_SPACE, SharedWatch, TransactionCache, type SpaceId } from './transaction-cache';
import { freeDanglingTransferLinks } from './transfer-actions';

interface FinanceContextValue {
  /** Every space the user can open, merged (merged-store.ts): what the screens read and write. */
  store: FinanceStore;
  /** Shared businesses: adding, changing and deleting one, moving an account between spaces, the migration. */
  sharing: SharingStore;
  ready: boolean;
  profile: Profile | null;
  /**
   * Businesses live in spaces of their own (Profile.layout 2, or none in the profile). False: legacy mode, the
   * businesses still in the profile and their money under the user, exactly as before shared businesses.
   */
  shared: boolean;
  /** The businesses the user can open, with their role in each. */
  businesses: BusinessAccess[];
  /** The user's role in a business; null where they have none. */
  roleOf(businessId: string): Role | null;
  /**
   * The categories money is filed with: a business's (its space's, then the personal ones; for one shared with the
   * user only the built-in ones, which its owner has too: categoriesOfSpace), or with null the user's own (their
   * personal space's and their businesses'), never another person's; all of them in legacy mode.
   * `categories` has every space's, to name any row's.
   */
  categoriesOf(businessId: string | null): Category[];
  /** The shared-business migration's progress; null before it's run, and in the demo. */
  migration: MigrationStatus | null;
  accounts: Account[];
  /**
   * The user's own accounts: personal ones and those of the businesses they own (ownAccounts in lib/members.ts). The
   * household budget, net worth and forecast count only these: a business shared with the user is its owner's money.
   */
  ownAccounts: Account[];
  categories: Category[];
  /**
   * `accounts` by ID, and the made-up accounts other members' mirrors are on ("Paid personally by Sam":
   * paidByAccounts), which aren't in `accounts`.
   */
  accountsById: Map<string, Account>;
  categoriesById: Map<string, Category>;
  /** First-time setup failed; until it's retried (or the data shows up anyway) the app can't start. */
  setupError: string | null;
  retrySetup(): void;
}

const FinanceContext = createContext<FinanceContextValue | null>(null);
/**
 * The learned rules, apart from the rest: only importing and filing a transaction use them, so saving one
 * (which filing a transaction often does) doesn't redraw every screen. `bySpace`: each space's own (null in legacy
 * mode); `owned`: the businesses the user owns, whose rules are theirs (useRulesOf).
 */
const RulesContext = createContext<{ rules: Rule[]; bySpace: Map<SpaceKey, Rule[]> | null; owned: ReadonlySet<string> }>({ rules: [], bySpace: null, owned: new Set() });

/** What the provider shares between every screen's hooks: transactions by range, and the synced invoices. */
interface SharedData {
  transactions: TransactionCache;
  invoices: SharedWatch<InvoiceData>;
}
const SharedDataContext = createContext<SharedData | null>(null);

/** Watches the invoice collections (invoices, payments, credit notes) as one value, once all have loaded. */
function watchInvoiceData(store: FinanceStore, cb: (data: InvoiceData) => void) {
  let invoices: Invoice[] | null = null;
  let payments: InvoicePayment[] | null = null;
  let creditNotes: CreditNote[] | null = null;
  let failed = false;
  const emit = () => {
    if (invoices && payments && creditNotes) cb({ invoices, payments, creditNotes, failed });
  };
  const onError = () => {
    failed = true;
    emit();
  };
  const subs = [
    store.watchInvoices((rows) => {
      invoices = rows;
      emit();
    }, onError),
    store.watchInvoicePayments((rows) => {
      payments = rows;
      emit();
    }, onError),
    store.watchCreditNotes((rows) => {
      creditNotes = rows;
      emit();
    }, onError),
  ];
  return () => subs.forEach((unsub) => unsub());
}

/** A value as the session it came from saw it: signing in as someone else starts again from "loading". */
type Of<T> = { root: FinanceRoot; value: T };
const current = <T,>(tagged: Of<T> | null, root: FinanceRoot | null): T | null => (tagged && tagged.root === root ? tagged.value : null);

/**
 * Keeps what's unchanged in a snapshot as it was (reuse), so the screens' memos built on it hold, and a snapshot
 * with nothing new in it (the server confirming a write already shown) doesn't redraw anything. Tagged with the
 * session, so another user's data never stands in.
 */
function keep<T>(root: FinanceRoot, set: (update: (prev: Of<T> | null) => Of<T>) => void) {
  return (next: T) => set((prev) => ({ root, value: reuse(prev?.root === root ? prev.value : null, next) }));
}

/**
 * `value`, with every part holding the same data as the last one returned kept as that object, and that one itself
 * when nothing changed (reuse): for a value built from several snapshots, made anew whenever any of them changes.
 * Held in state, not a ref, as a render mustn't read a ref; a new value is set during render, so React renders again
 * at once with the kept one, before any child sees it.
 */
function useStable<T>(value: T): T {
  const [held, setHeld] = useState({ value, stable: value });
  if (held.value === value) return held.stable;
  const stable = reuse(held.stable, value);
  setHeld({ value, stable });
  return stable;
}

/**
 * A space's rows through the per-space cache (TransactionCache keyed by space), so every merged store of a session
 * shares one listener per space and range: a new merged store, made when a business is added, starts from the rows
 * already loaded. Answers on a microtask with what's loaded, then on every change.
 */
function watchThrough(cache: TransactionCache) {
  return (space: SpaceKey, range: DateRange, cb: (rows: Transaction[]) => void) => {
    let last: Transaction[] | null = null;
    const emit = () => {
      const rows = cache.peek(space, range);
      if (rows && rows !== last) {
        last = rows;
        cb(rows);
      }
    };
    const unsubscribe = cache.subscribe(space, range, emit);
    queueMicrotask(emit);
    return unsubscribe;
  };
}

/**
 * Live profile, businesses, accounts, categories and rules for the signed-in user. The store is the user's own space
 * merged with every business space they can open (createMergedStore), made again when that set changes; until the
 * new one answers, the screens keep what the last one showed.
 */
export function FinanceProvider({ children }: PropsWithChildren) {
  const { root, user } = useAuth();
  const [profileOf, setProfile] = useState<Of<Profile | null> | null>(null);
  const [docsOf, setDocs] = useState<Of<BusinessDoc[]> | null>(null);
  const [migrationOf, setMigration] = useState<Of<MigrationStatus | null> | null>(null);
  const [accountsOf, setAccounts] = useState<Of<Account[]> | null>(null);
  const [categoriesOf, setCategories] = useState<Of<Map<SpaceKey, Category[]>> | null>(null);
  const [rulesOf, setRules] = useState<Of<Map<SpaceKey, Rule[]>> | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const displayName = user?.displayName ?? '';
  const typedName = user?.typedName;
  const profile = current(profileOf, root);

  useEffect(() => {
    if (!root) return;
    const own = root.personal;
    let live = true;
    own
      .ensureSetup(typedName ?? displayName)
      // Another open tab sees a new user at once, and may have set up the profile with the email's name first.
      .then(() => (live && typedName ? own.updateProfile({ displayName: typedName }) : undefined))
      .catch((e) => {
        console.error('Setup failed', e);
        if (live) setSetupError('Couldn’t finish setting up your account. Check your connection and try again.');
      });
    return () => {
      live = false;
    };
  }, [root, displayName, typedName, setupAttempt]);

  const retrySetup = useCallback(() => {
    setSetupError(null);
    setSetupAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!root) return;
    const subs = [root.personal.watchProfile(keep(root, setProfile)), root.sharing.watchMigration((value) => setMigration({ root, value }))];
    return () => subs.forEach((unsub) => unsub());
  }, [root]);

  // Legacy mode until the user's businesses are moved out of the profile; a user with none has nothing to move.
  const shared = !!profile && (profile.layout === 2 || !profile.businesses?.length);
  useEffect(() => {
    if (!root || !shared) return;
    return root.sharing.watchBusinesses(keep(root, setDocs));
  }, [root, shared]);

  const docs = current(docsOf, root);
  // Built again on every change to the profile or the business documents, most of which (a dismissed bill, the
  // income, another member's invite) leave the list as it was; useStable then keeps the last list, as screens and
  // cached results compare it by identity.
  const built = useMemo<BusinessAccess[]>(() => {
    if (!root || !profile) return [];
    return shared ? accessibleBusinesses(docs ?? [], root.uid) : legacyBusinesses(profile, root.uid);
  }, [root, profile, shared, docs]);
  const businesses = useStable(built);

  // Every space's transactions, one listener per space and range, for the whole session (watchThrough).
  const spaceCache = useMemo(() => (root ? new TransactionCache((space, range, cb) => (space === PERSONAL ? root.personal : root.spaceFor(space)).watchTransactions(range, cb)) : null), [root]);
  useEffect(() => () => spaceCache?.dispose(), [spaceCache]);

  // The spaces to merge, as a string: a new store only when the set, or the user's role in one, changes.
  const spaceKey = shared ? businesses.map((b) => `${b.id}=${b.role}`).sort().join('|') : '';
  const store = useMemo<MergedStore | null>(() => {
    if (!root || !spaceCache) return null;
    const roles = new Map(spaceKey ? spaceKey.split('|').map((entry) => entry.split('=') as [string, Role]) : []);
    const spaces = new Map([...roles.keys()].map((id) => [id, root.spaceFor(id)]));
    return createMergedStore(root.personal, spaces, { layout: shared ? 2 : 1, roles, moveAccount: root.sharing.moveAccount, across: root.across, watchTransactions: watchThrough(spaceCache), viewer: root.uid });
  }, [root, spaceCache, spaceKey, shared]);

  useEffect(() => {
    if (!store || !root) return;
    const subs = [store.watchAccounts(keep(root, setAccounts)), store.watchCategoriesBySpace(keep(root, setCategories)), store.watchRulesBySpace(keep(root, setRules))];
    return () => subs.forEach((unsub) => unsub());
  }, [store, root]);

  // One set per store: the merged view's ranges (served from the per-space cache) and the synced invoices.
  const sharedData = useMemo<SharedData | null>(
    () =>
      store
        ? {
            transactions: new TransactionCache((_space, range, cb) => store.watchTransactions(range, cb)),
            invoices: new SharedWatch((cb) => watchInvoiceData(store, cb)),
          }
        : null,
    [store]
  );
  useEffect(
    () => () => {
      sharedData?.transactions.dispose();
      sharedData?.invoices.dispose();
    },
    [sharedData]
  );

  const accounts = current(accountsOf, root);
  const categoriesBySpace = current(categoriesOf, root);
  const rulesBySpace = current(rulesOf, root);
  const migration = current(migrationOf, root);
  const categories = useMemo(() => (categoriesBySpace ? mergeCategories(categoriesBySpace) : null), [categoriesBySpace]);
  const rules = useMemo(() => (rulesBySpace ? mergeRules(rulesBySpace) : []), [rulesBySpace]);
  const owned = useMemo(() => new Set(businesses.filter((b) => b.role === 'owner').map((b) => b.id)), [businesses]);
  const rulesValue = useMemo(() => ({ rules, bySpace: shared ? rulesBySpace : null, owned }), [rules, rulesBySpace, shared, owned]);

  // Each on its own input: a change to the accounts mustn't rebuild the categories' map, and the other way round.
  const accountList = useMemo(() => accounts ?? [], [accounts]);
  const categoryList = useMemo(() => categories ?? [], [categories]);
  // With the made-up accounts other members' mirrors are on (paidByAccounts), which aren't in `accounts`.
  const accountsById = useMemo(
    () =>
      withFormerMembers(
        new Map([...(shared && docs && root ? paidByAccounts(docs, root.uid) : []), ...accountList].map((a) => [a.id, a])),
        new Set(businesses.map((b) => b.id))
      ),
    [shared, docs, root, accountList, businesses]
  );
  const ownAccounts = useMemo(() => ownAccountsOf(accountList, businesses), [accountList, businesses]);
  const categoriesById = useMemo(() => new Map(categoryList.map((c) => [c.id, c])), [categoryList]);
  // The user's own: what their own money is filed with (categoriesOf(null)), without the businesses' shared with them.
  const ownCategories = useMemo(
    () => (shared && categoriesBySpace ? mergeCategories(personSpaces(categoriesBySpace, null, owned)) : categoryList),
    [shared, categoriesBySpace, owned, categoryList]
  );
  const categoriesOfBusiness = useCallback(
    (id: string | null) => (shared && id && categoriesBySpace?.has(id) ? categoriesOfSpace(categoriesBySpace, id, !owned.has(id)) : ownCategories),
    [shared, categoriesBySpace, owned, ownCategories]
  );
  const roleOf = useCallback((id: string) => businesses.find((b) => b.id === id)?.role ?? null, [businesses]);

  // Once per account: free the transfer sides still linked to rows an undone import or a deleted account took
  // with it, before those freed their other side. Through the merged store, so every space the user can open is
  // checked in one go (the profile's mark is the user's); in a business shared with them, only the rows whose other
  // side they can read (merged-store's getLinkedTransactions), as one they can't would look gone. It reads from the
  // server, so offline it fails, and the next start tries again.
  const linksCheckedFor = useRef<FinanceStore | null>(null);
  useEffect(() => {
    if (!store || !profile || !categories || profile.transferLinksCheckedAt || linksCheckedFor.current === store) return;
    linksCheckedFor.current = store;
    freeDanglingTransferLinks(store, categories)
      .then(() => store.updateProfile({ transferLinksCheckedAt: Date.now() }))
      .catch((e) => console.warn('Checking transfer links failed', e));
  }, [store, profile, categories]);

  // A business the user owns carries a copy of their names, which its members' imports go by (namesFor): without
  // this, a bookkeeper's import would take the owner's e-Transfers under a name added in Settings since for income
  // and spending. Copied when the profile's names change, and on load for a copy gone stale before. Each copy is
  // tried once a session: one the rules refuse would otherwise be written, and reported, on every change to the
  // business.
  const ownerNamesTried = useRef(new Set<string>());
  useEffect(() => {
    if (!root || !profile || !shared) return;
    for (const b of businesses) {
      const update = b.role === 'owner' ? ownerNamesUpdate(b, profile) : null;
      const key = `${b.id}:${JSON.stringify(update)}`;
      if (!update || ownerNamesTried.current.has(key)) continue;
      ownerNamesTried.current.add(key);
      root.sharing.updateBusiness(b.id, update).catch((e) => console.warn('Copying your names to the business failed', e));
    }
  }, [root, profile, shared, businesses]);

  const value = useMemo<FinanceContextValue | null>(() => {
    if (!store || !root) return null;
    return {
      store,
      sharing: root.sharing,
      ready: profile !== null && accounts !== null && categories !== null && (!shared || docs !== null),
      profile,
      shared,
      businesses,
      roleOf,
      categoriesOf: categoriesOfBusiness,
      migration,
      accounts: accountList,
      ownAccounts,
      categories: categoryList,
      accountsById,
      categoriesById,
      setupError,
      retrySetup,
    };
  }, [store, root, profile, shared, businesses, docs, roleOf, categoriesOfBusiness, migration, accounts, categories, accountList, categoryList, ownAccounts, accountsById, categoriesById, setupError, retrySetup]);

  if (!value || !sharedData) return null;
  return (
    <FinanceContext.Provider value={value}>
      <SharedDataContext.Provider value={sharedData}>
        <RulesContext.Provider value={rulesValue}>{children}</RulesContext.Provider>
      </SharedDataContext.Provider>
    </FinanceContext.Provider>
  );
}

export function useFinance() {
  const ctx = useContext(FinanceContext);
  if (!ctx) throw new Error('useFinance must be used inside <FinanceProvider>');
  return ctx;
}

function useSharedData(): SharedData {
  const ctx = useContext(SharedDataContext);
  if (!ctx) throw new Error('Shared data is only inside <FinanceProvider>');
  return ctx;
}

/** The learned rules (RulesContext), every space's together. */
export function useRules(): Rule[] {
  return useContext(RulesContext).rules;
}

/**
 * Where a rule is kept, to save it back after deleting it: each copy of it with the business whose space holds it
 * (null: the user's own). Shared businesses can have it in more than one (the migration's copies), and deleting it
 * takes every one; in legacy mode it's in the user's own.
 */
export function useRuleCopies(): (id: string) => { rule: Rule; businessId: string | null }[] {
  const { rules, bySpace } = useContext(RulesContext);
  return useCallback(
    (id: string) =>
      bySpace
        ? [...bySpace].flatMap(([key, list]) => list.filter((r) => r.id === id).map((rule) => ({ rule, businessId: key === PERSONAL ? null : key })))
        : rules.filter((r) => r.id === id).map((rule) => ({ rule, businessId: null })),
    [rules, bySpace]
  );
}

/**
 * The learned rules that file money of `businessId` (a business, or null: the user's own), as a function of it: a
 * business's shared with the user, its space's (its owner's); otherwise the user's own, of their personal space and
 * the businesses they own (personSpaces). In legacy mode, all of them. A bookkeeper's own rules never file the
 * business's money they keep the books of, nor its rules theirs.
 */
export function useRulesOf(): (businessId: string | null) => Rule[] {
  const { rules, bySpace, owned } = useContext(RulesContext);
  return useCallback((businessId: string | null) => (bySpace ? mergeRules(personSpaces(bySpace, businessId, owned)) : rules), [rules, bySpace, owned]);
}


/**
 * The names an e-Transfer to or from the user can show (ownNamesOf), kept while the profile's names don't
 * change, whatever else in it does.
 */
export function useOwnNames(): string[] {
  const { profile } = useFinance();
  const hasProfile = profile !== null;
  const displayName = profile?.displayName ?? '';
  const others = profile?.ownNames;
  return useMemo(() => (hasProfile ? ownNamesOf({ displayName, ownNames: others }) : []), [hasProfile, displayName, others]);
}

type AccountJob = 'import' | 'delete' | 'undo';

/**
 * An import, a delete and an undo of an import into the same account mustn't overlap: a delete or undo
 * reads the rows to remove first, so rows an import writes after that read would outlive it.
 */
const accountJobs = new Map<string, AccountJob>();

/** The import, delete or undo running on this account, if any. */
export function runningAccountJob(accountId: string): AccountJob | undefined {
  return accountJobs.get(accountId);
}

/** Marks the job as running on the account; call the returned function once it's done. */
export function startAccountJob(accountId: string, job: AccountJob): () => void {
  accountJobs.set(accountId, job);
  return () => {
    accountJobs.delete(accountId);
  };
}

/** Every account's imports, newest first; null while loading. */
export function useImports() {
  const { store } = useFinance();
  const [imports, setImports] = useState<ImportBatch[] | null>(null);
  useEffect(() => store.watchImports(setImports), [store]);
  return imports;
}

/** The last day there is: balances count every row after theirs, future-dated ones too. */
const LAST_DAY = '9999-12-31';
/** Nothing to start from yet: an empty range far in the future rather than a hook called conditionally. */
const NO_RANGE: DateRange = { from: LAST_DAY, to: LAST_DAY };
const balanceRange = (from: string | null): DateRange => (from ? { from, to: LAST_DAY } : NO_RANGE);

/** How far back the Accounts tab checks statements against each other, unless asked for all of them. */
const RECONCILE_MONTHS = 12;

/**
 * Each account's balance now (its last known balance plus the transactions since) and how its imported
 * statements reconcile: those from the last RECONCILE_MONTHS, or all of them with `allStatements` (the pairs left
 * out are counted in `statements.older`). Loads transactions from the earliest balance day, or statement day it
 * checks, not from the first statement ever imported. Rows can't be queried by account and day at once without a
 * composite index, so it's one range across the accounts.
 */
export function useAccountBalances(allStatements = false) {
  const { accounts } = useFinance();
  const imports = useImports();
  const today = todayISO();
  const since = allStatements ? undefined : `${addMonths(monthKey(today), -RECONCILE_MONTHS)}-01`;
  const from = useMemo(() => (imports ? balancesFrom(accounts, imports, since) : null), [accounts, imports, since]);
  const transactions = useTransactions(balanceRange(from));
  return useMemo(() => {
    if (!imports || !transactions) return null;
    return new Map<string, AccountBalanceInfo>(
      accounts.map((a) => [a.id, { now: computedBalance(a, transactions, imports), statements: reconcileStatements(a, imports, transactions, since) }])
    );
  }, [accounts, imports, transactions, since]);
}

/**
 * Just these accounts' balances now (computedBalance), by ID; null while loading. Loads from the earliest of their
 * balance days only: the Plan and Business tabs need no statements, nor other accounts' balances.
 */
export function useBalancesNow(accountIds: readonly string[]): Map<string, ComputedBalance | null> | null {
  const { accounts } = useFinance();
  const imports = useImports();
  // By value, so a new list of the same accounts changes nothing.
  const key = [...accountIds].sort().join(' ');
  const chosen = useMemo(() => {
    const ids = new Set(key.split(' '));
    return accounts.filter((a) => ids.has(a.id));
  }, [accounts, key]);
  const from = useMemo(() => balancesFrom(chosen, []), [chosen]);
  const transactions = useTransactions(balanceRange(from));
  return useMemo(() => {
    if (!imports || !transactions) return null;
    return new Map(chosen.map((a) => [a.id, computedBalance(a, transactions, imports)]));
  }, [chosen, imports, transactions]);
}

/**
 * The transactions in a range, newest first; null while loading. Shared: every screen watching the same range
 * (or one inside a range already loaded) reads the same rows from one listener (TransactionCache), and a change
 * to one row leaves the others' objects as they were. Switching to a range not loaded yet shows "loading", not
 * the last range's rows.
 */
export function useTransactions(range: DateRange, space: SpaceId = OWN_SPACE): Transaction[] | null {
  const { transactions: cache } = useSharedData();
  const { from, to } = range;
  const subscribe = useCallback((onChange: () => void) => cache.subscribe(space, { from, to }, onChange), [cache, space, from, to]);
  const read = useCallback(() => cache.peek(space, { from, to }), [cache, space, from, to]);
  return useSyncExternalStore(subscribe, read, read);
}

/** Every row there is, whatever its date: from before any date a row can have to LAST_DAY. */
const ALL_TIME: DateRange = { from: '0000-01-01', to: LAST_DAY };

/**
 * Every transaction, all time, for the figures that have no period (the Business tab's money put in and taken out);
 * null while loading. While not `needed` it watches an empty range instead (no rows, nothing read). It reads the whole history, so a screen asks for it only where it shows
 * such a figure, and after its own ranges: those then load from listeners of their own and show first. Once it's
 * loaded, any other range asked for meanwhile (another year on the Business tab) is served from it (TransactionCache).
 */
export function useAllTransactions(needed: boolean): Transaction[] | null {
  return useTransactions(needed ? ALL_TIME : NO_RANGE);
}

const NO_RECEIPTS: ReceiptTaxes = new Map();
const NO_INVOICES: InvoiceData = { invoices: [], payments: [], creditNotes: [], failed: false };

/**
 * The tax on the read receipts these rows have attached, for the GST/HST return. Watched, so a receipt
 * still being read counts once its result is in. Null while loading; none when watching fails (the
 * return then estimates), and in the demo.
 */
export function useReceiptTaxes(transactions: Transaction[] | null): ReceiptTaxes | null {
  const { store } = useFinance();
  const [all, setAll] = useState<ReceiptTaxes | null>(null);
  useEffect(() => store.watchReceiptTaxes(setAll), [store]);
  return useMemo(() => {
    if (!transactions) return null;
    const ids = new Set(transactions.flatMap((t) => (t.receiptId ? [t.receiptId] : [])));
    if (ids.size === 0) return NO_RECEIPTS;
    if (!all) return null;
    return new Map([...all].filter(([id]) => ids.has(id)));
  }, [transactions, all]);
}

/**
 * The household budget's transactions: personal ones only (a business's money is on the Business tab),
 * and only in CAD accounts, as there's no FX conversion yet. `parts` has split rows as their parts, for
 * category totals; `rows` has them whole, for double charges and monthly bills (householdTransactions).
 * Only rows on the user's own accounts (ownAccounts): a shared business's account can hold its owner's own
 * money (businessId null), which is theirs, not the member's. `parts` also has the user's share of each shared
 * group's cost someone else paid (myShareParts), on its day: spending, but no bank row, so not in `rows`.
 */
export function useBudgetTransactions(transactions: Transaction[] | null) {
  const { accountsById, businesses, ownAccounts, categoriesOf } = useFinance();
  const { groups, uid } = useGroups();
  const { transactions: cache } = useSharedData();
  const ownCategories = useMemo(() => categoriesOf(null), [categoriesOf]);
  // Shared with the other screens reading the same rows (Overview and Budget load the same months): keyed on the
  // provider's ownAccounts, which every screen sees as the same list, and on the groups' (one list for the app).
  return useMemo(
    () =>
      transactions
        ? cache.shared(transactions, 'household', [ownAccounts, accountsById, businesses, groups, uid, ownCategories], () => {
            const household = householdTransactions(ownRows(transactions, new Set(ownAccounts.map((a) => a.id))), accountsById, businesses);
            const shares = groups && uid ? myShareParts(groups, uid, ownCategories) : [];
            return shares.length ? { ...household, parts: [...household.parts, ...shares] } : household;
          })
        : null,
    [cache, transactions, ownAccounts, accountsById, businesses, groups, uid, ownCategories]
  );
}

/**
 * Everything the dashboard and budget screens need for one month:
 * loads that month plus three before it (for trends and recurring bills).
 */
export function useMonthOverview(month: string) {
  const { profile, categories } = useFinance();
  const { transactions: cache } = useSharedData();
  const today = todayISO();
  const range = useMemo(() => monthsRange(month, 4), [month]);
  const raw = useTransactions(range);
  const budget = useBudgetTransactions(raw);
  // Which days each account's files covered, so a month an import skipped part of isn't a month of no pay.
  const imports = useImports();
  // Each screen's watch hands it its own list of the same imports: shared by what they cover, not by the list.
  const importsKey = useMemo(() => (imports ? imports.map((b) => `${b.id}:${b.accountId}:${b.from}:${b.to}`).join('|') : null), [imports]);
  // Only what the budget reads from the profile: saving another setting leaves the month as it was.
  const incomeCents = profile?.monthlyIncomeCents ?? null;
  const targets = profile?.targets;
  const dismissedRecurring = profile?.dismissedRecurring;
  const budgetProfile = useMemo(() => (targets ? { monthlyIncomeCents: incomeCents, targets } : null), [incomeCents, targets]);

  const overview = useCallback(() => {
    if (!budget || !budgetProfile || !imports) return null;
    const { parts: transactions, rows } = budget;
    const spendingGroupIds = new Set(categories.filter((c) => c.group === 'needs' || c.group === 'wants').map((c) => c.id));
    // Mid-month, only some paycheques have landed; budget from typical income instead.
    const isCurrent = month === monthKey(today);
    const expected = isCurrent ? averageMonthlyIncome(transactions, categories, [1, 2, 3].map((n) => addMonths(month, -n)), imports) : null;
    const summary = summarizeMonth(transactions, categories, budgetProfile, month, expected);
    // By row: a bill split in parts is still one charge a month. Not the merchants the user said aren't
    // recurring on the Plan tab (by the same merchant key).
    const dismissed = new Set(dismissedRecurring ?? []);
    const recurring = detectRecurring(rowsAsSpent(transactions, rows, (id) => spendingGroupIds.has(id))).filter((r) => !dismissed.has(r.key));
    const upcoming = upcomingCharges(recurring, month, today);
    const upcomingTotal = upcoming.reduce((s, u) => s + u.amountCents, 0);
    return {
      transactions,
      summary,
      recurring,
      upcoming,
      safe: computeSafeToSpend(summary, upcomingTotal, today),
      insights: generateInsights({ transactions, rows, categories, profile: budgetProfile, month, recurring, expectedIncomeCents: expected }),
    };
  }, [budget, budgetProfile, dismissedRecurring, categories, month, today, imports]);
  // Worked out once for Overview and Budget, which both show the month: kept with the rows they share. By what
  // the screens share (budgetProfile is each one's own object).
  return useMemo(
    () => (raw ? cache.shared(raw, `overview ${month}`, [budget, incomeCents, targets, dismissedRecurring, categories, today, importsKey], overview) : null),
    [cache, raw, month, budget, incomeCents, targets, dismissedRecurring, categories, today, importsKey, overview]
  );
}

/** Months of history the Plan tab looks for monthly charges in: enough to tell a steady price, and one that stopped. */
const PLAN_HISTORY_MONTHS = 6;

/**
 * Days loaded past each end of a period whose business figures are worked out: the deposits confirming its invoice
 * payments (MATCH_MARGIN_DAYS), and the other side of a transfer linked across one end (MAX_TRANSFER_DAYS).
 */
const BUSINESS_MARGIN_DAYS = Math.max(MATCH_MARGIN_DAYS, MAX_TRANSFER_DAYS);

/**
 * The rows the Business tab loads for the year shown: from April 1 of the year before, for the small-supplier test's
 * four quarters ending in Q1 (more than BUSINESS_MARGIN_DAYS before Jan 1), to BUSINESS_MARGIN_DAYS after the year.
 */
export function businessYearRange(year: string): DateRange {
  return { from: `${Number(year) - 1}-04-01`, to: addDays(`${year}-12-31`, BUSINESS_MARGIN_DAYS) };
}

/**
 * The rows the Plan tab loads: PLAN_HISTORY_MONTHS, and with a business, from BUSINESS_MARGIN_DAYS before the first
 * of taxYears to BUSINESS_MARGIN_DAYS after this year, for the tax set-aside. Without one, to MAX_TRANSFER_DAYS after
 * this year, as no invoice payments are matched. The Business tab loads the same range for the set-aside, so the two
 * share it.
 */
export function planRange(today: string, withBusiness: boolean): DateRange {
  const history = monthsRange(monthKey(today), PLAN_HISTORY_MONTHS).from;
  const taxFrom = withBusiness ? addDays(`${taxYears(today)[0]}-01-01`, -BUSINESS_MARGIN_DAYS) : history;
  const to = addDays(`${today.slice(0, 4)}-12-31`, withBusiness ? BUSINESS_MARGIN_DAYS : MAX_TRANSFER_DAYS);
  return { from: taxFrom < history ? taxFrom : history, to };
}

/**
 * Everything the Plan tab shows: the monthly charges and deposits (findRecurring, personal and business),
 * their totals, and the cash-flow forecast for `horizonDays` from today's balances, with everyday spending
 * or without. With a business, the tax set-aside's amounts due within it count too: it loads from the first
 * of taxYears (as the Business tab does), else PLAN_HISTORY_MONTHS. And the recent transfers it leaves out
 * for having no other side (unlinkedTransfers), so the tab can say so. Null while loading.
 */
export function usePlan(horizonDays: number, withEveryday: boolean) {
  const { ownAccounts: accounts, accountsById, categories, categoriesOf, profile, businesses } = useFinance();
  // The user's own money only (ownAccounts): a business shared with them is its owner's to plan for, and its tax
  // set-aside too (the set-aside is the person's: the businesses they own), on their own category definitions.
  const ownCategories = useMemo(() => categoriesOf(null), [categoriesOf]);
  const owned = useMemo(() => businesses.filter((b) => b.role === 'owner'), [businesses]);
  const ownIds = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts]);
  const registration = profile?.hst;
  const today = todayISO();
  const range = useMemo(() => planRange(today, owned.length > 0), [today, owned.length]);
  const loaded = useTransactions(range);
  const ownedIds = useMemo(() => new Set(owned.map((b) => b.id)), [owned]);
  const transactions = useMemo(() => (loaded ? ownRows(loaded, ownIds, ownedIds) : null), [loaded, ownIds, ownedIds]);
  const household = useBudgetTransactions(transactions);
  const receipts = useReceiptTaxes(transactions);
  // A business counting revenue from invoices needs them for the tax set-aside; the rest don't wait for them.
  const onInvoices = owned.some((b) => revenueBasisOf(b) === 'invoices');
  const invoiceData = useInvoiceData(onInvoices);
  const invoices = onInvoices ? invoiceData : NO_INVOICES;

  // The tax savings account counts while it's an asset in CAD, as on the Business tab; its money is kept
  // for tax, so it's out of the forecast's total and pays the tax first. Only one of the user's own accounts: one
  // picked before its business was handed on to someone else is that person's money now.
  const savingsAccount = profile?.taxSavingsAccountId ? accounts.find((a) => a.id === profile.taxSavingsAccountId) : undefined;
  const savings = savingsAccount && savingsAccount.currency === 'CAD' && savingsAccount.type !== 'credit' && savingsAccount.type !== 'loan' ? savingsAccount : undefined;
  const dismissed = profile?.dismissedRecurring;
  // The balances now of the forecast's accounts and the tax savings account: no other account, nor statements.
  const balanceIds = useMemo(() => [...forecastAccounts(accounts, savings?.id).map((a) => a.id), ...(savings ? [savings.id] : [])], [accounts, savings]);
  const balances = useBalancesNow(balanceIds);

  const found = useMemo(() => {
    if (!transactions || !household || !balances || !invoices || (owned.length && registration?.registered && !receipts)) return null;
    const cashAccountIds = transferAccountIds(accounts, savings?.id);
    const common = { transactions, categories, accountsById, businesses, cashAccountIds, dismissed, today };
    const charges = findRecurring({ ...common, direction: 'out' });
    const income = findRecurring({ ...common, direction: 'in' });
    const now = new Map([...balances].flatMap(([id, b]) => (b ? [[id, b.cents] as const] : [])));
    const savingsCents = savings ? (now.get(savings.id) ?? savings.balanceCents) : null;
    const reserve = owned.length
      ? taxReserve({
          years: taxReserveYears({
            years: taxYears(today),
            parts: expandSplits(transactions),
            categories: ownCategories,
            accountsById,
            businesses: owned,
            registration,
            receipts: receipts ?? new Map(),
            invoices: invoices.invoices,
            payments: invoices.payments,
            creditNotes: invoices.creditNotes,
          }),
          registration,
          businesses: owned,
          today,
          percent: profile?.taxSetAsidePercent,
          savingsCents,
        })
      : null;
    const included = forecastAccounts(accounts, savings?.id);
    const accountIds = new Set(included.map((a) => a.id));
    const everyday = everydaySpending({ parts: household.parts, loaded: transactions, categories, accountIds, recurringKeys: recurringKeysToSkip(charges), depositKeys: recurringKeysToSkip(income, 'in'), today });
    return {
      charges,
      income,
      totals: recurringTotals(charges),
      start: startingBalance(included, now),
      accountIds,
      reserve,
      savingsCents,
      everyday,
      unlinked: unlinkedTransfers(transactions, categories, accountIds, today),
    };
  }, [transactions, household, balances, receipts, invoices, accounts, accountsById, categories, ownCategories, businesses, owned, registration, dismissed, savings, profile?.taxSetAsidePercent, today]);

  return useMemo(() => {
    if (!found) return null;
    const result = forecast({
      today,
      horizonDays,
      startCents: found.start.cents,
      accountIds: found.accountIds,
      recurring: [...found.charges, ...found.income],
      tax: found.reserve ? { items: found.reserve.items, savingsCents: found.savingsCents } : null,
      everydayPerDayCents: withEveryday ? (found.everyday?.perDayCents ?? null) : null,
    });
    return { ...found, savingsAccount: savings ?? null, forecast: result };
  }, [found, today, horizonDays, withEveryday, savings]);
}

export interface InvoiceData {
  invoices: Invoice[];
  payments: InvoicePayment[];
  /** Issued ones only: the store leaves void ones out. */
  creditNotes: CreditNote[];
  /** Watching any of them failed, so they show as none: revenue from invoices may be missing. */
  failed: boolean;
}

const NOT_WATCHED = () => () => undefined;

/**
 * Every business's synced invoices, their payments and credit notes; null while loading. Only the user's businesses': in legacy mode a
 * deleted business's stay stored (the app can't delete them) but aren't shown. Watched once for every screen
 * (SharedWatch), and only while a business could have any: one set up for sync, or counting revenue from invoices
 * (or anywhere sync isn't available, the demo, where some may have been put by hand). Otherwise there are none,
 * at once. `needed` false: the caller doesn't need them now, and gets none.
 */
export function useInvoiceData(needed = true): InvoiceData | null {
  const { store, businesses } = useFinance();
  const { invoices: shared } = useSharedData();
  const watched =
    needed &&
    businesses.some((b) => b.webhookSecretAt != null || revenueBasisOf(b) === 'invoices' || store.invoiceWebhookUrl(b.id) === null);
  const subscribe = useCallback((onChange: () => void) => (watched ? shared.subscribe(onChange) : NOT_WATCHED()), [shared, watched]);
  const read = useCallback(() => (watched ? shared.peek() : NO_INVOICES), [shared, watched]);
  const data = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => {
    if (!data) return null;
    const ids = new Set(businesses.map((b) => b.id));
    const own = <T extends { businessId: string }>(rows: T[]) => rows.filter((r) => ids.has(r.businessId));
    return { invoices: own(data.invoices), payments: own(data.payments), creditNotes: own(data.creditNotes), failed: data.failed };
  }, [data, businesses]);
}

/** How far back the Invoices screen loads deposits when there's nothing synced to start from. */
const INVOICE_DEFAULT_DAYS = 90;

/**
 * A business's invoices checked against its deposits (reviewInvoices). Loads transactions from the earliest
 * day a deposit for its invoices could be on: the first invoice's issue date or the first payment's window.
 * Not bounded to recent months: confirmed matches and the senders learned from them come from these rows.
 * Null while loading.
 */
export function useInvoiceReview(businessId: string | undefined) {
  const { accountsById, categoriesOf, businesses } = useFinance();
  // The business's own category definitions (its owner's): which lines are income is theirs to say.
  const categories = useMemo(() => categoriesOf(businessId ?? null), [categoriesOf, businessId]);
  const data = useInvoiceData();
  const today = todayISO();
  const from = useMemo(() => {
    if (!data || !businessId) return null;
    const days = [
      ...data.invoices.filter((i) => i.businessId === businessId).map((i) => i.issueDate),
      ...data.payments.filter((p) => p.businessId === businessId).map((p) => addDays(p.date, -Math.max(ETRANSFER_DAYS, CHEQUE_DAYS_BEFORE))),
    ].sort();
    return days[0] ?? addDays(today, -INVOICE_DEFAULT_DAYS);
  }, [data, businessId, today]);
  // Nothing to start from yet: an empty range far in the future rather than a hook called conditionally.
  const transactions = useTransactions(from ? { from, to: LAST_DAY } : NO_RANGE);
  // The business's own on layout 2; in legacy mode the profile's (every business's, by key).
  const dismissed = businesses.find((b) => b.id === businessId)?.dismissedPaymentChecks;
  const review = useMemo(() => {
    if (!data || !transactions || !businessId) return null;
    return reviewInvoices({
      businessId,
      invoices: data.invoices,
      payments: data.payments,
      creditNotes: data.creditNotes,
      transactions,
      accountsById,
      businesses,
      categories,
      dismissedPayments: dismissed,
      today,
    });
  }, [data, transactions, businessId, accountsById, businesses, categories, dismissed, today]);
  return review && data ? { review, data } : null;
}

/**
 * The receipt log, oldest first, and its categories (the profile's, else the defaults). entries is null while
 * loading; error says watching failed.
 */
/**
 * The user's scanned receipts (receipt-scan.ts), newest first; null while loading. `canScan`: whether this account
 * may scan (the owner lists it in receiptReaders), null until known.
 */
export function useReceiptScans(): { scans: ReceiptScan[] | null; canScan: boolean | null; error: string | null } {
  const { store } = useFinance();
  const [result, setResult] = useState<{ store: FinanceStore; scans: ReceiptScan[] } | null>(null);
  const [failed, setFailed] = useState<{ store: FinanceStore; message: string } | null>(null);
  const [allowed, setAllowed] = useState<{ store: FinanceStore; can: boolean } | null>(null);
  useEffect(
    () =>
      store.watchReceiptScans(
        (scans) => setResult({ store, scans }),
        (message) => setFailed({ store, message })
      ),
    [store]
  );
  useEffect(() => {
    let live = true;
    store.canReadReceipts().then((can) => live && setAllowed({ store, can }));
    return () => {
      live = false;
    };
  }, [store]);
  return {
    scans: result?.store === store ? result.scans : null,
    canScan: allowed?.store === store ? allowed.can : null,
    error: failed?.store === store ? failed.message : null,
  };
}

export function useReceiptLog(): { entries: ReceiptLogEntry[] | null; categories: ReceiptLogCategory[]; error: string | null } {
  const { store, profile } = useFinance();
  // Tagged with the store, so signing in again shows "loading" rather than the last user's rows.
  const [result, setResult] = useState<{ store: FinanceStore; entries: ReceiptLogEntry[] } | null>(null);
  const [failed, setFailed] = useState<{ store: FinanceStore; message: string } | null>(null);
  useEffect(
    () =>
      store.watchReceiptLog(
        (entries) => setResult({ store, entries }),
        (message) => setFailed({ store, message })
      ),
    [store]
  );
  const savedCategories = profile?.receiptCategories;
  const categories = useMemo(() => receiptCategoriesOf({ receiptCategories: savedCategories }), [savedCategories]);
  return {
    entries: result?.store === store ? result.entries : null,
    categories,
    error: failed?.store === store ? failed.message : null,
  };
}
