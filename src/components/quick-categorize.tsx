import { useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View, type TextInput } from 'react-native';

import { Radius, Spacing } from '@/constants/theme';
import { useFinance, useOwnNames, useRulesOf, useTransactions } from '@/data/finance';
import { undoRule } from '@/data/rule-actions';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { businessOf, categoryGroupsFor, ruleId, rowsToRefile, ruleSide } from '@/lib/business';
import { normalizePattern, rulePatternFor } from '@/lib/categorize';
import { formatDay, monthsRange } from '@/lib/dates';
import { GROUP_LABELS } from '@/lib/defaults';
import { filingBusiness, learnsRules, moneyHolder, namesFor, sameMoneyRows } from '@/lib/members';
import { formatMoney } from '@/lib/money';
import { filterCategories, nextRow, suggestCategories } from '@/lib/quick-categorize';
import type { Rule, RuleSide, Transaction } from '@/lib/types';

import { groupColor } from './finance';
import { ThemedText } from './themed-text';
import { Button, ChipGroup, InlineError, Sheet, TextField } from './ui';

interface Filed {
  row: Transaction;
  categoryId: string;
  /** The rule learned with it, to take back too; `businessId`: the space it was saved in (filingBusiness). */
  rule: { pattern: string; side: RuleSide; replaced: Rule | undefined; refiled: { id: string; categoryId: string | null }[]; businessId: string | null } | null;
}

/**
 * Categorize a backlog one row at a time: the category comes first, the likely ones on top, a filter for the
 * rest. A tap files the row and moves on to the next that needs a category, with Undo for the last one. The rows
 * are `queue`'s, in its order, starting at `startId`; one filed elsewhere meanwhile is passed over.
 * Keyed by the caller, so it opens afresh.
 */
export function QuickCategorizeSheet({
  visible,
  onClose,
  queue,
  startId,
  month,
  onEditRow,
}: {
  visible: boolean;
  onClose: () => void;
  queue: Transaction[];
  startId: string | null;
  /** The month shown (YYYY-MM): the half year up to it is read for how each merchant was filed before. */
  month: string;
  /** Opens the full editor for this row (amount, date, split…). */
  onEditRow: (row: Transaction) => void;
}) {
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const { store, categoriesOf, categoriesById, accountsById, businesses, roleOf } = useFinance();
  const rulesOf = useRulesOf();
  const ownNames = useOwnNames();
  // Read here, not by the screen: the sheet is mounted only while open, so the half-year listener is too.
  // Until it arrives, suggestions come from the rules alone.
  const history = useTransactions(useMemo(() => monthsRange(month, 6), [month]));
  // The order rows were in when the sheet opened, so filing one doesn't reshuffle the rest.
  const [order] = useState(() => queue.map((t) => t.id));
  const [handled, setHandled] = useState<ReadonlySet<string>>(new Set());
  const [from, setFrom] = useState(() => Math.max(0, startId ? order.indexOf(startId) : 0));
  const [query, setQuery] = useState('');
  const [remember, setRemember] = useState(true);
  const [last, setLast] = useState<Filed | null>(null);
  const [error, setError] = useState<string | null>(null);
  const filterRef = useRef<TextInput>(null);

  const byId = useMemo(() => new Map(queue.map((t) => [t.id, t])), [queue]);
  const waiting = useMemo(() => new Set(byId.keys()), [byId]);
  const currentId = nextRow(order, from, waiting, handled);
  const row = currentId ? byId.get(currentId) : undefined;
  const left = order.filter((id) => waiting.has(id) && !handled.has(id)).length;

  const owner = row ? businessOf(row, accountsById, businesses) : null;
  const groups = categoryGroupsFor(owner);
  // The categories and rules of the person whose money it is (filingBusiness), and how that person's own rows were
  // filed: a bookkeeper's own and the business's they keep the books of never suggest for each other.
  const filing = row ? filingBusiness(owner, accountsById.get(row.accountId), roleOf) : null;
  // No rule from a business owner's own money on its account, where the user keeps the books (learnsRules).
  const learns = row ? learnsRules(owner, accountsById.get(row.accountId), roleOf) : false;
  const rules = useMemo(() => rulesOf(filing), [rulesOf, filing]);
  const allowed = useMemo(() => categoriesOf(filing).filter((c) => groups.includes(c.group)), [categoriesOf, filing, groups]);
  const sameMoney = useMemo(() => {
    if (!row || !history) return [];
    const holder = moneyHolder(accountsById.get(row.accountId), roleOf);
    return history.filter((t) => moneyHolder(accountsById.get(t.accountId), roleOf) === holder);
  }, [row, history, accountsById, roleOf]);
  // On a business's account shared with the user, the owner's names are the ones whose e-Transfers are transfers.
  const suggested = useMemo(
    () => (row ? suggestCategories(row, allowed, rules, sameMoney, namesFor(accountsById.get(row.accountId), businesses, ownNames)) : []),
    [row, allowed, rules, sameMoney, ownNames, accountsById, businesses]
  );
  const shown = filterCategories(allowed, query);
  const pattern = row ? normalizePattern(rulePatternFor(row.description)) : '';
  const canRemember = pattern.length >= 3 && learns;

  async function file(categoryId: string) {
    if (!row) return;
    setError(null);
    try {
      await store.updateTransaction(row.id, { categoryId });
      let rule: Filed['rule'] = null;
      if (remember && canRemember) {
        // As the full editor does: a rule for the merchant (with a business's money, in its space), and the rows
        // like it on screen filed with it: only the same person's money (sameMoneyRows).
        const side = ruleSide(categoryId, categoriesById);
        const replaced = rules.find((r) => r.id === ruleId(pattern, side));
        const candidates = sameMoneyRows(queue, accountsById.get(row.accountId), accountsById, roleOf);
        const refiled = rowsToRefile(candidates, { id: row.id, categoryId: null }, pattern, owner, accountsById, businesses).map((t) => ({
          id: t.id,
          categoryId: t.categoryId,
        }));
        await store.saveRule(pattern, categoryId, side, filing);
        if (refiled.length) await store.recategorize(refiled.map((t) => t.id), categoryId);
        rule = { pattern, side, replaced, refiled, businessId: filing };
      }
      setLast({ row, categoryId, rule });
      setHandled((h) => new Set([...h, row.id]));
      setFrom(order.indexOf(row.id) + 1);
      setQuery('');
      if (Platform.OS === 'web' && !isCompact) filterRef.current?.focus();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  function skip() {
    if (!row) return;
    setHandled((h) => new Set([...h, row.id]));
    setFrom(order.indexOf(row.id) + 1);
    setQuery('');
  }

  async function undoLast() {
    if (!last) return;
    const { row: was, rule } = last;
    setLast(null);
    setError(null);
    try {
      await store.updateTransaction(was.id, { categoryId: was.categoryId });
      if (rule) await undoRule(store, rule.pattern, rule.side, rule.replaced, rule.refiled, rule.businessId);
      // Back to that row.
      setHandled((h) => new Set([...h].filter((id) => id !== was.id && !rule?.refiled.some((r) => r.id === id))));
      setFrom(order.indexOf(was.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That couldn’t be undone.');
    }
  }

  const pickFirst = () => {
    const first = query ? shown[0]?.id : suggested[0];
    if (first) void file(first);
  };

  const notice = last ? (
    <View style={styles.notice} accessibilityLiveRegion="polite">
      <ThemedText type="small" style={{ flex: 1, minWidth: 160 }} numberOfLines={2}>
        Filed {last.row.description} as {categoriesById.get(last.categoryId)?.name}
        {last.rule?.refiled.length ? `, and ${last.rule.refiled.length} more like it` : ''}
      </ThemedText>
      <Button size="sm" variant="ghost" icon="undo" label="Undo" onPress={undoLast} />
    </View>
  ) : null;

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title={row ? `Categorize · ${left} left` : 'Categorize'}
      footer={
        row ? (
          <>
            <Button label="More options" variant="ghost" onPress={() => onEditRow(row)} style={{ marginRight: 'auto' }} />
            <Button label="Skip" onPress={skip} />
            <Button label="Done" onPress={onClose} />
          </>
        ) : (
          <Button label="Done" variant="primary" onPress={onClose} />
        )
      }>
      {notice}
      {!row ? (
        <ThemedText themeColor="textSecondary">
          {handled.size ? 'That’s all of them. Rows you skipped still need a category.' : 'Nothing here needs a category.'}
        </ThemedText>
      ) : (
        <>
          <View style={[styles.rowCard, { backgroundColor: theme.backgroundElement }]}>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <ThemedText type="heading" numberOfLines={2}>
                {row.description}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                {formatDay(row.date, true)} · {accountsById.get(row.accountId)?.name ?? 'Deleted account'}
              </ThemedText>
            </View>
            <ThemedText type="heading" tabular style={row.amountCents > 0 ? { color: theme.positive } : undefined}>
              {formatMoney(row.amountCents, { currency: accountsById.get(row.accountId)?.currency, signed: row.amountCents > 0 })}
            </ThemedText>
          </View>
          <TextField
            label="Find a category"
            inputRef={filterRef}
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={pickFirst}
            // Enter keeps focus here for the next row. React Native Web reads only blurOnSubmit, native only submitBehavior.
            submitBehavior="submit"
            blurOnSubmit={false}
            placeholder="Type to filter, Enter picks the first"
            autoFocus={Platform.OS === 'web' && !isCompact}
            autoCorrect={false}
          />
          {!query && suggested.length ? (
            <ChipGroup
              label="Suggested"
              options={suggested.map((id) => ({ value: id, label: categoriesById.get(id)?.name ?? id, color: groupColor(theme, categoriesById.get(id)?.group) }))}
              value={null}
              onChange={(id) => void file(id)}
            />
          ) : null}
          {groups.map((g) => {
            const options = shown.filter((c) => c.group === g).map((c) => ({ value: c.id, label: c.name, color: groupColor(theme, g) }));
            if (!options.length) return null;
            return <ChipGroup key={g} label={GROUP_LABELS[g]} options={options} value={null} onChange={(id) => void file(id)} />;
          })}
          {query && shown.length === 0 ? <ThemedText themeColor="textSecondary">No category matches “{query}”.</ThemedText> : null}
          {canRemember ? (
            <ChipGroup
              multiple
              options={[{ value: 'remember', label: `Remember for ${pattern}` }]}
              value={remember ? ['remember'] : []}
              onChange={() => setRemember((r) => !r)}
            />
          ) : null}
        </>
      )}
      <InlineError message={error} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  rowCard: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, padding: Spacing.three, borderRadius: Radius.md },
  notice: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
});
