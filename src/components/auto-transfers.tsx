import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { useFinance } from '@/data/finance';
import { removeAutoTransfer } from '@/data/transfer-actions';
import { autoTransfersInto } from '@/lib/auto-transfers';
import { accountEditable } from '@/lib/members';
import type { Account, AutoTransfer } from '@/lib/types';

import { ThemedText } from './themed-text';
import { Button, InlineError } from './ui';
import { useUndo } from './undo-toast';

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

const styles = StyleSheet.create({
  box: { gap: Spacing.two },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.two },
  text: { flex: 1, minWidth: 200 },
});
