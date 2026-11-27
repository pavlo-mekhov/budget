import { amountRelation, bundleScans, combine, documentsOf, roleOf, sameReceipt, splitUnit } from '../receipt-bundle';
import { isValidEntry, type ReceiptLogEntry } from '../receipt-log';
import { clockTime, confirmation, confirmChanges, deletedScanChanges, fieldsOf, namedScans, pairScans, restoredEntry, reviewOptions, unconfirmChanges, withPhotos, type ReceiptScan, type ScanReading } from '../receipt-scan';

const reading = (over: Partial<ScanReading> = {}): ScanReading => ({
  kind: 'purchase',
  date: '2026-11-03',
  dateText: null,
  time: null,
  vendorName: 'Lakeshore Building Supply',
  vendorAddress: '12 Mill Rd, Kingston ON',
  description: null,
  subtotalCents: null,
  taxCents: null,
  otherTaxCents: null,
  tipCents: null,
  totalCents: null,
  redeemedCents: null,
  gstNumber: null,
  recipientName: null,
  paymentMethod: null,
  cardType: null,
  cardLast4: null,
  currency: 'CAD',
  documentNumber: null,
  originalReference: null,
  originalDate: null,
  handwriting: null,
  confidence: 'high',
  confidenceNote: null,
  documentType: 'invoice',
  page: 0,
  pageCount: 0,
  photoProblem: 'none',
  ...over,
});

let n = 0;
const scan = (over: Partial<ScanReading> = {}, more: Partial<ReceiptScan> = {}): ReceiptScan => ({
  id: (++n).toString(16).padStart(64, '0'),
  fileName: `IMG_${n}.jpg`,
  path: '',
  contentType: 'image/jpeg',
  bytes: 1,
  status: 'read',
  error: null,
  hint: null,
  extracted: reading(over),
  flags: [],
  model: 'claude-haiku-5-5',
  calls: [],
  costMicros: 1000,
  review: 'needs_review',
  entryId: null,
  rotation: 0,
  kept: false,
  createdAt: n,
  claimedAt: null,
  batchId: null,
  ...more,
});

const invoice = (number: string, subtotal: number, over: Partial<ScanReading> = {}) =>
  scan({ documentNumber: number, subtotalCents: subtotal, taxCents: Math.round(subtotal * 0.13), totalCents: subtotal + Math.round(subtotal * 0.13), gstNumber: '123456782 RT0001', description: `Invoice ${number} items`, ...over });
const slip = (total: number, over: Partial<ScanReading> = {}) =>
  scan({ documentType: 'payment_slip', vendorName: 'LAKESHORE BLDG SUPPLY', vendorAddress: null, totalCents: total, paymentMethod: 'card', cardType: 'Visa', cardLast4: '4242', documentNumber: 'AUTH 0711', ...over });
const entry = (id: string, cents: number, over: Partial<ReceiptLogEntry> = {}): ReceiptLogEntry => ({ id, year: 2026, month: 11, categoryId: 'materials', cents, createdAt: 0, ...over });

describe('pages of one invoice', () => {
  it('go together by their number, the amounts from the page that prints the total', () => {
    const p1 = scan({ documentNumber: 'INV-1043', page: 1, pageCount: 2, gstNumber: '123456782 RT0001', description: 'Lumber' }, { flags: [{ code: 'missing_total', message: 'No total was read.' }] });
    const p2 = scan({ documentNumber: 'INV 1043', page: 2, pageCount: 2, vendorName: null, date: null, subtotalCents: 20000, taxCents: 2600, totalCents: 22600 });
    const docs = documentsOf([p2, p1]);
    expect(docs.map((d) => d.map((s) => s.id))).toEqual([[p1.id, p2.id]]);
    const unit = combine([p2, p1]);
    expect(unit.lead).toBe(p1.id);
    expect(unit.scan.extracted).toMatchObject({ totalCents: 22600, taxCents: 2600, gstNumber: '123456782 RT0001', date: '2026-11-03', vendorName: 'Lakeshore Building Supply' });
    // The other page answers the first's missing total.
    expect(unit.scan.flags).toEqual([]);
    expect(unit.scan.costMicros).toBe(2000);
    const byId = new Map([p1, p2].map((s) => [s.id, s]));
    expect(roleOf(unit, p2.id, byId)).toBe('Invoice INV 1043 · page 2 of 2');
  });

  it('go together without a number by “Page 1 of 2” of the same vendor and day', () => {
    const p1 = scan({ page: 1, pageCount: 2 });
    const p2 = scan({ page: 2, pageCount: 2, totalCents: 5650 });
    const other = scan({ page: 1, pageCount: 2, date: '2026-11-04' });
    expect(documentsOf([p1, p2, other]).map((d) => d.length)).toEqual([2, 1]);
  });

  it('never put two invoices together through a page that prints neither’s number or date', () => {
    const p1 = scan({ documentNumber: 'INV-1', page: 1, pageCount: 2 });
    const p2 = scan({ page: 2, pageCount: 2, date: null, totalCents: 10000 });
    const q1 = scan({ documentNumber: 'INV-2', page: 1, pageCount: 2, date: '2026-11-10' });
    const q2 = scan({ page: 2, pageCount: 2, date: null, totalCents: 20000 });
    // Either page 2 fits either page 1: the person links them.
    expect(documentsOf([p1, p2, q1, q2]).map((d) => d.length)).toEqual([1, 1, 1, 1]);
    // With only its own invoice waiting, it goes with that.
    expect(documentsOf([p1, p2]).map((d) => d.map((s) => s.id))).toEqual([[p1.id, p2.id]]);
    // Printing its date, it goes with the invoice of that day.
    const dated = scan({ page: 2, pageCount: 2, totalCents: 10000 });
    const docs = documentsOf([p1, dated, q1, q2]).map((d) => d.map((s) => s.id));
    expect(docs).toHaveLength(3);
    expect(docs).toEqual(expect.arrayContaining([[p1.id, dated.id], [q1.id], [q2.id]]));
  });

  it('are not the same receipt scanned twice, or the same page twice', () => {
    const a = invoice('1043', 10000);
    const b = invoice('1043', 10000);
    expect(documentsOf([a, b])).toHaveLength(2);
    const p = scan({ documentNumber: '77', page: 1, pageCount: 2 });
    const q = scan({ documentNumber: '77', page: 1, pageCount: 2 });
    expect(documentsOf([p, q])).toHaveLength(2);
  });
});

describe('a card slip with what it paid for', () => {
  it('bundles invoices whose totals come to the slip’s amount: their tax added up, its card on the receipt', () => {
    const a = invoice('1043', 10000);
    const b = invoice('1044', 20000);
    const s = slip(33900);
    const [unit, ...rest] = bundleScans([s, b, a]);
    expect(rest).toEqual([]);
    expect(unit.scanIds).toEqual([a.id, b.id, s.id]);
    expect(unit.scan.extracted).toMatchObject({
      subtotalCents: 30000,
      taxCents: 3900,
      totalCents: 33900,
      gstNumber: '123456782 RT0001',
      vendorName: 'Lakeshore Building Supply',
      paymentMethod: 'card',
      cardLast4: '4242',
      documentNumber: '1043, 1044',
    });
  });

  it('bundles a restaurant bill with the slip that adds the tip', () => {
    const bill = scan({ documentType: 'receipt', vendorName: 'Corner Bistro', subtotalCents: 5000, taxCents: 650, totalCents: 5650 });
    const s = slip(6650, { vendorName: 'Corner Bistro', tipCents: 1000 });
    const [unit] = bundleScans([bill, s]);
    expect(unit.scanIds).toEqual([bill.id, s.id]);
    expect(unit.scan.extracted).toMatchObject({ subtotalCents: 5000, taxCents: 650, tipCents: 1000, totalCents: 6650 });
  });

  it('leaves the slip to the person when two sets of invoices come to its amount', () => {
    const units = bundleScans([invoice('1', 10000, { date: '2026-11-01' }), invoice('2', 10000, { date: '2026-11-02' }), slip(11300)]);
    expect(units.map((u) => u.scanIds.length)).toEqual([1, 1, 1]);
  });

  it('never takes another vendor’s invoice, one dated after it, or one too long before', () => {
    expect(bundleScans([invoice('1', 10000, { vendorName: 'Rona' }), slip(11300)])).toHaveLength(2);
    expect(bundleScans([invoice('1', 10000, { date: '2026-11-09' }), slip(11300)])).toHaveLength(2);
    expect(bundleScans([invoice('1', 10000, { date: '2026-08-01' }), slip(11300)])).toHaveLength(2);
    expect(bundleScans([invoice('1', 10000, { date: '2026-10-20' }), slip(11300)])).toHaveLength(1);
  });

  it('flags a slip for less than what it’s linked to, and notes one that paid for more', () => {
    const less = combine([invoice('1', 10000), slip(5000)]);
    expect(less.scan.extracted?.totalCents).toBe(11300);
    expect(less.scan.flags.map((f) => f.code)).toEqual(['slip_amount']);
    const more = combine([invoice('1', 10000), slip(20000)]);
    expect(more.scan.extracted?.totalCents).toBe(11300);
    expect(more.scan.flags).toEqual([]);
    expect(more.notes[0]).toMatch(/paid for other receipts too/);
  });

  it('drops a duplicate flag between files of one receipt', () => {
    const a = invoice('1', 10000);
    const s = slip(11300, {}, );
    s.flags = [{ code: 'possible_duplicate', message: 'Looks like a receipt already scanned', scanId: a.id }];
    expect(combine([a, s]).scan.flags).toEqual([]);
  });
});

describe('pairing receipts of several files', () => {
  it('pairs the bundle with the one logged at what was paid, its other files linked on confirming', () => {
    const a = invoice('1043', 10000);
    const b = invoice('1044', 20000);
    const s = slip(33900);
    const pairing = pairScans([entry('paid', 33900)], [a, b, s]);
    expect([...pairing.pairs.keys()]).toEqual([a.id]);
    expect(pairing.pairs.get(a.id)?.entryId).toBe('paid');
    expect(pairing.leadOf.get(s.id)).toBe(a.id);
    expect(pairing.unmatched).toEqual([]);
    const unit = pairing.units.get(a.id)!;
    const result = confirmation(unit.scan, fieldsOf(unit.scan.extracted), entry('paid', 33900), { categoryId: 'materials' }, null, null, unit.scanIds.slice(1));
    expect(typeof result !== 'string' && result.entry).toMatchObject({ scanId: a.id, linkedScanIds: [b.id, s.id], cents: 33900 });
  });

  it('pairs each invoice with its own logged receipt when they were logged one by one, the slip on each', () => {
    const a = invoice('1043', 10000);
    const b = invoice('1044', 20000);
    const s = slip(33900);
    const pairing = pairScans([entry('a', 11300), entry('b', 22600)], [a, b, s]);
    expect(pairing.pairs.get(a.id)?.entryId).toBe('a');
    expect(pairing.pairs.get(b.id)?.entryId).toBe('b');
    expect(pairing.units.get(a.id)?.scanIds).toEqual([a.id, s.id]);
    expect(pairing.units.get(b.id)?.scanIds).toEqual([b.id, s.id]);
    expect(pairing.units.get(a.id)?.scan.extracted).toMatchObject({ totalCents: 11300, cardLast4: '4242' });
  });

  it('keeps a slip already on one invoice’s receipt for the invoice still waiting', () => {
    const a = invoice('1043', 10000);
    const b = invoice('1044', 20000);
    const s = slip(33900);
    const log = [entry('a', 11300, { scanId: a.id, linkedScanIds: [s.id], receipt: { ...fieldsOf(a.extracted), totalCents: 11300 } }), entry('b', 22600)];
    const pairing = pairScans(log, [a, b, s]);
    expect(pairing.pairs.get(b.id)?.entryId).toBe('b');
    expect(pairing.units.get(b.id)?.scanIds).toEqual([b.id, s.id]);
  });

  it('counts a receipt confirmed by any of its files', () => {
    const a = invoice('1043', 10000);
    const s = slip(11300);
    const log = [entry('a', 11300, { scanId: a.id, linkedScanIds: [s.id], receipt: fieldsOf(a.extracted) })];
    expect(namedScans(log)).toEqual(new Set([a.id, s.id]));
    const pairing = pairScans(log, [a, s]);
    expect(pairing.units.size).toBe(0);
  });
});

describe('another photo of the same receipt', () => {
  const coffee = (over: Partial<ScanReading> = {}, more: Partial<ReceiptScan> = {}) =>
    scan({ documentType: 'receipt', vendorName: 'Corner Bistro', date: '2026-11-03', time: '08:14', totalCents: 1450, subtotalCents: 1283, taxCents: 167, ...over }, more);

  it('is one receipt with both files, counted once, what one photo missed read off the other', () => {
    const a = coffee({ gstNumber: '123456782 RT0001', confidence: 'medium' });
    const b = coffee({ gstNumber: null }, { flags: [{ code: 'possible_duplicate', message: 'Looks like a receipt already scanned', scanId: a.id }] });
    expect(sameReceipt(a, b)).toBe(true);
    const units = bundleScans([a, b]);
    expect(units).toHaveLength(1);
    const [unit] = units;
    // The surer reading leads.
    expect(unit.lead).toBe(b.id);
    expect(unit.scanIds).toEqual([b.id, a.id]);
    expect(unit.copies).toEqual({ [a.id]: b.id });
    expect(unit.parts).toHaveLength(1);
    expect(unit.scan.extracted).toMatchObject({ totalCents: 1450, taxCents: 167, gstNumber: '123456782 RT0001' });
    expect(unit.scan.flags).toEqual([]);
    expect(unit.scan.costMicros).toBe(2000);
    const byId = new Map([a, b].map((s) => [s.id, s]));
    expect(roleOf(unit, a.id, byId)).toBe('Receipt · another photo');
    expect(roleOf(unit, b.id, byId)).toBe('Receipt');
  });

  it('takes the same number for the same paper when neither prints a time', () => {
    expect(sameReceipt(invoice('1043', 10000), invoice('1043', 10000))).toBe(true);
    expect(combine([invoice('1043', 10000), invoice('1043', 10000)]).scan.extracted?.totalCents).toBe(11300);
  });

  it('keeps apart two sales alike in all but the time, or with nothing printed to tell', () => {
    expect(sameReceipt(coffee(), coffee({ time: '15:40' }))).toBe(false);
    expect(bundleScans([coffee(), coffee({ time: '15:40' })])).toHaveLength(2);
    expect(sameReceipt(coffee({ time: null }), coffee({ time: null }))).toBe(false);
    expect(sameReceipt(coffee({ documentNumber: '88' }), coffee({ documentNumber: '89' }))).toBe(false);
    expect(sameReceipt(coffee(), coffee({ totalCents: 1550 }))).toBe(false);
    expect(sameReceipt(coffee(), coffee({ date: '2026-11-04' }))).toBe(false);
    expect(sameReceipt(coffee(), coffee({ vendorName: 'Northway Fuels' }))).toBe(false);
    // A name misread on one photo still shares a word that isn't a common one.
    expect(sameReceipt(coffee({ vendorName: 'Sittone Landscape Supply' }), coffee({ vendorName: 'SiteOne Landscape Supply' }))).toBe(true);
    expect(sameReceipt(coffee(), coffee({ documentType: 'payment_slip' }))).toBe(false);
    // Paid with two cards and nothing printed to say it's one paper: two sales, not even maybe.
    expect(sameReceipt(coffee({ time: null, cardLast4: '1111' }), coffee({ time: null, cardLast4: '2222' }), true)).toBe(false);
  });

  it('takes the same number or time over a card digit misread', () => {
    // One paper, its masked card read 1238 off one photo and 1233 off the other.
    const a = coffee({ documentNumber: '31532', cardLast4: '1238' });
    const b = coffee({ documentNumber: '31532', cardLast4: '1233' });
    expect(sameReceipt(a, b)).toBe(true);
    expect(sameReceipt(coffee({ cardLast4: '1238' }), coffee({ cardLast4: '1233' }))).toBe(true);
    expect(bundleScans([a, b])).toHaveLength(1);
    // A big total the card alone would tell: two cards, two sales.
    const big = { time: null, documentNumber: null, totalCents: 442322 };
    expect(sameReceipt(coffee({ ...big, cardLast4: '8711' }), coffee({ ...big, cardLast4: '8716' }))).toBe(false);
  });

  it('takes the same number or transaction ID for the same paper, whatever times its lines print', () => {
    // A weigh ticket prints its time in (12:46) and out, its card slip its own (12:59): two photos read different ones.
    expect(sameReceipt(coffee({ documentNumber: '1280209', time: '12:46' }), coffee({ documentNumber: '1280209', time: '12:59' }))).toBe(true);
    // Zeros miscounted in a long ID don't make it another.
    expect(sameReceipt(coffee({ transactionId: '0042526083142337000000010053', time: '18:52' }), coffee({ transactionId: '00425260831423370000000010053', time: '18:58' }))).toBe(true);
  });

  it('takes the same time over a transaction ID misread, and two IDs over the same card alone', () => {
    // One Canadian Tire receipt: a faded 3 read as an 8 on one photo, the ID cut short at the other's edge.
    const a = coffee({ time: '18:52', transactionId: '0042526083142337000000010053' });
    expect(sameReceipt(a, coffee({ time: '18:52', transactionId: '0042526083142337000000010058' }))).toBe(true);
    expect(sameReceipt(a, coffee({ time: '18:52', transactionId: '004252608314233700000001' }))).toBe(true);
    expect(bundleScans([a, coffee({ time: '18:52', transactionId: '0042526083142337000000010058' })])).toHaveLength(1);
    // No time to go by: a big total on one card, but two IDs, is two sales.
    const big = { time: null, totalCents: 442322, cardLast4: '8711' };
    expect(sameReceipt(coffee({ ...big, transactionId: '0042526083142337000000010053' }), coffee({ ...big, transactionId: '0042526083182800000000010040' }))).toBe(false);
    expect(sameReceipt(coffee({ ...big, transactionId: '0042526083142337000000010053' }), coffee({ ...big, transactionId: null }))).toBe(true);
  });

  it('takes the same card for the same paper when no time or number tells them apart', () => {
    // SiteOne's invoice, one photo with its card slip over it (the time read off the slip), the other without.
    const a = coffee({ documentType: 'invoice', time: '15:30', documentNumber: null, cardLast4: '8711', totalCents: 442322 });
    const b = coffee({ documentType: 'invoice', time: null, documentNumber: '169072924-001', cardLast4: '8711', totalCents: 442322 });
    expect(sameReceipt(a, b)).toBe(true);
    expect(bundleScans([a, b])).toHaveLength(1);
    expect(sameReceipt({ ...a, extracted: { ...a.extracted!, cardLast4: null } }, b)).toBe(false);
  });

  it('takes the same card for no more than maybe on a small total: the owner’s card buys the same coffee twice', () => {
    const a = coffee({ time: '08:14', documentNumber: null, cardLast4: '1234' });
    const b = coffee({ time: null, documentNumber: null, cardLast4: '1234' });
    expect(sameReceipt(a, b)).toBe(false);
    expect(sameReceipt(a, b, true)).toBe(true);
    expect(bundleScans([a, b])).toHaveLength(2);
  });

  it('pairs both photos with the one logged receipt, the second linked on confirming', () => {
    const a = coffee();
    const b = coffee();
    const pairing = pairScans([entry('bistro', 1450)], [a, b]);
    expect(pairing.pairs.get(a.id)?.entryId).toBe('bistro');
    expect(pairing.unmatched).toEqual([]);
    expect(pairing.leadOf.get(b.id)).toBe(a.id);
    const unit = pairing.units.get(a.id)!;
    const result = confirmation(unit.scan, fieldsOf(unit.scan.extracted), entry('bistro', 1450), { categoryId: 'materials' }, null, null, unit.scanIds.slice(1));
    expect(typeof result !== 'string' && result.entry).toMatchObject({ scanId: a.id, linkedScanIds: [b.id], cents: 1450 });
  });

  it('keeps a second photo of a card slip with the slip, paid once', () => {
    const inv = invoice('1043', 10000);
    const s1 = slip(11300, { time: '14:02' });
    const s2 = slip(11300, { time: '14:02' });
    const [unit, ...rest] = bundleScans([inv, s1, s2]);
    expect(rest).toEqual([]);
    expect(unit.scanIds).toEqual([inv.id, s1.id, s2.id]);
    expect(unit.scan.extracted?.totalCents).toBe(11300);
    expect(unit.scan.flags).toEqual([]);
  });

  it('keeps a photo with its invoice when a slip’s receipt is split per invoice', () => {
    const a = invoice('1043', 10000);
    const a2 = invoice('1043', 10000);
    const b = invoice('1044', 20000);
    const s = slip(33900);
    const unit = combine([a, a2, b, s]);
    expect(unit.scan.extracted?.totalCents).toBe(33900);
    const byId = new Map([a, a2, b, s].map((x) => [x.id, x]));
    expect(splitUnit(unit, byId).map((u) => u.scanIds)).toEqual([[a.id, a2.id, s.id], [b.id, s.id]]);
  });

  it('counts once a photo linked later to the receipt it is of', () => {
    const a = coffee();
    const later = coffee({}, { createdAt: 999 });
    expect(combine([a, later]).scan.extracted?.totalCents).toBe(1450);
  });

  describe('of one logged already', () => {
    const logged = (a: ReceiptScan, over: Partial<ReceiptLogEntry> = {}) => entry('bistro', 1450, { scanId: a.id, receipt: fieldsOf(a.extracted), ...over });

    it('is offered for adding to it, not paired with another logged at its total', () => {
      const a = coffee();
      const b = coffee();
      const pairing = pairScans([logged(a), entry('other', 1450)], [a, b]);
      expect(pairing.photos.get(b.id)).toEqual({ entryId: 'bistro', scanId: a.id, by: 'time' });
      expect(pairing.pairs.has(b.id)).toBe(false);
      expect(pairing.unmatched).toEqual([]);
      expect(pairing.units.get(b.id)?.scanIds).toEqual([b.id]);
    });

    it('with nothing printed to tell, only when nothing else logged fits it', () => {
      const a = coffee({ time: null });
      const b = coffee({ time: null });
      expect(pairScans([logged(a)], [a, b]).photos.get(b.id)).toMatchObject({ entryId: 'bistro', by: 'alike' });
      // A time read off one photo only isn't the same time on both.
      const timed = coffee();
      expect(pairScans([logged(timed)], [timed, b]).photos.get(b.id)?.by).toBe('alike');
      // The same number with no time on either tells it.
      const c = coffee({ time: null, documentNumber: '88' });
      const d = coffee({ time: null, documentNumber: '88' });
      expect(pairScans([logged(c)], [c, d]).photos.get(d.id)?.by).toBe('number');
      const other = pairScans([logged(a), entry('other', 1450)], [a, b]);
      expect(other.photos.size).toBe(0);
      expect(other.pairs.get(b.id)?.entryId).toBe('other');
    });

    it('by its number, though the times read differ, and by what was confirmed, not what was misread', () => {
      // The Home Depot's: read $563.73 at 03:29, confirmed at $563.78; the second photo reads $563.78 at 08:29.
      const a = coffee({ totalCents: 56373, documentNumber: '7033 00002 61289', time: '03:29' });
      const b = coffee({ totalCents: 56378, documentNumber: '7033 00002 61289', time: '08:29' });
      const pairing = pairScans([logged(a, { cents: 56378, receipt: { ...fieldsOf(a.extracted), totalCents: 56378 } })], [a, b]);
      expect(pairing.photos.get(b.id)).toEqual({ entryId: 'bistro', scanId: a.id, by: 'number' });
    });

    it('maybe, not in bulk, when only the same card says so', () => {
      // Two coffees at $14.50 on the owner's card: the second's time faded and no number read.
      const a = coffee({ documentNumber: null, cardLast4: '1234' });
      const b = coffee({ time: null, documentNumber: null, cardLast4: '1234' });
      expect(pairScans([logged(a), entry('second', 1450)], [a, b]).pairs.get(b.id)?.entryId).toBe('second');
      expect(pairScans([logged(a)], [a, b]).photos.get(b.id)).toMatchObject({ entryId: 'bistro', by: 'alike' });
      // SiteOne's $4,423.22 invoice: one paper by the card, still for the person to look at.
      const big = { totalCents: 442322, subtotalCents: 391435, taxCents: 50887, documentType: 'invoice' as const };
      const c = coffee({ ...big, time: '15:30', documentNumber: null, cardLast4: '8711' });
      const d = coffee({ ...big, time: null, documentNumber: '169072924-001', cardLast4: '8711' });
      expect(pairScans([logged(c, { cents: 442322 })], [c, d]).photos.get(d.id)).toMatchObject({ entryId: 'bistro', by: 'alike' });
    });

    it('maybe, when the two photos were read with different numbers and nothing else tells them apart', () => {
      // Green Valley's weigh ticket: one reading took the ticket number, the other another one printed.
      const a = coffee({ time: null, documentNumber: '844506', cardLast4: null });
      const b = coffee({ time: '09:47', documentNumber: '010588', cardLast4: '5548' });
      expect(sameReceipt(a, b)).toBe(false);
      expect(pairScans([logged(a)], [a, b]).photos.get(b.id)).toMatchObject({ entryId: 'bistro', by: 'alike' });
    });

    it('never for one at another time, or of a receipt with all the files it can have', () => {
      const a = coffee();
      expect(pairScans([logged(a)], [a, coffee({ time: '15:40' })]).photos.size).toBe(0);
      const full = Array.from({ length: 20 }, () => coffee({ time: '23:59' }));
      expect(pairScans([logged(a, { linkedScanIds: full.map((f) => f.id) })], [a, ...full, coffee()]).photos.size).toBe(0);
    });

    it('is added as a linked file, all else as confirmed, and taken off again as it was', () => {
      const a = coffee();
      const s = slip(1450);
      const e = logged(a, { linkedScanIds: [s.id], note: 'team coffee' });
      const added = withPhotos(e, ['b'.repeat(64), a.id, s.id]);
      expect(added).toMatchObject({ scanId: a.id, linkedScanIds: [s.id, 'b'.repeat(64)], cents: 1450, categoryId: 'materials', receipt: e.receipt });
      expect(withPhotos(e, []).linkedScanIds).toEqual([s.id]);
      expect(withPhotos(logged(a), []).linkedScanIds).toBeNull();
      const result = confirmChanges([{ ...e, ...added }], 'bistro', a.id, added.linkedScanIds!);
      expect(result.confirmed).toEqual([a.id, s.id, 'b'.repeat(64)]);
    });
  });

  it('reads the time as printed, or out of the date printed with it', () => {
    expect(clockTime('18:55')).toBe('18:55');
    expect(clockTime('11/03/2026 6:55 PM')).toBe('18:55');
    expect(clockTime('2026-11-03 12:05 a.m.')).toBe('00:05');
    expect(clockTime('11/03/26 08:14:33')).toBe('08:14');
    expect(clockTime('06/11/26')).toBeNull();
    expect(clockTime('25:10')).toBeNull();
    expect(clockTime(null)).toBeNull();
  });
});

describe('a logged amount that isn’t the total', () => {
  it('says what it may be instead', () => {
    const r = { totalCents: 11300, subtotalCents: 10000, taxCents: 1300, tipCents: null, otherTaxCents: null };
    const unit = { scan: { extracted: r }, parts: [] };
    expect(amountRelation(10000, unit)?.why).toBe('its subtotal, before tax');
    expect(amountRelation(13100, unit)?.why).toBe('its total’s digits in another order');
    expect(amountRelation(1130, unit)?.why).toBe('a decimal place off its total');
    expect(amountRelation(11400, unit)?.why).toBe('one digit off its total');
    expect(amountRelation(11050, unit)?.why).toBe('close to its total');
    expect(amountRelation(5000, unit)).toBeNull();
  });

  it('names the invoice of several it was the total of, or the few together', () => {
    const units = bundleScans([invoice('1', 10000), invoice('2', 20000), invoice('3', 5000), slip(39550)]);
    expect(units).toHaveLength(1);
    expect(amountRelation(22600, units[0])?.why).toBe('the total of Invoice 2, one of the 3 on it');
    expect(amountRelation(28250, units[0])?.why).toBe('Invoice 2 and Invoice 3 together, 2 of the 3 on it');
  });

  it('suggests the waiting receipts a logged one could be, best first', () => {
    const a = invoice('1043', 10000);
    const b = invoice('2000', 40000, { vendorName: 'Rona' });
    const pairing = pairScans([entry('typo', 13100, { note: 'lakeshore lumber' })], [a, b]);
    expect(pairing.missing).toEqual(['typo']);
    expect(pairing.suggestions.get('typo')).toEqual([{ lead: a.id, score: expect.any(Number), why: 'its total’s digits in another order' }]);
  });

  it('ranks in Review the logged receipts whose amount says what it was instead of the total', () => {
    const a = invoice('1043', 10000);
    const options = reviewOptions([entry('far', 9000), entry('sub', 10000)], a);
    // The subtotal pairs outright, flagged; the other is only near.
    expect(options.map((o) => o.entryId)).toEqual(['sub', 'far']);
    const typo = reviewOptions([entry('far', 9000), entry('typo', 13100)], a);
    expect(typo.map((o) => o.entryId)).toEqual(['typo', 'far']);
    expect(typo[0].flags[0].message).toBe('You logged $131.00: its total’s digits in another order. The receipt’s total is $113.00: confirming logs the receipt’s total.');
  });
});

describe('what confirming and unpairing change', () => {
  const A = 'a'.repeat(64);
  const B = 'b'.repeat(64);
  const S = 'c'.repeat(64);

  it('keeps a card slip on every receipt it paid for, but a scan is one receipt’s own', () => {
    const log = [entry('one', 11300, { scanId: A, linkedScanIds: [S] }), entry('old', 22600, { scanId: B, receipt: fieldsOf(null) }), entry('two', 22600)];
    const changes = confirmChanges(log, 'two', B, [S]);
    expect(changes.confirmed).toEqual([B, S]);
    expect(changes.others).toEqual([{ ...log[1], scanId: null, receipt: null, linkedScanIds: null }]);
    expect(changes.released).toEqual([]);
  });

  it('saves a receipt whose own scan was deleted without making a shared card slip its own', () => {
    // Two invoices paid by one slip, logged apart; the second's invoice file was deleted.
    const log = [entry('x', 11300, { scanId: A, linkedScanIds: [S] }), entry('y', 22600, { scanId: null, linkedScanIds: [S], receipt: fieldsOf(null) })];
    const changes = confirmChanges(log, 'y', null, [S]);
    expect(changes.others).toEqual([]);
    expect(changes.released).toEqual([]);
    expect(changes.confirmed).toEqual([S]);
    // Made its own, the slip would come off the other receipt it paid for.
    expect(confirmChanges(log, 'y', S, []).others).toEqual([{ ...log[0], linkedScanIds: null }]);
  });

  it('sends back to review what no receipt names after unpairing', () => {
    const log = [entry('one', 11300, { scanId: A, linkedScanIds: [B, S] }), entry('two', 5000, { scanId: 'd'.repeat(64), linkedScanIds: [S] })];
    const changes = unconfirmChanges(log, A);
    expect(changes.others).toEqual([{ ...log[0], scanId: null, receipt: null, linkedScanIds: null }]);
    expect(changes.released.sort()).toEqual([A, B]);
    // Unlinking one file takes it off only.
    expect(unconfirmChanges(log, S).others.map((e) => e.linkedScanIds)).toEqual([[B], null]);
  });

  it('unpairs a logged receipt whole, whichever of its files is shown, its own deleted or not', () => {
    const P = 'd'.repeat(64);
    const log = [entry('one', 11300, { scanId: A, linkedScanIds: [B, S], receipt: fieldsOf(null) }), entry('two', 5000, { scanId: P, linkedScanIds: [S], receipt: fieldsOf(null) })];
    const whole = unconfirmChanges(log, B, 'one');
    expect(whole.others).toEqual([{ ...log[0], scanId: null, receipt: null, linkedScanIds: null }]);
    expect(whole.released.sort()).toEqual([A, B]);
    // Its own scan deleted: what was confirmed comes off with every file, and the card slip stays on the other.
    const gone = deletedScanChanges(log, A)[0];
    const changes = unconfirmChanges([gone, log[1]], B, 'one');
    expect(changes.others).toEqual([{ ...gone, receipt: null, linkedScanIds: null }]);
    expect(changes.released).toEqual([B]);
  });

  it('takes a deleted file off its receipts, which keep what was confirmed', () => {
    const log = [entry('one', 11300, { scanId: A, linkedScanIds: [S], receipt: fieldsOf(null) })];
    expect(deletedScanChanges(log, A)).toEqual([{ ...log[0], scanId: null }]);
    expect(deletedScanChanges(log, S)).toEqual([{ ...log[0], linkedScanIds: null }]);
  });

  it('puts back a deleted receipt without the files confirmed onto another since, a card slip aside', () => {
    const P = 'd'.repeat(64);
    const deleted = entry('one', 11300, { scanId: A, linkedScanIds: [B], receipt: fieldsOf(null) });
    expect(restoredEntry(deleted, [], [])).toBe(deleted);
    // Both files confirmed onto another receipt: unpairing that one sends both back to review.
    const moved = restoredEntry(deleted, [entry('two', 11300, { scanId: A, linkedScanIds: [B] })], []);
    expect(moved).toEqual({ ...deleted, scanId: null, receipt: null, linkedScanIds: null });
    expect(unconfirmChanges([moved, entry('two', 11300, { scanId: A, linkedScanIds: [B] })], A).released.sort()).toEqual([A, B]);
    // One of its files moved: that one comes off it.
    expect(restoredEntry(deleted, [entry('two', 5000, { scanId: P, linkedScanIds: [B] })], [])).toEqual({ ...deleted, linkedScanIds: null });
    // A card slip stays on each receipt it paid for.
    const paid = entry('one', 11300, { scanId: A, linkedScanIds: [S], receipt: fieldsOf(null) });
    const slipScan = { id: S, extracted: reading({ documentType: 'payment_slip' }) };
    expect(restoredEntry(paid, [entry('two', 22600, { scanId: B, linkedScanIds: [S] })], [slipScan])).toBe(paid);
  });

  it('saves only a short list of file hashes, not repeating its own', () => {
    expect(isValidEntry(entry('x', 100, { scanId: A, linkedScanIds: [B, S] }))).toBe(true);
    expect(isValidEntry(entry('x', 100, { scanId: A, linkedScanIds: [A] }))).toBe(false);
    expect(isValidEntry(entry('x', 100, { linkedScanIds: [B, B] }))).toBe(false);
    expect(isValidEntry(entry('x', 100, { linkedScanIds: ['nope'] }))).toBe(false);
    expect(isValidEntry(entry('x', 100, { linkedScanIds: [] }))).toBe(false);
  });
});
