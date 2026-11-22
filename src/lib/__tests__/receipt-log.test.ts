import {
  DEFAULT_RECEIPT_CATEGORIES,
  UNASSIGNED,
  amountToCents,
  businessLabeler,
  byBusiness,
  categoryColumns,
  categoryForKey,
  isBindable,
  isValidEntry,
  newCategoryId,
  parseTracktableCsv,
  receiptCategoriesOf,
  receiptLogCsv,
  sanitizeAmount,
  suggestKey,
  summarize,
  validateReceiptCategories,
  withoutLogged,
  type ReceiptLogEntry,
} from '../receipt-log';
import { parseCsvText } from '../csv-text';

const rowsOf = (text: string) => parseCsvText(text).rows;

const cats = [...DEFAULT_RECEIPT_CATEGORIES];
const entry = (id: string, year: number, categoryId: string, cents: number, createdAt = 0): ReceiptLogEntry => ({ id, year, categoryId, cents, createdAt });

describe('typing an amount', () => {
  it('keeps digits and one decimal point, at most two decimals', () => {
    expect(sanitizeAmount('12a.3.45')).toBe('12.34');
    expect(sanitizeAmount('7,5')).toBe('7.5');
    expect(sanitizeAmount('1234567890123')).toBe('123456789');
  });

  it('reads cents exactly, and refuses zero', () => {
    expect(amountToCents('12.3')).toBe(1230);
    expect(amountToCents('.05')).toBe(5);
    expect(amountToCents('40')).toBe(4000);
    expect(amountToCents('0')).toBeNull();
    expect(amountToCents('.')).toBeNull();
    expect(amountToCents('')).toBeNull();
  });
});

describe('keys', () => {
  it('leaves digits, separators and spaces for typing amounts', () => {
    expect(isBindable('g')).toBe(true);
    expect(isBindable('5')).toBe(false);
    expect(isBindable(',')).toBe(false);
    expect(isBindable(' ')).toBe(false);
    expect(isBindable('Enter')).toBe(false);
  });

  it('finds a category by its key, either case', () => {
    expect(categoryForKey(cats, 'G')?.id).toBe('gas');
    expect(categoryForKey(cats, 'x')).toBeUndefined();
  });

  it('suggests a free key, the label’s first letter where it can', () => {
    expect(suggestKey('Parking', cats)).toBe('a'); // p is Personal's
    expect(suggestKey('Tools', cats)).toBe('t');
  });
});

describe('categories', () => {
  it('falls back to the defaults when the profile has none, or a broken list', () => {
    expect(receiptCategoriesOf(null).map((c) => c.id)).toEqual(['gas', 'food', 'materials', 'personal']);
    expect(receiptCategoriesOf({ receiptCategories: [{ id: 'gas', label: 'Gas', key: '1' }] })[0].key).toBe('g');
  });

  it('refuses repeated keys or names, and empty names', () => {
    expect(validateReceiptCategories(cats)).toBeNull();
    expect(validateReceiptCategories([...cats, { id: 'gear', label: 'Gear', key: 'g' }])).toMatch(/key G/);
    expect(validateReceiptCategories([...cats, { id: 'gas2', label: 'gas', key: 'z' }])).toMatch(/Two categories/);
    expect(validateReceiptCategories([{ id: 'x', label: ' ', key: 'x' }])).toMatch(/name/);
    expect(validateReceiptCategories([])).toMatch(/at least one/);
  });

  it('makes a new ID from the label, not one already taken', () => {
    expect(newCategoryId('Tools & Gear', [])).toBe('tools-gear');
    expect(newCategoryId('Gas', ['gas', 'gas-2'])).toBe('gas-3');
    expect(newCategoryId('!!!', [])).toBe('category');
  });
});

describe('summarize', () => {
  it('totals each year and category, oldest year first, with a grand total', () => {
    const { rows, total } = summarize(
      [entry('a', 2026, 'gas', 4000), entry('b', 2025, 'gas', 1000), entry('c', 2026, 'food', 250), entry('d', 2026, 'gas', 1)],
      ['gas', 'food', 'materials']
    );
    expect(rows.map((r) => r.label)).toEqual(['2025', '2026']);
    expect(rows[1].byCategory).toEqual({ gas: 4001, food: 250, materials: 0 });
    expect(rows[1].count).toBe(3);
    expect(total.cents).toBe(5251);
  });

  it('puts a removed category with entries after the listed ones', () => {
    expect(categoryColumns([entry('a', 2026, 'old', 1)], cats)).toEqual(['gas', 'food', 'materials', 'personal', 'old']);
  });
});

describe('Tracktable import', () => {
  const file = ['Year,Category,Amount', '2025,Gas,40.00', '2025,Gas,40.00', '2026,Food,12.50', '2026,Tools,99.99', '20x6,Gas,1', '2026,Gas,abc', ''].join('\r\n');

  it('reads the rows, adds categories it doesn’t know, and names the rows it skips', () => {
    const r = parseTracktableCsv(rowsOf(file), cats, 1000);
    expect(r.entries.map((e) => [e.year, e.categoryId, e.cents])).toEqual([
      [2025, 'gas', 4000],
      [2025, 'gas', 4000],
      [2026, 'food', 1250],
      [2026, 'tools', 9999],
    ]);
    expect(r.newCategories).toEqual([{ id: 'tools', label: 'Tools', key: 't' }]);
    expect(r.skipped).toHaveLength(2);
    expect(r.skipped[0]).toMatch(/Line 6/);
    // In the file's order.
    expect(r.entries.map((e) => e.createdAt)).toEqual([1000, 1001, 1002, 1003]);
  });

  it('gives identical rows their own IDs, the same ones each time, so a re-import adds nothing', () => {
    const a = parseTracktableCsv(rowsOf(file), cats).entries.map((e) => e.id);
    const b = parseTracktableCsv(rowsOf(file), cats).entries.map((e) => e.id);
    expect(new Set(a).size).toBe(4);
    expect(b).toEqual(a);
    // A newer export with one more receipt: the earlier ones keep their IDs.
    const c = parseTracktableCsv(rowsOf(file + '2025,Gas,40.00\r\n'), cats).entries.map((e) => e.id);
    expect(c.slice(0, 4)).toEqual(a);
    expect(c).toHaveLength(5);
  });

  it('leaves receipts already logged as they are, and adds only the new ones', () => {
    const first = parseTracktableCsv(rowsOf(file), cats, 1000).entries;
    // One edited here since, one deleted.
    const log = [{ ...first[0], cents: 4500 }, ...first.slice(2)];
    const r = withoutLogged(parseTracktableCsv(rowsOf(file + '2025,Gas,40.00\r\n'), cats, 5000), log);
    expect(r.alreadyLogged).toBe(3);
    // The deleted one (the second 40.00) and the new one; the edit isn't written over.
    expect(r.entries.map((e) => e.id)).toEqual([first[1].id, expect.any(String)]);
    expect(r.entries[1].id).not.toBe(first[1].id);
    expect(r.entries.some((e) => e.id === first[0].id)).toBe(false);
  });

  it('only adds a new category that a new receipt is in', () => {
    const r = parseTracktableCsv(rowsOf(file), cats);
    expect(withoutLogged(r, r.entries).newCategories).toEqual([]);
    expect(withoutLogged(r, []).newCategories).toHaveLength(1);
  });

  it('finds a category renamed here by its ID, so its receipts aren’t added again', () => {
    const before = parseTracktableCsv(rowsOf(file), cats).entries;
    const renamed = cats.map((c) => (c.id === 'gas' ? { ...c, label: 'Fuel' } : c));
    const r = parseTracktableCsv(rowsOf(file), renamed);
    expect(r.newCategories.map((c) => c.label)).toEqual(['Tools']);
    expect(r.entries.map((e) => e.id)).toEqual(before.map((e) => e.id));
    expect(withoutLogged(r, before).entries).toEqual([]);
  });

  it('reads back this app’s own CSV, summary and all', () => {
    const entries = [entry('a', 2025, 'gas', 4000, 1), entry('b', 2026, 'materials', 12345, 2)];
    const csv = receiptLogCsv(entries, cats);
    expect(csv).toContain('Year,Gas,Food,Materials,Personal,Total,Count');
    const r = parseTracktableCsv(rowsOf(csv), cats);
    expect(r.entries.map((e) => [e.year, e.categoryId, e.cents])).toEqual([
      [2025, 'gas', 4000],
      [2026, 'materials', 12345],
    ]);
    expect(r.newCategories).toEqual([]);
    expect(r.entries.map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('writes a refund as a number, and reads it back', () => {
    const entries = [entry('a', 2026, 'materials', 7589, 1), entry('r', 2026, 'materials', -1498, 2), entry('s', 2025, 'gas', -500, 3)];
    const csv = receiptLogCsv(entries, cats);
    expect(csv).toContain('2026,Materials,-14.98,r,');
    expect(csv).toContain('2025,-5.00,0.00,0.00,0.00,-5.00,1');
    expect(csv).not.toContain("'-");
    const r = parseTracktableCsv(rowsOf(csv), cats);
    expect(r.skipped).toEqual([]);
    expect(r.entries.map((e) => [e.id, e.cents])).toEqual([
      ['s', -500],
      ['a', 7589],
      ['r', -1498],
    ]);
    expect(parseTracktableCsv(rowsOf('Year,Category,Amount\n2026,Gas,0.00'), cats).skipped).toHaveLength(1);
  });

  it('knows this app’s own CSV again by its IDs: into the same log it adds nothing, into an empty one all', () => {
    // Typed here (random IDs, twins included) and imported from Tracktable (tt- IDs).
    const tracktable = parseTracktableCsv(rowsOf(file), cats, 1000).entries;
    const log = [entry('Xy7kQ2mN9pL4rT6vW8zA', 2025, 'gas', 4000, 1), entry('0a1b2c3d4e5f60718293', 2025, 'gas', 4000, 2), ...tracktable];
    const csv = receiptLogCsv(log, [...cats, { id: 'tools', label: 'Tools', key: 't' }]);
    expect(withoutLogged(parseTracktableCsv(rowsOf(csv), cats), log)).toMatchObject({ entries: [], alreadyLogged: log.length });
    const fresh = withoutLogged(parseTracktableCsv(rowsOf(csv), cats), []);
    expect(fresh.entries.map((e) => e.id).sort()).toEqual(log.map((e) => e.id).sort());
    // The Tracktable file itself, into that log, adds nothing either: the receipts typed here don't shift its twins.
    expect(withoutLogged(parseTracktableCsv(rowsOf(file), cats), fresh.entries).entries).toEqual([]);
  });

  it('skips a row whose ID isn’t one this app makes, or repeats, and derives one where it’s blank', () => {
    const csv = ['Year,Category,Amount,ID', '2026,Gas,1,a/b', '2026,Gas,2,__x__', '2026,Gas,3,ok-1', '2026,Gas,4,ok-1', '2026,Gas,5,'].join('\n');
    const r = parseTracktableCsv(rowsOf(csv), cats);
    expect(r.entries.map((e) => e.id)).toEqual(['ok-1', expect.stringMatching(/^tt-/)]);
    expect(r.skipped).toHaveLength(3);
  });

  it('refuses a file without the columns', () => {
    expect(() => parseTracktableCsv(rowsOf('Date,Description,Amount\n2026-01-01,x,1'), cats)).toThrow(/Tracktable/);
  });

  it('stops adding categories at the limit', () => {
    const many = ['Year,Category,Amount', ...['A1', 'B1', 'C1', 'D1', 'E1', 'F1'].map((l) => `2026,${l},1`)].join('\n');
    const r = parseTracktableCsv(rowsOf(many), cats);
    expect(r.newCategories).toHaveLength(5);
    expect(r.skipped[0]).toMatch(/no room/);
  });

  it('keeps a spreadsheet from reading a label as a formula', () => {
    const csv = receiptLogCsv([entry('a', 2026, 'x', 100)], [{ id: 'x', label: '=SUM(A1)', key: 'x' }]);
    expect(csv).toContain("'=SUM(A1)");
  });
});

describe('receipts for a business', () => {
  const gas = [{ id: 'gas', label: 'Gas', key: 'g' }];
  const businesses = [
    { id: 'studio', name: 'Studio' },
    { id: 'shop', name: 'Shop' },
  ];

  it('byBusiness totals each business in the order given, not assigned after them, then any others', () => {
    const totals = byBusiness(
      [
        { ...entry('a', 2026, 'gas', 100), businessId: 'shop' },
        entry('b', 2026, 'gas', 200),
        { ...entry('c', 2026, 'gas', 300), businessId: 'gone' },
        { ...entry('d', 2026, 'gas', 400), businessId: 'studio' },
        { ...entry('e', 2026, 'gas', 50), businessId: null },
      ],
      ['studio', 'shop']
    );
    expect(totals).toEqual([
      { id: 'studio', cents: 400, count: 1 },
      { id: 'shop', cents: 100, count: 1 },
      { id: UNASSIGNED, cents: 250, count: 2 },
      { id: 'gone', cents: 300, count: 1 },
    ]);
  });

  it('names a business, “Not assigned” for none, and one that’s gone', () => {
    const name = businessLabeler(businesses);
    expect([name('studio'), name(UNASSIGNED), name('gone')]).toEqual(['Studio', 'Not assigned', 'Removed business']);
  });

  it('the CSV says which business each receipt is for, and reads it back', () => {
    const log = [{ ...entry('r1', 2026, 'gas', 1234), businessId: 'shop' }, entry('r2', 2026, 'gas', 500)];
    const csv = receiptLogCsv(log, gas, businesses);
    const rows = rowsOf(csv);
    const at = rows.findIndex((r) => r[0] === 'Year' && r[1] === 'Category');
    expect(rows.slice(at, at + 3)).toEqual([
      ['Year', 'Category', 'Amount', 'ID', 'Business'],
      ['2026', 'Gas', '12.34', 'r1', 'Shop'],
      ['2026', 'Gas', '5.00', 'r2', ''],
    ]);
    const back = parseTracktableCsv(rows, gas, 0, businesses).entries;
    expect(back.map((e) => [e.id, e.businessId])).toEqual([
      ['r1', 'shop'],
      ['r2', undefined],
    ]);
  });

  it('a business name in a file that matches none leaves the receipt not assigned', () => {
    const rows = [
      ['Year', 'Category', 'Amount', 'ID', 'Business'],
      ['2026', 'Gas', '1.00', 'x1', 'Elsewhere'],
    ];
    expect(parseTracktableCsv(rows, gas, 0, businesses).entries[0].businessId).toBeUndefined();
  });

  it('an entry’s business must be an ID when it has one', () => {
    expect(isValidEntry({ year: 2026, categoryId: 'gas', cents: 1, businessId: 'shop' })).toBe(true);
    expect(isValidEntry({ year: 2026, categoryId: 'gas', cents: 1, businessId: null })).toBe(true);
    expect(isValidEntry({ year: 2026, categoryId: 'gas', cents: 1, businessId: '' })).toBe(false);
    // A refund: negative, and only a refund can name the sale it refunds.
    expect(isValidEntry({ year: 2026, categoryId: 'gas', cents: -1498, refundOf: 'sale' })).toBe(true);
    expect(isValidEntry({ year: 2026, categoryId: 'gas', cents: 1498, refundOf: 'sale' })).toBe(false);
    expect(isValidEntry({ year: 2026, categoryId: 'gas', cents: 0 })).toBe(false);
  });
});
