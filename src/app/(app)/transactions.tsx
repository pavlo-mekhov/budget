import { router, useIsFocused, useLocalSearchParams, useNavigation } from 'expo-router';
import type { NavigationProp } from 'expo-router/react-navigation';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View, type TextInput } from 'react-native';

import { MonthSwitcher, TransactionEditor, TransactionRow } from '@/components/finance';
import { QuickCategorizeSheet } from '@/components/quick-categorize';
import { SharedReceiptBanner } from '@/components/shared-receipt';
import { ThemedText } from '@/components/themed-text';
import { TransfersReview } from '@/components/transfers';
import { Button, Card, ChipGroup, Divider, EmptyState, Loading, Screen, SkeletonRows, TextField } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useFinance, useTransactions } from '@/data/finance';
import { afterSheetsClose } from '@/hooks/use-back-to-close';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useShortcuts } from '@/hooks/use-shortcuts';
import { useTheme } from '@/hooks/use-theme';
import { isSplit, rowNeedsCategory } from '@/lib/splits';
import { formatDay, formatMonth, monthKey, monthRange, todayISO } from '@/lib/dates';
import { rowEditable } from '@/lib/members';
import { isMirror, rowCurrency } from '@/lib/mirrors';
import { formatMoney } from '@/lib/money';
import type { Transaction } from '@/lib/types';

type Filter = 'all' | 'uncategorized' | 'in' | 'out';

/** The links into this screen: a filter or month (the Overview), and from the command palette a search or a new row. */
type Params = { filter?: string; month?: string; q?: string; new?: string };

export default function TransactionsScreen() {
  const params = useLocalSearchParams<Params>();
  const navigation = useNavigation<NavigationProp<{ transactions: Params }>>();
  const theme = useTheme();
  const { isWide, isCompact } = useBreakpoint();
  const { accounts, accountsById, categoriesById, businesses, roleOf } = useFinance();
  const [month, setMonth] = useState(() => (params.month && /^\d{4}-\d{2}$/.test(params.month) ? params.month : monthKey(todayISO())));
  const [filter, setFilter] = useState<Filter>(params.filter === 'uncategorized' ? 'uncategorized' : 'all');
  const [selectedAccountFilter, setAccountFilter] = useState<string>('all');
  // Tabs stay mounted, so the filter can outlive its account (deleted on the Accounts tab).
  const accountFilter = accountsById.has(selectedAccountFilter) ? selectedAccountFilter : 'all';
  // Tabs mount when first shown, so a link can be what mounts this one: its search counts from the start.
  const [search, setSearch] = useState(params.q ?? '');
  const [editing, setEditing] = useState<Transaction | null>(null);
  const [creating, setCreating] = useState(false);
  // A link asked for a new row ("Add a transaction" in the palette): its sheet opens once the link is done.
  const [newAsked, setNewAsked] = useState(params.new === '1');
  // The quick categorize sheet, and the row it starts at. The key opens it afresh each time.
  const [quick, setQuick] = useState<{ startId: string | null; key: number } | null>(null);
  const searchRef = useRef<TextInput>(null);

  // Deep links from the Overview ("Categorize now") can arrive while this tab is
  // already mounted. Adjust state during render when the params change
  // (https://react.dev/learn/you-might-not-need-an-effect#adjusting-some-state-when-a-prop-changes).
  const paramsKey = `${params.filter}|${params.month}|${params.q}|${params.new}`;
  const [seenParams, setSeenParams] = useState(paramsKey);
  if (seenParams !== paramsKey) {
    setSeenParams(paramsKey);
    if (params.q !== undefined) {
      setSearch(params.q);
      setFilter('all');
      setAccountFilter('all');
    }
    if (params.new === '1') setNewAsked(true);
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
    if (params.filter || params.month || params.q !== undefined || params.new) {
      navigation.setParams({ filter: undefined, month: undefined, q: undefined, new: undefined });
      return;
    }
    if (!newAsked) return;
    // The params are cleared now. The sheet's history entry (useBackToClose) has to go on top of the router's
    // for this page: Expo Router pushes the page's entry, and replaces it for setParams (which would drop ours),
    // in a microtask after the navigation container's 'state' effect. That effect is a parent's, so it runs
    // after this one, and a timeout comes after both. Pushed before them, Back would leave the sheet open over
    // the page before. Not cleared on cleanup: the timeout's own setNewAsked runs this again.
    setTimeout(() => {
      setNewAsked(false);
      if (accounts.length) setCreating(true);
    }, 0);
  }, [params.filter, params.month, params.q, params.new, navigation, newAsked, accounts.length]);

  const range = useMemo(() => monthRange(month), [month]);
  const transactions = useTransactions(range);
  // Filtering and drawing a month's rows can take longer than a keystroke: the field updates at once, the list
  // catches up when React has time.
  const deferredSearch = useDeferredValue(search);
  // A row that needs a category opens quick categorize there; any other, or a split one (its parts are filed in
  // the full editor), the editor. So does one the user can't change (a business's shared with them as its
  // accountant, or one its owner filed to another of their businesses: rowEditable), which the editor only shows,
  // and a mirror (another member's purchase copied into a business), which only its payer files: the editor shows
  // it read-only, where quick categorize would offer a save the store refuses. Stable while the categories and
  // accounts are, so the memoized rows stay drawn.
  const edit = useCallback(
    (t: Transaction) => {
      if (!isSplit(t) && !isMirror(t) && rowEditable(t, accountsById, roleOf) && rowNeedsCategory(t, categoriesById, accountsById, businesses ?? []))
        setQuick((q) => ({ startId: t.id, key: (q?.key ?? 0) + 1 }));
      else setEditing(t);
    },
    [categoriesById, accountsById, businesses, roleOf]
  );

  const focused = useIsFocused();
  useShortcuts(
    {
      n: () => (accounts.length ? setCreating(true) : undefined),
      '/': () => searchRef.current?.focus(),
    },
    focused
  );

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
      if (rowCurrency(t, accountsById) !== 'CAD') continue;
      if (t.amountCents > 0) inCents += t.amountCents;
      else outCents += -t.amountCents;
    }
    return { inCents, outCents };
  }, [visible, accountsById]);

  const uncategorizedCount = useMemo(
    () => transactions?.filter((t) => rowNeedsCategory(t, categoriesById, accountsById, businesses ?? [])).length ?? 0,
    [transactions, categoriesById, accountsById, businesses]
  );
  // The rows quick categorize goes through: the ones shown that need a category, in the list's order, that the user
  // may change. A split one needs its parts filed, in the full editor; a mirror only its payer can file.
  const queue = useMemo(
    () =>
      visible.filter(
        (t) => !isSplit(t) && !isMirror(t) && rowEditable(t, accountsById, roleOf) && rowNeedsCategory(t, categoriesById, accountsById, businesses ?? [])
      ),
    [visible, categoriesById, accountsById, businesses, roleOf]
  );

  return (
    <Screen
      title="Transactions"
      actions={
        <>
          <Button label="Import" icon="import" onPress={() => router.navigate('/import')} />
          <Button label="Add" icon="add" variant="primary" onPress={() => setCreating(true)} disabled={accounts.length === 0} shortcut="n" />
        </>
      }>
      <View style={styles.toolbar}>
        <MonthSwitcher month={month} onChange={setMonth} />
        <TextField
          label="Search"
          inputRef={searchRef}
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
      {queue.length ? (
        <Button
          size="sm"
          variant="primary"
          icon="category"
          label={`Categorize ${queue.length} row${queue.length === 1 ? '' : 's'}`}
          onPress={() => setQuick((q) => ({ startId: null, key: (q?.key ?? 0) + 1 }))}
          style={{ alignSelf: 'flex-start' }}
        />
      ) : null}
      {accounts.length > 1 ? (
        <ChipGroup
          options={[{ value: 'all', label: 'All accounts' }, ...accounts.map((a) => ({ value: a.id, label: a.name }))]}
          value={accountFilter}
          onChange={setAccountFilter}
          scroll={isCompact}
        />
      ) : null}

      <SharedReceiptBanner onOpenRow={setEditing} />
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

      {quick ? (
        <QuickCategorizeSheet
          key={quick.key}
          visible
          onClose={() => setQuick(null)}
          queue={queue}
          startId={quick.startId}
          month={month}
          onEditRow={(t) => {
            setQuick(null);
            // Once the quick sheet's history entry is off, so the editor's goes where it was.
            afterSheetsClose(() => setEditing(t));
          }}
        />
      ) : null}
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
