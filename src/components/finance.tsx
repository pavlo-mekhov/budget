import { useIsFocused } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, View } from 'react-native';

import { Spacing, type Theme } from '@/constants/theme';
import { useFinance, useRulesOf } from '@/data/finance';
import { useProjects } from '@/data/projects';
import { undoRule } from '@/data/rule-actions';
import { addOtherSideEveryTime, deleteTransaction, isCreatedSide, unlink } from '@/data/transfer-actions';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useShortcuts } from '@/hooks/use-shortcuts';
import { useTheme } from '@/hooks/use-theme';
import { canAutoTransferTo, canTargetAccount } from '@/lib/auto-transfers';
import { editedBalanceCents, editedBalanceToSave, editedBalanceUpdatedAt } from '@/lib/balances';
import { normalizePattern, rulePatternFor } from '@/lib/categorize';
import { addDays, addMonths, formatDay, formatMonth, monthKey, parseDate, todayISO } from '@/lib/dates';
import { GROUP_LABELS, GROUP_ORDER } from '@/lib/defaults';
import { isMirror, rowCurrency } from '@/lib/mirrors';
import { centsToInput, formatMoney, parseUserMoney } from '@/lib/money';
import { taggable, taggedByOthers } from '@/lib/projects';
import { businessOf, categoryFitsOwner, categoryGroupsFor, ownerPatch, ruleId, rowsToRefile, ruleSide } from '@/lib/business';
import { filedElsewhere, filingBusiness, learnsRules, moveTargets, ownerChoices, READ_ONLY_NOTE, rowEditable, sameMoneyRows } from '@/lib/members';
import { isSplit, MAX_SPLITS, remainder, rowNeedsCategory, splitProblem } from '@/lib/splits';
import { MAX_DESCRIPTION_LENGTH, MAX_NAME_LENGTH, MAX_NOTES_LENGTH, type Account, type Category, type CategoryGroup, type Split, type Transaction } from '@/lib/types';

import { AutoTransfersSection, OtherSidePicker, reportEveryTime } from './auto-transfers';
import { useSheetConfirm } from './confirm';
import { ReceiptSection } from './receipt';
import { Icon } from './icon';
import { MirrorSheet } from './mirror';
import { ThemedText } from './themed-text';
import { Button, ChipGroup, DateField, InlineError, Sheet, TextField } from './ui';
import { useUndo } from './undo-toast';

export function groupColor(theme: Theme, group: CategoryGroup | null | undefined): string {
  switch (group) {
    case 'needs':
      return theme.needs;
    case 'wants':
      return theme.wants;
    case 'savings':
      return theme.savings;
    case 'income':
      return theme.positive;
    default:
      return theme.textMuted;
  }
}

export const ACCOUNT_TYPE_LABELS: Record<Account['type'], string> = {
  chequing: 'Chequing',
  savings: 'Savings',
  credit: 'Credit card',
  cash: 'Cash',
  tfsa: 'TFSA',
  rrsp: 'RRSP',
  fhsa: 'FHSA',
  investment: 'Investment',
  loan: 'Loan / line of credit',
  other: 'Other',
};

export const isLiability = (a: Pick<Account, 'type'>) => a.type === 'credit' || a.type === 'loan';

/* ------------------------------------------------------------ MonthSwitcher */

/** The month shown, and ← / → on a keyboard to step through them while its screen is in front. */
export function MonthSwitcher({ month, onChange }: { month: string; onChange: (month: string) => void }) {
  const current = monthKey(todayISO());
  const focused = useIsFocused();
  useShortcuts(
    {
      ArrowLeft: () => onChange(addMonths(month, -1)),
      ArrowRight: () => (month < current ? onChange(addMonths(month, 1)) : undefined),
    },
    focused
  );
  return (
    <View style={styles.monthSwitcher}>
      <Button icon="chevronLeft" size="sm" onPress={() => onChange(addMonths(month, -1))} accessibilityLabel="Previous month" shortcut="ArrowLeft" />
      <ThemedText type="heading" style={styles.monthLabel} accessibilityLiveRegion="polite">
        {formatMonth(month)}
      </ThemedText>
      <Button
        icon="chevronRight"
        size="sm"
        onPress={() => onChange(addMonths(month, 1))}
        disabled={month >= current}
        accessibilityLabel="Next month"
        shortcut="ArrowRight"
      />
      {month !== current ? <Button label="This month" size="sm" variant="ghost" onPress={() => onChange(current)} /> : null}
    </View>
  );
}

/* --------------------------------------------------------- CategoryPicker */

export function CategoryPicker({
  value,
  onChange,
  allowNone = true,
  groups = GROUP_ORDER,
  businessId,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  allowNone?: boolean;
  groups?: CategoryGroup[];
  /**
   * Whose categories are offered (filingBusiness): a business's, or null for the user's own. A business shared with
   * the user is filed with its owner's, and the user's own money never with those.
   */
  businessId: string | null;
}) {
  const theme = useTheme();
  const { categoriesOf } = useFinance();
  const categories = useMemo(() => categoriesOf(businessId), [categoriesOf, businessId]);
  return (
    <View style={{ gap: Spacing.three }}>
      {allowNone ? (
        <ChipGroup options={[{ value: '__none', label: 'Uncategorized' }]} value={value ?? '__none'} onChange={() => onChange(null)} />
      ) : null}
      {groups.map((g) => {
        const options = categories.filter((c) => c.group === g).map((c) => ({ value: c.id, label: c.name, color: groupColor(theme, g) }));
        if (!options.length) return null;
        return <ChipGroup key={g} label={GROUP_LABELS[g]} options={options} value={value} onChange={(id) => onChange(id)} />;
      })}
    </View>
  );
}

/* --------------------------------------------------------- TransactionRow */

export function TransactionRow({ transaction, onPress, showDate }: { transaction: Transaction; onPress: () => void; showDate?: boolean }) {
  const theme = useTheme();
  const { isWide } = useBreakpoint();
  const { accountsById, categoriesById, businesses } = useFinance();
  const [hovered, setHovered] = useState(false);
  const account = accountsById.get(transaction.accountId);
  // Personal money on a business's category needs one, as the budget counts it; a split, if any part does.
  const split = isSplit(transaction);
  const needs = rowNeedsCategory(transaction, categoriesById, accountsById, businesses);
  const category = needs || split ? undefined : categoriesById.get(transaction.categoryId!);
  const isIncome = transaction.amountCents > 0;

  const categoryLabel = (
    <View style={styles.categoryLabel}>
      <View style={[styles.dot, { backgroundColor: category ? groupColor(theme, category.group) : 'transparent', borderColor: theme.borderStrong, borderWidth: category || (split && !needs) ? 0 : 1 }]} />
      <ThemedText type="small" themeColor={needs ? 'text' : 'textSecondary'} style={needs && { fontWeight: 600 }} numberOfLines={1}>
        {needs ? 'Needs a category' : split ? `Split · ${transaction.splits!.length} parts` : category?.name}
      </ThemedText>
    </View>
  );

  return (
    <Pressable
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="button"
      accessibilityLabel={`${transaction.description}, ${formatMoney(transaction.amountCents, { currency: rowCurrency(transaction, accountsById) })}, ${formatDay(transaction.date)}. Edit`}
      style={[styles.row, hovered && { backgroundColor: theme.backgroundElement }]}>
      {isWide ? (
        <>
          {showDate ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.colDate} tabular>
              {formatDay(transaction.date)}
            </ThemedText>
          ) : null}
          <ThemedText style={styles.colDesc} numberOfLines={1}>
            {transaction.description}
          </ThemedText>
          <View style={styles.colCategory}>{categoryLabel}</View>
          <ThemedText type="small" themeColor="textSecondary" style={styles.colAccount} numberOfLines={1}>
            {account?.name ?? '—'}
          </ThemedText>
        </>
      ) : (
        <View style={styles.rowMain}>
          <ThemedText numberOfLines={1}>{transaction.description}</ThemedText>
          <View style={styles.rowMeta}>
            {categoryLabel}
            <ThemedText type="small" themeColor="textMuted" numberOfLines={1} style={{ flexShrink: 1 }}>
              · {account?.name ?? '—'}
              {showDate ? ` · ${formatDay(transaction.date)}` : ''}
            </ThemedText>
          </View>
        </View>
      )}
      <ThemedText tabular style={[styles.colAmount, isIncome && { color: theme.positive }, { fontWeight: 600 }]}>
        {formatMoney(transaction.amountCents, { currency: rowCurrency(transaction, accountsById), signed: isIncome })}
      </ThemedText>
    </Pressable>
  );
}

/* ------------------------------------------------------ TransactionEditor */

/** The ID of a transaction added by hand: random, so adding one needs no server lookup (addTransactions). */
const manualId = () => `manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

interface TransactionEditorProps {
  visible: boolean;
  /** null = create a new one */
  transaction: Transaction | null;
  onClose: () => void;
  defaultAccountId?: string;
  /** Transactions currently loaded, used to apply a newly learned rule. */
  siblings?: Transaction[];
}

/**
 * Add or edit a transaction. When the category changes, offers to remember
 * the merchant as a rule and applies it to matching transactions in view.
 * The form mounts fresh each time it opens, so it always starts from the
 * transaction's current values.
 */
export function TransactionEditor(props: TransactionEditorProps) {
  const { accountsById, roleOf } = useFinance();
  if (!props.visible) return null;
  // A business's copy of someone's own row: read-only, theirs to change.
  if (props.transaction?.source === 'mirror') return <MirrorSheet transaction={props.transaction} onClose={props.onClose} />;
  // An accountant reads a business's money; only its owner or a bookkeeper changes it (firestore.rules). A row its
  // owner filed to another of their businesses only they change (rowEditable).
  if (props.transaction && !rowEditable(props.transaction, accountsById, roleOf)) {
    return <TransactionDetails transaction={props.transaction} visible={props.visible} onClose={props.onClose} />;
  }
  return <TransactionForm key={props.transaction?.id ?? 'new'} {...props} />;
}

/**
 * A transaction shown, not edited: on a business's account shared with the user as its accountant, or one its owner
 * filed to another of their businesses (filedElsewhere), which reads as that business, not the owner's own, even
 * where the user can't open it.
 */
function TransactionDetails({ transaction: t, visible, onClose }: { transaction: Transaction; visible: boolean; onClose: () => void }) {
  const { store, accountsById, categoriesById, businesses, roleOf } = useFinance();
  const [error, setError] = useState<string | null>(null);
  const account = accountsById.get(t.accountId);
  const owner = businessOf(t, accountsById, businesses);
  const elsewhere = filedElsewhere(t, account, roleOf);
  const ownerName = businesses.find((b) => b.id === account?.businessId)?.ownerName || 'the owner';
  const money = (cents: number) => formatMoney(cents, { currency: account?.currency });
  const category = (id: string | null) => (id ? (categoriesById.get(id)?.name ?? 'Deleted category') : 'Uncategorized');
  const lines: [string, string][] = [
    ['Date', formatDay(t.date)],
    ['Amount', money(t.amountCents)],
    ['Account', account?.name ?? 'Unknown account'],
    ['Belongs to', owner ? (businesses.find((b) => b.id === owner)?.name ?? 'A business') : elsewhere ? `Another of ${ownerName}’s businesses` : 'Personal'],
    ...(isSplit(t) ? t.splits!.map((p, i): [string, string] => ['Part ' + (i + 1), money(p.amountCents) + ' · ' + category(p.categoryId)]) : [['Category', category(t.categoryId)] as [string, string]]),
    ...(t.notes ? [['Notes', t.notes] as [string, string]] : []),
  ];

  // The accountant reads the business's receipts too (storage.rules), as MirrorSheet's "View receipt" does.
  async function viewReceipt() {
    if (!t.receiptId) return;
    setError(null);
    try {
      const url = await store.receiptUrl(t.receiptId);
      if (url) await Linking.openURL(url);
      else setError('The receipt isn’t there any more.');
    } catch {
      setError('The receipt couldn’t be opened. Check your connection and try again.');
    }
  }

  return (
    <Sheet visible={visible} onClose={onClose} title={t.description} footer={<Button label="Close" onPress={onClose} />}>
      {lines.map(([label, value]) => (
        <View key={label} style={styles.detailRow}>
          <ThemedText type="small" themeColor="textSecondary" style={{ width: 96 }}>
            {label}
          </ThemedText>
          <ThemedText type="small" tabular style={{ flex: 1 }}>
            {value}
          </ThemedText>
        </View>
      ))}
      {t.receiptId ? <Button size="sm" variant="ghost" label="View receipt" onPress={viewReceipt} style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }} /> : null}
      <InlineError message={error} />
      <ThemedText type="caption">{elsewhere ? `Filed to another of ${ownerName}’s businesses: only they can change it.` : READ_ONLY_NOTE}</ThemedText>
    </Sheet>
  );
}

function TransactionForm({ visible, transaction, onClose, defaultAccountId, siblings = [] }: TransactionEditorProps) {
  const { store, accounts: allAccounts, accountsById, categories, categoriesById, categoriesOf, businesses, roleOf, shared } = useFinance();
  // The accounts the user may add a row to (not a business's shared with them as its accountant), or move this one
  // to: within the business, for a bookkeeper; among the user's own, for their own money (moveTargets).
  const from = transaction ? accountsById.get(transaction.accountId) : undefined;
  const accounts = useMemo(() => moveTargets(allAccounts, from, roleOf), [allAccounts, from, roleOf]);
  const rulesOf = useRulesOf();
  const undo = useUndo();
  const [confirmFooter, confirm] = useSheetConfirm();
  const [description, setDescription] = useState(transaction?.description ?? '');
  const [amount, setAmount] = useState(transaction ? centsToInput(transaction.amountCents) : '');
  const [direction, setDirection] = useState<'out' | 'in'>(transaction && transaction.amountCents > 0 ? 'in' : 'out');
  const [date, setDate] = useState(transaction?.date ?? todayISO());
  // The screen's account for a new row, unless it's one the user can't add to (an accountant's).
  const [accountId, setAccountId] = useState<string | null>(
    transaction?.accountId ?? (accounts.some((a) => a.id === defaultAccountId) ? defaultAccountId : undefined) ?? accounts[0]?.id ?? null
  );
  const [categoryId, setCategoryId] = useState<string | null>(transaction?.categoryId ?? null);
  const [notes, setNotes] = useState(transaction?.notes ?? '');
  // The project it's a cost of (Projects screen); written only when changed, so one since deleted isn't cleared unseen.
  const { projects } = useProjects();
  const tag = transaction?.projectId ?? null;
  const [projectId, setProjectId] = useState<string | null>(tag);
  const projectIds = useMemo(() => new Set((projects ?? []).map((p) => p.id)), [projects]);
  // Another member's project on a shared business's row: shown as such, and left as it is (taggedByOthers).
  const othersTag = !!projects && !!transaction && taggedByOthers(transaction, accountsById, roleOf, projectIds);
  // Any project on money out the user may tag (taggable: their own, in CAD); otherwise only the one it's on, to take off.
  const canTag =
    !!projects &&
    direction === 'out' &&
    !!accountId &&
    taggable({ accountId, businessId: transaction?.businessId, source: transaction?.source ?? 'manual', currency: transaction?.currency }, accountsById, roleOf);
  const projectOptions = useMemo(
    () => [
      { value: '', label: 'None' },
      ...(projects ?? [])
        .filter((p) => (canTag ? !p.archived || p.id === tag : p.id === tag))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((p) => ({ value: p.id, label: p.name })),
    ],
    [projects, canTag, tag]
  );
  // One picked, then not offered (the row turned into money in, say), isn't saved: the row keeps its own.
  const pickedProject = projectOptions.some((o) => o.value === (projectId ?? '')) ? projectId : tag;
  const projectChanged = pickedProject !== tag;
  // Who the money belongs to, when the user picks it: '' personal, or a business. Null follows the account.
  const [pickedOwner, setPickedOwner] = useState<string | null>(null);
  // The row in parts (null: not split). A part's owner null follows the row's. A linked transfer isn't split.
  const [parts, setParts] = useState<PartDraft[] | null>(
    transaction && isSplit(transaction)
      ? transaction.splits!.map((s) => ({ amount: centsToInput(Math.abs(s.amountCents)), categoryId: s.categoryId, owner: s.businessId === undefined ? null : (s.businessId ?? '') }))
      : null
  );
  const [remember, setRemember] = useState(true);
  const [pattern, setPattern] = useState(transaction ? rulePatternFor(transaction.description) : '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // A ref as well as state: a second click can land before the re-render that disables Delete.
  const removing = useRef(false);
  const [deleting, setDeleting] = useState(false);
  // What the form opened with, so closing it by accident (the backdrop, Esc, Back) can ask before losing edits.
  const draft = JSON.stringify([description, amount, direction, date, accountId, categoryId, notes, pickedOwner, parts, projectId]);
  const [opened] = useState(draft);
  const dirty = draft !== opened;

  // A new transaction's ID, made once per form: a double tap, or Save again after a failed one, writes the same
  // document rather than adding a second row. A press while saving, or after, does nothing, as `saving` can't
  // ensure: state set in a press shows only after the next render. As CategoryForm in Settings.
  const [newId] = useState(manualId);
  const savingNow = useRef(false);

  // A split row's categories are its parts': no rule is learned from it.
  const categoryChanged = !!transaction && !parts && categoryId !== transaction.categoryId && categoryId !== null;
  const cleanPattern = normalizePattern(pattern);
  // Whose money it is: what the user picked, else the transaction's own setting, else its account's.
  const ownerOf = (t: Pick<Transaction, 'accountId' | 'businessId'>) => businessOf(t, accountsById, businesses) ?? '';
  const shownOwnerIn = (id: string) => ownerOf({ accountId: id, businessId: transaction?.accountId === id ? transaction?.businessId : undefined });
  const owner = pickedOwner ?? (accountId ? shownOwnerIn(accountId) : '');
  // Whose the money can be, given the account's business and the user's role in it (ownerChoices).
  const accountBusiness = businesses.find((b) => b.id === (accountId ? accountsById.get(accountId)?.businessId : undefined));
  const choices = ownerChoices(accountBusiness, businesses, owner);
  // Whose categories and rules file money of this owner on this account: never another person's (filingBusiness).
  const filingFor = (o: string, account = accountId) => filingBusiness(o, account ? accountsById.get(account) : undefined, roleOf);
  const filing = filingFor(owner);
  // Remember is offered only where a rule may be learned (learnsRules): not from a business owner's own money on its
  // account, where the user keeps the books.
  const learning = categoryChanged && learnsRules(owner, accountId ? accountsById.get(accountId) : undefined, roleOf);
  // A category the new owner can't use goes (a business's meals on personal money would count nowhere), and so does
  // one not among those their money is filed with (filingBusiness): another person's, which theirs can't count, and
  // which the picker wouldn't show.
  const keepCategoryFor = (next: string, account: string | null) => {
    const keeps = (id: string | null, o: string) => !id || categoriesOf(filingFor(o, account)).some((c) => c.id === id);
    if (!categoryFitsOwner(categoryId, next || null, categoriesById) || !keeps(categoryId, next)) setCategoryId(null);
    // Parts that follow the row's owner too, and any part whose filing moves with the account.
    setParts((ps) => ps && ps.map((p) => ((p.owner === null && !categoryFitsOwner(p.categoryId, next || null, categoriesById)) || !keeps(p.categoryId, p.owner ?? next) ? { ...p, categoryId: null } : p)));
  };
  const pickOwner = (next: string) => {
    setPickedOwner(next);
    keepCategoryFor(next, accountId);
  };
  const pickAccount = (id: string) => {
    setAccountId(id);
    keepCategoryFor(pickedOwner ?? shownOwnerIn(id), id);
  };
  const matching = useMemo(() => {
    if (!transaction || !learning || !remember || cleanPattern.length < 3) return [];
    // Only the same person's money, on rows the user may change (sameMoneyRows).
    const candidates = sameMoneyRows(siblings, accountId ? accountsById.get(accountId) : undefined, accountsById, roleOf);
    return rowsToRefile(candidates, transaction, cleanPattern, owner || null, accountsById, businesses);
  }, [learning, remember, cleanPattern, siblings, transaction, accountsById, businesses, owner, accountId, roleOf]);

  async function save() {
    if (savingNow.current) return;
    const cents = parseUserMoney(amount);
    const isoDate = parseDate(date, 'YMD');
    if (!description.trim()) return setError('Add a description.');
    // $0.00 only on an edit: a CSV can import one, and it still needs a category.
    if (cents == null || (cents === 0 && !transaction)) return setError('Enter an amount, like 24.99.');
    if (!isoDate) return setError('Pick a date (YYYY-MM-DD).');
    if (!accountId) return setError('Pick an account (add one on the Accounts tab first).');

    // `|| 0`: -0 would be stored as a double, which the rules reject.
    const amountCents = direction === 'out' ? -cents || 0 : cents;
    const split = parts ? toSplits(parts, direction) : null;
    if (split) {
      const problem = splitProblem(split, amountCents);
      if (problem) return setError(problem);
    }
    // Parts replace the row's own category; an empty list ends a split (a field can't be removed in a patch).
    const splitPatch = split ? { splits: split, categoryId: null } : transaction?.splits?.length ? { splits: [] } : {};
    savingNow.current = true;
    setSaving(true);
    setError(null);
    try {
      if (transaction) {
        await store.updateTransaction(transaction.id, {
          description: description.trim(),
          amountCents,
          date: isoDate,
          accountId,
          categoryId,
          notes,
          ...ownerPatch(transaction, accountId, owner || null, accountsById, businesses),
          ...splitPatch,
          ...(projectChanged ? { projectId: pickedProject } : {}),
        });
        if (learning && remember && cleanPattern.length >= 3) {
          // Saved for the side its category is on, next to the other side's rule for this merchant; with a business's
          // money, in its space (shared businesses), and the rule it replaces is found among the same person's.
          const side = ruleSide(categoryId!, categoriesById);
          const replaced = rulesOf(filing).find((r) => r.id === ruleId(cleanPattern, side));
          const refiled = matching.map((t) => ({ id: t.id, categoryId: t.categoryId }));
          await store.saveRule(cleanPattern, categoryId!, side, filing);
          if (refiled.length) await store.recategorize(refiled.map((t) => t.id), categoryId);
          const name = categoriesById.get(categoryId!)?.name ?? 'that category';
          // The edit itself stays; Undo takes back the rule and what it re-filed.
          undo({
            message: refiled.length
              ? `Remembered ${cleanPattern} as ${name}, and filed ${refiled.length} more like it`
              : `Remembered ${cleanPattern} as ${name}`,
            undo: () => undoRule(store, cleanPattern, side, replaced, refiled, filing),
          });
        }
      } else {
        await store.addTransactions([
          {
            id: newId,
            accountId,
            date: isoDate,
            amountCents,
            description: description.trim(),
            categoryId,
            notes,
            source: 'manual',
            ...ownerPatch(null, accountId, owner || null, accountsById, businesses),
            ...(pickedProject ? { projectId: pickedProject } : {}),
          },
        ]);
      }
      onClose();
    } catch (e) {
      savingNow.current = false;
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  }

  /**
   * Deleted now, so it's gone everywhere at once and stays gone; Undo adds it back (deleteTransaction). A row with
   * a receipt asks first instead: its receipt is deleted with it, which Undo couldn't bring back. deleteTransaction
   * asks, once it has read the row: `transaction` is the copy the editor opened with, so it lacks a receipt read
   * here since.
   *
   * One at a time: a second delete would read the other side of a transfer after the first freed it, and its
   * Undo, which replaces the first's, would link that side back with the category it was freed to.
   */
  async function remove() {
    if (!transaction || removing.current) return;
    removing.current = true;
    setDeleting(true);
    try {
      const putBack = await deleteTransaction(store, transaction, categories, () =>
        confirm({
          title: 'Delete transaction?',
          message: `“${transaction.description}” will be removed, with its receipt. If it came from a CSV, re-importing that file will bring it back (without the receipt).`,
          confirmLabel: 'Delete',
          destructive: true,
        })
      );
      if (putBack === 'cancelled') return;
      onClose();
      // A row with a receipt (putBack null) took it with it: nothing to undo.
      undo({ message: `Deleted “${transaction.description}”${putBack ? '' : ' and its receipt'}`, undo: putBack ?? undefined });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not delete.');
    } finally {
      removing.current = false;
      setDeleting(false);
    }
  }

  async function unlinkTransfer() {
    if (!transaction) return;
    try {
      await unlink(store, transaction, categories);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not unlink.');
    }
  }

  /**
   * "Moved to another of my accounts": the other side added there and linked, as the Transfers review's "Add the other
   * side" does, for any row, not only those the review lists (looksLikeOwnTransfer): a TFSA deposit paid as a
   * pre-authorized debit to the institution reads like a bill. Where it may go is as there (canTargetAccount), and
   * "Do this every time" only where an auto-transfer may fill (canAutoTransferTo).
   */
  const sideTargets = useMemo(() => (from ? allAccounts.filter((a) => canTargetAccount(from, a, roleOf)) : []), [allAccounts, from, roleOf]);
  const offersSide =
    !!transaction &&
    !transaction.transferId &&
    !transaction.notTransfer &&
    !isSplit(transaction) &&
    !parts &&
    transaction.amountCents !== 0 &&
    transaction.source !== 'transfer' &&
    !isMirror(transaction) &&
    sideTargets.length > 0;
  const [sidePicking, setSidePicking] = useState(false);
  const [addingSide, setAddingSide] = useState(false);

  async function addSide(target: Account, pattern: string | null) {
    if (!transaction || !from) return;
    setAddingSide(true);
    setError(null);
    try {
      const done = await addOtherSideEveryTime(store, transaction, target, pattern, { accountsById, categories, businesses, roleOf, shared });
      onClose();
      if (pattern && done) reportEveryTime(undo, transaction, from.name, target.name, pattern, done);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t add the other side.');
    } finally {
      setAddingSide(false);
    }
  }

  async function suggestTransferAgain() {
    if (!transaction) return;
    await store.updateTransaction(transaction.id, { notTransfer: false });
    onClose();
  }

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dirty={dirty}
      onSubmit={save}
      title={transaction ? 'Edit transaction' : 'Add transaction'}
      footer={
        confirmFooter ?? (
          <>
            {transaction ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} loading={deleting} style={{ marginRight: 'auto' }} /> : null}
            <Button label="Cancel" onPress={onClose} />
            <Button label="Save" variant="primary" onPress={save} loading={saving} shortcut="Mod+Enter" />
          </>
        )
      }>
      <TextField
        label="Description"
        value={description}
        onChangeText={setDescription}
        onSubmitEditing={save}
        placeholder="e.g. Loblaws"
        maxLength={MAX_DESCRIPTION_LENGTH}
      />
      <ChipGroup
        options={[
          { value: 'out', label: 'Money out' },
          { value: 'in', label: 'Money in' },
        ]}
        value={direction}
        onChange={setDirection}
      />
      <View style={styles.twoCol}>
        <TextField
          label="Amount"
          prefix="$"
          value={amount}
          onChangeText={setAmount}
          onSubmitEditing={save}
          inputMode="decimal"
          placeholder="0.00"
          style={styles.twoColItem}
        />
        <View style={[styles.twoColItem, { gap: Spacing.two }]}>
          <DateField label="Date" value={date} onChange={setDate} onSubmit={save} />
          <ChipGroup
            options={[
              { value: 'today', label: 'Today' },
              { value: 'yesterday', label: 'Yesterday' },
            ]}
            value={date === todayISO() ? 'today' : date === addDays(todayISO(), -1) ? 'yesterday' : null}
            onChange={(day) => setDate(day === 'today' ? todayISO() : addDays(todayISO(), -1))}
          />
        </View>
      </View>
      {accounts.length > 1 || !transaction ? (
        <ChipGroup label="Account" options={accounts.map((a) => ({ value: a.id, label: a.name }))} value={accountId} onChange={pickAccount} />
      ) : null}
      {businesses.length ? <ChipGroup label="Belongs to" options={choices} value={owner} onChange={pickOwner} /> : null}
      {parts ? (
        <SplitParts parts={parts} onChange={setParts} rowOwner={owner} choices={choices} filingFor={filingFor} totalCents={parseUserMoney(amount) ?? 0} onUnsplit={() => setParts(null)} />
      ) : (
      <View style={{ gap: 6 }}>
        <ThemedText type="smallBold">Category</ThemedText>
        <CategoryPicker value={categoryId} onChange={setCategoryId} groups={categoryGroupsFor(owner || null)} businessId={filing} />
        {/* A linked transfer is one movement of money; it isn't split. */}
        {transaction && !transaction.transferId ? (
          <Button
            size="sm"
            variant="ghost"
            label="Split into parts"
            onPress={() => setParts([{ amount: amount, categoryId, owner: null }, { amount: '', categoryId: null, owner: null }])}
            style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }}
          />
        ) : null}
      </View>
      )}
      {learning ? (
        <View style={styles.rememberBox}>
          <ChipGroup
            multiple
            options={[{ value: 'remember', label: 'Remember this for similar transactions' }]}
            value={remember ? ['remember'] : []}
            onChange={() => setRemember((r) => !r)}
          />
          {remember ? (
            <TextField
              label="When the description contains"
              value={pattern}
              onChangeText={setPattern}
              onSubmitEditing={save}
              autoCapitalize="characters"
              maxLength={MAX_DESCRIPTION_LENGTH}
              hint={
                matching.length
                  ? `Also updates ${matching.length} matching transaction${matching.length === 1 ? '' : 's'} on screen.`
                  : 'Future imports with this text get the same category.'
              }
              error={pattern.trim().length > 0 && cleanPattern.length < 3 ? 'Use at least 3 letters or numbers.' : null}
            />
          ) : null}
        </View>
      ) : null}
      {/* A linked transfer isn't split, so a receipt can't split it either. */}
      {transaction && !transaction.transferId ? (
        <ReceiptSection
          transaction={transaction}
          owner={owner}
          amountCents={(direction === 'out' ? -1 : 1) * (parseUserMoney(amount) ?? 0)}
          onSplit={(split) => setParts(split.map((p) => ({ amount: centsToInput(Math.abs(p.amountCents)), categoryId: p.categoryId, owner: null })))}
        />
      ) : null}
      {othersTag ? (
        <ThemedText type="small" themeColor="textSecondary">
          Project: someone else’s on this business, not yours. It stays as it is.
        </ThemedText>
      ) : projectOptions.length > 1 ? (
        <ChipGroup label="Project" scroll options={projectOptions} value={pickedProject && projectOptions.some((o) => o.value === pickedProject) ? pickedProject : ''} onChange={(v) => setProjectId(v || null)} />
      ) : null}
      <TextField label="Notes" value={notes} onChangeText={setNotes} multiline placeholder="Optional" maxLength={MAX_NOTES_LENGTH} />
      {transaction?.transferId ? (
        <View style={styles.rememberBox}>
          <ThemedText type="small" themeColor="textSecondary">
            {isCreatedSide(transaction.id)
              ? 'Added as the other side of a transfer. Unlinking keeps it here as a transaction of its own.'
              : isCreatedSide(transaction.transferId)
                ? 'A transfer: its other side was added to the other account by hand. Unlinking or deleting this one keeps that side.'
                : 'A transfer between two of your accounts, linked to its other side.'}
          </ThemedText>
          <Button size="sm" label="Unlink" onPress={unlinkTransfer} style={{ alignSelf: 'flex-start' }} />
        </View>
      ) : null}
      {offersSide && from ? (
        <View style={styles.rememberBox}>
          {sidePicking ? (
            <OtherSidePicker
              t={transaction}
              sourceName={from.name}
              targets={sideTargets}
              remembers={(a) => canAutoTransferTo(from, a, roleOf)}
              busy={addingSide}
              onAdd={(target, pattern) => void addSide(target, pattern)}
              onCancel={() => setSidePicking(false)}
            />
          ) : (
            <>
              {/* The stored row's side is added, and the sheet closes: edits made here first would be lost. */}
              <ThemedText type="small" themeColor="textSecondary">
                Money {transaction.amountCents < 0 ? 'to' : 'from'} another account you track here, like a TFSA deposit? Add its other side
                there and link the two{dirty ? ', once you’ve saved or cancelled your changes.' : '.'}
              </ThemedText>
              <Button
                size="sm"
                label={transaction.amountCents < 0 ? 'Moved to another of my accounts…' : 'Moved from another of my accounts…'}
                disabled={dirty}
                onPress={() => setSidePicking(true)}
                style={{ alignSelf: 'flex-start' }}
              />
            </>
          )}
        </View>
      ) : null}
      {transaction?.notTransfer ? (
        <View style={styles.rememberBox}>
          <ThemedText type="small" themeColor="textSecondary">
            You said this isn’t a transfer, so it’s never suggested as one.
          </ThemedText>
          <Button size="sm" label="Suggest it as a transfer again" onPress={suggestTransferAgain} style={{ alignSelf: 'flex-start' }} />
        </View>
      ) : null}
      <InlineError message={error} />
    </Sheet>
  );
}

/* ------------------------------------------------------------- SplitParts */

interface PartDraft {
  amount: string;
  categoryId: string | null;
  /** '' personal, a business's ID, or null: the row's owner. */
  owner: string | null;
}

/** The parts as stored: signed like the row, a part's owner only when it isn't the row's. */
function toSplits(parts: PartDraft[], direction: 'out' | 'in'): Split[] {
  return parts.map((p) => {
    const cents = parseUserMoney(p.amount) ?? 0;
    return {
      amountCents: direction === 'out' ? -cents || 0 : cents,
      categoryId: p.categoryId,
      ...(p.owner !== null && { businessId: p.owner || null }),
    };
  });
}

/** A row's parts, each with an amount, a category and (with a business) whose money it is. */
function SplitParts({
  parts,
  onChange,
  rowOwner,
  choices,
  filingFor,
  totalCents,
  onUnsplit,
}: {
  parts: PartDraft[];
  onChange: (parts: PartDraft[]) => void;
  rowOwner: string;
  /** Whose a part can be, as for the row (ownerChoices). */
  choices: { value: string; label: string }[];
  /** Whose categories file a part of this owner (filingBusiness, on the row's account). */
  filingFor: (owner: string) => string | null;
  totalCents: number;
  onUnsplit: () => void;
}) {
  const { categoriesById, categoriesOf, businesses } = useFinance();
  const left = remainder(parts.map((p) => ({ amountCents: parseUserMoney(p.amount) ?? 0 })), totalCents);
  const update = (i: number, patch: Partial<PartDraft>) => onChange(parts.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  return (
    <View style={{ gap: Spacing.two }}>
      <ThemedText type="smallBold">Split into parts</ThemedText>
      {parts.map((p, i) => {
        const partOwner = p.owner ?? rowOwner;
        return (
          <View key={i} style={styles.rememberBox}>
            <View style={styles.twoCol}>
              <TextField label={`Part ${i + 1}`} prefix="$" value={p.amount} onChangeText={(amount) => update(i, { amount })} inputMode="decimal" placeholder="0.00" style={styles.twoColItem} />
              {parts.length > 2 ? (
                <Button size="sm" variant="ghost" icon="delete" accessibilityLabel={`Remove part ${i + 1}`} onPress={() => onChange(parts.filter((_, j) => j !== i))} style={{ alignSelf: 'flex-end' }} />
              ) : null}
            </View>
            {businesses.length ? (
              <ChipGroup
                label="Belongs to"
                options={[
                  { value: 'row', label: 'Same as the row' },
                  ...choices,
                  // A part's own owner stays shown, even where it couldn't be picked now.
                  ...(p.owner && !choices.some((c) => c.value === p.owner) ? businesses.filter((b) => b.id === p.owner).map((b) => ({ value: b.id, label: b.name })) : []),
                ]}
                value={p.owner ?? 'row'}
                onChange={(v) => {
                  const owner = v === 'row' ? null : v;
                  // A category the part's new owner can't use goes, or one not among theirs, as for the whole row.
                  const next = owner ?? rowOwner;
                  const keeps = !p.categoryId || (categoryFitsOwner(p.categoryId, next || null, categoriesById) && categoriesOf(filingFor(next)).some((c) => c.id === p.categoryId));
                  update(i, { owner, ...(!keeps && { categoryId: null }) });
                }}
              />
            ) : null}
            <CategoryPicker value={p.categoryId} onChange={(categoryId) => update(i, { categoryId })} groups={categoryGroupsFor(partOwner || null)} businessId={filingFor(partOwner)} />
          </View>
        );
      })}
      <ThemedText type="small" themeColor={left === 0 ? 'textSecondary' : 'text'}>
        {left === 0 ? 'The parts add up to the whole amount.' : `${formatMoney(Math.abs(left))} ${left > 0 ? 'left to assign' : 'too much'}.`}
      </ThemedText>
      <View style={{ flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' }}>
        <Button
          size="sm"
          icon="add"
          label="Add a part"
          onPress={() => onChange([...parts, { amount: left > 0 ? centsToInput(left) : '', categoryId: null, owner: null }])}
          disabled={parts.length >= MAX_SPLITS}
        />
        <Button size="sm" variant="ghost" label="Don’t split" onPress={onUnsplit} />
      </View>
    </View>
  );
}

/* ---------------------------------------------------------- AccountEditor */

interface AccountEditorProps {
  visible: boolean;
  account: Account | null;
  /** The account's balance now (stored plus the transactions since), shown instead of the stored one. */
  balanceNowCents?: number;
  onClose: () => void;
  /** Gets the type too: a listener on accounts may not have seen the new one yet. */
  onSaved?: (id: string, type: Account['type']) => void;
}

export function AccountEditor(props: AccountEditorProps) {
  if (!props.visible) return null;
  return <AccountForm key={props.account?.id ?? 'new'} {...props} />;
}

function AccountForm({ visible, account, balanceNowCents, onClose, onSaved }: AccountEditorProps) {
  const { store, businesses, shared, roleOf } = useFinance();
  // Moving an account into a business needs its owner or a bookkeeper; out of one, its owner (the moveAccount function).
  const inBusiness = account?.businessId && businesses.some((b) => b.id === account.businessId) ? account.businessId : null;
  const canMove = !inBusiness || roleOf(inBusiness) === 'owner';
  const movable = businesses.filter((b) => b.role === 'owner' || b.role === 'editor');
  const [confirmFooter, confirm] = useSheetConfirm();
  const [name, setName] = useState(account?.name ?? '');
  const [institution, setInstitution] = useState(account?.institution ?? '');
  // '' = personal. A business deleted since shows as personal.
  const [businessId, setBusinessId] = useState(account?.businessId && businesses.some((b) => b.id === account.businessId) ? account.businessId : '');
  const [type, setType] = useState<Account['type']>(account?.type ?? 'chequing');
  const [currency, setCurrency] = useState<Account['currency']>(account?.currency ?? 'CAD');
  // The figure shown at first, and whether it was typed in or its sign flipped: untouched, the stored
  // balance is saved as it was (editedBalanceUpdatedAt).
  const [shownCents] = useState(account ? (balanceNowCents ?? account.balanceCents) : 0);
  const [balance, setBalance] = useState(account ? centsToInput(shownCents) : '');
  const [balanceNegative, setBalanceNegative] = useState(shownCents < 0);
  const [balanceTouched, setBalanceTouched] = useState(false);
  // The day the balance is as of: today's at first. Picking an earlier one (a statement's opening balance) makes
  // every transaction after it count on top, however late it's imported.
  const today = todayISO();
  const [asOf, setAsOf] = useState(today);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const draft = JSON.stringify([name, institution, businessId, type, currency, balance, balanceNegative, asOf]);
  const [opened] = useState(draft);

  const liability = isLiability({ type });

  async function save() {
    if (!name.trim()) return setError('Give the account a name.');
    const cents = balance.trim() ? parseUserMoney(balance) : 0;
    if (cents == null) return setError('Balance should be a number, like 1250.00.');
    // A day other than today: parsed, never later than today, and with the balance typed for it (the one shown is today's).
    const day = asOf === today ? today : parseDate(asOf, 'YMD');
    if (!day) return setError('Pick the day the balance is from (YYYY-MM-DD).');
    if (day > today) return setError('The balance’s day can’t be after today.');
    const pastDay = day !== today;
    if (pastDay && !balanceTouched) return setError(`Type the balance as it was at the end of ${formatDay(day)}.`);
    const balanceCents = editedBalanceToSave(account, editedBalanceCents(cents, balanceNegative), balanceTouched);
    // Shared businesses: another owner means another space, and the account moves there with all its money.
    const before = account?.businessId && businesses.some((b) => b.id === account.businessId) ? account.businessId : '';
    if (account && shared && businessId !== before) {
      const to = businesses.find((b) => b.id === businessId);
      const ok = await confirm({
        title: `Move ${account.name} to ${to ? to.name : 'your personal accounts'}?`,
        message: `Its transactions, imports and receipts move with it${to ? `, and anyone ${to.name} is shared with will see them` : ''}. It takes a moment.`,
        confirmLabel: 'Move it',
      });
      if (!ok) return;
    }
    setSaving(true);
    try {
      const id = await store.saveAccount({
        id: account?.id,
        name: name.trim(),
        institution: institution.trim(),
        type,
        currency,
        balanceCents,
        balanceUpdatedAt: editedBalanceUpdatedAt(account, balanceCents, !!balance.trim(), Date.now(), balanceTouched, shownCents, pastDay ? day : undefined),
        businessId: businessId || null,
      });
      onSaved?.(id, type);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dirty={draft !== opened}
      title={account ? 'Edit account' : 'Add account'}
      footer={
        confirmFooter ?? (
          <>
            <Button label="Cancel" onPress={onClose} />
            <Button label="Save" variant="primary" onPress={save} loading={saving} />
          </>
        )
      }>
      <TextField label="Name" value={name} onChangeText={setName} placeholder="e.g. Everyday Chequing" maxLength={MAX_NAME_LENGTH} />
      <TextField label="Bank or institution" value={institution} onChangeText={setInstitution} placeholder="e.g. TD, RBC, Wealthsimple" maxLength={MAX_NAME_LENGTH} />
      <ChipGroup
        label="Type"
        options={(Object.keys(ACCOUNT_TYPE_LABELS) as Account['type'][]).map((t) => ({ value: t, label: ACCOUNT_TYPE_LABELS[t] }))}
        value={type}
        onChange={setType}
      />
      <ChipGroup
        label="Currency"
        options={[
          { value: 'CAD', label: 'CAD' },
          { value: 'USD', label: 'USD' },
        ]}
        value={currency}
        onChange={setCurrency}
      />
      {businesses.length && canMove ? (
        <ChipGroup
          label="Belongs to"
          options={[{ value: '', label: 'Personal' }, ...movable.map((b) => ({ value: b.id, label: b.name }))]}
          value={businessId}
          onChange={setBusinessId}
        />
      ) : inBusiness ? (
        <ThemedText type="small" themeColor="textSecondary">
          Belongs to {businesses.find((b) => b.id === inBusiness)?.name}. Only its owner can move it out.
        </ThemedText>
      ) : null}
      <TextField
        label={
          liability ? (balanceNegative ? 'Amount in credit' : 'Amount owed') : asOf === today ? 'Current balance' : 'Balance'
        }
        prefix="$"
        value={balance}
        onChangeText={(text) => {
          setBalance(text);
          setBalanceTouched(true);
        }}
        inputMode="decimal"
        placeholder="0.00"
        hint="Set it once: transactions you import after its day are added to it."
      />
      <ChipGroup
        multiple
        options={[{ value: 'neg', label: liability ? 'In credit (the bank owes you)' : 'Balance is overdrawn (negative)' }]}
        value={balanceNegative ? ['neg'] : []}
        onChange={() => {
          setBalanceNegative((v) => !v);
          setBalanceTouched(true);
        }}
      />
      <View style={{ gap: Spacing.two }}>
        <DateField label="As of the end of" value={asOf} onChange={setAsOf} onSubmit={save} />
        <ChipGroup options={[{ value: 'today', label: 'Today' }]} value={asOf === today ? 'today' : null} onChange={() => setAsOf(today)} />
        <ThemedText type="small" themeColor="textSecondary">
          From a statement? Type its opening balance and pick the day before its first day: everything you import from then on counts.
        </ThemedText>
      </View>
      {currency === 'USD' ? (
        <ThemedText type="small" themeColor="textSecondary">
          USD accounts are tracked separately and don’t count toward your CAD budget (no currency conversion yet).
        </ThemedText>
      ) : null}
      {account ? <AutoTransfersSection accountId={account.id} /> : null}
      <InlineError message={error} />
    </Sheet>
  );
}

/* ----------------------------------------------------------- Category row */

export function CategorySpendRow({ category, spentCents, onPress }: { category: Category; spentCents: number; onPress?: () => void }) {
  const theme = useTheme();
  const limit = category.monthlyLimitCents;
  const over = limit != null && spentCents > limit;
  const ratio = limit ? Math.min(spentCents / limit, 1) : 0;
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : undefined}
      // A row to tap is a full touch target tall; a row only to read stays compact.
      style={({ pressed }) => [styles.spendRow, onPress && styles.spendRowTappable, pressed && { opacity: 0.7 }]}>
      <View style={styles.spendTop}>
        <View style={[styles.dot, { backgroundColor: groupColor(theme, category.group) }]} />
        <ThemedText style={styles.flex} numberOfLines={1}>
          {category.name}
        </ThemedText>
        <ThemedText tabular style={{ fontWeight: 600 }}>
          {formatMoney(spentCents)}
        </ThemedText>
        {limit != null ? (
          <ThemedText type="small" themeColor="textSecondary" tabular>
            / {formatMoney(limit, { compact: true })}
          </ThemedText>
        ) : onPress ? (
          <Icon name="edit" size={14} color={theme.textMuted} />
        ) : null}
      </View>
      {limit != null ? (
        <View style={styles.spendMeter}>
          <View style={[styles.spendTrack, { backgroundColor: theme.track }]}>
            <View style={{ width: `${ratio * 100}%`, height: '100%', borderRadius: 3, backgroundColor: over ? theme.critical : groupColor(theme, category.group) }} />
          </View>
          {over ? (
            <ThemedText type="caption" style={{ color: theme.criticalText }}>
              {formatMoney(spentCents - limit, { compact: true })} over
            </ThemedText>
          ) : null}
        </View>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  detailRow: { flexDirection: 'row', gap: Spacing.two, alignItems: 'flex-start' },
  flex: { flex: 1 },
  monthSwitcher: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  monthLabel: { minWidth: 130, textAlign: 'center' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    paddingHorizontal: Spacing.three,
    paddingVertical: 12,
    minHeight: 56,
  },
  rowMain: { flex: 1, minWidth: 0, gap: 2 },
  rowMeta: { flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 },
  categoryLabel: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  colDate: { width: 64 },
  colDesc: { flex: 3, minWidth: 0 },
  colCategory: { flex: 2, minWidth: 0 },
  colAccount: { flex: 1.5, minWidth: 0 },
  colAmount: { minWidth: 96, textAlign: 'right' },
  twoCol: { flexDirection: 'row', gap: Spacing.three, flexWrap: 'wrap' },
  twoColItem: { flex: 1, minWidth: 140 },
  rememberBox: { gap: Spacing.two },
  spendRow: { gap: 6, paddingVertical: 6 },
  spendRowTappable: { minHeight: 44, justifyContent: 'center' },
  spendTop: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  spendMeter: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingLeft: 16 },
  spendTrack: { flex: 1, height: 6, borderRadius: 3, overflow: 'hidden' },
});
