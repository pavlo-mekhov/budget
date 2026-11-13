import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { useFinance, useTransactions } from '@/data/finance';
import { discardSharedReceipt, keepSharedReceipt, useSharedReceipt } from '@/data/pwa';
import { addDays, formatDay, todayISO } from '@/lib/dates';
import { rowEditable } from '@/lib/members';
import { isMirror } from '@/lib/mirrors';
import { formatMoney } from '@/lib/money';
import { likelyReceiptRows } from '@/lib/receipts';
import type { Transaction } from '@/lib/types';

import { ThemedText } from './themed-text';
import { Button, Card, Divider } from './ui';
import { useUndo } from './undo-toast';

/** How far back the rows a shared receipt may be for go. */
const RECENT_DAYS = 14;

/**
 * A receipt shared to the app (Android's share sheet) waits for a transaction. This says so on the Transactions
 * screen and offers the recent spending it's likely for: opening one shows "Read the shared receipt". Without
 * receipt reading on the account it can't be attached, so it offers the receipt log instead, where a paper
 * receipt's amount and category are kept for tax time.
 */
export function SharedReceiptBanner({ onOpenRow }: { onOpenRow: (row: Transaction) => void }) {
  const { store, accountsById, roleOf } = useFinance();
  const shared = useSharedReceipt();
  const undo = useUndo();
  const [canRead, setCanRead] = useState<boolean | null>(null);
  const today = todayISO();
  const range = useMemo(() => ({ from: addDays(today, -RECENT_DAYS), to: today }), [today]);
  const recent = useTransactions(range);
  // Only rows the user can attach it to: not a mirror (its payer's), nor a row of a business where they're the
  // accountant or one its owner filed to another of their businesses (rowEditable), which open read-only and would
  // take the short list's places from rows they can change.
  const likely = useMemo(
    () => likelyReceiptRows((recent ?? []).filter((t) => !isMirror(t) && rowEditable(t, accountsById, roleOf))),
    [recent, accountsById, roleOf]
  );

  useEffect(() => {
    if (!shared) return;
    let live = true;
    store.canReadReceipts().then(
      (can) => live && setCanRead(can),
      () => live && setCanRead(false)
    );
    return () => {
      live = false;
    };
  }, [store, shared]);

  if (!shared || canRead === null) return null;

  // Discarded at once; Undo keeps it waiting again.
  const discard = (message: string) => {
    const file = shared;
    discardSharedReceipt().catch(() => undefined);
    undo({ message, undo: () => keepSharedReceipt(file) });
  };

  return (
    <Card title="Receipt waiting">
      {canRead ? (
        <>
          <ThemedText type="small" themeColor="textSecondary">
            {shared.name} was shared to the app. Which transaction is it for? Open it and tap “Read the shared receipt”.
          </ThemedText>
          {likely.length ? (
            <View>
              {likely.map((t, i) => (
                <View key={t.id}>
                  {i > 0 ? <Divider /> : null}
                  <View style={styles.row}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <ThemedText numberOfLines={1}>{t.description}</ThemedText>
                      <ThemedText type="caption" numberOfLines={1}>
                        {formatDay(t.date, true)} · {accountsById.get(t.accountId)?.name ?? 'Deleted account'}
                      </ThemedText>
                    </View>
                    <ThemedText tabular style={{ fontWeight: 600 }}>
                      {formatMoney(t.amountCents, { currency: accountsById.get(t.accountId)?.currency })}
                    </ThemedText>
                    <Button size="sm" label="Attach" icon="receipt" onPress={() => onOpenRow(t)} accessibilityLabel={`Attach the receipt to ${t.description}`} />
                  </View>
                </View>
              ))}
            </View>
          ) : (
            <ThemedText type="small">No spending in the last {RECENT_DAYS} days without a receipt. Find the row below and open it.</ThemedText>
          )}
        </>
      ) : (
        <ThemedText type="small" themeColor="textSecondary">
          {shared.name} was shared to the app, but reading receipts isn’t turned on for this account. Log its amount in Receipts instead,
          where receipts are totalled by year and category for tax time.
        </ThemedText>
      )}
      <View style={styles.actions}>
        {canRead ? null : (
          <Button
            label="Log it in Receipts"
            variant="primary"
            icon="receipt"
            onPress={() => {
              discard('Shared receipt dismissed');
              router.navigate('/receipts');
            }}
          />
        )}
        <Button label="Discard" variant="ghost" onPress={() => discard('Discarded the shared receipt')} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: Spacing.two },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
