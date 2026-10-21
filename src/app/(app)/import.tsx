import * as DocumentPicker from 'expo-document-picker';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import type { NavigationProp } from 'expo-router/react-navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { AccountEditor, groupColor } from '@/components/finance';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, ChipGroup, Divider, InlineError, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { runningAccountJob, startAccountJob, useFinance } from '@/data/finance';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { applyMapping, buildTransactions, columnLabels, detectInvertAmounts, detectMapping, findRemappedRows, parseCsvText, remapLookupDates, type CsvMapping, type ParsedCsv } from '@/lib/csv';
import { detectDateFormat, formatDay, type DateFormat } from '@/lib/dates';
import { formatMoney } from '@/lib/money';

const MAX_BYTES = 5 * 1024 * 1024;

export default function ImportScreen() {
  const params = useLocalSearchParams<{ account?: string }>();
  const navigation = useNavigation<NavigationProp<{ import: { account?: string } }>>();
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const { accounts, accountsById, categoriesById, rules, store } = useFinance();
  const [selectedAccountId, setAccountId] = useState<string | null>(params.account ?? accounts[0]?.id ?? null);
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<CsvMapping | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  // pickFile reads the file after awaiting the picker, so its `importing` can be stale by then.
  const importingRef = useRef(false);
  const [result, setResult] = useState<{ added: number; skipped: number; remapped: number } | null>(null);

  // Tabs stay mounted, so the selection can outlive its account (deleted on the Accounts tab) or predate the accounts loading.
  const accountId = selectedAccountId && accountsById.has(selectedAccountId) ? selectedAccountId : (accounts[0]?.id ?? null);
  const account = accountId ? accountsById.get(accountId) : undefined;
  // When the account shown is deleted, its file and result mustn't carry over to the account shown instead.
  // Track the one shown, not the selection, which can be unset or stale while the first account shows.
  // The account shown is always listed (a new account shows only once it is), so one that's no longer listed was deleted.
  const [prevAccountId, setPrevAccountId] = useState(accountId);
  if (prevAccountId !== accountId) {
    setPrevAccountId(accountId);
    if (prevAccountId && !accountsById.has(prevAccountId)) reset();
  }

  // The chips, "New account" and the Accounts tab's "Import CSV" link all pick the account through here.
  function selectAccount(id: string, type = accountsById.get(id)?.type) {
    // Not mid-import: its result would then land on an account it didn't import into.
    if (importing) return;
    setAccountId(id);
    if (id === accountId) return;
    // An imported file is final: its IDs include the account, so importing it again elsewhere would duplicate it.
    if (result) reset();
    // Re-guess "Flip signs" for the new account, so a credit card's positive purchases get flipped.
    // The rest stays as the user set it (a date format they fixed, say).
    else if (parsed && mapping) setMapping({ ...mapping, invertAmounts: detectInvertAmounts(parsed, mapping, type) });
  }

  // "Import CSV" on an account row deep-links here; follow it even if this tab is already open.
  const [seenAccountParam, setSeenAccountParam] = useState(params.account);
  if (seenAccountParam !== params.account) {
    setSeenAccountParam(params.account);
    if (params.account && accountsById.has(params.account)) selectAccount(params.account);
  }
  // Clear it once read, so a repeat link to the same account (after picking another chip) still counts as a change.
  useEffect(() => {
    if (params.account) navigation.setParams({ account: undefined });
  }, [params.account, navigation]);

  async function pickFile() {
    setError(null);
    const res = await DocumentPicker.getDocumentAsync({
      type: ['text/csv', 'text/comma-separated-values', 'application/vnd.ms-excel', 'text/plain', '.csv'],
      // Without the copy Android returns a content:// URI, which fetch can't read (file:// works on iOS and Android).
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled) return;
    const asset = res.assets[0];
    if (asset.size && asset.size > MAX_BYTES) return setError('That file is over 5 MB. Export a shorter date range.');
    try {
      const text = asset.file ? await asset.file.text() : await (await fetch(asset.uri)).text();
      if (importingRef.current) return; // Import was tapped mid-read: leave the file it's importing on screen.
      const p = parseCsvText(text);
      if (p.rows.length === 0) return setError('That file is empty.');
      if (p.columnCount < 2) return setError('That doesn’t look like a CSV with transactions. Check the export format (CSV, not PDF or QFX).');
      // Only now: cancelling the picker (or a bad file) must not unlock the file that was just imported.
      setResult(null);
      setFileName(asset.name);
      setParsed(p);
      setMapping(detectMapping(p, account?.type));
    } catch (e) {
      setError(e instanceof Error ? `Couldn’t read the file: ${e.message}` : 'Couldn’t read the file.');
    }
  }

  function reset() {
    setFileName(null);
    setParsed(null);
    setMapping(null);
    setResult(null);
    setError(null);
  }

  const labels = useMemo(() => (parsed && mapping ? columnLabels(parsed, mapping.hasHeader) : []), [parsed, mapping]);
  const mapped = useMemo(() => (parsed && mapping ? applyMapping(parsed, mapping) : []), [parsed, mapping]);
  const validCategoryIds = useMemo(() => new Set(categoriesById.keys()), [categoriesById]);
  const ready = useMemo(
    () => (accountId ? buildTransactions(mapped, accountId, rules, validCategoryIds) : []),
    [mapped, accountId, rules, validCategoryIds]
  );
  const errors = mapped.filter((r) => r.error);
  const ambiguousDates = useMemo(() => {
    if (!parsed || !mapping) return false;
    const rows = mapping.hasHeader ? parsed.rows.slice(1) : parsed.rows;
    return detectDateFormat(rows.map((r) => r[mapping.dateColumn] ?? '')).ambiguous;
  }, [parsed, mapping]);

  // Locked once imported: IDs hash the signed amount, date and description, so a different mapping
  // gives every row a new ID. A new file (or "Import another file") starts over, and runImport then
  // skips rows that look imported before with other settings.
  const locked = !!result;
  // Mid-import too: runImport has taken its rows, and its result locks whatever is on screen when it ends.
  const frozen = locked || importing;
  const update = (patch: Partial<CsvMapping>) => {
    if (!frozen) setMapping((m) => (m ? { ...m, ...patch } : m));
  };

  async function runImport() {
    if (!ready.length || !accountId) return;
    if (runningAccountJob(accountId)) return setError('This account is being deleted, so nothing was imported.');
    const done = startAccountJob(accountId, 'import');
    importingRef.current = true;
    setImporting(true);
    setError(null);
    try {
      const remapped = findRemappedRows(ready, await store.getTransactionsOn(remapLookupDates(ready)));
      setResult({ ...(await store.addTransactions(ready.filter((t) => !remapped.has(t.id)))), remapped: remapped.size });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Import failed.');
    } finally {
      done();
      importingRef.current = false;
      setImporting(false);
    }
  }

  const columnOptions = labels.map((label, i) => {
    const sample = parsed?.rows[mapping?.hasHeader ? 1 : 0]?.[i] ?? '';
    const short = sample.length > 16 ? `${sample.slice(0, 16)}…` : sample;
    return { value: i, label: mapping?.hasHeader ? label : `${label}${short ? ` (${short})` : ''}` };
  });

  const dateRange = ready.length ? [ready.reduce((a, t) => (t.date < a ? t.date : a), ready[0].date), ready.reduce((a, t) => (t.date > a ? t.date : a), ready[0].date)] : null;

  return (
    <Screen title="Import transactions" subtitle="Bring in a CSV export from your bank or credit card.">
      <Card title="1. Which account is this for?">
        {accounts.length ? (
          <ChipGroup
            options={accounts.map((a) => ({ value: a.id, label: a.name }))}
            value={accountId}
            onChange={(id) => selectAccount(id)}
            disabled={importing}
          />
        ) : (
          <ThemedText themeColor="textSecondary">You need an account first.</ThemedText>
        )}
        <Button size="sm" variant="ghost" icon="add" label="New account" onPress={() => setCreatingAccount(true)} disabled={importing} style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }} />
      </Card>

      <Card title="2. Choose the CSV file">
        <ThemedText type="small" themeColor="textSecondary">
          In your online banking, open the account, look for “Download transactions” (or “Export”), and choose CSV. Overlapping
          date ranges are fine: transactions already imported are skipped. Importing again doesn’t change them, so check the
          preview before you import.
        </ThemedText>
        <View style={styles.fileRow}>
          <Button label={fileName ? 'Choose a different file' : 'Choose CSV file'} icon="import" variant={fileName ? 'secondary' : 'primary'} onPress={pickFile} disabled={!accountId || importing} />
          {fileName ? (
            <>
              <ThemedText type="smallBold" numberOfLines={1} style={{ flexShrink: 1 }}>
                {fileName}
              </ThemedText>
              <Button size="sm" variant="ghost" label="Clear" onPress={reset} disabled={importing} />
            </>
          ) : null}
        </View>
        <InlineError message={!parsed ? error : null} />
      </Card>

      {parsed && mapping ? (
        <Card title="3. Check the columns">
          <ThemedText type="small" themeColor="textSecondary">
            {locked ? 'Imported with these columns.' :'We guessed the layout. If the preview below looks wrong, adjust it here.'}
          </ThemedText>
          <ChipGroup
            multiple
            disabled={frozen}
            options={[
              { value: 'header', label: 'First row is a header' },
              { value: 'invert', label: 'Flip signs (purchases show as positive)' },
            ]}
            value={[mapping.hasHeader ? 'header' : null, mapping.invertAmounts ? 'invert' : null].filter(Boolean) as string[]}
            onChange={(v) => (v === 'header' ? update({ hasHeader: !mapping.hasHeader }) : update({ invertAmounts: !mapping.invertAmounts }))}
          />
          <ChipGroup label="Date" options={columnOptions} value={mapping.dateColumn} onChange={(i) => update({ dateColumn: i })} disabled={frozen} />
          <View style={{ gap: 6 }}>
            <ChipGroup<DateFormat>
              label="Date format"
              disabled={frozen}
              options={[
                { value: 'MDY', label: 'MM/DD/YYYY' },
                { value: 'DMY', label: 'DD/MM/YYYY' },
                { value: 'YMD', label: 'YYYY-MM-DD' },
              ]}
              value={mapping.dateFormat}
              onChange={(f) => update({ dateFormat: f })}
            />
            {ambiguousDates ? <Badge status="warning" label="Every date in this file works both ways — check the preview dates are right" /> : null}
          </View>
          <ChipGroup
            multiple
            label="Description (pick one or more)"
            disabled={frozen}
            options={columnOptions}
            value={mapping.descriptionColumns}
            onChange={(i) =>
              update({
                descriptionColumns: mapping.descriptionColumns.includes(i)
                  ? mapping.descriptionColumns.filter((c) => c !== i)
                  : [...mapping.descriptionColumns, i].sort((a, b) => a - b),
              })
            }
          />
          <ChipGroup
            label="Amounts are in"
            disabled={frozen}
            options={[
              { value: 'single', label: 'One column (+/−)' },
              { value: 'split', label: 'Separate debit & credit columns' },
            ]}
            value={mapping.amountMode}
            onChange={(mode) =>
              update(
                mode === 'single'
                  ? { amountMode: 'single', amountColumn: Math.max(mapping.amountColumn, 0) }
                  : { amountMode: 'split', debitColumn: Math.max(mapping.debitColumn, 0), creditColumn: Math.max(mapping.creditColumn, 0) }
              )
            }
          />
          {mapping.amountMode === 'single' ? (
            <ChipGroup label="Amount" options={columnOptions} value={mapping.amountColumn} onChange={(i) => update({ amountColumn: i })} disabled={frozen} />
          ) : (
            <>
              <ChipGroup label="Debit (money out)" options={columnOptions} value={mapping.debitColumn} onChange={(i) => update({ debitColumn: i })} disabled={frozen} />
              <ChipGroup label="Credit (money in)" options={columnOptions} value={mapping.creditColumn} onChange={(i) => update({ creditColumn: i })} disabled={frozen} />
            </>
          )}
        </Card>
      ) : null}

      {parsed && mapping ? (
        <Card title="4. Preview and import" padded>
          <ThemedText>
            <ThemedText style={{ fontWeight: 600 }}>{ready.length}</ThemedText> transaction{ready.length === 1 ? '' : 's'} ready
            {dateRange ? ` · ${formatDay(dateRange[0])} – ${formatDay(dateRange[1])}` : ''}
            {errors.length ? ` · ${errors.length} row${errors.length === 1 ? '' : 's'} skipped` : ''}
          </ThemedText>
          {errors.length ? (
            <View style={{ gap: 2 }}>
              {errors.slice(0, 3).map((e) => (
                <ThemedText key={e.rowIndex} type="small" themeColor="textSecondary">
                  Row {e.rowIndex + 1}: {e.error}
                </ThemedText>
              ))}
              {errors.length > 3 ? (
                <ThemedText type="small" themeColor="textMuted">
                  …and {errors.length - 3} more. Summary or balance lines at the end of a file are normal.
                </ThemedText>
              ) : null}
            </View>
          ) : null}

          <View style={[styles.preview, { borderColor: theme.border }]}>
            {ready.slice(0, 8).map((t, i) => {
              const category = t.categoryId ? categoriesById.get(t.categoryId) : undefined;
              return (
                <View key={t.id}>
                  {i > 0 ? <Divider /> : null}
                  <View style={[styles.previewRow, isCompact && { flexWrap: 'wrap' }]}>
                    <ThemedText type="small" themeColor="textSecondary" tabular style={{ width: 52 }}>
                      {formatDay(t.date)}
                    </ThemedText>
                    <ThemedText type="small" style={{ flex: 1, minWidth: 120 }} numberOfLines={1}>
                      {t.description}
                    </ThemedText>
                    <View style={styles.previewCategory}>
                      <View style={[styles.dot, { backgroundColor: category ? groupColor(theme, category.group) : theme.track }]} />
                      <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                        {category?.name ?? 'Uncategorized'}
                      </ThemedText>
                    </View>
                    <ThemedText type="small" tabular style={[{ minWidth: 80, textAlign: 'right', fontWeight: 600 }, t.amountCents > 0 && { color: theme.positive }]}>
                      {formatMoney(t.amountCents, { currency: account?.currency, signed: t.amountCents > 0 })}
                    </ThemedText>
                  </View>
                </View>
              );
            })}
          </View>
          {ready.length > 8 ? (
            <ThemedText type="caption">Showing 8 of {ready.length}.</ThemedText>
          ) : null}
          {!locked ? (
            <ThemedText type="small" themeColor="textSecondary">
              Money out should be negative, money in positive (green). If it’s backwards, use “Flip signs” above before you import: importing
              again later won’t fix it.
            </ThemedText>
          ) : null}

          <InlineError message={error} />
          {result ? (
            <>
              {result.remapped ? (
                <ThemedText type="small" themeColor="textSecondary">
                  {result.remapped === 1 ? '1 row looks' : `${result.remapped} rows look`} already imported with different column settings
                  (signs or description), so {result.remapped === 1 ? 'it was' : 'they were'} skipped, not added twice. If
                  that earlier import was wrong, delete its transactions (or the account on the Accounts tab, which deletes all of its
                  transactions), then import this file again.
                </ThemedText>
              ) : null}
              <View style={styles.result}>
                <Badge
                  status={result.remapped ? 'warning' : 'good'}
                  label={`Imported ${result.added}${result.skipped ? ` · ${result.skipped} already there` : ''}${result.remapped ? ` · ${result.remapped} skipped` : ''}`}
                />
                <Button label="See transactions" variant="primary" onPress={() => router.navigate('/transactions')} />
                <Button label="Import another file" onPress={reset} />
              </View>
            </>
          ) : (
            <Button
              label={`Import ${ready.length} transaction${ready.length === 1 ? '' : 's'}`}
              variant="primary"
              icon="check"
              onPress={runImport}
              loading={importing}
              disabled={!ready.length || !accountId}
              style={{ alignSelf: isCompact ? 'stretch' : 'flex-start' }}
            />
          )}
        </Card>
      ) : null}

      <AccountEditor visible={creatingAccount} account={null} onClose={() => setCreatingAccount(false)} onSaved={(id, type) => selectAccount(id, type)} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  fileRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  preview: { borderWidth: 1, borderRadius: 10, overflow: 'hidden' },
  previewRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: 12, paddingVertical: 8 },
  previewCategory: { flexDirection: 'row', alignItems: 'center', gap: 6, width: 160 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  result: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
});
