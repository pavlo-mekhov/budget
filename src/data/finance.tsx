import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PropsWithChildren } from 'react';

import { averageMonthlyIncome, computeSafeToSpend, summarizeMonth } from '@/lib/budget';
import { expandSplits, householdTransactions, rowsAsSpent } from '@/lib/splits';
import { balancesFrom, computedBalance, reconcileStatements, type AccountBalanceInfo, type ComputedBalance } from '@/lib/reconcile';
import { addDays, addMonths, monthKey, monthsRange, todayISO } from '@/lib/dates';
import { everydaySpending, forecast, forecastAccounts, recurringKeysToSkip, startingBalance, transferAccountIds } from '@/lib/forecast';
import type { ReceiptTaxes } from '@/lib/hst';
import { generateInsights } from '@/lib/insights';
import { CHEQUE_DAYS_BEFORE, ETRANSFER_DAYS, MATCH_MARGIN_DAYS, reviewInvoices } from '@/lib/invoice-match';
import { detectRecurring, upcomingCharges } from '@/lib/recurring';
import { receiptCategoriesOf, type ReceiptLogCategory, type ReceiptLogEntry } from '@/lib/receipt-log';
import { revenueBasisOf } from '@/lib/revenue-basis';
import { reuse } from '@/lib/stable';
import { findRecurring, recurringTotals, unlinkedTransfers } from '@/lib/subscriptions';
import { taxReserve, taxReserveYears, taxYears } from '@/lib/tax-reserve';
import { MAX_TRANSFER_DAYS } from '@/lib/transfers';
import { ownNamesOf, type Account, type Category, type DateRange, type ImportBatch, type Invoice, type InvoicePayment, type Profile, type Rule, type Transaction } from '@/lib/types';

import { useAuth } from './auth';
import type { FinanceStore } from './store';
import { OWN_SPACE, SharedWatch, TransactionCache, type SpaceId } from './transaction-cache';
import { freeDanglingTransferLinks } from './transfer-actions';

interface FinanceContextValue {
  store: FinanceStore;
  ready: boolean;
  profile: Profile | null;
  accounts: Account[];
  categories: Category[];
  accountsById: Map<string, Account>;
  categoriesById: Map<string, Category>;
  /** First-time setup failed; until it's retried (or the data shows up anyway) the app can't start. */
  setupError: string | null;
  retrySetup(): void;
}

const FinanceContext = createContext<FinanceContextValue | null>(null);
/**
 * The learned rules, apart from the rest: only importing and filing a transaction use them, so saving one
 * (which filing a transaction often does) doesn't redraw every screen.
 */
const RulesContext = createContext<Rule[]>([]);

/** What the provider shares between every screen's hooks: transactions by range, and the synced invoices. */
interface SharedData {
  transactions: TransactionCache;
  invoices: SharedWatch<InvoiceData>;
}
const SharedDataContext = createContext<SharedData | null>(null);

/** Watches both invoice collections as one value, once both have loaded. */
function watchInvoiceData(store: FinanceStore, cb: (data: InvoiceData) => void) {
  let invoices: Invoice[] | null = null;
  let payments: InvoicePayment[] | null = null;
  let failed = false;
  const emit = () => {
    if (invoices && payments) cb({ invoices, payments, failed });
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
  ];
  return () => subs.forEach((unsub) => unsub());
}

/**
 * Keeps what's unchanged in a snapshot as it was (reuse), so the screens' memos built on it hold, and a snapshot
 * with nothing new in it (the server confirming a write already shown) doesn't redraw anything.
 */
function keep<T>(set: (update: (prev: T) => T) => void) {
  return (next: T) => set((prev) => reuse(prev, next));
}

/** Live profile, accounts, categories and rules for the signed-in user. */
export function FinanceProvider({ children }: PropsWithChildren) {
  const { store, user } = useAuth();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [categories, setCategories] = useState<Category[] | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);
  const [setupError, setSetupError] = useState<string | null>(null);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const displayName = user?.displayName ?? '';
  const typedName = user?.typedName;

  useEffect(() => {
    if (!store) return;
    let live = true;
    store
      .ensureSetup(typedName ?? displayName)
      // Another open tab sees a new user at once, and may have set up the profile with the email's name first.
      .then(() => (live && typedName ? store.updateProfile({ displayName: typedName }) : undefined))
      .catch((e) => {
        console.error('Setup failed', e);
        if (live) setSetupError('Couldn’t finish setting up your account. Check your connection and try again.');
      });
    return () => {
      live = false;
    };
  }, [store, displayName, typedName, setupAttempt]);

  const retrySetup = useCallback(() => {
    setSetupError(null);
    setSetupAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!store) return;
    const subs = [
      store.watchProfile(keep(setProfile)),
      store.watchAccounts(keep(setAccounts)),
      store.watchCategories(keep(setCategories)),
      store.watchRules(keep(setRules)),
    ];
    return () => subs.forEach((unsub) => unsub());
  }, [store]);

  // One set per store: signing in again starts afresh.
  const shared = useMemo<SharedData | null>(
    () =>
      store
        ? {
            transactions: new TransactionCache((space, range, cb) => store.watchTransactions(range, cb)),
            invoices: new SharedWatch((cb) => watchInvoiceData(store, cb)),
          }
        : null,
    [store]
  );
  useEffect(
    () => () => {
      shared?.transactions.dispose();
      shared?.invoices.dispose();
    },
    [shared]
  );

  // Each on its own input: a change to the accounts mustn't rebuild the categories' map, and the other way round.
  const accountList = useMemo(() => accounts ?? [], [accounts]);
  const categoryList = useMemo(() => categories ?? [], [categories]);
  const accountsById = useMemo(() => new Map(accountList.map((a) => [a.id, a])), [accountList]);
  const categoriesById = useMemo(() => new Map(categoryList.map((c) => [c.id, c])), [categoryList]);

  // Once per account: free the transfer sides still linked to rows an undone import or a deleted account took
  // with it, before those freed their other side. It reads from the server, so offline it fails, and the next
  // start tries again.
  const linksCheckedFor = useRef<FinanceStore | null>(null);
  useEffect(() => {
    if (!store || !profile || !categories || profile.transferLinksCheckedAt || linksCheckedFor.current === store) return;
    linksCheckedFor.current = store;
    freeDanglingTransferLinks(store, categories)
      .then(() => store.updateProfile({ transferLinksCheckedAt: Date.now() }))
      .catch((e) => console.warn('Checking transfer links failed', e));
  }, [store, profile, categories]);

  const value = useMemo<FinanceContextValue | null>(() => {
    if (!store) return null;
    return {
      store,
      ready: profile !== null && accounts !== null && categories !== null,
      profile,
      accounts: accountList,
      categories: categoryList,
      accountsById,
      categoriesById,
      setupError,
      retrySetup,
    };
  }, [store, profile, accounts, categories, accountList, categoryList, accountsById, categoriesById, setupError, retrySetup]);

  if (!value || !shared) return null;
  return (
    <FinanceContext.Provider value={value}>
      <SharedDataContext.Provider value={shared}>
        <RulesContext.Provider value={rules}>{children}</RulesContext.Provider>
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

/** The learned rules (RulesContext). */
export function useRules(): Rule[] {
  return useContext(RulesContext);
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

const NO_RECEIPTS: ReceiptTaxes = new Map();
const NO_INVOICES: InvoiceData = { invoices: [], payments: [], failed: false };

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
 */
export function useBudgetTransactions(transactions: Transaction[] | null) {
  const { accountsById, profile } = useFinance();
  const { transactions: cache } = useSharedData();
  const businesses = profile?.businesses;
  // Shared with the other screens reading the same rows (Overview and Budget load the same months).
  return useMemo(
    () => (transactions ? cache.shared(transactions, 'household', [accountsById, businesses], () => householdTransactions(transactions, accountsById, businesses ?? [])) : null),
    [cache, transactions, accountsById, businesses]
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
  const { accounts, accountsById, categories, profile } = useFinance();
  const savedBusinesses = profile?.businesses;
  const businesses = useMemo(() => savedBusinesses ?? [], [savedBusinesses]);
  const registration = profile?.hst;
  const today = todayISO();
  const range = useMemo(() => planRange(today, businesses.length > 0), [today, businesses.length]);
  const transactions = useTransactions(range);
  const household = useBudgetTransactions(transactions);
  const receipts = useReceiptTaxes(transactions);
  // A business counting revenue from invoices needs them for the tax set-aside; the rest don't wait for them.
  const onInvoices = businesses.some((b) => revenueBasisOf(b) === 'invoices');
  const invoiceData = useInvoiceData(onInvoices);
  const invoices = onInvoices ? invoiceData : NO_INVOICES;

  // The tax savings account counts while it's an asset in CAD, as on the Business tab; its money is kept
  // for tax, so it's out of the forecast's total and pays the tax first.
  const savingsAccount = profile?.taxSavingsAccountId ? accountsById.get(profile.taxSavingsAccountId) : undefined;
  const savings = savingsAccount && savingsAccount.currency === 'CAD' && savingsAccount.type !== 'credit' && savingsAccount.type !== 'loan' ? savingsAccount : undefined;
  const dismissed = profile?.dismissedRecurring;
  // The balances now of the forecast's accounts and the tax savings account: no other account, nor statements.
  const balanceIds = useMemo(() => [...forecastAccounts(accounts, savings?.id).map((a) => a.id), ...(savings ? [savings.id] : [])], [accounts, savings]);
  const balances = useBalancesNow(balanceIds);

  const found = useMemo(() => {
    if (!transactions || !household || !balances || !invoices || (businesses.length && registration?.registered && !receipts)) return null;
    const cashAccountIds = transferAccountIds(accounts, savings?.id);
    const common = { transactions, categories, accountsById, businesses, cashAccountIds, dismissed, today };
    const charges = findRecurring({ ...common, direction: 'out' });
    const income = findRecurring({ ...common, direction: 'in' });
    const now = new Map([...balances].flatMap(([id, b]) => (b ? [[id, b.cents] as const] : [])));
    const savingsCents = savings ? (now.get(savings.id) ?? savings.balanceCents) : null;
    const reserve = businesses.length
      ? taxReserve({
          years: taxReserveYears({
            years: taxYears(today),
            parts: expandSplits(transactions),
            categories,
            accountsById,
            businesses,
            registration,
            receipts: receipts ?? new Map(),
            invoices: invoices.invoices,
            payments: invoices.payments,
          }),
          registration,
          businesses,
          today,
          percent: profile?.taxSetAsidePercent,
          savingsCents,
        })
      : null;
    const included = forecastAccounts(accounts, savings?.id);
    const accountIds = new Set(included.map((a) => a.id));
    const everyday = everydaySpending({ parts: household.parts, loaded: transactions, categories, accountIds, recurringKeys: recurringKeysToSkip(charges), today });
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
  }, [transactions, household, balances, receipts, invoices, accounts, accountsById, categories, businesses, registration, dismissed, savings, profile?.taxSetAsidePercent, today]);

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
  /** Watching either failed, so they show as none: revenue from invoices may be missing. */
  failed: boolean;
}

const NOT_WATCHED = () => () => undefined;

/**
 * Every business's synced invoices and their payments; null while loading. Only the profile's businesses': a
 * deleted business's stay stored (the app can't delete them) but aren't shown. Watched once for every screen
 * (SharedWatch), and only while a business could have any: one set up for sync, or counting revenue from invoices
 * (or anywhere sync isn't available, the demo, where some may have been put by hand). Otherwise there are none,
 * at once. `needed` false: the caller doesn't need them now, and gets none.
 */
export function useInvoiceData(needed = true): InvoiceData | null {
  const { store, profile } = useFinance();
  const { invoices: shared } = useSharedData();
  const businesses = profile?.businesses;
  const watched =
    needed &&
    !!businesses?.some((b) => b.webhookSecretAt != null || revenueBasisOf(b) === 'invoices' || store.invoiceWebhookUrl(b.id) === null);
  const subscribe = useCallback((onChange: () => void) => (watched ? shared.subscribe(onChange) : NOT_WATCHED()), [shared, watched]);
  const read = useCallback(() => (watched ? shared.peek() : NO_INVOICES), [shared, watched]);
  const data = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => {
    if (!data) return null;
    const ids = new Set((businesses ?? []).map((b) => b.id));
    const own = <T extends { businessId: string }>(rows: T[]) => rows.filter((r) => ids.has(r.businessId));
    return { invoices: own(data.invoices), payments: own(data.payments), failed: data.failed };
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
  const { accountsById, categories, profile } = useFinance();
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
  const businesses = profile?.businesses;
  const dismissed = profile?.dismissedPaymentChecks;
  const review = useMemo(() => {
    if (!data || !transactions || !businessId) return null;
    return reviewInvoices({
      businessId,
      invoices: data.invoices,
      payments: data.payments,
      transactions,
      accountsById,
      businesses: businesses ?? [],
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
