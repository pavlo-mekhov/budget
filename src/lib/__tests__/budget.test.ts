import { averageMonthlyIncome, computeSafeToSpend, summarizeMonth } from '../budget';
import { defaultCategories, DEFAULT_TARGETS } from '../defaults';
import { findDuplicateCharges, generateInsights } from '../insights';
import { detectRecurring, upcomingCharges } from '../recurring';
import type { Profile, Transaction } from '../types';

let n = 0;
const tx = (date: string, amountCents: number, description: string, categoryId: string | null, accountId = 'chq'): Transaction => ({
  id: `t${n++}`,
  accountId,
  date,
  amountCents,
  description,
  categoryId,
  notes: '',
  source: 'manual',
  createdAt: 0,
});

const categories = defaultCategories();
const profile: Profile = { displayName: '', monthlyIncomeCents: null, targets: DEFAULT_TARGETS, createdAt: 0 };

describe('summarizeMonth', () => {
  const txs = [
    tx('2026-10-01', 500000, 'PAYROLL', 'salary'),
    tx('2026-10-01', -185000, 'RENT', 'housing'),
    tx('2026-10-03', -10000, 'LOBLAWS', 'groceries'),
    tx('2026-10-05', 2000, 'LOBLAWS REFUND', 'groceries'),
    tx('2026-10-06', -6000, 'RESTAURANT', 'dining'),
    tx('2026-10-07', -50000, 'TFSA', 'tfsa'),
    tx('2026-10-08', -80000, 'VISA PAYMENT', 'cc-payment'),
    tx('2026-10-09', -1500, 'MYSTERY', null),
    tx('2026-09-30', -99999, 'LAST MONTH', 'dining'),
  ];

  it('splits spending into 50/30/20 groups and ignores transfers', () => {
    const s = summarizeMonth(txs, categories, profile, '2026-10');
    expect(s.incomeCents).toBe(500000);
    expect(s.basisIncomeCents).toBe(500000);
    expect(s.groups.needs.spentCents).toBe(185000 + 10000 - 2000);
    expect(s.groups.needs.targetCents).toBe(250000);
    expect(s.groups.wants.spentCents).toBe(6000);
    expect(s.groups.savings.spentCents).toBe(50000);
    expect(s.uncategorizedOutCents).toBe(1500);
    expect(s.uncategorizedCount).toBe(1);
    expect(s.netCents).toBe(500000 - 193000 - 6000 - 50000 - 1500);
  });

  it('uses planned income as the basis when set', () => {
    const s = summarizeMonth(txs, categories, { ...profile, monthlyIncomeCents: 400000 }, '2026-10');
    expect(s.incomeBasis).toBe('planned');
    expect(s.groups.wants.targetCents).toBe(120000);
  });

  it('budgets from average income mid-month when that is higher', () => {
    const s = summarizeMonth(txs, categories, profile, '2026-10', 650000);
    expect(s.incomeBasis).toBe('average');
    expect(s.basisIncomeCents).toBe(650000);
    expect(summarizeMonth(txs, categories, profile, '2026-10', 100000).incomeBasis).toBe('actual');
  });

  it('averages income over the months imported', () => {
    const history = [
      tx('2026-07-03', 245000, 'PAYROLL', 'salary'),
      tx('2026-07-17', 245000, 'PAYROLL', 'salary'),
      tx('2026-07-31', 245000, 'PAYROLL', 'salary'),
      tx('2026-08-14', 245000, 'PAYROLL', 'salary'),
      tx('2026-08-28', 245000, 'PAYROLL', 'salary'),
    ];
    expect(averageMonthlyIncome(history, categories, ['2026-08', '2026-07', '2026-06'])).toBe(612500);
    expect(averageMonthlyIncome([], categories, ['2026-08'])).toBeNull();
  });

  it('counts a month imported but with no income as zero, and skips only months not imported yet', () => {
    const irregular = [
      tx('2026-08-03', 600000, 'CLIENT PAYMENT', 'salary'),
      tx('2026-09-04', -4500, 'LOBLAWS', 'groceries'),
      tx('2026-10-28', -3000, 'RESTAURANT', 'dining'),
    ];
    // Planning November: $6,000 in August, nothing in September or October.
    expect(averageMonthlyIncome(irregular, categories, ['2026-10', '2026-09', '2026-08'])).toBe(200000);
    // July has no rows at all (before the first import), so it isn't a month of zero.
    expect(averageMonthlyIncome(irregular, categories, ['2026-09', '2026-08', '2026-07'])).toBe(300000);
    // No income anywhere: nothing says where it would land, so unknown.
    expect(averageMonthlyIncome(irregular.slice(1), categories, ['2026-10', '2026-09'])).toBeNull();
  });

  it('skips a month with only another account’s rows, before the account income lands in was imported', () => {
    const history = [
      tx('2026-08-05', -4500, 'LOBLAWS', 'groceries', 'visa'),
      tx('2026-09-05', -3000, 'RESTAURANT', 'dining', 'visa'),
      tx('2026-09-04', 300000, 'PAYROLL', 'salary'),
      tx('2026-10-05', -2500, 'LOBLAWS', 'groceries', 'visa'),
      tx('2026-10-30', 300000, 'PAYROLL', 'salary'),
    ];
    // Planning November: chequing's history starts in September, so August's card rows aren't a month of no pay.
    expect(averageMonthlyIncome(history, categories, ['2026-10', '2026-09', '2026-08'])).toBe(300000);
    // Once chequing's rows cover a month, no pay in it counts as zero.
    const withChequing = [...history, tx('2026-08-03', -1500, 'FEE', 'fees')];
    expect(averageMonthlyIncome(withChequing, categories, ['2026-10', '2026-09', '2026-08'])).toBe(200000);
  });

  it('skips a month an account income lands in covers only part of, at either end of its history', () => {
    // Planning November: chequing's download starts on Aug 20, after August's payday on the 15th.
    const pay = ['2026-09-15', '2026-10-15'].map((d) => tx(d, 500000, 'PAYROLL', 'salary'));
    const fromAug20 = [tx('2026-08-20', -1500, 'FEE', 'fees'), ...pay, tx('2026-10-31', -2000, 'LOBLAWS', 'groceries'), tx('2026-11-02', -800, 'COFFEE', 'coffee')];
    expect(averageMonthlyIncome(fromAug20, categories, ['2026-10', '2026-09', '2026-08'])).toBe(500000);
    // From Aug 6 it covers August, near enough, and no pay in it counts as zero.
    expect(averageMonthlyIncome([tx('2026-08-06', -1500, 'FEE', 'fees'), ...fromAug20], categories, ['2026-10', '2026-09', '2026-08'])).toBe(333333);
    // The last import stopped on Oct 10, before October's payday: October isn't a month of no pay.
    const toOct10 = [tx('2026-09-01', -1500, 'FEE', 'fees'), pay[0], tx('2026-10-10', -2000, 'LOBLAWS', 'groceries')];
    expect(averageMonthlyIncome(toOct10, categories, ['2026-10', '2026-09', '2026-08'])).toBe(500000);
    // Through Oct 25 it covers October.
    expect(averageMonthlyIncome([...toOct10, tx('2026-10-25', -900, 'FEE', 'fees')], categories, ['2026-10', '2026-09', '2026-08'])).toBe(250000);
  });

  it('doesn’t take a card with a little cashback for an account income lands in', () => {
    // Planning November: the Visa is imported from Aug 1 and has one $12 cashback credit; pay lands in
    // chequing, first imported from Oct 1. August and September aren't months of no pay.
    const history = [
      tx('2026-08-01', -4500, 'LOBLAWS', 'groceries', 'visa'),
      tx('2026-09-12', -3000, 'RESTAURANT', 'dining', 'visa'),
      tx('2026-10-15', 1200, 'CASHBACK REWARD', 'other-income', 'visa'),
      tx('2026-11-12', -2500, 'LOBLAWS', 'groceries', 'visa'),
      tx('2026-10-01', -1500, 'FEE', 'fees'),
      ...['2026-10-03', '2026-10-17', '2026-10-31'].map((d) => tx(d, 200000, 'PAYROLL', 'salary')),
    ];
    expect(averageMonthlyIncome(history, categories, ['2026-10', '2026-09', '2026-08'])).toBe(601200);
    // Pay split between two accounts: both say whether a month was imported.
    const split = [
      tx('2026-08-03', 150000, 'PAYROLL', 'salary', 'neo'),
      tx('2026-09-30', -900, 'FEE', 'fees', 'neo'),
      tx('2026-10-01', -1500, 'FEE', 'fees'),
      tx('2026-10-03', 450000, 'PAYROLL', 'salary'),
      tx('2026-10-31', -2000, 'LOBLAWS', 'groceries'),
    ];
    expect(averageMonthlyIncome(split, categories, ['2026-10', '2026-09', '2026-08'])).toBe(200000);
  });

  describe('with import records', () => {
    const months = ['2026-10', '2026-09', '2026-08'];
    const imported = (from: string, to: string, accountId = 'chq') => ({ accountId, from, to });
    const pay = ['2026-08-25', '2026-09-25'].map((d) => tx(d, 300000, 'PAYROLL', 'salary'));

    it('leaves out a month the pay account’s imports skip part of, not counting it as no pay', () => {
      // Imported Aug 1–Oct 20, then a month-to-date download Nov 1–11: October 25's pay was never imported.
      const rows = [tx('2026-08-01', -1500, 'FEE', 'fees'), ...pay, tx('2026-10-20', -2000, 'LOBLAWS', 'groceries'), tx('2026-11-11', -800, 'COFFEE', 'coffee')];
      const imports = [imported('2026-08-01', '2026-10-20'), imported('2026-11-01', '2026-11-11')];
      expect(averageMonthlyIncome(rows, categories, months, imports)).toBe(300000);
      // The rows alone span August to November, so without the records October would be $0.
      expect(averageMonthlyIncome(rows, categories, months)).toBe(200000);
    });

    it('doesn’t take a row added by hand or an added transfer side after the last statement for imported days', () => {
      const rows = [
        tx('2026-08-01', -1500, 'FEE', 'fees'),
        ...pay,
        tx('2026-10-20', -2000, 'LOBLAWS', 'groceries'),
        { ...tx('2026-11-03', -4000, 'CASH', 'dining'), source: 'manual' as const },
        { ...tx('2026-11-04', 50000, 'Transfer from Visa', 'transfer'), source: 'transfer' as const },
      ];
      expect(averageMonthlyIncome(rows, categories, months, [imported('2026-08-01', '2026-10-20')])).toBe(300000);
    });

    it('counts a month the imports cover with no income in it as zero, across a few quiet days between files', () => {
      const rows = [tx('2026-08-03', -1500, 'FEE', 'fees'), tx('2026-08-12', 600000, 'CLIENT PAYMENT', 'salary'), tx('2026-10-28', -3000, 'RESTAURANT', 'dining')];
      // August's statement's last row is on the 29th and September's first on the 2nd: no gap worth the name.
      const imports = [imported('2026-08-03', '2026-08-29'), imported('2026-09-02', '2026-10-28')];
      expect(averageMonthlyIncome(rows, categories, months, imports)).toBe(200000);
    });

    it('goes by the rows when the pay account has no import records (imported before they existed)', () => {
      const rows = [tx('2026-08-01', -1500, 'FEE', 'fees'), ...pay, tx('2026-10-28', -2000, 'LOBLAWS', 'groceries')];
      // Only the Visa has records: chequing's rows, Aug 1 to Oct 28, cover October, which had no pay.
      expect(averageMonthlyIncome(rows, categories, months, [imported('2026-08-01', '2026-08-20', 'visa')])).toBe(200000);
      expect(averageMonthlyIncome(rows, categories, months, [])).toBe(200000);
    });
  });

  it('computes safe-to-spend with upcoming bills and days left', () => {
    const s = summarizeMonth(txs, categories, profile, '2026-10');
    const safe = computeSafeToSpend(s, 10000, '2026-10-12');
    // 80% of 5000 = 4000; spent 1930 + 60 + 15 = 2005; minus 100 upcoming
    expect(safe.spendableCents).toBe(400000);
    expect(safe.spentCents).toBe(200500);
    expect(safe.safeToSpendCents).toBe(400000 - 200500 - 10000);
    expect(safe.daysLeft).toBe(20);
    expect(safe.perDayCents).toBe(Math.floor(189500 / 20));
  });
});

describe('recurring + upcoming', () => {
  const history = [
    tx('2026-08-03', -1649, 'NETFLIX.COM', 'subscriptions'),
    tx('2026-09-03', -1649, 'NETFLIX.COM', 'subscriptions'),
    tx('2026-08-20', -8500, 'ROGERS', 'phone-internet'),
    tx('2026-09-21', -8500, 'ROGERS', 'phone-internet'),
    tx('2026-10-20', -8500, 'ROGERS', 'phone-internet'),
    // weekly coffee: not a bill
    ...['2026-08-01', '2026-08-08', '2026-08-15', '2026-09-01', '2026-09-08', '2026-09-15'].map((d) => tx(d, -245, 'TIM HORTONS', 'coffee')),
  ];

  it('detects monthly charges but not frequent spending', () => {
    const r = detectRecurring(history);
    expect(r.map((x) => x.key).sort()).toEqual(['NETFLIX COM', 'ROGERS']);
  });

  it('lists bills still to come this month', () => {
    const r = detectRecurring(history);
    const up = upcomingCharges(r, '2026-10', '2026-10-01');
    expect(up.map((u) => [u.key, u.expectedDate])).toEqual([['NETFLIX COM', '2026-10-03']]);
    // Netflix was due on the 3rd; by the 10th we stop assuming it's coming.
    expect(upcomingCharges(r, '2026-10', '2026-10-10')).toEqual([]);
  });

  it('detects a bill paid either side of the month boundary', () => {
    const rent = ['2026-06-30', '2026-07-31', '2026-09-01', '2026-10-01'].map((d) => tx(d, -200000, 'LANDLORD RENT PAP', 'housing'));
    const [found] = detectRecurring(rent);
    expect(found).toMatchObject({ key: 'LANDLORD RENT PAP', amountCents: 200000, dayOfMonth: 1 });
    // Each payment counts for the month it's due in: June 30 paid July's, July 31 August's.
    expect(found.months).toEqual(['2026-07', '2026-08', '2026-09', '2026-10']);
    expect(upcomingCharges([found], '2026-11', '2026-11-01').map((u) => u.expectedDate)).toEqual(['2026-11-01']);
    // Paid early on October 31: November's is in, so it isn't still to come.
    const early = ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-10-31'].map((d) => tx(d, -200000, 'LANDLORD RENT PAP', 'housing'));
    expect(detectRecurring(early)[0].months).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11']);
    expect(upcomingCharges(detectRecurring(early), '2026-11', '2026-11-01')).toEqual([]);
  });

  it('detects a bill usually on the last day that sometimes slips into the next month', () => {
    const phone = ['2026-06-30', '2026-08-01', '2026-08-31', '2026-09-30', '2026-11-01'].map((d) => tx(d, -6500, 'BELL MOBILITY', 'phone-internet'));
    const [found] = detectRecurring(phone);
    expect(found.dayOfMonth).toBe(31);
    expect(found.months).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-10']);
  });
});

describe('insights', () => {
  it('flags duplicate charges within two days', () => {
    const a = tx('2026-10-04', -4999, 'AMAZON.CA', 'shopping');
    const b = tx('2026-10-05', -4999, 'AMAZON.CA', 'shopping');
    const c = tx('2026-10-20', -4999, 'AMAZON.CA', 'shopping');
    const small = [tx('2026-10-04', -210, 'TIM HORTONS', 'coffee'), tx('2026-10-04', -210, 'TIM HORTONS', 'coffee')];
    const pairs = findDuplicateCharges([a, b, c, ...small], new Set(['transfer', 'cc-payment']));
    expect(pairs.map((p) => [p.a.id, p.b.id])).toEqual([[a.id, b.id]]);
    expect(findDuplicateCharges([a, { ...b, notDuplicate: true }], new Set())).toEqual([]);
  });

  it('reports over-limit categories and savings streaks', () => {
    const cats = categories.map((c) => (c.id === 'dining' ? { ...c, monthlyLimitCents: 20000 } : c));
    const txs = [
      tx('2026-09-01', 500000, 'PAYROLL', 'salary'),
      tx('2026-09-02', -100000, 'TFSA', 'tfsa'),
      tx('2026-10-01', 500000, 'PAYROLL', 'salary'),
      tx('2026-10-02', -25000, 'RESTAURANT', 'dining'),
    ];
    const insights = generateInsights({ transactions: txs, categories: cats, profile, month: '2026-10', recurring: [] });
    const kinds = insights.map((i) => [i.kind, i.severity]);
    expect(kinds).toContainEqual(['over-limit', 'critical']);
    expect(kinds).toContainEqual(['savings-streak', 'good']);
    expect(insights[0].severity).toBe('critical');
  });
});
