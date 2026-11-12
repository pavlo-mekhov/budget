import { router } from 'expo-router';
import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { saveCsv } from '@/components/save-csv';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, Divider, InlineError, Money } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { formatDay } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import type { TaxReserve } from '@/lib/tax-reserve';
import { MISSING_RECEIPT_OVER_CENTS, yearEndFileName } from '@/lib/year-end';

const money = (cents: number) => formatMoney(cents);

/**
 * What to keep aside for tax on all the businesses' money as of today (see taxReserve), whatever year the
 * tab shows: each GST/HST period and year of income tax and CPP not yet due, against the tax savings
 * account picked in Settings.
 */
export function TaxSetAsideCard({
  reserve,
  today,
  several,
  savingsName,
}: {
  reserve: TaxReserve;
  today: string;
  several: boolean;
  /** The tax savings account's name, when one is picked. */
  savingsName: string | null;
}) {
  const { savings } = reserve;
  const due = (date: string) => `due ${formatDay(date)}${date.slice(0, 4) === today.slice(0, 4) ? '' : `, ${date.slice(0, 4)}`}`;
  const lines = reserve.items.map((item) => {
    const name = `${item.period.label} ${item.kind === 'hst' ? 'GST/HST' : 'income tax and CPP'}${item.open ? ' so far' : ''}`;
    const net = item.netTaxCents ?? 0;
    const note =
      item.kind === 'income'
        ? `${reserve.percent}% of ${money(item.netIncomeCents ?? 0)} net business income${several ? ', all businesses' : ''}, ${due(item.dueDate)}`
        : net < 0
          ? `A ${money(-net)} refund: nothing to set aside`
          : `Net tax${item.open ? ` to ${formatDay(item.period.to)}` : ''}, ${due(item.dueDate)}`;
    return { key: `${item.kind}|${item.period.label}`, name, note, cents: item.cents };
  });
  const hst = reserve.items.some((i) => i.kind === 'hst');

  return (
    <Card title={several ? 'Tax set-aside, all businesses' : 'Tax set-aside'}>
      <View style={{ gap: 2 }}>
        <ThemedText type="label">Keep aside</ThemedText>
        <Money cents={reserve.totalCents} type="hero" />
        <ThemedText type="small" themeColor="textSecondary">
          As of today, {formatDay(today)}: everything not yet due, whatever year is shown above
        </ThemedText>
      </View>

      <View>
        {lines.map((l, i) => (
          <View key={l.key}>
            {i > 0 ? <Divider /> : null}
            <View style={styles.line}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <ThemedText type="small">{l.name}</ThemedText>
                <ThemedText type="caption">{l.note}</ThemedText>
              </View>
              <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
                {money(l.cents)}
              </ThemedText>
            </View>
          </View>
        ))}
        {savings && savingsName ? (
          <>
            <Divider />
            <View style={styles.line}>
              <ThemedText type="small" style={{ flex: 1, minWidth: 0 }} numberOfLines={1}>
                In {savingsName}
              </ThemedText>
              <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
                {money(savings.balanceCents)}
              </ThemedText>
            </View>
          </>
        ) : null}
      </View>

      {reserve.unconfirmed.count ? (
        <View style={styles.attention}>
          <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
            <ThemedText type="smallBold" tabular>
              Deposits not matched to an invoice: {reserve.unconfirmed.count}, {money(reserve.unconfirmed.cents)}
            </ThemedText>
            <ThemedText type="small">
              Left out above, as the invoices they likely pay already count. Confirm them on the Invoices screen: one that isn’t an invoice payment
              then counts as a sale, and adds to this.
            </ThemedText>
          </View>
          <Button size="sm" label="Open invoices" onPress={() => router.navigate('/invoices')} />
        </View>
      ) : null}

      {savings && savingsName ? (
        <View style={{ alignItems: 'flex-start' }}>
          <Badge
            status={savings.differenceCents < 0 ? 'warning' : 'good'}
            label={
              savings.differenceCents < 0
                ? `${money(-savings.differenceCents)} short`
                : savings.differenceCents > 0
                  ? `${money(savings.differenceCents)} more than needed`
                  : 'Exactly enough'
            }
          />
        </View>
      ) : (
        <View style={styles.attention}>
          <ThemedText type="small" style={{ flex: 1, minWidth: 180 }}>
            Pick the account you keep tax money in, and this shows whether it’s enough.
          </ThemedText>
          <Button size="sm" label="Open Settings" onPress={() => router.navigate('/settings')} />
        </View>
      )}

      <ThemedText type="caption">
        A rough reserve, not a tax calculation: a flat {reserve.percent}% of net business income (set it in Settings), before CCA. What you’ll
        really owe depends on your other income, your tax brackets and credits, CPP’s limits and RRSP deductions.{' '}
        Each amount counts until its due date and is taken as paid after it: payments to the CRA aren’t recorded yet, so one you make early
        still counts until then{hst ? ', and GST/HST instalments aren’t taken off' : ''}. Once you owe more than $3,000 a year, the CRA may ask for instalments.
      </ThemedText>
    </Card>
  );
}

/** The year-end pack for the accountant: one CSV, made when asked (yearEndCsv). Disabled while loading. */
export function YearEndPackCard({ year, today, quarterly, build }: { year: string; today: string; quarterly: boolean; build: (() => string) | null }) {
  const [error, setError] = useState<string | null>(null);
  const web = Platform.OS === 'web';

  async function download() {
    if (!build) return;
    setError(null);
    try {
      await saveCsv(yearEndFileName(year), build());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t make the pack.');
    }
  }

  return (
    <Card title="Year-end pack">
      <ThemedText type="small">
        One CSV file for your accountant: each business’s T2125 summary, the GST/HST return{quarterly ? ' and its quarters' : ''}, expenses over{' '}
        {money(MISSING_RECEIPT_OVER_CENTS)} with no receipt, the paper receipts you logged, the rows still to file or check, and every business transaction in {year}.
        {today.slice(0, 4) === year ? ` ${year} isn’t over, so it covers the year so far.` : ''}
      </ThemedText>
      <Button
        label={web ? 'Download year-end pack' : 'Share year-end pack'}
        icon="download"
        variant="primary"
        disabled={!build}
        onPress={download}
        style={{ alignSelf: 'flex-start' }}
      />
      <InlineError message={error} />
    </Card>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 10 },
  attention: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
});
