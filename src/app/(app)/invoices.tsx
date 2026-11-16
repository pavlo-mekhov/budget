import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import type { NavigationProp } from 'expo-router/react-navigation';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, View } from 'react-native';

import { formatTime, STATUS_LABELS } from '@/components/invoices';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, ChipGroup, Divider, EmptyState, InlineError, Loading, Screen, SkeletonCard } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { dismissBusinessPaymentCheck } from '@/data/business-actions';
import { useFinance, useInvoiceReview } from '@/data/finance';
import {
  confirmMatch,
  dismissPaymentCheck,
  forgetInvoices,
  notAnInvoicePayment,
  notTheseInvoices,
  notThesePayments,
  paysInvoice,
  unmatch,
} from '@/data/invoice-actions';
import { eTransferName } from '@/lib/categorize';
import { formatDay } from '@/lib/dates';
import { CHEQUE_DAYS_AFTER, ETRANSFER_DAYS, OTHER_DAYS_AFTER, OTHER_DAYS_BEFORE, type InvoiceBalance, type MatchSuggestion } from '@/lib/invoice-match';
import { canEditAs, READ_ONLY_NOTE, rowEditable } from '@/lib/members';
import { formatMoney, formatTotals } from '@/lib/money';
import type { Invoice, InvoicePayment, PaymentMethod, Transaction } from '@/lib/types';

const SHOWN = 5;
const INVOICES_SHOWN = 10;

const METHOD_LABELS: Record<PaymentMethod, string> = { etransfer: 'e-Transfer', cheque: 'Cheque', cash: 'Cash', card: 'Card', other: 'Payment' };

/**
 * A business's synced invoices checked against its deposits: matches to confirm, payments with no deposit,
 * and deposits for invoices not marked paid. Reached from the Business tab. Revenue isn't changed by any of
 * it yet: the Business tab still counts deposits.
 */
export default function InvoicesScreen() {
  const { mode } = useAuth();
  const { profile, store, sharing, shared, businesses, accountsById, roleOf } = useFinance();
  const params = useLocalSearchParams<{ b?: string }>();
  const navigation = useNavigation<NavigationProp<{ invoices: { b?: string } }>>();
  const [selected, setSelected] = useState<string | null>(typeof params.b === 'string' ? params.b : null);
  // The Business tab's link can arrive while this screen is already mounted (as on the Transactions tab): a new
  // ?b= picks that business, during render.
  const [seenParam, setSeenParam] = useState(params.b);
  if (seenParam !== params.b) {
    setSeenParam(params.b);
    if (typeof params.b === 'string' && params.b) setSelected(params.b);
  }
  // Cleared once read, so the same link after picking another business here still counts as a change.
  useEffect(() => {
    if (params.b) navigation.setParams({ b: undefined });
  }, [params.b, navigation]);
  const business = businesses.find((b) => b.id === selected) ?? businesses[0];
  // An accountant reads the matches; confirming or dismissing them changes the business's money.
  const readOnly = !!business && !canEditAs(business.role);
  // And a deposit in another business's space that its owner filed to this one, which a member of both sees here but
  // only the owner may change (rowEditable).
  const locked = (t: Transaction) => readOnly || !rowEditable(t, accountsById, roleOf);
  const result = useInvoiceReview(business?.id);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // This business's only: another business can have an invoice with the same ID.
  const invoicesById = useMemo(() => new Map((result?.review.invoices ?? []).map((b) => [b.invoice.id, b.invoice])), [result]);

  if (!business) {
    return (
      <Screen title="Invoices">
        <Card>
          <EmptyState
            icon="business"
            title="No business yet"
            body="Add your business in Settings first. Its invoices can then be synced from your invoicing platform and checked against your deposits."
            action={<Button label="Open Settings" variant="primary" onPress={() => router.navigate('/settings')} />}
          />
        </Card>
      </Screen>
    );
  }

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t save that.');
    } finally {
      setBusy(null);
    }
  }

  const review = result?.review;
  const back = <Button size="sm" icon="chevronLeft" label="Business" onPress={() => router.navigate('/business')} />;

  return (
    <Screen title="Invoices" subtitle={business.name} actions={back}>
      {businesses.length > 1 ? (
        <ChipGroup options={businesses.map((b) => ({ value: b.id, label: b.shared ? `${b.name} · ${b.ownerName}` : b.name }))} value={business.id} onChange={setSelected} />
      ) : null}
      <ThemedText type="small" themeColor="textSecondary">
        Revenue on the Business tab is still counted from deposits, on the day they land. Here, the payments you record in your invoicing
        platform are matched to those deposits, so you can check both sides.
      </ThemedText>
      {readOnly ? <ThemedText type="caption">{READ_ONLY_NOTE}</ThemedText> : null}
      <InlineError message={error} />

      {!review ? (
        <Loading label="Loading invoices" style={{ gap: Spacing.three }}>
          <SkeletonCard lines={3} hero={false} />
          <SkeletonCard lines={5} hero={false} />
        </Loading>
      ) : review.invoices.length === 0 && review.matched.length === 0 ? (
        <Card>
          <EmptyState
            icon="transactions"
            title="No invoices yet"
            body={
              mode === 'demo'
                ? 'Invoice sync needs a signed-in account, so the demo has no invoices.'
                : 'Set up invoice sync for this business in Settings. Once your invoicing platform sends its invoices and payments, they’re checked here.'
            }
            action={mode === 'demo' || business.role !== 'owner' ? undefined : <Button label="Open Settings" onPress={() => router.navigate('/settings')} />}
          />
        </Card>
      ) : (
        <>
          {review.suggestions.length ? (
            <Card title={`Matches to confirm (${review.suggestions.length})`}>
              <ThemedText type="small" themeColor="textSecondary">
                Each deposit looks like the money for these payments. Confirming an e-Transfer also remembers its sender for that client.
              </ThemedText>
              <ShowMore items={review.suggestions} keyOf={(s) => s.deposit.id}>
                {(s) => (
                  <>
                    {s.payments.map((p) => (
                      <PaymentRow key={p.id} payment={p} invoice={invoicesById.get(p.invoiceId)} />
                    ))}
                    <DepositRow t={s.deposit} />
                    <ThemedText type="caption">{reasonText(s, invoicesById)}</ThemedText>
                    <View style={styles.actions}>
                      <Button
                        size="sm"
                        variant="primary"
                        icon="check"
                        label="Confirm match"
                        loading={busy === `s|${s.deposit.id}`}
                        disabled={!!busy || locked(s.deposit)}
                        onPress={() => run(`s|${s.deposit.id}`, () => confirmMatch(store, s.deposit, s.payments))}
                      />
                      <Button size="sm" variant="ghost" label="Not this one" disabled={!!busy || locked(s.deposit)} onPress={() => run(`s|${s.deposit.id}`, () => notThesePayments(store, s.deposit, s.payments))} />
                    </View>
                  </>
                )}
              </ShowMore>
            </Card>
          ) : null}

          {review.paidNoDeposit.length || review.waiting.length ? (
            <Card title={review.paidNoDeposit.length ? `Marked paid, no deposit found (${review.paidNoDeposit.length})` : `Payments waiting for a deposit (${review.waiting.length})`}>
              {review.paidNoDeposit.length ? (
                <ThemedText type="small" themeColor="textSecondary">
                  These payments are recorded in your invoicing platform, but no deposit of the amount came in (e-Transfers within {ETRANSFER_DAYS} days,
                  cheques within {CHEQUE_DAYS_AFTER}). Import the statement of the account it went into, or dismiss it if that account isn’t tracked here.
                </ThemedText>
              ) : null}
              <ShowMore items={review.paidNoDeposit} keyOf={(x) => x.payment.id}>
                {(x) => (
                  <>
                    <PaymentRow payment={x.payment} invoice={x.invoice} />
                    {x.candidates.length ? (
                      <ThemedText type="caption">Deposits of the same amount that didn’t look like it (another sender’s name, say):</ThemedText>
                    ) : null}
                    {x.candidates.map((t) => (
                      <View key={t.id} style={styles.candidate}>
                        <View style={{ flex: 1, minWidth: 200 }}>
                          <DepositRow t={t} />
                        </View>
                        <Button
                          size="sm"
                          icon="check"
                          label="This is it"
                          loading={busy === `c|${x.payment.id}|${t.id}`}
                          disabled={!!busy || locked(t)}
                          onPress={() => run(`c|${x.payment.id}|${t.id}`, () => confirmMatch(store, t, [x.payment]))}
                        />
                      </View>
                    ))}
                    <View style={styles.actions}>
                      <Button size="sm" variant="ghost" label="Dismiss: no deposit here" disabled={!!busy || readOnly} onPress={() => run(`p|${x.payment.id}`, () => (shared ? dismissBusinessPaymentCheck(sharing, business, x.payment) : dismissPaymentCheck(store, profile, x.payment)))} />
                    </View>
                  </>
                )}
              </ShowMore>
              {review.waiting.length ? (
                <ThemedText type="caption">
                  {review.waiting.length} {review.paidNoDeposit.length ? 'more ' : ''}payment{review.waiting.length === 1 ? ' is' : 's are'} waiting:{' '}
                  {review.waiting.length === 1 ? 'its' : 'their'} deposit may still come, or the statement that would show it isn’t imported yet.
                </ThemedText>
              ) : null}
            </Card>
          ) : null}

          {review.depositUnpaid.length || review.awaitingRecord.length ? (
            <Card
              title={
                review.depositUnpaid.length ? `Deposit found, invoice still unpaid (${review.depositUnpaid.length})` : `Waiting for the payment to be recorded (${review.awaitingRecord.length})`
              }>
              {review.depositUnpaid.length ? (
                <ThemedText type="small" themeColor="textSecondary">
                  Each deposit is the amount still owing on an open invoice, but no payment is recorded for it. If it’s that invoice’s money,
                  say so here and mark the invoice paid in your invoicing platform.
                </ThemedText>
              ) : null}
              <ShowMore items={review.depositUnpaid} keyOf={(x) => x.deposit.id}>
                {(x) => (
                  <>
                    <DepositRow t={x.deposit} />
                    {x.invoices.map((b) => (
                      <View key={b.invoice.id} style={styles.candidate}>
                        <View style={{ flex: 1, minWidth: 200 }}>
                          <InvoiceLine balance={b} />
                        </View>
                        <Button
                          size="sm"
                          variant="primary"
                          icon="check"
                          label={`It’s for #${b.invoice.number}`}
                          loading={busy === `u|${x.deposit.id}|${b.invoice.id}`}
                          disabled={!!busy || locked(x.deposit)}
                          onPress={() => run(`u|${x.deposit.id}|${b.invoice.id}`, () => paysInvoice(store, x.deposit, b.invoice.id))}
                        />
                      </View>
                    ))}
                    <View style={styles.actions}>
                      <Button
                        size="sm"
                        variant="ghost"
                        label={x.invoices.length === 1 ? 'Not this invoice' : 'None of these'}
                        disabled={!!busy || locked(x.deposit)}
                        onPress={() => run(`u|${x.deposit.id}`, () => notTheseInvoices(store, x.deposit, x.invoices.map((b) => b.invoice.id)))}
                      />
                      <Button size="sm" variant="ghost" label="Not an invoice payment" disabled={!!busy || locked(x.deposit)} onPress={() => run(`u|${x.deposit.id}`, () => notAnInvoicePayment(store, x.deposit))} />
                    </View>
                  </>
                )}
              </ShowMore>
              {review.awaitingRecord.length ? (
                <>
                  {review.depositUnpaid.length ? <ThemedText type="smallBold">Waiting for the payment to be recorded</ThemedText> : null}
                  <ThemedText type="caption">Mark these invoices paid in your invoicing platform: the payment it sends is then matched to the deposit.</ThemedText>
                  {review.awaitingRecord.map((x) => (
                    <View key={x.deposit.id} style={styles.candidate}>
                      <View style={{ flex: 1, minWidth: 200 }}>
                        <DepositRow t={x.deposit} />
                        <ThemedText type="caption">For {x.invoices.map((i) => `#${i.number} (${i.client.name})`).join(', ') || 'an invoice no longer synced'}</ThemedText>
                      </View>
                      <Button size="sm" variant="ghost" icon="undo" label="Undo" disabled={!!busy || locked(x.deposit)} onPress={() => run(`a|${x.deposit.id}`, () => forgetInvoices(store, x.deposit))} />
                    </View>
                  ))}
                </>
              ) : null}
            </Card>
          ) : null}

          {review.unmatchedDeposits.length ? (
            <Card title={`Other deposits (${review.unmatchedDeposits.length})`}>
              <ThemedText type="small" themeColor="textSecondary">
                The business’s deposits since its first invoice that match no payment or open invoice. Dismiss the ones that aren’t from clients
                (interest, refunds, loans).
              </ThemedText>
              <ShowMore items={review.unmatchedDeposits} keyOf={(t) => t.id}>
                {(t) => (
                  <View style={styles.candidate}>
                    <View style={{ flex: 1, minWidth: 200 }}>
                      <DepositRow t={t} />
                    </View>
                    <Button size="sm" variant="ghost" label="Not an invoice payment" disabled={!!busy || locked(t)} onPress={() => run(`o|${t.id}`, () => notAnInvoicePayment(store, t))} />
                  </View>
                )}
              </ShowMore>
            </Card>
          ) : null}

          {review.matched.length ? (
            <Card title={`Matched (${review.matched.length})`}>
              <ShowMore items={review.matched} keyOf={(m) => m.deposit.id}>
                {(m) => (
                  <>
                    <DepositRow t={m.deposit} />
                    <View style={styles.candidate}>
                      <ThemedText type="caption" style={{ flex: 1, minWidth: 200 }}>
                        {m.payments.length
                          ? m.payments
                              .map((p) => {
                                const invoice = invoicesById.get(p.invoiceId);
                                return `#${invoice?.number ?? '?'} · ${METHOD_LABELS[p.method]} ${formatMoney(p.amountCents, { currency: invoice?.currency })} on ${formatDay(p.date)}`;
                              })
                              .join('; ')
                          : 'Its payments are no longer synced.'}
                      </ThemedText>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="undo"
                        label="Unmatch"
                        disabled={!!busy || locked(m.deposit)}
                        onPress={() => run(`m|${m.deposit.id}`, () => unmatch(store, m.deposit))}
                      />
                    </View>
                  </>
                )}
              </ShowMore>
            </Card>
          ) : null}

          <Card title={`Invoices (${review.invoices.length})`}>
            <ShowMore items={review.invoices} keyOf={(b) => b.invoice.id} shown={INVOICES_SHOWN}>
              {(b) => <InvoiceRow balance={b} />}
            </ShowMore>
            {review.cash.count ? (
              <ThemedText type="caption">
                {review.cash.count} cash payment{review.cash.count === 1 ? '' : 's'} ({formatTotals(review.cash.cents)}) {review.cash.count === 1 ? 'isn’t' : 'aren’t'} expected in the bank,
                so {review.cash.count === 1 ? 'it isn’t' : 'they aren’t'} checked. Recording cash into a Cash account comes later.
              </ThemedText>
            ) : null}
            {review.unflagged.card.count ? (
              <ThemedText type="caption">
                {review.unflagged.card.count} card payment{review.unflagged.card.count === 1 ? '' : 's'} ({formatTotals(review.unflagged.card.cents)}) matched no payout. A card processor
                usually pays out less its fees, so no deposit is the amount: {review.unflagged.card.count === 1 ? 'it isn’t' : 'they aren’t'} flagged.
              </ThemedText>
            ) : null}
            {review.unflagged.other.count ? (
              <ThemedText type="caption">
                {review.unflagged.other.count} payment{review.unflagged.other.count === 1 ? '' : 's'} with no method recorded ({formatTotals(review.unflagged.other.cents)}) matched no
                deposit. {review.unflagged.other.count === 1 ? 'It’s' : 'They’re'} matched when a deposit fits (within {OTHER_DAYS_BEFORE} days before to {OTHER_DAYS_AFTER} after), but
                not flagged when none does, as {review.unflagged.other.count === 1 ? 'it' : 'they'} may have been cash. Record the method in your invoicing platform to have{' '}
                {review.unflagged.other.count === 1 ? 'it' : 'them'} checked.
              </ThemedText>
            ) : null}
            {result.data.invoices.some((i) => i.businessId === business.id) ? (
              <ThemedText type="caption">
                Latest invoice update {formatTime(Math.max(...result.data.invoices.filter((i) => i.businessId === business.id).map((i) => i.updatedAt)))}.
              </ThemedText>
            ) : null}
          </Card>
        </>
      )}
    </Screen>
  );
}

/** Why a match is suggested, in a line. */
function reasonText(s: MatchSuggestion, invoicesById: Map<string, Invoice>): string {
  const invoice = invoicesById.get(s.payments[0].invoiceId);
  const client = invoice?.client.name ?? 'the client';
  const sender = eTransferName(s.deposit.description)?.join(' ');
  const days = s.days === 0 ? 'the same day' : `${s.days} day${s.days === 1 ? '' : 's'} apart`;
  switch (s.reason) {
    case 'confirmed-invoice':
      return `You said this deposit pays invoice #${invoice?.number ?? '?'}, and the amount is the same.`;
    case 'learned-name':
      return `Same amount, ${days}, from ${sender}: you confirmed before that they pay for ${client}.`;
    case 'name':
      return `Same amount, ${days}, from ${sender}: ${client}’s name.`;
    case 'cheque':
      return `Same amount as the cheque, ${days}.`;
    case 'payout':
      return s.payments.length === 1
        ? `Same amount as the card payment, ${days}: a payout of it in full.`
        : `${s.payments.length} card payments that add up to this payout, recorded within days of it.`;
    case 'amount':
      return `Same amount, ${days}. No method is recorded for the payment, so only the amount and day are checked.`;
    case 'cheques':
      return `${s.payments.length} cheques that add up to this deposit, recorded within days of it.`;
    case 'payments':
      return `${s.payments.length} payments that add up to this deposit, recorded within days of it (some with no method recorded).`;
    case 'etransfers':
      return `${s.payments.length} of ${client}’s payments that add up to this e-Transfer from ${sender}, recorded within days of it.`;
  }
}

/** A list cut to its first few, with a button for the rest. */
function ShowMore<T>({ items, keyOf, children, shown = SHOWN }: { items: T[]; keyOf: (item: T) => string; children: (item: T) => ReactNode; shown?: number }) {
  const [all, setAll] = useState(false);
  return (
    <>
      {(all ? items : items.slice(0, shown)).map((item, i) => (
        <View key={keyOf(item)} style={{ gap: Spacing.two }}>
          {i > 0 ? <Divider /> : null}
          {children(item)}
        </View>
      ))}
      {items.length > shown ? (
        <Button size="sm" variant="ghost" label={all ? 'Show fewer' : `Show all ${items.length}`} onPress={() => setAll((v) => !v)} style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }} />
      ) : null}
    </>
  );
}

function Row({ title, detail, amount }: { title: string; detail: string; amount: string }) {
  return (
    <View style={styles.row}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <ThemedText type="small" numberOfLines={2}>
          {title}
        </ThemedText>
        <ThemedText type="caption" numberOfLines={2}>
          {detail}
        </ThemedText>
      </View>
      <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
        {amount}
      </ThemedText>
    </View>
  );
}

function DepositRow({ t }: { t: Transaction }) {
  const { accountsById } = useFinance();
  const account = accountsById.get(t.accountId);
  return <Row title={t.description} detail={`Deposit · ${account?.name ?? 'Deleted account'} · ${formatDay(t.date)}`} amount={formatMoney(t.amountCents, { currency: account?.currency, signed: true })} />;
}

function PaymentRow({ payment, invoice }: { payment: InvoicePayment; invoice: Invoice | undefined }) {
  return (
    <Row
      title={invoice ? `Invoice #${invoice.number} · ${invoice.client.name}` : 'An invoice not synced yet'}
      detail={`${METHOD_LABELS[payment.method]} recorded ${formatDay(payment.date)}${payment.reference ? ` · ${payment.reference}` : ''}`}
      amount={formatMoney(payment.amountCents, { currency: invoice?.currency })}
    />
  );
}

/** An open invoice offered for a deposit. */
function InvoiceLine({ balance: { invoice, balanceCents } }: { balance: InvoiceBalance }) {
  return (
    <Row
      title={`Invoice #${invoice.number} · ${invoice.client.name}`}
      detail={`${STATUS_LABELS[invoice.status].label} · issued ${formatDay(invoice.issueDate)} · owing`}
      amount={formatMoney(balanceCents, { currency: invoice.currency })}
    />
  );
}

function InvoiceRow({ balance: { invoice, paidCents, creditedCents, balanceCents } }: { balance: InvoiceBalance }) {
  const status = STATUS_LABELS[invoice.status];
  const money = (cents: number) => formatMoney(cents, { currency: invoice.currency });
  return (
    <View style={{ gap: 4 }}>
      <View style={styles.row}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <ThemedText type="small" numberOfLines={1}>
            #{invoice.number} · {invoice.client.name}
          </ThemedText>
          <ThemedText type="caption">
            Issued {formatDay(invoice.issueDate)}, {invoice.issueDate.slice(0, 4)}
            {invoice.dueDate && invoice.status !== 'paid' && invoice.status !== 'void' ? ` · due ${formatDay(invoice.dueDate)}` : ''}
          </ThemedText>
        </View>
        <Badge status={status.status} label={status.label} />
      </View>
      <View style={styles.amounts}>
        <Amount label="Total" value={money(invoice.totalCents)} />
        <Amount label="Paid" value={money(paidCents)} />
        {creditedCents ? <Amount label="Credited" value={money(creditedCents)} /> : null}
        <Amount label="Owing" value={money(balanceCents)} strong={balanceCents > 0} />
      </View>
    </View>
  );
}

function Amount({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={{ flex: 1, minWidth: 90 }}>
      <ThemedText type="caption">{label}</ThemedText>
      <ThemedText type="small" tabular style={strong ? { fontWeight: 600 } : undefined}>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  candidate: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  amounts: { flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' },
});
