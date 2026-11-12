import { ruleId } from '@/lib/business';
import type { Rule, RuleSide } from '@/lib/types';

import type { FinanceStore } from './store';

/**
 * Takes back a rule the transaction editor learned: the rule it replaced comes back (or it's deleted, if there was
 * none), and the rows it re-filed go back to the categories they had.
 */
export async function undoRule(
  store: FinanceStore,
  pattern: string,
  side: RuleSide,
  replaced: Rule | undefined,
  refiled: { id: string; categoryId: string | null }[],
  /** The business whose money the rule was learned from (shared businesses: it's kept in its space). */
  businessId?: string | null
) {
  if (replaced) await store.saveRule(replaced.pattern, replaced.categoryId, side, businessId);
  else await store.deleteRule(ruleId(pattern, side), businessId);
  const byCategory = new Map<string | null, string[]>();
  for (const t of refiled) byCategory.set(t.categoryId, [...(byCategory.get(t.categoryId) ?? []), t.id]);
  for (const [categoryId, ids] of byCategory) await store.recategorize(ids, categoryId);
}
