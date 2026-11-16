import { router } from 'expo-router';
import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { useConfirm } from '@/components/confirm';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, ChipGroup, Divider, InlineError, type Status } from '@/components/ui';
import { Radius, Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { updateBusiness } from '@/data/business-actions';
import { useFinance, useInvoiceData } from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';
import { formatDay, todayISO } from '@/lib/dates';
import { invoiceBalances } from '@/lib/invoice-match';
import { newWebhookSecret, syncStatus } from '@/lib/invoice-sync';
import { formatMoney, formatTotals, totalsByCurrency } from '@/lib/money';
import { invoiceBasisFrom, revenueBasisIn, revenueBasisOf } from '@/lib/revenue-basis';
import type { Business, InvoiceStatus, RevenueBasis, Role } from '@/lib/types';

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

/** When a secret was made, for the business's webhookSecretAt. */
const secretMade = () => ({ webhookSecretAt: Date.now() });

/** Web only: copy to the clipboard where the browser allows it. */
const clipboard = Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null;

/**
 * Settings: per business, the secret and address the user's invoicing platform sends invoices and payments
 * with. The secret is made in the browser and shown once: the app can write it but not read it back.
 */
export function InvoiceSyncCard() {
  const { mode } = useAuth();
  const finance = useFinance();
  const { store } = finance;
  const data = useInvoiceData();
  // Invoice sync and the revenue basis are the owner's to set up.
  const businesses = finance.businesses.filter((b) => b.role === 'owner');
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
      await updateBusiness(finance, b.id, secretMade());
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
      <RevenueBasisChoice businesses={businesses} counted={(id) => (data ? syncStatus(data.invoices, id).count : 0)} />
      {confirmDialog}
    </Card>
  );
}

const BASIS_OPTIONS: { value: RevenueBasis; label: string }[] = [
  { value: 'cash', label: 'Deposits (cash basis)' },
  { value: 'invoices', label: 'Invoices (accrual)' },
];

/**
 * Settings, under Invoice sync: for each business sync has brought invoices in for (or already counting
 * from them), whether its revenue is counted from deposits or from its invoices (revenue-basis.ts), and from
 * which fiscal year: this year when switched, or last year if the user picks it (one not filed yet, say).
 * Saved as it's picked. In the demo too, where invoices can only be put in by hand.
 */
function RevenueBasisChoice({ businesses, counted }: { businesses: Business[]; counted: (businessId: string) => number }) {
  const finance = useFinance();
  const [error, setError] = useState<string | null>(null);
  const thisYear = todayISO().slice(0, 4);
  const shown = businesses.filter((b) => revenueBasisOf(b) === 'invoices' || counted(b.id) > 0);
  if (!shown.length) return null;

  function save(b: Business, patch: Pick<Business, 'revenueBasis' | 'revenueBasisFrom'>) {
    setError(null);
    updateBusiness(finance, b.id, patch).catch((e) => setError(e instanceof Error ? e.message : 'Could not save.'));
  }
  function choose(b: Business, basis: RevenueBasis) {
    if (basis === revenueBasisOf(b)) return;
    save(b, { revenueBasis: basis, revenueBasisFrom: basis === 'invoices' ? `${thisYear}-01-01` : null });
  }
  // This year and last, and the year saved if it's another (switched in an earlier year).
  const yearOptions = (from: string) =>
    [...new Set([thisYear, String(Number(thisYear) - 1), from.slice(0, 4)])].sort().reverse().map((y) => ({ value: y, label: `${y} on` }));

  return (
    <View style={{ gap: Spacing.two }}>
      <Divider />
      <ThemedText type="smallBold">Count revenue from</ThemedText>
      <ThemedText type="small" themeColor="textSecondary">
        Invoices: each invoice is revenue on its date, and the deposits that pay it aren’t counted again. That’s the accrual method, which as
        we understand the CRA’s guide a sole proprietor generally uses for the T2125: the cash method is generally only for farmers and
        fishers. Confirm with your accountant before you switch.
      </ThemedText>
      {shown.map((b) => {
        const from = invoiceBasisFrom(b);
        return (
          <View key={b.id} style={{ gap: Spacing.two }}>
            <ChipGroup label={b.name} options={BASIS_OPTIONS} value={revenueBasisOf(b)} onChange={(v) => choose(b, v)} />
            {from ? (
              <ChipGroup
                label="Starting with the fiscal year"
                options={yearOptions(from)}
                value={from.slice(0, 4)}
                onChange={(y) => save(b, { revenueBasisFrom: `${y}-01-01` })}
              />
            ) : null}
          </View>
        );
      })}
      <ThemedText type="caption">
        From invoices, the GST/HST collected is each invoice’s own tax, in the period of its date, instead of estimated from deposits. Other
        deposits on income categories (interest, other income) still count when they land, and expenses always do. Years before the one
        you start with stay on the cash basis, as you filed them, and a deposit paying an invoice dated before it still counts when it lands.
      </ThemedText>
      <InlineError message={error} />
    </View>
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

/**
 * Business tab: the business's invoices in short, how they're counted in `year` (its revenue basis), and the
 * way to the Invoices screen. `invoicePayments`: the year's deposits paying them (summarizeBusiness), left
 * out of revenue on the 'invoices' basis.
 */
export function InvoicesSummaryCard({
  business,
  year,
  invoicePayments,
}: {
  /** With the user's role in it, where known (shared businesses): only its owner is sent to Settings. */
  business: Business & { role?: Role };
  year: string;
  invoicePayments: { count: number; cents: number };
}) {
  const { mode } = useAuth();
  const data = useInvoiceData();
  const balances = data ? invoiceBalances(data.invoices.filter((i) => i.businessId === business.id), data.payments, data.creditNotes) : null;
  const open = balances?.filter((b) => b.balanceCents > 0) ?? [];
  const owing = formatTotals(totalsByCurrency(open, (b) => b.invoice.currency, (b) => b.balanceCents));
  const from = invoiceBasisFrom(business);
  const onInvoices = revenueBasisIn(business, year) === 'invoices';
  const basis = onInvoices
    ? `Revenue above is counted from these invoices, on their dates${
        invoicePayments.count
          ? `: the ${invoicePayments.count} deposit${invoicePayments.count === 1 ? '' : 's'} paying them (${formatMoney(invoicePayments.cents)}) ${invoicePayments.count === 1 ? 'isn’t' : 'aren’t'} counted again`
          : ''
      }.`
    : from
      ? `Revenue for ${year} is counted from deposits: it counts from invoices from ${from.slice(0, 4)} on.`
      : balances?.length
        ? 'Revenue above is still counted from deposits: you can count it from invoices instead in Settings, under Invoice sync.'
        : 'Revenue above is counted from deposits.';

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
        {basis}
      </ThemedText>
      <View style={styles.actions}>
        <Button size="sm" variant={balances?.length ? 'primary' : 'secondary'} label="Open invoices" onPress={() => router.navigate({ pathname: '/invoices', params: { b: business.id } })} />
        {/* Invoice sync is the owner's to set up. */}
        {!balances?.length && mode !== 'demo' && business.role !== 'viewer' && business.role !== 'editor' ? (
          <Button size="sm" variant="ghost" label="Open Settings" onPress={() => router.navigate('/settings')} />
        ) : null}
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
