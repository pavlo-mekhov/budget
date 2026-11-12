import { useState } from 'react';
import { Linking, View } from 'react-native';

import { useFinance } from '@/data/finance';
import { formatDay } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import { isSplit } from '@/lib/splits';
import type { Transaction } from '@/lib/types';

import { ThemedText } from './themed-text';
import { Button, InlineError, Sheet } from './ui';

/**
 * A mirror (lib/mirrors.ts) opened from a list: a business expense a member paid from their own account, as the
 * business sees it. Read-only: the row it copies is the member's, which only they see and change, so this says who
 * to ask instead of offering an editor whose save the rules would refuse.
 */
export function MirrorSheet({ transaction: t, onClose }: { transaction: Transaction; onClose: () => void }) {
  const { store, accountsById, categoriesById } = useFinance();
  const [error, setError] = useState<string | null>(null);
  const account = accountsById.get(t.accountId);
  const currency = account?.currency ?? t.currency;
  // The made-up account's name says who paid ("Paid personally by Sam"); one removed since has none.
  const paidBy = account?.name ?? 'Paid personally by a former member';
  const category = (id: string | null) => (id ? (categoriesById.get(id)?.name ?? 'A deleted category') : 'No category yet');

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
    <Sheet visible onClose={onClose} title="Paid personally" footer={<Button label="Close" onPress={onClose} />}>
      <View style={{ gap: 4 }}>
        <ThemedText type="smallBold">{t.description}</ThemedText>
        <ThemedText tabular>
          {formatMoney(t.amountCents, { currency, signed: t.amountCents > 0 })} · {formatDay(t.date)}
        </ThemedText>
        <ThemedText type="small" themeColor="textSecondary">
          {paidBy}
        </ThemedText>
      </View>
      {isSplit(t) ? (
        <View style={{ gap: 4 }}>
          <ThemedText type="smallBold">The business’s parts</ThemedText>
          {t.splits!.map((p, i) => (
            <ThemedText key={i} type="small" tabular>
              {category(p.categoryId)} · {formatMoney(p.amountCents, { currency })}
            </ThemedText>
          ))}
        </View>
      ) : (
        <ThemedText type="small">{category(t.categoryId)}</ThemedText>
      )}
      {t.receiptId ? <Button size="sm" variant="ghost" label="View receipt" onPress={viewReceipt} style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }} /> : null}
      <ThemedText type="small" themeColor="textSecondary">
        A copy of the business’s share of a purchase made from someone’s own account. Only they can change or re-file it,
        from their own transactions; the business’s numbers follow.
      </ThemedText>
      <InlineError message={error} />
    </Sheet>
  );
}
