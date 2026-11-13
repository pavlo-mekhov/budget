import { anchorPatch } from '../balances';
import { accountChange, accountRestore, goesWithImport, importRecord, sidesTakenOver, statementRowsToClear } from '../imports';
import { sideIdFor } from '../transfers';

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

  it('keeps what the import changed on the account', () => {
    const accountChange = { before: { accountNumberLast4: null }, after: { accountNumberLast4: '9876' } };
    expect(importRecord({ ...batch, accountChange }, [{ date: '2026-09-02' }], 'imp1', 5)?.accountChange).toEqual(accountChange);
    expect(importRecord(batch, [{ date: '2026-09-02' }], 'imp1', 5)).not.toHaveProperty('accountChange');
  });

  it('keeps the transfer sides it marked as its rows, when there are any', () => {
    const statementRows = { 'xfer-1': 'pdf-a' };
    expect(importRecord({ ...batch, statementRows }, [{ date: '2026-09-02' }], 'imp1', 5)?.statementRows).toEqual(statementRows);
    expect(importRecord({ ...batch, statementRows: {} }, [{ date: '2026-09-02' }], 'imp1', 5)).not.toHaveProperty('statementRows');
  });
});

describe('statementRowsToClear', () => {
  it('is the sides still holding the mark the import saved, not those marked since or never', () => {
    const record = { statementRows: { 'xfer-1': 'pdf-a', 'xfer-2': 'pdf-b', 'xfer-3': 'pdf-c' } };
    const sides = [
      { id: 'xfer-1', statementRowId: 'pdf-a' },
      // Marked by a later import, once this mark had gone.
      { id: 'xfer-2', statementRowId: 'pdf-other' },
      { id: 'xfer-3' },
      { id: 'xfer-4', statementRowId: 'pdf-d' },
    ];
    expect(statementRowsToClear(record, sides)).toEqual(['xfer-1']);
    expect(statementRowsToClear({}, sides)).toEqual([]);
  });
});

describe('goesWithImport', () => {
  const side = (patch: object = {}) => ({ id: sideIdFor('chq-1', 'tfsa'), accountId: 'tfsa', source: 'transfer' as const, transferId: 'chq-1', ...patch });

  it('is every row the file added, and each side its auto-transfers added still standing for its row alone', () => {
    expect(goesWithImport({ id: 'chq-1', accountId: 'chq', source: 'csv', transferId: side().id, statementRowId: undefined })).toBe(true);
    expect(goesWithImport(side())).toBe(true);
    // Unlinked since: made up by the import all the same.
    expect(goesWithImport(side({ transferId: null }))).toBe(true);
  });

  it('isn’t a side a statement has since been found to have, one linked to another row, or one moved to another account', () => {
    expect(goesWithImport(side({ statementRowId: 'tfsa-stmt-1' }))).toBe(false);
    expect(goesWithImport(side({ transferId: 'chq-2' }))).toBe(false);
    expect(goesWithImport(side({ accountId: 'rrsp' }))).toBe(false);
  });

  it('is a side whose mark the import being undone made itself: it took the side over', () => {
    const marked = side({ transferId: null, statementRowId: 'tfsa-stmt-1' });
    expect(goesWithImport(marked, { statementRows: { [marked.id]: 'tfsa-stmt-1' } })).toBe(true);
    expect(goesWithImport(marked, { statementRows: { [marked.id]: 'tfsa-stmt-2' } })).toBe(false);
    expect(goesWithImport(marked, {})).toBe(false);
    // Linked to another row since, it stays all the same.
    expect(goesWithImport({ ...marked, transferId: 'chq-2' }, { statementRows: { [marked.id]: 'tfsa-stmt-1' } })).toBe(false);
  });
});

describe('sidesTakenOver', () => {
  it('hands each kept side to the import whose statement was found to have it, when there is a record of one', () => {
    const records: { id: string; statementRows?: Record<string, string> }[] = [
      { id: 'tfsa-oct', statementRows: { a: 'stmt-a', b: 'stmt-old' } },
      { id: 'tfsa-sep', statementRows: { c: 'stmt-c' } },
      { id: 'sav-oct' },
    ];
    const kept = [
      { id: 'a', statementRowId: 'stmt-a' },
      // Marked since by an import that added no rows: no record, so nothing takes it over.
      { id: 'b', statementRowId: 'stmt-b' },
      { id: 'c', statementRowId: 'stmt-c' },
      { id: 'd' },
    ];
    expect(sidesTakenOver(kept, records)).toEqual([
      { id: 'a', importId: 'tfsa-oct' },
      { id: 'c', importId: 'tfsa-sep' },
    ]);
  });
});

describe('undoing what an import changed on the account', () => {
  const typedAt = new Date(2026, 9, 23, 18).getTime();
  // A card owing $1,200, typed yesterday, without digits or a statement balance yet.
  const card = { balanceCents: 120000, balanceUpdatedAt: typedAt, accountNumberLast4: undefined, balanceAnchor: undefined };
  const wrongSign = { cents: -50000, date: '2026-10-24', source: 'ofx' as const };
  const patch = { accountNumberLast4: '9876', ...anchorPatch(card, wrongSign) };
  const imported = { ...card, ...patch };

  it('records only the fields that change, with null for those that were unset', () => {
    expect(accountChange(card, patch)).toEqual({
      before: { accountNumberLast4: null, balanceAnchor: null, balanceCents: 120000, balanceUpdatedAt: typedAt },
      after: patch,
    });
    expect(accountChange(imported, patch)).toBeNull();
    expect(accountChange({ ...card, accountNumberLast4: '9876' }, { accountNumberLast4: '9876' })).toBeNull();
  });

  it('puts back the typed balance, so the corrected file can update it again', () => {
    const restore = accountRestore(imported, accountChange(card, patch)!);
    expect(restore).toEqual({ set: { balanceCents: 120000, balanceUpdatedAt: typedAt }, unset: ['balanceAnchor', 'accountNumberLast4'] });
    const undone = { ...imported, ...restore!.set, balanceAnchor: undefined, accountNumberLast4: undefined };
    expect(undone).toEqual(card);
    expect(anchorPatch(undone, { ...wrongSign, cents: 50000 })?.balanceCents).toBe(50000);
  });

  it('leaves what changed since the import', () => {
    const change = accountChange(card, patch)!;
    // A balance typed since keeps the pair, the rest goes back.
    expect(accountRestore({ ...imported, balanceCents: 90000, balanceUpdatedAt: typedAt + 1 }, change)).toEqual({ set: {}, unset: ['balanceAnchor', 'accountNumberLast4'] });
    // A later statement replaced the balance and its anchor; the digits stay too when a later file set others.
    const later = { ...imported, balanceCents: 70000, balanceUpdatedAt: typedAt + 2, balanceAnchor: { ...wrongSign, date: '2026-10-31' }, accountNumberLast4: '1111' };
    expect(accountRestore(later, change)).toBeNull();
  });

  it('undoes a second download from the same day back to the first one’s balance', () => {
    const first = { ...card, ...anchorPatch(card, { ...wrongSign, cents: 100000 }) };
    expect(first.balanceCents).toBe(100000);
    const second = anchorPatch(first, { ...wrongSign, cents: 95000 })!;
    const change = accountChange(first, second)!;
    expect(change.after).toEqual({ balanceAnchor: second.balanceAnchor, balanceCents: 95000 });
    const now = { ...first, ...second };
    expect(now.balanceCents).toBe(95000);
    const restore = accountRestore(now, change)!;
    expect({ ...now, ...restore.set }).toEqual(first);
  });

  it('compares a stored anchor field by field, and does nothing for records without a change', () => {
    const change = accountChange(card, patch)!;
    const reordered = { ...imported, balanceAnchor: { source: 'ofx' as const, date: wrongSign.date, cents: wrongSign.cents } };
    expect(accountRestore(reordered, change)?.unset).toContain('balanceAnchor');
    expect(accountRestore(imported, undefined)).toBeNull();
  });
});
