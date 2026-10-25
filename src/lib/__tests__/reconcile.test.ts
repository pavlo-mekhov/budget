import { anchorPatch } from '../balances';
import { importRecord } from '../imports';
import { buildPdfTransactions, parseNeoStatement, statementBalanceDate, type NeoStatement, type PdfTextItem } from '../neo-pdf';
import { balanceDelta, balancesFrom, computedBalance, netWorth, reconcileStatements } from '../reconcile';

import statementText from './fixtures/neo-statement.json';

const noon = (date: string) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, 12).getTime();
};
const tx = (accountId: string, date: string, amountCents: number) => ({ accountId, date, amountCents });

describe('computedBalance', () => {
  it('adds the transactions after the balance’s day, not the ones on or before it', () => {
    const chq = { id: 'chq', type: 'chequing' as const, balanceCents: 100000, balanceUpdatedAt: noon('2026-10-03') };
    const rows = [tx('chq', '2026-10-02', -5000), tx('chq', '2026-10-03', -2000), tx('chq', '2026-10-04', -1500), tx('chq', '2026-10-10', 245000), tx('visa', '2026-10-05', -9999)];
    expect(computedBalance(chq, rows)).toEqual({ cents: 100000 - 1500 + 245000, from: '2026-10-03', since: 2, basis: 'entered' });
  });

  it('counts a card’s purchases as more owed and its payments as less', () => {
    const visa = { id: 'visa', type: 'credit' as const, balanceCents: 50000, balanceUpdatedAt: noon('2026-10-01'), balanceAnchor: { cents: 50000, date: '2026-10-01', source: 'ofx' as const } };
    const now = computedBalance(visa, [tx('visa', '2026-10-05', -2500), tx('visa', '2026-10-20', 50000)]);
    expect(now).toEqual({ cents: 50000 + 2500 - 50000, from: '2026-10-01', since: 2, basis: 'statement' });
    expect(balanceDelta({ amountCents: 0 }, 'credit')).toBe(0);
  });

  it('is a PDF statement’s closing balance right after importing it, rows posted after its period included', () => {
    const neo = parseNeoStatement(statementText as PdfTextItem[][]);
    const account = { id: 'neo', type: 'chequing' as const, balanceCents: 0, balanceUpdatedAt: null };
    const patch = anchorPatch(account, { cents: neo.closingCents, date: statementBalanceDate(neo), source: 'pdf' });
    const rows = buildPdfTransactions(neo, 'neo', [], new Set());
    expect(computedBalance({ ...account, ...patch }, rows)).toEqual({ cents: 54920, from: '2027-01-20', since: 0, basis: 'statement' });
  });

  it('has nothing to start from without a date', () => {
    expect(computedBalance({ id: 'x', type: 'chequing', balanceCents: 0, balanceUpdatedAt: null }, [])).toBeNull();
  });
});

describe('reconcileStatements', () => {
  const statement = (date: string, cents: number, createdAt = 0) =>
    importRecord({ accountId: 'neo', format: 'pdf', fileName: `${date}.pdf`, statementBalance: { cents, date } }, [{ date }], date, createdAt)!;

  it('checks each statement against the one before, and finds the gap', () => {
    const neo = { id: 'neo', type: 'chequing' as const };
    const rows = [tx('neo', '2026-09-30', -100), tx('neo', '2026-10-05', -5000), tx('neo', '2026-10-20', 20000), tx('neo', '2026-11-03', -3000)];
    const imports = [statement('2026-09-30', 100000), statement('2026-10-31', 115000), statement('2026-11-30', 110000)];
    // Sep 30 → Oct 31 adds up; Oct 31 → Nov 30 is $20 short: a row is missing.
    expect(reconcileStatements(neo, imports, rows)).toEqual({
      checked: 2,
      mismatches: [{ from: '2026-10-31', to: '2026-11-30', expectedCents: 112000, statedCents: 110000 }],
    });
    expect(reconcileStatements(neo, [imports[0]], rows)).toEqual({ checked: 0, mismatches: [] });
    expect(reconcileStatements({ id: 'other', type: 'chequing' }, imports, rows).checked).toBe(0);
  });

  describe('consecutive PDF statements', () => {
    const neo = { id: 'neo', type: 'chequing' as const };
    const row = (date: string, postedDate: string, amountCents: number, balanceCents: number) => ({ date, postedDate, description: `ROW ${date}`, amountCents, balanceCents, page: 2 });
    const pdf = (from: string, to: string, openingCents: number, rows: NeoStatement['rows']): NeoStatement => {
      const closingCents = rows[rows.length - 1].balanceCents;
      return { from, to, openingCents, closingCents, totalCreditsCents: 0, totalDebitsCents: 0, rows };
    };
    // A ends with a row from Jan 14 posted Jan 15; B starts with one from Jan 15, posted the same day.
    const a = pdf('2026-12-15', '2027-01-14', 80130, [row('2027-01-14', '2027-01-15', -210, 79920)]);
    const b = pdf('2027-01-15', '2027-02-14', 79920, [row('2027-01-15', '2027-01-15', -330, 79590), row('2027-02-01', '2027-02-02', -1000, 78590)]);
    const imported = (s: NeoStatement, createdAt: number, opening = true) =>
      importRecord(
        { accountId: 'neo', format: 'pdf', fileName: `${s.to}.pdf`, statementBalance: { cents: s.closingCents, date: statementBalanceDate(s), ...(opening && { openingCents: s.openingCents }) } },
        s.rows,
        s.to,
        createdAt
      )!;
    const rows = [...buildPdfTransactions(a, 'neo', [], new Set()), ...buildPdfTransactions(b, 'neo', [], new Set())];

    it('dates a balance by the rows’ transaction dates, so the next statement’s first rows come after it', () => {
      expect(statementBalanceDate(a)).toBe('2027-01-14');
      expect(reconcileStatements(neo, [imported(a, 1), imported(b, 2)], rows)).toEqual({ checked: 1, mismatches: [] });
      // Without opening balances, the rows dated between add up too.
      expect(reconcileStatements(neo, [imported(a, 1, false), imported(b, 2, false)], rows)).toEqual({ checked: 1, mismatches: [] });
      // A's balance plus B's rows is B's closing balance.
      const account = { id: 'neo', type: 'chequing' as const, balanceCents: 0, balanceUpdatedAt: null };
      const patch = anchorPatch(account, { cents: a.closingCents, date: statementBalanceDate(a), source: 'pdf' });
      expect(computedBalance({ ...account, ...patch }, rows)).toMatchObject({ cents: 78590, since: 2 });
    });

    it('checks one’s opening balance against the closing balance before it, and finds a gap', () => {
      // A statement between them is missing: B opens at $800.00, not A's $799.20.
      const rowsFrom800 = b.rows.map((r) => ({ ...r, balanceCents: r.balanceCents + 80 }));
      const later = pdf(b.from, b.to, 80000, rowsFrom800);
      expect(reconcileStatements(neo, [imported(a, 1), imported(later, 2)], rows)).toEqual({
        checked: 1,
        mismatches: [{ from: '2027-01-14', to: '2027-02-14', expectedCents: 79920, statedCents: 80000 }],
      });
    });
  });

  it('keeps the most recent import of a day’s statement, whatever order they come in', () => {
    const neo = { id: 'neo', type: 'chequing' as const };
    const rows = [tx('neo', '2026-11-10', -1000)];
    const imports = [statement('2026-10-31', 100000, 3), statement('2026-11-30', 99000), statement('2026-10-31', 90000, 1)];
    expect(reconcileStatements(neo, imports, rows)).toEqual({ checked: 1, mismatches: [] });
    expect(reconcileStatements(neo, [...imports].reverse(), rows)).toEqual({ checked: 1, mismatches: [] });
  });

  it('keeps the statement balance on the import record', () => {
    expect(statement('2026-09-30', 100000).statementBalance).toEqual({ cents: 100000, date: '2026-09-30' });
    expect(importRecord({ accountId: 'a', format: 'csv', fileName: 'x.csv' }, [{ date: '2026-01-01' }], 'i', 0)).not.toHaveProperty('statementBalance');
  });
});

describe('balancesFrom and netWorth', () => {
  it('loads from the earliest balance or statement day', () => {
    expect(balancesFrom([{ balanceUpdatedAt: noon('2026-10-03') }, { balanceUpdatedAt: null }], [{ statementBalance: { cents: 1, date: '2026-09-30' } }, {}])).toBe('2026-09-30');
    expect(balancesFrom([{ balanceUpdatedAt: null }], [])).toBeNull();
  });

  it('sums assets and debts per currency, from balances now where there are some', () => {
    const accounts = [
      { id: 'chq', type: 'chequing' as const, currency: 'CAD' as const, balanceCents: 100000 },
      { id: 'visa', type: 'credit' as const, currency: 'CAD' as const, balanceCents: 20000 },
      { id: 'usd', type: 'savings' as const, currency: 'USD' as const, balanceCents: 5000 },
    ];
    expect(netWorth(accounts, new Map([['chq', 150000]]))).toEqual([
      { currency: 'CAD', assets: 150000, debts: 20000 },
      { currency: 'USD', assets: 5000, debts: 0 },
    ]);
  });
});
