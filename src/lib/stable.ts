/**
 * Structural sharing for data that arrives whole on every change (a Firestore snapshot builds every object anew).
 * Screens memoize on what they read (profile.businesses, an account), so a part that didn't change should keep
 * the object it had: then a change to one setting doesn't recompute everything built from the others.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Whether two JSON-like values hold the same data. Anything else (a Date, a Map) is only equal to itself. */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameData(v, b[i]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    // A field set to undefined counts as missing, as Firestore stores neither.
    const defined = (o: Record<string, unknown>, ks: string[]) => ks.filter((k) => o[k] !== undefined);
    const ak = defined(a, keys);
    const bk = defined(b, Object.keys(b));
    return ak.length === bk.length && ak.every((k) => sameData(a[k], b[k]));
  }
  return false;
}

/**
 * `next`, with every part that holds the same data as in `prev` replaced by prev's object, and prev itself when
 * nothing changed. Array items with a string `id` are matched by it (a list can be reordered or have one added);
 * other items by position. A Map's values are matched by key, and prev kept when every one is (a watch that answers
 * each space's list, by space, builds a new Map on every change, even when only another value changed).
 */
export function reuse<T>(prev: T | null | undefined, next: T): T {
  if (prev === null || prev === undefined) return next;
  if (sameData(prev, next)) return prev;
  if (prev instanceof Map && next instanceof Map) {
    const out = new Map([...next].map(([k, v]) => [k, reuse(prev.get(k), v)]));
    return (out.size === prev.size && [...out].every(([k, v]) => prev.has(k) && prev.get(k) === v) ? prev : out) as T;
  }
  if (Array.isArray(prev) && Array.isArray(next)) {
    const byId = new Map<unknown, unknown>();
    for (const item of prev) if (isPlainObject(item) && typeof item.id === 'string') byId.set(item.id, item);
    return next.map((item, i) => {
      const id = isPlainObject(item) && typeof item.id === 'string' ? item.id : undefined;
      return reuse(id !== undefined ? byId.get(id) : prev[i], item);
    }) as T;
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    return Object.fromEntries(Object.entries(next).map(([k, v]) => [k, reuse(prev[k], v)])) as T;
  }
  return next;
}
