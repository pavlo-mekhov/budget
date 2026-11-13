import { detectDateFormat, formatDay, formatMonth, parseDate } from '../dates';
import { formatMoney, formatTotals, parseAmountToCents, totalsByCurrency } from '../money';

describe('parseAmountToCents', () => {
  it.each([
    ['12.34', 1234],
    ['-12.34', -1234],
    ['$1,234.56', 123456],
    ['-$1,234.56', -123456],
    ['$-5.00', -500],
    ['(45.00)', -4500],
    ['45.00-', -4500],
    ['45.00 CR', 4500],
    ['45.00 DR', -4500],
    ['CAD 5', 500],
    ['1 234,56', 123456],
    ['12,5', 1250],
    ['1,234', 123400],
    ['1.234,56', 123456],
    ['−10.00', -1000],
    ['0.005', 1],
    ['0.10', 10],
    ['19.99', 1999],
  ])('%s → %d', (input, expected) => {
    expect(parseAmountToCents(input)).toBe(expected);
  });

  it.each(['', '   ', 'abc', '.', '12.3.4', 'N/A'])('rejects %p', (input) => {
    expect(parseAmountToCents(input)).toBeNull();
  });

  it('avoids float drift', () => {
    expect(parseAmountToCents('0.07')).toBe(7);
    expect(parseAmountToCents('1.15')).toBe(115);
    expect(parseAmountToCents('4.35')).toBe(435);
  });
});

describe('formatMoney', () => {
  it('formats CAD in en-CA', () => {
    expect(formatMoney(123456)).toBe('$1,234.56');
    expect(formatMoney(-500)).toBe('-$5.00');
  });
});

describe('formatTotals', () => {
  it('shows each currency’s total apart, CAD first, and zero when there are none', () => {
    expect(formatTotals(totalsByCurrency([{ c: 'USD' as const, n: 50000 }, { c: 'CAD' as const, n: 100000 }], (x) => x.c, (x) => x.n))).toBe('$1,000.00 + US$500.00');
    expect(formatTotals({ USD: 500 })).toBe('US$5.00');
    expect(formatTotals({})).toBe('$0.00');
  });
});

describe('parseDate', () => {
  it.each([
    ['2026-01-05', 'MDY', '2026-01-05'],
    ['2026/1/5', 'MDY', '2026-01-05'],
    ['20260105', 'MDY', '2026-01-05'],
    ['01/05/2026', 'MDY', '2026-01-05'],
    ['01/05/2026', 'DMY', '2026-05-01'],
    ['1/5/26', 'MDY', '2026-01-05'],
    ['Jan 5, 2026', 'MDY', '2026-01-05'],
    ['05 Jan 2026', 'MDY', '2026-01-05'],
    ['5-janv-26', 'MDY', '2026-01-05'],
    ['2026-01-05 13:45:00', 'MDY', '2026-01-05'],
  ] as const)('%s (%s) → %s', (input, format, expected) => {
    expect(parseDate(input, format)).toBe(expected);
  });

  it('rejects impossible dates', () => {
    expect(parseDate('2026-02-30')).toBeNull();
    expect(parseDate('13/13/2026')).toBeNull();
    expect(parseDate('Description')).toBeNull();
  });
});

describe('detectDateFormat', () => {
  it('detects DD/MM when the first part exceeds 12', () => {
    expect(detectDateFormat(['03/04/2026', '25/04/2026'])).toEqual({ format: 'DMY', ambiguous: false });
  });
  it('detects MM/DD when the second part exceeds 12', () => {
    expect(detectDateFormat(['03/04/2026', '04/25/2026'])).toEqual({ format: 'MDY', ambiguous: false });
  });
  it('flags ambiguity', () => {
    expect(detectDateFormat(['03/04/2026', '05/06/2026'])).toEqual({ format: 'MDY', ambiguous: true });
  });
  it('handles ISO dates', () => {
    expect(detectDateFormat(['2026-03-04'])).toEqual({ format: 'YMD', ambiguous: false });
  });
});

describe('formatting days and months', () => {
  it('formats in UTC, whatever the time zone, with the same formatter each call', () => {
    expect(formatDay('2026-01-05')).toBe(new Date(Date.UTC(2026, 0, 5)).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' }));
    expect(formatDay('2026-01-05', true)).toBe(
      new Date(Date.UTC(2026, 0, 5)).toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
    );
    expect(formatDay('2026-01-05', true)).toMatch(/Mon/);
    expect(formatMonth('2026-11')).toMatch(/November.*2026/);
    expect(formatMonth('2026-11', 'short')).toMatch(/Nov.*2026/);
  });
});
