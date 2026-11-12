import { normalizeDescription, merchantKey } from '../categorize';
import { reuse, sameData } from '../stable';

describe('sameData', () => {
  it('compares JSON-like data by value, and anything else by identity', () => {
    expect(sameData({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] })).toBe(true);
    expect(sameData({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(sameData({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameData({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameData(new Date(0), new Date(0))).toBe(false);
    expect(sameData(null, {})).toBe(false);
  });
});

describe('reuse', () => {
  const profile = { displayName: 'Pat', targets: { needs: 50, wants: 30, savings: 20 }, businesses: [{ id: 'b1', name: 'Shop' }], hst: { registered: true } };

  it('keeps the previous object when nothing changed', () => {
    const prev = profile;
    expect(reuse(prev, JSON.parse(JSON.stringify(profile)))).toBe(prev);
  });

  it('keeps every part that didn’t change, and takes the new one that did', () => {
    const next = { ...JSON.parse(JSON.stringify(profile)), displayName: 'Pat M' };
    const out = reuse(profile, next);
    expect(out).toEqual(next);
    expect(out).not.toBe(profile);
    expect(out.businesses).toBe(profile.businesses);
    expect(out.hst).toBe(profile.hst);
    expect(out.targets).toBe(profile.targets);
  });

  it('matches list items by ID, so one added or moved leaves the others as they were', () => {
    const prev = [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ];
    const next = [{ id: 'c', name: 'C' }, { id: 'b', name: 'B' }, { id: 'a', name: 'A2' }];
    const out = reuse(prev, next);
    expect(out).toEqual(next);
    expect(out[1]).toBe(prev[1]);
    expect(out[2]).not.toBe(prev[0]);
  });

  it('takes the new value when there was none, or the kinds differ', () => {
    expect(reuse(null, profile)).toBe(profile);
    expect(reuse<unknown>([1], { 0: 1 })).toEqual({ 0: 1 });
  });
});

describe('cached description keys', () => {
  it('answer the same as before, called once or many times', () => {
    const d = 'TST* Tim Hortons #1234 Toronto ON';
    expect(normalizeDescription(d)).toBe('TIM HORTONS TORONTO');
    expect(normalizeDescription(d)).toBe('TIM HORTONS TORONTO');
    expect(merchantKey(d)).toBe('TIM HORTONS TORONTO');
    // Past the cache's limit, the oldest are dropped and worked out again.
    for (let i = 0; i < 6000; i++) normalizeDescription(`SHOP ${String.fromCharCode(65 + (i % 26))}${i}`);
    expect(normalizeDescription(d)).toBe('TIM HORTONS TORONTO');
  });
});
