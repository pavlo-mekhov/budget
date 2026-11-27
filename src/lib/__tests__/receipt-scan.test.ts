import { scanScale as serverScanScale } from '../../../functions/src/scan/prepare';
import type { ReceiptLogEntry } from '../receipt-log';
import {
  confirmation,
  confirmedEntryOf,
  estimateMicros,
  fieldsOf,
  formatMicros,
  isStuck,
  liveFlags,
  pairOption,
  pairScans,
  paidTogether,
  withPhotos,
  parseScan,
  receiptMoney,
  refundLink,
  refundOptions,
  reviewOptions,
  salesOf,
  scanCosts,
  scanScale,
  scanStanding,
  signed,
  type ReceiptScan,
  type ScannedReceipt,
  type ScanReading,
} from '../receipt-scan';

const reading = (over: Partial<ScanReading> = {}): ScanReading => ({
  kind: 'purchase',
  date: '2026-03-14',
  dateText: null,
  time: null,
  vendorName: 'Northway Fuels',
  vendorAddress: null,
  description: 'Regular gas 41.2 L',
  subtotalCents: 4000,
  taxCents: 520,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 4520,
  redeemedCents: null,
  gstNumber: null,
  recipientName: null,
  paymentMethod: 'debit',
  cardType: 'Interac',
  cardLast4: null,
  currency: 'CAD',
  documentNumber: null,
  originalReference: null,
  originalDate: null,
  handwriting: null,
  confidence: 'high',
  confidenceNote: null,
  documentType: 'receipt',
  page: 0,
  pageCount: 0,
  photoProblem: 'none',
  ...over,
});

let n = 0;
const scan = (over: Partial<ReceiptScan> = {}): ReceiptScan => ({
  id: (++n).toString(16).padStart(64, '0'),
  fileName: 'IMG.jpg',
  path: '',
  contentType: 'image/jpeg',
  bytes: 1,
  status: 'read',
  error: null,
  hint: null,
  extracted: reading(),
  flags: [],
  model: 'claude-haiku-5-5',
  calls: [],
  costMicros: 0,
  review: 'needs_review',
  entryId: null,
  rotation: 0,
  kept: false,
  createdAt: 0,
  claimedAt: null,
  batchId: null,
  ...over,
});

const entry = (id: string, over: Partial<ReceiptLogEntry> = {}): ReceiptLogEntry => ({ id, year: 2026, month: 3, categoryId: 'gas', cents: 4520, createdAt: 0, ...over });

describe('pairOption', () => {
  it('fits a logged receipt with the same total in the same month best', () => {
    expect(pairOption(entry('a'), scan())).toMatchObject({ entryId: 'a', score: 130, flags: [] });
  });

  it('allows two cents either way', () => {
    expect(pairOption(entry('a', { cents: 4522 }), scan())?.score).toBe(125);
    expect(pairOption(entry('a', { cents: 4523 }), scan())).toBeNull();
  });

  it('fits a total logged as the subtotal, flagged', () => {
    const option = pairOption(entry('a', { cents: 4000 }), scan());
    expect(option?.flags.map((f) => f.code)).toEqual(['logged_subtotal']);
    expect(option?.flags[0].message).toContain('$45.20');
  });

  it('fits the month either side, flagged, but nothing further', () => {
    expect(pairOption(entry('a', { month: 4 }), scan())?.flags.map((f) => f.code)).toEqual(['logged_month']);
    expect(pairOption(entry('a', { month: 2 }), scan())?.flags.map((f) => f.code)).toEqual(['logged_month']);
    expect(pairOption(entry('a', { month: 5 }), scan())).toBeNull();
    // Across a new year too.
    expect(pairOption(entry('a', { year: 2025, month: 12 }), scan({ extracted: reading({ date: '2026-01-02' }) }))?.flags[0].code).toBe('logged_month');
  });

  it('fits an entry logged by year alone in that year', () => {
    expect(pairOption(entry('a', { month: null }), scan())?.score).toBe(105);
    expect(pairOption(entry('a', { month: null, year: 2025 }), scan())).toBeNull();
  });

  it('only fits the category the scan was uploaded under', () => {
    expect(pairOption(entry('a'), scan({ hint: { year: 2026, month: 3, categoryId: 'gas' } }))?.score).toBe(140);
    expect(pairOption(entry('a', { categoryId: 'food' }), scan({ hint: { year: 2026, month: 3, categoryId: 'gas' } }))).toBeNull();
  });

  it('fits better when the note names the vendor or what was bought', () => {
    expect(pairOption(entry('a', { note: 'northway gas' }), scan())?.score).toBe(150);
  });
});

describe('reviewOptions', () => {
  it('offers a foreign receipt the entry logged for it in CAD, which pairing can’t see, and confirming keeps the CAD', () => {
    const usd = scan({ extracted: reading({ date: '2026-10-09', currency: 'USD', subtotalCents: 5000, taxCents: 0, totalCents: 5000 }), hint: { year: 2026, month: 10, categoryId: 'materials' } });
    const logged = entry('cad', { year: 2026, month: 10, categoryId: 'materials', cents: 6850 });
    expect(pairOption(logged, usd)).toBeNull();
    const [option] = reviewOptions([logged], usd);
    expect(option).toMatchObject({ entryId: 'cad', flags: [{ code: 'logged_cad' }] });
    expect(option.flags[0].message).toContain('$68.50 CAD');
    const result = confirmation(usd, fieldsOf(usd.extracted), logged, { categoryId: 'gas' });
    expect(typeof result !== 'string' && result.entry).toMatchObject({ cents: 6850, receipt: { currency: 'USD', totalCents: 5000 } });
  });

  it('lists the fits first, then others near the receipt’s date, nearest first, flagged with what differs', () => {
    const s = scan({ hint: { year: 2026, month: 3, categoryId: 'gas' } });
    const options = reviewOptions(
      [
        entry('fit'),
        entry('april', { month: 4, cents: 4400 }),
        entry('typo', { cents: 4800 }),
        entry('food', { categoryId: 'food', cents: 4520 }),
        entry('june', { month: 6, cents: 4400 }),
        entry('lastYear', { year: 2025, cents: 4400 }),
        entry('refund', { cents: -4520 }),
        entry('done', { cents: 4400, scanId: 'other' }),
      ],
      s
    );
    expect(options.map((o) => o.entryId)).toEqual(['fit', 'typo', 'food', 'april']);
    expect(options[1].flags.map((f) => f.code)).toEqual(['logged_amount']);
    expect(options[1].flags[0].message).toBe('You logged $48.00, but the receipt’s total is $45.20: confirming logs the receipt’s total.');
    expect(options[2].flags.map((f) => f.code)).toEqual(['logged_category']);
    expect(options[3].flags.map((f) => f.code)).toEqual(['logged_amount', 'logged_month']);
  });

  it('offers one logged months off, within a year, only at the receipt’s total, flagged', () => {
    // Last year's shoebox logged in January under December; the receipt is from March.
    const logged = [entry('dec', { month: 12 }), entry('decOther', { month: 12, cents: 4400 }), entry('lastYear', { year: 2025, month: 2 })];
    expect(pairOption(logged[0], scan())).toBeNull();
    const options = reviewOptions(logged, scan());
    expect(options.map((o) => o.entryId)).toEqual(['dec']);
    expect(options[0].flags.map((f) => f.code)).toEqual(['logged_month']);
    expect(options[0].flags[0].message).toBe('Logged under December 2026, but the receipt is dated 2026-03-14.');
    // Up to a year off, across a new year too, nearest first.
    expect(reviewOptions(logged, scan({ extracted: reading({ date: '2026-02-10' }) })).map((o) => o.entryId)).toEqual(['dec', 'lastYear']);
    // A receipt in another currency can't be told by its amount.
    expect(reviewOptions(logged, scan({ extracted: reading({ currency: 'USD' }) }))).toEqual([]);
  });

  it('keeps the pairing’s own choice first, and offers a refund only refunds', () => {
    const s = scan();
    const paired = { entryId: 'b', score: 130, flags: [] };
    expect(reviewOptions([entry('a'), entry('b')], s, paired).map((o) => o.entryId)).toEqual(['b', 'a']);
    const refund = scan({ extracted: reading({ kind: 'refund', subtotalCents: -4000, taxCents: -520, totalCents: -4520 }) });
    expect(reviewOptions([entry('sale'), entry('back', { cents: -1000 })], refund).map((o) => o.entryId)).toEqual(['back']);
  });

  it('offers a scan that couldn’t be read the receipts logged near the month it was filed under, so it can be confirmed onto one', () => {
    const failed = scan({ status: 'failed', extracted: null, hint: { year: 2026, month: 3, categoryId: 'gas' } });
    const logged = [entry('gas', { cents: 4500 }), entry('food', { categoryId: 'food', cents: 4500 }), entry('may', { month: 5, cents: 4500 }), entry('done', { scanId: 'other' })];
    // Before anything is typed: the month it was filed under, its category first.
    expect(reviewOptions(logged, failed).map((o) => o.entryId)).toEqual(['gas', 'food']);
    // As typed: a total that matches what's logged isn't flagged, one that doesn't is, as for a reading.
    const typed = { ...fieldsOf(null), date: '2026-03-14', totalCents: 4500 };
    const [option] = reviewOptions(logged, failed, undefined, typed);
    expect(option).toEqual({ entryId: 'gas', score: 0, flags: [] });
    expect(reviewOptions(logged, failed, undefined, { ...typed, totalCents: 4700 })[0].flags.map((f) => f.code)).toEqual(['logged_amount']);
    // A typed date moves it; half a date doesn't.
    // (Those of March still listed, after it: logged at the typed total.)
    expect(reviewOptions(logged, failed, undefined, { ...typed, date: '2026-05-02' }).map((o) => o.entryId)).toEqual(['may', 'gas', 'food']);
    expect(reviewOptions(logged, failed, undefined, { ...typed, date: '2026-0' }).map((o) => o.entryId)).toEqual(['gas', 'food', 'may']);
    // Confirmed onto the logged receipt, not added as a second one.
    const result = confirmation(failed, typed, logged[0], { categoryId: 'personal' });
    expect(typeof result !== 'string' && result.entry).toMatchObject({ year: 2026, month: 3, categoryId: 'gas', cents: 4500, scanId: failed.id });
    // A refund typed by hand is offered refunds; one in another currency keeps what's logged in CAD.
    expect(reviewOptions([...logged, entry('back', { cents: -4500 })], failed, undefined, { ...typed, kind: 'refund', totalCents: -4500 }).map((o) => o.entryId)).toEqual(['back']);
    const usd = { ...typed, currency: 'USD', totalCents: 3300 };
    expect(reviewOptions(logged, failed, undefined, usd)[0].flags.map((f) => f.code)).toEqual(['logged_cad']);
    expect(confirmation(failed, usd, logged[0], { categoryId: 'personal' })).toMatchObject({ entry: { cents: 4500, receipt: { currency: 'USD', totalCents: 3300 } } });
    // With nothing to go by, nothing is offered.
    expect(reviewOptions(logged, { ...failed, hint: null })).toEqual([]);
    // A reading with nothing to go by (a photo kept that wasn't read as a receipt) goes by what's typed too.
    const mug = scan({ hint: null, extracted: reading({ photoProblem: 'not_a_receipt', totalCents: null, date: null }) });
    expect(reviewOptions(logged, mug)).toEqual([]);
    expect(reviewOptions(logged, mug, undefined, typed).map((o) => o.entryId)).toEqual(['food', 'gas', 'may']);
  });
});

describe('pairScans', () => {
  it('pairs each scan with its logged receipt, and lists what’s left on both sides', () => {
    const fuel = scan();
    const lumber = scan({ extracted: reading({ vendorName: 'Lakeshore Building Supply', totalCents: 11300, subtotalCents: 10000, taxCents: 1300 }) });
    const stray = scan({ extracted: reading({ totalCents: 999, subtotalCents: null, taxCents: null }) });
    const result = pairScans([entry('fuel'), entry('lumber', { cents: 11300, categoryId: 'materials' }), entry('lunch', { cents: 2100 })], [fuel, lumber, stray]);
    expect(result.pairs.get(fuel.id)?.entryId).toBe('fuel');
    expect(result.pairs.get(lumber.id)?.entryId).toBe('lumber');
    expect(result.unmatched).toEqual([stray.id]);
    expect(result.missing).toEqual(['lunch']);
  });

  it('asks when a scan fits two logged receipts equally well', () => {
    const fuel = scan();
    const result = pairScans([entry('a', { note: 'van' }), entry('b', { note: 'truck' })], [fuel]);
    expect(result.pairs.size).toBe(0);
    expect(result.unsure.get(fuel.id)?.map((o) => o.entryId)).toEqual(['a', 'b']);
    expect(result.missing).toEqual(['a', 'b']);
  });

  it('pairs two identical receipts with two identical entries without asking twice', () => {
    // Two $45.20 fill-ups in March, logged twice: either way round is the same.
    const [one, two] = [scan(), scan()];
    const result = pairScans([entry('a'), entry('b')], [one, two]);
    expect(result.unsure.size).toBe(0);
    expect(new Set([...result.pairs.values()].map((o) => o.entryId))).toEqual(new Set(['a', 'b']));
  });

  it('lets a note settle which of two receipts it is', () => {
    const fuel = scan();
    const result = pairScans([entry('a', { note: 'northway' }), entry('b', { note: 'costco' })], [fuel]);
    expect(result.pairs.get(fuel.id)?.entryId).toBe('a');
  });

  it('pairs the closer month first', () => {
    const fuel = scan();
    const result = pairScans([entry('april', { month: 4 }), entry('march')], [fuel]);
    expect(result.pairs.get(fuel.id)?.entryId).toBe('march');
  });

  it('leaves confirmed scans, unread scans and entries with a scan out of it', () => {
    const done = scan({ review: 'confirmed', entryId: 'done' });
    const result = pairScans(
      [entry('done', { scanId: done.id }), entry('taken', { scanId: 'f'.repeat(64) }), entry('open')],
      [done, scan({ status: 'queued', extracted: null }), scan({ status: 'failed', extracted: null })]
    );
    expect(result.pairs.size + result.unsure.size + result.unmatched.length).toBe(0);
    expect(result.missing).toEqual(['open']);
  });

  it('puts a confirmed scan back in when its receipt no longer names it', () => {
    // The entry written back from an older copy (a stale tab, an older ledger imported): its scan and receipt gone.
    const fuel = scan({ review: 'confirmed', entryId: 'gas' });
    expect(pairScans([entry('gas')], [fuel]).pairs.get(fuel.id)?.entryId).toBe('gas');
    // Another scan confirmed onto it since: this one has nothing to pair with, so it's in review unmatched.
    expect(pairScans([entry('gas', { scanId: 'f'.repeat(64) })], [fuel]).unmatched).toEqual([fuel.id]);
  });

  it('leaves out a scan just confirmed, before its own review comes back', () => {
    // Two $45.20 fill-ups, one scan confirmed onto `a`: the log names it at once, the scan still says needs_review.
    const [one, two] = [scan(), scan()];
    const result = pairScans([entry('a', { scanId: one.id, receipt: reading() }), entry('b')], [one, two]);
    expect(result.pairs.has(one.id)).toBe(false);
    expect(result.pairs.get(two.id)?.entryId).toBe('b');
    expect(result.unmatched).toEqual([]);
  });

  it('puts a confirmed scan whose receipt was deleted from the log back in, to pair again', () => {
    // Gas logged twice by mistake, the scan confirmed onto one copy, and that copy deleted.
    const fuel = scan({ review: 'confirmed', entryId: 'deleted' });
    const result = pairScans([entry('copy')], [fuel]);
    expect(result.pairs.get(fuel.id)?.entryId).toBe('copy');
    // The delete undone: it's confirmed onto that receipt again.
    expect(pairScans([entry('copy'), entry('deleted', { scanId: fuel.id, receipt: reading() })], [fuel]).pairs.size).toBe(0);
  });

  it('leaves out an entry that kept its confirmed receipt when the scan was deleted', () => {
    const fuel = scan();
    const result = pairScans([entry('kept', { scanId: null, receipt: reading() })], [fuel]);
    expect(result.pairs.size + result.unsure.size).toBe(0);
    expect(result.unmatched).toEqual([fuel.id]);
  });
});

describe('scanStanding', () => {
  it('is confirmed only while a logged receipt names it, whatever the scan says', () => {
    const none = new Set<string>();
    for (const [over, waiting] of [
      [{}, 'read'],
      [{ status: 'failed', extracted: null }, 'failed'],
      [{ status: 'uploaded', extracted: null }, 'unread'],
    ] as const) {
      const s = scan({ ...over, review: 'confirmed', entryId: 'deleted' });
      expect(scanStanding(s, new Set([s.id]))).toBe('confirmed');
      expect(scanStanding(s, none)).toBe(waiting);
    }
    expect(scanStanding(scan({ status: 'reading', extracted: null, claimedAt: 1000 }), none, 2000)).toBe('reading');
  });
});

describe('confirmedEntryOf', () => {
  it('opens a card slip shared by two receipts as the one asked for, else the one it’s the own scan of', () => {
    const x = { id: 'x', scanId: 'a', linkedScanIds: ['slip'] };
    // Its own scan deleted: only the shared slip is left.
    const y = { id: 'y', scanId: null, linkedScanIds: ['slip'] };
    expect(confirmedEntryOf([x, y], 'slip', 'y')).toBe(y);
    expect(confirmedEntryOf([x, y], 'slip', 'x')).toBe(x);
    expect(confirmedEntryOf([y, { ...x, linkedScanIds: null }, { id: 'z', scanId: 'slip', linkedScanIds: null }], 'slip')?.id).toBe('z');
    // One that doesn't name it isn't taken for it.
    expect(confirmedEntryOf([x, y], 'a', 'y')).toBe(x);
    expect(confirmedEntryOf([x, y], 'gone', 'y')).toBeUndefined();
  });
});

describe('confirmation', () => {
  const s = scan({ hint: { year: 2026, month: 3, categoryId: 'gas' } });

  it('logs the receipt’s total and month onto the entry', () => {
    const result = confirmation(s, fieldsOf(reading({ date: '2026-02-28' })), entry('a', { cents: 4000 }), { categoryId: 'personal' });
    expect(result).toMatchObject({ entry: { year: 2026, month: 2, cents: 4520, categoryId: 'gas', scanId: s.id } });
  });

  it('adds a new entry under the category picked, which Review starts at the one it was uploaded with', () => {
    expect(confirmation(s, fieldsOf(reading()), null, { categoryId: 'gas' })).toMatchObject({ entry: { categoryId: 'gas', month: 3 } });
    // Picked over the one it was uploaded with: a lunch in a batch uploaded as gas.
    expect(confirmation(s, fieldsOf(reading()), null, { categoryId: 'meals' })).toMatchObject({ entry: { categoryId: 'meals', month: 3 } });
    expect(confirmation(scan(), fieldsOf(reading()), null, { categoryId: 'personal', businessId: 'studio' })).toMatchObject({ entry: { categoryId: 'personal', businessId: 'studio' } });
  });

  it('needs a total, and a date or a month to file it under', () => {
    expect(confirmation(s, fieldsOf(reading({ totalCents: null })), null, { categoryId: 'gas' })).toMatch(/total/);
    expect(confirmation(scan(), fieldsOf(reading({ date: null })), null, { categoryId: 'gas' })).toMatch(/date/);
    expect(confirmation(s, fieldsOf(reading({ date: null })), null, { categoryId: 'gas' })).toMatchObject({ entry: { year: 2026, month: 3 } });
  });

  it('gives a dateless receipt on a year-only entry the month it was uploaded under only in that year', () => {
    const dateless = fieldsOf(reading({ date: null }));
    expect(confirmation(s, dateless, entry('tt-1', { year: 2024, month: null }), { categoryId: 'gas' })).toMatchObject({ entry: { year: 2024, month: null } });
    expect(confirmation(s, dateless, entry('tt-2', { year: 2026, month: null }), { categoryId: 'gas' })).toMatchObject({ entry: { year: 2026, month: 3 } });
  });

  it('refuses a detail longer than the rules take, before anything is written', () => {
    const clipped = 'x'.repeat(200);
    expect(confirmation(s, fieldsOf(reading({ description: clipped })), null, { categoryId: 'gas' })).toMatchObject({ entry: { receipt: { description: clipped } } });
    expect(confirmation(s, fieldsOf(reading({ description: `${clipped} (for the Smith deck)` })), null, { categoryId: 'gas' })).toMatch(/What was bought can be at most 200/);
    expect(confirmation(s, fieldsOf(reading({ vendorName: 'v'.repeat(121) })), null, { categoryId: 'gas' })).toMatch(/vendor/);
    // A purchase drops what it says about an original sale, so that can't stop it.
    expect(confirmation(s, fieldsOf(reading({ originalReference: 'r'.repeat(121) })), null, { categoryId: 'gas' })).toMatchObject({ entry: { receipt: { originalReference: null } } });
  });
});

describe('receiptMoney', () => {
  it('shows an amount in the receipt’s own currency, never one from away as CAD', () => {
    expect(receiptMoney(4520, 'CAD')).toBe('$45.20');
    expect(receiptMoney(4520, null)).toBe('$45.20');
    expect(receiptMoney(4520, 'USD')).toBe('US$45.20');
    expect(receiptMoney(123456, 'eur')).toBe('1,234.56 EUR');
    expect(receiptMoney(-4520, 'GBP')).toBe('-45.20 GBP');
  });
});

describe('isStuck', () => {
  const now = 100 * 60 * 60 * 1000;
  const minutes = (m: number) => now - m * 60 * 1000;

  it('is a scan nothing is reading: never claimed, or a read or batch cut off', () => {
    expect(isStuck({ status: 'uploaded', claimedAt: null, batchId: null }, now)).toBe(true);
    expect(isStuck({ status: 'reading', claimedAt: minutes(2), batchId: null }, now)).toBe(false);
    expect(isStuck({ status: 'reading', claimedAt: minutes(11), batchId: null }, now)).toBe(true);
    expect(isStuck({ status: 'queued', claimedAt: minutes(11), batchId: null }, now)).toBe(true);
    expect(isStuck({ status: 'queued', claimedAt: minutes(11), batchId: 'msgbatch_1' }, now)).toBe(false);
    expect(isStuck({ status: 'queued', claimedAt: minutes(26 * 60), batchId: 'msgbatch_1' }, now)).toBe(true);
    expect(isStuck({ status: 'read', claimedAt: minutes(26 * 60), batchId: null }, now)).toBe(false);
    expect(isStuck({ status: 'failed', claimedAt: null, batchId: null }, now)).toBe(false);
  });

  it('reads when and in what batch the server claimed it', () => {
    expect(parseScan('a'.repeat(64), { status: 'queued', claimedAt: 5, batchId: 'msgbatch_1' })).toMatchObject({ claimedAt: 5, batchId: 'msgbatch_1' });
    expect(parseScan('a'.repeat(64), { status: 'uploaded' })).toMatchObject({ claimedAt: null, batchId: null });
  });
});

describe('refunds', () => {
  // The test receipts' Rona pair: 7 bags of concrete and a form tube on 26 Oct, and 2 bags returned on 3 Nov, naming
  // the sale by its store and transaction number and its date. (The buyer and cards are made up.)
  const sale: ScannedReceipt = {
    ...fieldsOf(reading()),
    date: '2026-10-26',
    vendorName: 'RONA+ N.W. London',
    description: 'Tube form, concrete mix x7',
    subtotalCents: 6716,
    taxCents: 873,
    totalCents: 7589,
    documentNumber: '0028 82641 25',
    paymentMethod: 'card',
    cardType: 'Visa',
    cardLast4: '1111',
  };
  const refund: ScannedReceipt = {
    ...sale,
    kind: 'refund',
    date: '2026-11-03',
    vendorName: 'RONA Inc.',
    description: 'Return: concrete mix x2',
    subtotalCents: -1326,
    taxCents: -172,
    totalCents: -1498,
    documentNumber: null,
    originalReference: 'Orig Str: 82641 Trx: 28',
    originalDate: '2026-10-26',
  };
  const logged = (id: string, receipt: ScannedReceipt, over: Partial<ReceiptLogEntry> = {}) => ({
    entry: entry(id, { year: 2026, month: Number(receipt.date!.slice(5, 7)), categoryId: 'materials', cents: receipt.totalCents!, receipt, ...over }),
    receipt,
  });

  it('finds its sale by the date and the store and transaction numbers it prints', () => {
    const options = refundOptions(refund, [logged('sale', sale), logged('other', { ...sale, date: '2026-10-20', documentNumber: '0003 82641 11' })]);
    expect(options[0]).toMatchObject({ entryId: 'sale', score: 10 + 50 + 80 + 10 + 10 });
    expect(options[0].why.join(', ')).toBe('same vendor, the sale’s date, 2026-10-26, its numbers 28, 82641, the same card …1111, what it returns (concrete, mix)');
    expect(refundLink(options)?.entryId).toBe('sale');
  });

  it('links on the date alone when the sale’s number wasn’t read', () => {
    expect(refundLink(refundOptions(refund, [logged('sale', { ...sale, documentNumber: null })]))?.entryId).toBe('sale');
  });

  it('never a sale from another vendor, after the refund, smaller than it, or itself a refund', () => {
    expect(refundOptions(refund, [logged('a', { ...sale, vendorName: 'Northway Fuels' })])).toEqual([]);
    expect(refundOptions(refund, [logged('b', { ...sale, date: '2026-11-05' })])).toEqual([]);
    expect(refundOptions(refund, [logged('c', { ...sale, totalCents: 1000 })])).toEqual([]);
    expect(refundOptions(refund, [logged('d', refund)])).toEqual([]);
    expect(refundOptions(sale, [logged('e', sale)])).toEqual([]);
  });

  it('leaves it to the person when nothing it prints fits, or two sales fit alike', () => {
    const vague = { ...refund, originalReference: null, originalDate: null, cardLast4: null };
    expect(refundLink(refundOptions(vague, [logged('sale', sale)]))).toBeNull();
    const twins = refundOptions(refund, [logged('x', sale), logged('y', sale)]);
    expect(twins).toHaveLength(2);
    expect(refundLink(twins)).toBeNull();
  });

  it('reads a sale’s receipt from its paired scan before it’s confirmed', () => {
    const s = scan({ extracted: { ...reading(), ...sale } });
    const e = entry('sale', { year: 2026, month: 10, cents: 7589 });
    const pairing = pairScans([e], [s]);
    expect(salesOf([e], [s], pairing)).toEqual([{ entry: e, receipt: expect.objectContaining({ documentNumber: '0028 82641 25' }), transactionIds: [] }]);
  });

  // Canadian Tire, 31 Aug: oil filters, oil and a drain pan at 18:52 and fuel at 18:28, then four filters returned at
  // 19:14. The refund names its sale by the transaction ID printed under the sale's barcode, zeros miscounted.
  describe('by the transaction ID under the sale’s barcode', () => {
    const ct = (over: Partial<ScannedReceipt>): ScannedReceipt => ({ ...sale, vendorName: 'Canadian Tire', date: '2026-08-31', documentNumber: null, cardLast4: '8711', ...over });
    const parts = ct({ description: 'oil filters, engine oil, drain container', totalCents: 29371 });
    const fuel = ct({ description: 'Regular fuel 112.387 L at $1.779/L, pump 08', totalCents: 19994, documentNumber: '462624' });
    const returned = ct({ kind: 'refund', description: 'return: 2 HP1017 oil filters, 2 CAS2 oil filters', totalCents: -9035, originalReference: 'ORIG TRN ID:00425260831423370000000010053', originalDate: '2026-08-31' });
    const at = (id: string, receipt: ScannedReceipt, transactionIds?: string[]) => ({ ...logged(id, receipt), transactionIds });

    it('links the sale whose transaction ID it names, however many zeros were read', () => {
      const options = refundOptions(returned, [at('fuel', fuel, ['00425260831828000000010040']), at('parts', parts, ['0042526083142337000000010053'])]);
      expect(options[0]).toMatchObject({ entryId: 'parts' });
      expect(options[0].why).toContain('its transaction ID');
      expect(refundLink(options)?.entryId).toBe('parts');
    });

    it('with no ID read, takes the sale with the items it returns over another of that day', () => {
      const options = refundOptions(returned, [at('fuel', fuel), at('parts', parts)]);
      expect(options.map((o) => o.entryId)).toEqual(['parts', 'fuel']);
      expect(refundLink(options)?.entryId).toBe('parts');
    });

    it('reads the transaction IDs off a logged sale’s scans', () => {
      const s = scan({ extracted: { ...reading(), ...parts, transactionId: '0042526083142337000000010053' } });
      const e = entry('parts', { year: 2026, month: 8, cents: 29371, scanId: s.id, receipt: parts });
      expect(salesOf([e], [s], pairScans([e], [s]))[0].transactionIds).toEqual(['0042526083142337000000010053']);
    });
  });

  it('signs amounts by the kind, however they were typed', () => {
    expect(signed({ ...refund, subtotalCents: 1326, totalCents: 1498 })).toMatchObject({ subtotalCents: -1326, taxCents: -172, totalCents: -1498 });
    expect(signed({ ...sale, totalCents: -7589 }).totalCents).toBe(7589);
    // A refund's HST 0.00 is 0, not -0, which Firestore would write as a double the rules refuse.
    expect(Object.is(signed({ ...refund, taxCents: 0, tipCents: -0 }).taxCents, 0)).toBe(true);
    expect(Object.is(signed({ ...refund, taxCents: 0, tipCents: -0 }).tipCents, 0)).toBe(true);
  });

  it('confirms a refund as a negative entry under its sale’s category and business, linked to it', () => {
    const original = entry('sale', { categoryId: 'materials', businessId: 'reno', cents: 7589 });
    const result = confirmation(scan(), { ...refund, totalCents: 1498 }, null, { categoryId: 'personal' }, original);
    expect(result).toMatchObject({ entry: { cents: -1498, categoryId: 'materials', businessId: 'reno', refundOf: 'sale', month: 11, receipt: { kind: 'refund', totalCents: -1498 } } });
    // Unlinked, it's filed as picked.
    expect(confirmation(scan(), refund, null, { categoryId: 'personal' })).toMatchObject({ entry: { cents: -1498, categoryId: 'personal', refundOf: null } });
    // A purchase never refunds anything, and keeps no original's details.
    expect(confirmation(scan(), sale, null, { categoryId: 'personal' }, original)).toMatchObject({ entry: { cents: 7589, refundOf: null, receipt: { originalReference: null } } });
  });

  it('never confirms a refund onto a logged sale, or a purchase onto a logged refund', () => {
    const logged = entry('sale', { year: 2026, month: 11, cents: 1498 });
    expect(confirmation(scan(), refund, logged, { categoryId: 'personal' })).toMatch(/purchase in the log/);
    expect(confirmation(scan(), { ...sale, date: '2026-11-03' }, entry('back', { year: 2026, month: 11, cents: -7589 }), { categoryId: 'personal' })).toMatch(/refund in the log/);
    // The receipt already on it can be put right.
    const confirmed = scan();
    expect(confirmation(confirmed, refund, { ...logged, scanId: confirmed.id }, { categoryId: 'personal' })).toMatchObject({ entry: { cents: -1498 } });
  });

  it('logs a receipt in another currency at what it cost in CAD, never its own amount', () => {
    const usd = { ...sale, currency: 'USD', subtotalCents: 5000, taxCents: 0, totalCents: 5000 };
    // Onto a receipt logged at the card's C$68.50: that stays.
    const logged = entry('usd', { year: 2026, month: 10, categoryId: 'materials', cents: 6850 });
    expect(confirmation(scan(), usd, logged, { categoryId: 'personal' })).toMatchObject({ entry: { cents: 6850, receipt: { currency: 'USD', totalCents: 5000 } } });
    expect(confirmation(scan(), usd, logged, { categoryId: 'personal' }, null, 6900)).toMatchObject({ entry: { cents: 6900 } });
    // Added to the log, it needs the CAD amount typed.
    expect(confirmation(scan(), usd, null, { categoryId: 'personal' })).toMatch(/cost in CAD/);
    expect(confirmation(scan(), usd, null, { categoryId: 'personal' }, null, 6850)).toMatchObject({ entry: { cents: 6850 } });
    expect(confirmation(scan(), { ...usd, kind: 'refund' }, null, { categoryId: 'personal' }, null, 6850)).toMatchObject({ entry: { cents: -6850, receipt: { totalCents: -5000 } } });
  });

  it('pairs a refund with a refund logged as one, never with its sale', () => {
    const s = scan({ extracted: { ...reading(), ...refund } });
    expect(pairOption(entry('r', { year: 2026, month: 11, categoryId: 'materials', cents: -1498 }), s)?.score).toBe(130);
    // A full refund matches its sale's amount: still not a pair.
    const full = scan({ extracted: { ...reading(), ...refund, totalCents: -7589 } });
    expect(pairOption(entry('sale', { year: 2026, month: 11, cents: 7589 }), full)).toBeNull();
  });
});

describe('cost', () => {
  const call = (model: string, inputTokens: number, outputTokens: number, costMicros: number) => ({ model, batch: false, inputTokens, outputTokens, costMicros, at: 0 });

  it('estimates from defaults until there’s history, halved in a batch', () => {
    // Haiku 5.5 at $0.10 / $0.50 per million: 5300 in + 1500 out = 530 + 750 µ$ (as measured on real receipts).
    expect(estimateMicros(10, 'haiku', 'live', [])).toBe(12800);
    expect(estimateMicros(10, 'haiku', 'batch', [])).toBe(6400);
    // Auto adds Sonnet for 15% of receipts: 5300 × 2 + 1500 × 10 = 25600 µ$ each.
    expect(estimateMicros(10, 'auto', 'live', [])).toBeCloseTo(12800 + 0.15 * 10 * 25600);
  });

  it('estimates from the tokens earlier scans took', () => {
    const history = [1, 2, 3].map(() => scan({ calls: [call('claude-haiku-5-5', 1000, 200, 200)] }));
    expect(estimateMicros(1, 'haiku', 'live', history)).toBe(1000 * 0.1 + 200 * 0.5);
  });

  it('adds up what scanning has cost', () => {
    const scans = [scan({ calls: [call('claude-haiku-5-5', 2000, 500, 450)], costMicros: 450 }), scan({ calls: [call('claude-haiku-5-5', 2000, 500, 450), call('claude-sonnet-5-5', 2000, 600, 10000)], costMicros: 10450 }), scan()];
    const costs = scanCosts(scans);
    expect(costs).toMatchObject({ totalMicros: 10900, read: 2, perReceiptMicros: 5450 });
    expect(costs.byModel.find((m) => m.model === 'claude-sonnet-5-5')).toMatchObject({ calls: 1, outputTokens: 600 });
  });

  it('shows fractions of a cent', () => {
    expect(formatMicros(580)).toBe('$0.0006');
    expect(formatMicros(58_000)).toBe('$0.058');
    expect(formatMicros(1_234_000)).toBe('$1.23');
  });
});

describe('parseScan', () => {
  it('reads a stored scan, and refuses what isn’t one', () => {
    const id = 'a'.repeat(64);
    const parsed = parseScan(id, { fileName: 'r.jpg', status: 'read', extracted: reading(), flags: [{ code: 'tax_rate', message: 'x' }, { bad: 1 }], calls: [{ model: 'claude-haiku-5-5', costMicros: 5, inputTokens: 1, outputTokens: 1 }], costMicros: 5, review: 'needs_review', createdAt: 1 });
    expect(parsed).toMatchObject({ id, status: 'read', flags: [{ code: 'tax_rate' }], costMicros: 5, extracted: { totalCents: 4520, confidence: 'high' } });
    expect(parseScan('short', { status: 'read' })).toBeNull();
    expect(parseScan(id, { status: 'lost' })).toBeNull();
  });

  it('gives stored store money the receipt’s sign', () => {
    const id = 'a'.repeat(64);
    expect(parseScan(id, { status: 'read', extracted: reading({ totalCents: 4258, redeemedCents: -262 }) })?.extracted).toMatchObject({ totalCents: 4258, redeemedCents: 262 });
    expect(parseScan(id, { status: 'read', extracted: reading({ kind: 'refund', subtotalCents: -4000, taxCents: -520, totalCents: -4258, redeemedCents: 262 }) })?.extracted).toMatchObject({ totalCents: -4258, redeemedCents: -262 });
  });

  it('reads a stored sale store money paid for in full at the till’s total', () => {
    const id = 'a'.repeat(64);
    expect(parseScan(id, { status: 'read', extracted: reading({ totalCents: 0, redeemedCents: 4520 }) })?.extracted).toMatchObject({ totalCents: 4520, redeemedCents: null });
    expect(parseScan(id, { status: 'read', extracted: reading({ kind: 'refund', subtotalCents: -4000, taxCents: -520, totalCents: null, redeemedCents: 4520 }) })?.extracted).toMatchObject({ totalCents: -4520, redeemedCents: null });
    expect(parseScan(id, { status: 'read', extracted: reading({ totalCents: 4520, redeemedCents: 4520 }) })?.extracted).toMatchObject({ totalCents: 4520, redeemedCents: null });
    expect(parseScan(id, { status: 'read', extracted: reading({ subtotalCents: 8000, taxCents: 1040, totalCents: 4520, redeemedCents: 4520 }) })?.extracted).toMatchObject({ totalCents: 4520, redeemedCents: 4520 });
  });
});

describe('scanScale', () => {
  it('sizes an upload as the server sizes it for the model', () => {
    const sizes: [number, number][] = [[4000, 3000], [800, 600], [1600, 1600], [3139, 512], [512, 3139], [1800, 6000], [800, 20000], [20000, 800], [3000, 1360], [0, 0]];
    for (const [w, h] of sizes) expect(scanScale(w, h)).toBe(serverScanScale(w, h));
  });

  it('keeps a long strip legible, either way round', () => {
    expect(scanScale(3139, 512)).toBe(1);
    expect(scanScale(512, 3139)).toBe(1);
    expect(Math.round(1800 * scanScale(1800, 6000))).toBe(900);
    expect(Math.round(4000 * scanScale(4000, 3000))).toBe(1600);
  });
});

describe('paidTogether', () => {
  // A card slip of $358.72 for two invoices logged one by one: $231.03 and $127.69.
  const slip = (over: Partial<ScanReading> = {}) => scan({ extracted: reading({ vendorName: 'Fanshawe Motors Tirecraft', date: '2026-08-31', totalCents: 35872, subtotalCents: null, taxCents: null, ...over }) });
  const a = entry('a', { month: 8, categoryId: 'vehicles', cents: 23103, createdAt: 1 });
  const b = entry('b', { month: 8, categoryId: 'vehicles', cents: 12769, createdAt: 2 });
  const none = new Map<string, ReceiptScan>();

  it('offers the logged receipts whose amounts come to its total', () => {
    const s = slip();
    expect(paidTogether([a, b, entry('c', { month: 8, cents: 5000 })], s, none)).toEqual([{ entryIds: ['a', 'b'], sure: false }]);
  });

  it('is sure when they are its vendor’s', () => {
    const s = slip();
    expect(paidTogether([a, b], s, none, [s.id], () => 'FANSHAWE MOTORS')).toEqual([{ entryIds: ['a', 'b'], sure: true }]);
  });

  it('leaves out another vendor’s, another month’s, the other kind, and one with a card slip already', () => {
    const s = slip();
    const other = scan({ extracted: reading({ documentType: 'payment_slip', totalCents: 23103 }) });
    expect(paidTogether([a, b], s, none, [s.id], (e) => (e.id === 'a' ? 'Home Depot' : null))).toEqual([]);
    expect(paidTogether([a, { ...b, month: 10 }], s, none)).toEqual([]);
    expect(paidTogether([a, b], slip({ kind: 'refund', totalCents: -35872 }), none)).toEqual([]);
    expect(paidTogether([{ ...a, linkedScanIds: [other.id] }, b], s, new Map([[other.id, other]]))).toEqual([]);
    expect(paidTogether([a, b], slip({ currency: 'USD' }), none)).toEqual([]);
  });

  it('puts the slip on a logged receipt with none yet, which keeps it when its own is confirmed', () => {
    const s = slip();
    const put = withPhotos(b, [s.id]);
    expect(put).toMatchObject({ scanId: null, receipt: null, linkedScanIds: [s.id], cents: 12769 });
    const invoice = scan({ extracted: reading({ vendorName: 'Fanshawe Motors Tirecraft', date: '2026-08-26', totalCents: 12769 }) });
    const result = confirmation(invoice, fieldsOf(invoice.extracted), { ...b, ...put, receipt: null }, { categoryId: 'vehicles' });
    expect(typeof result !== 'string' && result.entry).toMatchObject({ scanId: invoice.id, linkedScanIds: [s.id], cents: 12769 });
  });
});

describe('liveFlags', () => {
  const fields = (over: Partial<ScanReading>) => fieldsOf(reading({ gstNumber: '123456789 RT0001', ...over }));

  it('says a fee before tax printed after the subtotal is one, and how much to put in', () => {
    // SiteOne: subtotal $3,749.36, HST $508.86, freight $165.00, total $4,423.22.
    const flags = liveFlags(fields({ subtotalCents: 374936, taxCents: 50886, totalCents: 442322 }));
    expect(flags).toEqual([expect.objectContaining({ code: 'math', addToSubtotal: 16500 })]);
    expect(liveFlags(fields({ subtotalCents: 374936 + 16500, taxCents: 50886, totalCents: 442322 }))).toEqual([]);
  });

  it('flags a sum that is off otherwise, and a GST/HST rate that is neither 13% nor 5%', () => {
    expect(liveFlags(fields({ subtotalCents: 4000, taxCents: 520, totalCents: 4720 })).map((f) => [f.code, f.addToSubtotal])).toEqual([['math', undefined]]);
    expect(liveFlags(fields({ subtotalCents: 4000, taxCents: 300, totalCents: 4300 })).map((f) => f.code)).toEqual(['tax_rate']);
  });

  it('asks for the GST/HST number from $100 at the till, store money or a gift card included', () => {
    // $120.00 + $15.60 HST = $135.60: $40.00 on a gift card, $95.60 on the card.
    expect(liveFlags(fields({ subtotalCents: 12000, taxCents: 1560, totalCents: 9560, redeemedCents: 4000, gstNumber: null })).map((f) => f.code)).toEqual(['store_money', 'no_gst_number']);
    expect(liveFlags(fields({ subtotalCents: 8000, taxCents: 1040, totalCents: 9040, gstNumber: null }))).toEqual([]);
  });

  it('asks for store money to be checked on the receipt, as it is typed, and not once it is cleared', () => {
    // TOTAL $92.59: $2.62 of Canadian Tire Money, $89.97 on the card.
    const ct = { subtotalCents: 8194, taxCents: 1065, totalCents: 8997 };
    expect(liveFlags(fields({ ...ct, redeemedCents: 262 }))).toEqual([{ code: 'store_money', message: '$2.62 of store money or a gift card used: the total, $89.97, is what was left to pay. Check it on the receipt.' }]);
    expect(liveFlags(fields({ ...ct, totalCents: 9259, redeemedCents: null }))).toEqual([]);
  });
});

describe('withPhotos', () => {
  it('fills in what the confirmed receipt lacks from the other photo, and changes nothing it has', () => {
    const first = scan({ extracted: reading({ vendorName: 'Sittone Landscape Supply', gstNumber: null, documentNumber: null, date: '2026-08-31' }) });
    const second = scan({ extracted: reading({ vendorName: 'SiteOne Landscape Supply', gstNumber: '137797312', documentNumber: '169072924-001', date: '2026-07-22' }) });
    const e = entry('a', { scanId: first.id, receipt: fieldsOf(first.extracted) });
    const next = withPhotos(e, [second.id], [second.extracted]);
    expect(next.linkedScanIds).toEqual([second.id]);
    expect(next.receipt).toMatchObject({ vendorName: 'Sittone Landscape Supply', date: '2026-08-31', gstNumber: '137797312', documentNumber: '169072924-001' });
    // Undo: as it was.
    expect(withPhotos(e, []).receipt).toMatchObject({ gstNumber: null, documentNumber: null });
  });
});
