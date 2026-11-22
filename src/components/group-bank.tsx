import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, Divider, InlineError, Sheet, TextField } from '@/components/ui';
import { useUndo } from '@/components/undo-toast';
import { Spacing } from '@/constants/theme';
import { useAllTransactions, useFinance } from '@/data/finance';
import { putGroupDocs, withRows } from '@/data/group-actions';
import type { GroupStore } from '@/data/group-store';
import { useGroups, type GroupData } from '@/data/groups';
import type { Done } from '@/data/project-actions';
import { businessOf } from '@/lib/business';
import { addDays, formatDay, todayISO } from '@/lib/dates';
import {
  billReminders,
  costFiling,
  costLinkSuggestions,
  linkableRows,
  linkedRowIds,
  linkOf,
  missingSharedCategories,
  myCategoryFor,
  paybackSince,
  paybackSuggestions,
  paymentFiling,
  rowMatches,
  strandedFiling,
  strandedRows,
  type CostLinkSuggestion,
  type PaybackSuggestion,
} from '@/lib/group-money';
import { myParty, newGroupDocId, pairwiseDebts, type GroupExpense, type PartyId, type Settlement } from '@/lib/groups';
import { formatMoney } from '@/lib/money';
import { taggable } from '@/lib/projects';
import type { Transaction } from '@/lib/types';

/**
 * The user's bank rows as the shared groups see them: every row (for the ones already linked), the ones they may
 * link (their own personal money, in CAD, not a transfer, not split, not linked yet), and their own categories and
 * businesses. Rows load with the whole history (shared with Projects and the Business tab); null until then.
 */
export function useGroupBank() {
  const { store: finance, accountsById, businesses, roleOf, categoriesOf } = useFinance();
  const { uid, groups } = useGroups();
  const all = useAllTransactions(true);
  const byId = useMemo(() => new Map((all ?? []).map((t) => [t.id, t])), [all]);
  const linked = useMemo(() => (uid && groups ? linkedRowIds(groups.flatMap((g) => [...(g.expenses ?? []), ...(g.settlements ?? [])]), uid) : new Set<string>()), [uid, groups]);
  const personal = useCallback((t: Transaction) => taggable(t, accountsById, roleOf) && businessOf(t, accountsById, businesses) === null, [accountsById, roleOf, businesses]);
  const rows = useMemo(() => (all ? linkableRows(all, personal, linked) : null), [all, personal, linked]);
  const owned = useMemo(() => new Set(businesses.filter((b) => b.role === 'owner').map((b) => b.id)), [businesses]);
  const ownCategories = useMemo(() => categoriesOf(null), [categoriesOf]);
  return { finance, uid, all, byId, rows, owned, ownCategories, accountsById, personal };
}

/**
 * Adds the shared categories once the user is in a group, before any row is linked: their share of a cost someone
 * else paid counts on "Your share of shared costs" (myShareParts) when no category of theirs fits its label, and a
 * category the budget doesn't have would read as a row to categorize. Once a session, so one deleted isn't fought over.
 */
export function SharedCategories() {
  const { store, categoriesOf } = useFinance();
  const { groups } = useGroups();
  const tried = useRef(false);
  const need = !!groups?.length && missingSharedCategories(categoriesOf(null)).length > 0;
  useEffect(() => {
    if (!need || tried.current) return;
    tried.current = true;
    (async () => {
      for (const c of missingSharedCategories(categoriesOf(null))) await store.saveCategory(c);
    })().catch((e) => console.error('Adding the shared categories failed', e));
  }, [need, store, categoriesOf]);
  return null;
}

/** Said when a link would change but the row it's about hasn't loaded yet: dropping the link then would strand it. */
export const ROWS_LOADING = 'Your transactions are still loading. Try again in a moment.';

/** A bank row in a line: what, where, when, how much. */
export function BankRowLine({ row, action, onPress }: { row: Transaction; action?: string; onPress?: () => void }) {
  const { accountsById } = useFinance();
  return (
    <View style={styles.row}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <ThemedText numberOfLines={1}>{row.description}</ThemedText>
        <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
          {formatDay(row.date)} · {accountsById.get(row.accountId)?.name ?? 'Bank'}
        </ThemedText>
      </View>
      <ThemedText tabular style={{ fontWeight: 600 }}>
        {formatMoney(row.amountCents, { signed: true })}
      </ThemedText>
      {action && onPress ? <Button size="sm" label={action} accessibilityLabel={`${action}: ${row.description}, ${formatMoney(row.amountCents)}`} onPress={onPress} /> : null}
    </View>
  );
}

/**
 * Which of the user's bank rows a cost or payment was paid with, in its form: the one linked, with Unlink, or the
 * rows that may be it (same amount, the right way, within 10 days) to pick. `what` says what linking does.
 */
export function BankLinkField({
  linkId,
  onChange,
  cents,
  date,
  direction,
  what,
}: {
  linkId: string | null;
  onChange: (id: string | null) => void;
  cents: number | null;
  date: string;
  direction: 'out' | 'in';
  what: string;
}) {
  const { byId, rows } = useGroupBank();
  const linked = linkId ? byId.get(linkId) : undefined;
  const matches = useMemo(() => (cents && rows && /^\d{4}-\d{2}-\d{2}$/.test(date) ? rowMatches(cents, date, direction, rows).slice(0, 4) : []), [cents, date, direction, rows]);
  return (
    <View style={{ gap: Spacing.two }}>
      <Divider />
      <ThemedText type="smallBold">In your bank</ThemedText>
      {linkId ? (
        linked ? (
          <>
            <BankRowLine row={linked} action="Unlink" onPress={() => onChange(null)} />
            <ThemedText type="caption" themeColor="textMuted">
              {what}
            </ThemedText>
          </>
        ) : rows === null ? (
          // No Unlink until the row is here: unlinking puts it back as it was, which needs it.
          <ThemedText type="small" themeColor="textMuted">
            Loading your transactions…
          </ThemedText>
        ) : (
          <View style={styles.row}>
            <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
              Linked to a bank row that isn’t there any more.
            </ThemedText>
            <Button size="sm" label="Unlink" onPress={() => onChange(null)} />
          </View>
        )
      ) : rows === null ? (
        <ThemedText type="small" themeColor="textMuted">
          Loading your transactions…
        </ThemedText>
      ) : matches.length ? (
        <>
          <ThemedText type="small" themeColor="textSecondary">
            Is it one of these? Link it, and your budget counts only your share.
          </ThemedText>
          {matches.map((t) => (
            <BankRowLine key={t.id} row={t} action="Link" onPress={() => onChange(t.id)} />
          ))}
        </>
      ) : (
        <ThemedText type="small" themeColor="textMuted">
          {cents ? `No row of ${formatMoney(cents)} ${direction === 'out' ? 'out of' : 'into'} your accounts within 10 days of ${formatDay(date)} yet.` : 'Enter the amount to find it in your bank.'}
        </ThemedText>
      )}
    </View>
  );
}

/* ------------------------------------------------------------- from the bank */

/** The user's money out of the last 90 days that isn't linked yet: pick one to add it to the group as a cost. */
export function FromBankSheet({ visible, onPick, onClose }: { visible: boolean; onPick: (row: Transaction) => void; onClose: () => void }) {
  const { rows } = useGroupBank();
  const [query, setQuery] = useState('');
  if (!visible) return null;
  const since = addDays(todayISO(), -90);
  const q = query.trim().toLowerCase();
  const list = (rows ?? []).filter((t) => t.amountCents < 0 && t.date >= since && (!q || t.description.toLowerCase().includes(q))).slice(0, 40);
  return (
    <Sheet visible onClose={onClose} title="Add from your bank" footer={<Button label="Close" onPress={onClose} />}>
      <ThemedText type="small" themeColor="textSecondary">
        Pick what you paid for the group. It’s added as a cost you paid, and your budget then counts only your share of it.
      </ThemedText>
      <TextField label="Search" value={query} onChangeText={setQuery} placeholder="Rent, Costco…" autoFocus={Platform.OS === 'web'} />
      {rows === null ? (
        <ThemedText type="small" themeColor="textMuted">
          Loading your transactions…
        </ThemedText>
      ) : list.length === 0 ? (
        <ThemedText type="small" themeColor="textMuted">
          {q ? 'Nothing matches.' : 'No money out in the last 90 days that isn’t linked already.'}
        </ThemedText>
      ) : (
        list.map((t, i) => (
          <View key={t.id}>
            {i > 0 ? <Divider /> : null}
            <BankRowLine row={t} action="Add" onPress={() => onPick(t)} />
          </View>
        ))
      )}
    </Sheet>
  );
}

/* ---------------------------------------------------------------- paybacks */

/** When a payment is recorded: called from a tap, never while drawing. */
const stamp = () => Date.now();

const DISMISSED_KEY = 'budget-dismissed-paybacks';
/** Rows the user kept as filed from "Still filed as shared": one they filed so by hand looks just like one stranded. */
const KEPT_SHARED_KEY = 'budget-kept-shared-rows';
function readDismissed(key = DISMISSED_KEY): string[] {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(key) ?? '[]') as string[];
  } catch {
    return [];
  }
}
function writeDismissed(ids: string[], key = DISMISSED_KEY) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(ids.slice(-200)));
  } catch {
    // A convenience: without storage, a dismissed row shows again next time.
  }
}

/**
 * Costs the user paid with no bank row linked yet (one added before the row was imported, say), each with the row that
 * may be it: one tap links it as the cost form does (costFiling), so their budget counts only their share, and a
 * payback for the rest, recorded as settling up, isn't left counting the others' shares as their spending.
 */
export function LinkCostsCard({ data }: { data: GroupData }) {
  const { finance, uid, rows, owned, ownCategories } = useGroupBank();
  const undo = useUndo();
  const { store } = useGroups();
  const [dismissed, setDismissed] = useState(readDismissed);
  const [error, setError] = useState<string | null>(null);
  const me = uid ? myParty(data.group, uid) : null;
  const key = (s: CostLinkSuggestion) => `${s.expense.id}/${s.row.id}`;
  const found = useMemo(
    () => (rows && me && uid && data.expenses ? costLinkSuggestions(data.expenses, me, uid, rows).filter((s) => !dismissed.includes(key(s))).slice(0, 5) : []),
    [rows, me, uid, data.expenses, dismissed]
  );

  async function link({ expense, row }: CostLinkSuggestion) {
    if (!store || !uid || !me) return;
    setError(null);
    // Linked meanwhile (on another of the user's devices): nothing to do.
    if (expense.bankLinks?.[uid]) return;
    const filing = costFiling(row, expense, me, data.group, myCategoryFor(row, undefined, expense.category, ownCategories), owned);
    if (!filing) return setError('That split can’t be filed in your bank: check it adds up.');
    const next: GroupExpense = { ...expense, bankLinks: { ...expense.bankLinks, [uid]: linkOf(row) } };
    try {
      const done = await withRows(finance, ownCategories, [{ row, filing }], () =>
        putGroupDocs(store, data.group.id, 'expenses', [next], [expense], `Linked ${expense.description || 'the cost'} to your bank`)
      );
      undo(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  function dismiss(s: CostLinkSuggestion) {
    const next = [...dismissed, key(s)];
    setDismissed(next);
    writeDismissed(next);
  }

  if (!found.length || !me || !store || !uid) return null;
  return (
    <Card title="Costs you paid">
      <ThemedText type="small" themeColor="textSecondary">
        These aren’t linked to your bank yet, so your budget counts all of each, the others’ shares too. Link one, and only your share counts: the rest is owed to you.
      </ThemedText>
      {found.map((s, i) => (
        <View key={key(s)}>
          {i > 0 ? <Divider /> : null}
          <ThemedText type="smallBold" numberOfLines={1}>
            {s.expense.description || s.expense.category || 'Cost'}, {formatDay(s.expense.date)}
          </ThemedText>
          <BankRowLine row={s.row} />
          <View style={styles.actions}>
            <Button size="sm" variant="primary" icon="check" label="Link it" accessibilityLabel={`Link ${s.expense.description || 'the cost'} to ${s.row.description}, ${formatMoney(s.row.amountCents)}`} onPress={() => link(s)} />
            <Button size="sm" variant="ghost" label="Not this one" onPress={() => dismiss(s)} />
          </View>
        </View>
      ))}
      <InlineError message={error} />
    </Card>
  );
}

/**
 * Links the user's bank row to a payment recorded already (by someone else from their side, say), as the payment
 * form does: only their own link is written, and the row is filed as settling up (paymentFiling).
 */
export function linkPayment(
  bank: Pick<ReturnType<typeof useGroupBank>, 'finance' | 'ownCategories'>,
  store: GroupStore,
  groupId: string,
  payment: Settlement,
  row: Transaction,
  me: PartyId,
  uid: string,
  message: string
): Promise<Done> {
  const filing = paymentFiling(payment, me);
  if (!filing) return Promise.reject(new Error('That payment isn’t yours to link.'));
  const next: Settlement = { ...payment, bankLinks: { ...payment.bankLinks, [uid]: linkOf(row) } };
  return withRows(bank.finance, bank.ownCategories, [{ row, filing }], () => putGroupDocs(store, groupId, 'settlements', [next], [payment], message));
}

/**
 * e-Transfers in the user's bank that name someone in the group: one tap records the payment and links the row, so
 * it's settling up (paymentFiling), out of both their spending and their income. From as far back as the user's
 * groups go (paybackSince): one sent toward a cost from before they joined counts twice until it's recorded. One the
 * other person recorded already from their side is linked to theirs, not recorded again: that would count it twice.
 */
export function PaybacksCard({ data }: { data: GroupData }) {
  const { finance, uid, rows, owned, ownCategories } = useGroupBank();
  const undo = useUndo();
  const { store, groups } = useGroups();
  const [dismissed, setDismissed] = useState(readDismissed);
  const [error, setError] = useState<string | null>(null);
  // A ref as well as state: a second tap can land before the re-render that disables the button.
  const recording = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const me = uid ? myParty(data.group, uid) : null;
  const since = useMemo(() => paybackSince((groups ?? [data]).flatMap((g) => [...(g.expenses ?? []), ...(g.settlements ?? [])]), todayISO()), [groups, data]);
  // Not until the group's payments load: one recorded already is linked to, not recorded again.
  const found = useMemo(
    () =>
      rows && me && uid && data.settlements
        ? paybackSuggestions(rows, data.group, me, todayISO(), since, uid, owned, data.settlements)
            .filter((s) => !dismissed.includes(s.row.id))
            .slice(0, 5)
        : [],
    [rows, me, uid, data.group, data.settlements, since, owned, dismissed]
  );
  const name = (id: PartyId) => (id === me ? 'you' : (data.group.parties[id]?.name ?? 'Someone'));

  async function record(s: PaybackSuggestion) {
    if (!store || !uid || !me || recording.current) return;
    recording.current = true;
    setBusy(s.row.id);
    setError(null);
    const cents = Math.abs(s.row.amountCents);
    try {
      let done: Done;
      if (s.payment) {
        done = await linkPayment({ finance, ownCategories }, store, data.group.id, s.payment, s.row, me, uid, `Linked ${name(s.from)} paying ${name(s.to)} ${formatMoney(cents)} to your bank`);
      } else {
        const settlement: Settlement = { id: newGroupDocId(), date: s.row.date, cents, from: s.from, to: s.to, note: 'E-Transfer', bankLinks: { [uid]: linkOf(s.row) }, createdBy: uid, createdAt: stamp() };
        done = await withRows(finance, ownCategories, [{ row: s.row, filing: paymentFiling(settlement, me)! }], () =>
          putGroupDocs(store, data.group.id, 'settlements', [settlement], [], `Recorded ${name(s.from)} paying ${name(s.to)} ${formatMoney(cents)}`)
        );
      }
      undo(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    } finally {
      recording.current = false;
      setBusy(null);
    }
  }

  function dismiss(id: string) {
    const next = [...dismissed, id];
    setDismissed(next);
    writeDismissed(next);
  }

  if (!found.length || !me || !store || !uid) return null;
  return (
    <Card title="From your bank">
      <ThemedText type="small" themeColor="textSecondary">
        These look like payments between you and someone here. Record one, and it’s kept out of your spending and income: your share of each cost counts with the cost instead, from before you joined too. Link the costs you paid to your bank too, so only your share of those counts.
      </ThemedText>
      {found.map((s, i) => (
        <View key={s.row.id}>
          {i > 0 ? <Divider /> : null}
          <BankRowLine row={s.row} />
          {s.payment ? (
            <ThemedText type="caption" themeColor="textMuted">
              Recorded already, {formatDay(s.payment.date)}: this links your bank row to it, so it counts once.
            </ThemedText>
          ) : null}
          <View style={styles.actions}>
            <Button
              size="sm"
              variant="primary"
              icon="check"
              label={`${s.from === me ? 'You' : name(s.from)} paid ${name(s.to)}`}
              loading={busy === s.row.id}
              disabled={!!busy}
              onPress={() => record(s)}
            />
            <Button size="sm" variant="ghost" label="Not a payment" disabled={!!busy} onPress={() => dismiss(s.row.id)} />
          </View>
        </View>
      ))}
      <InlineError message={error} />
    </Card>
  );
}

/**
 * On the Shared screen: the user's bank rows still filed as shared that no group links any more (a group deleted, a
 * cost or payment deleted on someone else's phone, a group left), each to put back whole, or keep as it is (one the
 * user filed so themselves). Only once every group the user is in has loaded, so a row isn't taken for stranded while
 * its link is on its way.
 */
export function StrandedRowsCard() {
  const { finance, uid, all, personal, ownCategories } = useGroupBank();
  const { groups, error } = useGroups();
  const undo = useUndo();
  const [failed, setFailed] = useState<string | null>(null);
  const [kept, setKept] = useState(() => readDismissed(KEPT_SHARED_KEY));
  const stranded = useMemo(() => {
    if (!all || !uid || !groups || error || groups.some((g) => !g.expenses || !g.settlements)) return [];
    return strandedRows(all.filter(personal), linkedRowIds(groups.flatMap((g) => [...g.expenses!, ...g.settlements!]), uid)).filter((t) => !kept.includes(t.id));
  }, [all, uid, groups, error, personal, kept]);

  function keep(id: string) {
    const next = [...kept, id];
    setKept(next);
    writeDismissed(next, KEPT_SHARED_KEY);
  }

  async function putBack(row: Transaction) {
    setFailed(null);
    try {
      undo(await withRows(finance, ownCategories, [{ row, filing: strandedFiling(row) }], async () => ({ message: `Put back ${row.description}`, undo: async () => undefined })));
    } catch (e) {
      setFailed(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  if (!stranded.length) return null;
  return (
    <Card title="Still filed as shared">
      <ThemedText type="small" themeColor="textSecondary">
        {stranded.length === 1 ? 'This bank row is' : `These ${stranded.length} bank rows are`} still split as shared costs, but no group links {stranded.length === 1 ? 'it' : 'them'} any more: a group or a cost was deleted, or you left a group. Put one back to count it whole again, on your share’s category or uncategorized, or keep it as it is if you filed it so yourself.
      </ThemedText>
      {stranded.slice(0, 10).map((t, i) => (
        <View key={t.id}>
          {i > 0 ? <Divider /> : null}
          <BankRowLine row={t} />
          <View style={styles.actions}>
            <Button size="sm" variant="primary" label="Put back" accessibilityLabel={`Put back: ${t.description}, ${formatMoney(t.amountCents)}`} onPress={() => putBack(t)} />
            <Button size="sm" variant="ghost" label="Keep as it is" accessibilityLabel={`Keep as it is: ${t.description}`} onPress={() => keep(t.id)} />
          </View>
        </View>
      ))}
      <InlineError message={failed} />
    </Card>
  );
}

/* --------------------------------------------------------------- elsewhere */

/** On the Overview: the group bills the user pays that are due in the next few days, or late. */
export function SharedRemindersCard() {
  const { groups, uid } = useGroups();
  const today = todayISO();
  const due = useMemo(() => (groups && uid ? billReminders(groups, uid, today) : []), [groups, uid, today]);
  if (!due.length) return null;
  return (
    <Card title="Bills you pay">
      {due.map((r, i) => (
        <View key={`${r.group.id}-${r.bill.id}`}>
          {i > 0 ? <Divider /> : null}
          <View style={styles.row}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <ThemedText numberOfLines={1}>{r.bill.name}</ThemedText>
              <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
                {r.group.name} · {r.late ? 'was due' : 'due'} {formatDay(r.date)}
              </ThemedText>
            </View>
            <ThemedText tabular style={{ fontWeight: 600 }}>
              {formatMoney(r.bill.cents)}
            </ThemedText>
            {r.late ? <Badge label="Not paid yet" status="warning" /> : null}
            <Button size="sm" label="Open" accessibilityLabel={`Open ${r.group.name}`} onPress={() => router.navigate({ pathname: '/shared', params: { id: r.group.id } })} />
          </View>
        </View>
      ))}
    </Card>
  );
}

/**
 * On the Business tab: what a business the user owns owes the people who paid its costs from their own pockets, in
 * every group it's in, with a way to pay them back from its income.
 */
export function BusinessLoansCard({ businessId }: { businessId: string }) {
  const { groups, uid } = useGroups();
  const loans = useMemo(
    () =>
      (groups ?? []).flatMap((g) => {
        if (!g.expenses || !g.settlements) return [];
        const party = Object.entries(g.group.parties).find(([, p]) => p.kind === 'business' && p.businessId === businessId && p.actingUid === uid)?.[0];
        if (!party) return [];
        const owed = pairwiseDebts(g.expenses, g.settlements).filter((d) => d.from === party);
        return owed.length ? [{ data: g, owed }] : [];
      }),
    [groups, uid, businessId]
  );
  if (!loans.length) return null;
  return (
    <Card title="Loans to pay back">
      {loans.map(({ data, owed }) => {
        const me = uid ? myParty(data.group, uid) : null;
        const name = (id: PartyId) => (id === me ? 'You' : (data.group.parties[id]?.name ?? 'Someone'));
        return (
          <View key={data.group.id} style={{ gap: Spacing.one }}>
            {owed.map((d) => (
              <View key={d.to} style={styles.row}>
                <ThemedText style={{ flex: 1 }}>{name(d.to)}</ThemedText>
                <ThemedText tabular style={{ fontWeight: 600 }}>
                  {formatMoney(d.cents)}
                </ThemedText>
              </View>
            ))}
            <View style={styles.row}>
              <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
                Paid from your pockets in {data.group.name}, to pay back from its income.
              </ThemedText>
              <Button size="sm" label="Pay back" onPress={() => router.navigate({ pathname: '/shared', params: { id: data.group.id } })} />
            </View>
          </View>
        );
      })}
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two, paddingVertical: 6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two, paddingBottom: Spacing.one },
});
