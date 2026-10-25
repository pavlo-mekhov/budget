import { parseReceiptResult, receiptParts, type ReceiptResult } from '../receipts';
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
