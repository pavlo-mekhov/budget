import { useEffect, useReducer } from 'react';

import { businessSpaceCategories, missingBusinessCategories, missingOwnerCategories, moneyBeforeAppWith } from '@/lib/business';
import { randomId } from '@/lib/hash';
import { paymentCheckKey } from '@/lib/invoice-match';
import { MAX_DISMISSED_PAYMENT_CHECKS, type Account, type BusinessAccess, type Category, type InvoicePayment, type Profile } from '@/lib/types';

import type { BusinessPatch, FinanceStore, SharingStore } from './store';

/**
 * Adding, changing and deleting a business, wherever the user's businesses live: in spaces of their own (shared
 * businesses, layout 2), through SharingStore; or in legacy mode in the profile, as before. The screens call these
 * and don't need to know which.
 */
export interface BusinessContext {
  store: FinanceStore;
  sharing: SharingStore;
  shared: boolean;
  profile: Profile | null;
}

/**
 * The legacy profile list with one business changed. From the profile's own list, not the BusinessAccess ones the
 * screens show: those carry the role and owner, which don't belong in the profile.
 */
const withBusiness = (profile: Profile | null, id: string, patch: BusinessPatch) => (profile?.businesses ?? []).map((x) => (x.id === id ? { ...x, ...patch } : x));

/** A new business, owned by the user, with its T2125 categories (and the personal ones for pay from it). Resolves with its ID. */
export async function addBusiness({ store, sharing, shared, profile }: BusinessContext, name: string, categories: Category[]): Promise<string> {
  if (shared) {
    const id = await sharing.createBusiness(name, businessSpaceCategories(categories));
    for (const c of missingOwnerCategories(categories)) await store.saveCategory(c);
    return id;
  }
  const id = randomId();
  await store.updateProfile({ businesses: [...(profile?.businesses ?? []), { id, name }] });
  // The T2125 categories come with the first business.
  for (const c of missingBusinessCategories(categories)) await store.saveCategory(c);
  return id;
}

/**
 * The owner's settings for a business: its name, revenue basis, invoice sync's date, money put in and taken out
 * before the app, dismissed payment checks, registration. In legacy mode the money before the app goes in the
 * profile's moneyBeforeApp, not the business's entry (see Profile.moneyBeforeApp), and a patch of only those leaves
 * the businesses as they are.
 */
export async function updateBusiness({ store, sharing, shared, profile }: BusinessContext, id: string, patch: BusinessPatch): Promise<void> {
  if (shared) return sharing.updateBusiness(id, patch);
  const { hst: _, dismissedPaymentChecks: __, putInBeforeCents, takenOutBeforeCents, ...own } = patch;
  const before = putInBeforeCents !== undefined || takenOutBeforeCents !== undefined;
  await store.updateProfile({
    ...(!before || Object.keys(own).length ? { businesses: withBusiness(profile, id, own) } : {}),
    ...(before ? { moneyBeforeApp: moneyBeforeAppWith(profile, id, { putInBeforeCents, takenOutBeforeCents }) } : {}),
  });
}

/**
 * Deletes a business. Its accounts go back to personal first, with their money, so none points at a business that's
 * gone. In legacy mode its invoice sync secret goes too (the function also refuses a business that's no longer in the
 * profile); in its own space, the deleteBusiness function moves the accounts back and deletes the rest.
 */
export async function deleteBusiness({ store, sharing, shared, profile }: BusinessContext, id: string, accounts: Account[]): Promise<void> {
  if (shared) return sharing.deleteBusiness(id);
  for (const a of accounts.filter((x) => x.businessId === id)) await store.updateAccount(a.id, { businessId: null });
  await store.deleteWebhookSecret(id);
  await store.updateProfile({ businesses: (profile?.businesses ?? []).filter((x) => x.id !== id) });
}

/**
 * The user's GST/HST registration: the profile's, and on layout 2 a copy on each business they own (the business
 * document's `hst`), so the return worked out for a business has its owner's registration.
 */
export async function saveRegistration({ store, sharing, shared }: BusinessContext, hst: Profile['hst'], businesses: BusinessAccess[]): Promise<void> {
  await store.updateProfile({ hst });
  if (shared) for (const b of businesses.filter((x) => x.role === 'owner')) await sharing.updateBusiness(b.id, { hst: hst ?? null });
}

/**
 * A payment needs no deposit found here (paid into an account not tracked, say): stop flagging it. On layout 2 the
 * list is the business's; in legacy mode the profile's (dismissPaymentCheck in invoice-actions.ts).
 */
export async function dismissBusinessPaymentCheck(sharing: SharingStore, business: Pick<BusinessAccess, 'id' | 'dismissedPaymentChecks'>, payment: Pick<InvoicePayment, 'businessId' | 'id'>) {
  const list = [...new Set([...(business.dismissedPaymentChecks ?? []), paymentCheckKey(payment)])].slice(-MAX_DISMISSED_PAYMENT_CHECKS);
  await sharing.updateBusiness(business.id, { dismissedPaymentChecks: list });
}

/** The migration function gives up within this long; one still "running" after it was cut off, and can be started again. */
const MIGRATION_STALE_MS = 10 * 60 * 1000;

/** Is the shared-business migration running now (and not cut off, its progress left at "running")? */
export function migrationRunning(status: { state: string; updatedAt: number } | null): boolean {
  return status?.state === 'running' && Date.now() - status.updatedAt < MIGRATION_STALE_MS;
}

/**
 * migrationRunning, for a screen: it turns false by itself once a run that was cut off goes stale. Nothing else
 * would re-render then (the progress document stops changing when the function is killed), and the pause over every
 * screen would stay up, over the button that starts it again, until a reload.
 */
export function useMigrationRunning(status: { state: string; updatedAt: number } | null): boolean {
  const staleAt = status?.state === 'running' ? status.updatedAt + MIGRATION_STALE_MS : null;
  const [, recheck] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (staleAt === null || staleAt <= Date.now()) return;
    const timer = setTimeout(recheck, staleAt - Date.now());
    return () => clearTimeout(timer);
  }, [staleAt]);
  return migrationRunning(status);
}
