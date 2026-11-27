import { misreadDigit, settleAmounts } from '../receipt-amounts';
import type { ReceiptLogEntry } from '../receipt-log';
import { asLogged, confirmation, fieldsOf, liveFlags, pairScans, parseScan } from '../receipt-scan';

// The Home Depot's, 17 Aug 2026: subtotal $498.92, HST $64.86 (13% to the cent), total printed $563.78 with its 8s
// faded into 3s.
const homeDepot = { subtotalCents: 49892, taxCents: 6486, otherTaxCents: null, tipCents: null, totalCents: 56373 };

describe('a digit misread off the amounts', () => {
  it('puts the total right by the subtotal and tax, and says so', () => {
    const { reading, flag } = settleAmounts(homeDepot);
    expect(reading.totalCents).toBe(56378);
    expect(flag?.code).toBe('amount_misread');
    expect(flag?.message).toContain('The total was read as $563.73, but the subtotal $498.92 and GST/HST $64.86 (13% of it, to the cent) add up to $563.78');
    expect(flag).toMatchObject({ field: 'totalCents', readCents: 56373 });
  });

  it('puts the subtotal or the tax right when it’s the one the others disagree with', () => {
    expect(settleAmounts({ ...homeDepot, subtotalCents: 49392, totalCents: 56378 }).reading.subtotalCents).toBe(49892);
    expect(settleAmounts({ ...homeDepot, taxCents: 6436, totalCents: 56378 }).reading.taxCents).toBe(6486);
  });

  it('keeps a refund’s amounts negative', () => {
    const { reading } = settleAmounts({ ...homeDepot, subtotalCents: -49892, taxCents: -6486, totalCents: -56373 });
    expect(reading.totalCents).toBe(-56378);
  });

  it('leaves alone what adds up, what more than a digit is off, and what the tax rate can’t settle', () => {
    expect(settleAmounts({ ...homeDepot, totalCents: 56378 }).flag).toBeNull();
    // Two digits off: a fee or a discount, not a misread.
    expect(settleAmounts({ ...homeDepot, totalCents: 57478 }).flag).toBeNull();
    // Tax that isn't 13% or 5% of the subtotal (exempt items): nothing says which figure is wrong.
    expect(settleAmounts({ subtotalCents: 10000, taxCents: 900, otherTaxCents: null, tipCents: null, totalCents: 10950 }).flag).toBeNull();
    expect(settleAmounts({ ...homeDepot, subtotalCents: null }).flag).toBeNull();
  });

  it('leaves a total paid in part another way: store money, a gift card', () => {
    // Subtotal $42.35, HST $5.51 (13% to the cent), $47.86, less $10 Canadian Tire Money: $37.86 charged and read.
    const ctMoney = { subtotalCents: 4235, taxCents: 551, otherTaxCents: null, tipCents: null, totalCents: 3786 };
    expect(settleAmounts(ctMoney).flag).toBeNull();
    expect(settleAmounts(ctMoney).reading.totalCents).toBe(3786);
    // $5 off $48.86 is $43.86: a 3 for an 8, but whole dollars off the total.
    expect(settleAmounts({ ...ctMoney, subtotalCents: 4324, taxCents: 562, totalCents: 4386 }).flag).toBeNull();
  });

  it('tells a digit misread from any other', () => {
    expect(misreadDigit(56373, 56378)).toBe(true);
    expect(misreadDigit(56373, 56373)).toBe(false);
    expect(misreadDigit(56373, 56388)).toBe(false);
    expect(misreadDigit(9999, 10000)).toBe(false);
    // A 4 isn't misread as a 3.
    expect(misreadDigit(3786, 4786)).toBe(false);
  });

  it('is put right on a scan read before the server did it, flagged once', () => {
    const id = 'c'.repeat(64);
    const stored = { status: 'read', extracted: { ...homeDepot, confidence: 'high' }, flags: [{ code: 'math', message: 'The parts add up to $563.78' }] };
    const scan = parseScan(id, stored)!;
    expect(scan.extracted?.totalCents).toBe(56378);
    expect(scan.flags.map((f) => f.code)).toEqual(['math', 'amount_misread']);
    const settled = parseScan(id, { ...stored, extracted: { ...stored.extracted, totalCents: 56378 }, flags: [{ code: 'amount_misread', message: 'Taken as $563.78' }] })!;
    expect(settled.flags.map((f) => f.code)).toEqual(['amount_misread']);
  });

  it('keeps what was read on a flag stored by the server', () => {
    const stored = { status: 'read', extracted: { ...homeDepot, totalCents: 56378, confidence: 'high' }, flags: [{ code: 'amount_misread', message: 'Taken as $563.78', field: 'totalCents', readCents: 56373 }] };
    expect(parseScan('c'.repeat(64), stored)!.flags).toEqual([{ code: 'amount_misread', message: 'Taken as $563.78', field: 'totalCents', readCents: 56373 }]);
  });
});

describe('a total put right, as the log says it was paid', () => {
  const entry = (id: string, cents: number, over: Partial<ReceiptLogEntry> = {}): ReceiptLogEntry => ({ id, year: 2026, month: 8, categoryId: 'materials', cents, createdAt: 0, ...over });
  // Subtotal $42.36, HST $5.51 (13% to the cent): $47.87, less $0.50 Canadian Tire Money after the tax, $47.37 paid.
  const ct = { subtotalCents: 4236, taxCents: 551, otherTaxCents: null, tipCents: null, totalCents: 4737 };
  const stored = (amounts: typeof ct, n: string) => parseScan(n.repeat(64), { status: 'read', extracted: { ...amounts, vendorName: 'Canadian Tire', date: '2026-08-17', confidence: 'high' }, flags: [] })!;

  it('takes it as read when that is what was logged: paired, flagged as not adding up, confirmed as read', () => {
    const scan = stored(ct, 'a');
    expect(scan.extracted?.totalCents).toBe(4787);
    const [taken] = asLogged([scan], [entry('ct', 4737)]);
    expect(taken.extracted?.totalCents).toBe(4737);
    expect(taken.flags.map((f) => f.code)).toEqual(['math']);
    const pairing = pairScans([entry('ct', 4737)], [taken]);
    expect(pairing.pairs.get(taken.id)?.entryId).toBe('ct');
    const result = confirmation(taken, fieldsOf(taken.extracted), entry('ct', 4737), { categoryId: 'materials' });
    expect(typeof result !== 'string' && result.entry).toMatchObject({ cents: 4737, receipt: { totalCents: 4737 } });
  });

  it('keeps it put right when that is what was logged, or nothing is: the Home Depot’s', () => {
    const scan = stored(ct, 'b');
    expect(asLogged([scan], [entry('ct', 4787)])[0]).toBe(scan);
    expect(asLogged([scan], [])[0]).toBe(scan);
    // Both logged: the one put right stands.
    expect(asLogged([scan], [entry('ct', 4787), entry('other', 4737)])[0]).toBe(scan);
    const hd = stored(homeDepot, 'd');
    const scans = asLogged([hd], [entry('hd', 56378)]);
    expect(scans[0].extracted?.totalCents).toBe(56378);
    expect(pairScans([entry('hd', 56378)], scans).pairs.get(hd.id)?.entryId).toBe('hd');
  });

  it('takes one read before totals were put right as read, its old math flag kept once', () => {
    const id = 'e'.repeat(64);
    const scan = parseScan(id, { status: 'read', extracted: { ...ct, vendorName: 'Canadian Tire', date: '2026-08-17', confidence: 'high' }, flags: [{ code: 'math', message: 'The parts add up to $47.87' }] })!;
    const [taken] = asLogged([scan], [entry('ct', 4737)]);
    expect(taken.extracted?.totalCents).toBe(4737);
    expect(taken.flags).toEqual([{ code: 'math', message: 'The parts add up to $47.87' }]);
  });

  it('goes by a receipt logged near its date and not confirmed with other files', () => {
    const scan = stored(ct, 'f');
    expect(asLogged([scan], [entry('ct', 4737, { year: 2024 })])[0]).toBe(scan);
    expect(asLogged([scan], [entry('ct', 4737, { scanId: '9'.repeat(64), receipt: fieldsOf(scan.extracted) })])[0]).toBe(scan);
  });

  it('offers another photo of one confirmed as read as a photo of it, not a receipt not in the log', () => {
    const timed = (n: string) => parseScan(n.repeat(64), { status: 'read', extracted: { ...ct, vendorName: 'Canadian Tire', date: '2026-08-17', time: '14:02', confidence: 'high' }, flags: [] })!;
    const [a, c] = [timed('a'), timed('c')];
    const confirmed = entry('ct', 4737, { scanId: a.id, receipt: { ...fieldsOf(a.extracted), totalCents: 4737 } });
    const scans = asLogged([a, c], [confirmed]);
    // Nothing open is logged at $47.37: the new photo stays put right.
    expect(scans[1].extracted?.totalCents).toBe(4787);
    const pairing = pairScans([confirmed], scans);
    expect(pairing.photos.get(c.id)).toEqual({ entryId: 'ct', scanId: a.id, by: 'time' });
    expect(pairing.unmatched).not.toContain(c.id);
  });
});

describe('store money paid after the total', () => {
  const entry = (id: string, cents: number): ReceiptLogEntry => ({ id, year: 2026, month: 11, categoryId: 'tools', cents, createdAt: 0 });
  // Canadian Tire: $81.94 + HST $10.65 = TOTAL $92.59, $2.62 Canadian Tire Money redeemed, $89.97 on the card.
  const amounts = { subtotalCents: 8194, taxCents: 1065, otherTaxCents: null, tipCents: null, totalCents: 8997, redeemedCents: 262 };
  const scan = parseScan('d'.repeat(64), { status: 'read', extracted: { ...amounts, vendorName: 'Canadian Tire #208', date: '2026-11-26', confidence: 'high' }, flags: [] })!;

  it('pairs with what was logged as paid, not with another amount', () => {
    const pairing = pairScans([entry('gas', 5082), entry('tools', 8997)], [scan]);
    expect(pairing.pairs.get(scan.id)?.entryId).toBe('tools');
    expect(pairing.pairs.get(scan.id)?.score).toBeGreaterThanOrEqual(100);
  });

  it('pairs with the till’s total logged instead, flagged', () => {
    const pairing = pairScans([entry('tools', 9259)], [scan]);
    expect(pairing.pairs.get(scan.id)?.flags.map((f) => f.code)).toEqual(['logged_before_redeemed']);
  });

  it('adds up, and isn’t put right as a misread', () => {
    expect(liveFlags(fieldsOf(scan.extracted)).filter((f) => f.code === 'math' || f.code === 'tax_rate')).toEqual([]);
    expect(settleAmounts(amounts).flag).toBeNull();
    expect(scan.flags).toEqual([]);
    expect(fieldsOf(scan.extracted).redeemedCents).toBe(262);
  });
});
