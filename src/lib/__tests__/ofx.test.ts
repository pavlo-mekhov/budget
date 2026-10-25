import { readFileSync } from 'fs';
import { join } from 'path';

import { anchorPatch, storedBalanceCents } from '../balances';
import { defaultCategories } from '../defaults';
import { findCrossFormatRows } from '../imports';
import { accountFor, accountLast4, buildOfxTransactions, looksLikeOfx, parseOfx, parseOfxDate } from '../ofx';
import type { NewTransaction, Transaction } from '../types';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name), 'utf8');
const validIds = new Set(defaultCategories().map((c) => c.id));

describe('parseOfx', () => {
  it('reads an OFX 1.x (SGML) statement, where values have no closing tags', () => {
    const text = fixture('chequing-v1.ofx');
    expect(looksLikeOfx(text)).toBe(true);
    const [s] = parseOfx(text);
    expect(s).toMatchObject({ accountId: '00000-1112223334', kind: 'bank', currency: 'CAD', ledgerBalance: { cents: 421055, date: '2026-09-30' } });
    expect(s.transactions).toEqual([
      // An empty <MEMO> doesn't swallow the fields after it.
      { date: '2026-09-02', amountCents: -8612, fitId: '90000000001', name: 'LOBLAWS #1029', memo: '' },
      { date: '2026-09-05', amountCents: 245000, fitId: '90000000002', name: 'PAYROLL ACME CORP', memo: '' },
      // The day as written, whatever the time zone after it.
      { date: '2026-09-14', amountCents: -185000, fitId: '90000000003', name: 'E-TRANSFER JANE & CO', memo: 'Rent for September' },
      { date: '2026-09-20', amountCents: -210, fitId: '90000000004', name: 'TIM HORTONS #2231 TOR', memo: 'TIM HORTONS #2231 TORONTO ON' },
    ]);
  });

  it('reads an OFX 2.x (XML) credit card statement, as QFX downloads are', () => {
    const [s] = parseOfx(fixture('visa-v2.qfx'));
    expect(s).toMatchObject({ accountId: '4500XXXXXXXX9876', kind: 'credit', currency: 'CAD', ledgerBalance: { cents: -128430, date: '2026-09-30' } });
    expect(s.transactions.map((t) => [t.date, t.amountCents, t.name, t.memo])).toEqual([
      ['2026-09-03', -1649, 'NETFLIX.COM', ''],
      ['2026-09-10', -210, 'TIM HORTONS', ''],
      ['2026-09-10', -210, 'TIM HORTONS', ''],
      ['2026-09-25', 50000, 'PAYMENT - THANK YOU', ''],
      [null, -500, 'BAD DATE', ''],
    ]);
  });

  it('reads every statement in a QBO download holding two accounts', () => {
    const qbo = [
      'OFXHEADER:100',
      'DATA:OFXSGML',
      '',
      '<OFX><SIGNONMSGSRSV1><SONRS><INTU.BID>3000</SONRS></SIGNONMSGSRSV1><BANKMSGSRSV1>',
      '<STMTTRNRS><STMTRS><CURDEF>CAD<BANKACCTFROM><ACCTID>111222333<ACCTTYPE>CHECKING</BANKACCTFROM>',
      '<BANKTRANLIST><STMTTRN><DTPOSTED>20261001<TRNAMT>-10.00<FITID>A1<NAME>ONE</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS>',
      '<STMTTRNRS><STMTRS><CURDEF>CAD<BANKACCTFROM><ACCTID>444555666<ACCTTYPE>SAVINGS</BANKACCTFROM>',
      '<BANKTRANLIST><STMTTRN><DTPOSTED>20261002<TRNAMT>25.00<FITID>B1<NAME>TWO</STMTTRN></BANKTRANLIST>',
      '<LEDGERBAL><BALAMT>1000.00<DTASOF>20261002</LEDGERBAL></STMTRS></STMTTRNRS>',
      '</BANKMSGSRSV1></OFX>',
    ].join('\r\n');
    const statements = parseOfx(qbo);
    expect(statements.map((s) => [s.accountId, s.transactions.map((t) => t.name), s.ledgerBalance])).toEqual([
      ['111222333', ['ONE'], null],
      ['444555666', ['TWO'], { cents: 100000, date: '2026-10-02' }],
    ]);
  });

  it('says why a file has nothing to import', () => {
    expect(() => parseOfx('<OFX><INVSTMTMSGSRSV1><INVSTMTTRNRS><INVSTMTRS></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1></OFX>')).toThrow(/investment/);
    expect(() => parseOfx('<OFX><SIGNONMSGSRSV1></SIGNONMSGSRSV1></OFX>')).toThrow(/No bank or credit card statement/);
  });

  it('tells OFX from CSV', () => {
    expect(looksLikeOfx('Date,Description,Amount\n2026-10-02,A,-1.00')).toBe(false);
    expect(looksLikeOfx('<?xml version="1.0"?>\n<?OFX OFXHEADER="200"?>\n<OFX>')).toBe(true);
  });

  it('reads only real dates, from the first 8 digits', () => {
    expect(parseOfxDate('20261231235959.999[-12:BIT]')).toBe('2026-12-31');
    expect(parseOfxDate('20260231')).toBeNull();
    expect(parseOfxDate('2026-09-01')).toBeNull();
    expect(parseOfxDate(null)).toBeNull();
  });
});

describe('buildOfxTransactions', () => {
  it('uses the bank’s FITID for the ID, and keeps a repeated FITID apart', () => {
    const [s] = parseOfx(fixture('visa-v2.qfx'));
    const { transactions, errors } = buildOfxTransactions(s, 'visa', [], validIds, false);
    expect(transactions).toHaveLength(4);
    expect(errors).toEqual([{ index: 4, error: 'Can’t read the date' }]);
    expect(new Set(transactions.map((t) => t.id)).size).toBe(4);
    expect(transactions.every((t) => t.id.startsWith('ofx-') && t.source === 'ofx')).toBe(true);
    // The same FITID downloaded again in a later, overlapping file gets the same ID.
    const again = buildOfxTransactions(parseOfx(fixture('visa-v2.qfx'))[0], 'visa', [], validIds, false).transactions;
    expect(again.map((t) => t.id)).toEqual(transactions.map((t) => t.id));
    expect(buildOfxTransactions(s, 'other', [], validIds, false).transactions[0].id).not.toBe(transactions[0].id);
  });

  it('joins NAME and MEMO without repeating, and categorizes', () => {
    const [s] = parseOfx(fixture('chequing-v1.ofx'));
    const { transactions } = buildOfxTransactions(s, 'chq', [], validIds, false);
    expect(transactions.map((t) => [t.description, t.categoryId])).toEqual([
      ['LOBLAWS #1029', 'groceries'],
      ['PAYROLL ACME CORP', 'salary'],
      ['E-TRANSFER JANE & CO Rent for September', null],
      // A MEMO that spells out a cut-off NAME replaces it.
      ['TIM HORTONS #2231 TORONTO ON', 'coffee'],
    ]);
  });

  it('flips signs on request, without making -0', () => {
    const [s] = parseOfx('<OFX><STMTRS><BANKACCTFROM><ACCTID>1234</BANKACCTFROM><STMTTRN><DTPOSTED>20261001<TRNAMT>12.00<FITID>1<NAME>A</STMTTRN><STMTTRN><DTPOSTED>20261001<TRNAMT>0.00<FITID>2<NAME>B</STMTTRN></STMTRS></OFX>');
    const amounts = buildOfxTransactions(s, 'a', [], validIds, true).transactions.map((t) => t.amountCents);
    expect(amounts).toEqual([-1200, 0]);
    expect(Object.is(amounts[1], -0)).toBe(false);
  });
});

describe('account numbers', () => {
  it('keeps only the last 4 digits', () => {
    expect(accountLast4('00000-1112223334')).toBe('3334');
    expect(accountLast4('4500XXXXXXXX9876')).toBe('9876');
    expect(accountLast4('12')).toBeNull();
  });

  it('picks the one account with those digits', () => {
    const [s] = parseOfx(fixture('visa-v2.qfx'));
    expect(accountFor(s, [{ id: 'chq', accountNumberLast4: '3334' }, { id: 'visa', accountNumberLast4: '9876' }])).toBe('visa');
    expect(accountFor(s, [{ id: 'chq' }])).toBeNull();
    // Two accounts at different banks can end the same way: don't guess.
    expect(accountFor(s, [{ id: 'a', accountNumberLast4: '9876' }, { id: 'b', accountNumberLast4: '9876' }])).toBeNull();
  });
});

describe('statement balances', () => {
  it('stores what a card owes as a positive number', () => {
    expect(storedBalanceCents(-128430, 'credit', false)).toBe(128430);
    expect(storedBalanceCents(-50000, 'loan', false)).toBe(50000);
    expect(storedBalanceCents(421055, 'chequing', false)).toBe(421055);
    // A file whose signs are flipped has its balance flipped the same way.
    expect(storedBalanceCents(128430, 'credit', true)).toBe(128430);
    expect(Object.is(storedBalanceCents(0, 'credit', false), -0)).toBe(false);
  });

  it('updates the balance only from a statement newer than the one entered', () => {
    const anchor = { cents: 128430, date: '2026-09-30', source: 'ofx' as const };
    const enteredOn = (y: number, m: number, d: number) => new Date(y, m - 1, d, 18).getTime();
    expect(anchorPatch({ balanceUpdatedAt: null }, anchor)).toEqual({ balanceAnchor: anchor, balanceCents: 128430, balanceUpdatedAt: new Date(2026, 8, 30, 12).getTime() });
    expect(anchorPatch({ balanceUpdatedAt: enteredOn(2026, 9, 15) }, anchor)?.balanceCents).toBe(128430);
    // Typed on the statement's day or after: the typed balance stays, the anchor is still saved.
    expect(anchorPatch({ balanceUpdatedAt: enteredOn(2026, 9, 30) }, anchor)).toEqual({ balanceAnchor: anchor });
    expect(anchorPatch({ balanceUpdatedAt: enteredOn(2026, 10, 3) }, anchor)).toEqual({ balanceAnchor: anchor });
    // An older statement imported late changes nothing.
    expect(anchorPatch({ balanceUpdatedAt: null, balanceAnchor: { ...anchor, date: '2026-10-31' } }, anchor)).toBeNull();
  });
});

describe('findCrossFormatRows', () => {
  const row = (id: string, source: Transaction['source'], date: string, amountCents: number, accountId = 'chq'): Transaction => ({
    id,
    accountId,
    date,
    amountCents,
    description: id,
    categoryId: null,
    notes: '',
    source,
    createdAt: 0,
  });
  const incoming = (txs: Transaction[]): NewTransaction[] => txs.map(({ createdAt: _, ...t }) => t);

  it('skips OFX rows already imported from a CSV on the same day for the same amount, one for one', () => {
    const stored = [row('c1', 'csv', '2026-09-30', -6000), row('c2', 'csv', '2026-10-01', -330), row('c3', 'csv', '2026-10-01', -330)];
    const file = incoming([
      row('o1', 'ofx', '2026-09-30', -6000),
      // Three fares in the file, two imported before: one is new.
      row('o2', 'ofx', '2026-10-01', -330),
      row('o3', 'ofx', '2026-10-01', -330),
      row('o4', 'ofx', '2026-10-01', -330),
      row('o5', 'ofx', '2026-10-02', -1649),
    ]);
    expect(findCrossFormatRows(file, stored)).toEqual(new Set(['o1', 'o2', 'o3']));
  });

  it('works the other way round, and ignores the same format, other accounts and rows added by hand', () => {
    const stored = [row('o1', 'ofx', '2026-09-30', -6000), row('c9', 'csv', '2026-09-30', -210), row('v1', 'ofx', '2026-09-30', -210, 'visa'), row('m1', 'manual', '2026-09-30', -500)];
    const file = incoming([row('c1', 'csv', '2026-09-30', -6000), row('c2', 'csv', '2026-09-30', -210), row('c3', 'csv', '2026-09-30', -500)]);
    expect(findCrossFormatRows(file, stored)).toEqual(new Set(['c1']));
  });

  it('leaves rows whose own ID is stored to the ID check', () => {
    const stored = [row('o1', 'ofx', '2026-09-30', -6000), row('c1', 'csv', '2026-09-30', -6000)];
    expect(findCrossFormatRows(incoming([row('c1', 'csv', '2026-09-30', -6000)]), stored).size).toBe(0);
  });
});
