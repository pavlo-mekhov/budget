import { router } from 'expo-router';
import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, Divider, InlineError, type Status } from '@/components/ui';
import { Radius, Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { useFinance, useInvoiceData } from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';
import { formatDay, todayISO } from '@/lib/dates';
import { invoiceBalances } from '@/lib/invoice-match';
import { newWebhookSecret, syncStatus } from '@/lib/invoice-sync';
import { formatTotals, totalsByCurrency } from '@/lib/money';
import type { Business, InvoiceStatus } from '@/lib/types';

/** A day and year from a time in ms: "Oct 24, 2026". */
export const formatTime = (ms: number) => {
  const day = todayISO(new Date(ms));
  return `${formatDay(day)}, ${day.slice(0, 4)}`;
};

export const STATUS_LABELS: Record<InvoiceStatus, { label: string; status: Status }> = {
  sent: { label: 'Sent', status: 'info' },
  partial: { label: 'Partly paid', status: 'warning' },
  paid: { label: 'Paid', status: 'good' },
  void: { label: 'Void', status: 'info' },
};

/** Web only: copy to the clipboard where the browser allows it. */
const clipboard = Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null;

/**
 * Settings: per business, the secret and address the user's invoicing platform sends invoices and payments
 * with. The secret is made in the browser and shown once: the app can write it but not read it back.
 */
export function InvoiceSyncCard() {
  const { mode } = useAuth();
  const { profile, store } = useFinance();
  const data = useInvoiceData();
  const businesses = profile?.businesses ?? [];
  const [shown, setShown] = useState<{ businessId: string; secret: string; url: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDialog, confirm] = useConfirm();

  async function generate(b: Business) {
    const url = store.invoiceWebhookUrl(b.id);
    if (!url) return;
    if (b.webhookSecretAt) {
      const ok = await confirm({
        title: `New secret for ${b.name}?`,
        message: 'The current secret stops working at once: put the new one in your invoicing platform straight away.',
        confirmLabel: 'Make a new secret',
        destructive: true,
      });
      if (!ok) return;
    }
    setBusy(b.id);
    setError(null);
    setShown(null);
    try {
      const secret = newWebhookSecret();
      await store.setWebhookSecret(b.id, secret);
      await store.updateProfile({ businesses: businesses.map((x) => (x.id === b.id ? { ...x, webhookSecretAt: Date.now() } : x)) });
      setShown({ businessId: b.id, secret, url });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t save the secret.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Invoice sync">
      <ThemedText type="small" themeColor="textSecondary">
        Your invoicing platform can send each business’s invoices and the payments you record on them, signed with a secret only it and this
        app’s server know. The Invoices screen (from the Business tab) then checks them against your deposits.
      </ThemedText>
      {mode === 'demo' ? (
        <Badge status="info" label="Invoice sync needs a signed-in account: it isn’t available in the demo." />
      ) : (
        businesses.map((b, i) => {
          const status = data ? syncStatus(data.invoices, b.id) : null;
          return (
            <View key={b.id} style={{ gap: Spacing.two }}>
              {i > 0 ? <Divider /> : null}
              <View style={styles.row}>
                <View style={{ flex: 1, minWidth: 180 }}>
                  <ThemedText numberOfLines={1}>{b.name}</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    {!status
                      ? 'Loading…'
                      : status.latestUpdatedAt !== null
                        ? `${status.count} invoice${status.count === 1 ? '' : 's'} · last update ${formatTime(status.latestUpdatedAt)}`
                        : b.webhookSecretAt
                          ? `Set up ${formatTime(b.webhookSecretAt)} · nothing received yet`
                          : 'Not set up'}
                  </ThemedText>
                </View>
                <Button size="sm" label={b.webhookSecretAt ? 'New secret' : 'Set up'} loading={busy === b.id} disabled={!!busy} onPress={() => generate(b)} />
              </View>
              {shown?.businessId === b.id ? <SecretShown secret={shown.secret} url={shown.url} onDone={() => setShown(null)} /> : null}
            </View>
          );
        })
      )}
      <InlineError message={error} />
      {confirmDialog}
    </Card>
  );
}

/** The secret and address, shown once, to copy into the invoicing platform. */
function SecretShown({ secret, url, onDone }: { secret: string; url: string; onDone: () => void }) {
  const theme = useTheme();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (what: string, text: string) =>
    clipboard
      ?.writeText(text)
      .then(() => setCopied(what))
      .catch(() => setCopied(null));

  return (
    <View style={[styles.secret, { borderColor: theme.borderStrong, backgroundColor: theme.backgroundElement }]}>
      <Badge status="warning" label="Shown once: copy both into your invoicing platform now" />
      <ThemedText type="smallBold">Webhook URL</ThemedText>
      <ThemedText type="code" selectable style={styles.wrap}>
        {url}
      </ThemedText>
      <ThemedText type="smallBold">Secret</ThemedText>
      <ThemedText type="code" selectable style={styles.wrap}>
        {secret}
      </ThemedText>
      <ThemedText type="caption">
        Sign each request as the README’s “Invoice sync” section shows. If `firebase deploy` printed a different address for invoiceWebhook,
        use that one with the same ?u=…&b=… on the end.
      </ThemedText>
      <View style={styles.actions}>
        {clipboard ? (
          <>
            <Button size="sm" icon="copy" label={copied === 'url' ? 'URL copied' : 'Copy URL'} onPress={() => copy('url', url)} />
            <Button size="sm" icon="copy" label={copied === 'secret' ? 'Secret copied' : 'Copy secret'} onPress={() => copy('secret', secret)} />
          </>
        ) : null}
        <Button size="sm" variant="primary" label="Done" onPress={onDone} />
      </View>
    </View>
  );
}

/** Business tab: the business's invoices in short, and the way to the Invoices screen. */
export function InvoicesSummaryCard({ business }: { business: Business }) {
  const { mode } = useAuth();
  const data = useInvoiceData();
  const balances = data ? invoiceBalances(data.invoices.filter((i) => i.businessId === business.id), data.payments) : null;
  const open = balances?.filter((b) => b.balanceCents > 0) ?? [];
  const owing = formatTotals(totalsByCurrency(open, (b) => b.invoice.currency, (b) => b.balanceCents));

  return (
    <Card title="Invoices">
      <ThemedText type="small" themeColor="textSecondary">
        {!balances
          ? 'Loading…'
          : balances.length
            ? `${balances.length} invoice${balances.length === 1 ? '' : 's'} synced · ${open.length} open, ${owing} owing. Check them against your deposits.`
            : mode === 'demo'
              ? 'Invoice sync needs a signed-in account: the demo has no invoices.'
              : 'No invoices synced yet. Set up invoice sync in Settings so your invoicing platform sends them.'}{' '}
        Revenue above is still counted from deposits.
      </ThemedText>
      <View style={styles.actions}>
        <Button size="sm" variant={balances?.length ? 'primary' : 'secondary'} label="Open invoices" onPress={() => router.navigate({ pathname: '/invoices', params: { b: business.id } })} />
        {!balances?.length && mode !== 'demo' ? <Button size="sm" variant="ghost" label="Open Settings" onPress={() => router.navigate('/settings')} /> : null}
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  secret: { gap: Spacing.two, padding: Spacing.three, borderWidth: 1, borderRadius: Radius.md },
  // A 64-character secret has nowhere to break on a phone.
  wrap: { flexShrink: 1, ...(Platform.OS === 'web' ? ({ wordBreak: 'break-all' } as object) : {}) },
});
