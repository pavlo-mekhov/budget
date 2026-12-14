/**
 * The log of what connected apps (Claude and other AI apps, through the connector: README, "Connector") changed in
 * the person's money, so each change can be seen and taken back in Settings. One document per tool call, in the
 * top-level connectorChanges collection: the connector writes it with admin access once the change is stored, and
 * the person's app reads it and marks it undone (firestore.rules). It's kept 90 days, then the connector's hourly
 * cleanup deletes it.
 *
 * Pure: shared by the connector (connector/src/mcp/writes.ts), which writes it, and the app, which reads it and
 * undoes it (connector-undo.ts).
 */
import type { Transaction } from './types';

/** A row's space: 'personal' (users/{uid}) or a business's ID (businesses/{id}), as space-store's SpaceKey. */
export type ChangeSpace = string;

/** The fields a connected app may change on an existing row (update_transaction and categorize_transactions). */
export const EDITABLE_FIELDS = ['description', 'notes', 'categoryId', 'date', 'amountCents'] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
export type EditableFields = Partial<Pick<Transaction, EditableField>>;

/** Amount and date only on rows added by hand (the app's or a connected app's): a bank's rows keep what the bank said. */
export const BANK_FIELDS: readonly EditableField[] = ['date', 'amountCents'];

export type RowChange =
  /** A row the app added. `after`: the row as written. */
  | { kind: 'add'; space: ChangeSpace; id: string; after: Transaction }
  /** Fields changed on a row: what they were, and what the app set them to (only the fields it wrote). */
  | { kind: 'update'; space: ChangeSpace; id: string; before: EditableFields; after: EditableFields }
  /**
   * A row the app deleted, whole as it was. `relink`: the other side of the transfer it was linked to, freed by the
   * delete, and how to link it back (as the app's own Undo does: transfer-actions deleteTransaction).
   */
  | { kind: 'delete'; space: ChangeSpace; id: string; before: Transaction; relink?: { id: string; patch: Partial<Transaction> } };

export type ChangeTool = 'add_transaction' | 'update_transaction' | 'categorize_transactions' | 'delete_transaction';

/** connectorChanges/{id}. */
export interface ConnectorChange {
  id: string;
  uid: string;
  /** The connection that made it (connectorGrants/{id}), and what it called itself then. */
  grantId: string;
  clientName: string;
  clientHost: string | null;
  tool: ChangeTool;
  /** One line for Settings: "Filed 3 transactions as Groceries". */
  summary: string;
  changes: RowChange[];
  createdAt: number;
  /** When the cleanup deletes it. */
  expiresAt: number;
  /** When the person took it back in Settings; null while it stands. */
  undoneAt: number | null;
}

/** How long a change is listed, and can be taken back. */
export const CHANGE_KEEP_MS = 90 * 24 * 60 * 60_000;
/** The most rows one tool call may change: one log document holds them all, well inside Firestore's 1 MiB. */
export const MAX_ROWS_PER_CHANGE = 100;
