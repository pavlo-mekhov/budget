import { parseReceiptResult, parseSavedReceipt, receiptErrorMessage, receiptParts, STILL_READING, type ReceiptResult } from '../receipts';
import { splitProblem } from '../splits';

// A Costco receipt: $90 of food, $40 of household, $20 of printer paper for the business, 13% HST on the non-food.
const receipt: ReceiptResult = {
  merchant: 'COSTCO WHOLESALE #540',
  date: '2026-10-05',
  currency: 'CAD',
  totalCents: 15780,
  subtotalCents: 15000,
  taxCents: 780,
  lines: [
    { description: 'KS BANANAS', amountCents: 300 },
    { description: 'ROTISSERIE CHICKEN', amountCents: 8700 },
    { description: 'PAPER TOWEL', amountCents: 4000 },
    { description: 'COPY PAPER 5000', amountCents: 2000 },
  ],
};
const category = (l: { description: string }) => (/BANANA|CHICKEN/.test(l.description) ? 'groceries' : /PAPER TOWEL/.test(l.description) ? 'shopping' : /COPY PAPER/.test(l.description) ? 'biz-supplies' : null);

describe('parseReceiptResult', () => {
  it('keeps a well-formed result and drops what isn’t', () => {
    expect(parseReceiptResult(receipt)).toEqual(receipt);
    expect(parseReceiptResult({ ...receipt, date: 'Oct 5', currency: 'cad', totalCents: 12.5, lines: [{ description: '', amountCents: 1 }, { description: 'X', amountCents: '2' }, 'junk'] })).toEqual({
      ...receipt,
      date: null,
      currency: 'CAD',
      totalCents: null,
      lines: [],
    });
    expect(parseReceiptResult(null)).toBeNull();
    expect(parseReceiptResult('text')).toBeNull();
  });
});

describe('parseSavedReceipt', () => {
  it('gives the result once read, and says what’s left otherwise', () => {
    expect(parseSavedReceipt({ status: 'read', result: receipt, path: 'x' })).toEqual({ status: 'read', result: receipt, error: null });
    expect(parseSavedReceipt({ status: 'reading', readingAt: 1000 }, 1000 + 60_000)).toEqual({ status: 'reading', result: null, error: null });
    expect(parseSavedReceipt({ status: 'failed', error: 'That receipt is over 10 MB.' })).toEqual({ status: 'failed', result: null, error: 'That receipt is over 10 MB.' });
    expect(parseSavedReceipt({ status: 'read', result: 'junk' })?.status).toBe('failed');
    expect(parseSavedReceipt({ status: 'odd' })).toBeNull();
    expect(parseSavedReceipt(undefined)).toBeNull();
  });

  it('counts a receipt still reading after the function would have stopped as failed', () => {
    expect(parseSavedReceipt({ status: 'reading', readingAt: 1000 }, 1000 + 11 * 60_000)).toEqual({
      status: 'failed',
      result: null,
      error: 'The receipt couldn’t be read. Replace it to try again.',
    });
  });
});

describe('receiptErrorMessage', () => {
  // As the Firebase SDK makes them: code "functions/<code>", message "<message> [<HTTP status>]".
  const fnError = (code: string, message: string) => Object.assign(new Error(message), { code: `functions/${code}` });

  it('keeps the function’s own message, without the HTTP status', () => {
    expect(receiptErrorMessage(fnError('invalid-argument', 'That receipt is over 10 MB. [400]'))).toBe('That receipt is over 10 MB.');
    expect(receiptErrorMessage(fnError('permission-denied', 'Reading receipts isn’t turned on for this account. [403]'))).toBe('Reading receipts isn’t turned on for this account.');
    expect(receiptErrorMessage(fnError('unavailable', 'The receipt reader isn’t available right now. Try again later. [503]'))).toBe('The receipt reader isn’t available right now. Try again later.');
  });

  it('says a read that timed out or lost its connection may still finish', () => {
    expect(receiptErrorMessage(fnError('deadline-exceeded', 'deadline-exceeded'))).toBe(STILL_READING);
    expect(receiptErrorMessage(fnError('internal', 'internal [0]'))).toBe(STILL_READING);
    expect(receiptErrorMessage(fnError('unavailable', 'unavailable [503]'))).toBe(STILL_READING);
    expect(receiptErrorMessage(fnError('unavailable', 'Backend error status: UNAVAILABLE [503]'))).toBe(STILL_READING);
  });

  it('words the SDK’s bare codes for people', () => {
    expect(receiptErrorMessage(fnError('internal', 'INTERNAL [500]'))).toBe('The receipt couldn’t be read.');
    expect(receiptErrorMessage(fnError('resource-exhausted', 'resource-exhausted [429]'))).toBe('Too many receipts at once. Try again in a minute.');
    expect(receiptErrorMessage(Object.assign(new Error('x'), { code: 'storage/retry-limit-exceeded' }))).toMatch(/^Can’t reach the server/);
    expect(receiptErrorMessage(Object.assign(new Error('x'), { code: 'storage/unauthorized' }))).toMatch(/^That receipt wasn’t accepted/);
    expect(receiptErrorMessage(new Error('That file is over 10 MB.'))).toBe('That file is over 10 MB.');
  });
});

describe('receiptParts', () => {
  it('splits the transaction by category, tax spread in proportion, adding up exactly', () => {
    const parts = receiptParts(receipt, -15780, category);
    expect(parts).toEqual([
      { amountCents: -9468, categoryId: 'groceries' },
      { amountCents: -4208, categoryId: 'shopping' },
      { amountCents: -2104, categoryId: 'biz-supplies' },
    ]);
    expect(splitProblem(parts as { amountCents: number }[], -15780)).toBeNull();
  });

  it('keeps lines it can’t place together, for the user to categorize', () => {
    const parts = receiptParts({ ...receipt, totalCents: null, lines: [...receipt.lines, { description: 'MYSTERY ITEM', amountCents: 1000 }] }, -16910, () => null);
    expect(parts).toBe('The receipt’s lines don’t divide this purchase into two or more categories.');
    const mixed = receiptParts({ ...receipt, totalCents: null }, -15780, (l) => (l.description === 'KS BANANAS' ? 'groceries' : null));
    expect(Array.isArray(mixed) && mixed.map((p) => p.categoryId)).toEqual(['groceries', null]);
  });

  it('refuses a receipt for another amount, and nets refunds within a category', () => {
    expect(receiptParts(receipt, -20000, category)).toBe('The receipt’s total is $157.80, but this transaction is $200.00.');
    expect(Array.isArray(receiptParts(receipt, -15783, category))).toBe(true);
    const withRefund = receiptParts({ ...receipt, totalCents: null, lines: [...receipt.lines, { description: 'ROTISSERIE CHICKEN REFUND', amountCents: -8700 }] }, -6000, category);
    expect(Array.isArray(withRefund) && withRefund.reduce((s, p) => s + p.amountCents, 0)).toBe(-6000);
  });
});
