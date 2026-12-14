/**
 * The tools that change the person's money: add a transaction, change one, file several, delete one (README,
 * "Connector"). Listed only when the connection was allowed to (budget.write; delete also needs budget.delete).
 *
 * Every change goes through the app's own store (src/data/merged-store.ts over firestore-store.ts), signed in as the
 * person, exactly as the app's screens write: the same routing between spaces, the same freeing of a deleted
 * transfer's other side, the same security rules, which also hold a connection to transactions and its scopes. Then
 * it's logged in connectorChanges (src/lib/connector-changes.ts), so the person sees it in Settings and can take it
 * back there.
 *
 * Narrower than the app on purpose: a bank's rows keep the bank's date and amount, a linked transfer or a row split in
 * parts is changed in the app, and a row with a receipt is deleted in the app (its receipt would go with it, for good).
 */
import { createHash, randomUUID } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/server';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';
import { waitForPendingWrites, type Firestore } from 'firebase/firestore';
import * as z from 'zod/v4';

import { createFirestoreRoot } from '@/data/firestore-store';
import { categoriesOfSpace, createMergedStore, mergeCategories, personSpaces, type MergedStore } from '@/data/merged-store';
import type { SpaceStore } from '@/data/space-store';
import { deleteTransaction } from '@/data/transfer-actions';
import { businessOf, categoryGroupsFor } from '@/lib/business';
import { BANK_FIELDS, CHANGE_KEEP_MS, MAX_ROWS_PER_CHANGE, type ChangeTool, type EditableFields, type RowChange } from '@/lib/connector-changes';
import { filingBusiness } from '@/lib/members';
import { MAX_DESCRIPTION_LENGTH, MAX_NOTES_LENGTH, type Account, type Category, type NewTransaction, type Transaction } from '@/lib/types';

import { PERSONAL } from '../data/reads';
import { categoryOf, DATE, dollars, loadWorld, problem, text, UNTRUSTED, type ToolContext, type World } from './world';

const UNDO = 'The person can see and undo every change in the app, under Settings, Connected apps.';

/** A tool call's refusal: said back to the agent as the tool's error, nothing written. */
class Refused extends Error {}

const CENTS_MAX = 100_000_000_00; // $100 million: past anything real, short of a typo's extra zeros running away

function centsOf(amount: number): number {
  const cents = Math.round(amount * 100);
  if (!Number.isFinite(cents) || Math.abs(cents) > CENTS_MAX) throw new Refused('That amount is out of range.');
  // `|| 0`: -0 would be stored as a double, which the rules refuse.
  return cents || 0;
}

function realDate(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Refused(`${date} isn't a real date.`);
  return date;
}

/**
 * The app's merged store, signed in as the person (db), for one tool call. Its writes resolve once applied locally
 * and reach the server in the background (store.ts), so `run` is followed by waiting for the server: a write it turns
 * down is reported (onRejected) and the call fails, rather than answering "done" for a change that didn't stay.
 */
async function withStore<T>(db: Firestore, uid: string, world: World, run: (store: MergedStore) => Promise<T>): Promise<T> {
  const rejected: string[] = [];
  const root = createFirestoreRoot(db, uid, { onRejected: (message) => rejected.push(message) }, db.app);
  // As FinanceProvider builds it: on layout 2 every business the person can open, with their role; in legacy mode none.
  const roles = new Map(world.legacyMode ? [] : world.businesses.map((b) => [b.id, b.role] as const));
  const accountsOf = (space: string) => world.accountsBySpace.get(space) ?? [];
  const spaces = new Map([...roles.keys()].map((id) => [id, fromServer(root.spaceFor(id), accountsOf(id))]));
  const store = createMergedStore(fromServer(root.personal, accountsOf(PERSONAL)), spaces, {
    layout: world.legacyMode ? 1 : 2,
    roles,
    moveAccount: root.sharing.moveAccount,
    across: root.across,
    viewer: uid,
  });
  const result = await run(store);
  await waitForPendingWrites(db);
  // A rejected background write is said by its .catch, a moment after the server answers.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (rejected.length) throw new Refused(`The change was refused and nothing was kept: ${rejected.join(' ')}`);
  return result;
}

/**
 * `store` with what the merged store routes a write by (an account's space, a row's) read from the server. In the app
 * its watches keep them; here none are open, and the SDK answers a one-off watch or getDoc from its cache, without an
 * error, once it thinks it's offline, and the session's cache is next to empty: a business's account would read as
 * no business's, and a row added to it would go to the person's own money. Its accounts are the world's, read from
 * the server (reads.ts); a row is looked up as getTransactionsById reads it, online (firestore-store getDocsOnline).
 */
function fromServer<S extends SpaceStore>(store: S, accounts: Account[]): S {
  const watchAccounts: SpaceStore['watchAccounts'] = (cb) => {
    cb(accounts);
    return () => undefined;
  };
  const getTransaction: SpaceStore['getTransaction'] = async (id) => (await store.getTransactionsById([id]))[0] ?? null;
  return { ...store, watchAccounts, getTransaction };
}

/** Logs a change (connectorChanges) with admin access: the person can't be made to see a change that isn't there. */
async function logChange(ctx: ToolContext, tool: ChangeTool, summary: string, changes: RowChange[]): Promise<string> {
  const id = randomUUID();
  const now = Date.now();
  await getAdminFirestore()
    .collection('connectorChanges')
    .doc(id)
    .set(
      JSON.parse(
        JSON.stringify({
          uid: ctx.uid,
          grantId: ctx.connection.grantId,
          clientName: ctx.connection.clientName,
          clientHost: ctx.connection.clientHost,
          tool,
          summary,
          changes,
          createdAt: now,
          expiresAt: now + CHANGE_KEEP_MS,
          undoneAt: null,
        })
      )
    );
  return id;
}

/** Whether the person may change money in this space: their own, or a business where they're owner or bookkeeper. */
function canWrite(world: World, space: string): boolean {
  if (space === PERSONAL) return true;
  const role = world.businesses.find((b) => b.id === space)?.role;
  return role === 'owner' || role === 'editor';
}

/** A row's space (where its account is) and whose money it is. */
function placeOf(world: World, row: Transaction) {
  const account = world.accountsById.get(row.accountId);
  const space = account?.space ?? PERSONAL;
  const owner = businessOf(row, world.accountsById, world.businesses) ?? PERSONAL;
  return { account, space, owner };
}

/**
 * The category `categoryId` as money of `owner` on `account` may be filed under, or null: one the app's picker offers
 * it, from the provider's categoriesOf(filingBusiness) in categoryGroupsFor(owner)'s groups. Never a business's on
 * personal money (the budget can't count it), a personal one on a business's (no T2125 line), or another person's.
 */
function filingCategory(world: World, owner: string, account: Pick<Account, 'businessId'> | undefined, categoryId: string): Category | null {
  const ownerId = owner === PERSONAL ? null : owner;
  const roleOf = (id: string) => world.businesses.find((b) => b.id === id)?.role ?? null;
  const filing = filingBusiness(ownerId, account, roleOf);
  const owned = new Set(world.businesses.filter((b) => b.role === 'owner').map((b) => b.id));
  const offered =
    !world.legacyMode && filing && world.categoriesBySpace.has(filing)
      ? categoriesOfSpace(world.categoriesBySpace, filing, !owned.has(filing))
      : mergeCategories(personSpaces(world.categoriesBySpace, null, owned));
  return offered.find((c) => c.id === categoryId && categoryGroupsFor(ownerId).includes(c.group)) ?? null;
}

/** Reads rows by ID from the server, as the app does before changing one; a missing one is refused. */
async function readRows(store: MergedStore, ids: string[]): Promise<Map<string, Transaction>> {
  const rows = await store.getTransactionsById(ids);
  const byId = new Map(rows.map((t) => [t.id, t]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) throw new Refused(`No transaction ${missing.join(', ')}. Find IDs with search_transactions.`);
  return byId;
}

/** Why `row` can't take `fields`, or null. */
function editProblem(world: World, row: Transaction, fields: EditableFields): string | null {
  const { account, space, owner } = placeOf(world, row);
  if (row.source === 'mirror') return `${row.id} is a business's copy of a member's own purchase: only they can change it.`;
  if (!canWrite(world, space)) return `${row.id} is in a business where the person can only look.`;
  if ('categoryId' in fields) {
    if (row.splits?.length) return `${row.id} is split in parts: change its parts' categories in the app.`;
    if (row.transferId) return `${row.id} is a linked transfer: unlink it in the app first.`;
    if (fields.categoryId !== null && fields.categoryId !== undefined) {
      const category = filingCategory(world, owner, account, fields.categoryId);
      if (!category) return `No category ${fields.categoryId} for ${owner === PERSONAL ? 'personal money' : 'that business'}: see list_categories.`;
      if (category.group === 'transfer') return 'Filing a row as a transfer is done by linking its two sides, in the app.';
    }
  }
  const bankFields = BANK_FIELDS.filter((f) => f in fields);
  if (bankFields.length && row.source !== 'manual') return `${row.id} came from the bank: its date and amount stay as the bank said.`;
  if (bankFields.length && row.transferId) return `${row.id} is a linked transfer: change its date or amount in the app.`;
  // Its parts add up to its amount (splitProblem), and carry no date of their own.
  if ('amountCents' in fields && row.splits?.length) return `${row.id} is split in parts: change its amount with its parts, in the app.`;
  return null;
}

const SCHEMA_NOTE = 'Amounts are in dollars; negative is money out.';

export function registerWriteTools(server: McpServer, ctx: ToolContext): void {
  if (!ctx.scopes.includes('budget.write')) return;
  const writes = { readOnlyHint: false, openWorldHint: false };

  /** Runs a write tool: its refusals become tool errors, as the read tools' are. */
  const guarded =
    <A>(fn: (args: A) => Promise<ReturnType<typeof text>>) =>
    async (args: A) => {
      try {
        return await fn(args);
      } catch (e) {
        if (e instanceof Refused) return problem(e.message);
        throw e;
      }
    };

  server.registerTool(
    'add_transaction',
    {
      title: 'Add a transaction',
      description:
        `Adds a transaction by hand to one of the person's accounts (as the app's + button does). ${SCHEMA_NOTE} Give a request_id you make up for this one transaction: sending the same one again (a retry) never adds it twice. ${UNDO}`,
      inputSchema: z.object({
        request_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, '8 to 64 letters, digits, _ or -').describe('Your own ID for this add, the same on a retry'),
        account_id: z.string().describe('From list_accounts'),
        date: DATE,
        amount: z.number().describe('Dollars; negative for money out'),
        description: z.string().min(1).max(MAX_DESCRIPTION_LENGTH),
        category_id: z.string().optional().describe('From list_categories for the account\'s space; leave out for uncategorized'),
        notes: z.string().max(MAX_NOTES_LENGTH).optional(),
      }),
      annotations: { ...writes, destructiveHint: false, idempotentHint: true },
    },
    guarded(async (args) => {
      const world = await loadWorld(ctx);
      const account = world.accountsById.get(args.account_id);
      if (!account || account.id.startsWith('paid-by')) return problem(`No account ${args.account_id}: see list_accounts.`);
      if (!canWrite(world, account.space)) return problem('That account is in a business where the person can only look.');
      const amountCents = centsOf(args.amount);
      if (amountCents === 0) return problem('Give an amount other than 0.');
      const row: NewTransaction = {
        // From the connection and the agent's request ID: a retry is the same row, never a second one.
        id: `ai-${createHash('sha256').update(`${ctx.connection.grantId}:${args.request_id}`).digest('base64url').slice(0, 24)}`,
        accountId: account.id,
        date: realDate(args.date),
        amountCents,
        description: args.description.trim(),
        categoryId: args.category_id ?? null,
        notes: args.notes ?? '',
        source: 'manual',
      };
      const owner = businessOf(row, world.accountsById, world.businesses) ?? PERSONAL;
      if (row.categoryId) {
        const category = filingCategory(world, owner, account, row.categoryId);
        if (!category) return problem(`No category ${row.categoryId} for that account's money: see list_categories.`);
        if (category.group === 'transfer') return problem('A transfer is added in the app, which links its two sides.');
      }
      const added = await withStore(world.db, ctx.uid, world, async (store) => {
        const [existing] = await store.getTransactionsById([row.id]);
        if (existing) return false;
        await store.addTransactions([row]);
        return true;
      });
      if (!added) return text({ added: false, id: row.id, note: 'Already added with this request_id: nothing new was added.' });
      const changeId = await logChange(ctx, 'add_transaction', `Added ${row.description}, ${dollars(amountCents)} ${account.currency} on ${row.date}, to ${account.name}`, [
        { kind: 'add', space: account.space, id: row.id, after: { ...row, createdAt: Date.now() } },
      ]);
      return text({ added: true, id: row.id, changeId, note: UNDO });
    })
  );

  server.registerTool(
    'update_transaction',
    {
      title: 'Change a transaction',
      description:
        `Changes a transaction's category, description or notes; and its date or amount, only on one added by hand (a bank's rows keep the bank's). Not for a linked transfer's category or a row split in parts: those are changed in the app. ${SCHEMA_NOTE} ${UNDO} ` +
        UNTRUSTED,
      inputSchema: z.object({
        id: z.string().describe('From search_transactions'),
        category_id: z.string().nullable().optional().describe('From list_categories; null for uncategorized'),
        description: z.string().min(1).max(MAX_DESCRIPTION_LENGTH).optional(),
        notes: z.string().max(MAX_NOTES_LENGTH).optional(),
        date: DATE.optional(),
        amount: z.number().optional(),
      }),
      annotations: { ...writes, destructiveHint: true, idempotentHint: true },
    },
    guarded(async (args) => {
      const world = await loadWorld(ctx);
      const asked: EditableFields = {};
      if (args.category_id !== undefined) asked.categoryId = args.category_id;
      if (args.description !== undefined) asked.description = args.description.trim();
      if (args.notes !== undefined) asked.notes = args.notes;
      if (args.date !== undefined) asked.date = realDate(args.date);
      if (args.amount !== undefined) {
        asked.amountCents = centsOf(args.amount);
        if (asked.amountCents === 0) return problem('Give an amount other than 0.');
      }
      if (!Object.keys(asked).length) return problem('Say what to change.');
      const change = await withStore(world.db, ctx.uid, world, async (store) => {
        const row = (await readRows(store, [args.id])).get(args.id)!;
        const why = editProblem(world, row, asked);
        if (why) throw new Refused(why);
        const { before, after } = diff(row, asked);
        if (!Object.keys(after).length) return null;
        await store.updateTransaction(row.id, after);
        return { row, before, after };
      });
      if (!change) return text({ changed: false, id: args.id, note: 'It already had those values.' });
      const changeId = await logChange(ctx, 'update_transaction', `Changed ${describeFields(change.after)} of ${change.row.description}`, [
        { kind: 'update', space: placeOf(world, change.row).space, id: change.row.id, before: change.before, after: change.after },
      ]);
      return text({ changed: true, id: args.id, changeId, note: UNDO });
    })
  );

  server.registerTool(
    'categorize_transactions',
    {
      title: 'File transactions under a category',
      description:
        `Files up to ${MAX_ROWS_PER_CHANGE} transactions under one category at once (or uncategorized, with null). All or nothing: if one can't be filed (a linked transfer, a row split in parts, another business's category), none is, and the answer says why. ${UNDO}`,
      inputSchema: z.object({
        ids: z.array(z.string()).min(1).max(MAX_ROWS_PER_CHANGE).describe('From search_transactions'),
        category_id: z.string().nullable().describe('From list_categories; null for uncategorized'),
      }),
      annotations: { ...writes, destructiveHint: true, idempotentHint: true },
    },
    guarded(async (args) => {
      const world = await loadWorld(ctx);
      const ids = [...new Set(args.ids)];
      const fields: EditableFields = { categoryId: args.category_id };
      const changes = await withStore(world.db, ctx.uid, world, async (store) => {
        const rows = await readRows(store, ids);
        const problems = ids.map((id) => editProblem(world, rows.get(id)!, fields)).filter((p): p is string => !!p);
        if (problems.length) throw new Refused(`Nothing was filed. ${problems.join(' ')}`);
        const writes = ids
          .map((id) => ({ row: rows.get(id)!, ...diff(rows.get(id)!, fields) }))
          .filter((w) => Object.keys(w.after).length);
        if (writes.length) await store.updateTransactions(writes.map((w) => ({ id: w.row.id, patch: w.after })));
        return writes;
      });
      if (!changes.length) return text({ changed: 0, note: 'They were all filed there already.' });
      const name = args.category_id ? (categoryOf(world, placeOf(world, changes[0].row).owner, placeOf(world, changes[0].row).space, args.category_id)?.name ?? args.category_id) : 'uncategorized';
      const changeId = await logChange(
        ctx,
        'categorize_transactions',
        `Filed ${changes.length} transaction${changes.length === 1 ? '' : 's'} as ${name}`,
        changes.map((w) => ({ kind: 'update', space: placeOf(world, w.row).space, id: w.row.id, before: w.before, after: w.after }))
      );
      return text({ changed: changes.length, changeId, note: UNDO });
    })
  );

  if (!ctx.scopes.includes('budget.delete')) return;

  server.registerTool(
    'delete_transaction',
    {
      title: 'Delete a transaction',
      description:
        `Deletes one transaction. A linked transfer's other side is unlinked, as in the app. Not for a row with a receipt attached (deleting it deletes the receipt for good): that's done in the app. ${UNDO}`,
      inputSchema: z.object({ id: z.string().describe('From search_transactions') }),
      annotations: { ...writes, destructiveHint: true, idempotentHint: true },
    },
    guarded(async (args) => {
      const world = await loadWorld(ctx);
      const categories = [...world.categoriesBySpace.values()].flat();
      const change = await withStore(world.db, ctx.uid, world, async (store) => {
        const row = (await readRows(store, [args.id])).get(args.id)!;
        if (row.source === 'mirror') throw new Refused(`${row.id} is a business's copy of a member's own purchase: only they can delete it.`);
        if (!canWrite(world, placeOf(world, row).space)) throw new Refused(`${row.id} is in a business where the person can only look.`);
        if (row.receiptId) throw new Refused(`${row.id} has a receipt attached: delete it in the app, which deletes the receipt with it.`);
        // The other side it's linked to, as the app's delete frees it and its Undo links it back (transfer-actions).
        const [other] = row.transferId ? await store.getTransactionsById([row.transferId]) : [];
        const partner = other?.transferId === row.id ? other : undefined;
        const outcome = await deleteTransaction(store, row, categories, async () => false);
        if (outcome === 'cancelled') throw new Refused(`${row.id} has a receipt attached: delete it in the app.`);
        const owner = partner?.transferOwner !== undefined ? { transferOwner: partner.transferOwner } : {};
        const relink = partner ? { id: partner.id, patch: { transferId: row.id, categoryId: partner.categoryId, ...owner } } : undefined;
        return { row, relink };
      });
      const changeId = await logChange(ctx, 'delete_transaction', `Deleted ${change.row.description}, ${dollars(change.row.amountCents)} on ${change.row.date}`, [
        { kind: 'delete', space: placeOf(world, change.row).space, id: change.row.id, before: change.row, ...(change.relink ? { relink: change.relink } : {}) },
      ]);
      return text({ deleted: true, id: args.id, changeId, note: UNDO });
    })
  );
}

/** The asked-for fields that differ from the row: what they were, and what they become. */
function diff(row: Transaction, asked: EditableFields): { before: EditableFields; after: EditableFields } {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(asked) as [keyof EditableFields, unknown][]) {
    const was = row[key] ?? (key === 'notes' ? '' : key === 'categoryId' ? null : undefined);
    if (was === value) continue;
    before[key] = was;
    after[key] = value;
  }
  return { before: before as EditableFields, after: after as EditableFields };
}

const FIELD_NAMES: Record<keyof EditableFields, string> = { description: 'the description', notes: 'the notes', categoryId: 'the category', date: 'the date', amountCents: 'the amount' };

function describeFields(fields: EditableFields): string {
  const names = (Object.keys(fields) as (keyof EditableFields)[]).map((k) => FIELD_NAMES[k]);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
}
