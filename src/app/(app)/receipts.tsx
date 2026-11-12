import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { CategoriesSheet, ImportSheet, LogPanel, LogSkeleton, SummaryPanel } from '@/components/receipt-log';
import { ThemedText } from '@/components/themed-text';
import { Button, ChipGroup, InlineError, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useReceiptLog } from '@/data/finance';

type View_ = 'log' | 'summary';

/**
 * The receipt log (receipt-log.ts): paper receipts tallied by year and category, for every user. Log is
 * Tracktable's quick entry; Summary has the totals by year and a CSV.
 */
export default function ReceiptsScreen() {
  const { entries, categories, error } = useReceiptLog();
  const [view, setView] = useState<View_>('log');
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [sheet, setSheet] = useState<'categories' | 'import' | null>(null);
  // A new key each time the categories sheet opens, so it starts from what's saved.
  const [sheetKey, setSheetKey] = useState(0);

  const yearStepper = (
    <View style={styles.stepper}>
      <Button size="sm" variant="ghost" icon="chevronLeft" accessibilityLabel="Previous year" onPress={() => setYear((y) => y - 1)} />
      <ThemedText type="heading" tabular style={styles.year} accessibilityLabel={`Logging into ${year}`}>
        {year}
      </ThemedText>
      <Button size="sm" variant="ghost" icon="chevronRight" accessibilityLabel="Next year" onPress={() => setYear((y) => y + 1)} />
    </View>
  );

  const actions = (
    <View style={styles.actions}>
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
    <Screen title="Receipts" subtitle="Paper receipts by year and category, for the totals at tax time." actions={actions}>
      <View style={styles.toolbar}>
        <ChipGroup<View_>
          options={[
            { value: 'log', label: 'Log' },
            { value: 'summary', label: 'Summary' },
          ]}
          value={view}
          onChange={setView}
        />
        {view === 'log' ? yearStepper : null}
      </View>
      <InlineError message={error} />
      {entries === null ? (
        error ? null : (
          <LogSkeleton />
        )
      ) : (
        <>
          {/* Log stays mounted, so a half-typed amount and the picked category survive a look at the summary. */}
          <View style={view === 'log' ? undefined : styles.hidden}>
            <LogPanel year={year} entries={entries} categories={categories} active={view === 'log' && sheet === null} />
          </View>
          {view === 'summary' ? <SummaryPanel entries={entries} categories={categories} /> : null}
          <CategoriesSheet
            key={sheetKey}
            visible={sheet === 'categories'}
            onClose={() => setSheet(null)}
            categories={categories}
            entries={entries}
          />
          <ImportSheet visible={sheet === 'import'} onClose={() => setSheet(null)} categories={categories} entries={entries} />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  toolbar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.two },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  year: { minWidth: 48, textAlign: 'center' },
  actions: { flexDirection: 'row', gap: Spacing.two },
  hidden: { display: 'none' },
});
