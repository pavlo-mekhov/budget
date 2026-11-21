import { normalizeGstNumber, parseExtraction, type Extraction } from '../scan/schema';
import {
  checkCraDocuments,
  checkDuplicates,
  checkMath,
  checkMonth,
  checkTaxRate,
  needsEscalation,
  sameVendor,
  validateExtraction,
} from '../scan/validate';

/** A clear Ontario receipt: $40.00 + 13% HST = $45.20. */
const hardware: Extraction = {
  date: '2026-03-14',
  vendorName: 'Lakeshore Building Supply #12',
  vendorAddress: '120 Front St, Kingston ON',
  description: '2x4 lumber, deck screws',
  subtotalCents: 4000,
  taxCents: 520,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 4520,
  gstNumber: '123456789 RT0001',
  recipientName: null,
  paymentMethod: 'card',
  cardType: 'Visa',
  cardLast4: '4242',
  currency: 'CAD',
  confidence: 'high',
  confidenceNote: null,
};

const codes = (flags: { code: string }[]) => flags.map((f) => f.code);
const march = { year: 2026, month: 3 };

describe('checkMath', () => {
  it('passes when subtotal + tax = total', () => {
    expect(checkMath(hardware)).toEqual([]);
  });

  it('allows two cents of rounding either way', () => {
    expect(checkMath({ ...hardware, totalCents: 4522 })).toEqual([]);
    expect(checkMath({ ...hardware, totalCents: 4518 })).toEqual([]);
  });

  it('flags three cents off, naming the sum', () => {
    const [flag] = checkMath({ ...hardware, totalCents: 4523 });
    expect(flag.code).toBe('math');
    expect(flag.message).toContain('$45.20');
    expect(flag.message).toContain('$45.23');
  });

  it('counts a tip and other sales tax in the total', () => {
    // A restaurant in BC: $50.00 + 5% GST $2.50 + 7% PST $3.50 + $9.00 tip = $65.00
    expect(checkMath({ ...hardware, subtotalCents: 5000, taxCents: 250, otherTaxCents: 350, tipCents: 900, totalCents: 6500 })).toEqual([]);
  });

  it('flags a missing total', () => {
    expect(codes(checkMath({ ...hardware, totalCents: null }))).toEqual(['missing_total']);
  });

  it('has nothing to check on a total-only receipt', () => {
    expect(checkMath({ ...hardware, subtotalCents: null, taxCents: null })).toEqual([]);
  });
});

describe('checkTaxRate', () => {
  it('accepts 13% HST and 5% GST', () => {
    expect(checkTaxRate(hardware)).toEqual([]);
    expect(checkTaxRate({ subtotalCents: 4000, taxCents: 200 })).toEqual([]);
  });

  it('accepts no tax (exempt or zero-rated)', () => {
    expect(checkTaxRate({ subtotalCents: 4000, taxCents: 0 })).toEqual([]);
  });

  it('allows a cent or two of rounding', () => {
    // 13% of $9.99 is 129.87 cents
    expect(checkTaxRate({ subtotalCents: 999, taxCents: 130 })).toEqual([]);
    expect(checkTaxRate({ subtotalCents: 999, taxCents: 131 })).toEqual([]);
  });

  it('flags a rate in between (a mix of taxable and exempt groceries), without rejecting it', () => {
    const [flag] = checkTaxRate({ subtotalCents: 10000, taxCents: 650 });
    expect(flag.code).toBe('tax_rate');
    expect(flag.message).toContain('6.5%');
  });

  it('flags a rate above HST', () => {
    expect(codes(checkTaxRate({ subtotalCents: 10000, taxCents: 1500 }))).toEqual(['tax_rate']);
  });

  it('has nothing to check without a subtotal or a tax amount', () => {
    expect(checkTaxRate({ subtotalCents: null, taxCents: 520 })).toEqual([]);
    expect(checkTaxRate({ subtotalCents: 4000, taxCents: null })).toEqual([]);
  });
});

describe('checkMonth', () => {
  it('passes a date in the month it was filed under', () => {
    expect(checkMonth('2026-03-01', march)).toEqual([]);
    expect(checkMonth('2026-03-31', march)).toEqual([]);
  });

  it('flags a date in another month, or another year', () => {
    expect(codes(checkMonth('2026-02-28', march))).toEqual(['date_outside_month']);
    expect(codes(checkMonth('2025-03-14', march))).toEqual(['date_outside_month']);
  });

  it('flags a missing date when a month was given', () => {
    expect(codes(checkMonth(null, march))).toEqual(['missing_date']);
  });

  it('has nothing to check when no month was given', () => {
    expect(checkMonth('2026-02-28', null)).toEqual([]);
  });
});

describe('checkCraDocuments', () => {
  it('needs nothing extra under $100', () => {
    expect(checkCraDocuments({ ...hardware, gstNumber: null })).toEqual([]);
  });

  it('needs the GST/HST number from $100', () => {
    expect(codes(checkCraDocuments({ ...hardware, totalCents: 10000, taxCents: 1150, gstNumber: null }))).toEqual(['no_gst_number']);
    expect(checkCraDocuments({ ...hardware, totalCents: 9999, taxCents: 1150, gstNumber: null })).toEqual([]);
  });

  it('needs the buyer’s name from $500', () => {
    expect(codes(checkCraDocuments({ ...hardware, totalCents: 56500, taxCents: 6500 }))).toEqual(['large_purchase_details']);
    expect(checkCraDocuments({ ...hardware, totalCents: 56500, taxCents: 6500, recipientName: 'Mekhov Renovations' })).toEqual([]);
  });

  it('needs nothing when there’s no GST/HST to claim, or it’s in another currency', () => {
    expect(checkCraDocuments({ ...hardware, totalCents: 20000, taxCents: 0, gstNumber: null })).toEqual([]);
    expect(checkCraDocuments({ ...hardware, totalCents: 20000, taxCents: 2300, gstNumber: null, currency: 'USD' })).toEqual([]);
  });

  it('flags a GST/HST number of the wrong shape', () => {
    expect(codes(checkCraDocuments({ ...hardware, gstNumber: '12345 RT1' }))).toEqual(['gst_number_format']);
  });
});

describe('duplicates', () => {
  const other = { id: 'b'.repeat(64), vendorName: 'LAKESHORE BUILDING SUPPLY', date: '2026-03-14', totalCents: 4520 };

  it('matches vendors by name, ignoring case, store numbers and punctuation', () => {
    expect(sameVendor('Lakeshore Building Supply #12', 'LAKESHORE BUILDING SUPPLY')).toBe(true);
    expect(sameVendor('The Corner Bakery Ltd.', 'corner bakery')).toBe(true);
    expect(sameVendor('Lakeshore Building Supply', 'Northway Fuels')).toBe(false);
    expect(sameVendor(null, 'Northway Fuels')).toBe(false);
  });

  it('flags another scan with the same vendor, date and total', () => {
    const [flag] = checkDuplicates(hardware, [other], 'a'.repeat(64));
    expect(flag).toMatchObject({ code: 'possible_duplicate', scanId: other.id });
  });

  it('doesn’t flag the scan itself, another day, another total or another vendor', () => {
    expect(checkDuplicates(hardware, [{ ...other, id: 'a'.repeat(64) }], 'a'.repeat(64))).toEqual([]);
    expect(checkDuplicates(hardware, [{ ...other, date: '2026-03-15' }], 'a'.repeat(64))).toEqual([]);
    expect(checkDuplicates(hardware, [{ ...other, totalCents: 4521 }], 'a'.repeat(64))).toEqual([]);
    expect(checkDuplicates(hardware, [{ ...other, vendorName: 'Northway Fuels' }], 'a'.repeat(64))).toEqual([]);
  });
});

describe('validateExtraction', () => {
  const context = { month: march, others: [], selfId: 'a'.repeat(64) };

  it('passes a clear receipt with nothing to review', () => {
    expect(validateExtraction(hardware, context)).toEqual([]);
  });

  it('collects every flag with its reason', () => {
    const flags = validateExtraction({ ...hardware, date: '2026-04-02', totalCents: 4600, confidence: 'low', confidenceNote: 'The total is smudged.', currency: 'USD' }, context);
    expect(codes(flags)).toEqual(['low_confidence', 'math', 'date_outside_month', 'foreign_currency']);
    expect(flags[0].message).toContain('smudged');
  });

  it('flags a missing date even with no month to check it against', () => {
    expect(codes(validateExtraction({ ...hardware, date: null }, { ...context, month: null }))).toEqual(['missing_date']);
  });
});

describe('needsEscalation', () => {
  it('reads again when the reading looks wrong', () => {
    expect(needsEscalation([{ code: 'low_confidence', message: '' }])).toBe(true);
    expect(needsEscalation([{ code: 'math', message: '' }])).toBe(true);
    expect(needsEscalation([{ code: 'missing_total', message: '' }])).toBe(true);
    expect(needsEscalation([{ code: 'missing_date', message: '' }])).toBe(true);
  });

  it('doesn’t for flags another model would read the same', () => {
    expect(needsEscalation([{ code: 'tax_rate', message: '' }, { code: 'date_outside_month', message: '' }, { code: 'possible_duplicate', message: '' }, { code: 'no_gst_number', message: '' }])).toBe(false);
    expect(needsEscalation([])).toBe(false);
  });
});

describe('parseExtraction', () => {
  it('keeps a well-formed reading', () => {
    expect(parseExtraction(hardware)).toEqual(hardware);
  });

  it('defaults the currency to CAD and drops what doesn’t fit', () => {
    const parsed = parseExtraction({ ...hardware, currency: null, date: '2026-02-30', cardLast4: '42', subtotalCents: 40.5, paymentMethod: 'barter' });
    expect(parsed).toMatchObject({ currency: 'CAD', date: null, cardLast4: null, subtotalCents: null, paymentMethod: null });
  });

  it('refuses something that isn’t a reading', () => {
    expect(parseExtraction(null)).toBeNull();
    expect(parseExtraction([])).toBeNull();
    expect(parseExtraction({ ...hardware, confidence: 'certain' })).toBeNull();
  });

  it('writes GST/HST numbers one way', () => {
    expect(normalizeGstNumber('123456789RT0001')).toBe('123456789 RT0001');
    expect(normalizeGstNumber('123456789 - rt - 0001')).toBe('123456789 RT0001');
    expect(normalizeGstNumber('QST 1234567890')).toBe('QST 1234567890');
  });
});
