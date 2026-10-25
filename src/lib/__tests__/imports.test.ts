import { importRecord } from '../imports';

describe('importRecord', () => {
  const batch = { accountId: 'chq', format: 'csv' as const, fileName: 'september.csv' };

  it('counts the rows added and spans their dates', () => {
    const rows = [{ date: '2026-09-14' }, { date: '2026-09-02' }, { date: '2026-09-30' }];
    expect(importRecord(batch, rows, 'imp1', 5)).toEqual({
      id: 'imp1',
      accountId: 'chq',
      format: 'csv',
      fileName: 'september.csv',
      count: 3,
      from: '2026-09-02',
      to: '2026-09-30',
      createdAt: 5,
    });
  });

  it('records nothing when nothing was added', () => {
    expect(importRecord(batch, [], 'imp1', 5)).toBeNull();
  });

  it('cuts a file name to the 120 characters firestore.rules allows, without splitting an emoji', () => {
    expect(importRecord({ ...batch, fileName: `${'x'.repeat(119)}😀.csv` }, [{ date: '2026-09-02' }], 'imp1', 5)?.fileName).toBe('x'.repeat(119));
    expect(importRecord({ ...batch, fileName: '  ' }, [{ date: '2026-09-02' }], 'imp1', 5)?.fileName).toBe('Untitled file');
  });
});
