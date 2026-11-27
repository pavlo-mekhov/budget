import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { FromBankSheet, LinkCostsCard, PaybacksCard, ROWS_LOADING, StrandedRowsCard, useGroupBank } from '@/components/group-bank';
import { BillSheet, ExpenseSheet, GroupSheet, InviteSheet, PayBillSheet, RepaySheet, SettleSheet } from '@/components/groups';
import { saveCsv } from '@/components/save-csv';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, Divider, EmptyState, Grid, InlineError, Screen, SkeletonCard, type Status } from '@/components/ui';
import { useUndo } from '@/components/undo-toast';
import { Radius, Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { refileRows } from '@/data/group-actions';
import { useGroups, type GroupData } from '@/data/groups';
import { useTheme } from '@/hooks/use-theme';
import { addMonths, formatDay, formatMonth, monthKey, todayISO } from '@/lib/dates';
import { loanStatementCsv, monthStatementCsv, otherLinkers, statementFileName, unlinkedFiling } from '@/lib/group-money';
import type { Transaction } from '@/lib/types';
import {
  billExpense,
  billsFor,
  leftToPay,
  myParty,
  pairwiseDebts,
  partiesOf,
  settleUpPlan,
  sharesOf,
  splitLabel,
  type Bill,
  type BillState,
  type Debt,
  type GroupExpense,
  type PartyId,
  type Settlement,
} from '@/lib/groups';
import { formatMoney } from '@/lib/money';

/**
 * Shared groups (lib/groups.ts): costs split with other people and businesses, who's paid what, monthly bills, and
 * who owes whom. `?id=` opens one group.
 */
export default function SharedScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { groups, error } = useGroups();
  const [creating, setCreating] = useState(false);
  const open = (groupId: string | null) => router.setParams({ id: groupId ?? undefined });
  const data = id && groups ? groups.find((g) => g.group.id === id) : undefined;

  if (data) return <GroupDetail data={data} onBack={() => open(null)} />;

  return (
    <Screen
      title="Shared"
      subtitle="Costs you split with roommates, partners and your businesses."
      actions={<Button size="sm" icon="add" label="New group" variant="primary" onPress={() => setCreating(true)} />}>
      <InlineError message={error} />
      {groups === null ? (
        error ? null : (
          <>
            <SkeletonCard lines={2} />
            <SkeletonCard lines={3} hero={false} />
          </>
        )
      ) : (
        <>
          <StrandedRowsCard />
          <GroupList groups={groups} onOpen={open} onNew={() => setCreating(true)} />
        </>
      )}
      <GroupSheet visible={creating} data={null} onClose={() => setCreating(false)} onCreated={(groupId) => open(groupId)} />
    </Screen>
  );
}

/** Above 0: they're owed; below: they owe. In words, for a balance line. */
function balanceText(cents: number, you: boolean): string {
  if (cents === 0) return you ? 'You’re settled up' : 'Settled up';
  if (cents > 0) return `${you ? 'You’re' : 'Is'} owed ${formatMoney(cents)}`;
  return `${you ? 'You owe' : 'Owes'} ${formatMoney(-cents)}`;
}

function GroupList({ groups, onOpen, onNew }: { groups: GroupData[]; onOpen: (id: string) => void; onNew: () => void }) {
  const { uid } = useGroups();
  const [showArchived, setShowArchived] = useState(false);
  const active = groups.filter((g) => !g.group.archived);
  const archived = groups.filter((g) => g.group.archived);
  const owed = active.reduce((s, g) => {
    const me = uid ? myParty(g.group, uid) : null;
    const n = me && g.net ? g.net[me] : 0;
    return n > 0 ? s + n : s;
  }, 0);
  const owe = active.reduce((s, g) => {
    const me = uid ? myParty(g.group, uid) : null;
    const n = me && g.net ? g.net[me] : 0;
    return n < 0 ? s - n : s;
  }, 0);

  if (!groups.length) {
    return (
      <Card>
        <EmptyState
          icon="people"
          title="Nothing shared yet"
          body="Make a group for a household, a trip or a business you’re starting with someone. Add costs as they come, set rent and bills to come every month, and see who owes whom. Invite the others so they can add theirs."
          action={<Button label="New group" icon="add" variant="primary" onPress={onNew} />}
        />
      </Card>
    );
  }

  return (
    <View style={{ gap: Spacing.three }}>
      <Tiles>
        <Tile label="You’re owed" value={formatMoney(owed)} />
        <Tile label="You owe" value={formatMoney(owe)} />
      </Tiles>
      <Grid columns={2} minItemWidth={300}>
        {active.map((g) => (
          <GroupCard key={g.group.id} data={g} onOpen={() => onOpen(g.group.id)} />
        ))}
      </Grid>
      {archived.length ? (
        <>
          <Button size="sm" variant="ghost" label={showArchived ? 'Hide archived' : `Show archived (${archived.length})`} onPress={() => setShowArchived((v) => !v)} style={{ alignSelf: 'flex-start' }} />
          {showArchived ? (
            <Grid columns={2} minItemWidth={300}>
              {archived.map((g) => (
                <GroupCard key={g.group.id} data={g} onOpen={() => onOpen(g.group.id)} />
              ))}
            </Grid>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

function GroupCard({ data, onOpen }: { data: GroupData; onOpen: () => void }) {
  const theme = useTheme();
  const { uid } = useGroups();
  const { group, net } = data;
  const me = uid ? myParty(group, uid) : null;
  const mine = me && net ? net[me] : null;
  const names = partiesOf(group)
    .filter((p) => !p.inactive)
    .map((p) => (p.id === me ? 'You' : p.name))
    .join(', ');
  const month = monthKey(todayISO());
  const due = data.bills && data.expenses ? billsFor(month, data.bills, data.expenses, todayISO()) : [];
  const left = leftToPay(due);
  return (
    <Pressable
      onPress={onOpen}
      accessibilityRole="button"
      accessibilityLabel={`${group.name}. ${mine == null ? '' : balanceText(mine, true)}`}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.card, { backgroundColor: theme.surface, borderColor: theme.border }, (pressed || hovered) && { opacity: 0.8 }]}>
      <View style={{ minWidth: 0, gap: 2 }}>
        <ThemedText type="heading" numberOfLines={1}>
          {group.name}
        </ThemedText>
        <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
          {names}
        </ThemedText>
      </View>
      <ThemedText type="smallBold" tabular style={mine && mine > 0 ? { color: theme.positive } : undefined}>
        {mine == null ? ' ' : balanceText(mine, true)}
      </ThemedText>
      {left ? (
        <ThemedText type="caption" themeColor="textMuted" tabular>
          Bills left this month: {formatMoney(left)}
        </ThemedText>
      ) : null}
    </Pressable>
  );
}

/* --------------------------------------------------------------- one group */

type SheetState =
  | { kind: 'edit' }
  | { kind: 'expense'; expense: GroupExpense | null; fromRow?: Transaction }
  | { kind: 'bank' }
  | { kind: 'settle'; settlement: Settlement | null; suggested: Debt | null }
  | { kind: 'bill'; bill: Bill | null }
  | { kind: 'pay'; bill: Bill; month: string }
  | { kind: 'repay'; business: PartyId }
  | { kind: 'invite'; partyId: PartyId }
  | null;

const STATE_BADGE: Record<BillState, { label: string; status: Status }> = {
  paid: { label: 'Paid', status: 'good' },
  due: { label: 'Due', status: 'info' },
  late: { label: 'Not paid yet', status: 'warning' },
};

function GroupDetail({ data, onBack }: { data: GroupData; onBack: () => void }) {
  const theme = useTheme();
  const { store, uid } = useGroups();
  const bank = useGroupBank();
  const { mode } = useAuth();
  const undo = useUndo();
  const [confirmDialog, confirm] = useConfirm();
  const { group, expenses, settlements, bills, net } = data;
  const [sheet, setSheet] = useState<SheetState>(null);
  const [month, setMonth] = useState(() => monthKey(todayISO()));
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const me = uid ? myParty(group, uid) : null;
  const parties = partiesOf(group);
  const name = (id: PartyId) => (id === me ? 'You' : (group.parties[id]?.name ?? 'Someone'));
  const loading = expenses === null || settlements === null || bills === null || net === null;
  const today = todayISO();

  const pairs = useMemo(() => (expenses && settlements ? pairwiseDebts(expenses, settlements) : []), [expenses, settlements]);
  const suggestions = useMemo(() => (net ? settleUpPlan(group.parties, net, pairs) : []), [group.parties, net, pairs]);
  const businesses = parties.filter((p) => p.kind === 'business');
  const statuses = useMemo(() => (bills && expenses ? billsFor(month, bills, expenses, today) : []), [bills, expenses, month, today]);

  type Line = { key: string; date: string; createdAt: number; expense?: GroupExpense; settlement?: Settlement };
  const activity: Line[] = useMemo(
    () =>
      [
        ...(expenses ?? []).map((e) => ({ key: `e-${e.id}`, date: e.date, createdAt: e.createdAt, expense: e })),
        ...(settlements ?? []).map((s) => ({ key: `s-${s.id}`, date: s.date, createdAt: s.createdAt, settlement: s })),
      ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt - a.createdAt)),
    [expenses, settlements]
  );
  const shown = showAll ? activity : activity.slice(0, 25);

  async function download(fileName: string, csv: string) {
    setError(null);
    try {
      await saveCsv(fileName, csv);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t make the file.');
    }
  }

  async function setArchived(archived: boolean) {
    if (!store) return;
    setError(null);
    try {
      await store.updateGroup(group.id, { archived });
      undo({ message: archived ? `Archived ${group.name}` : `${group.name} is back in the list`, undo: () => store.updateGroup(group.id, { archived: !archived }) });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  // The user's rows linked to the group: once they've left it or it's gone, nothing in the app can unlink them, so
  // they go back to how they were filed then. Another member's can only be put back on their own phone (the Shared
  // screen's "Still filed as shared").
  const docs = [...(expenses ?? []), ...(settlements ?? [])];
  const mine = uid ? docs.flatMap((d) => (d.bankLinks?.[uid] ? [d.bankLinks[uid]] : [])) : [];
  const putMineBack = () =>
    refileRows(
      bank.finance,
      mine.flatMap((link) => {
        const row = bank.byId.get(link.txId);
        return row ? [{ row, filing: unlinkedFiling(link) }] : [];
      })
    );

  async function leave() {
    if (!store || !uid) return;
    setError(null);
    if (mine.length && bank.all === null) return setError(ROWS_LOADING);
    const owing = me && net ? net[me] : 0;
    const ok = await confirm({
      title: `Leave ${group.name}?`,
      message: `${owing ? `${balanceText(owing, true)} here. ` : ''}You stop seeing it; your costs and payments stay in it for the others, under your name.${mine.length ? ' Your bank rows linked to it go back to how they were filed.' : ''} Someone in it can invite you back.`,
      confirmLabel: 'Leave',
      destructive: true,
    });
    if (!ok) return;
    try {
      // Leaving first: if it fails, nothing has changed. Leaving takes the links with it, but `mine` has them from
      // before, which say how each row was filed.
      await store.removeMember(group, uid);
    } catch (e) {
      return setError(e instanceof Error ? e.message : 'Couldn’t leave. Check your connection and try again.');
    }
    // Rows not put back are left filed as shared and linked to nothing: "Still filed as shared" offers them.
    await putMineBack().catch((e) => console.error('Putting the rows back failed', e));
    onBack();
  }

  async function remove() {
    if (!store || !uid) return;
    setError(null);
    if (mine.length && bank.all === null) return setError(ROWS_LOADING);
    const linkers = new Set(docs.flatMap((d) => otherLinkers(d.bankLinks, uid, group)));
    const others = [...linkers].map((u) => Object.values(group.parties).find((p) => p.uid === u)?.name ?? 'Someone');
    const ok = await confirm({
      title: `Delete ${group.name}?`,
      message: `Every cost, payment and bill in it is deleted, for everyone in it.${mine.length ? ' Your bank rows linked to it go back to how they were filed.' : ''}${others.length ? ` ${others.join(' and ')} linked some to their bank: they can put those back from their Shared screen.` : ''} This can’t be undone. To keep its history, archive it instead.`,
      confirmLabel: 'Delete for everyone',
      destructive: true,
    });
    if (!ok) return;
    try {
      await store.deleteGroup(group.id);
    } catch (e) {
      return setError(e instanceof Error ? e.message : 'Couldn’t delete it. Check your connection and try again.');
    }
    // As when leaving: it's gone either way, and a row not put back is offered under "Still filed as shared".
    await putMineBack().catch((e) => console.error('Putting the rows back failed', e));
    onBack();
  }

  async function removePerson(memberUid: string, partyName: string) {
    if (!store) return;
    const ok = await confirm({ title: `Remove ${partyName}?`, message: `${partyName} stops seeing ${group.name}. What they added stays, under their name; their bank rows linked to it are no longer linked, and they can put those back from their Shared screen. Links still waiting to be used are withdrawn, so make new ones for anyone you’re inviting. You can invite them back.`, confirmLabel: 'Remove', destructive: true });
    if (!ok) return;
    try {
      await store.removeMember(group, memberUid);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t remove them. Check your connection and try again.');
    }
  }

  return (
    <Screen
      title={group.name}
      subtitle={`${splitLabel(group.defaultSplit, group.parties)} unless a cost says otherwise${group.archived ? ' · Archived' : ''}`}
      actions={
        <View style={styles.actions}>
          <Button size="sm" variant="ghost" icon="chevronLeft" label="Shared" onPress={onBack} />
          <Button size="sm" icon="edit" label="Edit" onPress={() => setSheet({ kind: 'edit' })} />
        </View>
      }>
      <View style={styles.actions}>
        <Button icon="add" label="Add cost" variant="primary" onPress={() => setSheet({ kind: 'expense', expense: null })} />
        {me ? <Button icon="import" label="From your bank" onPress={() => setSheet({ kind: 'bank' })} /> : null}
        <Button icon="savings" label="Record a payment" onPress={() => setSheet({ kind: 'settle', settlement: null, suggested: null })} />
      </View>
      <InlineError message={error} />

      {loading ? (
        <>
          {data.loadError ? <InlineError message={`${data.loadError} Trying again…`} /> : null}
          <SkeletonCard lines={2} />
          <SkeletonCard lines={4} hero={false} />
        </>
      ) : (
        <>
          <Card title="Balances">
            {parties.map((p, i) => (
              <View key={p.id}>
                {i > 0 ? <Divider /> : null}
                <View style={styles.row}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <ThemedText numberOfLines={1}>
                      {name(p.id)}
                      {p.inactive ? ' · moved out' : ''}
                    </ThemedText>
                  </View>
                  <ThemedText tabular style={[{ fontWeight: 600 }, net![p.id] > 0 && { color: theme.positive }]}>
                    {balanceText(net![p.id] ?? 0, p.id === me)}
                  </ThemedText>
                </View>
              </View>
            ))}
            {suggestions.length ? (
              <View style={{ gap: Spacing.one, marginTop: Spacing.two }}>
                <ThemedText type="smallBold">To settle up</ThemedText>
                {suggestions.map((d) => (
                  <View key={`${d.from}-${d.to}`} style={styles.row}>
                    <ThemedText style={{ flex: 1 }} numberOfLines={2}>
                      {name(d.from)} → {name(d.to)}{' '}
                      <ThemedText tabular style={{ fontWeight: 600 }}>
                        {formatMoney(d.cents)}
                      </ThemedText>
                    </ThemedText>
                    <Button size="sm" label="Record" accessibilityLabel={`Record ${name(d.from)} paying ${name(d.to)} ${formatMoney(d.cents)}`} onPress={() => setSheet({ kind: 'settle', settlement: null, suggested: d })} />
                  </View>
                ))}
              </View>
            ) : null}
          </Card>

          <LinkCostsCard data={data} />
          <PaybacksCard data={data} />

          <Card
            title="Recurring bills"
            action={
              <View style={styles.actions}>
                <Button size="sm" variant="ghost" icon="chevronLeft" accessibilityLabel="Month before" onPress={() => setMonth((m) => addMonths(m, -1))} />
                <ThemedText type="smallBold" style={{ minWidth: 92, textAlign: 'center' }}>
                  {formatMonth(month, 'short')}
                </ThemedText>
                <Button size="sm" variant="ghost" icon="chevronRight" accessibilityLabel="Month after" onPress={() => setMonth((m) => addMonths(m, 1))} />
              </View>
            }>
            {statuses.length === 0 ? (
              <ThemedText type="small" themeColor="textSecondary">
                {bills!.length ? `No bills in ${formatMonth(month)}.` : 'Rent, internet, a subscription: add what comes every month (here, or with “Every month” when you add a cost), and mark it paid each month.'}
              </ThemedText>
            ) : (
              statuses.map((s, i) => {
                const billSplit = s.expense?.split ?? billExpense(s.bill, month, group, '', 0).split;
                const share = me ? (sharesOf(billSplit, s.expense?.cents ?? s.bill.cents)?.[me] ?? 0) : 0;
                return (
                  <View key={s.bill.id}>
                    {i > 0 ? <Divider /> : null}
                    <View style={styles.row}>
                      <Pressable
                        onPress={() => setSheet({ kind: 'bill', bill: s.bill })}
                        accessibilityRole="button"
                        accessibilityLabel={`Edit ${s.bill.name}`}
                        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [{ flex: 1, minWidth: 0 }, (pressed || hovered) && { opacity: 0.7 }]}>
                        <ThemedText numberOfLines={1}>{s.bill.name}</ThemedText>
                        <ThemedText type="caption" themeColor="textMuted" numberOfLines={2}>
                          {formatDay(s.date)} · {name(s.expense ? Object.keys(s.expense.paidBy)[0] : s.bill.payer)} {s.expense ? 'paid' : 'pays'}
                          {share ? ` · your share ${formatMoney(share)}` : ''}
                        </ThemedText>
                      </Pressable>
                      <ThemedText tabular style={styles.num}>
                        {formatMoney(s.expense?.cents ?? s.bill.cents)}
                      </ThemedText>
                      {s.expense ? (
                        <Pressable onPress={() => setSheet({ kind: 'expense', expense: s.expense })} accessibilityRole="button" accessibilityLabel={`${s.bill.name} is paid. Edit what was paid`}>
                          <Badge label={STATE_BADGE.paid.label} status="good" />
                        </Pressable>
                      ) : (
                        <>
                          <Badge label={STATE_BADGE[s.state].label} status={STATE_BADGE[s.state].status} />
                          <Button size="sm" icon="check" label="Mark paid" onPress={() => setSheet({ kind: 'pay', bill: s.bill, month })} />
                        </>
                      )}
                    </View>
                  </View>
                );
              })
            )}
            <View style={[styles.row, { marginTop: Spacing.one }]}>
              {statuses.length ? (
                <ThemedText type="small" themeColor="textSecondary" tabular style={{ flex: 1 }}>
                  Left to pay in {formatMonth(month)}: {formatMoney(leftToPay(statuses))}
                </ThemedText>
              ) : (
                <View style={{ flex: 1 }} />
              )}
              <Button size="sm" icon="repeat" label="Add a bill" onPress={() => setSheet({ kind: 'bill', bill: null })} />
            </View>
          </Card>

          {businesses.map((b) => {
            const owed = pairs.filter((d) => d.from === b.id);
            const owing = pairs.filter((d) => d.to === b.id);
            const total = owed.reduce((s, d) => s + d.cents, 0);
            const acts = b.actingUid === uid;
            return (
              <Card key={b.id} title={`${b.name}’s loans`}>
                {owed.length === 0 ? (
                  <ThemedText type="small" themeColor="textSecondary">
                    {b.name} owes no one. A cost split all to {b.name}, paid from someone’s own pocket, is a loan it owes them.
                  </ThemedText>
                ) : (
                  <>
                    {owed.map((d) => (
                      <View key={d.to} style={styles.row}>
                        <ThemedText style={{ flex: 1 }}>Owes {d.to === me ? 'you' : name(d.to)}</ThemedText>
                        <ThemedText tabular style={{ fontWeight: 600 }}>
                          {formatMoney(d.cents)}
                        </ThemedText>
                      </View>
                    ))}
                    <Divider />
                    <View style={styles.row}>
                      <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }} tabular>
                        {formatMoney(total)} to pay back from its income, shared by how much each put in.
                      </ThemedText>
                      {acts ? <Button size="sm" label="Pay back" onPress={() => setSheet({ kind: 'repay', business: b.id })} /> : null}
                    </View>
                  </>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  icon="download"
                  label="Loan statement"
                  onPress={() => download(statementFileName(group, `${b.name}-loans`), loanStatementCsv(group, b.id, expenses!, settlements!))}
                  style={{ alignSelf: 'flex-start' }}
                />
                {owing.map((d) => (
                  <ThemedText key={d.from} type="small" themeColor="textSecondary">
                    {name(d.from)} owes {b.name} {formatMoney(d.cents)}.
                  </ThemedText>
                ))}
              </Card>
            );
          })}

          <Card title="Activity" padded={false}>
            {activity.length === 0 ? (
              <ThemedText type="small" themeColor="textSecondary" style={styles.empty}>
                Nothing yet. Add a cost when someone pays for something you share.
              </ThemedText>
            ) : (
              shown.map((l, i) => (
                <View key={l.key}>
                  {i > 0 ? <Divider /> : null}
                  {l.expense ? (
                    <ExpenseLine expense={l.expense} me={me} name={name} onPress={() => setSheet({ kind: 'expense', expense: l.expense! })} />
                  ) : (
                    <Pressable
                      onPress={() => setSheet({ kind: 'settle', settlement: l.settlement!, suggested: null })}
                      accessibilityRole="button"
                      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.line, (pressed || hovered) && { backgroundColor: theme.backgroundElement }]}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <ThemedText numberOfLines={1}>
                          {name(l.settlement!.from)} paid {l.settlement!.to === me ? 'you' : name(l.settlement!.to)}
                        </ThemedText>
                        <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
                          {formatDay(l.date)}
                          {l.settlement!.note ? ` · ${l.settlement!.note}` : ''}
                        </ThemedText>
                      </View>
                      <ThemedText tabular style={[styles.num, { color: theme.positive }]}>
                        {formatMoney(l.settlement!.cents)}
                      </ThemedText>
                    </Pressable>
                  )}
                </View>
              ))
            )}
            {activity.length > shown.length ? <Button size="sm" variant="ghost" label={`Show all ${activity.length}`} onPress={() => setShowAll(true)} style={{ margin: Spacing.two, alignSelf: 'flex-start' }} /> : null}
          </Card>

          <Card title="People">
            {parties
              .filter((p) => p.kind === 'person')
              .map((p, i) => (
                <View key={p.id}>
                  {i > 0 ? <Divider /> : null}
                  <View style={styles.row}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <ThemedText numberOfLines={1}>{name(p.id)}</ThemedText>
                      <ThemedText type="caption" themeColor="textMuted">
                        {p.uid === uid ? `In the group as ${p.name}` : p.uid ? 'In the app' : 'Not in the app yet'}
                        {p.inactive ? ' · moved out' : ''}
                      </ThemedText>
                    </View>
                    {!p.uid && mode === 'firebase' ? <Button size="sm" label="Invite" onPress={() => setSheet({ kind: 'invite', partyId: p.id })} /> : null}
                    {p.uid && p.uid !== uid && group.createdBy === uid ? <Button size="sm" variant="ghost" label="Remove" onPress={() => removePerson(p.uid!, p.name)} /> : null}
                  </View>
                </View>
              ))}
            {mode !== 'firebase' ? (
              <ThemedText type="caption" themeColor="textMuted">
                Inviting people needs a real account: not in the demo.
              </ThemedText>
            ) : null}
          </Card>
        </>
      )}

      <View style={styles.actions}>
        {!loading ? (
          <Button
            size="sm"
            icon="download"
            label={`${formatMonth(month, 'short')} statement`}
            accessibilityLabel={`Download ${formatMonth(month)}’s statement`}
            onPress={() => download(statementFileName(group, month), monthStatementCsv(group, expenses!, settlements!, month))}
          />
        ) : null}
        <Button size="sm" label={group.archived ? 'Unarchive' : 'Archive'} onPress={() => setArchived(!group.archived)} />
        {group.createdBy === uid ? (
          <Button size="sm" variant="ghost" icon="delete" label="Delete group" onPress={remove} />
        ) : (
          <Button size="sm" variant="ghost" icon="logout" label="Leave group" onPress={leave} />
        )}
      </View>

      <GroupSheet visible={sheet?.kind === 'edit'} data={data} onClose={() => setSheet(null)} />
      <ExpenseSheet
        visible={sheet?.kind === 'expense'}
        data={data}
        expense={sheet?.kind === 'expense' ? sheet.expense : null}
        fromRow={sheet?.kind === 'expense' ? sheet.fromRow : null}
        onClose={() => setSheet(null)}
      />
      <FromBankSheet visible={sheet?.kind === 'bank'} onPick={(row) => setSheet({ kind: 'expense', expense: null, fromRow: row })} onClose={() => setSheet(null)} />
      <SettleSheet
        visible={sheet?.kind === 'settle'}
        data={data}
        settlement={sheet?.kind === 'settle' ? sheet.settlement : null}
        suggested={sheet?.kind === 'settle' ? sheet.suggested : null}
        onClose={() => setSheet(null)}
      />
      <BillSheet visible={sheet?.kind === 'bill'} data={data} bill={sheet?.kind === 'bill' ? sheet.bill : null} onClose={() => setSheet(null)} />
      <PayBillSheet visible={sheet?.kind === 'pay'} data={data} bill={sheet?.kind === 'pay' ? sheet.bill : null} month={sheet?.kind === 'pay' ? sheet.month : month} onClose={() => setSheet(null)} />
      {sheet?.kind === 'repay' ? (
        <RepaySheet visible data={data} business={sheet.business} onClose={() => setSheet(null)} />
      ) : null}
      <InviteSheet visible={sheet?.kind === 'invite'} group={group} partyId={sheet?.kind === 'invite' ? sheet.partyId : null} onClose={() => setSheet(null)} />
      {confirmDialog}
    </Screen>
  );
}

function ExpenseLine({ expense: e, me, name, onPress }: { expense: GroupExpense; me: PartyId | null; name: (id: PartyId) => string; onPress: () => void }) {
  const theme = useTheme();
  const { uid } = useGroups();
  const payers = Object.keys(e.paidBy);
  const share = me ? (sharesOf(e.split, e.cents)?.[me] ?? 0) : 0;
  const paidByMe = me ? (e.paidBy[me] ?? 0) : 0;
  // What this cost did to the user's balance: lent (paid more than their share) or borrowed.
  const effect = paidByMe - share;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.line, (pressed || hovered) && { backgroundColor: theme.backgroundElement }]}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <ThemedText numberOfLines={1}>{e.description || e.category || 'Cost'}</ThemedText>
        <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
          {formatDay(e.date)} · {payers.map(name).join(' and ')} paid
          {e.category && e.description ? ` · ${e.category}` : ''}
          {e.billMonth ? ` · ${formatMonth(e.billMonth, 'short')} bill` : ''}
          {uid && e.bankLinks?.[uid] ? ' · in your bank' : ''}
          {e.receipt ? ' · receipt' : ''}
        </ThemedText>
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        <ThemedText tabular style={{ fontWeight: 600 }}>
          {formatMoney(e.cents)}
        </ThemedText>
        {me && effect ? (
          <ThemedText type="caption" tabular style={{ color: effect > 0 ? theme.positive : theme.textMuted }}>
            {effect > 0 ? `you lent ${formatMoney(effect)}` : `your share ${formatMoney(-effect)}`}
          </ThemedText>
        ) : null}
      </View>
    </Pressable>
  );
}

function Tiles({ children }: { children: React.ReactNode }) {
  const theme = useTheme();
  return <View style={[styles.tiles, { borderColor: theme.border, backgroundColor: theme.surface }]}>{children}</View>;
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.tile}>
      <ThemedText type="label">{label}</ThemedText>
      <ThemedText type="subtitle" tabular numberOfLines={1}>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: Radius.lg, padding: Spacing.three, gap: Spacing.two },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two, paddingVertical: Spacing.two },
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: 10, minHeight: 48 },
  num: { minWidth: 72, textAlign: 'right', fontWeight: 600 },
  empty: { padding: Spacing.three },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.four, borderWidth: 1, borderRadius: Radius.lg, padding: Spacing.three },
  tile: { gap: 2, minWidth: 110 },
});
