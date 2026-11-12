import { exportFields, exportValue, oldEnough, ORPHAN_AFTER_MS, receiptFileOf, receiptLeftBehind, signedInRecently } from '../user-data';

const now = Date.UTC(2026, 10, 11, 9, 0, 0);

describe('receiptFileOf', () => {
  it('reads the user and receipt from a receipt file’s path', () => {
    expect(receiptFileOf('users/abcDEF123/receipts/0a1b2c3d4e5f60718293')).toEqual({ uid: 'abcDEF123', receiptId: '0a1b2c3d4e5f60718293' });
  });

  it('takes nothing else under users/', () => {
    for (const name of ['users/u/exports/x.json', 'users/u/receipts/', 'users/u/receipts/a/b', 'other/u/receipts/x', 'users//receipts/x', 'users/u/receipts/a.b', `users/u/receipts/${'x'.repeat(65)}`]) {
      expect(receiptFileOf(name)).toBeNull();
    }
  });
});

describe('oldEnough', () => {
  it('sweeps only what’s over a day old, in milliseconds or as Storage’s RFC 3339 time', () => {
    expect(oldEnough(now - ORPHAN_AFTER_MS - 1, now)).toBe(true);
    expect(oldEnough(now - ORPHAN_AFTER_MS, now)).toBe(false);
    expect(oldEnough(now - 60_000, now)).toBe(false);
    expect(oldEnough(new Date(now - 2 * ORPHAN_AFTER_MS).toISOString(), now)).toBe(true);
    expect(oldEnough(new Date(now - 60_000).toISOString(), now)).toBe(false);
  });

  it('takes a missing or unreadable time as old', () => {
    expect(oldEnough(undefined, now)).toBe(true);
    expect(oldEnough('yesterday', now)).toBe(true);
  });
});

describe('receiptLeftBehind', () => {
  it('deletes a receipt only once its transaction is gone and no other row links it', () => {
    expect(receiptLeftBehind({ transactionExists: false, linkedElsewhere: false })).toBe(true);
    expect(receiptLeftBehind({ transactionExists: true, linkedElsewhere: false })).toBe(false);
    expect(receiptLeftBehind({ transactionExists: false, linkedElsewhere: true })).toBe(false);
  });
});

describe('signedInRecently', () => {
  it('takes a sign-in within the last 5 minutes', () => {
    expect(signedInRecently(now / 1000 - 10, now)).toBe(true);
    expect(signedInRecently(now / 1000 - 300, now)).toBe(true);
  });

  it('refuses an older sign-in, or none', () => {
    expect(signedInRecently(now / 1000 - 301, now)).toBe(false);
    expect(signedInRecently(undefined, now)).toBe(false);
    expect(signedInRecently(String(now / 1000), now)).toBe(false);
  });
});

describe('exportValue', () => {
  it('keeps plain JSON as it is', () => {
    const v = { cents: -1250, name: 'Tim Hortons', flags: [true, null], nested: { a: [1, 'b'] } };
    expect(exportValue(v)).toEqual(v);
  });

  it('turns Firestore’s own types into JSON', () => {
    const timestamp = { toDate: () => new Date(now), seconds: now / 1000 };
    const reference = Object.assign(Object.create({ kind: 'ref' }), { path: 'users/u/accounts/a', firestore: {} });
    expect(exportValue({ at: timestamp, ref: reference, bytes: Buffer.from('hi') })).toEqual({ at: '2026-11-11T09:00:00.000Z', ref: 'users/u/accounts/a', bytes: 'aGk=' });
    expect(exportValue(Number.NaN)).toBe('NaN');
  });
});

describe('exportFields', () => {
  it('leaves an invoice sync secret out, and nothing else', () => {
    expect(exportFields('webhookSecrets', { secret: 'f'.repeat(64), createdAt: 1 })).toEqual({ createdAt: 1 });
    expect(exportFields('transactions', { secret: 'a note', amountCents: -500 })).toEqual({ secret: 'a note', amountCents: -500 });
  });
});
