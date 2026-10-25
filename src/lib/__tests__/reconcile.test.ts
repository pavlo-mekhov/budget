import { anchorPatch } from '../balances';
import { importRecord } from '../imports';
import { buildPdfTransactions, parseNeoStatement, statementBalanceDate, type PdfTextItem } from '../neo-pdf';
import { balanceDelta, balancesFrom, computedBalance, netWorth, reconcileStatements } from '../reconcile';

import statementText from './fixtures/neo-statement.json';

const noon = (date: string) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d, 12).getTime();
};
const tx = (accountId: string, date: string, amountCents: number, postedDate?: string) => ({ accountId, date, amountCents, ...(postedDate && { postedDate }) });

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

  it('goes by the day a row posted: one bought before the balance’s day but posted after is added', () => {
    const chq = { id: 'chq', type: 'chequing' as const, balanceCents: 100000, balanceUpdatedAt: noon('2026-10-03') };
    const rows = [tx('chq', '2026-10-02', -5000, '2026-10-04'), tx('chq', '2026-10-01', -2000, '2026-10-03')];
    expect(computedBalance(chq, rows)).toMatchObject({ cents: 95000, since: 1 });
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

  it('puts a row in the statement it posted in, not the one its transaction date falls in', () => {
    const neo = { id: 'neo', type: 'chequing' as const };
    // Bought Oct 31, posted Nov 2: on the November statement, not October's.
    const rows = [tx('neo', '2026-10-31', -5000, '2026-11-02'), tx('neo', '2026-11-10', -1000)];
    const imports = [statement('2026-10-31', 100000), statement('2026-11-30', 94000)];
    expect(reconcileStatements(neo, imports, rows)).toEqual({ checked: 1, mismatches: [] });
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
  it('loads from a month before the earliest balance or statement day, for rows posted after it but dated before', () => {
    expect(balancesFrom([{ balanceUpdatedAt: noon('2026-10-03') }, { balanceUpdatedAt: null }], [{ statementBalance: { cents: 1, date: '2026-09-30' } }, {}])).toBe('2026-08-01');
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
