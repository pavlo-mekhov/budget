import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import type { NavigationProp } from 'expo-router/react-navigation';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { MonthSwitcher, TransactionEditor, TransactionRow } from '@/components/finance';
import { ThemedText } from '@/components/themed-text';
import { TransfersReview } from '@/components/transfers';
import { Button, Card, ChipGroup, Divider, EmptyState, Loading, Screen, SkeletonRows, TextField } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useFinance, useTransactions } from '@/data/finance';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { rowNeedsCategory } from '@/lib/splits';
import { formatDay, formatMonth, monthKey, monthRange, todayISO } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import type { Transaction } from '@/lib/types';

type Filter = 'all' | 'uncategorized' | 'in' | 'out';

export default function TransactionsScreen() {
  const params = useLocalSearchParams<{ filter?: string; month?: string }>();
  const navigation = useNavigation<NavigationProp<{ transactions: { filter?: string; month?: string } }>>();
  const theme = useTheme();
  const { isWide, isCompact } = useBreakpoint();
  const { accounts, accountsById, categoriesById, profile } = useFinance();
  const businesses = profile?.businesses;
  const [month, setMonth] = useState(() => (params.month && /^\d{4}-\d{2}$/.test(params.month) ? params.month : monthKey(todayISO())));
  const [filter, setFilter] = useState<Filter>(params.filter === 'uncategorized' ? 'uncategorized' : 'all');
  const [selectedAccountFilter, setAccountFilter] = useState<string>('all');
  // Tabs stay mounted, so the filter can outlive its account (deleted on the Accounts tab).
  const accountFilter = accountsById.has(selectedAccountFilter) ? selectedAccountFilter : 'all';
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<Transaction | null>(null);
  const [creating, setCreating] = useState(false);

  // Deep links from the Overview ("Categorize now") can arrive while this tab is
  // already mounted. Adjust state during render when the params change
  // (https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes).
  const [seenParams, setSeenParams] = useState(`${params.filter}|${params.month}`);
  if (seenParams !== `${params.filter}|${params.month}`) {
    setSeenParams(`${params.filter}|${params.month}`);
    if (params.filter === 'uncategorized') {
      setFilter('uncategorized');
      // The Overview counted these across every account, so an account filter or search left from an
      // earlier visit could hide them all and leave "Everything is categorized" on screen.
      setAccountFilter('all');
      setSearch('');
    }
    if (params.month && /^\d{4}-\d{2}$/.test(params.month)) setMonth(params.month);
  }
  // Clear them once read, so repeating the same link after changing the filter or month still counts as a change.
  useEffect(() => {
    if (params.filter || params.month) navigation.setParams({ filter: undefined, month: undefined });
  }, [params.filter, params.month, navigation]);

  const range = useMemo(() => monthRange(month), [month]);
  const transactions = useTransactions(range);
  // Filtering and drawing a month's rows can take longer than a keystroke: the field updates at once, the list
  // catches up when React has time.
  const deferredSearch = useDeferredValue(search);
  const edit = useCallback((t: Transaction) => setEditing(t), []);

  const visible = useMemo(() => {
    if (!transactions) return [];
    const q = deferredSearch.trim().toLowerCase();
    return transactions.filter((t) => {
      if (accountFilter !== 'all' && t.accountId !== accountFilter) return false;
      if (filter === 'uncategorized' && !rowNeedsCategory(t, categoriesById, accountsById, businesses ?? [])) return false;
      if (filter === 'in' && t.amountCents <= 0) return false;
      if (filter === 'out' && t.amountCents >= 0) return false;
      if (q) {
        const category = t.categoryId ? categoriesById.get(t.categoryId)?.name ?? '' : '';
        const hay = `${t.description} ${t.notes} ${category} ${(t.amountCents / 100).toFixed(2)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [transactions, deferredSearch, accountFilter, filter, categoriesById, accountsById, businesses]);

  const byDate = useMemo(() => {
    const groups: { date: string; items: Transaction[] }[] = [];
    for (const t of visible) {
      const last = groups[groups.length - 1];
      if (last?.date === t.date) last.items.push(t);
      else groups.push({ date: t.date, items: [t] });
    }
    return groups;
  }, [visible]);

  // Totals only make sense in one currency; USD accounts are shown but not summed with CAD.
  const totals = useMemo(() => {
    let inCents = 0;
    let outCents = 0;
    for (const t of visible) {
      if ((accountsById.get(t.accountId)?.currency ?? 'CAD') !== 'CAD') continue;
      if (t.amountCents > 0) inCents += t.amountCents;
      else outCents += -t.amountCents;
    }
    return { inCents, outCents };
  }, [visible, accountsById]);

  const uncategorizedCount = useMemo(
    () => transactions?.filter((t) => rowNeedsCategory(t, categoriesById, accountsById, businesses ?? [])).length ?? 0,
    [transactions, categoriesById, accountsById, businesses]
  );

  return (
    <Screen
      title="Transactions"
      actions={
        <>
          <Button label="Import" icon="import" onPress={() => router.navigate('/import')} />
          <Button label="Add" icon="add" variant="primary" onPress={() => setCreating(true)} disabled={accounts.length === 0} />
        </>
      }>
      <View style={styles.toolbar}>
        <MonthSwitcher month={month} onChange={setMonth} />
        <TextField
          label="Search"
          value={search}
          onChangeText={setSearch}
          placeholder="Merchant, category, amount…"
          style={styles.search}
        />
      </View>
      <ChipGroup
        options={[
          { value: 'all', label: 'All' },
          { value: 'uncategorized', label: `Needs a category${uncategorizedCount ? ` (${uncategorizedCount})` : ''}` },
          { value: 'out', label: 'Money out' },
          { value: 'in', label: 'Money in' },
        ]}
        value={filter}
        onChange={setFilter}
        scroll={isCompact}
      />
      {accounts.length > 1 ? (
        <ChipGroup
          options={[{ value: 'all', label: 'All accounts' }, ...accounts.map((a) => ({ value: a.id, label: a.name }))]}
          value={accountFilter}
          onChange={setAccountFilter}
          scroll={isCompact}
        />
      ) : null}

      <TransfersReview range={range} />

      <View style={styles.totals}>
        <ThemedText type="small" themeColor="textSecondary" tabular>
          {visible.length} transaction{visible.length === 1 ? '' : 's'}
        </ThemedText>
        <ThemedText type="small" tabular style={{ color: theme.positive }}>
          In {formatMoney(totals.inCents)}
        </ThemedText>
        <ThemedText type="small" tabular>
          Out {formatMoney(totals.outCents)}
        </ThemedText>
      </View>

      <Card padded={false}>
        {transactions === null ? (
          <Loading label="Loading transactions">
            <SkeletonRows count={8} />
          </Loading>
        ) : visible.length === 0 ? (
          <EmptyState
            icon={filter === 'uncategorized' ? 'good' : 'transactions'}
            title={
              filter === 'uncategorized'
                ? 'Everything is categorized'
                : transactions.length === 0
                  ? `Nothing in ${formatMonth(month)} yet`
                  : 'No matches'
            }
            body={
              transactions.length === 0
                ? 'Import a CSV from your bank, or add a transaction by hand.'
                : 'Try a different search or filter.'
            }
            action={
              transactions.length === 0 ? (
                <Button label="Import a CSV" icon="import" variant="primary" onPress={() => router.navigate('/import')} />
              ) : undefined
            }
          />
        ) : isWide ? (
          <View>
            <View style={[styles.tableHead, { borderBottomColor: theme.border }]}>
              {['Date', 'Description', 'Category', 'Account'].map((h, i) => (
                <ThemedText key={h} type="label" style={[styles.head, i === 0 && { width: 64, flex: 0 }, i === 1 && { flex: 3 }, i === 2 && { flex: 2 }, i === 3 && { flex: 1.5 }]}>
                  {h}
                </ThemedText>
              ))}
              <ThemedText type="label" style={{ minWidth: 96, textAlign: 'right' }}>
                Amount
              </ThemedText>
            </View>
            {visible.map((t, i) => (
              <ListRow key={t.id} transaction={t} onEdit={edit} divider={i > 0} showDate />
            ))}
          </View>
        ) : (
          byDate.map((g) => (
            <View key={g.date}>
              <View style={[styles.dateHeader, { backgroundColor: theme.backgroundElement }]}>
                <ThemedText type="label">{formatDay(g.date, true)}</ThemedText>
              </View>
              {g.items.map((t, i) => (
                <ListRow key={t.id} transaction={t} onEdit={edit} divider={i > 0} dividerInset />
              ))}
            </View>
          ))
        )}
      </Card>

      <TransactionEditor
        visible={creating || editing !== null}
        transaction={editing}
        siblings={transactions ?? []}
        defaultAccountId={accountFilter !== 'all' ? accountFilter : undefined}
        onClose={() => {
          setEditing(null);
          setCreating(false);
        }}
      />
    </Screen>
  );
}

/**
 * One row of the list. Memoized, with the editor opened by a callback that never changes, so a search or filter
 * redraws only the rows that come and go, not every row on screen.
 */
const ListRow = memo(function ListRow({
  transaction,
  onEdit,
  divider,
  dividerInset,
  showDate,
}: {
  transaction: Transaction;
  onEdit: (t: Transaction) => void;
  divider: boolean;
  dividerInset?: boolean;
  showDate?: boolean;
}) {
  return (
    <View>
      {divider ? <Divider inset={dividerInset ? Spacing.three : undefined} /> : null}
      <TransactionRow transaction={transaction} onPress={() => onEdit(transaction)} showDate={showDate} />
    </View>
  );
});

const styles = StyleSheet.create({
  toolbar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: Spacing.three },
  search: { flexGrow: 1, flexBasis: 260, maxWidth: 420 },
  totals: { flexDirection: 'row', gap: Spacing.three, flexWrap: 'wrap' },
  tableHead: {
    flexDirection: 'row',
    gap: Spacing.three,
    paddingHorizontal: Spacing.three,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  head: { flex: 1 },
  dateHeader: { paddingHorizontal: Spacing.three, paddingVertical: 6 },
});
