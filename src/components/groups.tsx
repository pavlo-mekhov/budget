import { useEffect, useMemo, useState } from 'react';
import { Platform, Share, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Button, ChipGroup, DateField, Divider, InlineError, Sheet, TextField } from '@/components/ui';
import { useSheetConfirm } from '@/components/confirm';
import { useUndo } from '@/components/undo-toast';
import { Spacing } from '@/constants/theme';
import { afterSheetsClose } from '@/hooks/use-back-to-close';
import { useFinance } from '@/data/finance';
import { deleteGroupDocs, putGroupDocs } from '@/data/group-actions';
import type { GroupData } from '@/data/groups';
import { useGroups } from '@/data/groups';
import { addMonths, formatMonth, monthKey, todayISO } from '@/lib/dates';
import {
  allocate,
  BASIS_POINTS,
  billDate,
  billExpense,
  equalSplit,
  JOIN_LINK_DAYS,
  linkOpen,
  MAX_GROUP_CATEGORY,
  MAX_GROUP_CENTS,
  MAX_GROUP_NAME,
  MAX_GROUP_TEXT,
  MAX_PARTIES,
  MAX_SHARES,
  newGroupDocId,
  newPartyId,
  partiesOf,
  sharesOf,
  splitParties,
  splitProblem,
  type Bill,
  type Debt,
  type Group,
  type GroupExpense,
  type JoinLink,
  type Party,
  type PartyId,
  type Settlement,
  type SplitMode,
  type SplitRule,
} from '@/lib/groups';
import { centsToInput, formatMoney, parseUserMoney } from '@/lib/money';

/** Categories offered before a group has its own. */
const STARTER_CATEGORIES = ['Rent', 'Utilities', 'Groceries', 'Household', 'Internet', 'Equipment', 'Software'];

const MODE_OPTIONS: { value: SplitMode; label: string }[] = [
  { value: 'equal', label: 'Equally' },
  { value: 'percent', label: 'By %' },
  { value: 'shares', label: 'By shares' },
  { value: 'exact', label: 'Exact amounts' },
];

/** Web only: copy to the clipboard where the browser allows it. */
const clipboard = Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null;
const canShare = Platform.OS !== 'web' || (typeof navigator !== 'undefined' && typeof navigator.share === 'function');

const errorText = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

/** The parties a new cost can name: everyone not marked inactive, and any `keep` (already on the one being edited). */
function activeParties(group: Group, keep: PartyId[] = []) {
  return partiesOf(group).filter((p) => !p.inactive || keep.includes(p.id));
}

/** The labels a group has used, then the starters, without repeats. */
function categoriesOf(data: GroupData): string[] {
  const used = [...(data.expenses ?? []).map((e) => e.category), ...(data.bills ?? []).map((b) => b.category)].filter(Boolean);
  const counts = new Map<string, number>();
  for (const c of used) counts.set(c, (counts.get(c) ?? 0) + 1);
  const mine = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b));
  return [...new Set([...mine, ...STARTER_CATEGORIES])].slice(0, 10);
}

/* ------------------------------------------------------------- split editor */

/** A split rule as the editor's text fields hold it. */
function partsText(rule: SplitRule): Record<PartyId, string> {
  return Object.fromEntries(
    Object.entries(rule.parts).map(([id, n]) => [id, rule.mode === 'percent' ? String(n / 100) : rule.mode === 'exact' ? centsToInput(n) : String(n)])
  );
}

/** A fresh rule in `mode` for these parties: an even split of whatever it splits. */
function startRule(mode: SplitMode, ids: PartyId[], cents: number | null): SplitRule {
  if (mode === 'equal') return equalSplit(ids);
  if (mode === 'shares') return { mode, parts: Object.fromEntries(ids.map((id) => [id, 1])) };
  if (mode === 'percent') return { mode, parts: allocate(BASIS_POINTS, Object.fromEntries(ids.map((id) => [id, 1]))) };
  return { mode, parts: allocate(cents ?? 0, Object.fromEntries(ids.map((id) => [id, 1]))) };
}

/**
 * Who shares a cost, and how: equally among those ticked, or by percent, shares or exact amounts. `cents`: the cost
 * (null: no amount yet, as for a group's default), for exact amounts and the preview of each share. `noExact`: a
 * split for no one amount (a group's usual split), which exact amounts can't be.
 */
export function SplitEditor({
  parties,
  value,
  onChange,
  cents,
  noExact,
}: {
  parties: (Party & { id: PartyId })[];
  value: SplitRule;
  onChange: (rule: SplitRule) => void;
  cents: number | null;
  noExact?: boolean;
}) {
  const [texts, setTexts] = useState(() => partsText(value));
  const included = splitParties(value);
  const shares = cents ? sharesOf(value, cents) : null;

  function setMode(mode: SplitMode) {
    const rule = startRule(mode, included.length ? included : parties.map((p) => p.id), cents);
    setTexts(partsText(rule));
    onChange(rule);
  }

  function toggle(id: PartyId) {
    const ids = included.includes(id) ? included.filter((x) => x !== id) : [...included, id];
    onChange(equalSplit(ids));
  }

  function type(id: PartyId, text: string) {
    setTexts((t) => ({ ...t, [id]: text }));
    let n: number | null;
    if (value.mode === 'exact') n = text.trim() ? parseUserMoney(text) : 0;
    else if (value.mode === 'percent') n = text.trim() ? Math.round(Number(text.replace(',', '.')) * 100) : 0;
    else n = text.trim() ? Number(text) : 0;
    const ok = n != null && Number.isInteger(n) && n >= 0 && n <= (value.mode === 'shares' ? MAX_SHARES : value.mode === 'percent' ? BASIS_POINTS : MAX_GROUP_CENTS);
    onChange({ mode: value.mode, parts: { ...value.parts, [id]: ok ? n! : -1 } });
  }

  const suffix = value.mode === 'percent' ? '%' : value.mode === 'shares' ? 'shares' : '';
  return (
    <View style={{ gap: Spacing.two }}>
      <ChipGroup<SplitMode> label="Split" options={noExact ? MODE_OPTIONS.filter((o) => o.value !== 'exact') : MODE_OPTIONS} value={value.mode} onChange={setMode} />
      {value.mode === 'equal' ? (
        <ChipGroup<PartyId> multiple options={parties.map((p) => ({ value: p.id, label: p.name }))} value={included} onChange={toggle} />
      ) : (
        parties.map((p) => (
          <View key={p.id} style={styles.splitRow}>
            <TextField
              label={p.name}
              value={texts[p.id] ?? ''}
              onChangeText={(t) => type(p.id, t)}
              inputMode={value.mode === 'shares' ? 'numeric' : 'decimal'}
              keyboardType={value.mode === 'shares' ? 'number-pad' : 'decimal-pad'}
              prefix={value.mode === 'exact' ? '$' : undefined}
              placeholder="0"
              style={styles.splitInput}
            />
            <ThemedText type="small" themeColor="textSecondary" style={styles.splitSuffix} aria-hidden>
              {suffix}
            </ThemedText>
          </View>
        ))
      )}
      {shares ? (
        <ThemedText type="caption" themeColor="textMuted" tabular>
          {Object.entries(shares)
            .map(([id, c]) => `${parties.find((p) => p.id === id)?.name ?? 'Someone'} ${formatMoney(c)}`)
            .join(' · ')}
        </ThemedText>
      ) : null}
    </View>
  );
}

/** A split with every part a real number (the editor marks a typo -1). */
const partsValid = (rule: SplitRule) => Object.values(rule.parts).every((n) => n >= 0);

/* ---------------------------------------------------------------- the group */

/**
 * A new group (`data` null), or a group's name, people and businesses, and default split. People are names until they
 * join through a link; a business is one of the user's own, which they act for.
 */
export function GroupSheet({ visible, data, onClose, onCreated }: { visible: boolean; data: GroupData | null; onClose: () => void; onCreated?: (id: string) => void }) {
  if (!visible) return null;
  return <GroupForm key={data?.group.id ?? 'new'} data={data} onClose={onClose} onCreated={onCreated} />;
}

function GroupForm({ data, onClose, onCreated }: { data: GroupData | null; onClose: () => void; onCreated?: (id: string) => void }) {
  const { store, uid } = useGroups();
  const { profile, businesses } = useFinance();
  const group = data?.group ?? null;
  const [name, setName] = useState(group?.name ?? '');
  // The parties as edited: those already in the group keep their IDs; new ones get theirs now.
  const [parties, setParties] = useState<Record<PartyId, Party>>(() => group?.parties ?? { [newPartyId()]: { name: profile?.displayName || 'Me', kind: 'person', uid: uid ?? null } });
  const [split, setSplit] = useState<SplitRule>(() => group?.defaultSplit ?? equalSplit(Object.keys(parties)));
  const [personName, setPersonName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const draft = JSON.stringify([name, parties, split]);
  const [opened] = useState(draft);

  const list = Object.entries(parties).map(([id, p]) => ({ ...p, id }));
  const active = list.filter((p) => !p.inactive);
  const owned = businesses.filter((b) => b.role === 'owner' && !list.some((p) => p.businessId === b.id));
  const full = list.length >= MAX_PARTIES;

  function add(party: Party) {
    const id = newPartyId();
    setParties((ps) => ({ ...ps, [id]: party }));
    // A new person shares the default equal split; a business is added to nothing (its costs say so).
    if (split.mode === 'equal' && party.kind === 'person') setSplit(equalSplit([...splitParties(split), id]));
  }

  function addPerson() {
    const n = personName.trim();
    if (!n) return;
    add({ name: n.slice(0, MAX_GROUP_NAME), kind: 'person', uid: null });
    setPersonName('');
  }

  async function save() {
    if (!store) return;
    if (!name.trim()) return setError('Give it a name, like “House”.');
    if (!partsValid(split)) return setError('Check the split: each part is a number.');
    const problem = splitProblem(split, 0, parties);
    if (problem) return setError(problem);
    setError(null);
    try {
      if (!group) {
        const id = await store.createGroup({ name: name.trim().slice(0, MAX_GROUP_NAME), parties, defaultSplit: split });
        onClose();
        // Once the sheet is out of the browser's history, or its Back would take the new page off again.
        afterSheetsClose(() => onCreated?.(id));
        return;
      }
      // Changed field by field, so a person joining meanwhile (the function setting their uid) isn't overwritten.
      for (const [id, p] of Object.entries(parties)) {
        const before = group.parties[id];
        if (!before) await store.addParty(group.id, id, p);
        else if (before.name !== p.name || !!before.inactive !== !!p.inactive) await store.updateParty(group.id, id, { name: p.name, inactive: !!p.inactive });
      }
      await store.updateGroup(group.id, { name: name.trim().slice(0, MAX_GROUP_NAME), defaultSplit: split });
      onClose();
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={group ? `Edit ${group.name}` : 'New shared group'}
      dirty={draft !== opened}
      onSubmit={save}
      footer={
        <>
          <Button label="Cancel" onPress={onClose} />
          <Button label={group ? 'Save' : 'Make group'} variant="primary" onPress={save} shortcut="Mod+Enter" />
        </>
      }>
      <TextField label="Name" value={name} onChangeText={setName} placeholder="House, Studio start-up…" maxLength={MAX_GROUP_NAME} autoFocus={!group} />
      <View style={{ gap: Spacing.two }}>
        <ThemedText type="smallBold">Who’s in it</ThemedText>
        {list.map((p) => (
          <View key={p.id} style={styles.partyRow}>
            <TextField
              label={p.kind === 'business' ? 'Business' : p.uid === uid ? 'You' : 'Person'}
              value={p.name}
              onChangeText={(t) => setParties((ps) => ({ ...ps, [p.id]: { ...ps[p.id], name: t.slice(0, MAX_GROUP_NAME) } }))}
              style={{ flex: 1 }}
              hint={p.kind === 'business' ? 'Its costs and loans are yours to record.' : p.uid && p.uid !== uid ? 'In the app' : p.uid ? undefined : 'Not in the app yet: invite them from the group'}
            />
            {group && p.uid !== uid ? (
              <Button
                size="sm"
                variant="ghost"
                label={p.inactive ? 'Bring back' : 'Moved out'}
                accessibilityLabel={p.inactive ? `Bring ${p.name} back into new costs` : `Leave ${p.name} out of new costs`}
                onPress={() => setParties((ps) => ({ ...ps, [p.id]: { ...ps[p.id], inactive: !p.inactive } }))}
              />
            ) : !group && p.uid !== uid ? (
              <Button
                size="sm"
                variant="ghost"
                icon="close"
                accessibilityLabel={`Take ${p.name} out`}
                onPress={() => {
                  setParties(({ [p.id]: _, ...rest }) => rest);
                  setSplit((s) => ({ ...s, parts: Object.fromEntries(Object.entries(s.parts).filter(([id]) => id !== p.id)) }));
                }}
              />
            ) : null}
          </View>
        ))}
        {!full ? (
          <View style={styles.partyRow}>
            <TextField label="Add a person" value={personName} onChangeText={setPersonName} onSubmitEditing={addPerson} placeholder="Roommate, co-founder…" style={{ flex: 1 }} />
            <Button size="sm" icon="add" label="Add" onPress={addPerson} disabled={!personName.trim()} style={{ alignSelf: 'flex-end', marginBottom: 6 }} />
          </View>
        ) : (
          <ThemedText type="caption" themeColor="textMuted">
            A group can have up to {MAX_PARTIES} people and businesses.
          </ThemedText>
        )}
        {!full && owned.length ? (
          <View style={styles.wrap}>
            {owned.map((b) => (
              <Button key={b.id} size="sm" icon="business" label={`Add ${b.name}`} onPress={() => add({ name: b.name, kind: 'business', uid: null, actingUid: uid, businessId: b.id })} />
            ))}
          </View>
        ) : null}
        <ThemedText type="caption" themeColor="textMuted">
          Add a business when its costs are paid from someone’s own pocket: split a cost all to the business, and it owes whoever paid, to pay back from its income.
        </ThemedText>
      </View>
      <Divider />
      <ThemedText type="smallBold">Usual split</ThemedText>
      <SplitEditor parties={active} value={split} onChange={setSplit} cents={null} noExact />
      <InlineError message={error} />
    </Sheet>
  );
}

/* ------------------------------------------------------------------ a cost */

export function ExpenseSheet({ visible, data, expense, onClose }: { visible: boolean; data: GroupData; expense: GroupExpense | null; onClose: () => void }) {
  if (!visible) return null;
  return <ExpenseForm key={expense?.id ?? 'new'} data={data} expense={expense} onClose={onClose} />;
}

function ExpenseForm({ data, expense, onClose }: { data: GroupData; expense: GroupExpense | null; onClose: () => void }) {
  const { store, uid } = useGroups();
  const undo = useUndo();
  const [confirmFooter, confirm] = useSheetConfirm();
  const { group } = data;
  const me = Object.entries(group.parties).find(([, p]) => p.uid === uid)?.[0] ?? null;
  const keep = expense ? [...Object.keys(expense.paidBy), ...Object.keys(expense.split.parts)] : [];
  const parties = activeParties(group, keep);
  const [amount, setAmount] = useState(expense ? centsToInput(expense.cents) : '');
  const [date, setDate] = useState(expense?.date ?? todayISO());
  const [description, setDescription] = useState(expense?.description ?? '');
  const [category, setCategory] = useState(expense?.category ?? '');
  // One payer in the form; a cost several paid for (saved elsewhere) keeps its payers unless one is picked.
  const payers = expense ? Object.keys(expense.paidBy) : [];
  const [payer, setPayer] = useState<PartyId | null>(payers.length === 1 ? payers[0] : expense ? null : me);
  const [split, setSplit] = useState<SplitRule>(expense?.split ?? group.defaultSplit);
  const [custom, setCustom] = useState(!!expense && JSON.stringify(expense.split) !== JSON.stringify(group.defaultSplit));
  const [error, setError] = useState<string | null>(null);
  const [id] = useState(() => expense?.id ?? newGroupDocId());
  const draft = JSON.stringify([amount, date, description, category, payer, split]);
  const [opened] = useState(draft);
  const cents = parseUserMoney(amount);
  const categories = categoriesOf(data);

  async function save() {
    if (!store) return;
    if (cents == null || cents <= 0 || cents > MAX_GROUP_CENTS) return setError('Enter an amount, like 84.50.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('Pick a day.');
    if (!payer && !expense) return setError('Pick who paid.');
    if (!partsValid(split)) return setError('Check the split: each part is a number.');
    const problem = splitProblem(split, cents, group.parties);
    if (problem) return setError(problem);
    const paidBy = payer ? { [payer]: cents } : expense && cents === expense.cents ? expense.paidBy : null;
    if (!paidBy) return setError('Pick who paid.');
    const now = Date.now();
    const next: GroupExpense = {
      ...(expense ?? { createdBy: uid ?? '', createdAt: now }),
      id,
      date,
      cents,
      description: description.trim().slice(0, MAX_GROUP_TEXT),
      category: category.trim().slice(0, MAX_GROUP_CATEGORY),
      paidBy,
      split,
      ...(expense ? { updatedBy: uid ?? '', updatedAt: now } : {}),
    };
    try {
      const done = await putGroupDocs(store, group.id, 'expenses', [next], expense ? [expense] : [], expense ? 'Saved the cost' : `Added ${formatMoney(cents)} to ${group.name}`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    }
  }

  async function remove() {
    if (!store || !expense) return;
    if (expense.billId && !(await confirm({ title: 'Mark the bill unpaid?', message: `This is ${formatMonth(expense.billMonth ?? '')}’s ${expense.description}. Deleting it shows the bill as not paid again.`, confirmLabel: 'Delete', destructive: true }))) return;
    try {
      const done = await deleteGroupDocs(store, group.id, 'expenses', [expense], `Deleted ${expense.description || 'the cost'}`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t delete.'));
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={expense ? 'Edit cost' : `Add a cost to ${group.name}`}
      dirty={draft !== opened}
      onSubmit={save}
      footer={
        confirmFooter ?? (
          <>
            {expense ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} style={{ marginRight: 'auto' }} /> : null}
            <Button label="Cancel" onPress={onClose} />
            <Button label="Save" variant="primary" onPress={save} shortcut="Mod+Enter" />
          </>
        )
      }>
      <View style={styles.pair}>
        <TextField label="Amount" prefix="$" value={amount} onChangeText={setAmount} onSubmitEditing={save} inputMode="decimal" keyboardType="decimal-pad" placeholder="0.00" style={styles.half} autoFocus={!expense} />
        <DateField label="Day" value={date} onChange={setDate} onSubmit={save} style={styles.half} />
      </View>
      <TextField label="What for" value={description} onChangeText={setDescription} onSubmitEditing={save} placeholder="Groceries at Costco…" maxLength={MAX_GROUP_TEXT} />
      <View style={{ gap: Spacing.one }}>
        <TextField label="Category" value={category} onChangeText={setCategory} placeholder="Groceries" maxLength={MAX_GROUP_CATEGORY} />
        <ChipGroup<string> options={categories.map((c) => ({ value: c, label: c }))} value={category} onChange={(c) => setCategory(c === category ? '' : c)} scroll />
      </View>
      <ChipGroup<PartyId> label="Paid by" options={parties.map((p) => ({ value: p.id, label: p.uid === uid ? `${p.name} (you)` : p.name }))} value={payer} onChange={setPayer} />
      {!payer && expense ? (
        <ThemedText type="caption" themeColor="textMuted">
          Paid by {payers.map((p) => group.parties[p]?.name ?? 'someone').join(' and ')}. Pick one to change it.
        </ThemedText>
      ) : null}
      {custom ? (
        <SplitEditor parties={parties} value={split} onChange={setSplit} cents={cents} />
      ) : (
        <View style={styles.inline}>
          <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
            Split as usual{cents ? `: ${Object.entries(sharesOf(split, cents) ?? {}).map(([pid, c]) => `${group.parties[pid]?.name ?? 'Someone'} ${formatMoney(c)}`).join(' · ')}` : ''}
          </ThemedText>
          <Button size="sm" label="Change split" onPress={() => setCustom(true)} />
        </View>
      )}
      <InlineError message={error} />
    </Sheet>
  );
}

/* ------------------------------------------------------------- settling up */

export function SettleSheet({ visible, data, settlement, suggested, onClose }: { visible: boolean; data: GroupData; settlement: Settlement | null; suggested: Debt | null; onClose: () => void }) {
  if (!visible) return null;
  return <SettleForm key={settlement?.id ?? `new-${suggested?.from}-${suggested?.to}`} data={data} settlement={settlement} suggested={suggested} onClose={onClose} />;
}

function SettleForm({ data, settlement, suggested, onClose }: { data: GroupData; settlement: Settlement | null; suggested: Debt | null; onClose: () => void }) {
  const { store, uid } = useGroups();
  const undo = useUndo();
  const { group } = data;
  const parties = activeParties(group, settlement ? [settlement.from, settlement.to] : suggested ? [suggested.from, suggested.to] : []);
  const [from, setFrom] = useState<PartyId | null>(settlement?.from ?? suggested?.from ?? null);
  const [to, setTo] = useState<PartyId | null>(settlement?.to ?? suggested?.to ?? null);
  const [amount, setAmount] = useState(settlement ? centsToInput(settlement.cents) : suggested ? centsToInput(suggested.cents) : '');
  const [date, setDate] = useState(settlement?.date ?? todayISO());
  const [note, setNote] = useState(settlement?.note ?? '');
  const [error, setError] = useState<string | null>(null);
  const [id] = useState(() => settlement?.id ?? newGroupDocId());
  const draft = JSON.stringify([from, to, amount, date, note]);
  const [opened] = useState(draft);
  const name = (p: PartyId | null) => (p ? (group.parties[p]?.name ?? 'Someone') : '…');

  async function save() {
    if (!store) return;
    const cents = parseUserMoney(amount);
    if (!from || !to) return setError('Pick who paid and who got it.');
    if (from === to) return setError('Pick two different people.');
    if (cents == null || cents <= 0 || cents > MAX_GROUP_CENTS) return setError('Enter an amount, like 600.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('Pick a day.');
    const now = Date.now();
    const next: Settlement = { ...(settlement ?? { createdBy: uid ?? '', createdAt: now }), id, from, to, cents, date, note: note.trim().slice(0, MAX_GROUP_TEXT), ...(settlement ? { updatedBy: uid ?? '', updatedAt: now } : {}) };
    try {
      const done = await putGroupDocs(store, group.id, 'settlements', [next], settlement ? [settlement] : [], `${name(from)} paid ${name(to)} ${formatMoney(cents)}`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    }
  }

  async function remove() {
    if (!store || !settlement) return;
    try {
      const done = await deleteGroupDocs(store, group.id, 'settlements', [settlement], 'Deleted the payment');
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t delete.'));
    }
  }

  const options = parties.map((p) => ({ value: p.id, label: p.uid === uid ? `${p.name} (you)` : p.name }));
  return (
    <Sheet
      visible
      onClose={onClose}
      title={settlement ? 'Edit payment' : 'Record a payment'}
      dirty={draft !== opened}
      onSubmit={save}
      footer={
        <>
          {settlement ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} style={{ marginRight: 'auto' }} /> : null}
          <Button label="Cancel" onPress={onClose} />
          <Button label="Save" variant="primary" onPress={save} shortcut="Mod+Enter" />
        </>
      }>
      <ThemedText type="small" themeColor="textSecondary">
        Money one of you paid another back, outside the group’s costs: an e-Transfer, cash, a business repaying a loan.
      </ThemedText>
      <ChipGroup<PartyId> label="Who paid" options={options} value={from} onChange={setFrom} />
      <ChipGroup<PartyId> label="Who got it" options={options} value={to} onChange={setTo} />
      <View style={styles.pair}>
        <TextField label="Amount" prefix="$" value={amount} onChangeText={setAmount} onSubmitEditing={save} inputMode="decimal" keyboardType="decimal-pad" placeholder="0.00" style={styles.half} />
        <DateField label="Day" value={date} onChange={setDate} onSubmit={save} style={styles.half} />
      </View>
      <TextField label="Note" value={note} onChangeText={setNote} onSubmitEditing={save} placeholder="E-Transfer, cash…" maxLength={MAX_GROUP_TEXT} />
      <InlineError message={error} />
    </Sheet>
  );
}

/* -------------------------------------------------------------------- bills */

export function BillSheet({ visible, data, bill, onClose }: { visible: boolean; data: GroupData; bill: Bill | null; onClose: () => void }) {
  if (!visible) return null;
  return <BillForm key={bill?.id ?? 'new'} data={data} bill={bill} onClose={onClose} />;
}

function BillForm({ data, bill, onClose }: { data: GroupData; bill: Bill | null; onClose: () => void }) {
  const { store, uid } = useGroups();
  const undo = useUndo();
  const [confirmFooter, confirm] = useSheetConfirm();
  const { group } = data;
  const parties = activeParties(group, bill ? [bill.payer, ...Object.keys(bill.split?.parts ?? {})] : []);
  const month = monthKey(todayISO());
  const me = Object.entries(group.parties).find(([, p]) => p.uid === uid)?.[0] ?? null;
  const [name, setName] = useState(bill?.name ?? '');
  const [amount, setAmount] = useState(bill ? centsToInput(bill.cents) : '');
  const [day, setDay] = useState(bill ? String(bill.day) : '1');
  const [payer, setPayer] = useState<PartyId | null>(bill?.payer ?? me);
  const [category, setCategory] = useState(bill?.category ?? '');
  const [from, setFrom] = useState(bill?.from ?? month);
  const [split, setSplit] = useState<SplitRule | null>(bill?.split ?? null);
  const [error, setError] = useState<string | null>(null);
  const [id] = useState(() => bill?.id ?? newGroupDocId());
  const draft = JSON.stringify([name, amount, day, payer, category, from, split]);
  const [opened] = useState(draft);
  const cents = parseUserMoney(amount);
  const categories = categoriesOf(data);
  const monthOptions = [-2, -1, 0, 1, 2].map((d) => addMonths(month, d)).map((m) => ({ value: m, label: formatMonth(m, 'short') }));
  if (!monthOptions.some((o) => o.value === from)) monthOptions.unshift({ value: from, label: formatMonth(from, 'short') });

  async function save() {
    if (!store) return;
    const d = Number(day);
    if (!name.trim()) return setError('Name it, like “Rent”.');
    if (cents == null || cents <= 0 || cents > MAX_GROUP_CENTS) return setError('Enter the usual amount, like 2400.');
    if (!Number.isInteger(d) || d < 1 || d > 31) return setError('Pick a day of the month, 1 to 31.');
    if (!payer) return setError('Pick who pays it.');
    if (split) {
      if (!partsValid(split)) return setError('Check the split: each part is a number.');
      const problem = splitProblem(split, cents, group.parties);
      if (problem) return setError(problem);
    }
    const next: Bill = {
      ...(bill ?? { createdBy: uid ?? '', createdAt: Date.now(), until: null }),
      id,
      name: name.trim().slice(0, MAX_GROUP_NAME),
      cents,
      day: d,
      payer,
      category: category.trim().slice(0, MAX_GROUP_CATEGORY),
      from,
      split,
    };
    if (next.until && next.until < next.from) next.until = next.from;
    try {
      const done = await putGroupDocs(store, group.id, 'bills', [next], bill ? [bill] : [], bill ? `Saved ${next.name}` : `Added ${next.name}, every month`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    }
  }

  /** It stops after last month: this month's on are no longer due. What was paid stays. */
  async function end() {
    if (!store || !bill) return;
    const until = addMonths(month, -1) < bill.from ? bill.from : addMonths(month, -1);
    try {
      const done = await putGroupDocs(store, group.id, 'bills', [{ ...bill, until }], [bill], `${bill.name} ends after ${formatMonth(until)}`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    }
  }

  async function remove() {
    if (!store || !bill) return;
    if (!(await confirm({ title: 'Delete this bill?', message: 'What was paid for it stays as costs. To stop it from now on and keep its history, use End it instead.', confirmLabel: 'Delete', destructive: true }))) return;
    try {
      const done = await deleteGroupDocs(store, group.id, 'bills', [bill], `Deleted ${bill.name}`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t delete.'));
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={bill ? `Edit ${bill.name}` : 'Add a monthly bill'}
      dirty={draft !== opened}
      onSubmit={save}
      footer={
        confirmFooter ?? (
          <>
            {bill ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} /> : null}
            {bill && !bill.until ? <Button label="End it" variant="ghost" onPress={end} style={{ marginRight: 'auto' }} /> : null}
            <Button label="Cancel" onPress={onClose} />
            <Button label="Save" variant="primary" onPress={save} shortcut="Mod+Enter" />
          </>
        )
      }>
      <TextField label="Name" value={name} onChangeText={setName} placeholder="Rent, Internet…" maxLength={MAX_GROUP_NAME} autoFocus={!bill} />
      <View style={styles.pair}>
        <TextField label="Usual amount" prefix="$" value={amount} onChangeText={setAmount} onSubmitEditing={save} inputMode="decimal" keyboardType="decimal-pad" placeholder="0.00" style={styles.half} hint="Each month’s can differ." />
        <TextField label="Day of the month" value={day} onChangeText={setDay} onSubmitEditing={save} inputMode="numeric" keyboardType="number-pad" placeholder="1" style={styles.half} hint="29–31: a short month’s last day." />
      </View>
      <ChipGroup<PartyId> label="Who pays it" options={parties.map((p) => ({ value: p.id, label: p.uid === uid ? `${p.name} (you)` : p.name }))} value={payer} onChange={setPayer} />
      <View style={{ gap: Spacing.one }}>
        <TextField label="Category" value={category} onChangeText={setCategory} placeholder="Rent" maxLength={MAX_GROUP_CATEGORY} />
        <ChipGroup<string> options={categories.map((c) => ({ value: c, label: c }))} value={category} onChange={(c) => setCategory(c === category ? '' : c)} scroll />
      </View>
      <ChipGroup<string> label="From" options={monthOptions} value={from} onChange={setFrom} scroll />
      {split ? (
        <SplitEditor parties={parties} value={split} onChange={setSplit} cents={cents} />
      ) : (
        <View style={styles.inline}>
          <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
            Split as the group usually does.
          </ThemedText>
          <Button size="sm" label="Change split" onPress={() => setSplit(group.defaultSplit)} />
        </View>
      )}
      <InlineError message={error} />
    </Sheet>
  );
}

/** Marks a bill's month paid: a cost for it, by its payer (or whoever paid it this time), at this month's amount. */
export function PayBillSheet({ visible, data, bill, month, onClose }: { visible: boolean; data: GroupData; bill: Bill | null; month: string; onClose: () => void }) {
  if (!visible || !bill) return null;
  return <PayBillForm key={`${bill.id}-${month}`} data={data} bill={bill} month={month} onClose={onClose} />;
}

function PayBillForm({ data, bill, month, onClose }: { data: GroupData; bill: Bill; month: string; onClose: () => void }) {
  const { store, uid } = useGroups();
  const undo = useUndo();
  const { group } = data;
  const parties = activeParties(group, [bill.payer]);
  const [amount, setAmount] = useState(centsToInput(bill.cents));
  const [payer, setPayer] = useState<PartyId>(bill.payer);
  const [date, setDate] = useState(() => {
    const due = billDate(bill, month);
    const today = todayISO();
    return monthKey(today) === month && today < due ? today : due;
  });
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!store) return;
    const cents = parseUserMoney(amount);
    if (cents == null || cents <= 0 || cents > MAX_GROUP_CENTS) return setError('Enter what it came to.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('Pick a day.');
    const expense = { ...billExpense(bill, month, group, uid ?? '', Date.now(), cents), date, paidBy: { [payer]: cents } };
    const problem = splitProblem(expense.split, cents, group.parties);
    if (problem) return setError(`${problem} Edit the bill’s split first.`);
    try {
      const done = await putGroupDocs(store, group.id, 'expenses', [expense], [], `${bill.name} for ${formatMonth(month)} is paid`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={`${bill.name}, ${formatMonth(month)}`}
      onSubmit={save}
      footer={
        <>
          <Button label="Cancel" onPress={onClose} />
          <Button label="Mark paid" icon="check" variant="primary" onPress={save} shortcut="Mod+Enter" />
        </>
      }>
      <View style={styles.pair}>
        <TextField label="It came to" prefix="$" value={amount} onChangeText={setAmount} onSubmitEditing={save} inputMode="decimal" keyboardType="decimal-pad" style={styles.half} autoFocus />
        <DateField label="Paid on" value={date} onChange={setDate} onSubmit={save} style={styles.half} />
      </View>
      <ChipGroup<PartyId> label="Paid by" options={parties.map((p) => ({ value: p.id, label: p.uid === uid ? `${p.name} (you)` : p.name }))} value={payer} onChange={setPayer} />
      <InlineError message={error} />
    </Sheet>
  );
}

/* -------------------------------------------------------- paying back loans */

/**
 * A business pays back what it owes (`owed`, from pairwiseDebts) out of `available`: shared in proportion to each
 * loan (repaymentPlan), recorded as one payment to each lender.
 */
export function RepaySheet({ visible, data, business, owed, plan, onClose }: { visible: boolean; data: GroupData; business: PartyId; owed: Debt[]; plan: (cents: number) => Debt[]; onClose: () => void }) {
  if (!visible) return null;
  return <RepayForm data={data} business={business} owed={owed} plan={plan} onClose={onClose} />;
}

function RepayForm({ data, business, owed, plan, onClose }: { data: GroupData; business: PartyId; owed: Debt[]; plan: (cents: number) => Debt[]; onClose: () => void }) {
  const { store, uid } = useGroups();
  const undo = useUndo();
  const { group } = data;
  const total = owed.reduce((s, d) => s + d.cents, 0);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayISO());
  const [error, setError] = useState<string | null>(null);
  const cents = parseUserMoney(amount);
  const payments = cents && cents > 0 ? plan(cents) : [];
  const name = (p: PartyId) => group.parties[p]?.name ?? 'Someone';

  async function save() {
    if (!store) return;
    if (!payments.length) return setError('Enter what the business can pay back now.');
    const now = Date.now();
    const docs: Settlement[] = payments.map((d) => ({ id: newGroupDocId(), date, cents: d.cents, from: business, to: d.to, note: 'Loan repayment', createdBy: uid ?? '', createdAt: now }));
    try {
      const done = await putGroupDocs(store, group.id, 'settlements', docs, [], `${name(business)} paid back ${formatMoney(docs.reduce((s, d) => s + d.cents, 0))}`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={`${name(business)} pays back`}
      onSubmit={save}
      footer={
        <>
          <Button label="Cancel" onPress={onClose} />
          <Button label="Record payments" variant="primary" onPress={save} shortcut="Mod+Enter" disabled={!payments.length} />
        </>
      }>
      <ThemedText type="small" themeColor="textSecondary">
        It owes {formatMoney(total)}. What it can pay now is shared in proportion to what each person put in, so everyone is paid back at the same pace.
      </ThemedText>
      <View style={styles.pair}>
        <TextField label="Paying back now" prefix="$" value={amount} onChangeText={setAmount} onSubmitEditing={save} inputMode="decimal" keyboardType="decimal-pad" placeholder={centsToInput(total)} style={styles.half} autoFocus />
        <DateField label="Day" value={date} onChange={setDate} onSubmit={save} style={styles.half} />
      </View>
      {payments.map((d) => (
        <View key={d.to} style={styles.inline}>
          <ThemedText style={{ flex: 1 }}>To {name(d.to)}</ThemedText>
          <ThemedText tabular style={{ fontWeight: 600 }}>
            {formatMoney(d.cents)}
          </ThemedText>
        </View>
      ))}
      <InlineError message={error} />
    </Sheet>
  );
}

/* --------------------------------------------------------------- inviting */

/** Invites a person to the group: a link only they should open (anyone with it can join as them, once). */
export function InviteSheet({ visible, group, partyId, onClose }: { visible: boolean; group: Group; partyId: PartyId | null; onClose: () => void }) {
  if (!visible || !partyId) return null;
  return <InviteForm key={partyId} group={group} partyId={partyId} onClose={onClose} />;
}

function InviteForm({ group, partyId, onClose }: { group: Group; partyId: PartyId; onClose: () => void }) {
  const { store } = useGroups();
  const party = group.parties[partyId];
  const [links, setLinks] = useState<JoinLink[] | null>(null);
  const [made, setMade] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // When the sheet opened: soon enough to tell links that last two weeks from expired ones.
  const [now] = useState(() => Date.now());

  useEffect(() => (store ? store.watchJoinLinks(group.id, setLinks) : undefined), [store, group.id]);
  const open = useMemo(() => (links ?? []).filter((l) => l.partyId === partyId && linkOpen(l, now)), [links, partyId, now]);

  async function make() {
    if (!store) return;
    setBusy(true);
    setError(null);
    try {
      const { url } = await store.createJoinLink(group.id, partyId);
      setMade(url);
    } catch (e) {
      setError(errorText(e, 'Couldn’t make the link.'));
    } finally {
      setBusy(false);
    }
  }

  const message = made ? `Join “${group.name}” to share costs with me: ${made}` : '';
  return (
    <Sheet visible onClose={onClose} title={`Invite ${party?.name ?? 'them'}`} footer={<Button label="Done" variant="primary" onPress={onClose} />}>
      <ThemedText themeColor="textSecondary">
        Send {party?.name ?? 'them'} a link. When they open it and sign in, they join as {party?.name ?? 'this person'} and can add costs and payments too. Anyone with the link can use it, once, for {JOIN_LINK_DAYS} days: send it only to them.
      </ThemedText>
      {made ? (
        <View style={{ gap: Spacing.two }}>
          <ThemedText selectable type="small" style={styles.link}>
            {made}
          </ThemedText>
          <View style={styles.wrap}>
            {clipboard ? (
              <Button
                size="sm"
                icon="copy"
                label={copied ? 'Copied' : 'Copy link'}
                onPress={() =>
                  clipboard
                    .writeText(made)
                    .then(() => setCopied(true))
                    .catch(() => undefined)
                }
              />
            ) : null}
            {canShare ? <Button size="sm" label="Share…" onPress={() => Share.share({ message, title: `Join ${group.name}` }).catch(() => undefined)} /> : null}
          </View>
        </View>
      ) : (
        <Button variant="primary" icon="add" label="Make a link" onPress={make} loading={busy} disabled={busy} style={{ alignSelf: 'flex-start' }} />
      )}
      {open.length ? (
        <View style={{ gap: Spacing.one }}>
          <ThemedText type="smallBold">Links still open</ThemedText>
          {open.map((l) => (
            <View key={l.id} style={styles.inline}>
              <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
                Made {new Date(l.createdAt).toLocaleDateString()} · works until {new Date(l.expiresAt).toLocaleDateString()}
              </ThemedText>
              <Button size="sm" variant="ghost" label="Withdraw" onPress={() => store?.revokeJoinLink(group.id, l.id)} />
            </View>
          ))}
        </View>
      ) : null}
      <InlineError message={error} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  pair: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  half: { flexGrow: 1, flexBasis: 160 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  partyRow: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two },
  splitRow: { flexDirection: 'row', alignItems: 'flex-end', gap: Spacing.two },
  splitInput: { flex: 1, maxWidth: 220 },
  splitSuffix: { width: 48, paddingBottom: 12 },
  link: { padding: Spacing.two, borderRadius: 8, ...(Platform.OS === 'web' ? ({ wordBreak: 'break-all' } as object) : null) },
});
