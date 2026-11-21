import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { CategorySpendRow, groupColor, MonthSwitcher } from '@/components/finance';
import { SharedRemindersCard } from '@/components/group-bank';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, Divider, EmptyState, Loading, Meter, Screen, SkeletonCard, StatusIcon } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useFinance, useMonthOverview } from '@/data/finance';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import type { MonthSummary, SafeToSpend } from '@/lib/budget';
import { formatDay, formatMonth, monthKey, todayISO } from '@/lib/dates';
import { GROUP_LABELS } from '@/lib/defaults';
import type { Insight } from '@/lib/insights';
import { formatMoney } from '@/lib/money';
import type { UpcomingCharge } from '@/lib/recurring';
import { SPENDING_GROUPS } from '@/lib/types';

const INCOME_NOTE: Record<MonthSummary['incomeBasis'], string> = {
  planned: '',
  average: ' (from your average income)',
  actual: ' (from income so far)',
};

const INCOME_LABEL: Record<MonthSummary['incomeBasis'], string> = {
  planned: 'Planned income',
  average: 'Avg. income',
  actual: 'Income',
};

export default function OverviewScreen() {
  const { accounts, profile } = useFinance();
  const { isWide, hasSidebar } = useBreakpoint();
  // On phones Settings, Projects and Shared aren't in the tab bar: they're here, on the first screen.
  const settings = hasSidebar ? null : (
    <View style={{ flexDirection: 'row', gap: Spacing.one }}>
      <Button size="sm" variant="ghost" icon="people" accessibilityLabel="Shared" onPress={() => router.navigate('/shared')} />
      <Button size="sm" variant="ghost" icon="clock" accessibilityLabel="Projects" onPress={() => router.navigate('/projects')} />
      <Button size="sm" variant="ghost" icon="settings" accessibilityLabel="Settings" onPress={() => router.navigate('/settings')} />
    </View>
  );
  const [month, setMonth] = useState(() => monthKey(todayISO()));
  const overview = useMonthOverview(month);
  const isCurrent = month === monthKey(todayISO());

  const greeting = profile?.displayName ? `Hi ${profile.displayName.split(' ')[0]}` : 'Overview';

  if (accounts.length === 0) {
    return (
      <Screen title={greeting} actions={settings}>
        <Card>
          <EmptyState
            icon="accounts"
            title="Start with one account"
            body="Add your chequing account or credit card, then import a CSV export from your bank. You’ll see what’s safe to spend right away."
            action={<Button variant="primary" icon="add" label="Add an account" onPress={() => router.navigate('/accounts')} />}
          />
        </Card>
      </Screen>
    );
  }

  const noData = overview && overview.transactions.every((t) => monthKey(t.date) !== month);

  const left = overview ? (
    <View style={styles.column}>
      {isCurrent ? <SafeToSpendCard safe={overview.safe} summary={overview.summary} /> : <MonthResultCard summary={overview.summary} />}
      <AllocationCard summary={overview.summary} />
      <TopCategoriesCard summary={overview.summary} />
    </View>
  ) : null;

  const right = overview ? (
    <View style={styles.column}>
      {isCurrent ? <SharedRemindersCard /> : null}
      <InsightsCard insights={overview.insights} month={overview.summary.month} />
      {isCurrent ? <UpcomingCard upcoming={overview.upcoming} /> : null}
      <PlanCard />
    </View>
  ) : null;

  return (
    <Screen
      title={greeting}
      actions={
        <>
          <MonthSwitcher month={month} onChange={setMonth} />
          {settings}
        </>
      }>
      {!overview ? (
        <OverviewSkeleton wide={isWide} />
      ) : noData ? (
        // Plan is still worth a look: it goes by every month imported, not this one.
        <View style={styles.column}>
          <Card>
            <EmptyState
              icon="import"
              title={`No transactions in ${formatMonth(month)}`}
              body="Import a CSV from your bank or add transactions by hand."
              action={<Button variant="primary" icon="import" label="Import transactions" onPress={() => router.navigate('/import')} />}
            />
          </Card>
          <PlanCard />
        </View>
      ) : isWide ? (
        <View style={styles.wideRow}>
          <View style={{ flex: 3, minWidth: 0 }}>{left}</View>
          <View style={{ flex: 2, minWidth: 0 }}>{right}</View>
        </View>
      ) : (
        <View style={styles.column}>
          {left}
          {right}
        </View>
      )}
    </Screen>
  );
}

/** The Overview's cards while the month loads, in the same columns. */
function OverviewSkeleton({ wide }: { wide: boolean }) {
  const left = (
    <View style={styles.column}>
      <SkeletonCard lines={3} />
      <SkeletonCard lines={6} hero={false} />
    </View>
  );
  const right = (
    <View style={styles.column}>
      <SkeletonCard lines={4} hero={false} />
      <SkeletonCard lines={2} hero={false} />
    </View>
  );
  return (
    <Loading label="Loading the month" style={wide ? styles.wideRow : styles.column}>
      {wide ? (
        <>
          <View style={{ flex: 3, minWidth: 0 }}>{left}</View>
          <View style={{ flex: 2, minWidth: 0 }}>{right}</View>
        </>
      ) : (
        <>
          {left}
          {right}
        </>
      )}
    </Loading>
  );
}

function SafeToSpendCard({ safe, summary }: { safe: SafeToSpend; summary: MonthSummary }) {
  const theme = useTheme();
  const negative = safe.safeToSpendCents < 0;
  const needsIncome = summary.basisIncomeCents === 0;

  if (needsIncome) {
    return (
      <Card>
        <ThemedText type="label">Safe to spend</ThemedText>
        <ThemedText themeColor="textSecondary">
          No income recorded this month yet. Set your monthly take-home pay on the Budget tab so we can work out what’s safe to
          spend before payday.
        </ThemedText>
        <Button label="Set monthly income" icon="budget" onPress={() => router.navigate('/budget')} style={{ alignSelf: 'flex-start' }} />
      </Card>
    );
  }

  return (
    <Card>
      <ThemedText type="label">Safe to spend this month</ThemedText>
      <View style={{ gap: 4 }}>
        <ThemedText type="hero" tabular style={negative && { color: theme.criticalText }}>
          {formatMoney(safe.safeToSpendCents)}
        </ThemedText>
        <ThemedText themeColor="textSecondary">
          {negative
            ? 'You’re over your needs + wants budget for the month. Savings are still protected.'
            : `About ${formatMoney(safe.perDayCents)} a day for the next ${safe.daysLeft} day${safe.daysLeft === 1 ? '' : 's'}.`}
        </ThemedText>
      </View>
      <Divider />
      <View style={styles.breakdown}>
        <BreakdownItem label={`Budget for needs + wants${INCOME_NOTE[summary.incomeBasis]}`} cents={safe.spendableCents} />
        <BreakdownItem label="Already spent" cents={-safe.spentCents} />
        <BreakdownItem label="Bills still to come" cents={-safe.upcomingBillsCents} />
      </View>
    </Card>
  );
}

function BreakdownItem({ label, cents }: { label: string; cents: number }) {
  return (
    <View style={styles.breakdownItem}>
      <ThemedText type="small" themeColor="textSecondary" style={{ flexShrink: 1 }}>
        {label}
      </ThemedText>
      <ThemedText type="smallBold" tabular>
        {cents < 0 ? '−' : ''}
        {formatMoney(Math.abs(cents))}
      </ThemedText>
    </View>
  );
}

function MonthResultCard({ summary }: { summary: MonthSummary }) {
  const theme = useTheme();
  return (
    <Card>
      <ThemedText type="label">{formatMonth(summary.month)} result</ThemedText>
      <ThemedText type="hero" tabular style={summary.netCents < 0 ? { color: theme.criticalText } : undefined}>
        {formatMoney(summary.netCents, { signed: true })}
      </ThemedText>
      <ThemedText themeColor="textSecondary">
        {formatMoney(summary.incomeCents)} income, {formatMoney(summary.incomeCents - summary.netCents)} out (savings included).
      </ThemedText>
    </Card>
  );
}

function AllocationCard({ summary }: { summary: MonthSummary }) {
  const theme = useTheme();
  return (
    <Card
      title="50/30/20 check"
      action={
        <ThemedText type="small" themeColor="textSecondary" tabular>
          {INCOME_LABEL[summary.incomeBasis]} {formatMoney(summary.basisIncomeCents, { compact: true })}
        </ThemedText>
      }>
      {SPENDING_GROUPS.map((g) => {
        const s = summary.groups[g];
        const pct = summary.basisIncomeCents > 0 ? Math.round((s.spentCents / summary.basisIncomeCents) * 100) : 0;
        const over = s.spentCents > s.targetCents && s.targetCents > 0;
        const savingsShort = g === 'savings' && s.spentCents < s.targetCents;
        return (
          <View key={g} style={{ gap: 6 }}>
            <View style={styles.groupHeader}>
              <View style={[styles.dot, { backgroundColor: groupColor(theme, g) }]} />
              <ThemedText type="heading" style={{ flex: 1 }}>
                {GROUP_LABELS[g]}
              </ThemedText>
              <ThemedText tabular style={{ fontWeight: 600 }}>
                {formatMoney(s.spentCents)}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" tabular>
                of {formatMoney(s.targetCents, { compact: true })}
              </ThemedText>
            </View>
            <Meter
              value={s.spentCents}
              max={s.targetCents}
              color={groupColor(theme, g)}
              accessibilityLabel={`${GROUP_LABELS[g]}: ${formatMoney(s.spentCents)} of ${formatMoney(s.targetCents)}`}
            />
            <ThemedText type="caption" style={over && g !== 'savings' ? { color: theme.criticalText } : undefined}>
              {pct}% of income · target {s.targetPercent}%
              {over && g !== 'savings' ? ` · ${formatMoney(s.spentCents - s.targetCents, { compact: true })} over` : ''}
              {savingsShort ? ` · ${formatMoney(s.targetCents - s.spentCents, { compact: true })} to go` : ''}
            </ThemedText>
          </View>
        );
      })}
      {summary.uncategorizedCount > 0 ? (
        <Button
          size="sm"
          variant="ghost"
          icon="category"
          label={`${formatMoney(summary.uncategorizedOutCents)} uncategorized — sort it`}
          onPress={() => router.navigate({ pathname: '/transactions', params: { filter: 'uncategorized', month: summary.month } })}
          style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }}
        />
      ) : null}
    </Card>
  );
}

function TopCategoriesCard({ summary }: { summary: MonthSummary }) {
  const top = summary.byCategory.filter((c) => c.category.group !== 'savings' && c.spentCents > 0).slice(0, 6);
  if (!top.length) return null;
  return (
    <Card title="Where it went" action={<Button size="sm" variant="ghost" label="Budget" onPress={() => router.navigate('/budget')} />}>
      <View>
        {top.map((c) => (
          <CategorySpendRow key={c.category.id} category={c.category} spentCents={c.spentCents} />
        ))}
      </View>
    </Card>
  );
}

function InsightsCard({ insights, month }: { insights: Insight[]; month: string }) {
  const { store } = useFinance();
  return (
    <Card title="Insights">
      {insights.length === 0 ? (
        <ThemedText themeColor="textSecondary">Nothing unusual this month. Nice.</ThemedText>
      ) : (
        insights.map((i, idx) => (
          <View key={i.id} style={{ gap: Spacing.three }}>
            {idx > 0 ? <Divider /> : null}
            <View style={styles.insight}>
              <StatusIcon status={i.severity} />
              <View style={{ flex: 1, gap: 2 }}>
                <ThemedText type="heading">{i.title}</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {i.body}
                </ThemedText>
                {i.kind === 'duplicate' && i.transactionIds ? (
                  <View style={styles.insightActions}>
                    <Button
                      size="sm"
                      label="Not a duplicate"
                      onPress={() => store.updateTransactions(i.transactionIds!.map((id) => ({ id, patch: { notDuplicate: true } })))}
                    />
                  </View>
                ) : i.kind === 'uncategorized' ? (
                  <View style={styles.insightActions}>
                    <Button
                      size="sm"
                      label="Categorize now"
                      onPress={() => router.navigate({ pathname: '/transactions', params: { filter: 'uncategorized', month } })}
                    />
                  </View>
                ) : null}
              </View>
            </View>
          </View>
        ))
      )}
    </Card>
  );
}

function UpcomingCard({ upcoming }: { upcoming: UpcomingCharge[] }) {
  if (!upcoming.length) return null;
  const total = upcoming.reduce((s, u) => s + u.amountCents, 0);
  return (
    <Card
      title="Bills still to come"
      action={
        <ThemedText type="smallBold" tabular>
          {formatMoney(total)}
        </ThemedText>
      }>
      <View>
        {upcoming.map((u) => (
          <View key={u.key} style={styles.upcomingRow}>
            <ThemedText type="small" themeColor="textSecondary" style={{ width: 56 }} tabular>
              {formatDay(u.expectedDate)}
            </ThemedText>
            <ThemedText style={{ flex: 1 }} numberOfLines={1}>
              {u.description}
            </ThemedText>
            <ThemedText tabular>{formatMoney(u.amountCents)}</ThemedText>
          </View>
        ))}
      </View>
      <ThemedText type="caption">Detected from charges that repeat monthly. Already counted in safe-to-spend.</ThemedText>
    </Card>
  );
}

/** The way to the Plan tab on phones, where it isn't in the tab bar. */
function PlanCard() {
  return (
    <Card title="Plan ahead">
      <ThemedText type="small" themeColor="textSecondary">
        Your balance over the next 30 to 90 days, estimated from your monthly bills, deposits and tax due, and what your subscriptions cost a
        year.
      </ThemedText>
      <Button size="sm" icon="plan" label="Open Plan" onPress={() => router.navigate('/plan')} style={{ alignSelf: 'flex-start' }} />
    </Card>
  );
}

const styles = StyleSheet.create({
  column: { gap: Spacing.three },
  wideRow: { flexDirection: 'row', gap: Spacing.three, alignItems: 'flex-start' },
  breakdown: { gap: 6 },
  breakdownItem: { flexDirection: 'row', justifyContent: 'space-between', gap: Spacing.two },
  groupHeader: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  dot: { width: 10, height: 10, borderRadius: 5 },
  insight: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  insightActions: { flexDirection: 'row', gap: Spacing.two, marginTop: 6 },
  upcomingRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 6 },
});
