/**
 * What connected apps changed in the person's money (connectorChanges, lib/connector-changes.ts), listed in
 * Settings, Connected apps, and taking one back. The connector writes the log; the app only reads its own documents
 * and marks one undone (firestore.rules: undoneAt, from null to a time, is all it may change).
 */
import { collection, doc, limit, onSnapshot, orderBy, query, updateDoc, waitForPendingWrites, where, type Unsubscribe } from 'firebase/firestore';

import type { ConnectorChange } from '@/lib/connector-changes';
import { planUndo, rowsToRead, rowsWritten, undoLanded, type UndoScope } from '@/lib/connector-undo';
import type { Category, Transaction } from '@/lib/types';

import { getFirebase } from './firebase';
import type { FinanceStore } from './store';
import { deleteTransaction } from './transfer-actions';

/** How many are listed: the latest. */
export const CHANGES_LISTED = 50;

const COLLECTION = 'connectorChanges';
/** The code of an undo whose rows were taken back, but whose log document couldn't be marked undone. */
const NOT_MARKED = 'connector-change/not-marked';

/** A log document as the app can use it, or null for one it can't make sense of (left out). */
function parseChange(id: string, data: Record<string, unknown>): ConnectorChange | null {
  if (typeof data.uid !== 'string' || typeof data.createdAt !== 'number' || !Array.isArray(data.changes)) return null;
  return {
    id,
    uid: data.uid,
    grantId: typeof data.grantId === 'string' ? data.grantId : '',
    clientName: typeof data.clientName === 'string' && data.clientName ? data.clientName : 'A connected app',
    clientHost: typeof data.clientHost === 'string' ? data.clientHost : null,
    tool: data.tool as ConnectorChange['tool'],
    summary: typeof data.summary === 'string' ? data.summary : '',
    changes: data.changes as ConnectorChange['changes'],
    createdAt: data.createdAt,
    expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : 0,
    undoneAt: typeof data.undoneAt === 'number' ? data.undoneAt : null,
  };
}

/**
 * The person's latest changes made by connected apps, newest first. `cb` runs on every change to them; `onError`
 * once if watching fails (with what to tell the person).
 */
export function watchConnectorChanges(uid: string, cb: (changes: ConnectorChange[]) => void, onError: (message: string) => void): Unsubscribe {
  const { db } = getFirebase();
  return onSnapshot(
    query(collection(db, COLLECTION), where('uid', '==', uid), orderBy('createdAt', 'desc'), limit(CHANGES_LISTED)),
    (s) => cb(s.docs.flatMap((d) => parseChange(d.id, d.data()) ?? [])),
    (e) => {
      console.error('Watching connected apps’ changes failed', e);
      onError('Couldn’t load what connected apps changed. Check your connection and reload.');
    }
  );
}

/**
 * Takes a change back through the app's own store, as the app's own edits and their Undo do: a row the app added is
 * deleted (freeing a linked transfer's other side), fields it changed are written back, and a row it deleted is
 * written back whole, its transfer relinked where the other side is still free. Then the change is marked undone.
 *
 * Reads the rows from the server first, so it needs a connection. Rejects with the reason, writing nothing, when
 * any row was changed since, or is where the person can't take it back now (`scope`: planUndo). The store's writes resolve once shown here, and the server may still turn
 * them down (store.ts), so the change is marked undone only once the server has them all: it waits for them
 * (offline, until the connection is back) and reads the rows back. One it turned down was rolled back here, and the
 * change stays as it was, to be undone again.
 */
export async function undoConnectorChange(store: FinanceStore, categories: Category[], scope: UndoScope, change: ConnectorChange): Promise<void> {
  let rows: Transaction[];
  try {
    rows = await store.getTransactionsById(rowsToRead(change));
  } catch (e) {
    console.error('Reading the rows to undo failed', e);
    throw new Error('Undoing needs a connection. Check it and try again.');
  }
  const plan = planUndo(change, rows, categories, scope);
  if (!plan.ok) throw new Error(plan.reason);

  // In order (planUndo's: last row first). Updates next to each other go as one write, all or none of them.
  const { writes } = plan;
  for (let i = 0; i < writes.length; ) {
    const w = writes[i];
    if (w.kind === 'update') {
      const run: { id: string; patch: typeof w.patch }[] = [];
      while (i < writes.length && writes[i].kind === 'update') {
        const u = writes[i] as Extract<typeof w, { kind: 'update' }>;
        run.push({ id: u.id, patch: u.patch });
        i++;
      }
      if (run.length === 1) await store.updateTransaction(run[0].id, run[0].patch);
      else await store.updateTransactions(run);
      continue;
    }
    if (w.kind === 'delete') {
      // planUndo refuses a row with a receipt attached since: never delete one here.
      const done = await deleteTransaction(store, w.row, categories, async () => false);
      if (done === 'cancelled') throw new Error('It has a receipt attached since: delete it yourself if you still want it gone.');
    } else {
      await store.restoreTransaction(w.row, w.relink);
    }
    i++;
  }

  // Each write above is one batch, all or none of its rows (planUndo's for one change: one kind of row each).
  const db = getFirebase().db;
  let landed: boolean;
  try {
    await waitForPendingWrites(db);
    landed = undoLanded(writes, await store.getTransactionsById(rowsWritten(writes)));
  } catch (e) {
    console.error('Reading back an undo failed', e);
    throw new Error('Couldn’t check that it was taken back. Check your connection, then look at the transactions before trying again.');
  }
  if (!landed) throw new Error('The server didn’t keep it, so nothing was taken back. Reload and try again.');

  try {
    await updateDoc(doc(db, COLLECTION, change.id), { undoneAt: Date.now() });
  } catch (e) {
    console.error('Marking a connected app’s change undone failed', e);
    throw Object.assign(new Error('It’s taken back, but the list couldn’t be updated to say so. Reload to see it.'), { code: NOT_MARKED });
  }
}

/** Whether an undo failed only at marking the change undone: the rows were taken back. */
export const isUndoneButNotMarked = (e: unknown) => (e as { code?: string })?.code === NOT_MARKED;
