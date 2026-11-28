import { clockTime, normalizeGstNumber, parseExtraction, type Extraction } from '../scan/schema';
import {
  checkCraDocuments,
  checkDuplicates,
  checkMath,
  checkMonth,
  checkTaxRate,
  needsEscalation,
  sameVendor,
  validateExtraction,
  businessNumberChecks,
  checkReading,
  readingsOf,
  settleDate,
  settleRefundDates,
} from '../scan/validate';

/** A clear Ontario receipt: $40.00 + 13% HST = $45.20. */
const hardware: Extraction = {
  kind: 'purchase',
  date: '2026-03-14',
  dateText: '2026-03-14',
  time: null,
  otherDates: null,
  dateOrder: 'ymd',
  vendorName: 'Lakeshore Building Supply #12',
  vendorAddress: '120 Front St, Kingston ON',
  description: '2x4 lumber, deck screws',
  subtotalCents: 4000,
  taxCents: 520,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 4520,
  redeemedCents: null,
  gstNumber: '123456782 RT0001',
  recipientName: null,
  documentNumber: null,
  transactionId: null,
  originalReference: null,
  originalDate: null,
  paymentMethod: 'card',
  cardType: 'Visa',
  cardLast4: '4242',
  currency: 'CAD',
  rotation: 0,
  handwriting: null,
  confidence: 'high',
  confidenceNote: null,
  documentType: 'receipt',
  page: 0,
  pageCount: 0,
  photoProblem: 'none',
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

  it('goes by the till’s total, store money or a gift card included', () => {
    // $120.00 + $15.60 HST = $135.60: $40.00 on a gift card, $95.60 on the card.
    expect(codes(checkCraDocuments({ ...hardware, totalCents: 9560, redeemedCents: 4000, taxCents: 1560, gstNumber: null }))).toEqual(['no_gst_number']);
    expect(codes(checkCraDocuments({ ...hardware, totalCents: 40000, redeemedCents: 16500, taxCents: 6500 }))).toEqual(['large_purchase_details']);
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

  it('doesn’t flag a sale alike but at another time printed', () => {
    expect(checkDuplicates({ ...hardware, time: '09:10' }, [{ ...other, time: '16:45' }], 'a'.repeat(64))).toEqual([]);
    expect(checkDuplicates({ ...hardware, time: '09:10' }, [{ ...other, time: '09:10' }], 'a'.repeat(64))).toHaveLength(1);
    expect(checkDuplicates({ ...hardware, time: '09:10' }, [{ ...other, time: null }], 'a'.repeat(64))).toHaveLength(1);
  });

  it('doesn’t take an invoice and the card slip that paid it for the same receipt twice', () => {
    expect(checkDuplicates({ ...hardware, documentType: 'invoice' }, [{ ...other, documentType: 'payment_slip' }], 'a'.repeat(64))).toEqual([]);
    expect(checkDuplicates({ ...hardware, documentType: 'payment_slip' }, [{ ...other, documentType: 'payment_slip' }], 'a'.repeat(64))).toHaveLength(1);
    // Scans read before the type was asked are receipts.
    expect(checkDuplicates(hardware, [other], 'a'.repeat(64))).toHaveLength(1);
    expect(checkDuplicates({ ...hardware, documentType: 'payment_slip' }, [other], 'a'.repeat(64))).toEqual([]);
    // A receipt and an invoice can be two readings of one paper.
    expect(checkDuplicates({ ...hardware, documentType: 'invoice' }, [other], 'a'.repeat(64))).toHaveLength(1);
    expect(checkDuplicates({ ...hardware, documentType: 'invoice' }, [{ ...other, documentType: 'receipt' }], 'a'.repeat(64))).toHaveLength(1);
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

  it('lets an invoice’s pages before the last go without a total, and those after the first without a date', () => {
    const page = { ...hardware, documentType: 'invoice' as const, pageCount: 3, subtotalCents: null, taxCents: null, totalCents: null };
    expect(codes(validateExtraction({ ...page, page: 1 }, context))).toEqual([]);
    expect(codes(validateExtraction({ ...page, page: 2, date: null }, { ...context, month: null }))).toEqual([]);
    expect(codes(validateExtraction({ ...page, page: 3 }, context))).toEqual(['missing_total']);
    expect(needsEscalation(validateExtraction({ ...page, page: 1 }, context))).toBe(false);
  });

  it('checks a PDF of several pages as one whole document, not as an early page of one coming in pieces', () => {
    const page = { ...hardware, documentType: 'invoice' as const, page: 1, pageCount: 3, subtotalCents: null, taxCents: null, totalCents: null };
    const at = { month: march, others: [], selfId: 'a'.repeat(64), scannedAt: Date.UTC(2026, 3, 1) };
    // Read whole (up to 4 pages) or cut to its first: its other pages never come as files of their own.
    for (const pages of [3, 6]) {
      const { extraction, flags } = checkReading(page, { ...at, pages });
      expect([extraction.page, extraction.pageCount]).toEqual([0, 0]);
      expect(codes(flags)).toEqual(['missing_total']);
      expect(needsEscalation(flags)).toBe(true);
    }
    // A photo of page 1, or a one-page PDF, waits for the page that prints the total.
    expect(codes(checkReading(page, { ...at, pages: 1 }).flags)).toEqual([]);
    expect(codes(checkReading(page, at).flags)).toEqual([]);
  });

  it('says a photo isn’t a receipt and nothing else about it, and never reads it again with a stronger model', () => {
    const flags = validateExtraction({ ...hardware, photoProblem: 'not_a_receipt', confidence: 'low', confidenceNote: 'A photo of a dog.', totalCents: null, date: null }, context);
    expect(flags).toEqual([{ code: 'not_a_receipt', message: 'This doesn’t look like a receipt: A photo of a dog.' }]);
    expect(needsEscalation(flags)).toBe(false);
  });

  it('says what’s wrong with a photo that can be taken again', () => {
    const flags = validateExtraction({ ...hardware, photoProblem: 'blurry', confidence: 'low' }, context);
    expect(codes(flags)).toEqual(['photo_problem', 'low_confidence']);
    expect(flags[0].message).toBe('The photo is blurry, so parts of it may be misread.');
    // Unsure what it read, Auto still reads it again.
    expect(needsEscalation(flags)).toBe(true);
  });

  it('asks a card slip for none of CRA’s paperwork: the invoice it paid carries that', () => {
    const big = { ...hardware, gstNumber: null, subtotalCents: 100000, taxCents: 13000, totalCents: 113000 };
    expect(codes(validateExtraction(big, context))).toEqual(['no_gst_number', 'large_purchase_details']);
    expect(codes(validateExtraction({ ...big, documentType: 'payment_slip' }, context))).toEqual([]);
  });
});

describe('needsEscalation', () => {
  it('reads again when the reading looks wrong', () => {
    expect(needsEscalation([{ code: 'low_confidence', message: '' }])).toBe(true);
    expect(needsEscalation([{ code: 'math', message: '' }])).toBe(true);
    expect(needsEscalation([{ code: 'missing_total', message: '' }])).toBe(true);
    expect(needsEscalation([{ code: 'missing_date', message: '' }])).toBe(true);
    expect(needsEscalation([{ code: 'gst_number_format', message: '' }])).toBe(true);
  });

  it('doesn’t for flags another model would read the same', () => {
    expect(needsEscalation([{ code: 'tax_rate', message: '' }, { code: 'date_outside_month', message: '' }, { code: 'possible_duplicate', message: '' }, { code: 'no_gst_number', message: '' }])).toBe(false);
    expect(needsEscalation([])).toBe(false);
  });
});

describe('clockTime', () => {
  it('reads a time as HH:MM, 24-hour', () => {
    expect(clockTime('18:55')).toBe('18:55');
    expect(clockTime('6:55 PM')).toBe('18:55');
    expect(clockTime('12:05 am')).toBe('00:05');
    expect(clockTime('08:14:33')).toBe('08:14');
    expect(clockTime('18h55')).toBe('18:55');
    expect(clockTime('')).toBeNull();
    expect(clockTime('13:00 PM')).toBeNull();
    expect(clockTime('24:10')).toBeNull();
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
    // The business number alone, and the older R-prefixed registration number, as receipts print them.
    expect(normalizeGstNumber('R135772911')).toBe('135772911');
    expect(normalizeGstNumber('137236287')).toBe('137236287');
    expect(normalizeGstNumber('103039624RT0001')).toBe('103039624 RT0001');
  });

  it('makes a refund’s amounts negative, however the model gave them', () => {
    const refund = parseExtraction({ ...hardware, kind: 'refund', subtotalCents: 2205, taxCents: 287, totalCents: 2492, originalReference: 'ORIG REC 7033 001 31532' });
    expect(refund).toMatchObject({ kind: 'refund', subtotalCents: -2205, taxCents: -287, totalCents: -2492, originalReference: 'ORIG REC 7033 001 31532' });
    // Negative amounts are a refund even when the model said purchase.
    expect(parseExtraction({ ...hardware, kind: 'purchase', subtotalCents: -3798, taxCents: -494, totalCents: -4292 })).toMatchObject({ kind: 'refund', totalCents: -4292 });
    // A purchase has no original.
    expect(parseExtraction({ ...hardware, originalReference: 'Invoice 1', originalDate: '2026-01-01' })).toMatchObject({ originalReference: null, originalDate: null });
  });

  it('keeps a rotation of 0, 90, 180 or 270 and a date order, else 0 and unclear', () => {
    expect(parseExtraction({ ...hardware, rotation: 270, dateOrder: 'dmy' })).toMatchObject({ rotation: 270, dateOrder: 'dmy' });
    expect(parseExtraction({ ...hardware, rotation: 45, dateOrder: 'dym' })).toMatchObject({ rotation: 0, dateOrder: 'unclear' });
  });
});

describe('GST/HST number check digit', () => {
  it('passes real business numbers and fails one with a digit misread', () => {
    // Printed on the test receipts (each vendor's public registration number).
    for (const n of ['103039624', '135772911', '137236287', '101147007', '137797312']) expect(businessNumberChecks(n)).toBe(true);
    expect(businessNumberChecks('137236281')).toBe(false);
    expect(businessNumberChecks('12345678')).toBe(false);
  });

  it('flags a number that fails it, and reads that receipt again', () => {
    const flags = checkCraDocuments({ ...hardware, gstNumber: '137236281' });
    expect(codes(flags)).toEqual(['gst_number_check']);
    expect(needsEscalation(flags)).toBe(true);
    expect(checkCraDocuments({ ...hardware, gstNumber: '137236287' })).toEqual([]);
  });
});

describe('dates', () => {
  const nov21 = Date.UTC(2026, 10, 21, 20, 41);

  it('reads a printed date both ways', () => {
    expect(readingsOf('06/11/26')).toEqual({ dmy: '2026-11-06', mdy: '2026-06-11' });
    expect(readingsOf('10/26/26 08:35')).toEqual({ dmy: null, mdy: '2026-10-26' });
    expect(readingsOf('2026-11-10 09:13:52')).toBeNull();
    expect(readingsOf(null)).toBeNull();
  });

  it('goes by what the receipt shows: another date on it, or a day over 12', () => {
    // A refund printed "06/11/26" that also prints the original sale as "31/10/26": day first.
    expect(settleDate({ ...hardware, dateText: '06/11/26', dateOrder: 'dmy', date: '2026-06-11' }, { month: null, scannedAt: nov21 })).toEqual({
      extraction: expect.objectContaining({ date: '2026-11-06' }),
      flags: [],
    });
    expect(settleDate({ ...hardware, dateText: '10/26/26', dateOrder: 'unclear' }, { month: null, scannedAt: nov21 }).extraction.date).toBe('2026-10-26');
  });

  it('settles an unclear one by the month it was filed under, else flags the one it picked', () => {
    const invoice = { ...hardware, dateText: '11/06/2026', dateOrder: 'unclear' as const, date: '2026-11-06' };
    expect(settleDate(invoice, { month: { year: 2026, month: 6 }, scannedAt: nov21 })).toEqual({ extraction: expect.objectContaining({ date: '2026-06-11' }), flags: [] });
    const unsure = settleDate(invoice, { month: null, scannedAt: nov21 });
    // The latest reading that isn't after the scan: 6 Nov, with June 11 offered.
    expect(unsure.extraction.date).toBe('2026-11-06');
    expect(unsure.flags).toEqual([expect.objectContaining({ code: 'date_ambiguous', date: '2026-06-11' })]);
    // Never a date after the receipt was scanned.
    expect(settleDate({ ...invoice, dateText: '03/12/2026' }, { month: null, scannedAt: nov21 }).extraction.date).toBe('2026-03-12');
  });

  it('reads a card terminal’s YY/MM/DD year first', () => {
    const terminal = { ...hardware, dateText: '26/11/10', dateOrder: 'ymd' as const, date: '2026-11-10' };
    expect(checkReading(terminal, { month: null, others: [], selfId: 'a'.repeat(64), scannedAt: nov21 })).toEqual({ extraction: expect.objectContaining({ date: '2026-11-10' }), flags: [] });
    expect(settleDate({ ...terminal, dateText: '26/11/05 14:02', date: null }, { month: null, scannedAt: nov21 }).extraction.date).toBe('2026-11-05');
    // Unsure of the order, but the date given is the printed one read year first.
    expect(settleDate({ ...terminal, dateOrder: 'unclear' }, { month: null, scannedAt: nov21 })).toEqual({ extraction: expect.objectContaining({ date: '2026-11-10' }), flags: [] });
    // A refund's other dates are read the same way.
    const refund = { ...terminal, kind: 'refund' as const, dateText: '26/10/31', date: '2026-10-31', otherDates: '26/11/03 18:55' };
    expect(settleRefundDates(refund, nov21).extraction).toMatchObject({ date: '2026-11-03', originalDate: '2026-10-31' });
  });

  it('takes the month it was filed under over a date order nothing printed proves', () => {
    // Copp's: "08/05/2026", "8/5/26 8:40" and "08/06/2026", filed under August, read day first: 5 August.
    const copps = { ...hardware, dateText: '08/05/2026', dateOrder: 'dmy' as const, date: '2026-05-08', otherDates: '8/5/26 8:40; 08/06/2026' };
    expect(settleDate(copps, { month: { year: 2026, month: 8 }, scannedAt: nov21 })).toEqual({
      extraction: expect.objectContaining({ date: '2026-08-05' }),
      flags: [expect.objectContaining({ code: 'date_ambiguous', date: '2026-05-08' })],
    });
    // With no month filed under, the model's order stands.
    expect(settleDate(copps, { month: null, scannedAt: nov21 })).toEqual({ extraction: expect.objectContaining({ date: '2026-05-08' }), flags: [] });
    // A date printed with its day over 12 proves day first, but the month it's filed under still comes first.
    expect(settleDate({ ...copps, otherDates: '13/05/2026' }, { month: { year: 2026, month: 8 }, scannedAt: nov21 }).extraction.date).toBe('2026-08-05');
    expect(settleDate({ ...copps, otherDates: '13/05/2026' }, { month: { year: 2026, month: 5 }, scannedAt: nov21 })).toEqual({ extraction: expect.objectContaining({ date: '2026-05-08' }), flags: [] });
    // And proves month first over what the model said.
    expect(settleDate({ ...copps, otherDates: '08/13/2026' }, { month: null, scannedAt: nov21 }).extraction.date).toBe('2026-08-05');
  });

  it('takes the date it prints in the month it was filed under', () => {
    // SiteOne's order summary: Ordered 07/22/2026, Delivery 08/25/2026, Printed 08/31/2026, filed under August.
    const order = { ...hardware, dateText: '07/22/2026', dateOrder: 'mdy' as const, date: '2026-07-22', otherDates: '08/31/2026; 08/25/2026' };
    expect(settleDate(order, { month: { year: 2026, month: 8 }, scannedAt: nov21 })).toEqual({
      extraction: expect.objectContaining({ date: '2026-08-31' }),
      flags: [expect.objectContaining({ code: 'date_ambiguous', date: '2026-07-22' })],
    });
    // Filed under July, or nowhere, it's the date it was read as.
    expect(settleDate(order, { month: { year: 2026, month: 7 }, scannedAt: nov21 })).toEqual({ extraction: expect.objectContaining({ date: '2026-07-22' }), flags: [] });
    expect(settleDate(order, { month: null, scannedAt: nov21 }).extraction.date).toBe('2026-07-22');
    // Never one after it was scanned.
    expect(settleDate(order, { month: { year: 2026, month: 8 }, scannedAt: Date.parse('2026-08-28T12:00:00Z') }).extraction.date).toBe('2026-08-25');
  });

  it('reads DD/MM/YY day first when year first is years before the scan', () => {
    // Home Depot's "17/08/26" is 17 August 2026, not 26 August 2017.
    const depot = { ...hardware, dateText: '17/08/26 03:29', dateOrder: 'ymd' as const, date: '2017-08-26', otherDates: null };
    expect(settleDate(depot, { month: { year: 2026, month: 8 }, scannedAt: nov21 })).toEqual({
      extraction: expect.objectContaining({ date: '2026-08-17' }),
      flags: [expect.objectContaining({ code: 'date_ambiguous', date: '2017-08-26' })],
    });
    expect(settleDate(depot, { month: null, scannedAt: nov21 }).extraction.date).toBe('2026-08-17');
    // The same date printed with its year in full settles it outright.
    expect(settleDate({ ...depot, otherDates: '17/08/2026 9559' }, { month: null, scannedAt: nov21 })).toEqual({ extraction: expect.objectContaining({ date: '2026-08-17' }), flags: [] });
    // A year-first date of this year stays year first.
    expect(settleDate({ ...depot, dateText: '26/08/17', date: '2026-08-17' }, { month: null, scannedAt: nov21 }).extraction.date).toBe('2026-08-17');
  });
});

/**
 * The six test receipts' readings, as a model should give them (amounts, dates, numbers as printed; the business names,
 * buyer and cards made up). checkReading should leave nothing to review except what's really unclear.
 */
describe('the test receipts', () => {
  const nov21 = Date.UTC(2026, 10, 21, 20, 41);
  const read = (e: Partial<Extraction>, month: { year: number; month: number } | null = null) =>
    checkReading({ ...hardware, recipientName: null, rotation: 90, ...e }, { month, others: [], selfId: 'a'.repeat(64), scannedAt: nov21 });

  it('a refund printed with minus signs, day first, referring to its sale', () => {
    const { extraction, flags } = read({
      kind: 'refund',
      dateText: '06/11/26',
      dateOrder: 'dmy',
      vendorName: 'Big Box Hardware',
      subtotalCents: -2205,
      taxCents: -287,
      totalCents: -2492,
      gstNumber: '135772911',
      documentNumber: '7033 00030 75223',
      originalReference: 'ORIG REC 7033 001 31532',
      originalDate: '2026-10-31',
    });
    expect(extraction.date).toBe('2026-11-06');
    expect(flags).toEqual([]);
  });

  it('a credit note with amounts in parentheses and a date that reads both ways', () => {
    const note = { kind: 'refund' as const, dateText: '11/06/2026', dateOrder: 'unclear' as const, subtotalCents: -3798, taxCents: -494, totalCents: -4292, gstNumber: '101147007', originalReference: 'Invoice 2384208' };
    expect(read(note, { year: 2026, month: 11 })).toEqual({ extraction: expect.objectContaining({ date: '2026-11-06' }), flags: [] });
    expect(codes(read(note).flags)).toEqual(['date_ambiguous']);
  });

  it('a gas receipt with HST included, printed as federal and provincial parts, and no subtotal', () => {
    // FHST $8.58 + PHST $13.73 = $22.31, 13% of the $171.65 the $193.96 is before tax.
    const { flags } = read({ dateText: '2026-11-10 09:13:52', date: '2026-11-10', subtotalCents: null, taxCents: 858 + 1373, totalCents: 19396, gstNumber: '137236287' });
    expect(flags).toEqual([]);
  });

  it('a refund whose date was read off its “Orig” line: the later transaction date is the refund’s', () => {
    // What Haiku gave twice for the Rona return: the sale's date as the refund's, the refund's own in otherDates.
    const { extraction, flags } = read({
      kind: 'refund',
      dateText: '10/26/2026',
      dateOrder: 'mdy',
      otherDates: '11/03/26 18:55',
      originalDate: null,
      subtotalCents: -1326,
      taxCents: -172,
      totalCents: -1498,
      gstNumber: '103039624 RT0001',
      originalReference: 'Orig Str: 82641 Trx: 28',
    });
    expect(extraction).toMatchObject({ date: '2026-11-03', originalDate: '2026-10-26' });
    expect(codes(flags)).toEqual(['refund_dates']);
  });

  it('leaves a refund read right alone, and a purchase, and dates after the scan', () => {
    const right = { ...hardware, kind: 'refund' as const, date: '2026-11-06', dateOrder: 'dmy' as const, otherDates: '31/10/26', originalDate: '2026-10-31' };
    expect(settleRefundDates(right, nov21)).toEqual({ extraction: right, flags: [] });
    expect(settleRefundDates({ ...right, kind: 'purchase', otherDates: '30/11/26' }, nov21).flags).toEqual([]);
    expect(settleRefundDates({ ...right, otherDates: '30/11/26' }, nov21).flags).toEqual([]);
  });

  it('a partial return, month first', () => {
    const { extraction, flags } = read({ kind: 'refund', dateText: '11/03/26 18:55', dateOrder: 'mdy', subtotalCents: -1326, taxCents: -172, totalCents: -1498, gstNumber: '103039624 RT0001', originalReference: 'Orig Str 82641 Trx 28', originalDate: '2026-10-26' });
    expect(extraction.date).toBe('2026-11-03');
    expect(flags).toEqual([]);
  });

  it('the sale it returns: the header cut off, handwriting on it', () => {
    const { extraction, flags } = read({ dateText: '10/26/26 08:35', dateOrder: 'unclear', subtotalCents: 6716, taxCents: 873, totalCents: 7589, gstNumber: '103039624 RT0001', recipientName: 'Maple Ridge Contracting', documentNumber: '0028 82641 25', handwriting: '7 circled; R2' });
    expect(extraction.date).toBe('2026-10-26');
    expect(flags).toEqual([]);
  });

  it('an invoice over $500 that names the buyer', () => {
    const invoice = { dateText: '11/03/2026', dateOrder: 'unclear' as const, subtotalCents: 48294, taxCents: 6278, totalCents: 54572, gstNumber: '137797312', recipientName: 'Maple Ridge Contracting', documentNumber: '172950150-001' };
    expect(read(invoice, { year: 2026, month: 11 }).flags).toEqual([]);
    // Without the buyer's name CRA wants it on a purchase this size.
    expect(codes(read({ ...invoice, recipientName: null }, { year: 2026, month: 11 }).flags)).toEqual(['large_purchase_details']);
  });
});

/** The second batch of real receipts (2026-11-23), where a reading went wrong in a way the receipt itself settles. */
describe('what the receipt itself puts right', () => {
  const nov23 = Date.UTC(2026, 10, 23, 16, 0);
  const at = { month: { year: 2026, month: 8 }, others: [], selfId: 'a'.repeat(64), scannedAt: nov23 };
  // The Home Depot's: subtotal $498.92, HST $64.86 (13% to the cent), the total's faded 8 read as a 3.
  const depot: Extraction = { ...hardware, vendorName: 'The Home Depot', date: '2026-08-17', dateText: '17/08/26', dateOrder: 'dmy', subtotalCents: 49892, taxCents: 6486, totalCents: 56373, recipientName: 'Benjamin Civil' };

  it('a total misread by a digit, by its subtotal and tax: put right, flagged, not read again', () => {
    const { extraction, flags } = checkReading(depot, at);
    expect(extraction.totalCents).toBe(56378);
    expect(codes(flags)).toEqual(['amount_misread']);
    // What was read is kept, for the app to take it as read when that's what was logged (store money off after tax).
    expect(flags[0]).toMatchObject({ field: 'totalCents', readCents: 56373 });
    expect(needsEscalation(flags)).toBe(false);
  });

  it('a subtotal or tax that’s more than a digit off is left as read, for the person', () => {
    const { extraction, flags } = checkReading({ ...depot, totalCents: 57478 }, at);
    expect(extraction.totalCents).toBe(57478);
    expect(codes(flags)).toContain('math');
    expect(codes(flags)).not.toContain('amount_misread');
  });

  it('a total paid in part another way is left as read: store money is no misread digit', () => {
    // $42.35 + $5.51 HST (13% to the cent) is $47.86; $10 Canadian Tire Money off, $37.86 charged.
    const { extraction, flags } = checkReading({ ...depot, subtotalCents: 4235, taxCents: 551, totalCents: 3786 }, at);
    expect(extraction.totalCents).toBe(3786);
    expect(codes(flags)).not.toContain('amount_misread');
    // $5 off $48.86: a 3 for an 8, but whole dollars off the total.
    expect(checkReading({ ...depot, subtotalCents: 4324, taxCents: 562, totalCents: 4386 }, at).extraction.totalCents).toBe(4386);
  });

  it('a year misread on a folded slip, by the month it was filed under', () => {
    const slip: Extraction = { ...hardware, documentType: 'payment_slip', date: '2008-08-31', dateText: '08/31/2X', dateOrder: 'mdy', subtotalCents: null, taxCents: null, totalCents: 1000 };
    const { extraction, flags } = checkReading(slip, at);
    expect(extraction.date).toBe('2026-08-31');
    expect(flags).toContainEqual(expect.objectContaining({ code: 'date_ambiguous', date: '2008-08-31', message: expect.stringContaining('the year misread') }));
    // Not when nothing was filed, nor when the day it'd be is after it was scanned.
    expect(checkReading(slip, { ...at, month: null }).extraction.date).toBe('2008-08-31');
    expect(checkReading({ ...slip, date: '2008-11-30' }, { ...at, month: { year: 2026, month: 11 } }).extraction.date).toBe('2008-11-30');
  });

  it('reads the transaction ID under the barcode, digits only, and none too short to tell a sale', () => {
    expect(parseExtraction({ ...hardware, transactionId: '0042 5260 8314 2337 0000 0001 0053' })?.transactionId).toBe('0042526083142337000000010053');
    expect(parseExtraction({ ...hardware, transactionId: '118' })?.transactionId).toBeNull();
    expect(parseExtraction({ ...hardware, transactionId: '' })?.transactionId).toBeNull();
  });
});

describe('store money paid after the total', () => {
  // Canadian Tire: subtotal $81.94 + HST $10.65 = TOTAL $92.59, $2.62 Canadian Tire Money redeemed, $89.97 on the card.
  const ct = { ...hardware, vendorName: 'Canadian Tire #208', subtotalCents: 8194, taxCents: 1065, gstNumber: null };

  it('takes the total as what was paid when the model gives the till’s total', () => {
    expect(parseExtraction({ ...ct, totalCents: 9259, redeemedCents: 262 })).toMatchObject({ totalCents: 8997, redeemedCents: 262 });
  });

  it('keeps a total already read as what was paid, and a refund’s signs', () => {
    expect(parseExtraction({ ...ct, totalCents: 8997, redeemedCents: 262 })).toMatchObject({ totalCents: 8997, redeemedCents: 262 });
    expect(parseExtraction({ ...ct, kind: 'refund', subtotalCents: -8194, taxCents: -1065, totalCents: -9259, redeemedCents: 262 })).toMatchObject({ totalCents: -8997, redeemedCents: -262 });
    expect(parseExtraction({ ...ct, totalCents: 9259, redeemedCents: 0 })).toMatchObject({ totalCents: 9259, redeemedCents: null });
  });

  it('reads a sale store money paid for in full at the till’s total, with no store money', () => {
    // Subtotal $44.25 + HST $5.75 = TOTAL $50.00, all of it on a merchandise card.
    const card = { ...hardware, subtotalCents: 4425, taxCents: 575, redeemedCents: 5000 };
    expect(parseExtraction({ ...card, totalCents: 0 })).toMatchObject({ kind: 'purchase', totalCents: 5000, redeemedCents: null });
    expect(parseExtraction({ ...card, totalCents: null, redeemedCents: -5000 })).toMatchObject({ kind: 'purchase', totalCents: 5000, redeemedCents: null });
    expect(parseExtraction({ ...card, kind: 'refund', subtotalCents: -4425, taxCents: -575, totalCents: 0 })).toMatchObject({ kind: 'refund', totalCents: -5000, redeemedCents: null });
    expect(checkMath(parseExtraction({ ...card, totalCents: 0 })!)).toEqual([]);
  });

  it('reads a sale store money paid for in full once, when the total is read as that same amount too', () => {
    const card = { ...hardware, subtotalCents: 4425, taxCents: 575, totalCents: 5000, redeemedCents: 5000 };
    expect(parseExtraction(card)).toMatchObject({ totalCents: 5000, redeemedCents: null });
    expect(parseExtraction({ ...card, subtotalCents: null, taxCents: null })).toMatchObject({ totalCents: 5000, redeemedCents: null });
    expect(parseExtraction({ ...card, kind: 'refund', subtotalCents: -4425, taxCents: -575, totalCents: -5000 })).toMatchObject({ totalCents: -5000, redeemedCents: null });
    expect(checkMath(parseExtraction(card)!)).toEqual([]);
    // TOTAL $100.00: $50.00 of store money, $50.00 on the card.
    expect(parseExtraction({ ...card, subtotalCents: 8850, taxCents: 1150 })).toMatchObject({ totalCents: 5000, redeemedCents: 5000 });
  });

  it('takes store money printed negative on a purchase as positive', () => {
    expect(parseExtraction({ ...ct, totalCents: 9259, redeemedCents: -262 })).toMatchObject({ totalCents: 8997, redeemedCents: 262 });
    expect(parseExtraction({ ...ct, totalCents: 8997, redeemedCents: -262 })).toMatchObject({ totalCents: 8997, redeemedCents: 262 });
  });

  it('adds up with the store money taken off, and still puts a misread paid total right', () => {
    expect(checkMath({ ...ct, totalCents: 8997, redeemedCents: 262 })).toEqual([]);
    expect(checkMath({ ...ct, totalCents: 9259, redeemedCents: 262 })[0]?.message).toContain('- store money $2.62 = $89.97');
    expect(checkTaxRate({ subtotalCents: null, taxCents: 1065, totalCents: 8997, redeemedCents: 262 })).toEqual([]);
    // $89.97 with its 7 faded into a 1.
    const read = checkReading({ ...ct, totalCents: 8991, redeemedCents: 262 }, { month: null, others: [], selfId: 'x', scannedAt: Date.now() });
    expect(read.extraction.totalCents).toBe(8997);
  });

  it('flags store money read for the person to check, without reading it again', () => {
    // A receipt with none: TOTAL $92.59, "CTM EARNED 0.46" read as store money, takes the total down to $92.13.
    const parsed = parseExtraction({ ...ct, totalCents: 9259, redeemedCents: 46 })!;
    const read = checkReading(parsed, { month: null, others: [], selfId: 'x', scannedAt: Date.now() });
    const flags = validateExtraction(parsed, { month: null, others: [], selfId: 'x' });
    expect(codes(flags)).toEqual(['store_money']);
    expect(flags[0].message).toBe('Read $0.46 of store money or a gift card used: the total, $92.13, is what was left to pay. Check it on the receipt.');
    expect(needsEscalation(flags)).toBe(false);
    expect(codes(read.flags)).toEqual(['store_money']);
    expect(codes(validateExtraction(parseExtraction({ ...ct, totalCents: 9259 })!, { month: null, others: [], selfId: 'x' }))).toEqual([]);
  });
});
