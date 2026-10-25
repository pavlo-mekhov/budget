import { defaultCategories } from '../defaults';
import { buildPdfTransactions, dateInPeriod, looksLikePdf, NeoStatementError, parseNeoStatement, statementBalanceDate, type PdfTextItem } from '../neo-pdf';

import statementText from './fixtures/neo-statement.json';

// The text pdf.js reads from fixtures/neo-statement.pdf, a synthetic statement laid out like Neo's
// (make-neo-statement.mjs builds both). Never a real statement: those hold a name, address and account number.
const pages = statementText as PdfTextItem[][];
const validIds = new Set(defaultCategories().map((c) => c.id));

/** The fixture with one item's text changed. */
function edit(match: (item: PdfTextItem, page: number) => boolean, str: string): PdfTextItem[][] {
  return pages.map((items, p) => items.map((i) => (match(i, p) ? { ...i, str } : i)));
}

describe('parseNeoStatement', () => {
  it('reads the period, balances and every row, across pages', () => {
    const s = parseNeoStatement(pages);
    expect(s).toMatchObject({ from: '2026-12-15', to: '2027-01-14', openingCents: 125000, closingCents: 54920, totalCreditsCents: 80000, totalDebitsCents: 150080 });
    expect(s.rows.map((r) => [r.date, r.postedDate, r.description, r.amountCents, r.balanceCents])).toEqual([
      // A statement spanning New Year: December rows are 2026, January rows 2027.
      ['2026-12-30', '2026-12-31', 'Interac e-transfer sent from RYAN X', 30000, 155000],
      ['2026-12-31', '2027-01-02', 'e-Transfer to Jordan Lee', -120000, 35000],
      ['2027-01-02', '2027-01-02', 'PRESTO FARE/TORONTO', -330, 34670],
      ['2027-01-02', '2027-01-02', 'PRESTO FARE/TORONTO', -330, 34340],
      // The description that wraps onto a second line is joined; the repeated header on page 3 is skipped.
      ['2027-01-05', '2027-01-06', 'AMAZON.CA*AB12C MARKETPLACE AMZN.COM/BILL ON', -4210, 30130],
      ['2027-01-09', '2027-01-09', 'Transfer from Savings', 50000, 80130],
      ['2027-01-14', '2027-01-15', 'TIM HORTONS #2231', -210, 79920],
      ['2027-01-20', '2027-01-20', 'Transfer to Savings', -25000, 54920],
    ]);
    expect(s.rows.map((r) => r.page)).toEqual([2, 2, 2, 3, 3, 3, 3, 3]);
  });

  it('stops at the row whose running balance doesn’t add up', () => {
    // Misread 42.10 as 42.70: that row's balance no longer follows.
    const broken = edit((i) => i.str === '-42.10', '-42.70');
    expect(() => parseNeoStatement(broken)).toThrow(NeoStatementError);
    try {
      parseNeoStatement(broken);
    } catch (e) {
      expect((e as NeoStatementError).row).toMatch(/^Jan 5 Jan 6 AMAZON\.CA/);
      expect((e as Error).message).toMatch(/\$343\.40 \+ -\$42\.70 should be \$300\.70, but the statement says \$301\.30/);
    }
  });

  it('checks the rows against the closing balance and the totals', () => {
    expect(() => parseNeoStatement(edit((i, p) => p === 0 && i.str === '$549.20', '$549.30'))).toThrow(/closing balance is \$549\.30/);
    expect(() => parseNeoStatement(edit((i) => i.str === '$800.00', '$810.00'))).toThrow(/credits add up to \$800\.00, but the statement’s total is \$810\.00/);
    expect(() => parseNeoStatement(edit((i) => i.str === '-$1,500.80', '-$1,500.00'))).toThrow(/debits add up to \$1500\.80/);
  });

  it('says what’s missing from something that isn’t a Neo statement', () => {
    expect(() => parseNeoStatement([[{ str: 'Hello', x: 0, y: 0 }]])).toThrow(/statement period/);
    expect(() => parseNeoStatement(edit((i) => i.str === 'Description', 'Details'))).toThrow(/transactions table/);
  });
});

describe('looksLikePdf', () => {
  it('knows a PDF by its first bytes', () => {
    const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
    expect(looksLikePdf(bytes('%PDF-1.4\n...'))).toBe(true);
    expect(looksLikePdf(bytes('Date,Description,Amount'))).toBe(false);
    expect(looksLikePdf(new ArrayBuffer(0))).toBe(false);
  });
});

describe('dateInPeriod', () => {
  it('picks the year nearest the period', () => {
    expect(dateInPeriod('Sep 11', '2026-09-01', '2026-09-30')).toBe('2026-09-11');
    expect(dateInPeriod('Dec 31', '2027-01-01', '2027-01-31')).toBe('2026-12-31');
    expect(dateInPeriod('Jan 1', '2026-12-01', '2026-12-31')).toBe('2027-01-01');
    expect(dateInPeriod('Feb 29', '2028-02-01', '2028-02-29')).toBe('2028-02-29');
    expect(dateInPeriod('Foo 1', '2026-09-01', '2026-09-30')).toBeNull();
  });
});

describe('buildPdfTransactions', () => {
  it('keeps identical rows on one day apart by their running balance, and repeats IDs for an overlapping statement', () => {
    const s = parseNeoStatement(pages);
    const txs = buildPdfTransactions(s, 'neo', [], validIds);
    expect(new Set(txs.map((t) => t.id)).size).toBe(8);
    expect(txs.every((t) => t.id.startsWith('pdf-') && t.source === 'pdf')).toBe(true);
    expect(buildPdfTransactions(parseNeoStatement(pages), 'neo', [], validIds).map((t) => t.id)).toEqual(txs.map((t) => t.id));
    expect(buildPdfTransactions(s, 'other', [], validIds)[0].id).not.toBe(txs[0].id);
    expect(txs.find((t) => t.description === 'TIM HORTONS #2231')?.categoryId).toBe('coffee');
  });

  it('dates a row by its transaction date', () => {
    const txs = buildPdfTransactions(parseNeoStatement(pages), 'neo', [], validIds);
    expect(txs.find((t) => t.description === 'TIM HORTONS #2231')).toMatchObject({ date: '2027-01-14' });
    expect(txs.find((t) => t.description === 'TIM HORTONS #2231')).not.toHaveProperty('postedDate');
  });
});

describe('statementBalanceDate', () => {
  it('is the period’s end, or the latest transaction date printed after it', () => {
    const s = parseNeoStatement(pages);
    // The fixture prints a row from Jan 20, after the period ends on Jan 14: the closing balance includes it.
    expect(statementBalanceDate(s)).toBe('2027-01-20');
    expect(statementBalanceDate({ ...s, rows: s.rows.slice(0, 6) })).toBe('2027-01-14');
    // A row from Jan 14 posted Jan 15 doesn't move it: rows on the next statement from Jan 15 are after it.
    expect(statementBalanceDate({ ...s, rows: s.rows.slice(0, 7) })).toBe('2027-01-14');
  });
});
