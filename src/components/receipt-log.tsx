import * as DocumentPicker from 'expo-document-picker';
import { useIsFocused } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { saveCsv } from '@/components/save-csv';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, ChipGroup, Divider, InlineError, Sheet, TextField } from '@/components/ui';
import { Fonts, Radius, Spacing } from '@/constants/theme';
import { useFinance } from '@/data/finance';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { formatMoney } from '@/lib/money';
import { decodeBankFile } from '@/lib/ofx';
import { Icon } from '@/components/icon';
import { monthName, restoredEntry, type ReceiptScan } from '@/lib/receipt-scan';
import {
  MAX_RECEIPT_CATEGORIES,
  MAX_RECEIPT_NOTE,
  UNASSIGNED,
  amountToCents,
  businessLabeler,
  businessOf,
  byBusiness,
  categoryColumns,
  categoryForKey,
  categoryLabeler,
  hasConfirmedReceipt,
  newCategoryId,
  parseTracktableCsv,
  receiptCategoryColor,
  receiptLogCsv,
  receiptLogFileName,
  sanitizeAmount,
  suggestKey,
  summarize,
  validateReceiptCategories,
  withoutLogged,
  yearsOf,
  type ReceiptLogCategory,
  type ReceiptLogEntry,
  type TracktableImport,
} from '@/lib/receipt-log';

/** How far back ↑ reaches, and how many recent entries show. */
const HISTORY = 20;
/** Entries shown on the summary before "Show all". */
const PAGE = 100;
/** The summary's "All" chip among the businesses: not an ID a business can have, nor UNASSIGNED. */
const ALL_BUSINESSES = '*';
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

const isWeb = Platform.OS === 'web';

/** Key hints only where there's likely a keyboard: the web, wider than a phone. */
function useShowKeys() {
  const { isCompact } = useBreakpoint();
  return isWeb && !isCompact;
}

interface Notice {
  text: string;
  tone: 'ok' | 'warn';
  seq: number;
  /** A deleted entry the notice can put back. */
  undo?: ReceiptLogEntry;
}

/**
 * The businesses a receipt can be for, its picker's options with "Not assigned" first, and the names of every one the
 * user can open (`named`). Only those the user owns: the log is theirs (only they can read it), so only their own
 * year-end pack has it, and a receipt for a business shared with them would be in no one's. `keep`: a business an
 * entry being edited has that isn't one of those (gone, or shared), kept as an option so it isn't lost.
 */
function useReceiptBusinesses() {
  const { businesses } = useFinance();
  return useMemo(() => {
    const list = businesses.filter((b) => b.role === 'owner').map((b) => ({ id: b.id, name: b.name }));
    const named = businesses.map((b) => ({ id: b.id, name: b.name }));
    const labelOf = businessLabeler(named);
    const options = (keep?: string) => [
      { value: UNASSIGNED, label: 'Not assigned' },
      ...list.map((b) => ({ value: b.id, label: b.name })),
      ...(keep && keep !== UNASSIGNED && !list.some((b) => b.id === keep) ? [{ value: keep, label: labelOf(keep) }] : []),
    ];
    return { list, named, labelOf, options, ids: list.map((b) => b.id) };
  }, [businesses]);
}

function useCategoryColors(categories: ReceiptLogCategory[]) {
  const theme = useTheme();
  return useMemo(() => {
    const byId = new Map(categories.map((c, i) => [c.id, receiptCategoryColor(i)]));
    return (id: string) => byId.get(id) ?? theme.textMuted;
  }, [categories, theme.textMuted]);
}

/** "Mar 2026", or the year alone for an entry logged before months. */
export function entryPeriod(e: Pick<ReceiptLogEntry, 'year' | 'month'>): string {
  return e.month ? `${monthName(e.month).slice(0, 3)} ${e.year}` : String(e.year);
}

/**
 * Log a receipt: pick a category, type the total, save, into the month shown. A note ("lumber for the deck") is
 * optional; it helps pair the receipt's scan later. On a keyboard it's Tracktable's flow: a category's key,
 * the digits, Enter; ↑/↓ step through recent entries to edit them, Esc cancels, Shift+Del deletes. The category
 * stays picked after saving, so a run of gas receipts is just amount, Enter. So does the business it's for ("Not
 * assigned" until one is picked: it's there for whichever business needs it). `active` is false while hidden or
 * while a sheet is open, so the keys go elsewhere then.
 */
export function LogPanel({
  year,
  month,
  entries,
  categories,
  scans,
  active,
}: {
  year: number;
  /** 1–12: new receipts are logged under this month of `year`. */
  month: number;
  entries: ReceiptLogEntry[];
  categories: ReceiptLogCategory[];
  /** The receipt scans, for what an Undo of a delete puts back on the receipt (restoredEntry). */
  scans: ReceiptScan[];
  active: boolean;
}) {
  const { store } = useFinance();
  const theme = useTheme();
  const showKeys = useShowKeys();
  const colorOf = useCategoryColors(categories);
  const labelOf = useMemo(() => categoryLabeler(categories), [categories]);
  const biz = useReceiptBusinesses();
  const hasBusinesses = biz.list.length > 0;

  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [businessId, setBusinessId] = useState<string>(UNASSIGNED);
  const [amount, setAmount] = useState('');
  /** A refund: saved as a negative amount, taking it off the totals. */
  const [refund, setRefund] = useState(false);
  const [note, setNote] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  /** The new entry being typed, held while an older one is edited. */
  const [parked, setParked] = useState<{ categoryId: string | null; businessId: string; amount: string; refund: boolean; note: string } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const inputRef = useRef<TextInput>(null);

  const recent = useMemo(() => entries.slice(-HISTORY).reverse(), [entries]);
  const numbers = useMemo(() => new Map(entries.map((e, i) => [e.id, i + 1])), [entries]);
  const editing = editingId ? entries.find((e) => e.id === editingId) : undefined;
  const yearTotals = useMemo(
    () =>
      summarize(
        entries.filter((e) => e.year === year),
        categories.map((c) => c.id)
      ).total,
    [entries, categories, year]
  );
  const yearByBusiness = useMemo(
    () =>
      byBusiness(
        entries.filter((e) => e.year === year),
        biz.ids
      ),
    [entries, year, biz.ids]
  );
  const yearCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of entries) if (e.year === year) counts.set(e.categoryId, (counts.get(e.categoryId) ?? 0) + 1);
    return counts;
  }, [entries, year]);

  // The entry being edited went away underneath (deleted in another tab): back to the parked draft.
  if (editingId && !editing) {
    setEditingId(null);
    setCategoryId(parked?.categoryId ?? null);
    setBusinessId(parked?.businessId ?? UNASSIGNED);
    setAmount(parked?.amount ?? '');
    setRefund(parked?.refund ?? false);
    setNote(parked?.note ?? '');
    setParked(null);
  }
  // The business picked was deleted, or is no longer the user's: new receipts go back to not assigned.
  if (!editingId && businessId !== UNASSIGNED && !biz.ids.includes(businessId)) setBusinessId(UNASSIGNED);

  const say = (text: string, tone: Notice['tone'] = 'ok', undo?: ReceiptLogEntry) => setNotice((n) => ({ text, tone, seq: (n?.seq ?? 0) + 1, undo }));
  const failed = (e: unknown) => say(e instanceof Error ? e.message : 'That didn’t save.', 'warn');
  const focusInput = () => inputRef.current?.focus();

  function selectAll() {
    // Select the old amount, so typing the corrected one replaces it.
    requestAnimationFrame(() => {
      const input = inputRef.current as unknown as { select?: () => void; setSelection?: (start: number, end: number) => void } | null;
      if (input?.select) input.select();
      else input?.setSelection?.(0, 12);
    });
  }

  function startEdit(entry: ReceiptLogEntry) {
    if (!editingId) setParked({ categoryId, businessId, amount, refund, note });
    setEditingId(entry.id);
    setCategoryId(entry.categoryId);
    setBusinessId(businessOf(entry));
    setAmount((Math.abs(entry.cents) / 100).toFixed(2));
    setRefund(entry.cents < 0);
    setNote(entry.note ?? '');
    focusInput();
    selectAll();
  }

  function stopEdit() {
    setEditingId(null);
    setCategoryId(parked?.categoryId ?? null);
    setBusinessId(parked?.businessId ?? UNASSIGNED);
    setAmount(parked?.amount ?? '');
    setRefund(parked?.refund ?? false);
    setNote(parked?.note ?? '');
    setParked(null);
  }

  // recent[0] is the newest.
  function step(direction: 'older' | 'newer') {
    const at = editingId ? recent.findIndex((e) => e.id === editingId) : -1;
    const next = direction === 'older' ? at + 1 : at - 1;
    if (next < 0) {
      if (editingId) stopEdit();
      return;
    }
    if (next < recent.length) startEdit(recent[next]);
  }

  function submit() {
    const typed = amountToCents(amount);
    const cents = typed && refund ? -typed : typed;
    // A category taken off the list can stay on an entry being edited, but a new entry needs one on the list.
    const usable = categoryId && (categories.some((c) => c.id === categoryId) || editing?.categoryId === categoryId);
    if (!usable) return say(`Pick a category first${showKeys ? ` (${categories.map((c) => c.key.toUpperCase()).join(' / ')})` : ''}`, 'warn');
    if (!cents) return say('Type an amount', 'warn');

    const forBusiness = businessId === UNASSIGNED ? null : businessId;
    const forText = hasBusinesses ? ` · ${biz.labelOf(businessId)}` : '';
    const noted = note.trim() || null;
    if (editing) {
      // A refund made a purchase again no longer refunds a sale.
      store.updateReceiptLogEntry(editing.id, { categoryId, cents, businessId: forBusiness, note: noted, ...(cents > 0 ? { refundOf: null } : {}) }).catch(failed);
      say(`Updated #${numbers.get(editing.id)} → ${labelOf(categoryId)} ${formatMoney(cents)}${forText}`);
      stopEdit();
    } else {
      store.addReceiptLogEntry({ year, month, categoryId, cents, ...(noted ? { note: noted } : {}), ...(forBusiness ? { businessId: forBusiness } : {}) }).catch(failed);
      say(`Saved #${entries.length + 1} · ${labelOf(categoryId)} ${formatMoney(cents)} · ${monthName(month).slice(0, 3)} ${year}${forText}`);
      setAmount('');
      setRefund(false);
      setNote('');
    }
    focusInput();
  }

  function removeEditing() {
    if (!editing) return;
    store.deleteReceiptLogEntry(editing.id).catch(failed);
    say(`Deleted #${numbers.get(editing.id)} · ${labelOf(editing.categoryId)} ${formatMoney(editing.cents)}`, 'warn', editing);
    stopEdit();
  }

  function undoDelete(entry: ReceiptLogEntry) {
    // Its scans went back to review with the delete (pairScans); those confirmed onto another receipt since stay there.
    store.putReceiptLogEntries([restoredEntry(entry, entries, scans)]).catch(failed);
    say(`Put back ${labelOf(entry.categoryId)} ${formatMoney(entry.cents)}`);
  }

  function pick(id: string) {
    setCategoryId(id);
    focusInput();
  }

  // The window's keys, while this screen is in front and nothing is over it. Attached afresh every render, as
  // Tracktable does, so the handler always sees the current state.
  const focused = useIsFocused();
  function handleKey(e: KeyboardEvent) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Handled already, or a sheet is open over the screen that `active` doesn't know of (the command palette's,
    // over the whole app): react-native-web marks a Modal's content aria-modal, as useShortcuts checks.
    if (e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
    // On the web the ref is the <input> itself. Not isFocused(): React Native Web only knows of focus it gave, and
    // autoFocus isn't, so the first keys after a load would look as if they were typed into another field.
    const input = inputRef.current as unknown as Element | null;
    const inAmount = !!input && (e.target === input || document.activeElement === input);
    const target = e.target as HTMLElement | null;
    // Another text field has the keys; a focused button takes Enter and Space itself.
    if (!inAmount && target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
    if (!inAmount && (e.key === 'Enter' || e.key === ' ') && target?.closest?.('button, a, [role="button"], [role="tab"], [role="link"], [role="radio"], [role="checkbox"]')) return;

    const category = categoryForKey(categories, e.key);
    if (category) {
      e.preventDefault();
      pick(category.id);
      return;
    }
    switch (e.key) {
      case 'ArrowUp':
        e.preventDefault();
        step('older');
        return;
      case 'ArrowDown':
        e.preventDefault();
        step('newer');
        return;
      case 'Escape':
        if (editingId) stopEdit();
        else {
          setAmount('');
          setRefund(false);
        }
        return;
      case '-':
        // A refund, typed as one: "-14.98".
        e.preventDefault();
        setRefund((r) => !r);
        focusInput();
        return;
      case 'Delete':
        if (e.shiftKey && editingId) {
          e.preventDefault();
          removeEditing();
        }
        return;
    }
    // Focus wandered off the amount: still send typing to it.
    if (!inAmount) {
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      } else if (/^[\d.,]$/.test(e.key)) {
        e.preventDefault();
        setAmount((a) => sanitizeAmount(a + e.key));
        focusInput();
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        setAmount((a) => a.slice(0, -1));
        focusInput();
      }
    }
  }
  useEffect(() => {
    if (!isWeb || typeof window === 'undefined' || !focused || !active) return;
    // Capture: React Native Web's TextInput stops its keys from bubbling, so the amount box's would never get here.
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  });

  const picked = categoryId ? categories.find((c) => c.id === categoryId) : undefined;

  return (
    <View style={{ gap: Spacing.three }}>
      {hasBusinesses ? (
        <ChipGroup<string>
          label={editing ? `#${numbers.get(editing.id)} is for` : 'For'}
          scroll
          options={biz.options(editing ? businessOf(editing) : undefined)}
          value={businessId}
          onChange={(id) => {
            setBusinessId(id);
            focusInput();
          }}
        />
      ) : null}
      <View style={styles.categoryGrid} accessibilityRole="radiogroup" accessibilityLabel="Category">
        {categories.map((c, i) => {
          const on = c.id === categoryId;
          const color = receiptCategoryColor(i);
          return (
            <Pressable
              key={c.id}
              onPress={() => pick(c.id)}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              accessibilityLabel={showKeys ? `${c.label}, key ${c.key.toUpperCase()}` : c.label}
              style={({ pressed }) => [
                styles.categoryButton,
                { borderColor: on ? color : theme.borderStrong, backgroundColor: on ? theme.backgroundSelected : theme.surfaceRaised },
                pressed && { opacity: 0.8 },
              ]}>
              {showKeys ? (
                <View style={[styles.key, { borderColor: theme.border, backgroundColor: theme.backgroundElement }]}>
                  <ThemedText type="smallBold" style={{ fontFamily: Fonts.mono, textTransform: 'uppercase' }}>
                    {c.key}
                  </ThemedText>
                </View>
              ) : (
                <View style={[styles.dot, { backgroundColor: color }]} />
              )}
              <ThemedText type={showKeys ? 'heading' : 'smallBold'} numberOfLines={1}>
                {c.label}
              </ThemedText>
            </Pressable>
          );
        })}
      </View>

      <View
        style={[
          styles.amountBox,
          { backgroundColor: theme.surface, borderColor: editing ? theme.warning : theme.borderStrong },
        ]}>
        {editing ? (
          <View style={styles.editingBar}>
            <ThemedText type="small" style={{ flex: 1, minWidth: 180 }}>
              Editing <ThemedText type="smallBold">#{numbers.get(editing.id)}</ThemedText> ({entryPeriod(editing)}){hasConfirmedReceipt(editing) ? ' · receipt confirmed' : ''}
              {showKeys ? ' · Enter saves, Esc cancels' : ''}
            </ThemedText>
            <Button size="sm" variant="ghost" label="Cancel" onPress={stopEdit} />
            <Button size="sm" variant="ghost" icon="delete" label="Delete" onPress={removeEditing} />
          </View>
        ) : null}
        <View style={styles.amountRow}>
          <ThemedText style={[styles.dollar, { color: refund ? theme.positive : theme.textMuted }]}>{refund ? '−$' : '$'}</ThemedText>
          <TextInput
            ref={inputRef}
            value={amount}
            onChangeText={(t) => setAmount(sanitizeAmount(t))}
            onSubmitEditing={submit}
            submitBehavior="submit"
            inputMode="decimal"
            keyboardType="decimal-pad"
            enterKeyHint="done"
            autoComplete="off"
            autoCorrect={false}
            autoFocus={showKeys}
            placeholder="0.00"
            placeholderTextColor={theme.textMuted}
            accessibilityLabel="Amount"
            style={[styles.amountInput, { color: theme.text }, isWeb && ({ outlineStyle: 'none' } as object)]}
          />
          <View style={styles.amountSide}>
            <ThemedText type="small" numberOfLines={1} style={{ color: picked ? colorOf(picked.id) : theme.textMuted, fontWeight: 600 }}>
              {picked?.label ?? (editing ? labelOf(editing.categoryId) : 'No category')}
            </ThemedText>
            <Button
              size="sm"
              variant={refund ? 'secondary' : 'ghost'}
              label={refund ? 'Refund' : 'Purchase'}
              accessibilityLabel={`${refund ? 'Refund' : 'Purchase'}: tap to log it as a ${refund ? 'purchase' : 'refund'}${showKeys ? ' (− key)' : ''}`}
              onPress={() => {
                setRefund((r) => !r);
                focusInput();
              }}
            />
            <Button variant="primary" label={editing ? 'Update' : 'Save'} onPress={submit} />
          </View>
        </View>
        <TextInput
          value={note}
          onChangeText={(t) => setNote(t.slice(0, MAX_RECEIPT_NOTE))}
          onSubmitEditing={submit}
          submitBehavior="submit"
          enterKeyHint="done"
          placeholder="Note (optional): the store, or what it was for"
          placeholderTextColor={theme.textMuted}
          accessibilityLabel="Note"
          style={[styles.noteInput, { color: theme.text, borderTopColor: theme.border }, isWeb && ({ outlineStyle: 'none' } as object)]}
        />
      </View>

      <View style={styles.noticeRow}>
        {notice ? (
          <View key={notice.seq} style={styles.notice} accessibilityLiveRegion="polite">
            <ThemedText type="smallBold" style={{ color: notice.tone === 'ok' ? theme.text : theme.criticalText }}>
              {notice.text}
            </ThemedText>
            {notice.undo ? <Button size="sm" variant="ghost" icon="undo" label="Undo" onPress={() => undoDelete(notice.undo!)} /> : null}
          </View>
        ) : (
          <View />
        )}
        {showKeys ? (
          <ThemedText type="caption" themeColor="textMuted">
            ↵ save · ↑↓ edit recent · Esc cancel · Shift+Del delete
          </ThemedText>
        ) : null}
      </View>

      <View style={styles.columns}>
        <Card title="Recent" padded={false} style={styles.recentCard}>
          {recent.length === 0 ? (
            <ThemedText type="small" themeColor="textSecondary" style={{ padding: Spacing.three }}>
              Nothing logged yet. {showKeys ? 'Press a category key, type the amount, hit Enter.' : 'Tap a category, type the amount, tap Save.'}
            </ThemedText>
          ) : (
            recent.map((e, i) => (
              <View key={e.id}>
                {i > 0 ? <Divider /> : null}
                <Pressable
                  onPress={() => (e.id === editingId ? stopEdit() : startEdit(e))}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit #${numbers.get(e.id)}, ${labelOf(e.categoryId)} ${formatMoney(e.cents)}, ${entryPeriod(e)}${e.note ? `, ${e.note}` : ''}${hasConfirmedReceipt(e) ? ', receipt confirmed' : ''}${hasBusinesses ? `, ${biz.labelOf(businessOf(e))}` : ''}`}
                  style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
                    styles.entryRow,
                    e.id === editingId && { backgroundColor: theme.backgroundSelected },
                    (pressed || hovered) && e.id !== editingId && { backgroundColor: theme.backgroundElement },
                  ]}>
                  <ThemedText type="small" themeColor="textMuted" tabular style={styles.entryNumber}>
                    #{numbers.get(e.id)}
                  </ThemedText>
                  <View style={[styles.dot, { backgroundColor: colorOf(e.categoryId) }]} />
                  <EntryLabel category={labelOf(e.categoryId)} business={[e.note, hasBusinesses ? biz.labelOf(businessOf(e)) : null].filter(Boolean).join(' · ') || null} />
                  {hasConfirmedReceipt(e) ? <Icon name="receipt" size={16} color={theme.good} /> : null}
                  <ThemedText type="small" themeColor="textMuted" tabular>
                    {entryPeriod(e)}
                  </ThemedText>
                  <ThemedText tabular style={styles.entryAmount}>
                    {formatMoney(e.cents)}
                  </ThemedText>
                </Pressable>
              </View>
            ))
          )}
        </Card>

        <Card title={`${year} totals`} style={styles.totalsCard}>
          {categories.map((c) => (
            <View key={c.id} style={styles.totalRow}>
              <View style={[styles.dot, { backgroundColor: colorOf(c.id) }]} />
              <ThemedText style={{ flex: 1 }} numberOfLines={1}>
                {c.label}
              </ThemedText>
              <ThemedText type="caption" themeColor="textMuted" tabular>
                {yearCounts.get(c.id) ?? 0}
              </ThemedText>
              <ThemedText tabular style={styles.entryAmount}>
                {formatMoney(yearTotals.byCategory[c.id] ?? 0)}
              </ThemedText>
            </View>
          ))}
          <Divider />
          <View style={styles.totalRow}>
            <ThemedText type="heading" style={{ flex: 1 }}>
              Total
            </ThemedText>
            <ThemedText type="caption" themeColor="textMuted" tabular>
              {yearTotals.count}
            </ThemedText>
            <ThemedText type="heading" tabular style={styles.entryAmount}>
              {formatMoney(yearTotals.cents)}
            </ThemedText>
          </View>
          {hasBusinesses && yearTotals.count > 0 ? (
            <>
              <Divider />
              {yearByBusiness.map((t) => (
                <View key={t.id} style={styles.totalRow}>
                  <ThemedText style={{ flex: 1 }} numberOfLines={1} themeColor={t.id === UNASSIGNED ? 'textSecondary' : undefined}>
                    {biz.labelOf(t.id)}
                  </ThemedText>
                  <ThemedText type="caption" themeColor="textMuted" tabular>
                    {t.count}
                  </ThemedText>
                  <ThemedText tabular style={styles.entryAmount}>
                    {formatMoney(t.cents)}
                  </ThemedText>
                </View>
              ))}
            </>
          ) : null}
          <ThemedText type="caption" themeColor="textMuted">
            {entries.length.toLocaleString()} receipts across all years
          </ThemedText>
        </Card>
      </View>
    </View>
  );
}

/** A logged receipt's category, with the business it's for under it once the user has any. */
function EntryLabel({ category, business }: { category: string; business: string | null }) {
  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <ThemedText numberOfLines={1}>{category}</ThemedText>
      {business ? (
        <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
          {business}
        </ThemedText>
      ) : null}
    </View>
  );
}

/** Totals by year and category, for the years, categories and businesses picked, and a CSV of them. */
export function SummaryPanel({ entries, categories }: { entries: ReceiptLogEntry[]; categories: ReceiptLogCategory[] }) {
  const theme = useTheme();
  const colorOf = useCategoryColors(categories);
  const labelOf = useMemo(() => categoryLabeler(categories), [categories]);
  const biz = useReceiptBusinesses();
  /** null: all. */
  const [years, setYears] = useState<number[] | null>(null);
  const [hidden, setHidden] = useState<string[]>([]);
  /** null: all. Else the businesses picked, UNASSIGNED among them for those not assigned. */
  const [forBusinesses, setForBusinesses] = useState<string[] | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [error, setError] = useState<string | null>(null);

  const allYears = useMemo(() => yearsOf(entries), [entries]);
  const columns = useMemo(() => categoryColumns(entries, categories), [entries, categories]);
  const picked = columns.filter((id) => !hidden.includes(id));
  // Every business an entry is for, the user's own first, so a removed or shared one can still be picked.
  const businessColumns = useMemo(() => byBusiness(entries, biz.ids).map((t) => t.id), [entries, biz.ids]);
  const showBusinesses = biz.list.length > 0 || businessColumns.some((id) => id !== UNASSIGNED);
  const filtered = useMemo(
    () =>
      entries.filter(
        (e) => (years === null || years.includes(e.year)) && !hidden.includes(e.categoryId) && (forBusinesses === null || forBusinesses.includes(businessOf(e)))
      ),
    [entries, years, hidden, forBusinesses]
  );
  const { rows, total } = useMemo(() => summarize(filtered, picked), [filtered, picked]);
  const numbers = useMemo(() => new Map(entries.map((e, i) => [e.id, i + 1])), [entries]);
  const newestFirst = useMemo(() => [...filtered].reverse(), [filtered]);

  function toggleYear(y: number) {
    if (y === 0) setYears(null);
    else {
      const current = years ?? [];
      const next = current.includes(y) ? current.filter((v) => v !== y) : [...current, y];
      setYears(next.length ? next : null);
    }
    setShown(PAGE);
  }

  function toggleBusiness(id: string | null) {
    if (id === null) setForBusinesses(null);
    else {
      const current = forBusinesses ?? [];
      const next = current.includes(id) ? current.filter((v) => v !== id) : [...current, id];
      setForBusinesses(next.length ? next : null);
    }
    setShown(PAGE);
  }

  function toggleCategory(id: string) {
    setHidden((h) => (h.includes(id) ? h.filter((v) => v !== id) : [...h, id]));
    setShown(PAGE);
  }

  async function download() {
    setError(null);
    try {
      // Only the categories picked, so the summary has no empty columns for the ones filtered out.
      const shownCategories = categories.filter((c) => !hidden.includes(c.id));
      await saveCsv(receiptLogFileName(years), receiptLogCsv(filtered, shownCategories, biz.named));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t make the file.');
    }
  }

  if (entries.length === 0) {
    return (
      <Card>
        <ThemedText themeColor="textSecondary">No receipts logged yet. Log some on the Log tab, or import them from Tracktable.</ThemedText>
      </Card>
    );
  }

  return (
    <View style={{ gap: Spacing.three }}>
      <Card>
        <ChipGroup
          label="Years"
          multiple
          scroll
          options={[{ value: 0, label: 'All' }, ...allYears.map((y) => ({ value: y, label: String(y) }))]}
          value={years ?? [0]}
          onChange={toggleYear}
        />
        <ChipGroup
          label="Categories"
          multiple
          options={columns.map((id) => ({ value: id, label: labelOf(id), color: colorOf(id) }))}
          value={picked}
          onChange={toggleCategory}
        />
        {showBusinesses ? (
          <ChipGroup<string>
            label="For"
            multiple
            scroll
            options={[{ value: ALL_BUSINESSES, label: 'All' }, ...businessColumns.map((id) => ({ value: id, label: biz.labelOf(id) }))]}
            value={forBusinesses ?? [ALL_BUSINESSES]}
            onChange={(id) => toggleBusiness(id === ALL_BUSINESSES ? null : id)}
          />
        ) : null}
        <Divider />
        <View style={styles.exportRow}>
          <Button
            icon="download"
            variant="primary"
            label={isWeb ? 'Download CSV' : 'Share CSV'}
            disabled={filtered.length === 0}
            onPress={download}
          />
          <ThemedText type="small" themeColor="textSecondary" style={{ marginLeft: 'auto' }}>
            {filtered.length.toLocaleString()} receipts ·{' '}
            <ThemedText type="smallBold" tabular>
              {formatMoney(total.cents)}
            </ThemedText>
          </ThemedText>
        </View>
        <InlineError message={error} />
      </Card>

      {filtered.length === 0 ? (
        <Card>
          <ThemedText themeColor="textSecondary">No receipts match these filters.</ThemedText>
        </Card>
      ) : (
        <>
          <Card padded={false}>
            <ScrollView horizontal contentContainerStyle={styles.table}>
              <View>
                <View style={[styles.tableRow, { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
                  <ThemedText type="label" style={styles.yearCell}>
                    Year
                  </ThemedText>
                  {picked.map((id) => (
                    <ThemedText key={id} type="label" numberOfLines={1} style={styles.moneyCell}>
                      {labelOf(id)}
                    </ThemedText>
                  ))}
                  <ThemedText type="label" style={styles.moneyCell}>
                    Total
                  </ThemedText>
                  <ThemedText type="label" style={styles.countCell}>
                    Count
                  </ThemedText>
                </View>
                {[...rows, total].map((r) => {
                  const isTotal = r === total;
                  const type = isTotal ? 'smallBold' : 'small';
                  return (
                    <View
                      key={r.label}
                      style={[styles.tableRow, isTotal && { borderTopColor: theme.borderStrong, borderTopWidth: StyleSheet.hairlineWidth }]}>
                      <ThemedText type={type} tabular style={styles.yearCell}>
                        {r.label}
                      </ThemedText>
                      {picked.map((id) => (
                        <ThemedText key={id} type={type} tabular style={styles.moneyCell}>
                          {formatMoney(r.byCategory[id] ?? 0)}
                        </ThemedText>
                      ))}
                      <ThemedText type="smallBold" tabular style={styles.moneyCell}>
                        {formatMoney(r.cents)}
                      </ThemedText>
                      <ThemedText type={type} themeColor="textSecondary" tabular style={styles.countCell}>
                        {r.count}
                      </ThemedText>
                    </View>
                  );
                })}
              </View>
            </ScrollView>
          </Card>

          <Card padded={false}>
            {newestFirst.slice(0, shown).map((e, i) => (
              <View key={e.id}>
                {i > 0 ? <Divider /> : null}
                <View style={styles.entryRow}>
                  <ThemedText type="small" themeColor="textMuted" tabular style={styles.entryNumber}>
                    #{numbers.get(e.id)}
                  </ThemedText>
                  <View style={[styles.dot, { backgroundColor: colorOf(e.categoryId) }]} />
                  <EntryLabel category={labelOf(e.categoryId)} business={showBusinesses ? biz.labelOf(businessOf(e)) : null} />
                  <ThemedText type="small" themeColor="textMuted" tabular>
                    {e.year}
                  </ThemedText>
                  <ThemedText tabular style={styles.entryAmount}>
                    {formatMoney(e.cents)}
                  </ThemedText>
                </View>
              </View>
            ))}
          </Card>
          {shown < newestFirst.length ? (
            <Button label={`Show all ${newestFirst.length.toLocaleString()}`} onPress={() => setShown(newestFirst.length)} />
          ) : null}
        </>
      )}
    </View>
  );
}

interface DraftCategory extends ReceiptLogCategory {
  /** Not saved yet: its ID comes from its name when saved. */
  isNew?: boolean;
}

/** Rename the categories, change their keys, add or remove some. Opened afresh each time (keyed by the caller). */
export function CategoriesSheet({
  visible,
  onClose,
  categories,
  entries,
}: {
  visible: boolean;
  onClose: () => void;
  categories: ReceiptLogCategory[];
  entries: ReceiptLogEntry[];
}) {
  const { store } = useFinance();
  const showKeys = useShowKeys();
  const [draft, setDraft] = useState<DraftCategory[]>(categories);
  const [error, setError] = useState<string | null>(null);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of entries) m.set(e.categoryId, (m.get(e.categoryId) ?? 0) + 1);
    return m;
  }, [entries]);

  const change = (i: number, patch: Partial<DraftCategory>) => {
    setDraft((d) => d.map((c, j) => (j === i ? { ...c, ...patch } : c)));
    setError(null);
  };

  function add() {
    setDraft((d) => [...d, { id: `new-${d.length}-${Date.now()}`, label: '', key: suggestKey('', d), isNew: true }]);
  }

  function save() {
    const taken = draft.filter((c) => !c.isNew).map((c) => c.id);
    const final: ReceiptLogCategory[] = draft.map(({ isNew, ...c }) => {
      const label = c.label.trim();
      if (!isNew) return { ...c, label };
      const id = newCategoryId(label, taken);
      taken.push(id);
      return { ...c, id, label };
    });
    const problem = validateReceiptCategories(final);
    if (problem) return setError(problem);
    store.updateProfile({ receiptCategories: final }).catch((e) => setError(e instanceof Error ? e.message : 'Couldn’t save.'));
    onClose();
  }

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dirty={JSON.stringify(draft) !== JSON.stringify(categories)}
      title="Receipt categories"
      footer={
        <View style={styles.sheetFooter}>
          <Button label="Cancel" variant="ghost" onPress={onClose} />
          <Button label="Save" variant="primary" onPress={save} />
        </View>
      }>
      <ThemedText type="small" themeColor="textSecondary">
        {showKeys ? 'Each category has a key that picks it as you type. ' : ''}A category with receipts can’t be removed: edit or delete its receipts
        first.
      </ThemedText>
      {draft.map((c, i) => {
        const count = counts.get(c.id) ?? 0;
        return (
          <View key={c.id} style={styles.categoryEditRow}>
            <View style={[styles.dot, { backgroundColor: receiptCategoryColor(i), marginTop: 36 }]} />
            <TextField
              label="Name"
              value={c.label}
              onChangeText={(label) => change(i, { label })}
              maxLength={30}
              placeholder="e.g. Parking"
              style={{ flex: 1, minWidth: 140 }}
              hint={count ? `${count} receipt${count === 1 ? '' : 's'}` : undefined}
            />
            {showKeys ? (
              <TextField
                label="Key"
                value={c.key.toUpperCase()}
                onChangeText={(t) => change(i, { key: (t.slice(-1) || '').toLowerCase() })}
                autoCapitalize="none"
                autoCorrect={false}
                style={{ width: 64 }}
              />
            ) : null}
            <Button
              icon="delete"
              variant="ghost"
              accessibilityLabel={`Remove ${c.label || 'category'}`}
              disabled={count > 0 || draft.length === 1}
              onPress={() => setDraft((d) => d.filter((_, j) => j !== i))}
              style={{ marginTop: 26 }}
            />
          </View>
        );
      })}
      {draft.length < MAX_RECEIPT_CATEGORIES ? <Button icon="add" label="Add a category" onPress={add} style={{ alignSelf: 'flex-start' }} /> : null}
      <InlineError message={error} />
    </Sheet>
  );
}

/**
 * Bring the receipts over from Tracktable: its Export → CSV (all years, all categories), or this screen's own
 * CSV. Only receipts not already in the log are added (withoutLogged), so importing the same file again adds nothing.
 */
export function ImportSheet({
  visible,
  onClose,
  categories,
  entries,
}: {
  visible: boolean;
  onClose: () => void;
  categories: ReceiptLogCategory[];
  entries: ReceiptLogEntry[];
}) {
  const { store } = useFinance();
  const biz = useReceiptBusinesses();
  const labelOf = useMemo(() => categoryLabeler(categories), [categories]);
  const [file, setFile] = useState<(TracktableImport & { fileName: string }) | null>(null);
  // Against the log as it is now, so what's previewed is what's written.
  const parsed = useMemo(() => (file ? { ...withoutLogged(file, entries), fileName: file.fileName } : null), [file, entries]);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function pick() {
    setError(null);
    setDone(null);
    const res = await DocumentPicker.getDocumentAsync({
      type: ['text/csv', 'text/comma-separated-values', 'application/vnd.ms-excel', 'text/plain', '.csv'],
      copyToCacheDirectory: true,
      multiple: false,
    });
    if (res.canceled) return;
    const asset = res.assets[0];
    if (asset.size && asset.size > MAX_IMPORT_BYTES) return setError('That file is over 5 MB. Is it the right one?');
    try {
      const bytes = await (asset.file ? asset.file.arrayBuffer() : fetch(asset.uri).then((r) => r.arrayBuffer()));
      const { parseCsvText } = await import('@/lib/csv-text');
      const result = parseTracktableCsv(parseCsvText(decodeBankFile(bytes)).rows, categories, Date.now(), biz.list);
      if (result.entries.length === 0) return setError(result.skipped[0] ?? 'There are no receipts in that file.');
      setFile({ ...result, fileName: asset.name });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t read that file.');
    }
  }

  async function confirm() {
    if (!parsed?.entries.length) return;
    setBusy(true);
    setError(null);
    try {
      if (parsed.newCategories.length) await store.updateProfile({ receiptCategories: [...categories, ...parsed.newCategories] });
      await store.putReceiptLogEntries(parsed.entries);
      setDone(`Imported ${parsed.entries.length.toLocaleString()} new receipts from ${parsed.fileName}.`);
      setFile(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The import didn’t finish.');
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setFile(null);
    setError(null);
    setDone(null);
    onClose();
  }

  const years = parsed ? yearsOf(parsed.entries) : [];
  const totalCents = parsed ? parsed.entries.reduce((s, e) => s + e.cents, 0) : 0;
  const newLabels = new Map((parsed?.newCategories ?? []).map((c) => [c.id, c.label]));

  return (
    <Sheet
      visible={visible}
      onClose={close}
      // A file read but not imported yet.
      dirty={!!parsed}
      title="Import from Tracktable"
      footer={
        <View style={styles.sheetFooter}>
          <Button label={done ? 'Done' : 'Cancel'} variant="ghost" onPress={close} />
          {parsed ? (
            <Button
              label={`Import ${parsed.entries.length.toLocaleString()}`}
              variant="primary"
              loading={busy}
              disabled={parsed.entries.length === 0}
              onPress={confirm}
            />
          ) : (
            <Button label="Pick a CSV file" icon="import" variant="primary" onPress={pick} />
          )}
        </View>
      }>
      <ThemedText type="small">
        In Tracktable, open <ThemedText type="smallBold">Export</ThemedText>, leave all years and categories picked, and download the{' '}
        <ThemedText type="smallBold">CSV</ThemedText>. Then pick that file here. Categories are matched by name; new ones are added.
      </ThemedText>
      <ThemedText type="small" themeColor="textSecondary">
        Receipts already here are left as they are, so a newer export adds only the new ones. One changed or deleted in Tracktable after
        an import needs changing or deleting here too, and one deleted here comes back if the file still has it. A CSV downloaded from
        this screen imports too.
      </ThemedText>
      {parsed ? (
        <Card>
          <ThemedText type="heading">{parsed.fileName}</ThemedText>
          {parsed.entries.length ? (
            <ThemedText type="small" tabular>
              {parsed.entries.length.toLocaleString()} new receipts · {formatMoney(totalCents)} ·{' '}
              {years.length > 1 ? `${years[years.length - 1]}–${years[0]}` : years[0]}
            </ThemedText>
          ) : (
            <ThemedText type="small">Nothing new: every receipt in this file is already logged.</ThemedText>
          )}
          {parsed.alreadyLogged && parsed.entries.length ? (
            <ThemedText type="small" themeColor="textSecondary" tabular>
              {parsed.alreadyLogged.toLocaleString()} already logged, left as they are.
            </ThemedText>
          ) : null}
          {parsed.newCategories.length ? (
            <ThemedText type="small">New categories: {parsed.newCategories.map((c) => c.label).join(', ')}</ThemedText>
          ) : null}
          {parsed.entries.length ? (
            <ThemedText type="small" themeColor="textSecondary">
              Into: {[...new Set(parsed.entries.map((e) => e.categoryId))].map((id) => newLabels.get(id) ?? labelOf(id)).join(', ')}
            </ThemedText>
          ) : null}
          {parsed.skipped.length ? (
            <View style={{ gap: 2 }}>
              <ThemedText type="smallBold">
                {parsed.skipped.length} row{parsed.skipped.length === 1 ? '' : 's'} left out:
              </ThemedText>
              {parsed.skipped.slice(0, 5).map((s) => (
                <ThemedText key={s} type="caption">
                  {s}
                </ThemedText>
              ))}
              {parsed.skipped.length > 5 ? <ThemedText type="caption">…and {parsed.skipped.length - 5} more.</ThemedText> : null}
            </View>
          ) : null}
        </Card>
      ) : null}
      {done ? <ThemedText type="smallBold">{done}</ThemedText> : null}
      <InlineError message={error} />
    </Sheet>
  );
}

/** Shaped like the log while it loads, so nothing jumps when it arrives. */
export function LogSkeleton() {
  const theme = useTheme();
  const block = (style: object) => <View style={[{ backgroundColor: theme.backgroundElement, borderRadius: Radius.md }, style]} />;
  return (
    <View style={{ gap: Spacing.three }} accessibilityLabel="Loading receipts">
      <View style={styles.categoryGrid}>
        {[0, 1, 2, 3].map((i) => (
          <View key={i} style={[styles.categoryButton, { borderColor: 'transparent', backgroundColor: theme.backgroundElement }]} />
        ))}
      </View>
      {block({ height: 88, borderRadius: Radius.lg })}
      {block({ height: 18, width: 220 })}
      {block({ height: 260, borderRadius: Radius.lg })}
    </View>
  );
}

const styles = StyleSheet.create({
  categoryGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  categoryButton: {
    flexGrow: 1,
    flexBasis: '22%',
    minWidth: 72,
    minHeight: 64,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: Spacing.two,
    paddingHorizontal: Spacing.one,
    borderWidth: 2,
    borderRadius: Radius.lg,
  },
  key: { minWidth: 28, paddingHorizontal: 6, paddingVertical: 1, borderRadius: Radius.sm, borderWidth: 1, alignItems: 'center' },
  dot: { width: 10, height: 10, borderRadius: 5 },
  amountBox: { borderWidth: 2, borderRadius: Radius.lg, padding: Spacing.three, gap: Spacing.two },
  editingBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  dollar: { fontSize: 32, lineHeight: 40 },
  amountInput: { flex: 1, minWidth: 0, fontSize: 40, lineHeight: 48, fontWeight: 600, fontVariant: ['tabular-nums'], paddingVertical: 0 },
  amountSide: { alignItems: 'flex-end', gap: 6, maxWidth: 140 },
  noteInput: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: Spacing.two, minHeight: 36, fontSize: 15 },
  noticeRow: { minHeight: 32, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.two },
  notice: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexShrink: 1 },
  columns: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three, alignItems: 'flex-start' },
  recentCard: { flexGrow: 2, flexBasis: 320, minWidth: 0 },
  totalsCard: { flexGrow: 1, flexBasis: 240, minWidth: 0 },
  entryRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 44, paddingHorizontal: Spacing.three },
  entryNumber: { width: 48 },
  entryAmount: { minWidth: 92, textAlign: 'right' },
  totalRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 28 },
  exportRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
  table: { padding: Spacing.three },
  tableRow: { flexDirection: 'row', alignItems: 'center', minHeight: 36 },
  yearCell: { width: 64 },
  moneyCell: { width: 112, textAlign: 'right' },
  countCell: { width: 64, textAlign: 'right' },
  sheetFooter: { flexDirection: 'row', justifyContent: 'flex-end', gap: Spacing.two },
  categoryEditRow: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two, flexWrap: 'wrap' },
});
