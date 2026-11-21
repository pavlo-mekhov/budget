import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { isLiability } from '@/components/finance';
import { HstReturnCard, SmallSupplierCard } from '@/components/hst';
import { InvoicesSummaryCard } from '@/components/invoices';
import { BusinessLoansCard } from '@/components/group-bank';
import { OwnerMoneyCard } from '@/components/owner-money';
import { TaxSetAsideCard, YearEndPackCard } from '@/components/tax';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, ChipGroup, Divider, EmptyState, Grid, InlineError, Loading, Money, Screen, SkeletonCard } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { updateBusiness } from '@/data/business-actions';
import {
  businessYearRange,
  planRange,
  useAllTransactions,
  useBalancesNow,
  useFinance,
  useInvoiceData,
  useReceiptLog,
  useReceiptTaxes,
  useTransactions,
  type InvoiceData,
} from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';
import { toBusinessCategories } from '@/lib/business';
import { summarizeBusiness } from '@/lib/business-summary';
import { hstRows, smallSupplier } from '@/lib/hst';
import { isMirror } from '@/lib/mirrors';
import { categoryWrites, expandSplits, rowIdOf } from '@/lib/splits';
import { formatDay, formatMonth, todayISO } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import { canEditAs, partialRegistration, READ_ONLY_NOTE, registrantBusinesses, rowEditable } from '@/lib/members';
import { ownerMoney, ownerMoneyAllTime, ownerOf, paidPersonally, safeToTakeOut } from '@/lib/owner-money';
import { invoiceBasisFrom, revenueBasisIn, revenueBasisOf } from '@/lib/revenue-basis';
import { taxReserve, taxReserveYears, taxYears } from '@/lib/tax-reserve';
import { MAX_DISMISSED_CAPITAL_CHECKS, type Transaction } from '@/lib/types';
import { yearEndCsv } from '@/lib/year-end';

/** No business counts revenue from invoices: nothing to wait for. */
const NO_INVOICES: InvoiceData = { invoices: [], payments: [], creditNotes: [], failed: false };

/**
 * A business's year on the lines of the CRA's T2125: revenue, expenses, net income, on the business's
 * revenue basis (cash, or its invoices: revenue-basis.ts). Only for someone who added a business in Settings.
 */
export default function BusinessScreen() {
  const theme = useTheme();
  const finance = useFinance();
  const { accountsById, ownAccounts, categories, categoriesOf, profile, store, businesses, roleOf } = finance;
  const [selected, setSelected] = useState<string | null>(null);
  const business = businesses.find((b) => b.id === selected) ?? businesses[0];
  // GST/HST registration is a person's, covering every business they own: for the user's own businesses theirs, for
  // one shared with them its owner's (copied onto the business). One return covers that owner's businesses, of those
  // the user can open.
  const own = !business || business.role === 'owner';
  const registration = (own ? profile?.hst : business.hst) ?? undefined;
  const registered = !!registration?.registered;
  const registrant = useMemo(() => (business ? registrantBusinesses(businesses, business) : businesses), [businesses, business]);
  // That person's category definitions (their T2125 lines, GST/HST treatments), as the return, the small-supplier test,
  // the set-aside and the year-end pack are theirs: the user's own (categoriesOf(null)), or the shared business's
  // owner's, in its space. Never `categories`, which takes one definition of a built-in business category from
  // whichever business holds it, another person's as likely as the owner's.
  const registrantCategories = useMemo(() => categoriesOf(business && !own ? business.id : null), [categoriesOf, own, business]);
  // The tax set-aside is the user's, on the businesses they own; an accountant changes nothing.
  const owned = useMemo(() => businesses.filter((b) => b.role === 'owner'), [businesses]);
  const canEdit = !business || canEditAs(business.role);
  const today = todayISO();
  const thisYear = today.slice(0, 4);
  const [year, setYear] = useState(thisYear);
  // The tax set-aside is as of today, whatever year is shown: these years' tax may still be due.
  const reserveYears = useMemo(() => taxYears(today), [today]);
  // The year shown, with a margin past Dec 31 (businessYearRange): a payment late in the year is matched only when
  // the deposit confirming it, which may be in January, is loaded, and a transfer linked across Jan 1 finds its
  // other side.
  const range = useMemo(() => businessYearRange(year), [year]);
  const transactions = useTransactions(range);
  const parts = useMemo(() => (transactions ? expandSplits(transactions) : null), [transactions]);
  // The stored rows the user may change (rowEditable): not one in another business's space that its owner filed to
  // this one, which a member of both sees here but only the owner may change. A part's by its row's (rowIdOf).
  const editableIds = useMemo(
    () => new Set((transactions ?? []).filter((t) => rowEditable(t, accountsById, roleOf)).map((t) => t.id)),
    [transactions, accountsById, roleOf]
  );
  const receipts = useReceiptTaxes(transactions);
  // The set-aside's years, apart: the same range whatever year is shown, and the Plan tab's, so the two share it.
  // It reaches a margin past the first of them (all of last year until its tax is due April 30) and this year.
  const reserveRange = useMemo(() => planRange(today, true), [today]);
  const reserveTransactions = useTransactions(reserveRange);
  const reserveParts = useMemo(() => (reserveTransactions ? expandSplits(reserveTransactions) : null), [reserveTransactions]);
  const reserveReceipts = useReceiptTaxes(reserveTransactions);
  // For the year-end pack's paper receipts; the pack doesn't wait for it.
  const receiptLog = useReceiptLog();
  const anyOnInvoices = businesses.some((b) => revenueBasisOf(b) === 'invoices');
  // Waited for only while a business counts revenue from invoices: the rest never need them.
  const invoiceData = useInvoiceData(anyOnInvoices);
  const invoiceSet = anyOnInvoices ? invoiceData : NO_INVOICES;
  const invoices = invoiceSet?.invoices ?? null;
  const payments = invoiceSet?.payments ?? NO_INVOICES.payments;
  const creditNotes = invoiceSet?.creditNotes ?? NO_INVOICES.creditNotes;
  const [refiling, setRefiling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dismissedCapital = profile?.dismissedCapitalChecks;
  // The last "Capital or expense?" answer, so it can be undone.
  const [capitalAnswer, setCapitalAnswer] = useState<{ id: string; description: string; to: 'capital' | 'expense'; categoryBefore: string | null } | null>(null);

  // While registered, every business's GST/HST from the day registration took effect: one return, and
  // taken out of each business's T2125 amounts.
  const hst = useMemo(
    () =>
      registered && parts && receipts && invoices
        ? hstRows(parts, registrantCategories, accountsById, registrant, registration, year, receipts, invoices, payments, creditNotes)
        : null,
    [registered, registration, parts, receipts, invoices, payments, creditNotes, registrantCategories, accountsById, registrant, year]
  );
  // Its own space's category definitions (shared businesses), then the personal ones.
  const businessCategories = useMemo(() => (business ? categoriesOf(business.id) : categories), [business, categoriesOf, categories]);
  const summary = useMemo(
    () =>
      business && parts && invoices && (!registered || hst)
        ? summarizeBusiness(parts, businessCategories, accountsById, businesses, business.id, year, {
            hst: hst ?? undefined,
            invoices,
            payments,
            creditNotes,
            dismissedCapitalChecks: dismissedCapital,
          })
        : null,
    [business, registered, parts, hst, invoices, payments, creditNotes, businessCategories, accountsById, businesses, year, dismissedCapital]
  );
  const supplier = useMemo(
    () =>
      !registered && parts && invoices
        ? smallSupplier(parts, registrantCategories, accountsById, registrant, registration, year, todayISO(), invoices, payments, creditNotes)
        : null,
    [registered, registration, parts, invoices, payments, creditNotes, registrantCategories, accountsById, registrant, year]
  );

  // The set-aside is the person's, across every business. The tax savings account picked in Settings
  // counts while it's still there and is an asset in CAD, as the amounts are; its balance is the one now
  // (the stored one until the transactions since have loaded). Only one of the user's own accounts (ownAccounts): one
  // picked before its business was handed on to someone else is that person's money now.
  const savingsId = profile?.taxSavingsAccountId;
  const savingsAccount = savingsId ? ownAccounts.find((a) => a.id === savingsId) : undefined;
  const savings = savingsAccount && savingsAccount.currency === 'CAD' && !isLiability(savingsAccount) ? savingsAccount : undefined;
  // What's safe to take out is the owner's, across the businesses they own (safeToTakeOut): their accounts' balances
  // now, with the tax savings account's, in one load. Only those accounts' balances: no other account's history, nor
  // statements.
  const ownedAccounts = useMemo(() => {
    const ids = new Set(owned.map((b) => b.id));
    return own ? ownAccounts.filter((a) => a.businessId != null && ids.has(a.businessId)) : [];
  }, [own, owned, ownAccounts]);
  const balanceIds = useMemo(() => [...(savings ? [savings.id] : []), ...ownedAccounts.map((a) => a.id)], [savings, ownedAccounts]);
  const balances = useBalancesNow(balanceIds);
  const savingsCents = savings ? (balances?.get(savings.id)?.cents ?? savings.balanceCents) : null;
  const percent = profile?.taxSetAsidePercent;
  const ownRegistration = profile?.hst;
  const reserve = useMemo(() => {
    // Only on the user's own businesses, with their own registration (the HST worked out above is theirs only then).
    if (!own || !owned.length || !reserveParts || !invoices || (ownRegistration?.registered && !reserveReceipts)) return null;
    const years = taxReserveYears({
      years: reserveYears,
      parts: reserveParts,
      categories: registrantCategories,
      accountsById,
      businesses: owned,
      registration: ownRegistration,
      receipts: reserveReceipts ?? new Map(),
      invoices,
      payments,
      creditNotes,
      known: hst ? { year, hst } : null,
    });
    return taxReserve({ years, registration: ownRegistration, businesses: owned, today, percent, savingsCents });
  }, [own, owned, reserveParts, invoices, payments, creditNotes, reserveReceipts, hst, ownRegistration, registrantCategories, accountsById, year, reserveYears, today, percent, savingsCents]);
  // The cash in the owner's businesses less the tax the set-aside keeps for them, once the balances have loaded.
  const safe = useMemo(() => {
    if (!reserve || !balances) return null;
    const now = new Map([...balances].flatMap(([id, b]) => (b ? [[id, b.cents] as const] : [])));
    return safeToTakeOut({ accounts: ownedAccounts, businessIds: owned.map((b) => b.id), now, reserve, savingsAccountId: savings?.id });
  }, [reserve, balances, ownedAccounts, owned, savings]);

  // Money put in and taken out, all time: the whole history, asked for after the year's ranges so they show first.
  const allTransactions = useAllTransactions(!!business);
  const allParts = useMemo(() => (allTransactions ? expandSplits(allTransactions) : null), [allTransactions]);
  const allTime = useMemo(
    () =>
      business && allParts && invoices
        ? ownerMoney(ownerMoneyAllTime(allParts, businessCategories, accountsById, businesses, business.id, ownerOf(business), { invoices, payments }), business)
        : null,
    [business, allParts, invoices, payments, businessCategories, accountsById, businesses]
  );
  // The year's business costs paid with the owner's own money, and its money paid to them: put in and taken out.
  const yearPersonal = useMemo(
    () => (business && parts ? paidPersonally(parts, businessCategories, accountsById, businesses, business.id, ownerOf(business), year) : null),
    [business, parts, businessCategories, accountsById, businesses, year]
  );
  const buildPack =
    parts && receipts && invoices
      ? () =>
          yearEndCsv({
            year,
            today,
            // The owner's pack: their name, their businesses the user can open; the receipt log is the user's own, so
            // only in a pack of their own businesses.
            name: own ? profile?.displayName : business?.ownerName,
            businesses: registrant,
            parts,
            categories: registrantCategories,
            accountsById,
            registration,
            receipts,
            invoices,
            payments,
            creditNotes,
            receiptLog: own && receiptLog.entries ? { entries: receiptLog.entries, categories: receiptLog.categories } : undefined,
            dismissedCapitalChecks: dismissedCapital,
            owners: new Map(registrant.map((b) => [b.id, ownerOf(b)])),
          })
      : null;

  if (!business) {
    return (
      <Screen title="Business">
        <Card>
          <EmptyState
            icon="business"
            title="No business yet"
            body="If you’re a sole proprietor, add your business in Settings, then mark its accounts as the business’s. Its money is then kept apart and filed on the lines of the T2125."
            action={<Button label="Open Settings" variant="primary" onPress={() => router.navigate('/settings')} />}
          />
        </Card>
      </Screen>
    );
  }

  // A split row's parts are re-filed inside its splits. Not a mirror: the business's copy of someone's own row, which
  // only they re-file. Nor one only its owner may change (editableIds).
  const refilable = summary ? summary.onPersonalCategories.filter((t) => !isMirror(t) && editableIds.has(rowIdOf(t.id))) : [];

  async function refile() {
    if (!summary || !transactions) return;
    setRefiling(true);
    setError(null);
    try {
      // On the business's own categories (its owner's), not another person's with the same purpose.
      const mapped = toBusinessCategories(refilable, businessCategories);
      await store.updateTransactions(categoryWrites(mapped, transactions));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t re-file them.');
    } finally {
      setRefiling(false);
    }
  }

  // Where "It's capital" files a purchase: the built-in equipment category, else any business capital one, of the
  // business's own categories (its owner's).
  const capitalCategory =
    businessCategories.find((c) => c.id === 'biz-equipment' && c.group === 'business' && c.t2125?.kind === 'capital') ??
    businessCategories.find((c) => c.group === 'business' && c.t2125?.kind === 'capital');

  /** Capital or expense? "It's capital" moves the row (or part) to the capital category; "It's an expense" stops asking. */
  function answerCapital(t: Transaction, to: 'capital' | 'expense') {
    if (!transactions) return;
    setError(null);
    const write =
      to === 'capital'
        ? capitalCategory && Promise.all(categoryWrites([{ id: t.id, categoryId: capitalCategory.id }], transactions).map((w) => store.updateTransaction(w.id, w.patch)))
        : store.updateProfile({ dismissedCapitalChecks: [...new Set([...(dismissedCapital ?? []), rowIdOf(t.id)])].slice(-MAX_DISMISSED_CAPITAL_CHECKS) });
    if (!write) return;
    setCapitalAnswer({ id: t.id, description: t.description, to, categoryBefore: t.categoryId });
    write.catch((e) => setError(e instanceof Error ? e.message : 'Couldn’t save that.'));
  }

  /** Take back the last answer: the row goes back to its category, or is asked about again. */
  function undoCapital() {
    if (!capitalAnswer || !transactions) return;
    const { id, to, categoryBefore } = capitalAnswer;
    setCapitalAnswer(null);
    const write =
      to === 'capital'
        ? Promise.all(categoryWrites([{ id, categoryId: categoryBefore }], transactions).map((w) => store.updateTransaction(w.id, w.patch)))
        : store.updateProfile({ dismissedCapitalChecks: (dismissedCapital ?? []).filter((x) => x !== rowIdOf(id)) });
    write.catch((e) => setError(e instanceof Error ? e.message : 'Couldn’t undo that.'));
  }

  const money = (cents: number) => formatMoney(cents);
  // The year shown is on the 'invoices' basis only from the year the business switched.
  const basisFrom = invoiceBasisFrom(business);
  const onInvoices = revenueBasisIn(business, year) === 'invoices';
  const switchYear = basisFrom?.slice(0, 4);

  return (
    <Screen title="Business" subtitle={`${business.name} · ${onInvoices ? 'revenue from invoices' : 'cash basis'}${registered ? ' · GST/HST registered' : ''}`}>
      {businesses.length > 1 ? (
        <ChipGroup options={businesses.map((b) => ({ value: b.id, label: b.shared ? `${b.name} · ${b.ownerName}` : b.name }))} value={business.id} onChange={setSelected} />
      ) : null}
      <View style={styles.year}>
        <Button icon="chevronLeft" size="sm" onPress={() => setYear(String(Number(year) - 1))} accessibilityLabel="Previous year" />
        <ThemedText type="heading" accessibilityLiveRegion="polite">
          {year}
        </ThemedText>
        <Button icon="chevronRight" size="sm" onPress={() => setYear(String(Number(year) + 1))} disabled={year >= thisYear} accessibilityLabel="Next year" />
      </View>
      <InlineError message={invoiceSet?.failed ? 'Invoices couldn’t be loaded; revenue from invoices may be missing.' : null} />

      {!summary ? (
        // The three figures, then the expenses by line.
        <Loading label="Loading the year" style={{ gap: Spacing.three }}>
          <Grid columns={3} minItemWidth={260}>
            <SkeletonCard lines={0} />
            <SkeletonCard lines={1} />
            <SkeletonCard lines={0} />
          </Grid>
          <SkeletonCard lines={7} hero={false} />
        </Loading>
      ) : (
        <>
          {/* Wide enough for "$123,456.78" at hero size, so a number never wraps mid-way: one column on a phone. */}
          <Grid columns={3} minItemWidth={260}>
            <Card>
              <ThemedText type="label">Revenue</ThemedText>
              <Money cents={summary.revenueCents} type="hero" />
            </Card>
            <Card>
              <ThemedText type="label">Expenses</ThemedText>
              <Money cents={summary.deductibleCents} type="hero" />
              {summary.deductibleCents !== summary.expensesCents ? (
                <ThemedText type="caption">{money(summary.expensesCents)} paid; meals count at 50%</ThemedText>
              ) : null}
            </Card>
            <Card>
              <ThemedText type="label">Net income</ThemedText>
              <ThemedText type="hero" tabular style={summary.netIncomeCents < 0 ? { color: theme.criticalText } : undefined}>
                {money(summary.netIncomeCents)}
              </ThemedText>
            </Card>
          </Grid>
          <ThemedText type="small" themeColor="textSecondary">
            {onInvoices
              ? `Revenue from invoices: each counts on its date${summary.invoices ? ` (${summary.invoices.list.length} in ${year})` : ''}${
                  summary.invoices?.credits.list.length
                    ? `, and each credit note comes off on its own date (${summary.invoices.credits.list.length} in ${year}, ${money(summary.invoices.credits.revenueCents)} off revenue)`
                    : ''
                }, and deposits matched to them aren’t counted again${year === switchYear ? ` (one paying an invoice dated before ${year} still counts, as ${Number(year) - 1} was on the cash basis)` : ''}. Expenses and other income count on the day the money moved.`
              : `Cash basis: money counted on the day it moved${switchYear ? ` (revenue counts from invoices from ${switchYear} on)` : ''}.`}{' '}
            {registered
              ? `Amounts leave out the GST/HST collected and the ITCs claimed${registration?.registeredFrom ? ` from ${formatDay(registration.registeredFrom)}, ${registration.registeredFrom.slice(0, 4)}` : ''}${registration?.method === 'quick' ? ' (Quick Method: sales count with their HST, less what’s remitted)' : ''}.`
              : 'Amounts include any GST/HST paid.'}{' '}
            Check the T2125 lines with your accountant before you file.
          </ThemedText>

          {summary.uncategorized.count ||
          summary.noLine.count ||
          summary.onPersonalCategories.length ||
          summary.otherCurrencies.length ||
          summary.unmatchedSales.count ||
          summary.unconfirmed.count ||
          summary.salesRefunds.count ||
          summary.capitalChecks.length ||
          capitalAnswer ||
          summary.invoices?.otherCurrencies.length ? (
            <Card title="Needs your attention">
              {summary.unconfirmed.count ? (
                <View style={styles.attention}>
                  <View style={{ flex: 1, minWidth: 200, gap: 2 }}>
                    <ThemedText type="smallBold" tabular>
                      Deposits not matched to an invoice: {summary.unconfirmed.count}, {money(summary.unconfirmed.cents)}
                    </ThemedText>
                    <ThemedText type="small">
                      {summary.unconfirmed.count === 1 ? 'It may pay an invoice, so it isn’t' : 'They may pay invoices, so they aren’t'} counted as revenue
                      {registered ? ' or GST/HST collected' : ''}: the invoice{summary.unconfirmed.count === 1 ? ' is' : 's are'}. Confirm{' '}
                      {summary.unconfirmed.count === 1 ? 'it' : 'them'} on the Invoices screen; one that isn’t an invoice payment then counts as a sale.
                    </ThemedText>
                  </View>
                  <Button size="sm" variant="primary" label="Confirm them" onPress={() => router.navigate({ pathname: '/invoices', params: { b: business.id } })} />
                </View>
              ) : null}
              {summary.unmatchedSales.count ? (
                <View style={styles.attention}>
                  <ThemedText type="small" style={{ flex: 1, minWidth: 200 }}>
                    {summary.unmatchedSales.count} other deposit{summary.unmatchedSales.count === 1 ? '' : 's'} on Sales (line 8000),{' '}
                    {money(summary.unmatchedSales.cents)} in all, {summary.unmatchedSales.count === 1 ? 'fits' : 'fit'} no open invoice, so{' '}
                    {summary.unmatchedSales.count === 1 ? 'it counts' : 'they count'} as sales not invoiced. If one is a payment on an
                    invoice{year === switchYear ? ` dated ${year}` : ' (this year’s or last year’s)'}, such as part of one, record it in your invoicing
                    platform and match it on the Invoices screen so it isn’t counted twice
                    {year === switchYear ? '; one paying an invoice from before then rightly counts, as that year was on the cash basis' : ''}.
                  </ThemedText>
                  <Button size="sm" label="Open invoices" onPress={() => router.navigate({ pathname: '/invoices', params: { b: business.id } })} />
                </View>
              ) : null}
              {summary.salesRefunds.count ? (
                <ThemedText type="small" tabular>
                  Money out on Sales: {summary.salesRefunds.count}, {money(summary.salesRefunds.cents)}. {summary.salesRefunds.count === 1 ? 'It comes' : 'They come'} off
                  revenue as {summary.salesRefunds.count === 1 ? 'it goes' : 'they go'} out. If one is money back for a credit note, the credit note has already taken it
                  off, so it’s counted twice: check with your accountant how to file it.
                </ThemedText>
              ) : null}
              {summary.capitalChecks.length ? (
                <View style={{ gap: Spacing.two }}>
                  <ThemedText type="small">
                    Capital or expense? {summary.capitalChecks.length === 1 ? 'This purchase is' : 'These purchases are'} counted as{' '}
                    {summary.capitalChecks.length === 1 ? 'an expense' : 'expenses'}. Something that lasts more than a year, like a computer or furniture,
                    is capital: claimed as CCA over the years, not deducted at once. Check with your accountant if you’re not sure.
                  </ThemedText>
                  {summary.capitalChecks.map((t) => (
                    <View key={t.id} style={styles.attention}>
                      <View style={{ flex: 1, minWidth: 180 }}>
                        <ThemedText type="small" numberOfLines={1}>
                          {t.description}
                        </ThemedText>
                        <ThemedText type="caption" tabular>
                          {formatDay(t.date)} · {money(-t.amountCents)} · {categories.find((c) => c.id === t.categoryId)?.name ?? ''}
                        </ThemedText>
                      </View>
                      {/* Moving it is the owner's or a bookkeeper's; "It's an expense" is the user's own note, in their profile. */}
                      {capitalCategory && canEdit && editableIds.has(rowIdOf(t.id)) ? (
                        <Button size="sm" label="It’s capital" accessibilityLabel={`${t.description}: it’s capital`} onPress={() => answerCapital(t, 'capital')} />
                      ) : null}
                      <Button size="sm" variant="ghost" label="It’s an expense" accessibilityLabel={`${t.description}: it’s an expense`} onPress={() => answerCapital(t, 'expense')} />
                    </View>
                  ))}
                </View>
              ) : null}
              {capitalAnswer ? (
                <View style={styles.attention} accessibilityLiveRegion="polite">
                  <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1, minWidth: 180 }} numberOfLines={2}>
                    {capitalAnswer.description}: {capitalAnswer.to === 'capital' ? `moved to ${capitalCategory?.name ?? 'capital'}` : 'kept as an expense'}.
                  </ThemedText>
                  <Button size="sm" variant="ghost" icon="undo" label="Undo" onPress={undoCapital} />
                </View>
              ) : null}
              {summary.invoices?.otherCurrencies.map((c) => (
                <ThemedText key={`invoices-${c.currency}`} type="small">
                  {c.count} invoice{c.count === 1 ? '' : 's'} in {c.currency} ({formatMoney(c.totalCents, { currency: c.currency })}){' '}
                  {c.count === 1 ? 'isn’t' : 'aren’t'} counted above: there’s no currency conversion yet.
                </ThemedText>
              ))}
              {summary.otherCurrencies.map((c) => (
                <ThemedText key={c.currency} type="small">
                  {c.count} transaction{c.count === 1 ? '' : 's'} in {c.currency} accounts ({formatMoney(c.inCents, { currency: c.currency })} in,{' '}
                  {formatMoney(c.outCents, { currency: c.currency })} out) aren’t counted above: there’s no currency conversion yet.
                </ThemedText>
              ))}
              {summary.uncategorized.count ? (
                <View style={styles.attention}>
                  <ThemedText type="small" style={{ flex: 1 }}>
                    {summary.uncategorized.count} transaction{summary.uncategorized.count === 1 ? '' : 's'} with no category ({money(summary.uncategorized.inCents)}{' '}
                    in, {money(summary.uncategorized.outCents)} out) aren’t counted above
                    {summary.uncategorized.months.length > 1 ? `, from ${formatMonth(summary.uncategorized.months[0])} on` : ''}.
                  </ThemedText>
                  {canEdit ? (
                    <Button
                      size="sm"
                      label={`Categorize ${formatMonth(summary.uncategorized.months[0], 'short')}`}
                      onPress={() => router.navigate({ pathname: '/transactions', params: { filter: 'uncategorized', month: summary.uncategorized.months[0] } })}
                    />
                  ) : null}
                </View>
              ) : null}
              {summary.noLine.count ? (
                <View style={styles.attention}>
                  <ThemedText type="small" style={{ flex: 1 }}>
                    {summary.noLine.count} transaction{summary.noLine.count === 1 ? '' : 's'} on {summary.noLine.names.join(', ')} ({money(summary.noLine.inCents)}{' '}
                    in, {money(summary.noLine.outCents)} out) aren’t counted above: a business category needs its T2125 line. Edit the category in
                    Settings to pick one{own ? '' : ` (${business.ownerName}, its owner, defines its categories)`}.
                  </ThemedText>
                  {own ? <Button size="sm" label="Open Settings" onPress={() => router.navigate('/settings')} /> : null}
                </View>
              ) : null}
              {summary.onPersonalCategories.length ? (
                <View style={styles.attention}>
                  <ThemedText type="small" style={{ flex: 1 }}>
                    {summary.onPersonalCategories.length} of the business’s transaction{summary.onPersonalCategories.length === 1 ? ' is' : 's are'} on personal
                    categories, from before its account was the business’s. Re-filing moves them to the matching T2125 line, or leaves them to
                    categorize.
                  </ThemedText>
                  {canEdit && refilable.length ? <Button size="sm" variant="primary" label="Re-file" loading={refiling} onPress={refile} /> : null}
                </View>
              ) : null}
              {!canEdit ? (
                <ThemedText type="caption">{READ_ONLY_NOTE}</ThemedText>
              ) : null}
              <InlineError message={error} />
            </Card>
          ) : null}

          <InvoicesSummaryCard business={business} year={year} invoicePayments={summary.invoicePayments} />

          <Card title="T2125 lines" padded={false}>
            {summary.lines.length === 0 ? (
              <ThemedText themeColor="textSecondary" style={{ padding: Spacing.three }}>
                Nothing filed for {year} yet.
              </ThemedText>
            ) : (
              summary.lines.map((l, i) => (
                <View key={l.line}>
                  {i > 0 ? <Divider /> : null}
                  <View style={styles.line}>
                    <ThemedText type="small" themeColor="textSecondary" tabular style={{ width: 40 }}>
                      {l.line}
                    </ThemedText>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <ThemedText type="small" numberOfLines={2}>
                        {l.names.join(', ')}
                      </ThemedText>
                      <ThemedText type="caption">
                        {l.kind === 'income' ? 'Income' : l.kind === 'capital' ? 'Capital cost: claimed as CCA, not deducted' : 'Expense'} · {l.count}{' '}
                        transaction{l.count === 1 ? '' : 's'}
                        {l.deductibleCents !== l.amountCents ? ` · ${money(l.amountCents)} paid` : ''}
                      </ThemedText>
                    </View>
                    <ThemedText type="small" tabular style={[{ fontWeight: 600 }, l.kind === 'income' && { color: theme.positive }]}>
                      {money(l.deductibleCents)}
                    </ThemedText>
                  </View>
                </View>
              ))
            )}
          </Card>

          {hst && registration ? (
            <HstReturnCard
              key={`${year}|${registration.period ?? 'annual'}`}
              registration={registration}
              businesses={registrant}
              selectedId={business.id}
              year={year}
              hst={hst}
              today={todayISO()}
              partialOwner={partialRegistration(business, registrant.length)}
            />
          ) : null}
          {supplier ? <SmallSupplierCard test={supplier} /> : null}
          {reserve ? (
            <TaxSetAsideCard
              reserve={reserve}
              today={today}
              several={owned.length > 1}
              savingsName={savings?.name ?? null}
            />
          ) : null}

          <OwnerMoneyCard
            business={business}
            year={year}
            yearTotals={{
              contributionsCents: summary.contributionsCents + (yearPersonal?.paidCents ?? 0),
              drawsCents: summary.drawsCents + (yearPersonal?.receivedCents ?? 0),
              paidPersonallyCents: yearPersonal?.paidCents ?? 0,
              receivedPersonallyCents: yearPersonal?.receivedCents ?? 0,
            }}
            allTime={allTime}
            safe={own ? safe : undefined}
            several={owned.length > 1}
            businessName={(id) => businesses.find((b) => b.id === id)?.name ?? 'Business'}
            savingsName={savings?.name ?? null}
            registered={!!ownRegistration?.registered}
            onSaveBefore={own ? (amounts) => updateBusiness(finance, business.id, amounts) : undefined}
          />

          {own ? <BusinessLoansCard businessId={business.id} /> : null}

          {summary.months.length ? (
            <Card title="By month" padded={false}>
              {summary.months.map((m, i) => (
                <View key={m.month}>
                  {i > 0 ? <Divider /> : null}
                  <View style={styles.line}>
                    <ThemedText type="small" style={{ flex: 1 }}>
                      {formatMonth(m.month)}
                    </ThemedText>
                    <ThemedText type="small" tabular style={{ color: theme.positive }}>
                      {money(m.revenueCents)}
                    </ThemedText>
                    <ThemedText type="small" tabular themeColor="textSecondary">
                      −{money(m.deductibleCents)}
                    </ThemedText>
                    <ThemedText type="small" tabular style={{ fontWeight: 600, minWidth: 88, textAlign: 'right' }}>
                      {money(m.revenueCents - m.deductibleCents)}
                    </ThemedText>
                  </View>
                </View>
              ))}
            </Card>
          ) : null}

          <YearEndPackCard year={year} today={today} quarterly={registered && registration?.period === 'quarterly'} build={buildPack} />
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  year: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  attention: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: 10 },
});
