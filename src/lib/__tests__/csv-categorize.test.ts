import { categorize, matchesPattern, normalizeDescription, rulePatternFor } from '../categorize';
import {
  applyMapping,
  buildTransactions,
  chooseMapping,
  declinedRowIds,
  detectInvertAmounts,
  detectMapping,
  findRemappedRows,
  importSignature,
  remapLookupDates,
  rowIds,
  statusColumn,
  type CsvMapping,
} from '../csv';
import { parseCsvText } from '../csv-text';
import { monthRange } from '../dates';
import { defaultCategories } from '../defaults';
import { decodeBankFile, lossyUtf8Text } from '../ofx';
import type { Account, NewTransaction, Rule, Transaction } from '../types';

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
  });

  it('keeps only the name of an e-Transfer’s other person', () => {
    // Neo words incoming ones "sent from"; the old 4 words were "INTERAC E TRANSFER SENT", matching every one.
    expect(rulePatternFor('Interac e-transfer sent from RYAN X')).toBe('RYAN X');
    expect(rulePatternFor('e-Transfer to Jane Doe')).toBe('JANE DOE');
    expect(rulePatternFor('INTERAC E-TRANSFER FROM: JANE Q PUBLIC')).toBe('JANE Q PUBLIC');
    expect(rulePatternFor('e-Transfer - Autodeposit JOHN SMITH')).toBe('JOHN SMITH');
    expect(rulePatternFor('INTERAC ETRNSFR SENT BOB JONES')).toBe('BOB JONES');
    // Reference codes after the name, or a number before it, aren't part of it.
    expect(rulePatternFor('E-TRANSFER SENT JOHN SMITH 9f8a')).toBe('JOHN SMITH');
    expect(rulePatternFor('E-TRANSFER 104783920281 Jane Doe')).toBe('JANE DOE');
  });

  it('matches only that person’s e-Transfers', () => {
    const pattern = rulePatternFor('Interac e-transfer sent from RYAN X');
    expect(matchesPattern('Interac e-transfer sent from RYAN X', pattern)).toBe(true);
    expect(matchesPattern('Interac e-transfer sent from MARIA LOPEZ', pattern)).toBe(false);
    expect(matchesPattern('e-Transfer to Ryan X', pattern)).toBe(true);
  });

  it('keeps more than a lone first name, which would match unrelated merchants', () => {
    expect(rulePatternFor('e-Transfer to John')).toBe('TO JOHN');
    expect(matchesPattern("JOHN'S PIZZA", rulePatternFor('e-Transfer to John'))).toBe(false);
    expect(rulePatternFor('E-TRANSFER AUTODEPOSIT JOHN')).toBe('E TRANSFER AUTODEPOSIT JOHN');
    // A prefix of 4 words or more still keeps the name, or the rule would match every such e-Transfer.
    expect(rulePatternFor('INTERAC E-TRANSFER AUTODEPOSIT JOHN')).toBe('INTERAC E TRANSFER AUTODEPOSIT JOHN');
    expect(rulePatternFor('INTERAC E-TRANSFER SENT JOHN 4F8A')).toBe('INTERAC E TRANSFER SENT JOHN');
    expect(rulePatternFor('INTERAC E-TRANSFER RECEIVED RYAN')).toBe('INTERAC E TRANSFER RECEIVED RYAN');
    expect(rulePatternFor('E-TRANSFER REQUEST FULFILLED JOHN')).toBe('E TRANSFER REQUEST FULFILLED JOHN');
    expect(matchesPattern('INTERAC E-TRANSFER AUTODEPOSIT MARIA', rulePatternFor('INTERAC E-TRANSFER AUTODEPOSIT JOHN'))).toBe(false);
    // Nothing but a reference code: the old pattern.
    expect(rulePatternFor('SEND E-TFR ***9KQ')).toBe('SEND E TFR 9KQ');
  });

  it('reads past a bank channel before the e-Transfer, as CIBC’s CSV is thought to word it', () => {
    expect(rulePatternFor('Internet Banking E-TRANSFER 105467123456 John Smith')).toBe('JOHN SMITH');
    expect(rulePatternFor('INTERNET BANKING E-TRANSFER 105467123456 JOHN SMITH 4F8A')).toBe('JOHN SMITH');
    expect(rulePatternFor('Mobile Banking e-Transfer to Jane Doe')).toBe('JANE DOE');
    expect(rulePatternFor('Web Banking INTERAC E-TRANSFER FROM JANE DOE')).toBe('JANE DOE');
    // One word still keeps the prefix, and the rule still matches the next one from the same person.
    const one = rulePatternFor('Internet Banking E-TRANSFER 105467123456 JOHN');
    expect(one).toBe('E TRANSFER JOHN');
    expect(matchesPattern('Internet Banking E-TRANSFER 999999999999 John', one)).toBe(true);
    expect(matchesPattern('JOHN S PIZZA', one)).toBe(false);
    // Not every row from the channel: the old pattern was "INTERNET BANKING", which matched them all.
    expect(rulePatternFor('Web Banking E-TRANSFER ***9KQ')).toBe('WEB BANKING E TRANSFER 9KQ');
    expect(rulePatternFor('Internet Banking BILL PAYMENT ROGERS')).toBe('ROGERS');
    expect(rulePatternFor('Internet Banking INTERNET TRANSFER 000000123456')).toBe('INTERNET TRANSFER');
  });

  it('doesn’t stop at a connecting word', () => {
    // "TRANSFER TO" would also match every "e-Transfer to <name>".
    expect(rulePatternFor('Transfer to Savings')).toBe('TRANSFER TO SAVINGS');
    expect(matchesPattern('e-Transfer to Jane Doe', rulePatternFor('Transfer to Savings'))).toBe(false);
    expect(rulePatternFor('Transfer from Savings')).toBe('TRANSFER FROM SAVINGS');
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

  it('re-guesses "Flip signs" for another account from the columns as the user set them', () => {
    const csv = ['Date,Description,Amount', '03/04/2026,NETFLIX.COM,16.49', '05/04/2026,AMAZON.CA,42.10', '07/04/2026,PAYMENT THANK YOU,-500.00'].join('\n');
    const parsed = parseCsvText(csv);
    const fixed: CsvMapping = { ...detectMapping(parsed, 'chequing'), dateFormat: 'DMY' };
    expect(fixed.invertAmounts).toBe(false);
    expect(detectInvertAmounts(parsed, fixed, 'credit')).toBe(true);
    expect(detectInvertAmounts(parsed, { ...fixed, invertAmounts: true }, 'chequing')).toBe(false);
    // Separate debit and credit columns already carry the sign.
    expect(detectInvertAmounts(parsed, { ...fixed, amountMode: 'split', debitColumn: 2, creditColumn: 1 }, 'credit')).toBe(false);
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

  it('cuts descriptions to the 500 characters firestore.rules allows, without splitting an emoji', () => {
    // A longer one fails its whole import batch, and every batch after it.
    const csv = ['Date,Description,Details,Amount', `2026-10-02,TIM HORTONS,${'x'.repeat(600)},-2.10`, '2026-10-03,LOBLAWS,,-50.00'].join('\n');
    const parsed = parseCsvText(csv);
    const m = detectMapping(parsed);
    expect(m.descriptionColumns).toEqual([1, 2]);
    expect(applyMapping(parsed, m).map((r) => r.description)).toEqual([`TIM HORTONS ${'x'.repeat(488)}`, 'LOBLAWS']);
    const emoji = parseCsvText(`2026-10-02,${'y'.repeat(499)}😀,-2.10`);
    expect(applyMapping(emoji, { ...m, hasHeader: false, descriptionColumns: [1], amountColumn: 2 })[0].description).toBe('y'.repeat(499));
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

  it('keeps the IDs a Windows-1252 file’s rows got when it was read as UTF-8', () => {
    const csv = ['Date,Description,Amount', '2026-10-01,LOBLAWS,-86.12', '2026-10-01,DEPANNEUR ÉCONOMIQUE,-12.50', '2026-10-02,CAFÉ,-3.00', '2026-10-02,CAFÈ,-3.00'].join('\n');
    const bytes = Buffer.from(csv, 'latin1');
    // What `.text()` gave before: each byte that isn't UTF-8 became U+FFFD, so both cafés read the same.
    const before = new TextDecoder('utf-8').decode(bytes);
    expect(lossyUtf8Text(bytes)).toBe(before);
    expect(before).toContain('DEPANNEUR �CONOMIQUE');
    const parsed = parseCsvText(decodeBankFile(bytes));
    const mapping = detectMapping(parsed);
    const then = buildTransactions(applyMapping(parseCsvText(before), mapping), 'acct1', [], validIds);
    const now = buildTransactions(applyMapping(parsed, mapping), 'acct1', [], validIds, applyMapping(parseCsvText(lossyUtf8Text(bytes)!), mapping));
    expect(now.map((t) => t.id)).toEqual(then.map((t) => t.id));
    expect(now.map((t) => t.description)).toEqual(['LOBLAWS', 'DEPANNEUR ÉCONOMIQUE', 'CAFÉ', 'CAFÈ']);
    // Valid UTF-8 reads the same both ways.
    expect(lossyUtf8Text(Buffer.from(csv, 'utf8'))).toBeNull();
  });

  it('gives a row that didn’t read as UTF-8 an ID of its own', () => {
    const row = (description: string, error: string | null = null) => ({ rowIndex: 1, date: '2026-10-02', description, amountCents: -300, error });
    const lossy = [row('CAF�', 'Missing amount'), row('CAF�')];
    const ids = buildTransactions([row('CAFE'), row('CAFÉ')], 'acct1', [], validIds, lossy).map((t) => t.id);
    expect(ids[1]).toBe(buildTransactions([lossy[1]], 'acct1', [], validIds)[0].id);
    expect(ids[0]).toBe(buildTransactions([row('CAFE')], 'acct1', [], validIds)[0].id);
    // Rows that don't line up (another row count) keep their own IDs.
    expect(buildTransactions([row('CAFÉ')], 'acct1', [], validIds, lossy)[0].id).toBe(buildTransactions([row('CAFÉ')], 'acct1', [], validIds)[0].id);
  });

  describe('a status column (Neo’s credit card CSV)', () => {
    const neo = [
      'Transaction Date,Posted Date,Status,Description,Amount',
      '2026-10-16,,Declined,KICKSTARTER.COM        TSIM SHA TSUI HKG,-2106.83',
      '2026-10-15,2026-10-15,Posted,Payment Received - Thank you,417.03',
      '2026-10-15,,Declined,KICKSTARTER.COM        TSIM SHA TSUI HKG,-2109.58',
      '2026-10-15,,Declined,KICKSTARTER.COM        TSIM SHA TSUI HKG,-2109.58',
      '2026-10-15,2026-10-15,Posted,KICKSTARTER.COM        TSIM SHA TSUI HKG,-2109.58',
      '2026-10-13,2026-10-13,Posted,ANTHROPIC* CLAUDE SUB  SAN FRANCISCO USA,-130.62',
    ].join('\n');
    const parsed = parseCsvText(neo);

    it('skips declined rows, saying why', () => {
      const m = detectMapping(parsed, 'credit');
      expect(statusColumn(parsed, m)).toBe(2);
      const rows = applyMapping(parsed, m);
      expect(rows.map((r) => r.notCharged ?? false)).toEqual([true, false, true, true, false, false]);
      expect(rows[0].error).toBe('Declined by the bank, so never charged');
      expect(buildTransactions(rows, 'neo', [], validIds).map((t) => [t.date, t.amountCents])).toEqual([
        ['2026-10-15', 41703],
        ['2026-10-15', -210958],
        ['2026-10-13', -13062],
      ]);
    });

    it('finds the column under settings saved before it was looked for', () => {
      const saved: CsvMapping = { ...detectMapping(parsed, 'credit') };
      expect(applyMapping(parsed, { ...saved, hasHeader: true }).filter((r) => r.notCharged)).toHaveLength(3);
    });

    it('keeps the IDs rows got when declined ones were imported, and gives those theirs', () => {
      const m = detectMapping(parsed, 'credit');
      const rows = applyMapping(parsed, m);
      // Before: every row imported, so the posted Kickstarter row was the third of its kind that day.
      const before = buildTransactions(rows.map((r) => ({ ...r, error: null, notCharged: undefined })), 'neo', [], validIds).map((t) => t.id);
      const ids = rowIds(rows, 'neo');
      expect(ids).toEqual(before);
      expect(buildTransactions(rows, 'neo', [], validIds).map((t) => t.id)).toEqual([before[1], before[4], before[5]]);
    });

    it('lists every declined row, marking those a real charge could be mistaken for', () => {
      const rows = applyMapping(parsed, detectMapping(parsed, 'credit'));
      const ids = rowIds(rows, 'neo');
      // The Oct 15 retries share their day, amount and description with the charge that went through: listed, not to delete in one go.
      expect(declinedRowIds(rows, 'neo')).toEqual([
        { id: ids[0], matchesCharge: false },
        { id: ids[2], matchesCharge: true },
        { id: ids[3], matchesCharge: true },
      ]);
    });

    it('leaves a file without one alone, and doesn’t take a text column for one', () => {
      const plain = parseCsvText(['Date,Description,Type,Amount', '2026-10-02,NETFLIX.COM,Purchase,-16.49', '2026-10-03,REFUND,Return,4.00'].join('\n'));
      expect(statusColumn(plain, detectMapping(plain))).toBe(-1);
      // A pending charge is real: it's still imported.
      const pending = parseCsvText(['Date,Status,Description,Amount', '2026-10-02,Pending,NETFLIX.COM,-16.49', '2026-10-03,Posted,LOBLAWS,-4.00'].join('\n'));
      expect(buildTransactions(applyMapping(pending, detectMapping(pending)), 'a', [], validIds)).toHaveLength(2);
    });
  });
});

describe('findRemappedRows', () => {
  const build = (lines: string[], patch: Partial<CsvMapping> = {}, accountId = 'acct1') => {
    const parsed = parseCsvText(['Date,Description,Amount', ...lines].join('\n'));
    return buildTransactions(applyMapping(parsed, { ...detectMapping(parsed), ...patch }), accountId, [], validIds);
  };
  const stored = (txs: NewTransaction[], patch: Partial<Transaction> = {}): Transaction[] => txs.map((t) => ({ ...t, createdAt: 0, ...patch }));
  const ids = (txs: NewTransaction[]) => new Set(txs.map((t) => t.id));

  it('skips a whole file re-imported with "Flip signs" toggled', () => {
    const file = ['2026-10-02,LOBLAWS #1029,86.12', '2026-10-03,TIM HORTONS,2.10', '2026-10-05,NETFLIX.COM,16.49', '2026-10-14,PAYROLL ACME,-2450.00'];
    const first = build(file);
    const flipped = build(file, { invertAmounts: true });
    expect(flipped.filter((t) => ids(first).has(t.id))).toEqual([]); // the ID check alone would add every row again
    expect(findRemappedRows(flipped, stored(first))).toEqual(ids(flipped));
  });

  it('doesn’t skip a file re-imported with the other date order', () => {
    // Read the other way round, rows move to other months, where real purchases line up by chance.
    const file = ['03/04/2026,LOBLAWS,-86.12', '05/04/2026,TIM HORTONS,-2.10', '06/06/2026,NETFLIX.COM,-16.49', '07/04/2026,SHELL,-60.00'];
    const mdy = build(file, { dateFormat: 'MDY' });
    const dmy = build(file, { dateFormat: 'DMY' });
    expect(findRemappedRows(dmy, stored(mdy)).size).toBe(0);
  });

  it('skips a file re-imported with other description columns', () => {
    const parsed = parseCsvText(['Transaction Date,Description 1,Description 2,CAD$', '10/3/2026,TIM HORTONS #2231,TORONTO ON,-2.45', '10/14/2026,PAYROLL,ACME CORP,2450.00'].join('\n'));
    const mapping = detectMapping(parsed);
    const both = buildTransactions(applyMapping(parsed, mapping), 'acct1', [], validIds);
    const first = buildTransactions(applyMapping(parsed, { ...mapping, descriptionColumns: [1] }), 'acct1', [], validIds);
    expect(findRemappedRows(both, stored(first))).toEqual(ids(both));
  });

  it('skips only the overlap of a later export imported without the earlier flip', () => {
    const first = build(['2026-10-01,RENT,1850.00', '2026-10-05,LOBLAWS,86.12', '2026-10-12,SHELL,60.00', '2026-10-18,NETFLIX.COM,16.49'], { invertAmounts: true });
    const later = build(['2026-10-12,SHELL,60.00', '2026-10-18,NETFLIX.COM,16.49', '2026-11-02,LOBLAWS,91.40', '2026-11-08,PRESTO,3.30']);
    expect(findRemappedRows(later, stored(first))).toEqual(ids(later.slice(0, 2)));
  });

  it('still imports a same-day refund, or a lone one whose purchase isn’t in the file', () => {
    const first = build(['2026-10-01,RENT,-1850.00', '2026-10-10,AMAZON.CA,-20.00']);
    const overlapping = build(['2026-10-01,RENT,-1850.00', '2026-10-10,AMAZON.CA,-20.00', '2026-10-10,AMAZON.CA,20.00', '2026-10-12,LOBLAWS,-50.00']);
    expect(findRemappedRows(overlapping, stored(first)).size).toBe(0);
    const refundOnly = build(['2026-10-10,AMAZON.CA,20.00', '2026-10-20,LOBLAWS,-50.00']);
    expect(findRemappedRows(refundOnly, stored(first)).size).toBe(0);
  });

  it('ignores habitual purchases that line up on day/month-swapped dates', () => {
    // A new May file: the coffees on May 1-4 match January-April 5th coffees when read DD/MM.
    const earlier = build(['2026-01-05,TIM HORTONS,-2.10', '2026-02-05,TIM HORTONS,-2.10', '2026-03-05,TIM HORTONS,-2.10', '2026-04-05,TIM HORTONS,-2.10']);
    const may = build(
      ['2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04'].flatMap((d) => [`${d},TIM HORTONS,-2.10`, `${d},PRESTO,-3.30`, `${d},LOBLAWS,-${d.slice(-1)}0.00`])
    );
    expect(findRemappedRows(may, stored(earlier)).size).toBe(0);
  });

  // Each weekday two transit fares and a coffee, the same every time; with `varied`, a different purchase every day too.
  const habits = (from: string, to: string, varied = true) => {
    const lines: string[] = [];
    for (const d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
      const date = d.toISOString().slice(0, 10);
      if (d.getUTCDay() % 6) lines.push(`${date},PRESTO FARE TORONTO ON,-3.30`, `${date},PRESTO FARE TORONTO ON,-3.30`, `${date},TIM HORTONS #2491 TORONTO ON,-2.10`);
      if (varied) lines.push(`${date},LOBLAWS,-${date.slice(5, 7)}.${date.slice(8)}`);
    }
    return lines;
  };
  // Import the files in order, as runImport does, and count the rows each one skips as remapped.
  const importInOrder = (files: NewTransaction[][]) => {
    let imported: Transaction[] = [];
    return files.map((file) => {
      const days = new Set(remapLookupDates(file));
      const remapped = findRemappedRows(file, imported.filter((s) => days.has(s.date)));
      imported = [...imported, ...stored(file.filter((t) => !imported.some((s) => s.id === t.id)))];
      return remapped.size;
    });
  };

  it('imports every row of monthly files with the same purchases every weekday', () => {
    // June 1-5 read DD/MM are January-May 6th, which hold the same fares and coffee.
    const months = Array.from({ length: 10 }, (_, i) => monthRange(`2026-${String(i + 1).padStart(2, '0')}`));
    expect(importInOrder(months.map(({ from, to }) => build(habits(from, to))))).toEqual(months.map(() => 0));
  });

  it('imports every row of a short file holding only purchases that repeat', () => {
    // Every row of June 1-5 has a twin on January-May 6th read DD/MM, but a habit lines up by chance.
    const earlier = build(['2026-01-06', '2026-02-06', '2026-03-06', '2026-04-06', '2026-05-06'].flatMap((d) => habits(d, d, false)));
    expect(findRemappedRows(build(habits('2026-06-01', '2026-06-05', false)), stored(earlier)).size).toBe(0);
  });

  it('imports every new row of exports that overlap the previous one by a day or a week', () => {
    const ranges = [['2026-01-01', '2026-01-31'], ['2026-01-31', '2026-02-28'], ['2026-02-21', '2026-03-31'], ['2026-03-31', '2026-04-09'], ['2026-04-06', '2026-04-12']];
    expect(importInOrder(ranges.map(([from, to]) => build(habits(from, to))))).toEqual(ranges.map(() => 0));
    expect(importInOrder(ranges.map(([from, to]) => build(habits(from, to, false))))).toEqual(ranges.map(() => 0));
  });

  it('ignores refunds and same-price purchases on the one day a new file shares with the last import', () => {
    // A statement lists rows by transaction date, so the next one can start with late-posting rows of the same day.
    const earlier = build(['2026-06-20,LOBLAWS,-86.12', '2026-06-21,ESSO,-40.00', '2026-06-21,TIM HORTONS,-2.10']);
    const refunds = build(['2026-06-21,ESSO,40.00', '2026-06-21,TIM HORTONS,2.10', '2026-06-22,LOBLAWS,-31.40', '2026-06-23,NETFLIX.COM,-16.49']);
    expect(findRemappedRows(refunds, stored(earlier)).size).toBe(0);
    const samePrice = build(['2026-06-21,PETRO-CANADA,-40.00', '2026-06-21,STARBUCKS,-2.10', '2026-06-22,LOBLAWS,-31.40']);
    expect(findRemappedRows(samePrice, stored(earlier)).size).toBe(0);
  });

  it('ignores refunds among the other purchases of the days a new file shares with the last import', () => {
    const earlier = build(['2026-06-20,ESSO,-40.00', '2026-06-20,TIM HORTONS,-2.10', '2026-06-20,LOBLAWS,-86.12', '2026-06-21,AMAZON.CA,-25.00', '2026-06-21,PRESTO,-3.30']);
    const later = build(['2026-06-20,ESSO,40.00', '2026-06-21,AMAZON.CA,25.00', '2026-06-22,LOBLAWS,-31.40', '2026-06-23,NETFLIX.COM,-16.49']);
    expect(findRemappedRows(later, stored(earlier)).size).toBe(0);
  });

  it('still skips a re-imported file of daily habits with flipped signs, but not under the other date order', () => {
    const file = habits('2026-10-01', '2026-10-09').map((l) => l.replace(/^(\d{4})-(\d\d)-(\d\d)/, '$2/$3/$1'));
    const mdy = build(file, { dateFormat: 'MDY' });
    const dmy = build(file, { dateFormat: 'DMY' });
    expect(findRemappedRows(dmy, stored(mdy)).size).toBe(0);
    const flipped = build(file, { dateFormat: 'MDY', invertAmounts: true });
    expect(findRemappedRows(flipped, stored(mdy))).toEqual(ids(flipped));
  });

  it('imports a short new file whose rows also appear on its day/month-swapped dates', () => {
    // Nov 2 and 3 read DD/MM are Feb 11 and Mar 11, which hold the same habits and one-off purchases.
    const earlier = build([
      ...['2026-02-11', '2026-03-11'].flatMap((d) => [`${d},PRESTO FARE,-3.30`, `${d},PRESTO FARE,-3.30`, `${d},TIM HORTONS,-2.10`]),
      '2026-03-11,STARBUCKS,-5.25',
      '2026-03-11,SUBWAY,-9.45',
    ]);
    const file = build(['2026-11-02,TIM HORTONS,-2.10', '2026-11-03,PRESTO FARE,-3.30', '2026-11-03,PRESTO FARE,-3.30', '2026-11-03,STARBUCKS,-5.25', '2026-11-03,SUBWAY,-9.45']);
    expect(file).toHaveLength(5);
    expect(findRemappedRows(file, stored(earlier)).size).toBe(0);
    expect(importInOrder([earlier, file])).toEqual([0, 0]);
  });

  it('only pairs with CSV rows in the same account', () => {
    const file = ['2026-10-02,LOBLAWS,86.12', '2026-10-03,TIM HORTONS,2.10', '2026-10-05,NETFLIX.COM,16.49'];
    const flipped = build(file, { invertAmounts: true });
    expect(findRemappedRows(flipped, stored(build(file, {}, 'visa'))).size).toBe(0);
    expect(findRemappedRows(flipped, stored(build(file), { source: 'manual' })).size).toBe(0);
  });

  it('looks up each date in the file once, and no day/month swaps', () => {
    expect(remapLookupDates(build(['2026-03-04,A,-1.00', '2026-03-14,B,-1.00', '2026-03-04,C,-1.00']))).toEqual(['2026-03-04', '2026-03-14']);
  });
});

describe('saved column settings', () => {
  // CIBC exports have no header: date, description, debit, credit (and the card number on credit cards).
  const cibcSeptember = parseCsvText(['2026-09-02,LOBLAWS #1029,86.12,', '2026-09-05,PAYROLL ACME,,2450.00', '2026-09-09,NETFLIX.COM,16.49,'].join('\n'));
  // A month with no deposits leaves the credit column empty throughout.
  const cibcOctober = parseCsvText(['2026-10-01,RENT,1850.00,', '2026-10-03,TIM HORTONS,2.10,'].join('\n'));
  const rbc = (lines: string[]) =>
    parseCsvText(['"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"', ...lines].join('\n'));
  const account = (id: string, patch: Partial<Account> = {}): Account => ({
    id,
    name: id,
    institution: '',
    type: 'chequing',
    currency: 'CAD',
    balanceCents: 0,
    balanceUpdatedAt: null,
    createdAt: 0,
    ...patch,
  });

  it('gives every export of a layout the same signature, and other layouts another', () => {
    expect(importSignature(cibcOctober)).toBe(importSignature(cibcSeptember));
    const september = rbc(['Chequing,01234-5678901,9/3/2026,,"TIM HORTONS","TORONTO ON",-2.45,']);
    const october = rbc(['Chequing,01234-5678901,10/14/2026,,"PAYROLL","ACME CORP",2450.00,', 'Chequing,01234-5678901,10/15/2026,,"SHELL","",-60.00,']);
    expect(importSignature(october)).toBe(importSignature(september));
    expect(importSignature(september)).not.toBe(importSignature(cibcSeptember));
    // The header is compared loosely (case, spacing), but its names count.
    expect(importSignature(parseCsvText('Date,Description,Amount\n2026-10-02,A,-1.00'))).toBe(importSignature(parseCsvText('DATE , description,AMOUNT\n2026-11-02,B,-2.00')));
    expect(importSignature(parseCsvText('Date,Description,Amount\n2026-10-02,A,-1.00'))).not.toBe(importSignature(parseCsvText('Date,Payee,Amount\n2026-10-02,A,-1.00')));
    // Same column count, but the 5th holds a card number, not a balance.
    const td = parseCsvText('10/01/2026,RENT,1850.00,,4210.55');
    const cibcVisa = parseCsvText('2026-10-02,NETFLIX.COM,16.49,,4500********1234');
    expect(importSignature(td)).not.toBe(importSignature(cibcVisa));
  });

  it('uses the account’s own settings for a layout it has imported before', () => {
    const fixed: CsvMapping = { ...detectMapping(cibcSeptember), dateFormat: 'DMY', debitColumn: 3, creditColumn: 2 };
    const chequing = account('chq', { importProfile: { signature: importSignature(cibcSeptember), mapping: fixed } });
    expect(chooseMapping(cibcOctober, chequing, [chequing])).toEqual({ mapping: fixed, from: 'chq' });
  });

  it('borrows another account’s settings for the layout, guessing "Flip signs" again', () => {
    const csv = (d: string) => parseCsvText(['Date,Description,Amount', `${d},NETFLIX.COM,16.49`, `${d},AMAZON.CA,42.10`, `${d},PAYMENT THANK YOU,-500.00`].join('\n'));
    const saved: CsvMapping = { ...detectMapping(csv('03/04/2026'), 'chequing'), dateFormat: 'DMY' };
    const chequing = account('chq', { importProfile: { signature: importSignature(csv('03/04/2026')), mapping: saved } });
    const visa = account('visa', { type: 'credit' });
    expect(chooseMapping(csv('05/04/2026'), visa, [chequing, visa])).toEqual({ mapping: { ...saved, invertAmounts: true }, from: 'chq' });
    // A new account, not listed yet, borrows too.
    expect(chooseMapping(csv('05/04/2026'), { id: 'new', type: 'chequing' }, [chequing]).from).toBe('chq');
  });

  it('guesses afresh when no account has imported the layout', () => {
    const chequing = account('chq', { importProfile: { signature: importSignature(cibcSeptember), mapping: detectMapping(cibcSeptember) } });
    const file = rbc(['Chequing,01234-5678901,10/14/2026,,"PAYROLL","ACME CORP",2450.00,']);
    expect(chooseMapping(file, chequing, [chequing])).toEqual({ mapping: detectMapping(file, 'chequing'), from: null });
  });
});
