import { categorize, normalizeDescription, rulePatternFor } from '../categorize';
import { applyMapping, buildTransactions, detectMapping, parseCsvText } from '../csv';
import { defaultCategories } from '../defaults';
import type { Rule } from '../types';

const validIds = new Set(defaultCategories().map((c) => c.id));

describe('normalizeDescription', () => {
  it('strips noise, store numbers and province codes', () => {
    expect(normalizeDescription('TST* Tim Hortons #1234 Toronto ON')).toBe('TIM HORTONS TORONTO');
    expect(normalizeDescription('POS PURCHASE   LOBLAWS 1029')).toBe('LOBLAWS');
    expect(normalizeDescription('Café Olimpico Montréal QC')).toBe('CAFE OLIMPICO MONTREAL');
  });
});

describe('categorize', () => {
  const c = (d: string, amount = -1000, rules: Rule[] = []) => categorize(d, amount, rules, validIds).categoryId;

  it('uses Canadian merchant keywords', () => {
    expect(c('LOBLAWS #1029 TORONTO ON')).toBe('groceries');
    expect(c('TIM HORTONS #2231')).toBe('coffee');
    expect(c('PRESTO AUTOLOAD')).toBe('transit');
    expect(c('ROGERS ******1234')).toBe('phone-internet');
    expect(c('NETFLIX.COM')).toBe('subscriptions');
  });

  it('prefers the longest keyword', () => {
    expect(c('PETRO-CANADA GAS BAR 123')).toBe('gas-auto');
    expect(c('UBER EATS TORONTO')).toBe('dining');
    expect(c('UBER TRIP HELP.UBER.COM')).toBe('transit');
    expect(c('AMAZON PRIME*AB12C')).toBe('subscriptions');
    expect(c('AMZN MKTP CA*2K3')).toBe('shopping');
  });

  it('matches whole words only', () => {
    expect(c('PARENT TEACHER ASSOC')).toBeNull(); // not "RENT"
    expect(c('CURRENT ACCOUNT')).toBeNull();
  });

  it('treats inflows differently from outflows', () => {
    expect(c('PAYROLL DEPOSIT ACME CORP', 245000)).toBe('salary');
    expect(c('PAYMENT - THANK YOU', 50000)).toBe('cc-payment');
    expect(c('TD VISA PAYMENT', -50000)).toBe('cc-payment');
    expect(c('INTEREST', 312)).toBe('other-income');
    expect(c('INTEREST CHARGE', -1234)).toBe('fees');
    expect(c('MYSTERY DEPOSIT', 1000)).toBeNull();
  });

  it('leaves e-transfers for the user to decide', () => {
    expect(c('INTERAC E-TRANSFER TO JOHN SMITH')).toBeNull();
  });

  it('lets user rules win, longest first', () => {
    const rules: Rule[] = [
      { id: '1', pattern: 'COSTCO', categoryId: 'shopping', createdAt: 0 },
      { id: '2', pattern: 'E TRANSFER JOHN SMITH', categoryId: 'housing', createdAt: 0 },
    ];
    expect(c('COSTCO WHOLESALE #540', -10000, rules)).toBe('shopping');
    expect(c('E-TRANSFER JOHN SMITH', -185000, rules)).toBe('housing');
  });

  it('ignores rules pointing at deleted categories', () => {
    const rules: Rule[] = [{ id: '1', pattern: 'LOBLAWS', categoryId: 'gone', createdAt: 0 }];
    expect(c('LOBLAWS', -1000, rules)).toBe('groceries');
  });
});

describe('rulePatternFor', () => {
  it('suggests a short merchant pattern', () => {
    expect(rulePatternFor('TIM HORTONS #2231 TORONTO ON')).toBe('TIM HORTONS');
    expect(rulePatternFor('E-TRANSFER SENT JOHN SMITH 9f8a')).toBe('E TRANSFER SENT JOHN');
  });
});

describe('CSV import', () => {
  it('detects a headered single-amount file (RBC style, two description columns)', () => {
    const csv = [
      '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"',
      'Chequing,01234-5678901,10/3/2026,,"TIM HORTONS #2231","TORONTO ON",-2.45,',
      'Chequing,01234-5678901,10/14/2026,,"PAYROLL","ACME CORP",2450.00,',
    ].join('\n');
    const parsed = parseCsvText(csv);
    const m = detectMapping(parsed);
    expect(m.hasHeader).toBe(true);
    expect(m.dateColumn).toBe(2);
    expect(m.descriptionColumns).toEqual([4, 5]);
    expect(m.amountMode).toBe('single');
    expect(m.amountColumn).toBe(6);
    expect(m.dateFormat).toBe('MDY');

    const rows = applyMapping(parsed, m);
    expect(rows.map((r) => [r.date, r.description, r.amountCents])).toEqual([
      ['2026-10-03', 'TIM HORTONS #2231 TORONTO ON', -245],
      ['2026-10-14', 'PAYROLL ACME CORP', 245000],
    ]);
  });

  it('detects a header-less debit/credit file (TD style)', () => {
    const csv = [
      '10/01/2026,RENT E-TRANSFER,1850.00,,4210.55',
      '10/02/2026,LOBLAWS #1029,86.12,,4124.43',
      '10/14/2026,PAYROLL DEP ACME,,2450.00,6574.43',
    ].join('\n');
    const parsed = parseCsvText(csv);
    const m = detectMapping(parsed);
    expect(m.hasHeader).toBe(false);
    expect(m.dateColumn).toBe(0);
    expect(m.descriptionColumns).toEqual([1]);
    expect(m.amountMode).toBe('split');
    expect([m.debitColumn, m.creditColumn]).toEqual([2, 3]);
    expect(applyMapping(parsed, m).map((r) => r.amountCents)).toEqual([-185000, -8612, 245000]);
  });

  it('flips credit card exports that list purchases as positive', () => {
    const csv = ['Date,Description,Amount', '2026-10-02,NETFLIX.COM,16.49', '2026-10-03,AMAZON.CA,42.10', '2026-10-05,PAYMENT THANK YOU,-500.00'].join('\n');
    const parsed = parseCsvText(csv);
    const m = detectMapping(parsed, 'credit');
    expect(m.invertAmounts).toBe(true);
    expect(applyMapping(parsed, m).map((r) => r.amountCents)).toEqual([-1649, -4210, 50000]);
  });

  it('keeps a flipped $0.00 row as 0, not -0 (Firestore stores -0 as a double, which the rules reject)', () => {
    const csv = ['Date,Description,Amount', '2026-10-02,NETFLIX.COM,16.49', '2026-10-03,AMAZON.CA,42.10', '2026-10-04,ANNUAL FEE WAIVED,0.00'].join('\n');
    const parsed = parseCsvText(csv);
    const m = detectMapping(parsed, 'credit');
    expect(m.invertAmounts).toBe(true);
    const amounts = buildTransactions(applyMapping(parsed, m), 'visa', [], validIds).map((t) => t.amountCents);
    expect(amounts).toHaveLength(3);
    expect(amounts.some((a) => Object.is(a, -0))).toBe(false);
  });

  it('reports bad rows instead of guessing', () => {
    const csv = ['Date,Description,Amount', '2026-10-02,NETFLIX.COM,-16.49', 'garbage,THING,-1.00', '2026-10-03,,-3.00'].join('\n');
    const parsed = parseCsvText(csv);
    const rows = applyMapping(parsed, detectMapping(parsed));
    expect(rows.map((r) => r.error === null)).toEqual([true, false, false]);
  });

  it('builds stable, de-duplicated IDs', () => {
    const csv = ['Date,Description,Amount', '2026-10-02,TIM HORTONS,-2.10', '2026-10-02,TIM HORTONS,-2.10', '2026-10-03,LOBLAWS,-50.00'].join('\n');
    const parsed = parseCsvText(csv);
    const rows = applyMapping(parsed, detectMapping(parsed));
    const first = buildTransactions(rows, 'acct1', [], validIds);
    const again = buildTransactions(rows, 'acct1', [], validIds);
    expect(first).toHaveLength(3);
    expect(new Set(first.map((t) => t.id)).size).toBe(3);
    expect(again.map((t) => t.id)).toEqual(first.map((t) => t.id));
    expect(buildTransactions(rows, 'acct2', [], validIds)[0].id).not.toBe(first[0].id);
    expect(first.map((t) => t.categoryId)).toEqual(['coffee', 'coffee', 'groceries']);
  });
});
