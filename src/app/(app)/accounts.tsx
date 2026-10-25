import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { ACCOUNT_TYPE_LABELS, AccountEditor, isLiability } from '@/components/finance';
import { Icon } from '@/components/icon';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, Divider, EmptyState, Grid, InlineError, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { runningAccountJob, startAccountJob, useFinance } from '@/data/finance';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { formatMoney } from '@/lib/money';
import type { Account, Currency } from '@/lib/types';

export default function AccountsScreen() {
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const { accounts, store } = useFinance();
  const [editing, setEditing] = useState<Account | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmDialog, confirm] = useConfirm();
  const [error, setError] = useState<string | null>(null);

  const totals = useMemo(() => {
    const byCurrency = new Map<Currency, { assets: number; debts: number }>();
    for (const a of accounts) {
      const t = byCurrency.get(a.currency) ?? { assets: 0, debts: 0 };
      if (isLiability(a)) t.debts += a.balanceCents;
      else t.assets += a.balanceCents;
      byCurrency.set(a.currency, t);
    }
    return [...byCurrency.entries()];
  }, [accounts]);

  async function remove(account: Account) {
    const ok = await confirm({
      title: `Delete ${account.name}?`,
      message: 'This permanently deletes the account and every transaction in it. This can’t be undone.',
      confirmLabel: 'Delete account',
      destructive: true,
    });
    if (!ok) return;
    const running = runningAccountJob(account.id);
    if (running) {
      return setError(
        running === 'delete'
          ? `${account.name} is already being deleted.`
          : `An ${running === 'import' ? 'import into' : 'undo of an import into'} ${account.name} is still running. Delete the account once it finishes.`
      );
    }
    setError(null);
    const done = startAccountJob(account.id, 'delete');
    try {
      await store.deleteAccount(account.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not delete.');
    } finally {
      done();
    }
  }

  return (
    <Screen title="Accounts" actions={<Button label="Add account" icon="add" variant="primary" onPress={() => setCreating(true)} />}>
      {accounts.length === 0 ? (
        <Card>
          <EmptyState
            icon="accounts"
            title="No accounts yet"
            body="Add the accounts you want to track — chequing, credit cards, TFSA, RRSP, FHSA. Then import transactions from your bank’s CSV export."
            action={<Button label="Add account" icon="add" variant="primary" onPress={() => setCreating(true)} />}
          />
        </Card>
      ) : (
        <>
          <Grid columns={Math.min(totals.length, 2)}>
            {totals.map(([currency, t]) => (
              <Card key={currency}>
                <ThemedText type="label">Net worth{totals.length > 1 ? ` · ${currency}` : ''}</ThemedText>
                <ThemedText type="hero" tabular style={t.assets - t.debts < 0 ? { color: theme.criticalText } : undefined}>
                  {formatMoney(t.assets - t.debts, { currency })}
                </ThemedText>
                <View style={styles.netRow}>
                  <ThemedText type="small" themeColor="textSecondary" tabular>
                    Assets {formatMoney(t.assets, { currency })}
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary" tabular>
                    Debts {formatMoney(t.debts, { currency })}
                  </ThemedText>
                </View>
              </Card>
            ))}
          </Grid>

          <InlineError message={error} />
          <Card padded={false}>
            {accounts.map((a, i) => (
              <View key={a.id}>
                {i > 0 ? <Divider /> : null}
                <View style={[styles.accountRow, isCompact && styles.accountRowCompact]}>
                  <View style={styles.accountInfo}>
                    <View style={[styles.accountIcon, { backgroundColor: theme.backgroundElement }]}>
                      <Icon name={isLiability(a) ? 'card' : a.type === 'tfsa' || a.type === 'rrsp' || a.type === 'fhsa' || a.type === 'investment' ? 'savings' : 'accounts'} size={18} color={theme.textSecondary} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <ThemedText type="heading" numberOfLines={1}>
                        {a.name}
                      </ThemedText>
                      <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                        {[a.institution, ACCOUNT_TYPE_LABELS[a.type], a.currency !== 'CAD' ? a.currency : null].filter(Boolean).join(' · ')}
                      </ThemedText>
                    </View>
                    <View style={{ alignItems: 'flex-end' }}>
                      <ThemedText tabular style={{ fontWeight: 600 }}>
                        {formatMoney(isLiability(a) ? -a.balanceCents : a.balanceCents, { currency: a.currency })}
                      </ThemedText>
                      {a.balanceUpdatedAt ? (
                        <ThemedText type="caption">
                          as of {new Date(a.balanceUpdatedAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}
                        </ThemedText>
                      ) : null}
                    </View>
                  </View>
                  <View style={styles.accountActions}>
                    <Button size="sm" label="Import CSV" icon="import" onPress={() => router.navigate({ pathname: '/import', params: { account: a.id } })} />
                    <Button size="sm" label="Edit" icon="edit" variant="ghost" onPress={() => setEditing(a)} />
                    <Button size="sm" icon="delete" variant="ghost" accessibilityLabel={`Delete ${a.name}`} onPress={() => remove(a)} />
                  </View>
                </View>
              </View>
            ))}
          </Card>

          <Card>
            <ThemedText type="heading">About bank linking</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Canada’s open banking system isn’t live yet, so for now balances are entered by you and transactions come from
              your bank’s CSV export. Automatic syncing through an aggregator is planned. It will feed the same accounts, so
              nothing you set up here is wasted.
            </ThemedText>
          </Card>
        </>
      )}

      <AccountEditor
        visible={creating || editing !== null}
        account={editing}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
      />
      {confirmDialog}
    </Screen>
  );
}

const styles = StyleSheet.create({
  netRow: { flexDirection: 'row', gap: Spacing.three, flexWrap: 'wrap' },
  accountRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, padding: Spacing.three },
  accountRowCompact: { flexDirection: 'column', alignItems: 'stretch', gap: Spacing.two },
  accountInfo: { flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1, minWidth: 0 },
  accountIcon: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  accountActions: { flexDirection: 'row', gap: Spacing.one, flexWrap: 'wrap' },
});
