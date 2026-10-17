import { createContext, useContext, useEffect, useMemo, useState, type PropsWithChildren } from 'react';

import { averageMonthlyIncome, computeSafeToSpend, summarizeMonth } from '@/lib/budget';
import { addMonths, monthKey, monthsRange, todayISO } from '@/lib/dates';
import { generateInsights } from '@/lib/insights';
import { detectRecurring, upcomingCharges } from '@/lib/recurring';
import type { Account, Category, DateRange, Profile, Rule, Transaction } from '@/lib/types';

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
}

const FinanceContext = createContext<FinanceContextValue | null>(null);

/** Live profile, accounts, categories and rules for the signed-in user. */
export function FinanceProvider({ children }: PropsWithChildren) {
  const { store, user } = useAuth();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [categories, setCategories] = useState<Category[] | null>(null);
  const [rules, setRules] = useState<Rule[]>([]);

  useEffect(() => {
    if (!store) return;
    store.ensureSetup(user?.displayName ?? '').catch((e) => console.error('Setup failed', e));
    const subs = [
      store.watchProfile(setProfile),
      store.watchAccounts(setAccounts),
      store.watchCategories(setCategories),
      store.watchRules(setRules),
    ];
    return () => subs.forEach((unsub) => unsub());
  }, [store, user?.displayName]);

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
    };
  }, [store, profile, accounts, categories, rules]);

  if (!value) return null;
  return <FinanceContext.Provider value={value}>{children}</FinanceContext.Provider>;
}

export function useFinance() {
  const ctx = useContext(FinanceContext);
  if (!ctx) throw new Error('useFinance must be used inside <FinanceProvider>');
  return ctx;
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

/** Only CAD accounts count toward the budget — there's no FX conversion yet. */
export function useBudgetTransactions(transactions: Transaction[] | null) {
  const { accountsById } = useFinance();
  return useMemo(
    () => transactions?.filter((t) => (accountsById.get(t.accountId)?.currency ?? 'CAD') === 'CAD') ?? null,
    [transactions, accountsById]
  );
}

/**
 * Everything the dashboard and budget screens need for one month:
 * loads that month plus three before it (for trends and recurring bills).
 */
export function useMonthOverview(month: string) {
  const { profile, categories } = useFinance();
  const range = useMemo(() => monthsRange(month, 4), [month]);
  const raw = useTransactions(range);
  const transactions = useBudgetTransactions(raw);

  return useMemo(() => {
    if (!transactions || !profile) return null;
    const today = todayISO();
    const spendingGroupIds = new Set(categories.filter((c) => c.group === 'needs' || c.group === 'wants').map((c) => c.id));
    // Mid-month, only some paycheques have landed; budget from typical income instead.
    const isCurrent = month === monthKey(today);
    const expected = isCurrent ? averageMonthlyIncome(transactions, categories, [1, 2, 3].map((n) => addMonths(month, -n))) : null;
    const summary = summarizeMonth(transactions, categories, profile, month, expected);
    const recurring = detectRecurring(transactions.filter((t) => t.categoryId && spendingGroupIds.has(t.categoryId)));
    const upcoming = upcomingCharges(recurring, month, today);
    const upcomingTotal = upcoming.reduce((s, u) => s + u.amountCents, 0);
    return {
      transactions,
      summary,
      recurring,
      upcoming,
      safe: computeSafeToSpend(summary, upcomingTotal, today),
      insights: generateInsights({ transactions, categories, profile, month, recurring, expectedIncomeCents: expected }),
    };
  }, [transactions, profile, categories, month]);
}
