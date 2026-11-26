import { oneDigitApart, settleAmounts } from '../receipt-amounts';
import { parseScan } from '../receipt-scan';

// The Home Depot's, 17 Aug 2026: subtotal $498.92, HST $64.86 (13% to the cent), total printed $563.78 with its 8s
// faded into 3s.
const homeDepot = { subtotalCents: 49892, taxCents: 6486, otherTaxCents: null, tipCents: null, totalCents: 56373 };

describe('a digit misread off the amounts', () => {
  it('puts the total right by the subtotal and tax, and says so', () => {
    const { reading, flag } = settleAmounts(homeDepot);
    expect(reading.totalCents).toBe(56378);
    expect(flag?.code).toBe('amount_misread');
    expect(flag?.message).toContain('The total was read as $563.73, but the subtotal $498.92 and GST/HST $64.86 (13% of it, to the cent) add up to $563.78');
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

  it('tells one digit from two', () => {
    expect(oneDigitApart(56373, 56378)).toBe(true);
    expect(oneDigitApart(56373, 56373)).toBe(false);
    expect(oneDigitApart(56373, 56388)).toBe(false);
    expect(oneDigitApart(9999, 10000)).toBe(false);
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
});
