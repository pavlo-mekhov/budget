import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { CategoriesSheet, ImportSheet, LogPanel, LogSkeleton, SummaryPanel } from '@/components/receipt-log';
import { LedgerPanel, ReviewPanel, reviewQueue, ScanSkeleton, UploadSheet } from '@/components/receipt-scan';
import { ThemedText } from '@/components/themed-text';
import { Button, ChipGroup, InlineError, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useReceiptLog, useReceiptScans } from '@/data/finance';
import { asLogged, monthName, pairScans } from '@/lib/receipt-scan';

type View_ = 'log' | 'review' | 'ledger' | 'summary';

const NO_SCANS: never[] = [];

/**
 * Receipts: the log (receipt-log.ts) is the ledger. Log a receipt's total under its month and category; scan
 * receipts later and each is paired with what was logged (receipt-scan.ts) and confirmed in Review; Ledger has the
 * details, totals and the accountant's CSV and PDF; Summary the totals by year.
 */
export default function ReceiptsScreen() {
  const { entries, categories, error } = useReceiptLog();
  const { scans, canScan, error: scanError } = useReceiptScans();
  const [view, setView] = useState<View_>('log');
  const [period, setPeriod] = useState(() => ({ year: new Date().getFullYear(), month: new Date().getMonth() + 1 }));
  const [sheet, setSheet] = useState<'categories' | 'import' | 'scan' | null>(null);
  // A new key each time the categories sheet opens, so it starts from what's saved.
  const [sheetKey, setSheetKey] = useState(0);
  const [focusScan, setFocusScan] = useState<string | null>(null);
  // A logged receipt to pick for the focused scan (a suggestion from the ledger), or the confirmed one opened from it.
  const [focusEntry, setFocusEntry] = useState<string | null>(null);

  // A total put right off its subtotal and tax is taken as read when it's what was logged (asLogged).
  const allScans = useMemo(() => (scans && entries ? asLogged(scans, entries) : (scans ?? NO_SCANS)), [scans, entries]);
  // Not until the log is in: a confirmed scan whose receipt isn't in the log is back in review.
  const pairing = useMemo(() => pairScans(entries ?? [], entries ? allScans : NO_SCANS), [entries, allScans]);
  const toReview = useMemo(() => reviewQueue(entries ? allScans : NO_SCANS, pairing).length, [entries, allScans, pairing]);

  const step = (by: number) =>
    setPeriod(({ year, month }) => {
      const m = year * 12 + (month - 1) + by;
      return { year: Math.floor(m / 12), month: (m % 12) + 1 };
    });

  const monthStepper = (
    <View style={styles.stepper}>
      <Button size="sm" variant="ghost" icon="chevronLeft" accessibilityLabel="Previous month" onPress={() => step(-1)} />
      <ThemedText type="heading" tabular style={styles.period} accessibilityLabel={`Logging into ${monthName(period.month)} ${period.year}`}>
        {monthName(period.month).slice(0, 3)} {period.year}
      </ThemedText>
      <Button size="sm" variant="ghost" icon="chevronRight" accessibilityLabel="Next month" onPress={() => step(1)} />
    </View>
  );

  const actions = (
    <View style={styles.actions}>
      {canScan ? <Button size="sm" variant="primary" icon="add" label="Scan receipts" onPress={() => setSheet('scan')} /> : null}
      <Button
        size="sm"
        icon="category"
        label="Categories"
        onPress={() => {
          setSheetKey((k) => k + 1);
          setSheet('categories');
        }}
      />
      <Button size="sm" icon="import" label="Import" onPress={() => setSheet('import')} />
    </View>
  );

  return (
    <Screen title="Receipts" subtitle="Log each receipt’s total by month and category; scan them later to fill in the rest." actions={actions}>
      <View style={styles.toolbar}>
        <ChipGroup<View_>
          options={[
            { value: 'log', label: 'Log' },
            { value: 'review', label: toReview ? `Review (${toReview})` : 'Review' },
            { value: 'ledger', label: 'Ledger' },
            { value: 'summary', label: 'Summary' },
          ]}
          value={view}
          onChange={(v) => {
            setFocusScan(null);
            setFocusEntry(null);
            setView(v);
          }}
        />
        {view === 'log' ? monthStepper : null}
      </View>
      <InlineError message={error ?? (view !== 'log' && view !== 'summary' ? scanError : null)} />
      {entries === null ? (
        error ? null : (
          <LogSkeleton />
        )
      ) : (
        <>
          {/* Log stays mounted, so a half-typed amount and the picked category survive a look elsewhere. */}
          <View style={view === 'log' ? undefined : styles.hidden}>
            <LogPanel year={period.year} month={period.month} entries={entries} categories={categories} scans={allScans} active={view === 'log' && sheet === null} />
          </View>
          {view === 'review' ? (
            scans === null ? (
              <ScanSkeleton />
            ) : (
              <ReviewPanel entries={entries} categories={categories} scans={allScans} pairing={pairing} focus={focusScan} focusEntry={focusEntry} canScan={!!canScan} />
            )
          ) : null}
          {view === 'ledger' ? (
            <LedgerPanel
              entries={entries}
              categories={categories}
              scans={allScans}
              pairing={pairing}
              onOpenScan={(id, entryId) => {
                setFocusScan(id);
                setFocusEntry(entryId ?? null);
                setView('review');
              }}
            />
          ) : null}
          {view === 'summary' ? <SummaryPanel entries={entries} categories={categories} /> : null}
          <CategoriesSheet
            key={sheetKey}
            visible={sheet === 'categories'}
            onClose={() => setSheet(null)}
            categories={categories}
            entries={entries}
          />
          <ImportSheet visible={sheet === 'import'} onClose={() => setSheet(null)} categories={categories} entries={entries} />
          {canScan ? (
            <UploadSheet visible={sheet === 'scan'} onClose={() => setSheet(null)} categories={categories} year={period.year} month={period.month} scans={allScans} />
          ) : null}
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  toolbar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.two },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  period: { minWidth: 84, textAlign: 'center' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  hidden: { display: 'none' },
});
