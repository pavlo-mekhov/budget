import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { useFinance } from '@/data/finance';
import { removeAutoTransfer, type AutoTransferResult } from '@/data/transfer-actions';
import { autoTransfersInto, MIN_AUTO_PATTERN_LENGTH } from '@/lib/auto-transfers';
import { matchesPattern, normalizePattern, rulePatternFor } from '@/lib/categorize';
import { accountEditable } from '@/lib/members';
import { MAX_DESCRIPTION_LENGTH, type Account, type AutoTransfer, type Transaction } from '@/lib/types';

import { ThemedText } from './themed-text';
import { Button, ChipGroup, InlineError, TextField } from './ui';
import { useUndo, type UndoOptions } from './undo-toast';

/**
 * An account's auto-transfers ("Do this every time" in the Transfers review), in its Edit sheet: the ones that fill
 * it from another account, and the ones on it that fill others, each with Remove. Removing one stops imports adding
 * those sides; the transfers it linked stay linked (each can be unlinked as any other), and Undo puts it back. Read
 * from the live accounts, not the sheet's copy, so a removal shows at once.
 */
export function AutoTransfersSection({ accountId }: { accountId: string }) {
  const { accounts, accountsById, store, roleOf } = useFinance();
  const undo = useUndo();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const account = accountsById.get(accountId);
  const rows = [
    ...autoTransfersInto(accounts, accountId).map(({ source, setting }) => ({ source, setting, into: true })),
    ...(account ? (account.autoTransfers ?? []).map((setting) => ({ source: account, setting, into: false })) : []),
  ];
  if (!rows.length) return null;

  const keyOf = (source: Account, s: AutoTransfer) => `${source.id}|${s.direction}|${s.pattern}|${s.toAccountId}`;
  const targetName = (s: AutoTransfer) => accountsById.get(s.toAccountId)?.name ?? 'a deleted account';
  const way = (s: AutoTransfer, from: string) => (s.direction === 'out' ? `money out of ${from}` : `money into ${from}`);

  async function remove(source: Account, setting: AutoTransfer) {
    setBusy(keyOf(source, setting));
    setError(null);
    try {
      const putBack = await removeAutoTransfer(store, source, setting);
      undo({ message: `Stopped adding ${setting.pattern} to ${targetName(setting)} by itself`, undo: putBack });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t remove it.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <View style={styles.box}>
      <ThemedText type="smallBold">Transfers added automatically</ThemedText>
      <ThemedText type="small" themeColor="textSecondary">
        Set with “Do this every time” in Transfers to review: each import adds the other side and links it. Removing one keeps the
        transfers linked already.
      </ThemedText>
      {rows.map(({ source, setting, into }) => {
        const key = keyOf(source, setting);
        return (
          <View key={key} style={styles.row}>
            <ThemedText type="small" style={styles.text}>
              {into
                ? `Filled automatically from ${source.name}: ${setting.pattern} (${way(setting, 'it')})`
                : `Fills ${targetName(setting)} automatically: ${setting.pattern} (${way(setting, 'this account')})`}
            </ThemedText>
            {accountEditable(source, roleOf) ? (
              <Button
                size="sm"
                variant="ghost"
                label="Remove"
                accessibilityLabel={`Stop adding ${setting.pattern} to ${targetName(setting)}`}
                loading={busy === key}
                disabled={busy !== null}
                onPress={() => void remove(source, setting)}
              />
            ) : null}
          </View>
        );
      })}
      <InlineError message={error} />
    </View>
  );
}

/**
 * Where to add a one-sided transfer's other side, and whether to do the same for every transfer like it from now on:
 * "Do this every time", off unless ticked, for the text a learned rule would look for (rulePatternFor), which the user
 * can change as in Remember. The text must be in this row's description, so the setting covers the row it's made on.
 * In the Transfers review and the transaction editor ("Moved to another of my accounts").
 */
export function OtherSidePicker({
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

/**
 * Says what "Do this every time" did (addOtherSideEveryTime's catch-up), in the toast: the side itself is added and
 * the setting saved by then, so an earlier transfer like it that couldn't be linked is said there too, not as a
 * failure of the whole.
 */
export function reportEveryTime(
  undo: (options: UndoOptions) => void,
  t: Pick<Transaction, 'amountCents'>,
  sourceName: string,
  targetName: string,
  pattern: string,
  done: AutoTransferResult
) {
  const linked = done.linked ? `. Linked ${done.linked} earlier` : '';
  const failed = done.failed ? `. ${done.failed} earlier one${done.failed === 1 ? '' : 's'} couldn’t be linked: ${done.error}` : '';
  undo({ message: `From now on, ${pattern} ${t.amountCents < 0 ? 'from' : 'into'} ${sourceName} goes to ${targetName}${linked}${failed}` });
}

const styles = StyleSheet.create({
  box: { gap: Spacing.two },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.two },
  text: { flex: 1, minWidth: 200 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
