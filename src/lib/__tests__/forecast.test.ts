import { missingBusinessCategories } from '../business';
import { merchantKey } from '../categorize';
import { defaultCategories } from '../defaults';
import {
  everydaySpending,
  forecast,
  forecastAccounts,
  MIN_EVERYDAY_DAYS,
  occurrences,
  recurringKeysToSkip,
  startingBalance,
  transferAccountIds,
  type Forecast,
} from '../forecast';
import { SHARED_OTHERS_ID } from '../group-money';
import { findRecurring, type RecurringItem } from '../subscriptions';
import type { Account, Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const today = '2026-10-25';

const account = (id: string, type: Account['type'], balanceCents: number, extra: Partial<Account> = {}): Account => ({
  id,
  name: id,
  institution: '',
  type,
  currency: 'CAD',
  balanceCents,
  balanceUpdatedAt: 0,
  createdAt: 0,
  ...extra,
});

let n = 0;
const tx = (accountId: string, date: string, amountCents: number, description: string, categoryId: string | null, extra: Partial<Transaction> = {}): Transaction => ({
  id: `t${n++}`,
  accountId,
  date,
  amountCents,
  description,
  categoryId,
  notes: '',
  source: 'csv',
  createdAt: 0,
  ...extra,
});

/** A monthly item as findRecurring makes it, with only what the forecast reads. */
const item = (id: string, direction: 'out' | 'in', monthlyCents: number, nextDate: string, extra: Partial<RecurringItem> = {}): RecurringItem =>
  ({
    id,
    key: id,
    description: id,
    direction,
    owner: null,
    accountId: 'chq',
    monthlyCents,
    dayOfMonth: Number(nextDate.slice(8, 10)),
    nextDate,
    dismissed: false,
    looksCancelled: false,
    ...extra,
  }) as RecurringItem;

const run = (input: Partial<Parameters<typeof forecast>[0]>): Forecast =>
  forecast({ today, horizonDays: 30, startCents: 100000, accountIds: new Set(['chq', 'visa']), recurring: [], tax: null, everydayPerDayCents: null, ...input });

/** The total on these days. */
const on = (f: Forecast, ...dates: string[]) => dates.map((d) => f.days.find((day) => day.date === d)?.cents);

describe('forecastAccounts', () => {
  it('counts CAD chequing, savings, cash and cards, not loans, investments, USD or the tax savings account', () => {
    const accounts = [
      account('chq', 'chequing', 0),
      account('sav', 'savings', 0),
      account('cash', 'cash', 0),
      account('visa', 'credit', 0),
      account('loan', 'loan', 0),
      account('tfsa', 'tfsa', 0),
      account('usd', 'chequing', 0, { currency: 'USD' }),
      account('tax', 'savings', 0),
    ];
    expect(forecastAccounts(accounts, 'tax').map((a) => a.id)).toEqual(['chq', 'sav', 'cash', 'visa']);
    expect(forecastAccounts(accounts).map((a) => a.id)).toContain('tax');
  });
});

describe('transferAccountIds', () => {
  it('is the forecast’s accounts and the tax savings account, whatever its type', () => {
    const accounts = [account('chq', 'chequing', 0), account('visa', 'credit', 0), account('loan', 'loan', 0), account('tax', 'tfsa', 0)];
    expect([...transferAccountIds(accounts, 'tax')]).toEqual(['chq', 'visa', 'tax']);
    expect([...transferAccountIds(accounts)]).toEqual(['chq', 'visa']);
  });
});

describe('startingBalance', () => {
  it('adds the balances now, less what’s owed on cards, using the stored balance where there’s none now', () => {
    const start = startingBalance([account('chq', 'chequing', 1), account('visa', 'credit', 30000), account('sav', 'savings', 50000)], new Map([['chq', 400000]]));
    expect(start).toEqual({
      cents: 400000 - 30000 + 50000,
      accounts: [
        { id: 'chq', cents: 400000 },
        { id: 'visa', cents: -30000 },
        { id: 'sav', cents: 50000 },
      ],
    });
  });
});

describe('occurrences', () => {
  it('is each month’s day after today, to the end, short months on their last day', () => {
    expect(occurrences({ nextDate: '2026-10-31', dayOfMonth: 31 }, today, '2027-01-23')).toEqual({ dates: ['2026-10-31', '2026-11-30', '2026-12-31'], late: null });
  });

  it('says when it’s late: expected on or before today', () => {
    expect(occurrences({ nextDate: '2026-10-25', dayOfMonth: 25 }, today, '2026-11-24')).toEqual({ dates: [], late: '2026-10-25' });
    expect(occurrences({ nextDate: '2026-09-20', dayOfMonth: 20 }, today, '2026-11-24')).toEqual({ dates: ['2026-11-20'], late: '2026-09-20' });
  });
});

describe('forecast', () => {
  it('starts from today’s total and moves on each expected charge and deposit', () => {
    const f = run({ recurring: [item('rent', 'out', 185000, '2026-11-01'), item('pay', 'in', 400000, '2026-10-31'), item('netflix', 'out', 1649, '2026-11-03', { accountId: 'visa' })] });
    expect(f.days).toHaveLength(31);
    expect(f.days[0]).toEqual({ date: today, cents: 100000 });
    expect(on(f, '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-03', '2026-11-24')).toEqual([100000, 500000, 315000, 313351, 313351]);
    expect(f.lowest).toEqual({ date: today, cents: 100000 });
    expect(f.events.map((e) => [e.date, e.kind, e.cents])).toEqual([
      ['2026-10-31', 'income', 400000],
      ['2026-11-01', 'charge', -185000],
      ['2026-11-03', 'charge', -1649],
    ]);
  });

  it('finds the lowest day, the earliest of equal ones', () => {
    const f = run({ recurring: [item('rent', 'out', 185000, '2026-11-01'), item('pay', 'in', 185000, '2026-11-15')] });
    expect(f.lowest).toEqual({ date: '2026-11-01', cents: -85000 });
    const flat = run({});
    expect(flat.lowest).toEqual({ date: today, cents: 100000 });
  });

  it('runs to 60 and 90 days, counting each month again', () => {
    const f = run({ horizonDays: 90, recurring: [item('rent', 'out', 185000, '2026-11-01')] });
    expect([f.days.length, f.days[90].date]).toEqual([91, '2027-01-23']);
    expect(f.events.map((e) => e.date)).toEqual(['2026-11-01', '2026-12-01', '2027-01-01']);
    expect(f.days[90].cents).toBe(100000 - 3 * 185000);
    expect(run({ horizonDays: 60, recurring: [item('rent', 'out', 185000, '2026-11-01')] }).events).toHaveLength(2);
  });

  it('skips what’s dismissed, looks cancelled or is charged to an account it doesn’t count', () => {
    const f = run({
      recurring: [
        item('dismissed', 'out', 1000, '2026-11-01', { dismissed: true }),
        item('cancelled', 'out', 1000, '2026-11-01', { looksCancelled: true }),
        item('usd', 'out', 1000, '2026-11-01', { accountId: 'usd' }),
        item('tfsa', 'in', 1000, '2026-11-01', { accountId: 'tfsa' }),
      ],
    });
    expect(f.events).toEqual([]);
    expect(f.days[30].cents).toBe(100000);
  });

  it('counts a late charge tomorrow, once, but not a late deposit', () => {
    const f = run({ recurring: [item('hydro', 'out', 10000, '2026-10-08'), item('client', 'in', 300000, '2026-10-20')] });
    expect(f.events.map((e) => [e.date, e.sourceId, e.cents, e.lateSince])).toEqual([
      ['2026-10-26', 'hydro', -10000, '2026-10-08'],
      ['2026-11-08', 'hydro', -10000, undefined],
      ['2026-11-20', 'client', 300000, undefined],
    ]);
  });

  it('takes everyday spending off every day, and says how much', () => {
    const f = run({ everydayPerDayCents: 2500 });
    expect(on(f, today, '2026-10-26', '2026-11-24')).toEqual([100000, 97500, 25000]);
    expect([f.everydayPerDayCents, f.everydayTotalCents]).toEqual([2500, 75000]);
    expect(f.lowest.date).toBe('2026-11-24');
    expect(run({ everydayPerDayCents: null }).everydayTotalCents).toBe(0);
  });

  /** findRecurring's input for these rows: chequing and a card counted, a mortgage and a TFSA not. */
  const common = (transactions: Transaction[]) => ({
    transactions,
    categories,
    accountsById: new Map(['chq', 'visa', 'mortgage', 'tfsa'].map((id) => [id, { businessId: null, currency: 'CAD' as const }])),
    businesses: [],
    cashAccountIds: new Set(['chq', 'visa']),
    today,
  });

  describe('tax', () => {
    const due = (kind: 'hst' | 'income', label: string, dueDate: string, cents: number, open = false) => ({
      kind,
      period: { from: '2026-07-01', to: '2026-09-30', label },
      open,
      dueDate,
      cents,
    });

    it('counts each amount due within the forecast on its due day', () => {
      const f = run({ horizonDays: 90, tax: { items: [due('hst', 'Q3 2026', '2026-10-31', 65000), due('hst', 'Q4 2026', '2027-01-31', 30000, true), due('income', '2026', '2027-04-30', 339000)], savingsCents: null } });
      expect(f.events.map((e) => [e.date, e.kind, e.label, e.cents, e.sofar])).toEqual([['2026-10-31', 'tax', 'Q3 2026 GST/HST', -65000, undefined]]);
      expect(on(f, '2026-10-30', '2026-10-31')).toEqual([100000, 35000]);
    });

    it('labels one still under way as so far, and one due today counts tomorrow', () => {
      const f = run({ tax: { items: [due('hst', 'Q3 2026', today, 65000), due('hst', 'Q4 2026', '2026-11-20', 30000, true)], savingsCents: null } });
      expect(f.events.map((e) => [e.date, e.label, e.cents, e.sofar])).toEqual([
        ['2026-10-26', 'Q3 2026 GST/HST', -65000, undefined],
        ['2026-11-20', 'Q4 2026 GST/HST', -30000, true],
      ]);
    });

    it('takes off what the tax savings account covers, the earliest due first, and leaves out what it covers whole', () => {
      const items = [due('hst', 'Q3 2026', '2026-10-31', 65000), due('hst', 'Q4 2026', '2026-11-20', 30000)];
      const part = run({ tax: { items, savingsCents: 80000 } });
      expect(part.events.map((e) => [e.label, e.cents, e.coveredCents])).toEqual([['Q4 2026 GST/HST', -15000, 15000]]);
      expect(run({ tax: { items, savingsCents: 100000 } }).events).toEqual([]);
      // An overdrawn tax account covers nothing.
      expect(run({ tax: { items, savingsCents: -500 } }).events.map((e) => e.cents)).toEqual([-65000, -30000]);
    });

    it('lets an amount due after the forecast use the savings only after the earlier ones', () => {
      const items = [due('income', '2026', '2027-04-30', 339000), due('hst', 'Q3 2026', '2026-10-31', 65000)];
      expect(run({ tax: { items, savingsCents: 65000 } }).events).toEqual([]);
    });

    it('doesn’t count a monthly transfer into a tax savings TFSA too: the tax counts on its due date', () => {
      const accounts = [account('chq', 'chequing', 0), account('visa', 'credit', 0), account('taxtfsa', 'tfsa', 0)];
      const rows = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10'].flatMap((m) => [
        tx('chq', `${m}-15`, -100000, 'INTERNET TRANSFER 000321', 'tfsa', { id: `tax-${m}`, transferId: `tax-in-${m}` }),
        tx('taxtfsa', `${m}-15`, 100000, 'TRANSFER IN', 'transfer', { id: `tax-in-${m}`, transferId: `tax-${m}` }),
      ]);
      const input = {
        ...common(rows),
        accountsById: new Map(['chq', 'visa', 'taxtfsa'].map((id) => [id, { businessId: null, currency: 'CAD' as const }])),
        cashAccountIds: transferAccountIds(accounts, 'taxtfsa'),
      };
      const recurring = [...findRecurring({ ...input, direction: 'out' }), ...findRecurring({ ...input, direction: 'in' })];
      const f = run({ horizonDays: 90, recurring, tax: { items: [due('hst', 'Q3 2026', '2026-10-31', 300000)], savingsCents: 0 } });
      expect(f.events.map((e) => [e.date, e.kind, e.cents])).toEqual([['2026-10-31', 'tax', -300000]]);
      expect(f.days[90].cents).toBe(100000 - 300000);
    });
  });

  it('counts a card charge once: paying the card off is a transfer, so it isn’t expected', () => {
    // Netflix on the card; chequing pays the card each month (a linked transfer, filed as one).
    const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];
    const rows = months.flatMap((m) => [
      tx('visa', `${m}-03`, -1649, 'NETFLIX.COM', 'subscriptions'),
      tx('chq', `${m}-22`, -1649, 'VISA PAYMENT', 'cc-payment', { id: `out-${m}`, transferId: `in-${m}` }),
      tx('visa', `${m}-23`, 1649, 'PAYMENT - THANK YOU', 'cc-payment', { id: `in-${m}`, transferId: `out-${m}` }),
    ]);
    const recurring = [...findRecurring({ ...common(rows), direction: 'out' }), ...findRecurring({ ...common(rows), direction: 'in' })];
    const f = run({ recurring });
    expect(f.events.map((e) => [e.date, e.label, e.cents])).toEqual([['2026-11-03', 'NETFLIX.COM', -1649]]);
  });

  it('counts a monthly payment into a loan or TFSA: the money leaves the accounts it counts', () => {
    const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];
    const rows = months.flatMap((m) => [
      tx('chq', `${m}-01`, -180000, 'MORTGAGE PAYMENT', 'transfer', { id: `mtg-${m}`, transferId: `mtg-in-${m}` }),
      tx('mortgage', `${m}-01`, 180000, 'PAYMENT RECEIVED', 'transfer', { id: `mtg-in-${m}`, transferId: `mtg-${m}` }),
      tx('chq', `${m}-16`, -50000, 'INTERNET TRANSFER 000123', 'tfsa', { id: `tfsa-${m}`, transferId: `tfsa-in-${m}` }),
      tx('tfsa', `${m}-16`, 50000, 'TRANSFER IN', 'transfer', { id: `tfsa-in-${m}`, transferId: `tfsa-${m}` }),
    ]);
    const recurring = [...findRecurring({ ...common(rows), direction: 'out' }), ...findRecurring({ ...common(rows), direction: 'in' })];
    const f = run({ recurring });
    expect(f.events.map((e) => [e.date, e.label, e.cents])).toEqual([
      ['2026-11-01', 'MORTGAGE PAYMENT', -180000],
      ['2026-11-16', 'TFSA', -50000],
    ]);
  });

  it('counts a shared cost the user paid whole, as it leaves the account, and the paybacks for it as money in', () => {
    // Rent paid from chequing and split with a roommate (costFiling), who pays their half back each month (paymentFiling).
    const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];
    const half = { amountCents: -100000 };
    const rows = months.flatMap((m) => [
      tx('chq', `${m}-01`, -200000, 'LANDLORD RENT PAP', 'housing', { splits: [{ ...half, categoryId: 'housing' }, { ...half, categoryId: SHARED_OTHERS_ID }] }),
      tx('chq', `${m}-03`, 100000, 'E-TRANSFER FROM ALEX', SHARED_OTHERS_ID, { noOtherSide: true }),
    ]);
    const charges = findRecurring({ ...common(rows), direction: 'out' });
    const income = findRecurring({ ...common(rows), direction: 'in' });
    expect(charges.map((r) => [r.description, r.monthlyCents, r.categoryId])).toEqual([['LANDLORD RENT PAP', 200000, 'housing']]);
    const f = run({ recurring: [...charges, ...income] });
    expect(f.events.map((e) => [e.date, e.cents])).toEqual([
      ['2026-11-01', -200000],
      ['2026-11-03', 100000],
    ]);
  });
});

describe('everydaySpending', () => {
  const ids = new Set(['chq', 'visa']);
  const spend = (parts: Transaction[], loaded: Transaction[] = parts, recurringKeys = new Set<string>(), accountIds = ids) =>
    everydaySpending({ parts, loaded, categories, accountIds, recurringKeys, today });

  it('averages needs and wants a day over the 90 days to the latest day imported, refunds taken off', () => {
    const parts = [
      tx('visa', '2026-10-20', -9000, 'LOBLAWS', 'groceries'),
      tx('visa', '2026-10-21', 1000, 'LOBLAWS REFUND', 'groceries'),
      tx('visa', '2026-07-24', -9000, 'SUSHI GO', 'dining'),
      // Before the 90 days to the latest day imported, October 21 (the refund): July 24 on.
      tx('visa', '2026-07-23', -99900, 'OLD', 'dining'),
      // Not spending: savings, a transfer, income, uncategorized.
      tx('chq', '2026-10-01', -50000, 'TFSA', 'tfsa'),
      tx('chq', '2026-10-02', -40000, 'VISA PAYMENT', 'cc-payment'),
      tx('chq', '2026-10-03', 400000, 'PAYROLL', 'salary'),
      tx('chq', '2026-10-04', -7000, 'MYSTERY', null),
      // An account the forecast doesn't count.
      tx('usd', '2026-10-05', -7000, 'AMAZON', 'shopping'),
      // A split row's part linked as a transfer.
      tx('chq', '2026-10-06', -7000, 'TFR', 'groceries', { transferId: 'x' }),
    ];
    // Chequing's imports go from July 1 (a row not in `parts`, as a business's isn't) to October 6.
    const loaded = [...parts, tx('chq', '2026-07-01', 100, 'INTEREST', 'other-income')];
    expect(spend(parts, loaded)).toEqual({
      perDayCents: Math.round((9000 - 1000 + 9000) / 90),
      days: 90,
      accounts: [
        { accountId: 'visa', perDayCents: Math.round((9000 - 1000 + 9000) / 90), from: '2026-07-24', to: '2026-10-21', days: 90 },
        { accountId: 'chq', perDayCents: 0, from: '2026-07-09', to: '2026-10-06', days: 90 },
      ],
    });
  });

  it('leaves out the merchants the forecast counts as recurring', () => {
    const parts = [tx('visa', '2026-10-03', -1649, 'NETFLIX.COM', 'subscriptions'), tx('visa', '2026-10-20', -9000, 'LOBLAWS', 'groceries')];
    const loaded = [...parts, tx('visa', '2026-01-01', -100, 'OLD', 'dining')];
    expect(spend(parts, loaded, new Set(['NETFLIX COM']))?.perDayCents).toBe(100);
  });

  it('counts what the user covered of shared costs less what was paid back, but not a payback counted monthly', () => {
    const parts = [
      // A $180 Costco run split with a roommate: their half is on SHARED_OTHERS_ID, as its own part.
      tx('visa', '2026-10-20', -9000, 'COSTCO', 'groceries', { id: 'c#0' }),
      tx('visa', '2026-10-20', -9000, 'COSTCO', SHARED_OTHERS_ID, { id: 'c#1' }),
      // Half of that paid back, and a payback that comes monthly (a deposit the forecast counts).
      tx('visa', '2026-10-21', 4500, 'E-TRANSFER FROM ALEX', SHARED_OTHERS_ID, { noOtherSide: true }),
      tx('visa', '2026-10-21', 100000, 'PAYMENT FROM SAM', SHARED_OTHERS_ID, { noOtherSide: true }),
    ];
    const loaded = [...parts, tx('visa', '2026-07-24', 0, 'FIRST', null)];
    const result = everydaySpending({ parts, loaded, categories, accountIds: ids, recurringKeys: new Set(), depositKeys: new Set([merchantKey('PAYMENT FROM SAM')]), today });
    expect(result?.perDayCents).toBe(Math.round((9000 + 9000 - 4500) / 90));
  });

  it('averages over less history when that’s all there is, and gives none under four weeks', () => {
    const parts = [tx('visa', '2026-10-20', -60000, 'LOBLAWS', 'groceries')];
    const from = (date: string) => [...parts, tx('visa', date, 0, 'FIRST', null)];
    expect(spend(parts, from('2026-09-21'))).toEqual({
      perDayCents: 2000,
      days: 30,
      accounts: [{ accountId: 'visa', perDayCents: 2000, from: '2026-09-21', to: '2026-10-20', days: 30 }],
    });
    expect(spend(parts, from('2026-09-23'))?.days).toBe(MIN_EVERYDAY_DAYS);
    expect(spend(parts, from('2026-09-24'))).toBeNull();
    expect(spend([], [])).toBeNull();
  });

  it('averages each account over its own imports, so one imported weeks behind isn’t read as no spending', () => {
    const accountIds = new Set(['visa', 'neo', 'new', 'old']);
    const parts = [
      // The card is imported through October 24: $900 over July 27 to October 24, $10 a day.
      tx('visa', '2026-07-27', -45000, 'LOBLAWS', 'groceries'),
      tx('visa', '2026-10-24', -45000, 'LOBLAWS', 'groceries'),
      // Neo's monthly statements go to September 30: $450 over July 3 to September 30, $5 a day.
      tx('neo', '2026-07-03', -22500, 'SUSHI GO', 'dining'),
      tx('neo', '2026-09-30', -22500, 'SUSHI GO', 'dining'),
      // Under four weeks of a new card, and a card with nothing in the last 90 days: left out.
      tx('new', '2026-10-10', -30000, 'IKEA', 'shopping'),
      tx('new', '2026-10-24', -30000, 'IKEA', 'shopping'),
      tx('old', '2026-03-01', -30000, 'IKEA', 'shopping'),
      tx('old', '2026-07-26', -30000, 'IKEA', 'shopping'),
    ];
    const result = spend(parts, parts, new Set(), accountIds);
    expect(result?.perDayCents).toBe(1000 + 500);
    expect(result?.days).toBe(90);
    expect(result?.accounts.map((a) => [a.accountId, a.perDayCents, a.from, a.to])).toEqual([
      ['visa', 1000, '2026-07-27', '2026-10-24'],
      ['neo', 500, '2026-07-03', '2026-09-30'],
    ]);
  });
});

describe('recurringKeysToSkip', () => {
  it('is the personal charges not dismissed, cancelled or not', () => {
    const items = [
      item('A', 'out', 1, '2026-11-01'),
      item('B', 'out', 1, '2026-11-01', { looksCancelled: true }),
      item('C', 'out', 1, '2026-11-01', { dismissed: true }),
      item('D', 'out', 1, '2026-11-01', { owner: 'acme' }),
      item('E', 'in', 1, '2026-11-01'),
    ];
    expect([...recurringKeysToSkip(items)]).toEqual(['A', 'B']);
    expect([...recurringKeysToSkip(items, 'in')]).toEqual(['E']);
  });
});
