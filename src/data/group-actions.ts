import { missingSharedCategories, type RowFiling } from '@/lib/group-money';
import type { GroupDocs, GroupKind } from '@/lib/groups';
import type { Category, Transaction } from '@/lib/types';

import type { GroupStore, GroupWrite } from './group-store';
import type { Done } from './project-actions';
import type { FinanceStore, TransactionPatch } from './store';

/** A bank row of the user's, and how it's to be filed now. */
export interface RowChange {
  row: Transaction;
  filing: RowFiling;
}

const patchOf = (f: RowFiling): TransactionPatch => ({ categoryId: f.categoryId, businessId: f.businessId, splits: f.splits ?? [], noOtherSide: f.noOtherSide });
const filingOf = (t: Transaction): RowFiling => ({ categoryId: t.categoryId ?? null, businessId: t.businessId ?? null, splits: t.splits?.length ? t.splits : null, noOtherSide: !!t.noOtherSide });

/**
 * Writes a group's documents (or deletes them) and files the user's bank rows to match, as one action: the rows
 * first, so a refused one (another person's money, say) changes nothing in the group. The shared categories are added
 * the first time a filing names one. Undo puts the documents back, then the rows as they were.
 */
export async function withRows(
  finance: FinanceStore,
  ownCategories: Pick<Category, 'id' | 'order'>[],
  changes: RowChange[],
  write: () => Promise<Done>
): Promise<Done> {
  if (changes.length) {
    for (const c of missingSharedCategories(ownCategories)) await finance.saveCategory(c);
    await finance.updateTransactions(changes.map(({ row, filing }) => ({ id: row.id, patch: patchOf(filing) })));
  }
  const done = await write();
  return {
    message: done.message,
    undo: async () => {
      await done.undo();
      if (changes.length) await finance.updateTransactions(changes.map(({ row }) => ({ id: row.id, patch: patchOf(filingOf(row)) })));
    },
  };
}

/** Files the user's rows anew, with nothing in a group to write: their links' group deleted, say. No Undo. */
export async function refileRows(finance: FinanceStore, changes: RowChange[]): Promise<void> {
  if (changes.length) await finance.updateTransactions(changes.map(({ row, filing }) => ({ id: row.id, patch: patchOf(filing) })));
}

/**
 * Puts documents in a group (new or changed), as one write, and says how to take it back: a new one is deleted
 * again, a changed one put back as it was (`before`, by ID).
 */
export async function putGroupDocs<K extends GroupKind>(
  store: GroupStore,
  groupId: string,
  kind: K,
  docs: GroupDocs[K][],
  before: GroupDocs[K][],
  message: string
): Promise<Done> {
  await store.writeGroupDocs(
    groupId,
    docs.map((put) => ({ kind, put }) as GroupWrite)
  );
  const was = new Map(before.map((d) => [d.id, d]));
  return {
    message,
    undo: () =>
      store.writeGroupDocs(
        groupId,
        docs.map((d) => (was.has(d.id) ? ({ kind, put: was.get(d.id)! } as GroupWrite) : ({ kind, delete: d.id } as GroupWrite)))
      ),
  };
}

/** Deletes documents from a group; Undo puts them back whole. */
export async function deleteGroupDocs<K extends GroupKind>(store: GroupStore, groupId: string, kind: K, docs: GroupDocs[K][], message: string): Promise<Done> {
  await store.writeGroupDocs(
    groupId,
    docs.map((d) => ({ kind, delete: d.id }) as GroupWrite)
  );
  return {
    message,
    undo: () =>
      store.writeGroupDocs(
        groupId,
        docs.map((put) => ({ kind, put }) as GroupWrite)
      ),
  };
}
