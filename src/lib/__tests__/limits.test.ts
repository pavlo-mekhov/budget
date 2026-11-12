import type { CsvMapping } from '../csv';
import { importProfileFits, MAX_DESCRIPTION_COLUMNS, MAX_IMPORT_SIGNATURE_LENGTH, MAX_NAME_LENGTH, MAX_OWN_NAMES, ownNamesProblem } from '../types';

describe('ownNamesProblem', () => {
  it('takes up to MAX_OWN_NAMES names of up to MAX_NAME_LENGTH each, as firestore.rules does', () => {
    expect(ownNamesProblem([])).toBeNull();
    expect(ownNamesProblem(Array.from({ length: MAX_OWN_NAMES }, () => 'N'.repeat(MAX_NAME_LENGTH)))).toBeNull();
    expect(ownNamesProblem(Array.from({ length: MAX_OWN_NAMES + 1 }, () => 'N'))).toBe(`Give at most ${MAX_OWN_NAMES} names.`);
    expect(ownNamesProblem(['N'.repeat(MAX_NAME_LENGTH + 1)])).toBe(`Keep each name to ${MAX_NAME_LENGTH} characters.`);
  });
});

describe('importProfileFits', () => {
  const mapping: CsvMapping = {
    hasHeader: true,
    dateColumn: 0,
    dateFormat: 'YMD',
    descriptionColumns: [1],
    amountMode: 'single',
    amountColumn: 2,
    debitColumn: -1,
    creditColumn: -1,
    invertAmounts: false,
  };

  it('leaves out a layout whose signature or description columns firestore.rules would refuse', () => {
    expect(importProfileFits({ signature: 'S'.repeat(MAX_IMPORT_SIGNATURE_LENGTH), mapping })).toBe(true);
    expect(importProfileFits({ signature: 'S'.repeat(MAX_IMPORT_SIGNATURE_LENGTH + 1), mapping })).toBe(false);
    const columns = (n: number) => ({ ...mapping, descriptionColumns: Array.from({ length: n }, (_, i) => i) });
    expect(importProfileFits({ signature: 's', mapping: columns(MAX_DESCRIPTION_COLUMNS) })).toBe(true);
    expect(importProfileFits({ signature: 's', mapping: columns(MAX_DESCRIPTION_COLUMNS + 1) })).toBe(false);
  });
});
