import type { DateRange, Transaction } from '@/lib/types';

import type { Unsubscribe } from './store';

/**
 * Whose transactions a range is in. Today there's one set, the user's own; a business shared between people will
 * be another, with its own transactions, so everything here is kept per space.
 */
export type SpaceId = string;
export const OWN_SPACE: SpaceId = 'own';

/** Starts watching a space's transactions in a range (FinanceStore.watchTransactions, for the own space). */
export type WatchRange = (space: SpaceId, range: DateRange, cb: (rows: Transaction[]) => void) => Unsubscribe;

/** How long a range nobody watches stays loaded: switching tabs or months and back finds it there. */
const LINGER_MS = 30_000;

interface Entry {
  key: string;
  space: SpaceId;
  range: DateRange;
  /** Null until the first snapshot. */
  rows: Transaction[] | null;
  /** Hooks watching it, and ranges served from it. */
  listeners: Set<() => void>;
  refs: number;
  /** Its own listener, or, when served from a wider range, letting go of that one. */
  stop: Unsubscribe;
  /** The wider range it's served from, if any. */
  parent: Entry | null;
  linger: ReturnType<typeof setTimeout> | null;
}

const keyOf = (space: SpaceId, { from, to }: DateRange) => `${space}\n${from}\n${to}`;

/** Whether two lists hold the same rows, in the same order. */
function sameRows(a: Transaction[], b: Transaction[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

/**
 * Every screen's transactions, from one shared set of listeners. Before this, each hook opened its own listener
 * and turned each snapshot into rows itself, so one categorized row redid the work once per mounted hook (twice
 * over for Overview and Budget, which load the same months).
 *
 * - One listener per space and range, however many screens watch it; dropped LINGER_MS after the last one stops.
 * - A range inside one already loaded (a month inside Overview's four, say) is served from it by filtering, with no
 *   listener of its own.
 * - The rows keep their objects across snapshots (the store keeps unchanged rows as they were), and a filtered
 *   range keeps its list when none of its rows changed, so screens' memos hold.
 * - `shared` keeps results worked out from a list of rows (a month's overview) with the list, so a second screen
 *   asking for the same, from the same inputs, gets it without working it out again.
 */
export class TransactionCache {
  private entries = new Map<string, Entry>();
  private results = new WeakMap<object, Map<string, { deps: readonly unknown[]; value: unknown }>>();

  constructor(
    private readonly watch: WatchRange,
    private readonly lingerMs: number = LINGER_MS
  ) {}

  /** The range's rows as loaded so far, newest first; null until they are. The same list until they change. */
  peek(space: SpaceId, range: DateRange): Transaction[] | null {
    return this.entries.get(keyOf(space, range))?.rows ?? null;
  }

  /** Watches the range; `onChange` runs when its rows change (read them with peek). */
  subscribe(space: SpaceId, range: DateRange, onChange: () => void): Unsubscribe {
    const entry = this.acquire(space, range);
    entry.listeners.add(onChange);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      entry.listeners.delete(onChange);
      this.release(entry);
    };
  }

  /**
   * `compute()`, or what it gave last time for these rows under this slot if every one of `deps` is the same
   * (Object.is). Kept with the rows (a WeakMap), so it goes when they do.
   */
  shared<T>(rows: Transaction[], slot: string, deps: readonly unknown[], compute: () => T): T {
    let slots = this.results.get(rows);
    if (!slots) {
      slots = new Map();
      this.results.set(rows, slots);
    }
    const hit = slots.get(slot);
    if (hit && hit.deps.length === deps.length && hit.deps.every((d, i) => Object.is(d, deps[i]))) return hit.value as T;
    const value = compute();
    slots.set(slot, { deps, value });
    return value;
  }

  /** Stops every listener: the store it watches is gone (signed out). Watching again starts afresh. */
  dispose() {
    for (const entry of this.entries.values()) {
      if (entry.linger) clearTimeout(entry.linger);
      if (!entry.parent) entry.stop();
    }
    this.entries.clear();
    this.results = new WeakMap();
  }

  private acquire(space: SpaceId, range: DateRange): Entry {
    const key = keyOf(space, range);
    const existing = this.entries.get(key);
    if (existing) {
      existing.refs++;
      if (existing.linger) {
        clearTimeout(existing.linger);
        existing.linger = null;
      }
      return existing;
    }
    const entry: Entry = { key, space, range, rows: null, listeners: new Set(), refs: 1, stop: () => undefined, parent: null, linger: null };
    this.entries.set(key, entry);
    const parent = this.covering(space, range);
    if (parent) {
      parent.refs++;
      if (parent.linger) {
        clearTimeout(parent.linger);
        parent.linger = null;
      }
      entry.parent = parent;
      const update = () => {
        if (!parent.rows) return;
        const rows = parent.rows.filter((t) => t.date >= range.from && t.date <= range.to);
        if (entry.rows && sameRows(entry.rows, rows)) return;
        entry.rows = rows;
        entry.listeners.forEach((l) => l());
      };
      parent.listeners.add(update);
      update();
      entry.stop = () => {
        parent.listeners.delete(update);
        this.release(parent);
      };
    } else {
      entry.stop = this.watch(space, range, (rows) => {
        entry.rows = rows;
        entry.listeners.forEach((l) => l());
      });
    }
    return entry;
  }

  private release(entry: Entry) {
    entry.refs--;
    if (entry.refs > 0 || entry.linger || this.entries.get(entry.key) !== entry) return;
    entry.linger = setTimeout(() => {
      entry.linger = null;
      if (entry.refs > 0) return;
      this.entries.delete(entry.key);
      entry.stop();
    }, this.lingerMs);
  }

  /** The narrowest range with a listener of its own that holds all of `range`, if any. */
  private covering(space: SpaceId, range: DateRange): Entry | null {
    let best: Entry | null = null;
    for (const e of this.entries.values()) {
      if (e.parent || e.space !== space || e.range.from > range.from || e.range.to < range.to || e.key === keyOf(space, range)) continue;
      if (!best || e.range.from > best.range.from || (e.range.from === best.range.from && e.range.to < best.range.to)) best = e;
    }
    return best;
  }
}

/**
 * One value from the store that several screens watch (the synced invoices), with one listener between them,
 * dropped LINGER_MS after the last one stops.
 */
export class SharedWatch<T> {
  private value: T | null = null;
  private listeners = new Set<() => void>();
  private stop: Unsubscribe | null = null;
  private linger: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly start: (cb: (value: T) => void) => Unsubscribe,
    private readonly lingerMs: number = LINGER_MS
  ) {}

  /** The value so far; null until it's loaded. */
  peek(): T | null {
    return this.value;
  }

  subscribe(onChange: () => void): Unsubscribe {
    this.listeners.add(onChange);
    if (this.linger) {
      clearTimeout(this.linger);
      this.linger = null;
    }
    this.stop ??= this.start((value) => {
      this.value = value;
      this.listeners.forEach((l) => l());
    });
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.listeners.delete(onChange);
      if (this.listeners.size || this.linger) return;
      this.linger = setTimeout(() => {
        this.linger = null;
        if (this.listeners.size) return;
        this.stop?.();
        this.stop = null;
        this.value = null;
      }, this.lingerMs);
    };
  }

  /** Stops the listener: the store it watches is gone. Watching again starts afresh. */
  dispose() {
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    this.stop?.();
    this.stop = null;
    this.value = null;
  }
}
