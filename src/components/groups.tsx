import * as DocumentPicker from 'expo-document-picker';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Platform, Share, StyleSheet, View } from 'react-native';

import { BankLinkField, linkPayment, ROWS_LOADING, useGroupBank } from '@/components/group-bank';
import { prepare as prepareReceiptFile } from '@/components/receipt';
import { ThemedText } from '@/components/themed-text';
import { Button, ChipGroup, DateField, Divider, InlineError, Sheet, TextField } from '@/components/ui';
import { useSheetConfirm } from '@/components/confirm';
import { useUndo } from '@/components/undo-toast';
import { Spacing } from '@/constants/theme';
import { afterSheetsClose } from '@/hooks/use-back-to-close';
import { useFinance } from '@/data/finance';
import { deleteGroupDocs, putGroupDocs, withRows, type RowChange } from '@/data/group-actions';
import type { GroupData } from '@/data/groups';
import { useGroups } from '@/data/groups';
import { addMonths, formatDay, formatMonth, monthKey, todayISO } from '@/lib/dates';
import { costFiling, linkOf, myCategoryFor, otherLinkers, paymentFiling, paymentMatches, recordedRepayments, repaymentLeft, settlesWith, unlinkedFiling } from '@/lib/group-money';
import type { Transaction } from '@/lib/types';
import {
  allocate,
  BASIS_POINTS,
  billDate,
  billExpense,
  billExpenseId,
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
  pairwiseDebts,
  partiesOf,
  partiesOn,
  sharesOf,
  shownSplit,
  splitOn,
  splitParties,
  splitProblem,
  type BankLink,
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

/**
 * The parties a monthly bill can name: everyone not marked inactive, and any `keep` (already on the one being edited).
 * A cost or payment on a day names those still there that day (partiesOn).
 */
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
  // A part of someone not shown (moved out of a group with a usual split) is dropped where it would count unseen.
  const shown = parties.map((p) => p.id);

  function setMode(mode: SplitMode) {
    const ids = splitParties(shownSplit({ mode, parts: value.parts }, shown));
    const rule = startRule(mode, ids.length ? ids : shown, cents);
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
    onChange({ mode: value.mode, parts: { ...shownSplit(value, shown).parts, [id]: ok ? n! : -1 } });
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
    if (Object.values(parties).some((p) => !p.name.trim())) return setError('Give everyone in it a name.');
    // Without it they'd be out of every month's bills, the ones before they left too.
    const noDay = Object.values(parties).find((p) => p.kind === 'person' && p.inactive && !p.until);
    if (noDay) return setError(`Give the last day ${noDay.name.trim()} was there.`);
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
        else if (before.name !== p.name || !!before.inactive !== !!p.inactive || (before.until ?? null) !== (p.until ?? null))
          await store.updateParty(group.id, id, { name: p.name, inactive: !!p.inactive, until: p.until ?? null });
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
              <View style={{ gap: Spacing.one, alignItems: 'flex-end' }}>
                <Button
                  size="sm"
                  variant="ghost"
                  label={p.inactive ? 'Bring back' : p.kind === 'person' ? 'Moved out' : 'Leave out'}
                  accessibilityLabel={p.inactive ? `Bring ${p.name} back into new costs` : `Leave ${p.name} out of new costs`}
                  onPress={() =>
                    setParties((ps) => ({ ...ps, [p.id]: { ...ps[p.id], inactive: !p.inactive, until: !p.inactive && p.kind === 'person' ? todayISO() : null } }))
                  }
                />
                {p.inactive && p.kind === 'person' ? (
                  <DateField
                    label="Last day there"
                    value={p.until ?? ''}
                    onChange={(d) => setParties((ps) => ({ ...ps, [p.id]: { ...ps[p.id], until: d || null } }))}
                    style={{ width: 170 }}
                  />
                ) : null}
              </View>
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

export function ExpenseSheet({ visible, data, expense, fromRow, onClose }: { visible: boolean; data: GroupData; expense: GroupExpense | null; fromRow?: Transaction | null; onClose: () => void }) {
  if (!visible) return null;
  return <ExpenseForm key={expense?.id ?? fromRow?.id ?? 'new'} data={data} expense={expense} fromRow={fromRow ?? null} onClose={onClose} />;
}

/**
 * Why a cost or payment can't be deleted yet, as a sentence; null when it can. Its links go with it, and a link is
 * the only record of how a member's bank row was filed before: the user's own row is put back here, so not before
 * it's loaded; another member's only on their own phone, so they unlink it first.
 */
function deleteProblem(group: Group, links: Record<string, BankLink> | undefined, uid: string | null, own: BankLink | undefined, rowsLoaded: boolean): string | null {
  const others = linkerNames(group, links, uid);
  if (others) return `${others} linked this to their bank. Ask them to unlink it first, so their budget files it as it was.`;
  return own && !rowsLoaded ? ROWS_LOADING : null;
}

/** The other members who linked a cost or payment to their bank, as "Sam and Alex"; null for none. */
function linkerNames(group: Group, links: Record<string, BankLink> | undefined, uid: string | null): string | null {
  const others = otherLinkers(links, uid, group);
  return others.length ? others.map((u) => Object.values(group.parties).find((p) => p.uid === u)?.name ?? 'Someone').join(' and ') : null;
}

/**
 * Why a change to a cost's or payment's money can't be saved, as a sentence; null when it can. Another member's linked
 * row was filed on its amount and who paid whom, and only their own phone can file it anew: they unlink it first, or
 * make the change there. What it's for, its label and its day can still change. firestore.rules hold to it too
 * (groupMoneyChangeOk), for a write from an out-of-date copy.
 */
function moneyChangeProblem(group: Group, links: Record<string, BankLink> | undefined, uid: string | null, changed: boolean): string | null {
  const others = changed ? linkerNames(group, links, uid) : null;
  return others ? `${others} linked this to their bank. Ask them to unlink it first, or to make the change themselves.` : null;
}

/** A record's entries in one order, to tell whether two hold the same. */
const entriesKey = (r: Record<string, number>) => JSON.stringify(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function ExpenseForm({ data, expense, fromRow, onClose }: { data: GroupData; expense: GroupExpense | null; fromRow: Transaction | null; onClose: () => void }) {
  const { store, uid } = useGroups();
  const bank = useGroupBank();
  const undo = useUndo();
  const [confirmFooter, confirm] = useSheetConfirm();
  const { group } = data;
  const me = Object.entries(group.parties).find(([, p]) => p.uid === uid)?.[0] ?? null;
  const keep = expense ? [...Object.keys(expense.paidBy), ...Object.keys(expense.split.parts)] : [];
  const [amount, setAmount] = useState(expense ? centsToInput(expense.cents) : fromRow ? centsToInput(-fromRow.amountCents) : '');
  const [date, setDate] = useState(expense?.date ?? fromRow?.date ?? todayISO());
  const [description, setDescription] = useState(expense?.description ?? fromRow?.description.slice(0, MAX_GROUP_TEXT) ?? '');
  const [category, setCategory] = useState(expense?.category ?? '');
  // One payer in the form; a cost several paid for (saved elsewhere) keeps its payers unless one is picked.
  const payers = expense ? Object.keys(expense.paidBy) : [];
  const [payer, setPayer] = useState<PartyId | null>(payers.length === 1 ? payers[0] : expense ? null : me);
  // The usual split, without anyone moved out by then.
  const [split, setSplit] = useState<SplitRule>(() => expense?.split ?? splitOn(group, fromRow?.date ?? todayISO()));
  const [custom, setCustom] = useState(!!expense && JSON.stringify(expense.split) !== JSON.stringify(splitOn(group, expense.date)));
  // Whoever was still there on its day, and whoever's on it already or picked.
  const parties = partiesOn(group, date, [...keep, ...(payer ? [payer] : []), ...Object.keys(split.parts)]);
  // The cost as it is now, not as it was when the sheet opened: another member may have linked it meanwhile.
  const latest = (expense && data.expenses?.find((e) => e.id === expense.id)) || expense;
  const existingLink = uid ? latest?.bankLinks?.[uid] : undefined;
  const [linkId, setLinkId] = useState<string | null>(existingLink?.txId ?? fromRow?.id ?? null);
  const [file, setFile] = useState<PickedFile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newId] = useState(() => expense?.id ?? newGroupDocId());
  // A new cost can come every month: saved as a bill too, with this cost as its first month paid.
  const [repeats, setRepeats] = useState(false);
  const [billId] = useState(() => newGroupDocId());
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date);
  // A bill's month has one ID (billExpenseId), so marking it paid elsewhere meanwhile doesn't make a second cost.
  const id = repeats && !expense && validDate ? billExpenseId(billId, monthKey(date)) : newId;
  const draft = JSON.stringify([amount, date, description, category, payer, split, linkId, file?.name, repeats]);
  const [opened] = useState(draft);
  const cents = parseUserMoney(amount);
  const categories = categoriesOf(data);
  const paidByMe = !!me && payer === me;

  /** A new day: the usual split on it (someone moved out by then, or not yet), unless the user changed the split. */
  function pickDate(day: string) {
    setDate(day);
    if (!custom && /^\d{4}-\d{2}-\d{2}$/.test(day)) setSplit(splitOn(group, day));
  }

  async function save() {
    if (!store || busy) return;
    if (cents == null || cents <= 0 || cents > MAX_GROUP_CENTS) return setError('Enter an amount, like 84.50.');
    if (!validDate) return setError('Pick a day.');
    if (!payer && !expense) return setError('Pick who paid.');
    const billName = (description.trim() || category.trim()).slice(0, MAX_GROUP_NAME);
    if (repeats && !expense && !billName) return setError('Say what it’s for, like “Rent”: that’s the bill’s name.');
    if (!partsValid(split)) return setError('Check the split: each part is a number.');
    const problem = splitProblem(split, cents, group.parties);
    if (problem) return setError(problem);
    const paidBy = payer ? { [payer]: cents } : latest && cents === latest.cents ? latest.paidBy : null;
    if (!paidBy) return setError('Pick who paid.');
    const moneyChanged = !!latest && (cents !== latest.cents || entriesKey(paidBy) !== entriesKey(latest.paidBy) || split.mode !== latest.split.mode || entriesKey(split.parts) !== entriesKey(latest.split.parts));
    const blocked = moneyChangeProblem(group, latest?.bankLinks, uid, moneyChanged);
    if (blocked) return setError(blocked);
    const now = Date.now();
    const next: GroupExpense = {
      ...(latest ?? { createdBy: uid ?? '', createdAt: now }),
      id,
      date,
      cents,
      description: description.trim().slice(0, MAX_GROUP_TEXT),
      category: category.trim().slice(0, MAX_GROUP_CATEGORY),
      paidBy,
      split,
      ...(expense ? { updatedBy: uid ?? '', updatedAt: now } : {}),
    };
    const bill: Bill | null =
      repeats && !expense && payer
        ? {
            id: billId,
            name: billName,
            cents,
            day: Number(date.slice(8, 10)),
            payer,
            // The group's usual split unless this cost changed it; a month someone's moved out is prorated (billExpense).
            split: custom ? split : null,
            category: next.category,
            from: monthKey(date),
            until: null,
            createdBy: uid ?? '',
            createdAt: now,
          }
        : null;
    if (bill) {
      next.billId = bill.id;
      next.billMonth = bill.from;
    }

    // The user's bank row: linked (filed as their share and the rest owed to them), kept, or unlinked (put back).
    // Not before the rows load: the link's row is needed to put it back or file it anew.
    if (existingLink && bank.all === null) return setError(ROWS_LOADING);
    const changes: RowChange[] = [];
    const links = { ...(latest?.bankLinks ?? {}) };
    const wanted = paidByMe ? linkId : null;
    if (uid && existingLink && existingLink.txId !== wanted) {
      const old = bank.byId.get(existingLink.txId);
      if (old) changes.push({ row: old, filing: unlinkedFiling(existingLink) });
      delete links[uid];
    }
    if (uid && me && wanted) {
      const row = bank.byId.get(wanted);
      if (row) {
        if (row.amountCents !== -cents) return setError(`The linked bank row is ${formatMoney(-row.amountCents)}. Unlink it to save another amount.`);
        const link = existingLink?.txId === row.id ? existingLink : linkOf(row);
        const filing = costFiling(row, next, me, group, myCategoryFor(row, link, next.category, bank.ownCategories), bank.owned);
        if (!filing) return setError('That split can’t be filed in your bank: check it adds up.');
        changes.push({ row, filing });
        links[uid] = link;
      } else if (!existingLink) {
        return setError(ROWS_LOADING);
      }
    }
    if (Object.keys(links).length) next.bankLinks = links;
    else delete next.bankLinks;

    setBusy(true);
    try {
      if (file) {
        await store.uploadReceipt(group.id, id, file);
        next.receipt = { contentType: file.contentType, addedBy: uid ?? '', addedAt: now };
      }
      const done = await withRows(bank.finance, bank.ownCategories, changes, async () => {
        if (!bill) return putGroupDocs(store, group.id, 'expenses', [next], latest ? [latest] : [], expense ? 'Saved the cost' : `Added ${formatMoney(cents)} to ${group.name}`);
        // The bill and its first month paid, as one write; Undo takes both back.
        await store.writeGroupDocs(group.id, [
          { kind: 'bills', put: bill },
          { kind: 'expenses', put: next },
        ]);
        return {
          message: `Added ${bill.name}, every month`,
          undo: () =>
            store.writeGroupDocs(group.id, [
              { kind: 'expenses', delete: next.id },
              { kind: 'bills', delete: bill.id },
            ]),
        };
      });
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
      setBusy(false);
    }
  }

  async function remove() {
    if (!store || !latest) return;
    const blocked = deleteProblem(group, latest.bankLinks, uid, existingLink, bank.all !== null);
    if (blocked) return setError(blocked);
    if (latest.billId && !(await confirm({ title: 'Mark the bill unpaid?', message: `This is ${formatMonth(latest.billMonth ?? '')}’s ${latest.description}. Deleting it shows the bill as not paid again.`, confirmLabel: 'Delete', destructive: true }))) return;
    // The user's bank row goes back to how it was filed before it was linked.
    const old = existingLink ? bank.byId.get(existingLink.txId) : undefined;
    try {
      const done = await withRows(bank.finance, bank.ownCategories, old && existingLink ? [{ row: old, filing: unlinkedFiling(existingLink) }] : [], () =>
        deleteGroupDocs(store, group.id, 'expenses', [latest], `Deleted ${latest.description || 'the cost'}`)
      );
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
            <Button label="Save" variant="primary" onPress={save} shortcut="Mod+Enter" loading={busy} disabled={busy} />
          </>
        )
      }>
      <View style={styles.pair}>
        <TextField label="Amount" prefix="$" value={amount} onChangeText={setAmount} onSubmitEditing={save} inputMode="decimal" keyboardType="decimal-pad" placeholder="0.00" style={styles.half} autoFocus={!expense && !fromRow} />
        <DateField label="Day" value={date} onChange={pickDate} onSubmit={save} style={styles.half} />
      </View>
      <TextField label="What for" value={description} onChangeText={setDescription} onSubmitEditing={save} placeholder="Groceries at Costco…" maxLength={MAX_GROUP_TEXT} />
      <View style={{ gap: Spacing.one }}>
        <TextField label="Category" value={category} onChangeText={setCategory} placeholder="Groceries" maxLength={MAX_GROUP_CATEGORY} />
        <ChipGroup<string> options={categories.map((c) => ({ value: c, label: c }))} value={category} onChange={(c) => setCategory(c === category ? '' : c)} />
      </View>
      {expense ? null : (
        <View style={{ gap: Spacing.one }}>
          <ChipGroup<'once' | 'monthly'>
            label="How often"
            options={[
              { value: 'once', label: 'Just once' },
              { value: 'monthly', label: 'Every month' },
            ]}
            value={repeats ? 'monthly' : 'once'}
            onChange={(v) => setRepeats(v === 'monthly')}
          />
          {repeats ? (
            <ThemedText type="caption" themeColor="textMuted">
              {validDate ? `Saved as paid for ${formatMonth(date.slice(0, 7))}. It comes back on day ${Number(date.slice(8, 10))} of each month under Recurring bills${Number(date.slice(8, 10)) > 28 ? ' (a short month’s last day)' : ''}, to mark paid each month.` : 'Pick a day: it comes back on that day each month.'}
            </ThemedText>
          ) : null}
        </View>
      )}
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
      {paidByMe ? (
        <BankLinkField
          linkId={linkId}
          onChange={setLinkId}
          cents={cents}
          date={date}
          direction="out"
          what={`Your budget counts ${me && cents ? formatMoney(sharesOf(split, cents)?.[me] ?? 0) : 'your share'} of it; the rest is filed as owed to you.`}
        />
      ) : null}
      <ReceiptField groupId={group.id} expense={expense} file={file} onFile={setFile} />
      <InlineError message={error} />
    </Sheet>
  );
}

type PickedFile = { blob: Blob; contentType: string; name: string };

/** A cost's receipt: open the one saved, or pick a photo or PDF to save with it. */
function ReceiptField({ groupId, expense, file, onFile }: { groupId: string; expense: GroupExpense | null; file: PickedFile | null; onFile: (f: PickedFile | null) => void }) {
  const { store } = useGroups();
  const [can, setCan] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    store?.canUploadReceipts().then(
      (c) => live && setCan(c),
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [store]);

  async function pick() {
    setError(null);
    try {
      const res = await DocumentPicker.getDocumentAsync({ type: ['image/*', 'application/pdf'], copyToCacheDirectory: true, multiple: false });
      if (res.canceled) return;
      const asset = res.assets[0];
      const blob = asset.file ?? (await (await fetch(asset.uri)).blob());
      const prepared = await prepareReceiptFile(blob, asset.mimeType ?? blob.type);
      if (prepared.blob.size > 10 * 1024 * 1024) return setError('That file is over 10 MB. Try a smaller photo.');
      if (!['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(prepared.contentType)) return setError('Pick a photo or a PDF.');
      onFile({ ...prepared, name: asset.name });
    } catch (e) {
      setError(errorText(e, 'That file couldn’t be opened.'));
    }
  }

  async function open() {
    if (!store || !expense) return;
    const url = await store.receiptUrl(groupId, expense.id);
    if (!url) return setError('Couldn’t open the receipt. Check your connection and try again.');
    if (Platform.OS === 'web') window.open(url, '_blank', 'noopener');
    else await Linking.openURL(url);
  }

  if (!expense?.receipt && !can) return null;
  return (
    <View style={{ gap: Spacing.one }}>
      <View style={styles.inline}>
        <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
          {file ? `Receipt: ${file.name}` : expense?.receipt ? 'Receipt saved' : 'Receipt'}
        </ThemedText>
        {expense?.receipt && !file ? <Button size="sm" icon="receipt" label="Open" onPress={open} /> : null}
        {can ? <Button size="sm" icon="add" label={file || expense?.receipt ? 'Replace' : 'Add a photo or PDF'} onPress={pick} /> : null}
      </View>
      <InlineError message={error} />
    </View>
  );
}

/* ------------------------------------------------------------- settling up */

export function SettleSheet({ visible, data, settlement, suggested, onClose }: { visible: boolean; data: GroupData; settlement: Settlement | null; suggested: Debt | null; onClose: () => void }) {
  if (!visible) return null;
  return <SettleForm key={settlement?.id ?? `new-${suggested?.from}-${suggested?.to}`} data={data} settlement={settlement} suggested={suggested} onClose={onClose} />;
}

function SettleForm({ data, settlement, suggested, onClose }: { data: GroupData; settlement: Settlement | null; suggested: Debt | null; onClose: () => void }) {
  const { store, uid } = useGroups();
  const bank = useGroupBank();
  const undo = useUndo();
  const { group } = data;
  const me = Object.entries(group.parties).find(([, p]) => p.uid === uid)?.[0] ?? null;
  const [from, setFrom] = useState<PartyId | null>(settlement?.from ?? suggested?.from ?? null);
  const [to, setTo] = useState<PartyId | null>(settlement?.to ?? suggested?.to ?? null);
  const [amount, setAmount] = useState(settlement ? centsToInput(settlement.cents) : suggested ? centsToInput(suggested.cents) : '');
  const [date, setDate] = useState(settlement?.date ?? todayISO());
  // Whoever was still there on its day, and whoever's on it already or picked.
  const parties = partiesOn(group, date, [settlement?.from, settlement?.to, suggested?.from, suggested?.to, from, to].filter((p): p is PartyId => !!p));
  const [note, setNote] = useState(settlement?.note ?? '');
  // The payment as it is now, not as it was when the sheet opened: another member may have linked it meanwhile.
  const latest = (settlement && data.settlements?.find((s) => s.id === settlement.id)) || settlement;
  const existingLink = uid ? latest?.bankLinks?.[uid] : undefined;
  const [linkId, setLinkId] = useState<string | null>(existingLink?.txId ?? null);
  const [error, setError] = useState<string | null>(null);
  const [id] = useState(() => settlement?.id ?? newGroupDocId());
  const draft = JSON.stringify([from, to, amount, date, note, linkId]);
  const [opened] = useState(draft);
  const cents = parseUserMoney(amount);
  const name = (p: PartyId | null) => (p ? (group.parties[p]?.name ?? 'Someone') : '…');
  // A payment between the user and another person, or a business someone else runs: theirs to find in their bank (one
  // with a business they run or own is between its books and theirs).
  const other = from === me ? to : to === me ? from : null;
  const linkable = !!me && !!uid && !!other && settlesWith(group.parties[other], uid, bank.owned);
  // A new payment someone recorded already (the other person, from their side of the same e-Transfer): recording it
  // again would count it twice, so the form offers that one instead.
  const twin = useMemo(
    () => (!settlement && uid && from && to && from !== to && cents && /^\d{4}-\d{2}-\d{2}$/.test(date) ? (paymentMatches(data.settlements ?? [], { from, to, cents, date }, uid)[0] ?? null) : null),
    [settlement, uid, from, to, cents, date, data.settlements]
  );
  // A ref: a second press can land before the re-render that would show it's saving.
  const saving = useRef(false);

  /** Uses the payment recorded already: links the user's bank row to it, if they picked one, rather than adding another. */
  async function takeTwin() {
    if (!store || !twin || saving.current) return;
    const wanted = linkable && uid && me ? linkId : null;
    if (!wanted || !uid || !me) return onClose();
    const row = bank.byId.get(wanted);
    if (!row) return setError(ROWS_LOADING);
    if (row.amountCents !== (twin.from === me ? -twin.cents : twin.cents)) return setError('That bank row isn’t this payment’s amount. Unlink it, or pick the one that is.');
    saving.current = true;
    try {
      const done = await linkPayment(bank, store, group.id, twin, row, me, uid, `Linked ${name(twin.from)} paying ${name(twin.to)} ${formatMoney(twin.cents)} to your bank`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    } finally {
      saving.current = false;
    }
  }

  async function save() {
    if (!store || saving.current) return;
    if (!from || !to) return setError('Pick who paid and who got it.');
    if (from === to) return setError('Pick two different people.');
    if (cents == null || cents <= 0 || cents > MAX_GROUP_CENTS) return setError('Enter an amount, like 600.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('Pick a day.');
    const blocked = moneyChangeProblem(group, latest?.bankLinks, uid, !!latest && (cents !== latest.cents || from !== latest.from || to !== latest.to));
    if (blocked) return setError(blocked);
    const now = Date.now();
    const next: Settlement = { ...(latest ?? { createdBy: uid ?? '', createdAt: now }), id, from, to, cents, date, note: note.trim().slice(0, MAX_GROUP_TEXT), ...(settlement ? { updatedBy: uid ?? '', updatedAt: now } : {}) };

    if (existingLink && bank.all === null) return setError(ROWS_LOADING);
    const changes: RowChange[] = [];
    const links = { ...(latest?.bankLinks ?? {}) };
    const wanted = linkable ? linkId : null;
    if (uid && existingLink && existingLink.txId !== wanted) {
      const old = bank.byId.get(existingLink.txId);
      if (old) changes.push({ row: old, filing: unlinkedFiling(existingLink) });
      delete links[uid];
    }
    if (uid && me && wanted) {
      const row = bank.byId.get(wanted);
      if (row) {
        // The right money, the right way: out of the user's account when they paid, into it when they got it.
        if (row.amountCents !== (from === me ? -cents : cents)) {
          return setError(`The linked bank row is ${formatMoney(Math.abs(row.amountCents))} ${row.amountCents < 0 ? 'out of' : 'into'} your account. Unlink it to save another amount, or who paid whom.`);
        }
        const filing = paymentFiling(next, me);
        if (filing) {
          changes.push({ row, filing });
          links[uid] = existingLink?.txId === row.id ? existingLink : linkOf(row);
        }
      } else if (!existingLink) {
        return setError(ROWS_LOADING);
      }
    }
    if (Object.keys(links).length) next.bankLinks = links;
    else delete next.bankLinks;

    saving.current = true;
    try {
      const done = await withRows(bank.finance, bank.ownCategories, changes, () =>
        putGroupDocs(store, group.id, 'settlements', [next], latest ? [latest] : [], `${name(from)} paid ${name(to)} ${formatMoney(cents)}`)
      );
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
    } finally {
      saving.current = false;
    }
  }

  async function remove() {
    if (!store || !latest) return;
    const blocked = deleteProblem(group, latest.bankLinks, uid, existingLink, bank.all !== null);
    if (blocked) return setError(blocked);
    const old = existingLink ? bank.byId.get(existingLink.txId) : undefined;
    try {
      const done = await withRows(bank.finance, bank.ownCategories, old && existingLink ? [{ row: old, filing: unlinkedFiling(existingLink) }] : [], () =>
        deleteGroupDocs(store, group.id, 'settlements', [latest], 'Deleted the payment')
      );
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
      {linkable ? (
        <BankLinkField
          linkId={linkId}
          onChange={setLinkId}
          cents={cents}
          date={date}
          direction={from === me ? 'out' : 'in'}
          what={from === me ? 'Your budget leaves it out of your spending: your share of what they paid counted when it was added.' : 'Your budget leaves it out of your income: it’s money you were owed coming back.'}
        />
      ) : null}
      {twin ? (
        <View style={styles.inline}>
          <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
            {name(twin.from)} paying {name(twin.to)} {formatMoney(twin.cents)} is recorded already, {formatDay(twin.date)}. If it’s the same money, use that one{linkable && linkId ? ', with your bank row linked to it' : ''}, so it isn’t counted twice.
          </ThemedText>
          <Button size="sm" label="Use that one" onPress={takeTwin} />
        </View>
      ) : null}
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
      title={bill ? `Edit ${bill.name}` : 'Add a recurring bill'}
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
        <ChipGroup<string> options={categories.map((c) => ({ value: c, label: c }))} value={category} onChange={(c) => setCategory(c === category ? '' : c)} />
      </View>
      <ChipGroup<string> label="From" options={monthOptions} value={from} onChange={setFrom} />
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
  const bank = useGroupBank();
  const undo = useUndo();
  const { group } = data;
  const me = Object.entries(group.parties).find(([, p]) => p.uid === uid)?.[0] ?? null;
  const [amount, setAmount] = useState(centsToInput(bill.cents));
  const [payer, setPayer] = useState<PartyId>(bill.payer);
  const [date, setDate] = useState(() => {
    const due = billDate(bill, month);
    const today = todayISO();
    return monthKey(today) === month && today < due ? today : due;
  });
  const parties = partiesOn(group, date, [bill.payer, payer]);
  const [linkId, setLinkId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cents = parseUserMoney(amount);

  async function save() {
    if (!store) return;
    if (cents == null || cents <= 0 || cents > MAX_GROUP_CENTS) return setError('Enter what it came to.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('Pick a day.');
    const expense: GroupExpense = { ...billExpense(bill, month, group, uid ?? '', Date.now(), cents), date, paidBy: { [payer]: cents } };
    // Someone else marked it paid meanwhile: saving over theirs would lose it, and any bank row they linked to it.
    if (data.expenses?.some((e) => e.id === expense.id)) return setError(`${bill.name} is already marked paid for ${formatMonth(month)}. Open it under Recurring bills to change what was paid.`);
    const problem = splitProblem(expense.split, cents, group.parties);
    if (problem) return setError(`${problem} Edit the bill’s split first.`);
    // Paid from the user's own bank: their row filed as their share, the rest owed to them.
    const changes: RowChange[] = [];
    const row = linkId && payer === me ? bank.byId.get(linkId) : undefined;
    if (row && me && uid) {
      const filing = costFiling(row, expense, me, group, myCategoryFor(row, undefined, expense.category, bank.ownCategories), bank.owned);
      if (!filing) return setError(`The linked bank row is ${formatMoney(-row.amountCents)}. Unlink it to save another amount.`);
      changes.push({ row, filing });
      expense.bankLinks = { [uid]: linkOf(row) };
    }
    try {
      const done = await withRows(bank.finance, bank.ownCategories, changes, () => putGroupDocs(store, group.id, 'expenses', [expense], [], `${bill.name} for ${formatMonth(month)} is paid`));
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
      {me && payer === me ? (
        <BankLinkField linkId={linkId} onChange={setLinkId} cents={cents} date={date} direction="out" what="Your budget counts your share of it; the rest is filed as owed to you." />
      ) : null}
      <InlineError message={error} />
    </Sheet>
  );
}

/* -------------------------------------------------------- paying back loans */

/** When a repayment is recorded: called from a tap, never while drawing. */
const stamp = () => Date.now();

/**
 * A business pays back what it owes (pairwiseDebts) out of `available`: shared in proportion to each loan
 * (repaymentPlan), recorded as one payment to each lender, less any of it a lender recorded already (repaymentLeft).
 */
export function RepaySheet({ visible, data, business, onClose }: { visible: boolean; data: GroupData; business: PartyId; onClose: () => void }) {
  if (!visible) return null;
  return <RepayForm data={data} business={business} onClose={onClose} />;
}

function RepayForm({ data, business, onClose }: { data: GroupData; business: PartyId; onClose: () => void }) {
  const { store, uid } = useGroups();
  const undo = useUndo();
  const { group } = data;
  const expenses = data.expenses ?? [];
  const settlements = data.settlements ?? [];
  const total = pairwiseDebts(expenses, settlements).reduce((s, d) => s + (d.from === business ? d.cents : 0), 0);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayISO());
  // The user says the payments recorded already around this day are other money, not part of this repayment.
  const [separate, setSeparate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A ref as well as state: a second press can land before the re-render that disables Record, and each press makes
  // new payments.
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const cents = parseUserMoney(amount);
  // A lender may have recorded their part from their side already: that's taken off, not recorded again.
  const recorded = /^\d{4}-\d{2}-\d{2}$/.test(date) ? recordedRepayments(settlements, business, date, uid ?? '') : [];
  const { payments, counted } = cents && cents > 0 ? repaymentLeft(cents, business, expenses, settlements, separate ? [] : recorded) : { payments: [], counted: [] };
  const name = (p: PartyId) => group.parties[p]?.name ?? 'Someone';

  async function save() {
    if (!store || saving.current) return;
    if (!payments.length) return setError(counted.length ? 'The payments recorded already cover it: there’s nothing left to record.' : 'Enter what the business can pay back now.');
    const now = stamp();
    // Each says which recorded payments it took in, so a later repayment doesn't take them in again; on each, so
    // deleting one of them still leaves it said.
    const covers = counted.length ? { covers: counted.map((s) => s.id) } : {};
    const docs: Settlement[] = payments.map((d) => ({ id: newGroupDocId(), date, cents: d.cents, from: business, to: d.to, note: 'Loan repayment', ...covers, createdBy: uid ?? '', createdAt: now }));
    saving.current = true;
    setBusy(true);
    try {
      const done = await putGroupDocs(store, group.id, 'settlements', docs, [], `${name(business)} paid back ${formatMoney(docs.reduce((s, d) => s + d.cents, 0))}`);
      onClose();
      undo(done);
    } catch (e) {
      setError(errorText(e, 'That didn’t save.'));
      saving.current = false;
      setBusy(false);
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
          <Button label="Record payments" variant="primary" onPress={save} shortcut="Mod+Enter" loading={busy} disabled={!payments.length || busy} />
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
      {recorded.length ? (
        <View style={styles.inline}>
          <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
            {recorded.map((s) => `${name(s.from)} paying ${name(s.to)} ${formatMoney(s.cents)} is recorded already, ${formatDay(s.date)}. `)}
            {separate ? 'As other money, it isn’t taken off: all of this repayment is recorded.' : 'As part of this repayment, it’s taken off what’s recorded now, so it isn’t counted twice.'}
            {counted.length && !payments.length ? ' That covers all of it: there’s nothing left to record.' : ''}
          </ThemedText>
          <Button size="sm" label={separate ? 'It’s part of this' : 'It’s other money'} onPress={() => setSeparate(!separate)} />
        </View>
      ) : null}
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
