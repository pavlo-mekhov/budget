import { needsCategory } from './business';
import { daysInMonth, monthKey } from './dates';
import type { Category, CategoryGroup, Profile, SpendingGroup, Transaction } from './types';

export interface GroupSummary {
  group: SpendingGroup;
  /** Money that went to this group (refunds reduce it). */
  spentCents: number;
  /** basis income × target %. */
  targetCents: number;
  targetPercent: number;
}

export interface CategorySpend {
  category: Category;
  spentCents: number;
  count: number;
}

export interface MonthSummary {
  month: string;
  /** Actual income received this month. */
  incomeCents: number;
  /** What the 50/30/20 targets are computed from. */
  basisIncomeCents: number;
  /**
   * planned: the user's monthly take-home setting.
   * average: expected income from recent months (used mid-month, when only
   *          some paycheques have landed and rent has already gone out).
   * actual:  what came in this month.
   */
  incomeBasis: 'planned' | 'average' | 'actual';
  groups: Record<SpendingGroup, GroupSummary>;
  uncategorizedOutCents: number;
  uncategorizedInCents: number;
  uncategorizedCount: number;
  /** Needs/wants/savings categories, biggest first. */
  byCategory: CategorySpend[];
  /** Income minus everything spent (excludes transfers). */
  netCents: number;
}

export function groupOf(categoryId: string | null, categoriesById: Map<string, Category>): CategoryGroup | null {
  if (!categoryId) return null;
  return categoriesById.get(categoryId)?.group ?? null;
}

export function summarizeMonth(
  transactions: Transaction[],
  categories: Category[],
  profile: Pick<Profile, 'monthlyIncomeCents' | 'targets'>,
  month: string,
  /** Typical monthly income from previous months; used if higher than what's arrived so far. */
  expectedIncomeCents: number | null = null
): MonthSummary {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const spend = new Map<string, CategorySpend>();
  let incomeCents = 0;
  let uncategorizedOutCents = 0;
  let uncategorizedInCents = 0;
  let uncategorizedCount = 0;
  const groupSpent: Record<SpendingGroup, number> = { needs: 0, wants: 0, savings: 0 };

  for (const t of transactions) {
    if (monthKey(t.date) !== month) continue;
    // Only personal money comes here (a business's is filtered out before), so a business category on it
    // needs a category like none, rather than leaving it out of the budget unseen.
    const category = t.categoryId ? byId.get(t.categoryId) : undefined;
    if (!category || needsCategory(t, byId)) {
      uncategorizedCount++;
      if (t.amountCents < 0) uncategorizedOutCents += -t.amountCents;
      else uncategorizedInCents += t.amountCents;
      continue;
    }
    if (category.group === 'transfer' || category.group === 'business') continue;
    if (category.group === 'income') {
      incomeCents += t.amountCents;
      continue;
    }
    groupSpent[category.group] += -t.amountCents;
    const entry = spend.get(category.id) ?? { category, spentCents: 0, count: 0 };
    entry.spentCents += -t.amountCents;
    entry.count++;
    spend.set(category.id, entry);
  }

  let incomeBasis: MonthSummary['incomeBasis'] = 'actual';
  let basisIncomeCents = Math.max(incomeCents, 0);
  if (profile.monthlyIncomeCents != null && profile.monthlyIncomeCents > 0) {
    incomeBasis = 'planned';
    basisIncomeCents = profile.monthlyIncomeCents;
  } else if (expectedIncomeCents != null && expectedIncomeCents > basisIncomeCents) {
    incomeBasis = 'average';
    basisIncomeCents = expectedIncomeCents;
  }
  const group = (g: SpendingGroup): GroupSummary => ({
    group: g,
    spentCents: groupSpent[g],
    targetPercent: profile.targets[g],
    targetCents: Math.round((basisIncomeCents * profile.targets[g]) / 100),
  });

  const totalSpent = groupSpent.needs + groupSpent.wants + groupSpent.savings + uncategorizedOutCents;
  return {
    month,
    incomeCents,
    basisIncomeCents,
    incomeBasis,
    groups: { needs: group('needs'), wants: group('wants'), savings: group('savings') },
    uncategorizedOutCents,
    uncategorizedInCents,
    uncategorizedCount,
    byCategory: [...spend.values()].sort((a, b) => b.spentCents - a.spentCents),
    netCents: incomeCents + uncategorizedInCents - totalSpent,
  };
}

/**
 * Average income over previous months, or null if none of them has been imported.
 * Biweekly pay means some months get three cheques, so averaging beats
 * guessing from a single month. A month imported but with no income counts
 * as zero, so irregular income isn't budgeted as if every month were a good
 * one. Only the accounts income lands in say whether a month was imported:
 * those with at least a quarter of the income-group money in `transactions`,
 * so two accounts that split the pay both count, but a card with a cashback
 * credit or a savings account earning interest doesn't (its rows would make
 * months before the pay account's first import count as no pay). And only
 * when one's rows in
 * `transactions` run from on or before the month's 7th to on or after its
 * 7th-last day: a download usually starts or stops mid-month, before or after
 * that month's payday, and that part-month isn't a month of no pay. Nor is
 * one with only a card's rows, before the chequing account's first import.
 * With no income anywhere, null.
 */
export function averageMonthlyIncome(transactions: Transaction[], categories: Category[], months: string[]): number | null {
  const noTargets = { monthlyIncomeCents: null, targets: { needs: 0, wants: 0, savings: 0 } };
  const byId = new Map(categories.map((c) => [c.id, c]));
  // Income-group money in, by account.
  const incomeIn = new Map<string, number>();
  let totalIncomeIn = 0;
  for (const t of transactions) {
    if (t.amountCents <= 0 || groupOf(t.categoryId, byId) !== 'income') continue;
    incomeIn.set(t.accountId, (incomeIn.get(t.accountId) ?? 0) + t.amountCents);
    totalIncomeIn += t.amountCents;
  }
  const incomeAccounts = new Set([...incomeIn].filter(([, cents]) => cents * 4 >= totalIncomeIn).map(([id]) => id));
  // Each such account's first and last day loaded.
  const spans = new Map<string, { first: string; last: string }>();
  for (const t of transactions) {
    if (!incomeAccounts.has(t.accountId)) continue;
    const span = spans.get(t.accountId);
    if (!span) spans.set(t.accountId, { first: t.date, last: t.date });
    else if (t.date < span.first) span.first = t.date;
    else if (t.date > span.last) span.last = t.date;
  }
  const imported = (m: string) => [...spans.values()].some((s) => s.first <= `${m}-07` && s.last >= `${m}-${daysInMonth(m) - 6}`);
  const incomes = months.filter(imported).map((m) => summarizeMonth(transactions, categories, noTargets, m).incomeCents);
  if (!incomes.length) return null;
  return Math.round(incomes.reduce((a, b) => a + b, 0) / incomes.length);
}

export interface SafeToSpend {
  /** basis income × (needs% + wants%) — savings stay protected. */
  spendableCents: number;
  /** Needs + wants + uncategorized spending so far. */
  spentCents: number;
  /** Recurring bills expected later this month that haven't posted yet. */
  upcomingBillsCents: number;
  safeToSpendCents: number;
  daysLeft: number;
  perDayCents: number;
}

/**
 * "How much can I still spend this month without touching bills or savings?"
 * spendable − already spent − bills still coming. Uncategorized spending is
 * counted as spent (conservative).
 */
export function computeSafeToSpend(summary: MonthSummary, upcomingBillsCents: number, todayISO: string): SafeToSpend {
  const { needs, wants } = summary.groups;
  const spendableCents = Math.round((summary.basisIncomeCents * (needs.targetPercent + wants.targetPercent)) / 100);
  const spentCents = needs.spentCents + wants.spentCents + summary.uncategorizedOutCents;
  const safeToSpendCents = spendableCents - spentCents - upcomingBillsCents;

  const isCurrentMonth = monthKey(todayISO) === summary.month;
  const dayOfMonth = Number(todayISO.slice(8, 10));
  const daysLeft = isCurrentMonth ? daysInMonth(summary.month) - dayOfMonth + 1 : 0;
  const perDayCents = daysLeft > 0 ? Math.floor(Math.max(safeToSpendCents, 0) / daysLeft) : 0;

  return { spendableCents, spentCents, upcomingBillsCents, safeToSpendCents, daysLeft, perDayCents };
}

export function targetsAreValid(t: { needs: number; wants: number; savings: number }): boolean {
  const parts = [t.needs, t.wants, t.savings];
  return parts.every((p) => Number.isFinite(p) && p >= 0 && p <= 100) && parts.reduce((a, b) => a + b, 0) === 100;
}
