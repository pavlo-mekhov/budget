import { missingBusinessCategories } from '../business';
import { defaultCategories } from '../defaults';
import {
  findRecurring,
  importedThrough,
  nextExpectedDate,
  priceChange,
  recurringTotals,
  UNLINKED_TRANSFER_DAYS,
  unlinkedTransfers,
  withDismissed,
  type RecurringItem,
} from '../subscriptions';
import { MAX_DISMISSED_RECURRING, type Account, type Business, type Transaction } from '../types';

const personal = defaultCategories();
const categories = [...personal, ...missingBusinessCategories(personal)];
const businesses: Business[] = [{ id: 'acme', name: 'Acme' }];
const accountsById = new Map<string, Pick<Account, 'businessId' | 'currency'>>([
  ['chq', { businessId: null, currency: 'CAD' }],
  ['visa', { businessId: null, currency: 'CAD' }],
  ['sav', { businessId: null, currency: 'CAD' }],
  ['usd', { businessId: null, currency: 'USD' }],
  ['mortgage', { businessId: null, currency: 'CAD' }],
  ['tfsa', { businessId: null, currency: 'CAD' }],
  ['acme-chq', { businessId: 'acme', currency: 'CAD' }],
]);
/** The accounts the forecast counts. */
const cashAccountIds = new Set(['chq', 'visa', 'sav', 'acme-chq']);
const today = '2026-10-25';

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

/** One row a month on `day` in each of `months` ("YYYY-MM"), with `amounts` in turn (the last repeating). */
function monthly(accountId: string, day: string, months: string[], amounts: number[], description: string, categoryId: string | null, extra: Partial<Transaction> = {}) {
  return months.map((m, i) => tx(accountId, `${m}-${day}`, amounts[Math.min(i, amounts.length - 1)], description, categoryId, extra));
}

/** A linked transfer each month on `day` from `from` to `to`, `categoryId` on the side out and a transfer one on the side in. */
function linkedMonthly(from: string, to: string, day: string, months: string[], cents: number, description: string, categoryId: string) {
  return months.flatMap((m) => {
    const id = `${from}-${to}-${m}`;
    return [
      tx(from, `${m}-${day}`, -cents, description, categoryId, { id: `${id}-out`, transferId: `${id}-in` }),
      tx(to, `${m}-${day}`, cents, description, 'transfer', { id: `${id}-in`, transferId: `${id}-out` }),
    ];
  });
}

const MONTHS = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10'];

const find = (transactions: Transaction[], direction: 'out' | 'in' = 'out', dismissed?: string[]) =>
  findRecurring({ transactions, categories, accountsById, businesses, cashAccountIds, direction, dismissed, today });

/** Each item as [id, a month of it, a year of it, last charged, next expected]. */
const summary = (items: RecurringItem[]) => items.map((r) => [r.id, r.monthlyCents, r.yearlyCents, r.lastDate, r.nextDate]);

describe('nextExpectedDate', () => {
  it('is the charge’s day in a later month, at least 15 days on', () => {
    expect(nextExpectedDate('2026-10-03', 3)).toBe('2026-11-03');
    // Usually the 30th, posted on the 1st: next on the 30th of the same month.
    expect(nextExpectedDate('2026-10-01', 30)).toBe('2026-10-30');
    // Usually the 1st, posted early on the 30th: that was November's, so December's is next.
    expect(nextExpectedDate('2026-10-30', 1)).toBe('2026-12-01');
    // The 31st in a shorter month is its last day.
    expect(nextExpectedDate('2026-01-31', 31)).toBe('2026-02-28');
  });
});

describe('priceChange', () => {
  const c = (...amounts: number[]) => amounts.map((amountCents, i) => ({ date: `2026-0${i + 1}-03`, amountCents }));

  it('flags a steady price that changed, old to new, from the first charge at the new one', () => {
    expect(priceChange(c(1649, 1649, 1649, 1899))).toEqual({ fromCents: 1649, toCents: 1899, since: '2026-04-03' });
    expect(priceChange(c(1649, 1649, 1899, 1899))).toEqual({ fromCents: 1649, toCents: 1899, since: '2026-03-03' });
    expect(priceChange(c(1899, 1899, 1649))).toEqual({ fromCents: 1899, toCents: 1649, since: '2026-03-03' });
  });

  it('leaves a small difference, a bill that varies anyway, and too few charges to tell', () => {
    // 2% of $16.49 is under the 50-cent floor.
    expect(priceChange(c(1649, 1649, 1690))).toBeNull();
    expect(priceChange(c(9000, 11000, 10000, 12000))).toBeNull();
    expect(priceChange(c(1649))).toBeNull();
    // One charge before isn't a steady price: two charges of something that varies would look like a change.
    expect(priceChange(c(4182, 4421))).toBeNull();
    expect(priceChange(c(1649, 1649, 1649))).toBeNull();
  });
});

describe('findRecurring', () => {
  it('lists monthly charges with a month and a year of each, personal and business apart', () => {
    const items = find([
      ...monthly('visa', '03', MONTHS, [-1649], 'NETFLIX.COM', 'subscriptions'),
      ...monthly('acme-chq', '12', MONTHS, [-5650], 'ADOBE CREATIVE CLOUD', 'biz-licences'),
      ...monthly('chq', '01', MONTHS, [-185000], 'E-TRANSFER SENT JORDAN LEE', 'housing'),
    ]);
    expect(summary(items)).toEqual([
      ['personal|E TRANSFER SENT', 185000, 2220000, '2026-10-01', '2026-11-01'],
      ['acme|ADOBE CREATIVE CLOUD', 5650, 67800, '2026-10-12', '2026-11-12'],
      ['personal|NETFLIX COM', 1649, 19788, '2026-10-03', '2026-11-03'],
    ]);
    expect(items.map((r) => [r.owner, r.accountId, r.direction])).toEqual([
      [null, 'chq', 'out'],
      ['acme', 'acme-chq', 'out'],
      [null, 'visa', 'out'],
    ]);
  });

  it('counts a month at the new price after a price change', () => {
    const [netflix] = find(monthly('visa', '03', MONTHS, [-1649, -1649, -1649, -1899], 'NETFLIX.COM', 'subscriptions'));
    expect(netflix.priceChange).toEqual({ fromCents: 1649, toCents: 1899, since: '2026-09-03' });
    expect([netflix.monthlyCents, netflix.yearlyCents]).toEqual([1899, 22788]);
  });

  it('finds rent paid either side of the month boundary, once a month', () => {
    const rent = ['2026-06-30', '2026-07-31', '2026-09-01', '2026-10-01'].map((d) => tx('chq', d, -200000, 'LANDLORD RENT PAP', 'housing'));
    expect(summary(find(rent))).toEqual([['personal|LANDLORD RENT PAP', 200000, 2400000, '2026-10-01', '2026-11-01']]);
    expect(find(rent)[0].looksCancelled).toBe(false);
  });

  it('splits a bill shared with the business into each owner’s share', () => {
    const rows = MONTHS.map((m) =>
      tx('chq', `${m}-20`, -10000, 'ROGERS 4421', null, {
        splits: [
          { amountCents: -6000, categoryId: 'phone-internet' },
          { amountCents: -4000, categoryId: 'biz-phone', businessId: 'acme' },
        ],
      })
    );
    expect(summary(find(rows)).map(([id, monthlyCents]) => [id, monthlyCents])).toEqual([
      ['personal|ROGERS', 6000],
      ['acme|ROGERS', 4000],
    ]);
  });

  it('leaves out transfers between accounts the forecast counts, rows filed as a transfer, USD accounts and uncategorized rows', () => {
    const rows = [
      ...monthly('chq', '22', MONTHS, [-120000], 'VISA PAYMENT', 'cc-payment'),
      ...linkedMonthly('chq', 'visa', '23', MONTHS, 90000, 'VISA PAYMENT', 'cc-payment'),
      ...linkedMonthly('chq', 'sav', '16', MONTHS, 50000, 'TFR TO SAVINGS', 'emergency-fund'),
      ...monthly('usd', '05', MONTHS, [-2000], 'GITHUB', 'subscriptions'),
      ...monthly('chq', '09', MONTHS, [-3000], 'MYSTERY CHARGE', null),
    ];
    expect(find(rows).map((r) => r.id)).toEqual([]);
    expect(find(rows, 'in').map((r) => r.id)).toEqual([]);
  });

  it('keeps a monthly transfer to an account the forecast doesn’t count as a charge, named for its category', () => {
    const rows = [
      ...linkedMonthly('chq', 'mortgage', '01', MONTHS, 180000, 'MORTGAGE PAYMENT', 'transfer'),
      ...linkedMonthly('chq', 'tfsa', '16', MONTHS, 50000, 'INTERNET TRANSFER 000123', 'tfsa'),
      // Its other side isn't loaded: the money still left chequing.
      ...monthly('chq', '09', MONTHS, [-20000], 'INTERNET TRANSFER 000456', 'debt-payoff', { transferId: 'gone' }),
    ];
    const items = find(rows);
    expect(summary(items)).toEqual([
      ['personal|MORTGAGE PAYMENT', 180000, 2160000, '2026-10-01', '2026-11-01'],
      ['personal|TFSA', 50000, 600000, '2026-10-16', '2026-11-16'],
      ['personal|EXTRA DEBT PAYMENTS', 20000, 240000, '2026-10-09', '2026-11-09'],
    ]);
    expect(items.map((r) => [r.description, r.accountId])).toEqual([
      ['MORTGAGE PAYMENT', 'chq'],
      ['TFSA', 'chq'],
      ['Extra debt payments', 'chq'],
    ]);
    // The other sides are in accounts the forecast doesn't count: not money in.
    expect(find(rows, 'in')).toEqual([]);
  });

  it('keeps a monthly transfer marked as having no other side here, out or in, whatever its category', () => {
    // To and from Neo Savings, which has no statement: the money leaves chequing, or comes into it.
    const rows = [
      ...monthly('chq', '05', MONTHS, [-50000], 'TRANSFER TO NEO SAVINGS', 'transfer', { noOtherSide: true }),
      ...monthly('chq', '12', MONTHS, [-30000], 'INTERNET TRANSFER 000789', 'emergency-fund', { noOtherSide: true }),
      ...monthly('chq', '20', MONTHS, [25000], 'TRANSFER FROM NEO SAVINGS', 'transfer', { noOtherSide: true }),
      // In an account the forecast doesn't count: left out.
      ...monthly('tfsa', '08', MONTHS, [-40000], 'TRANSFER OUT', 'transfer', { noOtherSide: true }),
    ];
    const out = find(rows);
    expect(out.map((r) => [r.description, r.monthlyCents, r.accountId, r.nextDate])).toEqual([
      ['TRANSFER TO NEO SAVINGS', 50000, 'chq', '2026-11-05'],
      ['Emergency fund', 30000, 'chq', '2026-11-12'],
    ]);
    const deposits = find(rows, 'in');
    expect(deposits.map((r) => [r.description, r.monthlyCents, r.accountId, r.nextDate])).toEqual([['TRANSFER FROM NEO SAVINGS', 25000, 'chq', '2026-11-20']]);
  });

  it('keeps a monthly transfer in from an account the forecast doesn’t count as a deposit', () => {
    const items = find(linkedMonthly('usd', 'chq', '15', MONTHS, 100000, 'TRANSFER FROM USD', 'transfer'), 'in');
    expect(summary(items)).toEqual([['personal|TRANSFER FROM USD', 100000, 1200000, '2026-10-15', '2026-11-15']]);
    expect(items[0].accountId).toBe('chq');
  });

  it('marks one with no charge 45 days past when it was expected, going by how far its account is imported', () => {
    const stopped = monthly('visa', '03', ['2026-05', '2026-06', '2026-07'], [-1199], 'SPOTIFY P1A2B3', 'subscriptions');
    // Visa is imported through October: August 3 came and went 82 days before.
    const imported = [...stopped, tx('visa', '2026-10-24', -500, 'TIM HORTONS', 'coffee')];
    const [spotify] = find(imported);
    expect([spotify.nextDate, spotify.looksCancelled]).toEqual(['2026-08-03', true]);
    // Imports that stop in mid-August say nothing yet about a charge due August 3.
    expect(find([...stopped, tx('visa', '2026-08-15', -500, 'TIM HORTONS', 'coffee')])[0].looksCancelled).toBe(false);
    // 45 days past is still not cancelled; 46 is.
    expect(find([...stopped, tx('visa', '2026-09-17', -500, 'TIM HORTONS', 'coffee')])[0].looksCancelled).toBe(false);
    expect(find([...stopped, tx('visa', '2026-09-18', -500, 'TIM HORTONS', 'coffee')])[0].looksCancelled).toBe(true);
  });

  it('marks the merchants the user dismissed', () => {
    const items = find(
      [...monthly('visa', '03', MONTHS, [-1649], 'NETFLIX.COM', 'subscriptions'), ...monthly('visa', '09', MONTHS, [-1199], 'SPOTIFY', 'subscriptions')],
      'out',
      ['NETFLIX COM']
    );
    expect(items.map((r) => [r.key, r.dismissed])).toEqual([
      ['NETFLIX COM', true],
      ['SPOTIFY', false],
    ]);
  });

  it('finds monthly deposits: pay and a business’s sales, not pay drawn from the business', () => {
    const items = find(
      [
        ...monthly('chq', '15', MONTHS, [400000], 'PAYROLL ACME CORP', 'salary'),
        ...monthly('acme-chq', '28', MONTHS.slice(0, 4), [339000], 'E-TRANSFER RECEIVED CLIENT CO', 'biz-sales'),
        ...monthly('chq', '02', MONTHS, [200000], 'TRANSFER FROM ACME', 'owner-draw'),
        ...monthly('visa', '03', MONTHS, [-1649], 'NETFLIX.COM', 'subscriptions'),
      ],
      'in'
    );
    expect(summary(items)).toEqual([
      ['personal|PAYROLL ACME CORP', 400000, 4800000, '2026-10-15', '2026-11-15'],
      ['acme|E TRANSFER RECEIVED', 339000, 4068000, '2026-09-28', '2026-10-28'],
    ]);
    expect(items.every((r) => r.direction === 'in')).toBe(true);
  });

  it('doesn’t find pay every two weeks: only a monthly rhythm', () => {
    const fridays: Transaction[] = [];
    for (let d = Date.UTC(2026, 5, 5); d <= Date.UTC(2026, 9, 23); d += 14 * 86_400_000) {
      fridays.push(tx('chq', new Date(d).toISOString().slice(0, 10), 245000, 'PAYROLL DEPOSIT ACME CORP', 'salary'));
    }
    expect(find(fridays, 'in')).toEqual([]);
  });
});

describe('importedThrough', () => {
  it('is each account’s latest day, up to today', () => {
    const through = importedThrough(
      [tx('chq', '2026-10-01', -1, 'A', null), tx('chq', '2026-10-20', -1, 'A', null), tx('chq', '2026-11-02', -1, 'A', null), tx('visa', '2026-09-30', -1, 'A', null)],
      today
    );
    expect([...through]).toEqual([
      ['chq', '2026-10-20'],
      ['visa', '2026-09-30'],
    ]);
  });
});

describe('recurringTotals', () => {
  it('adds up a month and a year, personal and business apart, without the dismissed or cancelled', () => {
    const item = (id: string, owner: string | null, monthlyCents: number, extra: Partial<RecurringItem> = {}) =>
      ({ id, owner, monthlyCents, dismissed: false, looksCancelled: false, ...extra }) as RecurringItem;
    const totals = recurringTotals([
      item('a', null, 1649),
      item('b', null, 1199),
      item('c', 'acme', 5650),
      item('d', 'side', 1000),
      item('e', null, 9999, { dismissed: true }),
      item('f', 'acme', 9999, { looksCancelled: true }),
    ]);
    expect(totals).toEqual({
      monthly: { personalCents: 2848, businessCents: 6650, totalCents: 9498 },
      yearly: { personalCents: 34176, businessCents: 79800, totalCents: 113976 },
      byBusiness: [
        { businessId: 'acme', monthlyCents: 5650 },
        { businessId: 'side', monthlyCents: 1000 },
      ],
    });
  });
});

describe('unlinkedTransfers', () => {
  it('counts the transfers the forecast leaves out: unlinked, in its accounts, in the last 90 days', () => {
    const rows = [
      tx('chq', '2026-10-20', -100000, 'INTERNET TRANSFER 000000123456', 'transfer'),
      tx('chq', '2026-09-01', -50000, 'PAYMENT TO MORTGAGE', 'transfer'),
      tx('visa', '2026-10-02', 20000, 'PAYMENT THANK YOU', 'cc-payment'),
      // The first day of the 90, and the day before it.
      tx('chq', '2026-07-28', -100, 'TRANSFER', 'transfer'),
      tx('chq', '2026-07-27', -100, 'TRANSFER', 'transfer'),
    ];
    expect(unlinkedTransfers(rows, categories, cashAccountIds, today)).toEqual({ count: 4, outCents: 150100, inCents: 20000, latestDate: '2026-10-20' });
    expect(UNLINKED_TRANSFER_DAYS).toBe(90);
  });

  it('leaves out linked ones, ones with no other side here, splits, other categories, other accounts and the future', () => {
    const rows = [
      tx('chq', '2026-10-20', -100000, 'TRANSFER', 'transfer', { transferId: 'x' }),
      tx('chq', '2026-10-20', -25000, 'Transfer to Savings', 'transfer', { noOtherSide: true }),
      tx('chq', '2026-10-20', -1000, 'TRANSFER', 'transfer', {
        splits: [
          { amountCents: -600, categoryId: 'transfer' },
          { amountCents: -400, categoryId: 'groceries' },
        ],
      }),
      tx('chq', '2026-10-20', -1000, 'LOBLAWS', 'groceries'),
      tx('chq', '2026-10-20', -1000, 'TRANSFER', null),
      tx('tfsa', '2026-10-20', 50000, 'CONTRIBUTION', 'transfer'),
      tx('chq', '2026-10-26', -1000, 'TRANSFER', 'transfer'),
    ];
    expect(unlinkedTransfers(rows, categories, cashAccountIds, today)).toEqual({ count: 0, outCents: 0, inCents: 0, latestDate: null });
  });

  it('are the rows findRecurring doesn’t see: a monthly one is found once marked as having no other side', () => {
    const monthly = (extra: Partial<Transaction>) =>
      ['2026-08-15', '2026-09-15', '2026-10-15'].map((date) => tx('chq', date, -120000, 'MORTGAGE PMT', 'transfer', extra));
    const find = (rows: Transaction[]) => findRecurring({ transactions: rows, categories, accountsById, businesses, cashAccountIds, direction: 'out', today });
    expect(find(monthly({}))).toEqual([]);
    expect(unlinkedTransfers(monthly({}), categories, cashAccountIds, today).count).toBe(3);
    expect(find(monthly({ noOtherSide: true }))).toHaveLength(1);
    expect(unlinkedTransfers(monthly({ noOtherSide: true }), categories, cashAccountIds, today).count).toBe(0);
  });
});

describe('withDismissed', () => {
  it('adds a key once, takes it back out, and keeps the latest within the limit', () => {
    expect(withDismissed(undefined, 'A', true)).toEqual(['A']);
    expect(withDismissed(['A', 'B'], 'A', true)).toEqual(['B', 'A']);
    expect(withDismissed(['A', 'B'], 'A', false)).toEqual(['B']);
    const full = Array.from({ length: MAX_DISMISSED_RECURRING }, (_, i) => `K${i}`);
    const next = withDismissed(full, 'NEW', true);
    expect([next.length, next[0], next[next.length - 1]]).toEqual([MAX_DISMISSED_RECURRING, 'K1', 'NEW']);
  });
});
