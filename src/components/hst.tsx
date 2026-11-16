import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Badge, Card, ChipGroup, Divider, Meter, Money } from '@/components/ui';
import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { formatDay } from '@/lib/dates';
import {
  hstPeriods,
  hstReturn,
  QUICK_RATE_PERMILLE,
  SMALL_SUPPLIER_LIMIT_CENTS,
  type HstRows,
  type SmallSupplier,
} from '@/lib/hst';
import { formatMoney } from '@/lib/money';
import { revenueBasisIn } from '@/lib/revenue-basis';
import type { Business, HstRegistration } from '@/lib/types';

const money = (cents: number) => formatMoney(cents);
/** "2025-Q2" → "Q2 2025". */
const quarterLabel = (key: string) => `${key.slice(5)} ${key.slice(0, 4)}`;

/**
 * The user's one GST/HST return for a period in the year, covering all their businesses, worked out from
 * the bank's rows and, for a business counting revenue from invoices, its invoices (see hstRows), with each
 * business's share and the one on screen picked out. Shown with its key on the year and filing period, so
 * the period chosen starts over.
 */
export function HstReturnCard({
  registration,
  businesses,
  selectedId,
  year,
  hst,
  today,
  partialOwner = null,
}: {
  registration: HstRegistration;
  businesses: Business[];
  selectedId: string;
  year: string;
  hst: HstRows;
  today: string;
  /**
   * The owner's name when the user sees only some of the businesses the owner's registration covers (a member of
   * one of several, partialRegistration): the return then covers only these, and says so.
   */
  partialOwner?: string | null;
}) {
  const theme = useTheme();
  const periods = hstPeriods(registration, year);
  // The period under way this year, else the year's last.
  const current = periods.findIndex((p) => today >= p.from && today <= p.to);
  const [index, setIndex] = useState(current >= 0 ? current : periods.length - 1);
  const period = periods[Math.min(index, periods.length - 1)];
  const r = hstReturn(hst, registration, period, businesses);
  const quick = r.method === 'quick';
  const rate = QUICK_RATE_PERMILLE[registration.quickRate ?? 'services'] / 10;
  const purchases = r.fromReceipts + r.estimated;
  const receiptsOnly = registration.itcSource === 'receipts';
  const several = businesses.length > 1;
  // Where each business's HST collected comes from: its invoices' own tax, or estimated from its deposits.
  const fromInvoices = (b: Business) => revenueBasisIn(b, year) === 'invoices';
  const allInvoices = businesses.every(fromInvoices);
  const someInvoices = businesses.some(fromInvoices);
  const salesFrom = allInvoices ? 'From invoices' : someInvoices ? 'From invoices, or estimated from deposits (see each business)' : 'Estimated from deposits';

  const lines: { line: string; name: string; cents: number; note?: string }[] = [
    { line: '101', name: quick ? 'Sales and other revenue, with HST' : 'Sales and other revenue, without HST', cents: r.line101Cents },
    {
      line: '103',
      name: quick ? 'GST/HST to remit' : 'GST/HST collected',
      cents: r.line103Cents,
      note: quick
        ? `${rate}% of taxable sales with HST (${money(r.collectedCents)}), less the 1% credit (${money(r.quickCreditCents)}). ${salesFrom}`
        : allInvoices
          ? 'From invoices: the tax on each'
          : someInvoices
            ? 'From invoices, or 13/113 of taxable deposits (see each business)'
            : 'Estimated from deposits: 13/113 of taxable ones',
    },
    {
      line: '106',
      name: 'Input tax credits (ITCs)',
      cents: r.line106Cents,
      note: `${quick ? 'On capital purchases only' : 'Meals and entertainment at 50%'}. ${money(r.itcFromReceiptsCents)} from receipts${
        receiptsOnly ? ' (you claim only those)' : `, ${money(r.itcEstimatedCents)} estimated`
      }`,
    },
    { line: '109', name: 'Net tax', cents: r.line109Cents },
  ];

  return (
    <Card title={several ? 'GST/HST return, all businesses' : 'GST/HST return'}>
      {periods.length > 1 ? (
        <ChipGroup options={periods.map((p, i) => ({ value: i, label: p.label.slice(0, 2) }))} value={index} onChange={setIndex} />
      ) : null}
      <View style={{ gap: 2 }}>
        <ThemedText type="label">{r.line109Cents > 0 ? 'Net tax owing' : r.line109Cents < 0 ? 'Refund' : 'Nothing owing'}</ThemedText>
        <Money cents={Math.abs(r.line109Cents)} type="hero" style={r.line109Cents < 0 ? { color: theme.positive } : undefined} />
        <ThemedText type="small" themeColor="textSecondary">
          {formatDay(period.from)} – {formatDay(period.to)}, {year} · {quick ? `Quick Method, ${registration.quickRate === 'goods' ? 'goods for resale' : 'services'}` : 'Regular method'}
        </ThemedText>
      </View>

      {partialOwner ? (
        <ThemedText type="small">
          Covers only the businesses shared with you; {partialOwner}’s return also includes others. The Quick Method’s 1% credit and the
          $30,000 small-supplier test are approximate here.
        </ThemedText>
      ) : null}
      <View>
        {lines.map((l, i) => (
          <View key={l.line}>
            {i > 0 ? <Divider /> : null}
            <View style={styles.line}>
              <ThemedText type="small" themeColor="textSecondary" tabular style={{ width: 32 }}>
                {l.line}
              </ThemedText>
              <View style={{ flex: 1, minWidth: 0 }}>
                <ThemedText type={l.line === '109' ? 'smallBold' : 'small'}>{l.name}</ThemedText>
                {l.note ? <ThemedText type="caption">{l.note}</ThemedText> : null}
              </View>
              <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
                {money(l.cents)}
              </ThemedText>
            </View>
          </View>
        ))}
      </View>

      {several ? (
        <View style={{ gap: Spacing.one }}>
          <ThemedText type="smallBold">Each business’s share</ThemedText>
          {r.byBusiness.map((b) => {
            const share = businesses.find((x) => x.id === b.businessId);
            const name = share?.name ?? '';
            const selected = b.businessId === selectedId;
            return (
              <View
                key={b.businessId}
                accessibilityLabel={selected ? `${name}, this business` : name}
                style={[styles.share, selected && { backgroundColor: theme.backgroundSelected, borderColor: theme.borderStrong }]}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <ThemedText type={selected ? 'smallBold' : 'small'} numberOfLines={1}>
                    {name}
                    {selected ? ' · this business' : ''}
                  </ThemedText>
                  <ThemedText type="caption">
                    101 {money(b.line101Cents)} · 103 {money(b.line103Cents)} · 106 {money(b.line106Cents)}
                  </ThemedText>
                  <ThemedText type="caption">{share && fromInvoices(share) ? 'Collected: from invoices' : 'Collected: estimated from deposits'}</ThemedText>
                </View>
                <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
                  {money(b.line109Cents)}
                </ThemedText>
              </View>
            );
          })}
        </View>
      ) : null}

      {purchases ? (
        <ThemedText type="small">
          Tax on {purchases} taxable purchase{purchases === 1 ? '' : 's'}: {r.fromReceipts} from a receipt, {r.estimated} estimated at 13/113 of the amount.
          {r.estimated && receiptsOnly
            ? ` You claim ITCs only from receipts read, so the ${money(r.itcNotClaimedCents)} estimated isn’t claimed: read their receipts to claim it.`
            : r.estimated
              ? ' Attach receipts for the rest: a vendor outside Ontario or abroad may have charged less, or none. You can claim only from receipts in Settings.'
              : ''}
        </ThemedText>
      ) : null}
      {r.foreignSoftware ? (
        <ThemedText type="small">
          {r.foreignSoftware} purchase{r.foreignSoftware === 1 ? '' : 's'} of software billed from abroad (Adobe, Microsoft, OpenAI and the like) with no
          receipt {r.foreignSoftware === 1 ? 'has' : 'have'} no ITC: such vendors often charge no GST/HST, or HST you can’t claim. Check with your accountant.
        </ThemedText>
      ) : null}
      {r.unconfirmed.count ? (
        <ThemedText type="small" tabular>
          Deposits not matched to an invoice: {r.unconfirmed.count}, {money(r.unconfirmed.cents)}. {r.unconfirmed.count === 1 ? 'It isn’t' : 'They aren’t'} counted,
          as the invoice{r.unconfirmed.count === 1 ? ' it likely pays has' : 's they likely pay have'} the tax: confirm {r.unconfirmed.count === 1 ? 'it' : 'them'} on the
          Invoices screen.
        </ThemedText>
      ) : null}
      {r.creditNotes ? (
        <ThemedText type="small" tabular>
          {r.creditNotes} credit note{r.creditNotes === 1 ? '' : 's'} dated in this period take{r.creditNotes === 1 ? 's' : ''} {money(r.creditNotesLine103Cents)}
          {quick ? ` off line 103 (the ${rate}% remittance on ${r.creditNotes === 1 ? 'it' : 'them'} less the 1% credit, not ${r.creditNotes === 1 ? 'its' : 'their'} HST)` : ' of tax off line 103'}, and {r.creditNotes === 1 ? 'its' : 'their'} amount off line 101: in the period of {r.creditNotes === 1 ? 'its' : 'their'} own date, not{' '}
          {r.creditNotes === 1 ? 'its invoice’s' : 'their invoices’'}.
        </ThemedText>
      ) : null}
      {r.registeredFrom ? (
        <ThemedText type="small">Registered from {formatDay(r.registeredFrom)}: rows before then aren’t counted.</ThemedText>
      ) : null}
      {r.otherCurrencies.map((c) => (
        <ThemedText key={c.currency} type="small">
          {c.count} transaction{c.count === 1 ? '' : 's'} in {c.currency} accounts ({formatMoney(c.inCents, { currency: c.currency })} in,{' '}
          {formatMoney(c.outCents, { currency: c.currency })} out) aren’t counted: there’s no currency conversion yet.
        </ThemedText>
      ))}
      {r.otherCurrencyInvoices.map((c) => (
        <ThemedText key={`invoices-${c.currency}`} type="small">
          {c.count} invoice{c.count === 1 ? '' : 's'} in {c.currency} ({formatMoney(c.totalCents, { currency: c.currency })}) {c.count === 1 ? 'isn’t' : 'aren’t'}{' '}
          counted: there’s no currency conversion yet.
        </ThemedText>
      ))}
      {r.unfiledCount ? (
        <ThemedText type="small">
          {r.unfiledCount} transaction{r.unfiledCount === 1 ? '' : 's'} not filed on a T2125 line {r.unfiledCount === 1 ? 'isn’t' : 'aren’t'} counted: categorize{' '}
          {r.unfiledCount === 1 ? 'it' : 'them'} first.
        </ThemedText>
      ) : null}
      {quick && several ? (
        <ThemedText type="small">
          One Quick Method rate is used for all your businesses. If one sells services and another resells goods, the rate may differ, or the
          lower one may not apply: check with your accountant.
        </ThemedText>
      ) : null}
      <ThemedText type="caption">
        {allInvoices
          ? 'From invoices: the HST collected is the tax on each invoice, in the period of its date, and deposits paying them add nothing. '
          : someInvoices
            ? 'A business counting revenue from invoices collects the tax on each invoice, in the period of its date; for the others it’s an estimate, each taxable deposit taken to include 13% HST. '
            : 'An estimate, cash basis: each taxable deposit is taken to include 13% HST. You can count revenue from synced invoices instead in Settings. '}
        Your registration covers all your businesses, so this is one return.
        {quick ? ' The Quick Method rates are from the CRA’s tables and change with tax rates: check them each year.' : ''} Line numbers are the
        GST34 return’s; check them, and the tax treatment of each category (Settings), with your accountant before you file.
      </ThemedText>
    </Card>
  );
}

/** The small-supplier test while the user isn't registered: all their businesses' taxable sales together. */
export function SmallSupplierCard({ test }: { test: SmallSupplier }) {
  const theme = useTheme();
  const { highest, latest, status } = test;
  const color = { under: theme.good, approaching: theme.warning, over: theme.critical }[status];
  const span = (run: { from: string; to: string }) => `${quarterLabel(run.from)} to ${quarterLabel(run.to)}`;

  return (
    <Card title="GST/HST">
      <ThemedText type="small">You aren’t registered for GST/HST (Settings), so no HST is worked out.</ThemedText>
      <View style={{ gap: Spacing.one }}>
        <Badge
          status={status === 'over' ? 'critical' : status === 'approaching' ? 'warning' : 'good'}
          label={status === 'over' ? 'Past the small-supplier limit' : status === 'approaching' ? 'Approaching the small-supplier limit' : 'Small supplier'}
        />
        <Meter value={highest.cents} max={SMALL_SUPPLIER_LIMIT_CENTS} color={color} accessibilityLabel={`${money(highest.cents)} of ${money(SMALL_SUPPLIER_LIMIT_CENTS)}`} />
        <ThemedText type="small">
          {money(highest.cents)} of {money(SMALL_SUPPLIER_LIMIT_CENTS)} in taxable sales, {span(highest)}
          {highest.from !== latest.from ? ` (the four quarters with the most); ${money(latest.cents)} ${span(latest)}` : ''}.
        </ThemedText>
      </View>
      {status === 'over' ? (
        <ThemedText type="small" style={{ color: theme.criticalText }}>
          {test.quarterOver ? `Sales in ${quarterLabel(test.quarterOver)} alone passed $30,000. ` : ''}Past $30,000, you’re no longer a small
          supplier and have to register for GST/HST and charge it. The CRA sets when registration takes effect: check its rules, or ask your
          accountant, soon.
        </ThemedText>
      ) : status === 'approaching' ? (
        <ThemedText type="small">Over $25,000: once taxable sales pass $30,000 in four quarters in a row, or in one, you have to register.</ThemedText>
      ) : null}
      <ThemedText type="caption">
        All your businesses together, as the test counts a sole proprietor’s: sales on taxable and zero-rated categories in CAD accounts, without
        any HST charged. Exempt income, like interest, doesn’t count.
      </ThemedText>
    </Card>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 10 },
  share: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingHorizontal: Spacing.two,
    paddingVertical: 6,
    borderRadius: Radius.md,
    borderWidth: 1,
    borderColor: 'transparent',
  },
});
