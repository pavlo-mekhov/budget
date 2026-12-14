/**
 * Taking back a change a connected app made (connector-changes.ts), from Settings, Connected apps. Pure: given the
 * logged change and the rows it touched as they are now, it decides which writes put them back as they were, or why
 * it can't. The app's data layer (src/data/connector-changes.ts) reads the rows, runs the writes through the app's
 * own store, and marks the change undone.
 *
 * A change is taken back whole or not at all: if any of its rows was changed since, nothing is written, and the
 * person is told why. It never overwrites what the person (or another app) did since.
 */
import { EDITABLE_FIELDS, type ConnectorChange, type EditableField, type EditableFields, type RowChange } from './connector-changes';
import { freedSide } from './transfers';
import type { Category, Transaction } from './types';

/** One write that takes back part of a change, in the order they're to run. */
export type UndoWrite =
  /** Delete a row the app added. `row`: as it is now (the store's delete frees a linked transfer's other side). */
  | { kind: 'delete'; row: Transaction }
  /** Put fields the app changed back as they were. */
  | { kind: 'update'; id: string; patch: EditableFields }
  /**
   * Write a row the app deleted back whole, and link its transfer's other side back to it where that's still free.
   * Where it isn't (gone, or linked elsewhere since), the row comes back freed, as unlinking frees a side.
   */
  | { kind: 'restore'; row: Transaction; relink?: { id: string; patch: Partial<Transaction> } };

export type UndoPlan = { ok: true; writes: UndoWrite[] } | { ok: false; reason: string };

/**
 * Where the person can take a change back now: the spaces they may change ('personal', and each business they own or
 * keep the books of), and the accounts they can see. A row in a space not among them may be there unread, and a
 * deleted row put back on an account that's gone (or a business's put back where its account isn't) would be a row
 * nothing shows or deletes.
 */
export interface UndoScope {
  spaces: { has(space: string): boolean };
  accounts: { has(accountId: string): boolean };
}

/** The rows to read before deciding: every row the change touched, and the other sides a deleted one was linked to. */
export function rowsToRead(change: Pick<ConnectorChange, 'changes'>): string[] {
  const ids = change.changes.flatMap((c) => (c.kind === 'delete' ? [c.id, c.relink?.id, c.before.transferId] : [c.id]));
  return [...new Set(ids.filter((id): id is string => !!id))];
}

/** What a missing field reads as: no category, no notes. */
const BLANK: Partial<Record<EditableField | 'accountId', unknown>> = { categoryId: null, notes: '' };

const value = (row: Partial<Transaction>, field: EditableField | 'accountId') => row[field] ?? BLANK[field] ?? null;

const same = (a: Partial<Transaction>, b: Partial<Transaction>, field: EditableField | 'accountId') => value(a, field) === value(b, field);

/** How a row is named in a reason: its description, as the person last saw it. */
const named = (row: Partial<Transaction> | undefined) => {
  const d = row?.description?.trim();
  return d ? `“${d.length > 40 ? `${d.slice(0, 39)}…` : d}”` : 'A transaction';
};

/**
 * Decides how to take `change` back, from `current`: the rows it touched as they are now (rowsToRead's IDs; a row
 * that isn't there is gone). Rows are taken back last first, each against the state the ones before it leave, so a
 * change that deleted both sides of a transfer puts both back, linked. `categories`: the transfer categories, for a
 * deleted row that comes back freed (freedSide). `scope`: where the person can take it back now (UndoScope).
 */
export function planUndo(
  change: Pick<ConnectorChange, 'changes' | 'undoneAt'>,
  current: Iterable<Transaction> | Map<string, Transaction>,
  categories: Pick<Category, 'id' | 'group'>[],
  scope: UndoScope
): UndoPlan {
  if (change.undoneAt != null) return { ok: false, reason: 'It was undone already.' };
  if (!change.changes.length) return { ok: false, reason: 'There’s nothing to undo in it.' };
  const rows = current instanceof Map ? new Map(current) : new Map([...current].map((t) => [t.id, t]));
  const writes: UndoWrite[] = [];
  for (const c of [...change.changes].reverse()) {
    const step = undoRow(c, rows, categories, scope);
    if ('reason' in step) return { ok: false, reason: step.reason };
    if (step.write) writes.push(step.write);
  }
  return { ok: true, writes };
}

/** One row's part, and what it leaves in `rows` for the rows taken back after it. */
function undoRow(c: RowChange, rows: Map<string, Transaction>, categories: Pick<Category, 'id' | 'group'>[], scope: UndoScope): { write: UndoWrite | null } | { reason: string } {
  const now = rows.get(c.id);
  // Not read there doesn't mean gone (an added row isn't "deleted already"), and nothing may be written back there.
  if (!scope.spaces.has(c.space)) {
    return { reason: `${named(now ?? (c.kind === 'delete' ? c.before : c.after))} is in a business you can’t change any more.` };
  }
  switch (c.kind) {
    case 'add': {
      // Gone already: nothing to take back.
      if (!now) return { write: null };
      const changed = [...EDITABLE_FIELDS, 'accountId' as const].some((f) => !same(now, c.after, f));
      if (changed) return { reason: `${named(now)} was changed since: delete it yourself if you still want it gone.` };
      // Deleting it would delete the receipt attached since, which nothing could bring back.
      if (now.receiptId && now.receiptId !== c.after.receiptId) {
        return { reason: `${named(now)} has a receipt attached since: delete it yourself if you still want it gone.` };
      }
      rows.delete(c.id);
      // Its other side, if it was linked since, is freed by the delete.
      if (now.transferId) {
        const other = rows.get(now.transferId);
        if (other?.transferId === now.id) rows.set(other.id, { ...other, transferId: null });
      }
      return { write: { kind: 'delete', row: now } };
    }
    case 'update': {
      if (!now) return { reason: `${named(c.after)} was deleted since, so there’s nothing to put back.` };
      const fields = (Object.keys(c.after) as EditableField[]).filter((f) => EDITABLE_FIELDS.includes(f));
      if (!fields.length) return { write: null };
      if (fields.some((f) => !same(now, c.after, f))) return { reason: `${named(now)} was changed since, so putting it back would undo that too.` };
      // As the connector's own checks (editProblem), which held when it wrote: a split row's category and amount are
      // its parts', and a linked transfer's category, date and amount go with its other side's.
      if (now.splits?.length && fields.some((f) => f === 'categoryId' || f === 'amountCents')) {
        return { reason: `${named(now)} was split in parts since: change it with its parts, in the app.` };
      }
      if (now.transferId && fields.some((f) => f === 'categoryId' || f === 'date' || f === 'amountCents')) {
        return { reason: `${named(now)} was linked as a transfer since: unlink it first if you still want it put back.` };
      }
      const patch: EditableFields = {};
      for (const f of fields) {
        const was = c.before[f] ?? BLANK[f];
        // A field the log has no "before" for (and no blank for) is left as it is.
        if (was !== undefined) (patch as Record<string, unknown>)[f] = was;
      }
      if (!Object.keys(patch).length) return { write: null };
      rows.set(c.id, { ...now, ...patch });
      return { write: { kind: 'update', id: c.id, patch } };
    }
    case 'delete': {
      if (now) return { reason: `${named(now)} is back already.` };
      // Its account was deleted since, with its rows: put back, it would be on no account, where nothing shows it.
      if (!scope.accounts.has(c.before.accountId)) return { reason: `${named(c.before)}’s account was deleted since, so there’s nowhere to put it back.` };
      const other = c.relink ? rows.get(c.relink.id) : undefined;
      // Linked back only to a side that's still free (or already linked to this row): one linked elsewhere since keeps that link.
      const relink = c.relink && other && (other.transferId == null || other.transferId === c.id) ? c.relink : undefined;
      // Its link stays only with a side that links back to it: relinked here, or (none freed by the delete) still
      // linked to it. A side freed by the delete and not linked back, or read linked elsewhere, would leave this row
      // linked to nothing: counted as an internal transfer for good, and never suggested again. So it comes back freed.
      // One not read at all, with nothing freed, stays as it was: it may be in money the person can't read (a
      // business owner's own side), where it still links back.
      const partner = c.before.transferId ? rows.get(c.before.transferId) : undefined;
      const dangling = !!c.before.transferId && !relink && (c.relink ? true : !!partner && partner.transferId !== c.id);
      const row: Transaction = dangling ? { ...c.before, ...freedSide(c.before, categories) } : c.before;
      rows.set(c.id, row);
      if (relink && other) rows.set(other.id, { ...other, ...relink.patch } as Transaction);
      return { write: { kind: 'restore', row, ...(relink ? { relink } : {}) } };
    }
  }
}

/** The rows to read back once an undo's writes are through: each row they wrote, and each other side relinked. */
export function rowsWritten(writes: UndoWrite[]): string[] {
  const ids = writes.flatMap((w) => (w.kind === 'update' ? [w.id] : w.kind === 'restore' && w.relink ? [w.row.id, w.relink.id] : [w.row.id]));
  return [...new Set(ids)];
}

/**
 * Whether the server has an undo's writes, from the rows they wrote as read back from it (rowsWritten). Each is a
 * background write (store.ts), which the server may turn down after it shows here: a change is marked undone only
 * once this says they all stayed.
 */
export function undoLanded(writes: UndoWrite[], current: Iterable<Transaction>): boolean {
  const rows = new Map([...current].map((t) => [t.id, t]));
  return writes.every((w) => {
    if (w.kind === 'delete') return !rows.has(w.row.id);
    if (w.kind === 'update') {
      const now = rows.get(w.id);
      return !!now && (Object.keys(w.patch) as EditableField[]).every((f) => same(now, w.patch, f));
    }
    const now = rows.get(w.row.id);
    if (!now || (now.transferId ?? null) !== (w.row.transferId ?? null)) return false;
    return !w.relink || rows.get(w.relink.id)?.transferId === w.row.id;
  });
}
