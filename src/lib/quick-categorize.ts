import { categorize, normalizePattern, rulePatternFor } from './categorize';
import type { Category, Rule, Transaction } from './types';

/**
 * Categorizing a backlog one row at a time (the Transactions screen's quick flow): what to offer first for a row,
 * the categories a typed filter leaves, and which row comes next.
 */

/** How many suggestions show above the full list. */
export const MAX_SUGGESTIONS = 4;

/**
 * The categories to offer first for a row, best first: the one a rule or the built-in keywords pick (a rule
 * learned since the import may now match), then the ones the user filed this merchant's other rows under, most
 * used first. A merchant is what a rule would be learned for (rulePatternFor), so e-Transfers go by the other
 * person's name, not by the bank's wording they all share. Only `allowed` categories (the ones the row's owner can use) are offered.
 */
export function suggestCategories(
  row: Pick<Transaction, 'id' | 'description' | 'amountCents'>,
  allowed: Pick<Category, 'id'>[],
  rules: Rule[],
  history: Pick<Transaction, 'id' | 'description' | 'categoryId'>[],
  ownNames: string[] = []
): string[] {
  const ids = new Set(allowed.map((c) => c.id));
  const out: string[] = [];
  const guess = categorize(row.description, row.amountCents, rules, ids, ownNames).categoryId;
  if (guess) out.push(guess);
  const merchant = rulePatternFor(row.description);
  if (merchant) {
    const counts = new Map<string, number>();
    for (const t of history) {
      if (t.id === row.id || !t.categoryId || !ids.has(t.categoryId) || rulePatternFor(t.description) !== merchant) continue;
      counts.set(t.categoryId, (counts.get(t.categoryId) ?? 0) + 1);
    }
    for (const [id] of [...counts].sort((a, b) => b[1] - a[1])) if (!out.includes(id)) out.push(id);
  }
  return out.slice(0, MAX_SUGGESTIONS);
}

/** The categories whose name has every typed word in it (any order, any case, accents ignored). */
export function filterCategories<C extends Pick<Category, 'name'>>(categories: C[], query: string): C[] {
  const words = normalizePattern(query).split(' ').filter(Boolean);
  if (!words.length) return categories;
  return categories.filter((c) => {
    const name = normalizePattern(c.name);
    return words.every((w) => name.includes(w));
  });
}

/**
 * The row to show: the first of `order`, from `from` on, that still needs a category and wasn't filed or skipped
 * here; then any left before `from`, so skipping past the end comes back round. Null when none is left.
 */
export function nextRow(order: string[], from: number, waiting: ReadonlySet<string>, handled: ReadonlySet<string>): string | null {
  const open = (id: string) => waiting.has(id) && !handled.has(id);
  for (let i = Math.max(0, from); i < order.length; i++) if (open(order[i])) return order[i];
  for (let i = 0; i < Math.min(from, order.length); i++) if (open(order[i])) return order[i];
  return null;
}
