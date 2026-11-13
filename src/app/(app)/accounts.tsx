import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { ACCOUNT_TYPE_LABELS, AccountEditor, isLiability } from '@/components/finance';
import { Icon } from '@/components/icon';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, Divider, EmptyState, Grid, InlineError, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { runningAccountJob, startAccountJob, useAccountBalances, useFinance } from '@/data/finance';
import { pruneAutoTransfers } from '@/data/transfer-actions';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { formatDay } from '@/lib/dates';
import { accountEditable, READ_ONLY_NOTE } from '@/lib/members';
import { formatMoney } from '@/lib/money';
import { netWorth, type AccountBalanceInfo } from '@/lib/reconcile';
import type { Account } from '@/lib/types';

export default function AccountsScreen() {
  const theme = useTheme();
  const { isCompact } = useBreakpoint();
  const { accounts, ownAccounts, businesses, roleOf, store } = useFinance();
  // A year of statements is checked against each other; older ones only when asked (they load more history).
  const [allStatements, setAllStatements] = useState(false);
  const balances = useAccountBalances(allStatements);
  const olderStatements = [...(balances?.values() ?? [])].reduce((n, b) => n + b.statements.older, 0);
  const [editing, setEditing] = useState<Account | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmDialog, confirm] = useConfirm();
  const [error, setError] = useState<string | null>(null);

  // From each account's balance now: its last known one plus the transactions since. The user's own accounts only:
  // a business shared with them is its owner's money (ownAccounts).
  const totals = useMemo(() => {
    const now = new Map<string, number>();
    for (const [id, b] of balances ?? []) if (b.now) now.set(id, b.now.cents);
    return netWorth(ownAccounts, now).map(({ currency, ...t }) => [currency, t] as const);
  }, [ownAccounts, balances]);
  /** A business's account shared with the user: whose it is, for its row. */
  const sharedBy = (a: Account) => {
    const b = a.businessId ? businesses.find((x) => x.id === a.businessId && x.shared) : undefined;
    return b ? `${b.name}, shared by ${b.ownerName}` : null;
  };

  async function remove(account: Account) {
    const ok = await confirm({
      title: `Delete ${account.name}?`,
      message: 'This permanently deletes the account and every transaction in it, with any receipts attached to them. This can’t be undone.',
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
      // "Do this every time" settings that filled it, on the other accounts, go with it.
      await pruneAutoTransfers(store, accounts, account.id, roleOf);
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
                  <View style={styles.accountMain}>
                    <View style={styles.accountInfo}>
                      <View style={[styles.accountIcon, { backgroundColor: theme.backgroundElement }]}>
                        <Icon name={isLiability(a) ? 'card' : a.type === 'tfsa' || a.type === 'rrsp' || a.type === 'fhsa' || a.type === 'investment' ? 'savings' : 'accounts'} size={18} color={theme.textSecondary} />
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <ThemedText type="heading" numberOfLines={1}>
                          {a.name}
                        </ThemedText>
                        <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                          {[a.institution, ACCOUNT_TYPE_LABELS[a.type], a.currency !== 'CAD' ? a.currency : null, sharedBy(a)].filter(Boolean).join(' · ')}
                        </ThemedText>
                      </View>
                      <View style={{ alignItems: 'flex-end' }}>
                        <AccountBalance account={a} balance={balances?.get(a.id)} />
                      </View>
                    </View>
                    <StatementCheck account={a} balance={balances?.get(a.id)} />
                  </View>
                  {accountEditable(a, roleOf) ? (
                    <View style={styles.accountActions}>
                      <Button size="sm" label="Import" icon="import" onPress={() => router.navigate({ pathname: '/import', params: { account: a.id } })} />
                      <Button size="sm" label="Edit" icon="edit" variant="ghost" onPress={() => setEditing(a)} />
                      {/* A business's account is deleted by its owner only (firestore.rules). */}
                      {!a.businessId || roleOf(a.businessId) !== 'editor' ? (
                        <Button size="sm" icon="delete" variant="ghost" accessibilityLabel={`Delete ${a.name}`} onPress={() => remove(a)} />
                      ) : null}
                    </View>
                  ) : (
                    <ThemedText type="caption">{READ_ONLY_NOTE}</ThemedText>
                  )}
                </View>
              </View>
            ))}
          </Card>
          {olderStatements ? (
            <View style={styles.older}>
              <ThemedText type="small" themeColor="textSecondary" style={{ flexShrink: 1 }}>
                {olderStatements} statement{olderStatements === 1 ? '' : 's'} from over a year ago {olderStatements === 1 ? 'isn’t' : 'aren’t'} checked against the one before.
              </ThemedText>
              <Button size="sm" variant="ghost" label="Check older statements" onPress={() => setAllStatements(true)} />
            </View>
          ) : null}

          <Card>
            <ThemedText type="heading">About bank linking</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Canada’s open banking system isn’t live yet, so for now transactions come from your bank’s downloads (OFX, CSV) or
              statements (Neo PDF). Each balance here is the last one you entered or a statement stated, plus the transactions
              since. Import consecutive statements and they’re checked against each other. Automatic syncing through an
              aggregator is planned; it will feed the same accounts, so nothing you set up here is wasted.
            </ThemedText>
          </Card>
        </>
      )}

      <AccountEditor
        visible={creating || editing !== null}
        account={editing}
        balanceNowCents={editing ? balances?.get(editing.id)?.now?.cents : undefined}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
      />
      {confirmDialog}
    </Screen>
  );
}

/** The account's balance now and what it's worked out from. A liability shows what's owed as negative. */
function AccountBalance({ account: a, balance }: { account: Account; balance: AccountBalanceInfo | undefined }) {
  const now = balance?.now;
  const cents = now?.cents ?? a.balanceCents;
  return (
    <>
      <ThemedText tabular style={{ fontWeight: 600 }}>
        {formatMoney(isLiability(a) ? -cents : cents, { currency: a.currency })}
      </ThemedText>
      {now ? (
        <ThemedText type="caption" style={{ textAlign: 'right' }}>
          {now.basis === 'statement' ? 'Statement' : 'Balance on'} {formatDay(now.from)}
          {now.since ? ` + ${now.since} since` : ''}
        </ThemedText>
      ) : null}
    </>
  );
}

/**
 * Whether the account's statements add up, on its own line under the name: in the balance column, a
 * mismatch's caption would squeeze the name out at phone width.
 */
function StatementCheck({ account: a, balance }: { account: Account; balance: AccountBalanceInfo | undefined }) {
  const theme = useTheme();
  const mismatch = balance?.statements.mismatches[0];
  if (mismatch) {
    return (
      <ThemedText type="caption" style={[styles.statementCheck, { color: theme.criticalText }]}>
        Off by {formatMoney(Math.abs(mismatch.statedCents - mismatch.expectedCents), { currency: a.currency })} between {formatDay(mismatch.from)} and{' '}
        {formatDay(mismatch.to)}
      </ThemedText>
    );
  }
  return balance?.statements.checked ? (
    <ThemedText type="caption" style={styles.statementCheck}>
      {balance.statements.checked + 1} statements add up
    </ThemedText>
  ) : null;
}

const styles = StyleSheet.create({
  netRow: { flexDirection: 'row', gap: Spacing.three, flexWrap: 'wrap' },
  accountRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, padding: Spacing.three },
  accountRowCompact: { flexDirection: 'column', alignItems: 'stretch', gap: Spacing.two },
  accountMain: { flex: 1, minWidth: 0, gap: Spacing.one },
  accountInfo: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  accountIcon: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  // Lined up with the name, past the icon and its gap.
  statementCheck: { marginLeft: 36 + 12 },
  accountActions: { flexDirection: 'row', gap: Spacing.one, flexWrap: 'wrap' },
  older: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: Spacing.two },
});
