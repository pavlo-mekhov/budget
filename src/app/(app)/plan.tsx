import { router } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { ForecastChart } from '@/components/forecast-chart';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, ChipGroup, Divider, EmptyState, Grid, InlineError, Loading, Screen, Skeleton, SkeletonCard, StatusIcon } from '@/components/ui';
import { Radius, Spacing } from '@/constants/theme';
import { useFinance, usePlan } from '@/data/finance';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { formatDay, monthKey, todayISO } from '@/lib/dates';
import { FORECAST_HORIZONS, MIN_EVERYDAY_DAYS, type Forecast, type ForecastEvent } from '@/lib/forecast';
import { formatMoney } from '@/lib/money';
import {
  isCounted,
  LOOKS_CANCELLED_DAYS,
  UNLINKED_TRANSFER_DAYS,
  withDismissed,
  type RecurringItem,
  type RecurringTotals,
  type UnlinkedTransfers,
} from '@/lib/subscriptions';

type Horizon = (typeof FORECAST_HORIZONS)[number];

const money = (cents: number) => formatMoney(cents);
/** Signed with a true minus, as the Overview shows money out. */
const signed = (cents: number) => `${cents < 0 ? '−' : cents > 0 ? '+' : ''}${formatMoney(Math.abs(cents))}`;
/** A balance: no plus sign, and the same minus. */
const balance = (cents: number) => (cents < 0 ? signed(cents) : money(cents));

/** The forecast with its chart, and the lists beside it, while the plan is worked out. */
function PlanSkeleton({ wide }: { wide: boolean }) {
  const theme = useTheme();
  const forecast = (
    <View style={[styles.skeletonCard, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <Skeleton width={140} height={12} />
      <Skeleton width={200} height={36} />
      <Skeleton height={160} />
      <Skeleton width="70%" height={12} />
      <Skeleton width="55%" height={12} />
    </View>
  );
  const lists = (
    <View style={styles.column}>
      <SkeletonCard lines={6} hero={false} />
      <SkeletonCard lines={3} hero={false} />
    </View>
  );
  return (
    <Loading label="Working out the plan" style={wide ? styles.wideRow : styles.column}>
      {wide ? (
        <>
          <View style={{ flex: 3, minWidth: 0 }}>{forecast}</View>
          <View style={{ flex: 2, minWidth: 0 }}>{lists}</View>
        </>
      ) : (
        <>
          {forecast}
          {lists}
        </>
      )}
    </Loading>
  );
}

/**
 * Looking ahead: a cash-flow forecast for the next 30, 60 or 90 days from today's balances, and the monthly
 * charges and deposits it's built from, with what they cost a month and a year. Everything here is worked
 * out from patterns in the transactions (see forecast.ts for what it leaves out), so it's shown as an
 * estimate.
 */
export default function PlanScreen() {
  const { accounts, profile, store, businesses } = useFinance();
  const { isWide } = useBreakpoint();
  const [horizon, setHorizon] = useState<Horizon>(30);
  const [withEveryday, setWithEveryday] = useState(true);
  const plan = usePlan(horizon, withEveryday);
  const [error, setError] = useState<string | null>(null);

  if (accounts.length === 0) {
    return (
      <Screen title="Plan">
        <Card>
          <EmptyState
            icon="accounts"
            title="Start with one account"
            body="Add your chequing account and import a few months of transactions. The forecast is worked out from them."
            action={<Button variant="primary" icon="add" label="Add an account" onPress={() => router.navigate('/accounts')} />}
          />
        </Card>
      </Screen>
    );
  }

  const ownerName = (owner: string | null) => (owner === null ? 'Personal' : (businesses.find((b) => b.id === owner)?.name ?? 'Business'));
  function dismiss(key: string, dismissed: boolean) {
    setError(null);
    // A list of merchant keys on the profile, written whole (as notTransferWith is on a transaction).
    store
      .updateProfile({ dismissedRecurring: withDismissed(profile?.dismissedRecurring, key, dismissed) })
      .catch((e) => setError(e instanceof Error ? e.message : 'Couldn’t save that.'));
  }

  const controls = (
    <View style={styles.controls}>
      <ChipGroup
        label="Look ahead"
        options={FORECAST_HORIZONS.map((d) => ({ value: d, label: `${d} days` }))}
        value={horizon}
        onChange={(d) => setHorizon(d)}
      />
      <ChipGroup
        label="Everyday spending"
        multiple
        options={[{ value: 'everyday', label: 'Include an average a day' }]}
        value={withEveryday ? ['everyday'] : []}
        onChange={() => setWithEveryday((on) => !on)}
      />
    </View>
  );

  if (!plan) {
    return (
      <Screen title="Plan" subtitle="Estimates from patterns in your transactions">
        {controls}
        <PlanSkeleton wide={isWide} />
      </Screen>
    );
  }

  const accountName = (id: string) => accounts.find((a) => a.id === id)?.name ?? 'Account';
  const several = businesses.length > 0;
  const left = (
    <View style={styles.column}>
      <ForecastCard
        forecast={plan.forecast}
        horizon={horizon}
        start={plan.start.accounts.map((a) => ({ name: accountName(a.id), cents: a.cents }))}
        savingsName={plan.savingsAccount?.name ?? null}
        everyday={withEveryday ? plan.everyday : undefined}
      />
      <EventsCard events={plan.forecast.events} savingsName={plan.savingsAccount?.name ?? null} />
    </View>
  );
  const right = (
    <View style={styles.column}>
      <RecurringCard
        title="Subscriptions and bills"
        items={plan.charges}
        totals={plan.totals}
        several={several}
        ownerName={ownerName}
        onDismiss={dismiss}
        note={`Found from charges that repeat monthly, on about the same day, for two months or more, and monthly transfers to a loan, TFSA, RRSP or other account the forecast doesn’t count. Yearly and weekly ones aren’t found yet. Amounts are what was charged, not quoted prices. “Looks cancelled”: nothing charged for over ${LOOKS_CANCELLED_DAYS} days after it was expected, in the transactions imported so far. “Not recurring” leaves a merchant out of the totals and the forecast.`}
      />
      <RecurringCard
        title="Money in monthly"
        items={plan.income}
        several={several}
        ownerName={ownerName}
        onDismiss={dismiss}
        note="Deposits that come once a month, on about the same day: pay, or a client who pays monthly. Pay every two weeks isn’t found yet, so it’s not in the forecast; neither is income that comes irregularly."
      />
    </View>
  );

  return (
    <Screen title="Plan" subtitle="Estimates from patterns in your transactions">
      {controls}
      <InlineError message={error} />
      <UnlinkedCard unlinked={plan.unlinked} />
      {isWide ? (
        <View style={styles.wideRow}>
          <View style={{ flex: 3, minWidth: 0 }}>{left}</View>
          <View style={{ flex: 2, minWidth: 0 }}>{right}</View>
        </View>
      ) : (
        <View style={styles.column}>
          {left}
          {right}
        </View>
      )}
    </Screen>
  );
}

/**
 * The recent transfers the forecast leaves out for having no other side (unlinkedTransfers), and where to link
 * them. The Transactions tab reviews them a month at a time, so the link opens the latest one's month. Only a
 * suggested pair (equal and opposite amounts) can be linked there: a row filed as a transfer isn't listed as
 * one-sided (that's for rows that look like transfers but aren't filed as one), and there's no linking by hand,
 * so one to an account not tracked here has to be re-filed instead.
 */
function UnlinkedCard({ unlinked }: { unlinked: UnlinkedTransfers }) {
  const { count, outCents, inCents, latestDate } = unlinked;
  if (!count || !latestDate) return null;
  const one = count === 1;
  const amounts = [outCents ? `${money(outCents)} out` : '', inCents ? `${money(inCents)} in` : ''].filter(Boolean).join(', ');
  return (
    <Card>
      <View style={styles.note}>
        <StatusIcon status="info" />
        <View style={{ flex: 1, minWidth: 0, gap: Spacing.two }}>
          <ThemedText type="small">
            {count} transfer{one ? '' : 's'} in the last {UNLINKED_TRANSFER_DAYS} days ({amounts}) {one ? 'isn’t' : 'aren’t'} linked to {one ? 'its' : 'their'}{' '}
            other account, so the forecast leaves {one ? 'it' : 'them'} out: even a monthly one, like a loan payment, isn’t expected.
          </ThemedText>
          <ThemedText type="caption">
            “Transfers to review” on the Transactions tab suggests, month by month, the ones whose other side is imported with the same amount:
            link them there. A card payment to a card tracked here changes nothing either way. One to an account you don’t track (a loan, a
            TFSA) can’t be linked or marked yet: file it in a category that isn’t a transfer, like Rent / mortgage or TFSA, and the forecast
            counts it.
          </ThemedText>
          <Button
            size="sm"
            label="Review transfers"
            icon="transactions"
            onPress={() => router.navigate({ pathname: '/transactions', params: { month: monthKey(latestDate) } })}
            style={{ alignSelf: 'flex-start' }}
          />
        </View>
      </View>
    </Card>
  );
}

/** A row of the forecast's sums: a balance (`isBalance`) as it is, money in or out signed. */
function Line({ label, cents, bold, caption, isBalance }: { label: string; cents: number; bold?: boolean; caption?: string; isBalance?: boolean }) {
  return (
    <View style={styles.line}>
      <View style={{ flexShrink: 1 }}>
        <ThemedText type={bold ? 'smallBold' : 'small'} themeColor={bold ? 'text' : 'textSecondary'}>
          {label}
        </ThemedText>
        {caption ? <ThemedText type="caption">{caption}</ThemedText> : null}
      </View>
      <ThemedText type="smallBold" tabular style={{ flexShrink: 0 }}>
        {isBalance ? balance(cents) : signed(cents)}
      </ThemedText>
    </View>
  );
}

function ForecastCard({
  forecast,
  horizon,
  start,
  savingsName,
  everyday,
}: {
  forecast: Forecast;
  horizon: Horizon;
  start: { name: string; cents: number }[];
  savingsName: string | null;
  /** Undefined when it's turned off; null when there isn't enough history for it. */
  everyday: { perDayCents: number; days: number } | null | undefined;
}) {
  const theme = useTheme();
  const { days, lowest, events } = forecast;
  const today = days[0];
  const end = days[days.length - 1];
  const sum = (kind: ForecastEvent['kind']) => events.filter((e) => e.kind === kind).reduce((s, e) => s + e.cents, 0);
  const tax = sum('tax');

  return (
    <Card title={`Next ${horizon} days`}>
      <View style={{ gap: 2 }}>
        <ThemedText type="label">Lowest point, estimated</ThemedText>
        <ThemedText type="hero" tabular style={lowest.cents < 0 ? { color: theme.criticalText } : undefined}>
          {money(lowest.cents)}
        </ThemedText>
        <ThemedText themeColor="textSecondary">
          {lowest.date === today.date
            ? 'Today: nothing expected takes it lower.'
            : `On ${formatDay(lowest.date, true)}${lowest.cents < 0 ? ': below zero, so you may need to move money or hold off on something.' : '.'}`}
        </ThemedText>
      </View>
      <ForecastChart days={days} lowest={lowest} />
      <Divider />
      <View style={{ gap: 6 }}>
        <Line label="Today" cents={today.cents} isBalance />
        <Line label="Money in expected monthly" cents={sum('income')} />
        <Line label="Bills and subscriptions" cents={sum('charge')} />
        {tax ? <Line label="Tax due" cents={tax} /> : null}
        {everyday ? (
          <Line
            label="Everyday spending"
            caption={`About ${money(everyday.perDayCents)} a day: your average of needs and wants that aren’t monthly bills, and of what you covered for others in shared costs less what was paid back, over up to the last ${everyday.days} days each account has imported`}
            cents={-forecast.everydayTotalCents}
          />
        ) : null}
        <Line label={`In ${horizon} days, ${formatDay(end.date)}`} cents={end.cents} bold isBalance />
      </View>
      {everyday === null ? (
        <ThemedText type="caption">
          Everyday spending isn’t taken off: no account has {MIN_EVERYDAY_DAYS} days of recent transactions to average it from.
        </ThemedText>
      ) : null}
      <Divider />
      <View style={{ gap: 4 }}>
        <ThemedText type="smallBold">Starting from</ThemedText>
        {start.length === 0 ? (
          <ThemedText type="small" themeColor="textSecondary">
            No chequing, savings or credit card account in CAD.
          </ThemedText>
        ) : (
          start.map((a, i) => (
            <View key={`${a.name}|${i}`} style={styles.line}>
              <ThemedText type="small" themeColor="textSecondary" numberOfLines={1} style={{ flexShrink: 1 }}>
                {a.name}
              </ThemedText>
              <ThemedText type="small" tabular>
                {balance(a.cents)}
              </ThemedText>
            </View>
          ))
        )}
      </View>
      <ThemedText type="caption">
        Your CAD chequing, savings and cash accounts, less what’s owed on credit cards, as the app works out each balance now: import recent
        statements first. A card charge counts on the day it’s made, so paying the card off changes nothing here.
        {savingsName ? ` ${savingsName} is left out: it’s kept for tax, and pays the tax first.` : ''} Loan, investment, registered (TFSA, RRSP)
        and USD accounts aren’t counted, but a monthly payment into one is, as a bill.
      </ThemedText>
      <ThemedText type="caption">
        Not in it: spending that isn’t monthly or everyday (a trip, a repair, a yearly renewal), pay every two weeks, income that comes irregularly,
        and a business’s irregular spending and sales.
      </ThemedText>
    </Card>
  );
}

function EventsCard({ events, savingsName }: { events: ForecastEvent[]; savingsName: string | null }) {
  const theme = useTheme();
  const today = todayISO();
  return (
    <Card title="Expected" padded={false}>
      {events.length === 0 ? (
        <ThemedText themeColor="textSecondary" style={{ padding: Spacing.three }}>
          Nothing monthly expected in this time.
        </ThemedText>
      ) : (
        <View style={{ paddingBottom: Spacing.two }}>
          {events.map((e, i) => {
            const notes = [
              e.kind === 'tax' ? 'Tax due' : e.kind === 'income' ? 'Monthly, money in' : 'Monthly',
              e.lateSince ? `late: expected ${formatDay(e.lateSince)}, not seen yet` : '',
              e.sofar ? 'owed so far: it grows until the period ends' : '',
              e.coveredCents ? `after ${money(e.coveredCents)} from ${savingsName ?? 'your tax savings'}` : '',
            ].filter(Boolean);
            return (
              <View key={`${e.date}|${e.sourceId}|${i}`}>
                {i > 0 ? <Divider inset={Spacing.three} /> : null}
                <View style={styles.event}>
                  <ThemedText type="small" themeColor="textSecondary" tabular style={{ width: 52 }}>
                    {e.date === today ? 'Today' : formatDay(e.date)}
                  </ThemedText>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <ThemedText type="small" numberOfLines={1}>
                      {e.label}
                    </ThemedText>
                    <ThemedText type="caption">{notes.join(' · ')}</ThemedText>
                  </View>
                  <ThemedText type="small" tabular style={[{ fontWeight: 600 }, e.cents > 0 && { color: theme.positive }]}>
                    {signed(e.cents)}
                  </ThemedText>
                </View>
              </View>
            );
          })}
        </View>
      )}
    </Card>
  );
}

function RecurringCard({
  title,
  items,
  totals,
  several,
  ownerName,
  onDismiss,
  note,
}: {
  title: string;
  items: RecurringItem[];
  totals?: RecurringTotals;
  /** The user has a business: say whose each one is. */
  several: boolean;
  ownerName: (owner: string | null) => string;
  onDismiss: (key: string, dismissed: boolean) => void;
  note: string;
}) {
  const [showDismissed, setShowDismissed] = useState(false);
  const shown = items.filter((r) => !r.dismissed);
  // One merchant can be personal and a business's: dismissing goes by merchant, so list each once.
  const dismissed = [...new Map(items.filter((r) => r.dismissed).map((r) => [r.key, r])).values()];
  const monthlyTotal = shown.filter(isCounted).reduce((s, r) => s + r.monthlyCents, 0);

  return (
    <Card title={title}>
      {totals ? (
        <Grid columns={2} minItemWidth={130}>
          <View style={{ gap: 2 }}>
            <ThemedText type="label">A month</ThemedText>
            <ThemedText type="subtitle" tabular>
              {money(totals.monthly.totalCents)}
            </ThemedText>
            {several ? (
              <ThemedText type="caption" tabular>
                {money(totals.monthly.personalCents)} personal · {money(totals.monthly.businessCents)} business
              </ThemedText>
            ) : null}
          </View>
          <View style={{ gap: 2 }}>
            <ThemedText type="label">A year</ThemedText>
            <ThemedText type="subtitle" tabular>
              {money(totals.yearly.totalCents)}
            </ThemedText>
            {several ? (
              <ThemedText type="caption" tabular>
                {money(totals.yearly.personalCents)} personal · {money(totals.yearly.businessCents)} business
              </ThemedText>
            ) : null}
          </View>
        </Grid>
      ) : shown.length ? (
        <ThemedText type="small" themeColor="textSecondary" tabular>
          About {money(monthlyTotal)} a month
        </ThemedText>
      ) : null}

      {shown.length === 0 ? (
        <ThemedText type="small" themeColor="textSecondary">
          None found yet. It takes two months of transactions to see one.
        </ThemedText>
      ) : (
        <View>
          {shown.map((r, i) => (
            <View key={r.id}>
              {i > 0 ? <Divider /> : null}
              <RecurringRow item={r} owner={several ? ownerName(r.owner) : null} onDismiss={() => onDismiss(r.key, true)} />
            </View>
          ))}
        </View>
      )}

      {dismissed.length ? (
        <View style={{ gap: Spacing.two }}>
          <Button
            size="sm"
            variant="ghost"
            label={showDismissed ? 'Hide the ones left out' : `${dismissed.length} left out as not recurring`}
            onPress={() => setShowDismissed((s) => !s)}
            style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }}
          />
          {showDismissed
            ? dismissed.map((r) => (
                <View key={r.key} style={styles.dismissed}>
                  <ThemedText type="small" themeColor="textSecondary" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
                    {r.description}
                  </ThemedText>
                  <Button size="sm" label="Bring back" onPress={() => onDismiss(r.key, false)} />
                </View>
              ))
            : null}
        </View>
      ) : null}
      <ThemedText type="caption">{note}</ThemedText>
    </Card>
  );
}

function RecurringRow({ item, owner, onDismiss }: { item: RecurringItem; owner: string | null; onDismiss: () => void }) {
  const { categoriesById } = useFinance();
  const category = item.categoryId ? categoriesById.get(item.categoryId)?.name : undefined;
  const change = item.priceChange;
  const caption = [
    owner,
    category,
    `last ${formatDay(item.lastDate)}`,
    item.looksCancelled ? `expected ${formatDay(item.nextDate)}, not seen` : `next about ${formatDay(item.nextDate)}`,
  ].filter(Boolean);

  return (
    <View style={styles.item}>
      <View style={styles.itemTop}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <ThemedText type="small" numberOfLines={1} style={{ fontWeight: 600 }}>
            {item.description}
          </ThemedText>
          <ThemedText type="caption">{caption.join(' · ')}</ThemedText>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <ThemedText type="small" tabular style={{ fontWeight: 600 }}>
            {money(item.monthlyCents)}/mo
          </ThemedText>
          <ThemedText type="caption" tabular>
            {money(item.yearlyCents)}/yr
          </ThemedText>
        </View>
      </View>
      {change || item.looksCancelled ? (
        <View style={styles.badges}>
          {change ? (
            <Badge
              status={(item.direction === 'out') === (change.toCents > change.fromCents) ? 'warning' : 'good'}
              label={`${change.toCents > change.fromCents ? 'Went up' : 'Went down'}: ${money(change.fromCents)} → ${money(change.toCents)} from ${formatDay(change.since)}`}
            />
          ) : null}
          {item.looksCancelled ? (
            <Badge status="info" label={item.direction === 'out' ? 'Looks cancelled: left out of the totals and forecast' : 'Looks stopped: left out of the forecast'} />
          ) : null}
        </View>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        label="Not recurring"
        accessibilityLabel={`${item.description} isn’t recurring: leave it out`}
        onPress={onDismiss}
        style={{ alignSelf: 'flex-start', paddingHorizontal: 8, marginLeft: -8 }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  column: { gap: Spacing.three },
  wideRow: { flexDirection: 'row', gap: Spacing.three, alignItems: 'flex-start' },
  skeletonCard: { borderWidth: 1, borderRadius: Radius.lg, padding: Spacing.three, gap: Spacing.three },
  controls: { gap: Spacing.three },
  line: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: Spacing.two },
  event: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: 10 },
  item: { paddingTop: 10, gap: 6 },
  itemTop: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.two },
  badges: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  dismissed: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  note: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
});
