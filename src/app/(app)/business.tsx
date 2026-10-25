import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Button, Card, ChipGroup, Divider, EmptyState, Grid, InlineError, Money, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useFinance, useTransactions } from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';
import { toBusinessCategories } from '@/lib/business';
import { summarizeBusiness } from '@/lib/business-summary';
import { formatMonth, todayISO } from '@/lib/dates';
import { formatMoney } from '@/lib/money';

/**
 * A business's year on the lines of the CRA's T2125: revenue, expenses, net income, cash basis. Only for
 * someone who added a business in Settings.
 */
export default function BusinessScreen() {
  const theme = useTheme();
  const { accountsById, categories, profile, store } = useFinance();
  const businesses = useMemo(() => profile?.businesses ?? [], [profile]);
  const [selected, setSelected] = useState<string | null>(null);
  const business = businesses.find((b) => b.id === selected) ?? businesses[0];
  const thisYear = todayISO().slice(0, 4);
  const [year, setYear] = useState(thisYear);
  const range = useMemo(() => ({ from: `${year}-01-01`, to: `${year}-12-31` }), [year]);
  const transactions = useTransactions(range);
  const [refiling, setRefiling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const summary = useMemo(
    () => (business && transactions ? summarizeBusiness(transactions, categories, accountsById, businesses, business.id, year) : null),
    [business, transactions, categories, accountsById, businesses, year]
  );

  if (!business) {
    return (
      <Screen title="Business">
        <Card>
          <EmptyState
            icon="business"
            title="No business yet"
            body="If you’re a sole proprietor, add your business in Settings, then mark its accounts as the business’s. Its money is then kept apart and filed on the lines of the T2125."
            action={<Button label="Open Settings" variant="primary" onPress={() => router.navigate('/settings')} />}
          />
        </Card>
      </Screen>
    );
  }

  async function refile() {
    if (!summary) return;
    setRefiling(true);
    setError(null);
    try {
      const mapped = toBusinessCategories(summary.onPersonalCategories, categories);
      await Promise.all(mapped.map((t) => store.updateTransaction(t.id, { categoryId: t.categoryId })));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t re-file them.');
    } finally {
      setRefiling(false);
    }
  }

  const money = (cents: number) => formatMoney(cents);

  return (
    <Screen title="Business" subtitle={`${business.name}${business.gstRegistered ? ' · GST/HST registered' : ''}`}>
      {businesses.length > 1 ? (
        <ChipGroup options={businesses.map((b) => ({ value: b.id, label: b.name }))} value={business.id} onChange={setSelected} />
      ) : null}
      <View style={styles.year}>
        <Button icon="chevronLeft" size="sm" onPress={() => setYear(String(Number(year) - 1))} accessibilityLabel="Previous year" />
        <ThemedText type="heading" accessibilityLiveRegion="polite">
          {year}
        </ThemedText>
        <Button icon="chevronRight" size="sm" onPress={() => setYear(String(Number(year) + 1))} disabled={year >= thisYear} accessibilityLabel="Next year" />
      </View>

      {!summary ? (
        <ThemedText themeColor="textSecondary">Loading…</ThemedText>
      ) : (
        <>
          <Grid columns={3} minItemWidth={160}>
            <Card>
              <ThemedText type="label">Revenue</ThemedText>
              <Money cents={summary.revenueCents} type="hero" />
            </Card>
            <Card>
              <ThemedText type="label">Expenses</ThemedText>
              <Money cents={summary.deductibleCents} type="hero" />
              {summary.deductibleCents !== summary.expensesCents ? (
                <ThemedText type="caption">{money(summary.expensesCents)} paid; meals count at 50%</ThemedText>
              ) : null}
            </Card>
            <Card>
              <ThemedText type="label">Net income</ThemedText>
              <ThemedText type="hero" tabular style={summary.netIncomeCents < 0 ? { color: theme.criticalText } : undefined}>
                {money(summary.netIncomeCents)}
              </ThemedText>
            </Card>
          </Grid>
          <ThemedText type="small" themeColor="textSecondary">
            Cash basis: money counted on the day it moved. Amounts include any GST/HST collected or paid. Check the T2125 lines with your
            accountant before you file.
          </ThemedText>

          {summary.uncategorized.count || summary.onPersonalCategories.length ? (
            <Card title="Needs your attention">
              {summary.uncategorized.count ? (
                <View style={styles.attention}>
                  <ThemedText type="small" style={{ flex: 1 }}>
                    {summary.uncategorized.count} transaction{summary.uncategorized.count === 1 ? '' : 's'} with no category ({money(summary.uncategorized.inCents)}{' '}
                    in, {money(summary.uncategorized.outCents)} out) aren’t counted above.
                  </ThemedText>
                  <Button size="sm" label="Categorize" onPress={() => router.navigate({ pathname: '/transactions', params: { filter: 'uncategorized' } })} />
                </View>
              ) : null}
              {summary.onPersonalCategories.length ? (
                <View style={styles.attention}>
                  <ThemedText type="small" style={{ flex: 1 }}>
                    {summary.onPersonalCategories.length} of the business’s transaction{summary.onPersonalCategories.length === 1 ? ' is' : 's are'} on personal
                    categories, from before its account was the business’s. Re-filing moves them to the matching T2125 line, or leaves them to
                    categorize.
                  </ThemedText>
                  <Button size="sm" variant="primary" label="Re-file" loading={refiling} onPress={refile} />
                </View>
              ) : null}
              <InlineError message={error} />
            </Card>
          ) : null}

          <Card title="T2125 lines" padded={false}>
            {summary.lines.length === 0 ? (
              <ThemedText themeColor="textSecondary" style={{ padding: Spacing.three }}>
                Nothing filed for {year} yet.
              </ThemedText>
            ) : (
              summary.lines.map((l, i) => (
                <View key={l.line}>
                  {i > 0 ? <Divider /> : null}
                  <View style={styles.line}>
                    <ThemedText type="small" themeColor="textSecondary" tabular style={{ width: 40 }}>
                      {l.line}
                    </ThemedText>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <ThemedText type="small" numberOfLines={2}>
                        {l.names.join(', ')}
                      </ThemedText>
                      <ThemedText type="caption">
                        {l.kind === 'income' ? 'Income' : l.kind === 'capital' ? 'Capital cost: claimed as CCA, not deducted' : 'Expense'} · {l.count}{' '}
                        transaction{l.count === 1 ? '' : 's'}
                        {l.deductibleCents !== l.amountCents ? ` · ${money(l.amountCents)} paid` : ''}
                      </ThemedText>
                    </View>
                    <ThemedText type="small" tabular style={[{ fontWeight: 600 }, l.kind === 'income' && { color: theme.positive }]}>
                      {money(l.deductibleCents)}
                    </ThemedText>
                  </View>
                </View>
              ))
            )}
          </Card>

          <Grid columns={2} minItemWidth={160}>
            <Card>
              <ThemedText type="label">You put in</ThemedText>
              <Money cents={summary.contributionsCents} />
              <ThemedText type="caption">Your money lent to the business: not income.</ThemedText>
            </Card>
            <Card>
              <ThemedText type="label">You took out</ThemedText>
              <Money cents={summary.drawsCents} />
              <ThemedText type="caption">Draws: not an expense. Tax is on net income.</ThemedText>
            </Card>
          </Grid>

          {summary.months.length ? (
            <Card title="By month" padded={false}>
              {summary.months.map((m, i) => (
                <View key={m.month}>
                  {i > 0 ? <Divider /> : null}
                  <View style={styles.line}>
                    <ThemedText type="small" style={{ flex: 1 }}>
                      {formatMonth(m.month)}
                    </ThemedText>
                    <ThemedText type="small" tabular style={{ color: theme.positive }}>
                      {money(m.revenueCents)}
                    </ThemedText>
                    <ThemedText type="small" tabular themeColor="textSecondary">
                      −{money(m.deductibleCents)}
                    </ThemedText>
                    <ThemedText type="small" tabular style={{ fontWeight: 600, minWidth: 88, textAlign: 'right' }}>
                      {money(m.revenueCents - m.deductibleCents)}
                    </ThemedText>
                  </View>
                </View>
              ))}
            </Card>
          ) : null}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  year: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  attention: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: 10 },
});
