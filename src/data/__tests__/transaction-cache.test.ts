import type { DateRange, Transaction } from '@/lib/types';

import { OWN_SPACE, SharedWatch, TransactionCache } from '../transaction-cache';

const row = (id: string, date: string): Transaction => ({ id, accountId: 'chq', date, amountCents: -100, description: id, categoryId: null, notes: '', source: 'csv', createdAt: 0 });

/** A store's watchTransactions, by hand: each range's listener, to send it rows. */
function fakeWatch() {
  const live = new Map<string, (rows: Transaction[]) => void>();
  const started: string[] = [];
  const watch = jest.fn((space: string, range: DateRange, cb: (rows: Transaction[]) => void) => {
    const key = `${space} ${range.from} ${range.to}`;
    started.push(key);
    live.set(key, cb);
    return () => {
      live.delete(key);
    };
  });
  const send = (range: DateRange, rows: Transaction[]) => live.get(`${OWN_SPACE} ${range.from} ${range.to}`)!(rows);
  return { watch, live, started, send };
}

const october = { from: '2026-10-01', to: '2026-10-31' };
const fall = { from: '2026-08-01', to: '2026-10-31' };

describe('TransactionCache', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('opens one listener for a range however many watch it, and drops it a while after the last stops', () => {
    const { watch, live, send } = fakeWatch();
    const cache = new TransactionCache(watch, 1000);
    const a = jest.fn();
    const b = jest.fn();
    const stopA = cache.subscribe(OWN_SPACE, october, a);
    const stopB = cache.subscribe(OWN_SPACE, { ...october }, b);
    expect(watch).toHaveBeenCalledTimes(1);
    expect(cache.peek(OWN_SPACE, october)).toBeNull();
    const rows = [row('t1', '2026-10-05')];
    send(october, rows);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(cache.peek(OWN_SPACE, october)).toBe(rows);
    stopA();
    stopB();
    stopB();
    // Still there for a moment: coming back finds the rows at once.
    expect(live.size).toBe(1);
    const stopC = cache.subscribe(OWN_SPACE, october, jest.fn());
    expect(cache.peek(OWN_SPACE, october)).toBe(rows);
    expect(watch).toHaveBeenCalledTimes(1);
    stopC();
    jest.advanceTimersByTime(1000);
    expect(live.size).toBe(0);
    expect(cache.peek(OWN_SPACE, october)).toBeNull();
  });

  it('serves a range inside one already loaded from it, keeping its list while none of its rows change', () => {
    const { watch, live, send } = fakeWatch();
    const cache = new TransactionCache(watch, 1000);
    const stopFall = cache.subscribe(OWN_SPACE, fall, jest.fn());
    const oct = row('o', '2026-10-05');
    const aug = row('a', '2026-08-05');
    send(fall, [oct, aug]);
    const onOctober = jest.fn();
    const stopOctober = cache.subscribe(OWN_SPACE, october, onOctober);
    expect(watch).toHaveBeenCalledTimes(1);
    const first = cache.peek(OWN_SPACE, october);
    expect(first).toEqual([oct]);
    // A change in August only: October's list is the same one, and its watchers aren't told.
    send(fall, [oct, { ...aug, amountCents: -200 }]);
    expect(cache.peek(OWN_SPACE, october)).toBe(first);
    expect(onOctober).not.toHaveBeenCalled();
    const oct2 = { ...oct, categoryId: 'groceries' };
    send(fall, [oct2, aug]);
    expect(cache.peek(OWN_SPACE, october)).toEqual([oct2]);
    expect(onOctober).toHaveBeenCalledTimes(1);
    // The wider range stays while October is served from it.
    stopFall();
    jest.advanceTimersByTime(5000);
    expect(live.size).toBe(1);
    stopOctober();
    jest.advanceTimersByTime(1000);
    jest.advanceTimersByTime(1000);
    expect(live.size).toBe(0);
  });

  it('keeps spaces apart', () => {
    const { watch } = fakeWatch();
    const cache = new TransactionCache(watch, 1000);
    cache.subscribe(OWN_SPACE, fall, jest.fn());
    cache.subscribe('shared-business', october, jest.fn());
    expect(watch).toHaveBeenCalledTimes(2);
  });

  it('shares a result worked out from the same rows and inputs, and works it out again when one changes', () => {
    const cache = new TransactionCache(fakeWatch().watch, 1000);
    const rows = [row('t1', '2026-10-05')];
    const compute = jest.fn(() => ({ total: 1 }));
    const deps = [1, 'x'];
    const first = cache.shared(rows, 'overview', deps, compute);
    expect(cache.shared(rows, 'overview', [1, 'x'], compute)).toBe(first);
    expect(compute).toHaveBeenCalledTimes(1);
    cache.shared(rows, 'overview', [2, 'x'], compute);
    cache.shared([...rows], 'overview', [2, 'x'], compute);
    expect(compute).toHaveBeenCalledTimes(3);
  });

  it('stops every listener when disposed, and starts afresh after', () => {
    const { watch, live } = fakeWatch();
    const cache = new TransactionCache(watch, 1000);
    const stop = cache.subscribe(OWN_SPACE, october, jest.fn());
    cache.dispose();
    expect(live.size).toBe(0);
    stop();
    cache.subscribe(OWN_SPACE, october, jest.fn());
    expect(live.size).toBe(1);
  });
});

describe('SharedWatch', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('starts one listener for every watcher, and stops it a while after the last', () => {
    let send: (v: number) => void = () => undefined;
    const stop = jest.fn();
    const start = jest.fn((cb: (v: number) => void) => {
      send = cb;
      return stop;
    });
    const shared = new SharedWatch(start, 1000);
    const a = jest.fn();
    const stopA = shared.subscribe(a);
    const stopB = shared.subscribe(jest.fn());
    expect(start).toHaveBeenCalledTimes(1);
    expect(shared.peek()).toBeNull();
    send(3);
    expect(shared.peek()).toBe(3);
    expect(a).toHaveBeenCalledTimes(1);
    stopA();
    stopB();
    jest.advanceTimersByTime(999);
    expect(stop).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(shared.peek()).toBeNull();
  });
});
