import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, Divider, InlineError, Loading, Money, Skeleton, TextField } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { centsToInput, formatMoney, parseUserMoney } from '@/lib/money';
import { netNote, type OwnerMoney, type SafeToTakeOut } from '@/lib/owner-money';
import { MAX_BEFORE_APP_CENTS, type BusinessAccess } from '@/lib/types';

const money = (cents: number) => formatMoney(cents);

/**
 * The owner's money in the business: what they put in and took out in the year shown and all time (with what they
 * had put in and taken out before the app), and, for the owner only, what's safe to take out now. Put in and taken
 * out are the business's records, so every member sees them; what's safe to take out rests on the owner's own tax
 * set-aside and GST/HST registration, so only the owner does (`safe` undefined for anyone else). Only the owner
 * changes the amounts from before the app (`onSaveBefore` undefined for anyone else).
 */
export function OwnerMoneyCard({
  business,
  year,
  yearTotals,
  allTime,
  safe,
  several,
  businessName,
  savingsName,
  registered,
  onSaveBefore,
}: {
  business: BusinessAccess;
  year: string;
  /**
   * The year shown's money put in and taken out: its contributions and draws (BusinessSummary), with the business's
   * money that moved between them without a transfer (paidPersonally), which `paidPersonallyCents` and
   * `receivedPersonallyCents` give apart.
   */
  yearTotals: { contributionsCents: number; drawsCents: number; paidPersonallyCents: number; receivedPersonallyCents: number };
  /** All time; null while the whole history loads. */
  allTime: OwnerMoney | null;
  /** The owner's: null while loading; undefined for a member, who isn't shown it. */
  safe?: SafeToTakeOut | null;
  /** The owner has more than one business: what's safe to take out is for all of them together. */
  several: boolean;
  businessName: (id: string) => string;
  /** The tax savings account's name, when one is picked. */
  savingsName: string | null;
  /** The owner is registered for GST/HST: the HST line shows even at $0. */
  registered: boolean;
  onSaveBefore?: (amounts: { putInBeforeCents: number; takenOutBeforeCents: number }) => Promise<void>;
}) {
  const own = business.role === 'owner';
  const [editing, setEditing] = useState(false);
  const yearNet = yearTotals.contributionsCents - yearTotals.drawsCents;
  const before = allTime?.before;
  const hasBefore = !!before && (before.putInCents > 0 || before.takenOutCents > 0);
  const yours = own ? 'your' : 'their';
  const paidYear = yearTotals.paidPersonallyCents;
  const receivedYear = yearTotals.receivedPersonallyCents;

  return (
    <Card title={own ? 'Your money in the business' : `${business.ownerName}’s money in the business`}>
      <View accessibilityRole="summary">
        <View style={styles.row}>
          <View style={styles.label} />
          <ThemedText type="caption" style={styles.figure}>
            {year}
          </ThemedText>
          <ThemedText type="caption" style={styles.figure}>
            All time
          </ThemedText>
        </View>
        <Row label="Put in" year={yearTotals.contributionsCents} all={allTime?.putInCents} />
        <Divider />
        <Row label="Taken out" year={yearTotals.drawsCents} all={allTime?.takenOutCents} />
        <Divider />
        <Row label="Net put in" year={yearNet} all={allTime?.netCents} bold />
      </View>

      {allTime ? (
        <ThemedText type="small">{netNote(allTime.netCents, { own, ownerName: business.ownerName })}</ThemedText>
      ) : (
        <Loading label="Loading every year’s transactions">
          <Skeleton width="85%" height={12} />
        </Loading>
      )}
      {paidYear > 0 || receivedYear > 0 ? (
        <ThemedText type="small" tabular>
          {year} includes money moved without a transfer: {money(paidYear)} put in (business costs paid from {yours} own cards and accounts) and{' '}
          {money(receivedYear)} taken out (business money spent on {own ? 'you' : 'them'} or paid to {own ? 'you' : 'them'}).
        </ThemedText>
      ) : null}
      {allTime?.rows.otherCurrencies.map((c) => (
        <ThemedText key={c.currency} type="small">
          In {c.currency} accounts, {formatMoney(c.inCents, { currency: c.currency })} put in and {formatMoney(c.outCents, { currency: c.currency })} taken out
          aren’t counted above: there’s no currency conversion yet.
        </ThemedText>
      ))}

      {editing && onSaveBefore && allTime ? (
        <BeforeAppForm before={allTime.before} onSave={onSaveBefore} onClose={() => setEditing(false)} />
      ) : (
        <View style={styles.attention}>
          <ThemedText type="caption" style={{ flex: 1, minWidth: 180 }} tabular>
            {hasBefore
              ? `All time includes ${money(before.putInCents)} put in and ${money(before.takenOutCents)} taken out before ${own ? 'you' : 'they'} started using the app.`
              : `All time counts the transfers in the app${own ? '. Add what you put in or took out before you started using it.' : '.'}`}
          </ThemedText>
          {onSaveBefore && allTime ? (
            <Button size="sm" label={hasBefore ? 'Change' : 'Add amounts'} accessibilityLabel="Money put in or taken out before the app" onPress={() => setEditing(true)} />
          ) : null}
        </View>
      )}
      <ThemedText type="caption">
        Put in: money moved from {own ? 'your' : 'the owner’s'} own accounts to the business’s, and business costs paid from them. Taken out: draws, and
        business money paid into {own ? 'your' : 'the owner’s'} own accounts or spent on {own ? 'you' : 'them'}. Neither is income or an expense, and a draw is never taxed: a sole proprietor
        pays tax on the business’s net income, whether it’s taken out or left in.
      </ThemedText>

      {safe !== undefined ? (
        <>
          <Divider />
          <SafeSection safe={safe} several={several} businessName={businessName} savingsName={savingsName} registered={registered} />
        </>
      ) : null}
    </Card>
  );
}

/** A line of the table: the year shown, then all time (a placeholder while it loads). */
function Row({ label, year, all, bold }: { label: string; year: number; all: number | undefined; bold?: boolean }) {
  const type = bold ? 'smallBold' : 'small';
  return (
    <View style={styles.row}>
      <ThemedText type={type} style={styles.label}>
        {label}
      </ThemedText>
      <ThemedText type={type} tabular style={styles.figure}>
        {money(year)}
      </ThemedText>
      {all === undefined ? (
        <View style={[styles.figure, { alignItems: 'flex-end' }]}>
          <Skeleton width={72} height={14} />
        </View>
      ) : (
        <ThemedText type={type} tabular style={styles.figure}>
          {money(all)}
        </ThemedText>
      )}
    </View>
  );
}

/** The owner's amounts from before the app: whole dollars and cents, blank for none. */
function BeforeAppForm({
  before,
  onSave,
  onClose,
}: {
  before: OwnerMoney['before'];
  onSave: (amounts: { putInBeforeCents: number; takenOutBeforeCents: number }) => Promise<void>;
  onClose: () => void;
}) {
  const [putIn, setPutIn] = useState(before.putInCents ? centsToInput(before.putInCents) : '');
  const [takenOut, setTakenOut] = useState(before.takenOutCents ? centsToInput(before.takenOutCents) : '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save() {
    const parse = (text: string) => (text.trim() ? parseUserMoney(text) : 0);
    const putInBeforeCents = parse(putIn);
    const takenOutBeforeCents = parse(takenOut);
    if (putInBeforeCents == null || takenOutBeforeCents == null) return setError('Type each amount as a number, like 12500 or 12,500.00.');
    if (putInBeforeCents > MAX_BEFORE_APP_CENTS || takenOutBeforeCents > MAX_BEFORE_APP_CENTS) return setError(`Each amount can be at most ${money(MAX_BEFORE_APP_CENTS)}.`);
    setError(null);
    setSaving(true);
    try {
      await onSave({ putInBeforeCents, takenOutBeforeCents });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t save that.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={{ gap: Spacing.two }}>
      <View style={styles.fields}>
        <TextField label="Put in before the app" prefix="$" value={putIn} onChangeText={setPutIn} inputMode="decimal" placeholder="0.00" style={styles.field} />
        <TextField label="Taken out before the app" prefix="$" value={takenOut} onChangeText={setTakenOut} inputMode="decimal" placeholder="0.00" style={styles.field} />
      </View>
      <ThemedText type="caption">
        Only money that isn’t in the app’s transactions, from before your first import: a transfer the app has already would count twice.
      </ThemedText>
      <InlineError message={error} />
      <View style={styles.buttons}>
        <Button size="sm" variant="ghost" label="Cancel" onPress={onClose} disabled={saving} />
        <Button size="sm" variant="primary" label="Save" onPress={save} loading={saving} />
      </View>
    </View>
  );
}

/** What's safe to take out now, and how it's worked out: cash, less the GST/HST and the income tax set aside. */
function SafeSection({
  safe,
  several,
  businessName,
  savingsName,
  registered,
}: {
  safe: SafeToTakeOut | null;
  several: boolean;
  businessName: (id: string) => string;
  savingsName: string | null;
  registered: boolean;
}) {
  const title = several ? 'Safe to take out now, all your businesses' : 'Safe to take out now';
  if (!safe) {
    return (
      <Loading label="Working out what’s safe to take out">
        <View style={{ gap: Spacing.two }}>
          <Skeleton width={200} height={12} />
          <Skeleton width={160} height={36} />
          <Skeleton width="90%" height={12} />
          <Skeleton width="80%" height={12} />
        </View>
      </Loading>
    );
  }
  const lines: { key: string; label: string; cents: number; note?: string }[] = [
    {
      key: 'cash',
      label: several ? 'Cash in your businesses’ accounts' : 'Cash in the business’s accounts',
      cents: safe.cashCents,
      note: several ? safe.byBusiness.map((b) => `${businessName(b.businessId)} ${money(b.cents)}`).join(' · ') : undefined,
    },
    ...(registered || safe.hstCents ? [{ key: 'hst', label: 'GST/HST not yet due', cents: -safe.hstCents }] : []),
    { key: 'income', label: 'Income tax and CPP set aside', cents: -safe.incomeTaxCents },
    ...(safe.savedCents ? [{ key: 'saved', label: `Already in ${savingsName ?? 'your tax savings account'}`, cents: safe.savedCents }] : []),
  ];

  return (
    <View style={{ gap: Spacing.two }}>
      <View style={{ gap: 2 }}>
        <ThemedText type="label">{title}</ThemedText>
        <Money cents={safe.availableCents} type="hero" />
        {safe.shortCents ? (
          <View style={{ alignItems: 'flex-start', gap: 4 }}>
            <Badge status="warning" label={`Short by ${money(safe.shortCents)}`} />
            <ThemedText type="small">
              The cash doesn’t cover the tax set aside for {several ? 'your businesses' : 'the business'}: anything you take out now would leave less to pay the
              CRA with.
            </ThemedText>
          </View>
        ) : null}
      </View>
      <View>
        {lines.map((l, i) => (
          <View key={l.key}>
            {i > 0 ? <Divider /> : null}
            <View style={styles.line}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <ThemedText type="small">{l.label}</ThemedText>
                {l.note ? (
                  <ThemedText type="caption" tabular>
                    {l.note}
                  </ThemedText>
                ) : null}
              </View>
              <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
                {formatMoney(l.cents, { signed: l.key !== 'cash' })}
              </ThemedText>
            </View>
          </View>
        ))}
      </View>
      {safe.otherCurrencies.map((c) => (
        <ThemedText key={c.currency} type="small">
          {formatMoney(c.cents, { currency: c.currency })} in {c.count} {c.currency} account{c.count === 1 ? '' : 's'} isn’t counted: there’s no currency conversion
          yet.
        </ThemedText>
      ))}
      <ThemedText type="caption">
        As of today, from the balances on the Accounts tab: anything not imported yet isn’t in them. The tax is the Tax set-aside’s
        {several ? ', for all your businesses, as one return and one GST/HST registration cover them' : ''}: a rough reserve, not a tax calculation. Chequing,
        savings and cash count, less what credit cards owe; loans and investments don’t. Taking money out isn’t taxed itself.
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 8 },
  label: { flex: 1, minWidth: 0 },
  figure: { width: 108, textAlign: 'right' },
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 10 },
  attention: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  fields: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three },
  field: { flex: 1, minWidth: 180 },
  buttons: { flexDirection: 'row', justifyContent: 'flex-end', gap: Spacing.two },
});
