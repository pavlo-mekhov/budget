import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Button, Card, ChipGroup, Divider, InlineError, TextField } from '@/components/ui';
import { useUndo } from '@/components/undo-toast';
import { Spacing } from '@/constants/theme';
import { useFinance, useOwnNames, useTransactions } from '@/data/finance';
import {
  addOtherSide,
  linkPair,
  linkPairs,
  markNotPair,
  markNotTransfer,
  markOneSided,
  saveAutoTransfer,
  undoLinkPairs,
  undoNotPair,
  undoNotTransfer,
  undoOneSided,
} from '@/data/transfer-actions';
import { directionOf, MIN_AUTO_PATTERN_LENGTH } from '@/lib/auto-transfers';
import { matchesPattern, normalizePattern, rulePatternFor } from '@/lib/categorize';
import { formatDay } from '@/lib/dates';
import { accountEditable, moneyHolder, namesFor } from '@/lib/members';
import { isMirror } from '@/lib/mirrors';
import { formatMoney } from '@/lib/money';
import { findOneSidedTransfers, findTransferPairs, MAX_TRANSFER_DAYS, type TransferPair } from '@/lib/transfers';
import { MAX_DESCRIPTION_LENGTH, type Account, type DateRange, type Transaction } from '@/lib/types';

const shown = 5;

/** The days either side of `range`, so a transfer whose other side posted next month still pairs. */
function widen({ from, to }: DateRange): DateRange {
  const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  return { from: shift(from, -MAX_TRANSFER_DAYS), to: shift(to, MAX_TRANSFER_DAYS) };
}

/**
 * Suggested transfers between the user's own accounts in this month, to link or dismiss. Linked ones
 * leave the budget: a card payment isn't spending, and money from savings isn't income.
 */
export function TransfersReview({ range }: { range: DateRange }) {
  const { accounts: allAccounts, accountsById, categories, store, businesses, shared, roleOf } = useFinance();
  // Only what the user may change is offered: not a business's rows shared with them as its accountant, nor its
  // accounts for an other side (firestore.rules refuses both).
  const accounts = useMemo(() => allAccounts.filter((a) => accountEditable(a, roleOf)), [allAccounts, roleOf]);
  const ownNames = useOwnNames();
  const wide = useMemo(() => widen(range), [range]);
  const transactions = useTransactions(wide);
  const undo = useUndo();
  /** The rows with an action under way: only those wait, the others can still be reviewed. */
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [sideFor, setSideFor] = useState<string | null>(null);

  const { pairs, oneSided } = useMemo(() => {
    // A mirror is the business's copy of a purchase someone paid personally, not a movement between accounts; and read-only.
    const all = (transactions ?? []).filter((t) => !isMirror(t));
    const inMonth = (t: Transaction) => t.date >= range.from && t.date <= range.to;
    const editable = (t: Transaction) => accountEditable(accountsById.get(t.accountId), roleOf);
    // Pairs only within one person's money (moneyHolder): a bookkeeper's own rows sit next to the business's, and
    // a pair across them would file the owner's income as a transfer from the bookkeeper. Paired holder by holder,
    // so such a row is still free to pair with one of its own.
    const byHolder = new Map<string, Transaction[]>();
    for (const t of all) {
      const holder = moneyHolder(accountsById.get(t.accountId), roleOf);
      const rows = byHolder.get(holder);
      if (rows) rows.push(t);
      else byHolder.set(holder, [t]);
    }
    const found = [...byHolder.values()].flatMap((rows) => findTransferPairs(rows));
    // An e-Transfer is to or from "themselves" by that person's names (namesFor): on a business shared with the
    // user, its owner's, so the bookkeeper's fee isn't taken for a transfer and the owner's own money is.
    const oneSided = [...byHolder.values()].flatMap((rows) =>
      findOneSidedTransfers(rows, found, categories, namesFor(accountsById.get(rows[0].accountId), businesses, ownNames))
    );
    return {
      pairs: found.filter((p) => (inMonth(p.out) || inMonth(p.in)) && editable(p.out) && editable(p.in)),
      oneSided: oneSided.filter((t) => inMonth(t) && editable(t)),
    };
  }, [transactions, categories, ownNames, range, accountsById, roleOf, businesses]);

  const total = pairs.length + oneSided.length;
  if (!total) return null;

  /** Runs a review action on rows `keys`, then offers to take it back. */
  async function run(keys: string[], action: () => Promise<void>, done?: { message: string; undo: () => Promise<void> }) {
    setBusy((b) => new Set([...b, ...keys]));
    setError(null);
    try {
      await action();
      if (done) undo(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t save that.');
    } finally {
      setBusy((b) => new Set([...b].filter((k) => !keys.includes(k))));
    }
  }

  const pairKey = (pair: TransferPair) => `${pair.out.id}|${pair.in.id}`;
  const link = (pair: TransferPair) =>
    run([pairKey(pair)], () => linkPair(store, pair, accountsById, categories, businesses, { shared }), {
      message: `Linked ${pair.out.description} as a transfer`,
      undo: () => undoLinkPairs(store, [pair]),
    });
  // Every suggested pair at once, the ones not under way already. Undo unlinks them all.
  const free = pairs.filter((p) => !busy.has(pairKey(p)));
  const linkAll = () =>
    run(
      free.map(pairKey),
      // One write for them all, as for one pair: each pair links both its sides or neither.
      () => linkPairs(store, free, accountsById, categories, businesses, { shared }),
      {
        message: `Linked ${free.length} transfer${free.length === 1 ? '' : 's'}`,
        undo: () => undoLinkPairs(store, free),
      }
    );

  /** Where a one-sided transfer's other side may go: the same person's other accounts (moneyHolder). */
  const otherSides = (t: Transaction) => {
    const holder = moneyHolder(accountsById.get(t.accountId), roleOf);
    return accounts.filter((a) => a.id !== t.accountId && moneyHolder(a, roleOf) === holder);
  };

  /**
   * Adds the other side to `target`, as picked. With `pattern` ("Do this every time"), the row's account also keeps
   * an auto-transfer for it (saveAutoTransfer), which links the transfers like it already there too, and says how many.
   */
  const addSide = (t: Transaction, target: Account, pattern: string | null) =>
    run([t.id], async () => {
      await addOtherSide(store, t, target, accountsById, categories, businesses, { shared });
      const source = accountsById.get(t.accountId);
      if (!pattern || !source) return;
      const done = await saveAutoTransfer(store, source, { pattern, toAccountId: target.id, direction: directionOf(t), createdAt: Date.now() }, {
        accountsById,
        categories,
        businesses,
        roleOf,
        shared,
      });
      undo({
        message: `From now on, ${pattern} ${t.amountCents < 0 ? 'from' : 'into'} ${source.name} goes to ${target.name}${done.linked ? `. Linked ${done.linked} earlier` : ''}`,
      });
      if (done.failed) throw new Error(`${done.failed} earlier transfer${done.failed === 1 ? '' : 's'} like it couldn’t be linked: ${done.error}`);
    }).then(() => setSideFor(null));

  const items: ({ kind: 'pair'; pair: TransferPair } | { kind: 'one'; t: Transaction })[] = [
    ...pairs.map((pair) => ({ kind: 'pair' as const, pair })),
    ...oneSided.map((t) => ({ kind: 'one' as const, t })),
  ];

  return (
    <Card title={`Transfers to review (${total})`}>
      <ThemedText type="small" themeColor="textSecondary">
        Money moving between your own accounts isn’t spending or income. Link both sides, or say it isn’t a transfer.
      </ThemedText>
      <InlineError message={error} />
      {pairs.length > 1 ? (
        <Button
          size="sm"
          variant="primary"
          icon="check"
          label={`Link all ${free.length} suggested pair${free.length === 1 ? '' : 's'}`}
          disabled={free.length === 0}
          onPress={linkAll}
          style={{ alignSelf: 'flex-start' }}
        />
      ) : null}
      {(showAll ? items : items.slice(0, shown)).map((item, i) => {
        const key = item.kind === 'pair' ? pairKey(item.pair) : item.t.id;
        const rowBusy = busy.has(key);
        return (
          <View key={key} style={{ gap: Spacing.two }}>
            {i > 0 ? <Divider /> : null}
            {item.kind === 'pair' ? (
              <>
                <Side t={item.pair.out} />
                <Side t={item.pair.in} />
                <View style={styles.actions}>
                  <Button size="sm" variant="primary" icon="check" label="Link as a transfer" loading={rowBusy} disabled={rowBusy} onPress={() => link(item.pair)} />
                  <Button
                    size="sm"
                    variant="ghost"
                    label="Not a transfer"
                    disabled={rowBusy}
                    onPress={() =>
                      run([key], () => markNotPair(store, item.pair), { message: 'Won’t suggest those two again', undo: () => undoNotPair(store, item.pair) })
                    }
                  />
                </View>
              </>
            ) : (
              <>
                <Side t={item.t} />
                <ThemedText type="small" themeColor="textSecondary">
                  This looks like money {item.t.amountCents < 0 ? 'to' : 'from'} another of your accounts. If you track that account here,
                  add the other side to it.
                </ThemedText>
                {/* While its other side is being added, the row's other actions wait: one choice at a time. */}
                {sideFor === item.t.id ? (
                  <OtherSidePicker
                    t={item.t}
                    sourceName={accountsById.get(item.t.accountId)?.name ?? 'this account'}
                    targets={otherSides(item.t)}
                    busy={rowBusy}
                    onAdd={(target, pattern) => void addSide(item.t, target, pattern)}
                    onCancel={() => setSideFor(null)}
                  />
                ) : (
                  <View style={styles.actions}>
                    {otherSides(item.t).length > 0 ? (
                      <Button size="sm" label="Add the other side" disabled={rowBusy} onPress={() => setSideFor(item.t.id)} />
                    ) : null}
                    <Button
                      size="sm"
                      variant="primary"
                      icon="check"
                      label="Mark as a transfer"
                      loading={rowBusy}
                      disabled={rowBusy}
                      onPress={() =>
                        run([key], () => markOneSided(store, item.t, accountsById, categories), {
                          message: `Marked ${item.t.description} as a transfer`,
                          undo: () => undoOneSided(store, item.t),
                        })
                      }
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      label="Not a transfer"
                      disabled={rowBusy}
                      onPress={() =>
                        run([key], () => markNotTransfer(store, [item.t]), {
                          message: 'Won’t suggest it as a transfer again',
                          undo: () => undoNotTransfer(store, [item.t]),
                        })
                      }
                    />
                  </View>
                )}
              </>
            )}
          </View>
        );
      })}
      {items.length > shown ? (
        <Button size="sm" variant="ghost" label={showAll ? 'Show fewer' : `Show all ${items.length}`} onPress={() => setShowAll((v) => !v)} style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }} />
      ) : null}
    </Card>
  );
}

/**
 * Where to add a one-sided transfer's other side, and whether to do the same for every transfer like it from now on:
 * "Do this every time", off unless ticked, for the text a learned rule would look for (rulePatternFor), which the user
 * can change as in Remember. The text must be in this row's description, so the setting covers the row it's made on.
 */
function OtherSidePicker({
  t,
  sourceName,
  targets,
  busy,
  onAdd,
  onCancel,
}: {
  t: Transaction;
  sourceName: string;
  targets: Account[];
  busy: boolean;
  onAdd: (target: Account, pattern: string | null) => void;
  onCancel: () => void;
}) {
  // One place it can go is picked already: a tap fewer for the usual chequing-to-TFSA.
  const [targetId, setTargetId] = useState<string | null>(targets.length === 1 ? targets[0].id : null);
  const [every, setEvery] = useState(false);
  const [pattern, setPattern] = useState(() => rulePatternFor(t.description));
  const target = targets.find((a) => a.id === targetId);
  const clean = normalizePattern(pattern);
  const problem = !every
    ? null
    : clean.length < MIN_AUTO_PATTERN_LENGTH
      ? `Use at least ${MIN_AUTO_PATTERN_LENGTH} letters or numbers.`
      : !matchesPattern(t.description, clean)
        ? 'This transaction’s description doesn’t contain that.'
        : null;
  return (
    <View style={{ gap: Spacing.two }}>
      <ChipGroup label="Other side in" options={targets.map((a) => ({ value: a.id, label: a.name }))} value={targetId} disabled={busy} onChange={setTargetId} />
      {target ? (
        <ChipGroup
          multiple
          options={[{ value: 'every', label: 'Do this every time' }]}
          value={every ? ['every'] : []}
          disabled={busy}
          onChange={() => setEvery((v) => !v)}
        />
      ) : null}
      {target && every ? (
        <TextField
          label="For transfers whose description contains"
          value={pattern}
          onChangeText={setPattern}
          autoCapitalize="characters"
          maxLength={MAX_DESCRIPTION_LENGTH}
          editable={!busy}
          error={problem}
          hint={`Money ${t.amountCents < 0 ? 'out of' : 'into'} ${sourceName} with this in its description gets its other side in ${target.name} when you import, and the ones already here are linked now.`}
        />
      ) : null}
      <View style={styles.actions}>
        <Button
          size="sm"
          variant="primary"
          icon="check"
          label={target ? `Add to ${target.name}` : 'Pick an account'}
          loading={busy}
          disabled={!target || busy || !!problem}
          onPress={() => target && onAdd(target, every ? clean : null)}
        />
        <Button size="sm" variant="ghost" label="Cancel" disabled={busy} onPress={onCancel} />
      </View>
    </View>
  );
}

function Side({ t }: { t: Transaction }) {
  const { accountsById } = useFinance();
  const account = accountsById.get(t.accountId);
  return (
    <View style={styles.side}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <ThemedText type="small" numberOfLines={1}>
          {t.description}
        </ThemedText>
        <ThemedText type="caption" numberOfLines={1}>
          {account?.name ?? 'Deleted account'} · {formatDay(t.date)}
        </ThemedText>
      </View>
      <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
        {formatMoney(t.amountCents, { currency: account?.currency, signed: t.amountCents > 0 })}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  side: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
