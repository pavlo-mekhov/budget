import { summarizeMonth, type MonthSummary } from './budget';
import { merchantKey } from './categorize';
import { addMonths, daysBetween, formatDay, monthKey } from './dates';
import { formatMoney } from './money';
import type { RecurringCharge } from './recurring';
import type { Category, Profile, Transaction } from './types';

export type InsightSeverity = 'good' | 'info' | 'warning' | 'critical';

export interface Insight {
  id: string;
  kind: 'duplicate' | 'over-limit' | 'over-target' | 'trend-up' | 'uncategorized' | 'savings-streak' | 'subscriptions';
  severity: InsightSeverity;
  title: string;
  body: string;
  transactionIds?: string[];
  categoryId?: string;
}

export interface DuplicatePair {
  a: Transaction;
  b: Transaction;
}

/**
 * Same account, same merchant, same amount, within 2 days. Small amounts
 * (under $5) are skipped — two coffees in a day is normal.
 */
export function findDuplicateCharges(transactions: Transaction[], transferIds: Set<string>): DuplicatePair[] {
  const candidates = transactions.filter(
    (t) => t.amountCents <= -500 && !t.notDuplicate && !(t.categoryId && transferIds.has(t.categoryId))
  );
  const buckets = new Map<string, Transaction[]>();
  for (const t of candidates) {
    const key = `${t.accountId}|${t.amountCents}|${merchantKey(t.description)}`;
    const list = buckets.get(key) ?? [];
    list.push(t);
    buckets.set(key, list);
  }
  const pairs: DuplicatePair[] = [];
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    list.sort((x, y) => x.date.localeCompare(y.date));
    for (let i = 1; i < list.length; i++) {
      if (daysBetween(list[i - 1].date, list[i].date) <= 2) pairs.push({ a: list[i - 1], b: list[i] });
    }
  }
  return pairs;
}

interface InsightInput {
  /** Transactions for the selected month and a few months before it, split rows as their parts (expandSplits). */
  transactions: Transaction[];
  /** The same rows whole, as the bank charged them, for double charges. Defaults to `transactions` (nothing split). */
  rows?: Transaction[];
  categories: Category[];
  profile: Pick<Profile, 'monthlyIncomeCents' | 'targets'>;
  month: string;
  recurring: RecurringCharge[];
  /** See summarizeMonth. */
  expectedIncomeCents?: number | null;
}

/**
 * Rule-based insights. Every number here is computed in code; an AI layer
 * can later explain these, but should never be the thing doing the math.
 */
export function generateInsights({
  transactions,
  rows = transactions,
  categories,
  profile,
  month,
  recurring,
  expectedIncomeCents = null,
}: InsightInput): Insight[] {
  const insights: Insight[] = [];
  const byId = new Map(categories.map((c) => [c.id, c]));
  const transferIds = new Set(categories.filter((c) => c.group === 'transfer').map((c) => c.id));
  const current = summarizeMonth(transactions, categories, profile, month, expectedIncomeCents);

  // Duplicate charges in this month: two parts of one split row aren't two charges.
  const thisMonth = rows.filter((t) => monthKey(t.date) === month);
  for (const { a, b } of findDuplicateCharges(thisMonth, transferIds)) {
    insights.push({
      id: `dup-${a.id}-${b.id}`,
      kind: 'duplicate',
      severity: 'warning',
      title: 'Possible double charge',
      body: `${a.description} charged ${formatMoney(-a.amountCents)} twice (${formatDay(a.date)} and ${formatDay(b.date)}).`,
      transactionIds: [a.id, b.id],
    });
  }

  // Category limits.
  for (const { category, spentCents } of current.byCategory) {
    const limit = category.monthlyLimitCents;
    if (!limit) continue;
    if (spentCents > limit) {
      insights.push({
        id: `limit-${category.id}`,
        kind: 'over-limit',
        severity: 'critical',
        title: `${category.name} is over its limit`,
        body: `${formatMoney(spentCents)} spent of ${formatMoney(limit)} — ${formatMoney(spentCents - limit)} over.`,
        categoryId: category.id,
      });
    } else if (spentCents >= limit * 0.9) {
      insights.push({
        id: `limit-${category.id}`,
        kind: 'over-limit',
        severity: 'warning',
        title: `${category.name} is close to its limit`,
        body: `${formatMoney(limit - spentCents)} left of ${formatMoney(limit)}.`,
        categoryId: category.id,
      });
    }
  }

  // 50/30/20 group targets.
  if (current.basisIncomeCents > 0) {
    for (const g of ['needs', 'wants'] as const) {
      const s = current.groups[g];
      if (s.spentCents > s.targetCents) {
        insights.push({
          id: `target-${g}`,
          kind: 'over-target',
          severity: 'warning',
          title: `${g === 'needs' ? 'Needs' : 'Wants'} are above your ${s.targetPercent}% target`,
          body: `${formatMoney(s.spentCents)} spent vs a ${formatMoney(s.targetCents)} target.`,
        });
      }
    }
  }

  // Spending trends vs previous months that have data.
  const previousMonths = [1, 2, 3].map((n) => addMonths(month, -n));
  const monthsWithData = previousMonths.filter((m) => transactions.some((t) => monthKey(t.date) === m));
  if (monthsWithData.length > 0) {
    const pastSummaries = monthsWithData.map((m) => summarizeMonth(transactions, categories, profile, m));
    for (const { category, spentCents } of current.byCategory) {
      if (category.group === 'savings') continue;
      const avg =
        pastSummaries.reduce((sum, s) => sum + (s.byCategory.find((c) => c.category.id === category.id)?.spentCents ?? 0), 0) /
        pastSummaries.length;
      if (avg > 0 && spentCents >= avg * 1.3 && spentCents - avg >= 5_000) {
        insights.push({
          id: `trend-${category.id}`,
          kind: 'trend-up',
          severity: 'info',
          title: `${category.name} is running high`,
          body: `Already ${formatMoney(spentCents - avg, { compact: true })} above your ${monthsWithData.length}-month average of ${formatMoney(avg, { compact: true })}.`,
          categoryId: category.id,
        });
      }
    }

    // Savings streak over complete previous months (most recent first).
    let streak = 0;
    for (const s of pastSummaries) {
      if (!hitSavingsTarget(s)) break;
      streak++;
    }
    if (streak > 0) {
      insights.push({
        id: 'savings-streak',
        kind: 'savings-streak',
        severity: 'good',
        title: streak === 1 ? 'You hit your savings target last month' : `${streak}-month savings streak`,
        body: `You put at least ${profile.targets.savings}% of income toward savings and debt ${streak === 1 ? 'last month' : `for ${streak} months in a row`}.`,
      });
    }
  }

  const subscriptions = recurring.filter((r) => r.categoryId && byId.get(r.categoryId)?.id === 'subscriptions');
  if (subscriptions.length > 0) {
    const total = subscriptions.reduce((s, r) => s + r.amountCents, 0);
    insights.push({
      id: 'subscriptions',
      kind: 'subscriptions',
      severity: 'info',
      title: `${subscriptions.length} subscription${subscriptions.length === 1 ? '' : 's'} · ${formatMoney(total)}/month`,
      body: subscriptions.map((r) => r.description).slice(0, 5).join(', ') + (subscriptions.length > 5 ? '…' : ''),
    });
  }

  if (current.uncategorizedCount > 0) {
    insights.push({
      id: 'uncategorized',
      kind: 'uncategorized',
      severity: 'info',
      title: `${current.uncategorizedCount} transaction${current.uncategorizedCount === 1 ? ' needs' : 's need'} a category`,
      body: 'Categorize them once and the app learns the merchant for next time.',
    });
  }

  const rank: Record<InsightSeverity, number> = { critical: 0, warning: 1, info: 2, good: 3 };
  return insights.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

function hitSavingsTarget(s: MonthSummary): boolean {
  return s.basisIncomeCents > 0 && s.groups.savings.spentCents >= s.groups.savings.targetCents;
}
