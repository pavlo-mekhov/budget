import { readFileSync } from 'fs';
import { join } from 'path';

import { anchorPatch, balanceAt, editedBalanceCents, editedBalanceToSave, editedBalanceUpdatedAt, storedBalanceCents } from '../balances';
import { defaultCategories } from '../defaults';
import { stableHash } from '../hash';
import { crossFormatLookupDates, findCrossFormatRows } from '../imports';
import { centsToInput, parseUserMoney } from '../money';
import { accountFor, accountLast4, buildOfxTransactions, decodeBankFile, looksLikeOfx, parseOfx, parseOfxDate, rekeyReusedFitIds, type OfxStatement } from '../ofx';
import { computedBalance } from '../reconcile';
import { MAX_TRANSFER_DAYS } from '../transfers';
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

describe('decodeBankFile', () => {
  const ofx1 = (charset: string, name: string) => `OFXHEADER:100\r\nDATA:OFXSGML\r\nVERSION:102\r\nENCODING:USASCII\r\nCHARSET:${charset}\r\n\r\n<OFX><STMTRS><BANKACCTFROM><ACCTID>1234</BANKACCTFROM><STMTTRN><DTPOSTED>20261001<TRNAMT>-5.00<FITID>1<NAME>${name}</STMTTRN></STMTRS></OFX>`;
  const name = (bytes: Buffer) => parseOfx(decodeBankFile(bytes))[0].transactions[0].name;

  it('reads an OFX 1.x file in the CHARSET its header names', () => {
    expect(name(Buffer.from(ofx1('1252', 'CAFÉ DÉPÔT'), 'latin1'))).toBe('CAFÉ DÉPÔT');
    // 0x80 is € in Windows-1252 (a control character in Latin-1).
    const [before, after] = ofx1('1252', 'PAYPAL @').split('@');
    expect(name(Buffer.concat([Buffer.from(before, 'latin1'), Buffer.from([0x80]), Buffer.from(after, 'latin1')]))).toBe('PAYPAL €');
    expect(name(Buffer.from(ofx1('NONE', 'CAFÉ'), 'utf8'))).toBe('CAFÉ');
  });

  it('reads an OFX 2.x file in the encoding its XML declaration names', () => {
    const xml = (enc: string) => `<?xml version="1.0" encoding="${enc}"?><?OFX OFXHEADER="200" VERSION="211"?><OFX><STMTRS><BANKACCTFROM><ACCTID>1234</ACCTID></BANKACCTFROM><STMTTRN><DTPOSTED>20261001</DTPOSTED><TRNAMT>-5.00</TRNAMT><FITID>1</FITID><NAME>CAFÉ</NAME></STMTTRN></STMTRS></OFX>`;
    expect(name(Buffer.from(xml('UTF-8'), 'utf8'))).toBe('CAFÉ');
    expect(name(Buffer.from(xml('windows-1252'), 'latin1'))).toBe('CAFÉ');
  });

  it('reads a CSV as UTF-8, or Windows-1252 when it isn’t valid UTF-8, and drops a BOM', () => {
    expect(decodeBankFile(Buffer.from('Date,Description\n2026-10-01,CAFÉ\n', 'utf8'))).toBe('Date,Description\n2026-10-01,CAFÉ\n');
    expect(decodeBankFile(Buffer.from('Date,Description\n2026-10-01,CAFÉ\n', 'latin1'))).toBe('Date,Description\n2026-10-01,CAFÉ\n');
    expect(decodeBankFile(Buffer.from('﻿Date,Amount\n', 'utf8'))).toBe('Date,Amount\n');
    expect(decodeBankFile(new Uint8Array([0x41, 0x42]).buffer)).toBe('AB');
  });

  it('decodes Windows-1252’s own bytes, not Latin-1’s control characters', () => {
    // Expo's TextDecoder in jest knows only UTF-8, and Node's 'windows-1252' decodes as Latin-1, so neither can check this.
    const all = decodeBankFile(Uint8Array.from({ length: 256 }, (_, i) => i));
    expect(all).toHaveLength(256);
    expect([0x80, 0x81, 0x85, 0x8a, 0x91, 0x92, 0x93, 0x96, 0x97, 0x99, 0x9f].map((b) => all[b]).join('')).toBe('€\x81…Š‘’“–—™Ÿ');
    expect(all.slice(0xa0)).toBe(Array.from({ length: 96 }, (_, i) => String.fromCharCode(0xa0 + i)).join(''));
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

  it('gives a FITID the bank reuses on different days the same IDs whatever day the download starts', () => {
    const file = (...rows: [string, string, string][]) =>
      parseOfx(`<OFX><STMTRS><BANKACCTFROM><ACCTID>1234</BANKACCTFROM>${rows.map(([d, amt, name]) => `<STMTTRN><DTPOSTED>${d}<TRNAMT>${amt}<FITID>X<NAME>${name}</STMTTRN>`).join('')}</STMTRS></OFX>`)[0];
    const ids = (s: OfxStatement) => buildOfxTransactions(s, 'chq', [], validIds, false).transactions.map((t) => t.id);
    const [a, b] = ids(file(['20260905', '-10.00', 'A'], ['20260920', '-20.00', 'B']));
    const [b2, c] = ids(file(['20260920', '-20.00', 'B'], ['20261002', '-30.00', 'C']));
    expect(b2).toBe(b);
    expect(new Set([a, b, c]).size).toBe(3);
    // Exact repeats are still told apart.
    expect(new Set(ids(file(['20260905', '-10.00', 'A'], ['20260905', '-10.00', 'A']))).size).toBe(2);
    // A FITID that appears once keeps the plain key.
    expect(ids(file(['20260905', '-10.00', 'A']))).toEqual([`ofx-${stableHash('chq|X')}`]);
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
    expect(anchorPatch({ balanceCents: 0, balanceUpdatedAt: null }, anchor)).toEqual({ balanceAnchor: anchor, balanceCents: 128430, balanceUpdatedAt: new Date(2026, 8, 30, 12).getTime() });
    expect(anchorPatch({ balanceCents: 0, balanceUpdatedAt: enteredOn(2026, 9, 15) }, anchor)?.balanceCents).toBe(128430);
    // Typed on the statement's day or after: the typed balance stays, the anchor is still saved.
    expect(anchorPatch({ balanceCents: 0, balanceUpdatedAt: enteredOn(2026, 9, 30) }, anchor)).toEqual({ balanceAnchor: anchor });
    expect(anchorPatch({ balanceCents: 0, balanceUpdatedAt: enteredOn(2026, 10, 3) }, anchor)).toEqual({ balanceAnchor: anchor });
    // An older statement imported late changes nothing.
    expect(anchorPatch({ balanceCents: 0, balanceUpdatedAt: null, balanceAnchor: { ...anchor, date: '2026-10-31' } }, anchor)).toBeNull();
  });

  it('replaces a balance saved from the last statement with a newer download from the same day', () => {
    const morning = { cents: 100000, date: '2026-10-24', source: 'ofx' as const };
    const evening = { ...morning, cents: 95000 };
    const imported = { balanceCents: 0, balanceUpdatedAt: null, ...anchorPatch({ balanceCents: 0, balanceUpdatedAt: null }, morning) };
    expect(imported).toMatchObject({ balanceCents: 100000, balanceAnchor: morning });
    expect(anchorPatch(imported, evening)).toEqual({ balanceAnchor: evening, balanceCents: 95000, balanceUpdatedAt: imported.balanceUpdatedAt });
    // Typed since, even to the statement's figure on its day: it stays.
    const typed = { ...imported, balanceUpdatedAt: new Date(2026, 9, 24, 18).getTime() };
    expect(anchorPatch(typed, evening)).toEqual({ balanceAnchor: evening });
    expect(anchorPatch({ ...imported, balanceCents: 99000 }, evening)).toEqual({ balanceAnchor: evening });
  });

  it('counts only a changed balance as entered, so a rename doesn’t keep a statement’s balance out', () => {
    const now = new Date(2026, 9, 20, 18).getTime();
    // A new account with the balance left blank has none entered: the first statement sets it.
    const blank = editedBalanceUpdatedAt(null, 0, false, now);
    expect(blank).toBeNull();
    expect(anchorPatch({ balanceCents: 0, balanceUpdatedAt: blank }, { cents: 5000, date: '2026-09-30', source: 'ofx' })?.balanceCents).toBe(5000);
    expect(editedBalanceUpdatedAt(null, 0, true, now)).toBe(now);
    // Imported as of Sep 30, renamed Oct 20, then a statement ending Oct 15 still updates it.
    const imported = { balanceCents: 128430, balanceUpdatedAt: anchorPatch({ balanceCents: 0, balanceUpdatedAt: null }, { cents: 128430, date: '2026-09-30', source: 'ofx' })!.balanceUpdatedAt! };
    const renamed = { ...imported, balanceUpdatedAt: editedBalanceUpdatedAt(imported, 128430, true, now) };
    expect(renamed.balanceUpdatedAt).toBe(imported.balanceUpdatedAt);
    expect(anchorPatch(renamed, { cents: 99000, date: '2026-10-15', source: 'ofx' })?.balanceCents).toBe(99000);
    expect(editedBalanceUpdatedAt(imported, 100000, true, now)).toBe(now);
  });

  it('enters a balance as of an earlier day, so every row imported after it counts on top', () => {
    const now = new Date(2026, 10, 13, 18).getTime();
    const stored = { balanceCents: 0, balanceUpdatedAt: new Date(2026, 9, 24, 9).getTime() };
    // A statement's opening balance of $1,200 on Sep 1 is the balance at the end of Aug 31.
    const at = editedBalanceUpdatedAt(stored, 120000, true, now, true, 0, '2026-08-31');
    expect(at).toBe(new Date(2026, 7, 31, 12).getTime());
    const account = { id: 'chq', type: 'chequing' as const, balanceCents: 120000, balanceUpdatedAt: at };
    const rows = [
      { accountId: 'chq', date: '2026-08-31', amountCents: -5000 },
      { accountId: 'chq', date: '2026-09-02', amountCents: -2500 },
      { accountId: 'chq', date: '2026-10-01', amountCents: 300000 },
    ];
    expect(computedBalance(account, rows)).toEqual({ cents: 120000 - 2500 + 300000, from: '2026-08-31', since: 2, basis: 'entered' });
    // A new account too; today's day keeps the moment it was typed.
    expect(editedBalanceUpdatedAt(null, 120000, true, now, true, 0, '2026-08-31')).toBe(at);
    expect(balanceAt('2026-11-13', now)).toBe(now);
    // A later statement still replaces it (anchorPatch: its day is after the balance's).
    expect(anchorPatch(account, { cents: 400000, date: '2026-10-31', source: 'ofx' })?.balanceCents).toBe(400000);
  });

  it('counts a balance typed over the balance now as entered, and leaves an untouched one as stored', () => {
    const now = new Date(2026, 9, 24, 18).getTime();
    const stored = { balanceCents: 100000, balanceUpdatedAt: new Date(2026, 9, 1, 12).getTime() };
    // The editor shows the balance now, $950 (a $50 purchase since). A rename leaves the field untouched: the
    // stored $1,000 and its day are saved as they were, so rows imported later for earlier days still count.
    expect(editedBalanceToSave(stored, 95000, false)).toBe(100000);
    expect(editedBalanceUpdatedAt(stored, 100000, true, now, false, 95000)).toBe(stored.balanceUpdatedAt);
    // The bank says $1,000, the stored figure, so it's typed back: entered today.
    expect(editedBalanceToSave(stored, 100000, true)).toBe(100000);
    expect(editedBalanceUpdatedAt(stored, 100000, true, now, true, 95000)).toBe(now);
    // Retyping the $950 shown confirms it: entered today too.
    expect(editedBalanceUpdatedAt(stored, 95000, true, now, true, 95000)).toBe(now);
    // Retyped, but the balance now is the stored one and unchanged: it keeps its day.
    expect(editedBalanceUpdatedAt(stored, 100000, true, now, true, 100000)).toBe(stored.balanceUpdatedAt);
    // A new account goes by whether a balance was typed.
    expect(editedBalanceToSave(null, 5000, false)).toBe(5000);
    expect(editedBalanceUpdatedAt(null, 5000, true, now, false)).toBe(now);
  });

  it('keeps a card in credit in credit when the account editor saves it unchanged', () => {
    const now = new Date(2026, 9, 24, 18).getTime();
    // A refund left the Visa $25 in credit: the statement says +25.00.
    const anchor = { cents: storedBalanceCents(2500, 'credit', false), date: '2026-10-24', source: 'ofx' as const };
    const imported = { balanceCents: 0, balanceUpdatedAt: null, ...anchorPatch({ balanceCents: 0, balanceUpdatedAt: null }, anchor) };
    expect(imported.balanceCents).toBe(-2500);
    // The editor shows the amount with its tick set from the sign; a rename saves the same balance.
    const saved = editedBalanceCents(parseUserMoney(centsToInput(imported.balanceCents))!, imported.balanceCents < 0);
    expect(saved).toBe(-2500);
    const renamed = { ...imported, balanceCents: saved, balanceUpdatedAt: editedBalanceUpdatedAt(imported, saved, true, now) };
    expect(renamed.balanceUpdatedAt).toBe(imported.balanceUpdatedAt);
    // So a later download from the same day still corrects it.
    expect(anchorPatch(renamed, { ...anchor, cents: -1000 })?.balanceCents).toBe(-1000);
    expect(Object.is(editedBalanceCents(0, true), -0)).toBe(false);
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
    expect(findCrossFormatRows(file, stored).twins).toEqual(new Set(['o1', 'o2', 'o3']));
  });

  it('works the other way round, and ignores the same format, other accounts and rows added by hand', () => {
    const stored = [row('o1', 'ofx', '2026-09-30', -6000), row('c9', 'csv', '2026-09-30', -210), row('v1', 'ofx', '2026-09-30', -210, 'visa'), row('m1', 'manual', '2026-09-30', -500)];
    const file = incoming([row('c1', 'csv', '2026-09-30', -6000), row('c2', 'csv', '2026-09-30', -210), row('c3', 'csv', '2026-09-30', -500)]);
    expect(findCrossFormatRows(file, stored).twins).toEqual(new Set(['c1']));
  });

  it('leaves rows whose own ID is stored to the ID check', () => {
    const stored = [row('o1', 'ofx', '2026-09-30', -6000), row('c1', 'csv', '2026-09-30', -6000)];
    expect(findCrossFormatRows(incoming([row('c1', 'csv', '2026-09-30', -6000)]), stored).twins.size).toBe(0);
  });

  it('pairs the other side of a transfer added here with the statement’s row a few days off, closest first, one for one', () => {
    // Added on the day the money left chequing; Neo's statement shows it the next day.
    const added = row('x1', 'transfer', '2026-10-31', 50000, 'neo');
    expect(findCrossFormatRows(incoming([row('p1', 'pdf', '2026-11-01', 50000, 'neo')]), [added]).twins).toEqual(new Set(['p1']));
    // Two equal transfers: each statement row pairs with the nearest one left, and a third is new.
    const stored = [added, row('x2', 'transfer', '2026-11-03', 50000, 'neo')];
    const file = incoming([row('p1', 'pdf', '2026-11-01', 50000, 'neo'), row('p2', 'pdf', '2026-11-04', 50000, 'neo'), row('p3', 'pdf', '2026-11-05', 50000, 'neo')]);
    expect(findCrossFormatRows(file, stored).twins).toEqual(new Set(['p1', 'p2']));
    // The same day wins.
    const exact = incoming([row('p1', 'pdf', '2026-11-02', 50000, 'neo'), row('p2', 'pdf', '2026-11-03', 50000, 'neo')]);
    expect(findCrossFormatRows(exact, [row('x2', 'transfer', '2026-11-03', 50000, 'neo')]).twins).toEqual(new Set(['p2']));
  });

  it('pairs a transfer side only within MAX_TRANSFER_DAYS, and another format’s row only on the same day', () => {
    const file = incoming([row('p1', 'pdf', '2026-11-06', 50000, 'neo'), row('p2', 'pdf', '2026-11-01', -2500, 'neo')]);
    const stored = [row('x1', 'transfer', '2026-11-01', 50000, 'neo'), row('c1', 'csv', '2026-10-31', -2500, 'neo')];
    expect(findCrossFormatRows(file, stored).twins.size).toBe(0);
    expect(findCrossFormatRows(incoming([row('p1', 'pdf', '2026-11-05', 50000, 'neo')]), stored).twins).toEqual(new Set(['p1']));
    expect(findCrossFormatRows(incoming([row('p1', 'pdf', '2026-11-01', 50000, 'chq')]), stored).twins.size).toBe(0);
  });

  it('marks an added side with the statement row it was found to be, which then pairs with no other row', () => {
    const added = row('x1', 'transfer', '2026-10-29', 20000, 'neo');
    // October's statement shows it the same day; a twin from another format isn't an added side, so isn't marked.
    const october = findCrossFormatRows(incoming([row('p-oct', 'pdf', '2026-10-29', 20000, 'neo'), row('p-fee', 'pdf', '2026-10-29', -500, 'neo')]), [added, row('c1', 'csv', '2026-10-29', -500, 'neo')]);
    expect(october.twins).toEqual(new Set(['p-oct', 'p-fee']));
    expect(october.statementRows).toEqual(new Map([['x1', 'p-oct']]));
    expect(findCrossFormatRows(incoming([row('p-nov', 'pdf', '2026-11-01', 20000, 'neo')]), [added]).statementRows).toEqual(new Map([['x1', 'p-nov']]));
    // Saved, it doesn't take November's real $200 on Nov 2, but October's statement imported again is still skipped.
    const marked = { ...added, statementRowId: 'p-oct' };
    const november = findCrossFormatRows(incoming([row('p-nov', 'pdf', '2026-11-02', 20000, 'neo')]), [marked]);
    expect(november).toEqual({ twins: new Set(), statementRows: new Map() });
    expect(findCrossFormatRows(incoming([row('p-oct', 'pdf', '2026-10-29', 20000, 'neo'), row('p-2', 'pdf', '2026-10-29', 20000, 'neo')]), [marked])).toEqual({
      twins: new Set(['p-oct']),
      statementRows: new Map(),
    });
  });
});

describe('crossFormatLookupDates', () => {
  it('is every day in the file and MAX_TRANSFER_DAYS either side, once', () => {
    const days = crossFormatLookupDates([{ date: '2026-11-01' }, { date: '2026-11-02' }, { date: '2026-11-01' }]);
    expect(days).toHaveLength(2 * MAX_TRANSFER_DAYS + 2);
    expect(new Set(days).size).toBe(days.length);
    expect(days).toEqual(expect.arrayContaining(['2026-10-28', '2026-11-01', '2026-11-02', '2026-11-06']));
    expect(days).not.toContain('2026-10-27');
    expect(days).not.toContain('2026-11-07');
  });
});

describe('rekeyReusedFitIds', () => {
  const file = (...rows: [string, string, string][]) =>
    buildOfxTransactions(
      parseOfx(`<OFX><STMTRS><BANKACCTFROM><ACCTID>1234</BANKACCTFROM>${rows.map(([d, amt, name]) => `<STMTTRN><DTPOSTED>${d}<TRNAMT>${amt}<FITID>1<NAME>${name}</STMTTRN>`).join('')}</STMTRS></OFX>`)[0],
      'chq',
      [],
      validIds,
      false
    );
  const stored = (t: NewTransaction, patch: Partial<Transaction> = {}): Transaction => ({ ...t, createdAt: 0, ...patch });

  it('gives a new row a new ID when the bank reused its FITID from an earlier file', () => {
    const a = file(['20261001', '-12.34', 'COFFEE']);
    const b = file(['20261002', '-99.99', 'HARDWARE STORE']);
    // The bug: both get the plain FITID key, so B's row looked already imported.
    expect(b.transactions[0].id).toBe(a.transactions[0].id);
    const { transactions, rekeyed } = rekeyReusedFitIds(b.transactions, b.reuseIds, [stored(a.transactions[0])]);
    expect(rekeyed).toEqual(new Set([`ofx-${stableHash('chq|1|2026-10-02|-9999')}`]));
    expect(transactions[0]).toEqual({ ...b.transactions[0], id: `ofx-${stableHash('chq|1|2026-10-02|-9999')}` });
    // The ID a FITID repeated in one file gets, so the same row in a later file is known.
    expect(transactions[0].id).toBe(file(['20261002', '-99.99', 'HARDWARE STORE'], ['20261005', '-1.00', 'X']).transactions[0].id);
    // File B imported again: the same new ID, so the ID check skips it, and it isn't reported again.
    const again = rekeyReusedFitIds(b.transactions, b.reuseIds, [stored(a.transactions[0]), stored(transactions[0])]);
    expect(again).toEqual({ transactions, rekeyed: new Set() });
  });

  it('keeps the ID of the same row downloaded again, signs flipped, or edited by the user since', () => {
    const a = file(['20261001', '-12.34', 'COFFEE']);
    const same = (s: Transaction) => rekeyReusedFitIds(a.transactions, a.reuseIds, [s]);
    expect(same(stored(a.transactions[0]))).toEqual({ transactions: a.transactions, rekeyed: new Set() });
    expect(same(stored(a.transactions[0], { amountCents: 1234 })).rekeyed.size).toBe(0);
    // Its date moved a few days, or its amount changed, with the bank's description kept.
    expect(same(stored(a.transactions[0], { date: '2026-10-04' })).rekeyed.size).toBe(0);
    expect(same(stored(a.transactions[0], { amountCents: -1500 })).rekeyed.size).toBe(0);
    // A month apart is another charge, even from the same merchant for the same amount.
    expect(same(stored(a.transactions[0], { date: '2026-09-01' })).rekeyed.size).toBe(1);
    // Nothing stored with that ID: nothing to do.
    expect(rekeyReusedFitIds(a.transactions, a.reuseIds, []).rekeyed.size).toBe(0);
  });

  it('leaves a FITID repeated in the file alone: its rows carry their date and amount already', () => {
    const twice = file(['20261001', '-12.34', 'COFFEE'], ['20261002', '-99.99', 'HARDWARE STORE']);
    expect(twice.reuseIds.size).toBe(0);
    const other = stored({ ...twice.transactions[0], date: '2026-08-01', description: 'OTHER' });
    expect(rekeyReusedFitIds(twice.transactions, twice.reuseIds, [other]).rekeyed.size).toBe(0);
  });
});
