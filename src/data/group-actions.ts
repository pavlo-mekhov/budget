import type { GroupDocs, GroupKind } from '@/lib/groups';

import type { GroupStore, GroupWrite } from './group-store';
import type { Done } from './project-actions';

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
