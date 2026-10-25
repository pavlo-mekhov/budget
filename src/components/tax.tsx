import { router } from 'expo-router';
import { useState } from 'react';
import { Platform, Share, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, Divider, InlineError, Money } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { formatDay } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import type { TaxReserve } from '@/lib/tax-reserve';
import { MISSING_RECEIPT_OVER_CENTS, yearEndFileName } from '@/lib/year-end';

const money = (cents: number) => formatMoney(cents);

/**
 * What to keep aside for tax on all the businesses' money (see taxReserve): the GST/HST still to pay and a
 * flat share of net income for income tax and CPP, against the tax savings account picked in Settings.
 */
export function TaxSetAsideCard({
  reserve,
  year,
  today,
  several,
  quarterly,
  savingsName,
}: {
  reserve: TaxReserve;
  year: string;
  today: string;
  several: boolean;
  quarterly: boolean;
  /** The tax savings account's name, when one is picked. */
  savingsName: string | null;
}) {
  const { hst, savings } = reserve;
  const sofar = today.slice(0, 4) === year;
  const lines: { name: string; note: string; cents: number }[] = [
    ...(hst
      ? [
          {
            name: 'GST/HST owing',
            note:
              hst.netTaxCents < 0
                ? `A ${money(-hst.netTaxCents)} refund for ${hst.period.label}${sofar ? ' so far' : ''}: nothing to set aside`
                : `Net tax for ${hst.period.label}${sofar ? ` so far, to ${formatDay(hst.period.to)}` : ''}`,
            cents: hst.owingCents,
          },
        ]
      : []),
    {
      name: 'Income tax and CPP',
      note: `${reserve.percent}% of ${money(reserve.netIncomeCents)} net business income${several ? ', all businesses' : ''}`,
      cents: reserve.incomeTaxCents,
    },
  ];

  return (
    <Card title={several ? 'Tax set-aside, all businesses' : 'Tax set-aside'}>
      <View style={{ gap: 2 }}>
        <ThemedText type="label">Keep aside</ThemedText>
        <Money cents={reserve.totalCents} type="hero" />
        <ThemedText type="small" themeColor="textSecondary">
          {sofar ? `${year} so far` : year}
        </ThemedText>
      </View>

      <View>
        {lines.map((l, i) => (
          <View key={l.name}>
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
        {hst
          ? quarterly
            ? 'GST/HST for earlier quarters is taken as filed and paid. '
            : `Nothing is taken as paid toward ${year}’s GST/HST yet. `
          : ''}
        Once you owe more than $3,000 a year, the CRA may ask for instalments.
      </ThemedText>
    </Card>
  );
}

/**
 * Hands the pack to the user: on the web a CSV file download (a Blob through a link, as a browser saves
 * it), elsewhere the share sheet with the CSV as text, as React Native's Share has no file to attach.
 * A byte-order mark first, so Excel reads the file as UTF-8 (names with accents, curly quotes).
 */
async function saveCsv(fileName: string, csv: string) {
  if (Platform.OS === 'web') {
    const url = URL.createObjectURL(new Blob(['﻿', csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // The download has the data by now; a later revoke only frees it.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return;
  }
  await Share.share({ message: csv, title: fileName });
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
        {money(MISSING_RECEIPT_OVER_CENTS)} with no receipt, the rows still to file, and every business transaction in {year}.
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
