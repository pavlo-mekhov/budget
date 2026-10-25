import { createContext, useCallback, useContext, useEffect, useMemo, useState, type PropsWithChildren } from 'react';

import { averageMonthlyIncome, computeSafeToSpend, summarizeMonth } from '@/lib/budget';
import { householdTransactions, rowsAsSpent } from '@/lib/splits';
import { balancesFrom, computedBalance, reconcileStatements, type AccountBalanceInfo } from '@/lib/reconcile';
import { addMonths, monthKey, monthsRange, todayISO } from '@/lib/dates';
import type { ReceiptTaxes } from '@/lib/hst';
import { generateInsights } from '@/lib/insights';
import { detectRecurring, upcomingCharges } from '@/lib/recurring';
import type { Account, Category, DateRange, ImportBatch, Profile, Rule, Transaction } from '@/lib/types';

import { useAuth } from './auth';
import type { FinanceStore } from './store';

interface FinanceContextValue {
  store: FinanceStore;
  ready: boolean;
  profile: Profile | null;
  accounts: Account[];
  categories: Category[];
  rules: Rule[];
  accountsById: Map<string, Account>;
  categoriesById: Map<string, Category>;
  /** First-time setup failed; until it's retried (or the data shows up anyway) the app can't start. */
  setupError: string | null;
  retrySetup(): void;
}

const FinanceContext = createContext<FinanceContextValue | null>(null);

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
      store.watchProfile(setProfile),
      store.watchAccounts(setAccounts),
      store.watchCategories(setCategories),
      store.watchRules(setRules),
    ];
    return () => subs.forEach((unsub) => unsub());
  }, [store]);

  const value = useMemo<FinanceContextValue | null>(() => {
    if (!store) return null;
    return {
      store,
      ready: profile !== null && accounts !== null && categories !== null,
      profile,
      accounts: accounts ?? [],
      categories: categories ?? [],
      rules,
      accountsById: new Map((accounts ?? []).map((a) => [a.id, a])),
      categoriesById: new Map((categories ?? []).map((c) => [c.id, c])),
      setupError,
      retrySetup,
    };
  }, [store, profile, accounts, categories, rules, setupError, retrySetup]);

  if (!value) return null;
  return <FinanceContext.Provider value={value}>{children}</FinanceContext.Provider>;
}

export function useFinance() {
  const ctx = useContext(FinanceContext);
  if (!ctx) throw new Error('useFinance must be used inside <FinanceProvider>');
  return ctx;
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

/**
 * Each account's balance now (its last known balance plus the transactions since) and how its imported
 * statements reconcile. Loads transactions from the earliest balance or statement day it needs.
 */
export function useAccountBalances() {
  const { accounts } = useFinance();
  const imports = useImports();
  const from = useMemo(() => (imports ? balancesFrom(accounts, imports) : null), [accounts, imports]);
  // Nothing to start from yet: an empty range far in the future rather than a hook called conditionally.
  const transactions = useTransactions(from ? { from, to: '9999-12-31' } : { from: '9999-12-31', to: '9999-12-31' });
  return useMemo(() => {
    if (!imports || !transactions) return null;
    return new Map<string, AccountBalanceInfo>(
      accounts.map((a) => [a.id, { now: computedBalance(a, transactions, imports), statements: reconcileStatements(a, imports, transactions) }])
    );
  }, [accounts, imports, transactions]);
}

export function useTransactions(range: DateRange) {
  const { store } = useFinance();
  const { from, to } = range;
  const key = `${from}|${to}`;
  // Results are tagged with the range they belong to, so switching months
  // shows "loading" instead of the previous month's rows.
  const [result, setResult] = useState<{ key: string; data: Transaction[] } | null>(null);
  useEffect(() => store.watchTransactions({ from, to }, (data) => setResult({ key: `${from}|${to}`, data })), [store, from, to]);
  return result?.key === key ? result.data : null;
}

const NO_RECEIPTS: ReceiptTaxes = new Map();

/**
 * The tax on the read receipts these rows have attached, for the GST/HST return: read once each time the
 * set of receipts changes, not watched, as a receipt's result is written once. Null while loading; none
 * when reading fails (the return then estimates), and in the demo.
 */
export function useReceiptTaxes(transactions: Transaction[] | null): ReceiptTaxes | null {
  const { store } = useFinance();
  const key = useMemo(
    () => (transactions ? [...new Set(transactions.flatMap((t) => (t.receiptId ? [t.receiptId] : [])))].sort().join(',') : null),
    [transactions]
  );
  const [result, setResult] = useState<{ key: string; taxes: ReceiptTaxes } | null>(null);
  useEffect(() => {
    if (!key) return;
    let live = true;
    store
      .getReceiptTaxes(key.split(','))
      .catch((e) => {
        console.error('Reading receipts’ tax failed', e);
        return NO_RECEIPTS;
      })
      .then((taxes) => {
        if (live) setResult({ key, taxes });
      });
    return () => {
      live = false;
    };
  }, [store, key]);
  if (key === null) return null;
  if (key === '') return NO_RECEIPTS;
  return result?.key === key ? result.taxes : null;
}

/**
 * The household budget's transactions: personal ones only (a business's money is on the Business tab),
 * and only in CAD accounts, as there's no FX conversion yet. `parts` has split rows as their parts, for
 * category totals; `rows` has them whole, for double charges and monthly bills (householdTransactions).
 */
export function useBudgetTransactions(transactions: Transaction[] | null) {
  const { accountsById, profile } = useFinance();
  const businesses = profile?.businesses;
  return useMemo(() => (transactions ? householdTransactions(transactions, accountsById, businesses ?? []) : null), [transactions, accountsById, businesses]);
}

/**
 * Everything the dashboard and budget screens need for one month:
 * loads that month plus three before it (for trends and recurring bills).
 */
export function useMonthOverview(month: string) {
  const { profile, categories } = useFinance();
  const range = useMemo(() => monthsRange(month, 4), [month]);
  const raw = useTransactions(range);
  const budget = useBudgetTransactions(raw);

  return useMemo(() => {
    if (!budget || !profile) return null;
    const { parts: transactions, rows } = budget;
    const today = todayISO();
    const spendingGroupIds = new Set(categories.filter((c) => c.group === 'needs' || c.group === 'wants').map((c) => c.id));
    // Mid-month, only some paycheques have landed; budget from typical income instead.
    const isCurrent = month === monthKey(today);
    const expected = isCurrent ? averageMonthlyIncome(transactions, categories, [1, 2, 3].map((n) => addMonths(month, -n))) : null;
    const summary = summarizeMonth(transactions, categories, profile, month, expected);
    // By row: a bill split in parts is still one charge a month.
    const recurring = detectRecurring(rowsAsSpent(transactions, rows, (id) => spendingGroupIds.has(id)));
    const upcoming = upcomingCharges(recurring, month, today);
    const upcomingTotal = upcoming.reduce((s, u) => s + u.amountCents, 0);
    return {
      transactions,
      summary,
      recurring,
      upcoming,
      safe: computeSafeToSpend(summary, upcomingTotal, today),
      insights: generateInsights({ transactions, rows, categories, profile, month, recurring, expectedIncomeCents: expected }),
    };
  }, [budget, profile, categories, month]);
}
