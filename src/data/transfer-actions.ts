import { autoTransferFor, awaitsOtherSide, canAutoTransferTo, directionOf, planAutoTransfers, withAutoTransfer, withoutAutoTransfer } from '@/lib/auto-transfers';
import { businessOf } from '@/lib/business';
import { crossFormatLookupDates } from '@/lib/imports';
import { accountEditable } from '@/lib/members';
import { freeDanglingLinks, freedSide, linkCategory, otherSide, partnerIdsOutside, type TransferPair } from '@/lib/transfers';
import {
  MAX_AUTO_TRANSFERS,
  MAX_NOT_TRANSFER_WITH,
  type Account,
  type AutoTransfer,
  type Business,
  type Category,
  type NewTransaction,
  type Role,
  type Transaction,
} from '@/lib/types';

import type { FinanceStore, TransactionPatch } from './store';

/** The other sides this app creates (otherSide) have IDs starting with this. */
export const isCreatedSide = (id: string) => id.startsWith('xfer-');

/**
 * How a link is written. `shared`: the businesses live in spaces of their own (layout 2), so each side also says whose
 * the other is (transferOwner), as a member of a business may not see the owner's side. Moving an account there goes
 * through the moveAccount function, which keeps it right. In legacy mode an account's owner is changed in place,
 * which would leave it stale, so it isn't written: the other side is looked up, as before.
 */
export interface LinkOptions {
  shared?: boolean;
}

/** transferOwner for each side, when it's written. */
const owners = (shared: boolean | undefined, ownerOfOther: string | null) => (shared ? { transferOwner: ownerOfOther } : {});

/**
 * Link two transactions as the two sides of one transfer, and file each in a transfer category. Between
 * the user and their business, the personal side is pay from the business or money put into it (linkCategory).
 * One write: a side linked without the other would never be suggested again, nor show as linked.
 */
export async function linkPair(
  store: FinanceStore,
  pair: TransferPair,
  accountsById: Map<string, Account>,
  categories: Category[],
  businesses: Pick<Business, 'id'>[],
  options: LinkOptions = {}
) {
  await linkPairs(store, [pair], accountsById, categories, businesses, options);
}

/** linkPair for many pairs in one write ("Link all"): pairs never share a row (findTransferPairs). */
export async function linkPairs(
  store: FinanceStore,
  pairs: TransferPair[],
  accountsById: Map<string, Account>,
  categories: Category[],
  businesses: Pick<Business, 'id'>[],
  { shared }: LinkOptions = {}
) {
  await store.updateTransactions(
    pairs.flatMap((pair) => {
      const outAccount = accountsById.get(pair.out.accountId);
      const inAccount = accountsById.get(pair.in.accountId);
      const outOwner = businessOf(pair.out, accountsById, businesses);
      const inOwner = businessOf(pair.in, accountsById, businesses);
      return [
        {
          id: pair.out.id,
          patch: {
            transferId: pair.in.id,
            categoryId: linkCategory(pair.out, outAccount, inAccount, categories, { own: outOwner, other: inOwner }),
            categoryBeforeTransfer: pair.out.categoryId,
            ...owners(shared, inOwner),
          },
        },
        {
          id: pair.in.id,
          patch: {
            transferId: pair.out.id,
            categoryId: linkCategory(pair.in, inAccount, outAccount, categories, { own: inOwner, other: outOwner }),
            categoryBeforeTransfer: pair.in.categoryId,
            ...owners(shared, outOwner),
          },
        },
      ];
    })
  );
}

/** Never suggest these as transfers again. */
export async function markNotTransfer(store: FinanceStore, transactions: Transaction[]) {
  await store.updateTransactions(transactions.map((t) => ({ id: t.id, patch: { notTransfer: true } })));
}

/**
 * Never suggest these two as a pair again. Each can still pair with another transaction. In one write, as linkPair.
 * Past MAX_NOT_TRANSFER_WITH (which firestore.rules enforces) the oldest is dropped: it may be suggested again.
 */
export async function markNotPair(store: FinanceStore, pair: TransferPair) {
  await store.updateTransactions([
    { id: pair.out.id, patch: { notTransferWith: notPairedWith(pair.out, pair.in.id) } },
    { id: pair.in.id, patch: { notTransferWith: notPairedWith(pair.in, pair.out.id) } },
  ]);
}

/** A transaction's notTransferWith with `id` added, at most MAX_NOT_TRANSFER_WITH of them. */
export function notPairedWith(t: Pick<Transaction, 'notTransferWith'>, id: string): string[] {
  return [...(t.notTransferWith ?? []).filter((other) => other !== id), id].slice(-MAX_NOT_TRANSFER_WITH);
}

/**
 * File a transfer whose other side isn't tracked here the way linking would (outside a savings account,
 * a savings category stays), and stop listing it for review.
 */
export async function markOneSided(store: FinanceStore, t: Transaction, accountsById: Map<string, Account>, categories: Category[]) {
  await store.updateTransaction(t.id, { categoryId: linkCategory(t, accountsById.get(t.accountId), undefined, categories), noOtherSide: true });
}

/**
 * Add the other side of a one-sided transfer to `target` (an account with no statement of its own, like
 * Neo Savings) and link the two, in one write. Adding needs the server, as imports do. `importId`: the import
 * whose auto-transfers add it, so undoing that import deletes it too (goesWithImport); a side added by hand
 * has none, and stays when its row's import is undone, as before. One there already keeps what it had.
 */
export async function addOtherSide(
  store: FinanceStore,
  t: Transaction,
  target: Account,
  accountsById: Map<string, Account>,
  categories: Category[],
  businesses: Pick<Business, 'id'>[],
  { shared, importId }: LinkOptions & { importId?: string } = {}
) {
  const own = accountsById.get(t.accountId);
  const sides = { own: businessOf(t, accountsById, businesses), other: businessOf({ accountId: target.id }, accountsById, businesses) };
  // The new side starts from the original's category, so a savings one carries over when the new side is
  // the one outside the savings account (a TFSA statement's deposit gets a chequing side counted as saved).
  const side = otherSide(t, target, own?.name ?? 'another account', 'transfer');
  side.categoryId = linkCategory({ ...side, categoryId: t.categoryId, createdAt: 0 }, target, own, categories, { own: sides.other, other: sides.own });
  await store.addTransferSide(
    { ...side, ...owners(shared, sides.own), ...(importId && { importId }) },
    { id: t.id, patch: { transferId: side.id, categoryId: linkCategory(t, own, target, categories, sides), categoryBeforeTransfer: t.categoryId, ...owners(shared, sides.other) } }
  );
}

/** What applying auto-transfers needs besides the store: what addOtherSide and linkPairs take, and the user's roles. */
export interface AutoTransferContext extends LinkOptions {
  accountsById: Map<string, Account>;
  categories: Category[];
  businesses: Pick<Business, 'id'>[];
  roleOf: (businessId: string) => Role | null;
}

/** How many transfers applying auto-transfers linked, and how many it couldn't, with the first reason. */
export interface AutoTransferResult {
  linked: number;
  failed: number;
  error: string | null;
}

/** How many sides are added at once: each reads the server first, so one at a time would make a long catch-up slow. */
const ADD_AT_ONCE = 8;

/**
 * Link the rows that fall under their account's auto-transfers (planAutoTransfers), as read from the server: to the
 * other side where the target has it already (linkPairs, one write), else to one added there (addOtherSide, one write
 * each). Rows on the days around them are read first, in every account, so a side that's there isn't added again.
 * Safe to run twice, from a retry or another tab: a linked row is skipped, and an added side's ID comes from its
 * row's (otherSide), so a second add finds the first and links it rather than making another. A row that fails (its
 * side linked elsewhere meanwhile, SIDE_TAKEN) is counted, and the rest still go. `importId`: the import the rows
 * came from, kept on each side added for them, so undoing it deletes those too (goesWithImport). The catch-up when
 * one is turned on has none: the user added those, as with the button.
 */
export async function applyAutoTransfers(store: FinanceStore, rows: Transaction[], ctx: AutoTransferContext, importId?: string): Promise<AutoTransferResult> {
  const { accountsById, categories, businesses, roleOf, shared } = ctx;
  const candidates = rows.filter((t) => awaitsOtherSide(t) && autoTransferFor(t, accountsById.get(t.accountId)?.autoTransfers));
  const result: AutoTransferResult = { linked: 0, failed: 0, error: null };
  if (!candidates.length) return result;
  const nearby = await store.getTransactionsOn(crossFormatLookupDates(candidates));
  const plan = planAutoTransfers(candidates, nearby, accountsById, roleOf);
  if (plan.pairs.length) {
    await linkPairs(store, plan.pairs, accountsById, categories, businesses, { shared });
    result.linked += plan.pairs.length;
  }
  for (let i = 0; i < plan.add.length; i += ADD_AT_ONCE) {
    const settled = await Promise.allSettled(
      plan.add.slice(i, i + ADD_AT_ONCE).map(({ t, target }) => addOtherSide(store, t, target, accountsById, categories, businesses, { shared, importId }))
    );
    for (const s of settled) {
      if (s.status === 'fulfilled') result.linked++;
      else {
        result.failed++;
        result.error ??= s.reason instanceof Error ? s.reason.message : 'Couldn’t add the other side.';
      }
    }
  }
  return result;
}

/**
 * After an import into `accountId`: auto-transfers for the rows it added (`importId`, null when it added none). Only
 * those: a row of the file that was there already may have been unlinked by the user since, and stays so. Read back
 * by ID first, for their state on the server; only the rows that fall under a setting are read. The sides it adds
 * carry `importId`, so undoing the import takes back what it put in the other accounts too.
 */
export async function autoTransfersAfterImport(
  store: FinanceStore,
  accountId: string,
  importId: string | null,
  imported: Pick<NewTransaction, 'id' | 'description' | 'amountCents'>[],
  ctx: AutoTransferContext
): Promise<AutoTransferResult> {
  const settings = ctx.accountsById.get(accountId)?.autoTransfers;
  const ids = importId && settings?.length ? imported.filter((t) => autoTransferFor(t, settings)).map((t) => t.id) : [];
  if (!ids.length) return { linked: 0, failed: 0, error: null };
  const added = (await store.getTransactionsById(ids)).filter((t) => t.importId === importId && t.accountId === accountId);
  return applyAutoTransfers(store, added, ctx, importId ?? undefined);
}

/** Throws unless an auto-transfer on `source` may fill `target` (canAutoTransferTo). */
function assertAutoTarget(source: Account, target: Account | undefined, roleOf: (businessId: string) => Role | null) {
  const name = target?.name ?? 'That account';
  if (canAutoTransferTo(source, target, roleOf)) return;
  throw new Error(source.businessId ? `${source.name} can only fill another account of its business by itself.` : `${name} can’t be filled from ${source.name} by itself.`);
}

/**
 * Turn on an auto-transfer for `source` ("Do this every time"), then link the transfers already on it that fall
 * under it, however old: a side dated on or before the target's balance day doesn't change its balance (that
 * balance includes them: computedBalance counts only the rows after it), so the older ones only fill in its history,
 * and the later ones are money it has now. Refused past MAX_AUTO_TRANSFERS (withAutoTransfer). The setting is saved
 * before the catch-up, which needs the server: offline, the catch-up fails and the setting stays. Refused too for a
 * target outside a business's account's business (canAutoTransferTo), which the pickers don't offer.
 */
export async function saveAutoTransfer(store: FinanceStore, source: Account, setting: AutoTransfer, ctx: AutoTransferContext): Promise<AutoTransferResult> {
  assertAutoTarget(source, ctx.accountsById.get(setting.toAccountId), ctx.roleOf);
  const list = withAutoTransfer(source.autoTransfers, setting);
  if (!list) throw new Error(`${source.name} already fills ${MAX_AUTO_TRANSFERS} accounts by itself. Remove one in its Edit sheet first.`);
  await store.updateAccount(source.id, { autoTransfers: list });
  const accountsById = new Map(ctx.accountsById).set(source.id, { ...source, autoTransfers: list });
  return applyAutoTransfers(store, await store.getAccountTransactions(source.id), { ...ctx, accountsById });
}

/**
 * "Add the other side", from the Transfers review or the transaction editor: the side added to `target` and linked
 * (addOtherSide), and with `pattern` ("Do this every time") an auto-transfer kept on the row's account for it
 * (saveAutoTransfer), which links the transfers like it there already. Resolves to what that catch-up did; null
 * without a pattern.
 */
export async function addOtherSideEveryTime(
  store: FinanceStore,
  t: Transaction,
  target: Account,
  pattern: string | null,
  ctx: AutoTransferContext
): Promise<AutoTransferResult | null> {
  const source = ctx.accountsById.get(t.accountId);
  // Before the side is added, so a refused setting leaves nothing half done.
  if (pattern && source) assertAutoTarget(source, target, ctx.roleOf);
  await addOtherSide(store, t, target, ctx.accountsById, ctx.categories, ctx.businesses, { shared: ctx.shared });
  if (!pattern || !source) return null;
  return saveAutoTransfer(store, source, { pattern, toAccountId: target.id, direction: directionOf(t), createdAt: Date.now() }, ctx);
}

/**
 * Stop an auto-transfer. The transfers it linked stay linked (each can be unlinked as any other). Resolves to its
 * undo: the account's settings written back as they were.
 */
export async function removeAutoTransfer(store: FinanceStore, source: Account, setting: AutoTransfer): Promise<() => Promise<void>> {
  const before = source.autoTransfers ?? [];
  await store.updateAccount(source.id, { autoTransfers: withoutAutoTransfer(before, setting) });
  return () => store.updateAccount(source.id, { autoTransfers: before });
}

/**
 * After an account is deleted: the auto-transfers into it, on the user's other accounts, go too. Applying skips one
 * whose target is gone anyway (canAutoTransferTo); this keeps it from showing, and from counting toward the cap.
 * Only on accounts the user may change.
 */
export async function pruneAutoTransfers(store: FinanceStore, accounts: Account[], deletedId: string, roleOf: (businessId: string) => Role | null) {
  const stale = accounts.filter((a) => a.id !== deletedId && accountEditable(a, roleOf) && a.autoTransfers?.some((s) => s.toAccountId === deletedId));
  await Promise.all(stale.map((a) => store.updateAccount(a.id, { autoTransfers: (a.autoTransfers ?? []).filter((s) => s.toAccountId !== deletedId) })));
}

/**
 * Undo a link, before deleting a side or when the user unlinks it. Both sides are freed, never deleted: a
 * side this app created may since stand in for a statement's row (that import skipped the row as its twin),
 * so it stays as a row of its own. Each side gets back the category it had before the link if it's still
 * filed as a transfer, or as pay from a business, as linking files it (a category the user chose since stays). A created side had none before, so it keeps
 * its transfer category and stays out of the budget, which counts the money once, through the original's
 * category (freedSide). Both in one write, as linkPair. Reading the other side needs the server, as imports do.
 */
export async function unlink(store: FinanceStore, t: Transaction, categories: Category[]) {
  const otherId = t.transferId;
  if (!otherId) return;
  // By ID, wherever its date is now. One that's gone (deleted before deletes freed the other side) has nothing to
  // free, and writing to it would fail the whole write; one linked to another transaction since keeps that link.
  const [other] = await store.getTransactionsById([otherId]);
  const freeOther = other?.transferId === t.id ? [{ id: otherId, patch: freedSide(other, categories) }] : [];
  await store.updateTransactions([{ id: t.id, patch: freedSide(t, categories) }, ...freeOther]);
}

/**
 * Free every linked transaction whose other side is gone (freeDanglingLinks), as unlinking would: deleting an
 * account or undoing an import didn't free them before. Reads every linked row, and the partners not among
 * them, from the server, so a partner this device hasn't loaded is never taken for gone. Resolves to how many
 * were freed.
 */
export async function freeDanglingTransferLinks(store: FinanceStore, categories: Category[]): Promise<number> {
  const linked = await store.getLinkedTransactions();
  const missing = partnerIdsOutside(linked);
  if (!missing.length) return 0;
  const writes = freeDanglingLinks(linked, await store.getTransactionsById(missing), categories);
  if (writes.length) await store.updateTransactions(writes);
  return writes.length;
}

/**
 * Delete a transaction now, freeing the other side of a transfer as unlink does (only this side goes: an added
 * other side stays, as it may stand in for a row its account's statement skipped). Returns the undo: the row
 * written back whole as it was, with the same ID and createdAt, and in the same write its other side linked
 * again with the category it had just before (restoreTransaction). Putting a row back needs no server, so an
 * unlinked row deleted offline can be put back offline too.
 *
 * `given` is the caller's copy, which may be older than the row: the editor keeps the one it opened with, so
 * a receipt the readReceipt function attached since, or an edit on another device, would be lost on Undo.
 * So the row is read from the server, and that copy is what's freed and put back. Offline, a row the caller's
 * copy shows unlinked is still deleted, from that copy; a linked one needs the server, as unlink does.
 *
 * No undo (null) for a row with a receipt: the cleanUpReceipts function deletes a deleted row's receipt,
 * document and file, moments later, so the row would come back pointing at a receipt that's gone. So
 * `confirmReceipt` is asked first, about the row as read (a receipt read in the open editor is on it, not on
 * the caller's copy), and 'cancelled' means it said no and nothing was written.
 */
export async function deleteTransaction(
  store: FinanceStore,
  given: Transaction,
  categories: Category[],
  confirmReceipt: () => Promise<boolean>
): Promise<(() => Promise<void>) | null | 'cancelled'> {
  let live: Transaction | undefined;
  try {
    [live] = await store.getTransactionsById([given.id]);
  } catch (e) {
    if (given.transferId) throw e;
  }
  const t = live ?? given;
  if (t.receiptId && !(await confirmReceipt())) return 'cancelled';
  const otherId = t.transferId;
  // Only a partner still linked to this row is freed, and linked back: one linked elsewhere since keeps that link.
  const [other] = otherId ? await store.getTransactionsById([otherId]) : [];
  const partner = other?.transferId === t.id ? other : undefined;
  // In one write: the server may turn down freeing the other side (a row it won't let this user change) and not the
  // delete, which would leave the other side linked to a row that's gone.
  await store.deleteTransaction(t.id, partner ? { id: partner.id, patch: freedSide(partner, categories) } : undefined);
  if (t.receiptId) return null;
  // Whose the other side was (shared businesses), as freeing it cleared it.
  const owner = partner?.transferOwner !== undefined ? { transferOwner: partner.transferOwner } : {};
  const relink = partner ? { id: partner.id, patch: { transferId: t.id, categoryId: partner.categoryId, ...owner } } : undefined;
  return () => store.restoreTransaction(t, relink);
}

/*
 * Undo for the review's actions, from the rows as they were before (what the review listed). They write those
 * values back directly, each in one write as the action was: linkPair's categoryBeforeTransfer stays, as unlink
 * only reads it while linked.
 */

/** Takes back linkPairs: every side unlinked, with the category it had. */
export async function undoLinkPairs(store: FinanceStore, pairs: TransferPair[]) {
  const unlinked = (t: Transaction): { id: string; patch: TransactionPatch } => ({ id: t.id, patch: { transferId: null, categoryId: t.categoryId } });
  await store.updateTransactions(pairs.flatMap((pair) => [unlinked(pair.out), unlinked(pair.in)]));
}

/** Takes back markNotPair: each side's list of rows it isn't a transfer with, as it was. */
export async function undoNotPair(store: FinanceStore, pair: TransferPair) {
  await store.updateTransactions([
    { id: pair.out.id, patch: { notTransferWith: pair.out.notTransferWith ?? [] } },
    { id: pair.in.id, patch: { notTransferWith: pair.in.notTransferWith ?? [] } },
  ]);
}

/** Takes back markNotTransfer. */
export async function undoNotTransfer(store: FinanceStore, transactions: Transaction[]) {
  await store.updateTransactions(transactions.map((t) => ({ id: t.id, patch: { notTransfer: false } })));
}

/** Takes back markOneSided: its category as it was, and listed for review again. */
export async function undoOneSided(store: FinanceStore, t: Transaction) {
  await store.updateTransaction(t.id, { categoryId: t.categoryId, noOtherSide: false });
}
