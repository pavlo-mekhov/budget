import { useEffect, useMemo, useState } from 'react';

import { pendingInvites } from '@/lib/members';
import type { Invite, Role } from '@/lib/types';

import { useAuth } from './auth';
import { useFinance } from './finance';
import type { SharingStore } from './store';

/**
 * Hooks for a shared business's members (src/components/members.tsx, Settings): the invitations waiting for the
 * user, a business's open invitations, and the user's role in a business.
 */

/** The user's role in a business (null: none, or it isn't open to them). */
export function useBusinessRole(businessId: string | null | undefined): Role | null {
  const { roleOf } = useFinance();
  return businessId ? roleOf(businessId) : null;
}

/**
 * Invitations to a business waiting for the signed-in user: sent to their address, once it's confirmed
 * (firestore.rules shows nothing before), not expired, and to a business they aren't in yet. Empty in the demo and
 * while unconfirmed; null while loading. Confirmed as the ID token says (useAuth's emailVerified), which the rules
 * read: watched before the token caught up, the query would be refused and never asked again.
 */
export function useMyInvites(): Invite[] | null {
  const { email, emailVerified, mode } = useAuth();
  const { sharing, businesses } = useFinance();
  const watching = mode === 'firebase' && emailVerified && !!email;
  // Tagged with what was watched, so a new address (or one just confirmed) shows "loading", not the last list.
  const key = watching ? `${email}` : '';
  // `at`: when they came, for their expiry: as of the latest change is soon enough, for invitations that last 14 days.
  const [result, setResult] = useState<{ key: string; invites: Invite[]; at: number } | null>(null);
  useEffect(() => {
    if (!watching || !email) return;
    return sharing.watchMyInvites(email, (invites) => setResult({ key: email, invites, at: Date.now() }));
  }, [sharing, watching, email]);
  return useMemo(() => {
    if (!watching) return [];
    if (result?.key !== key) return null;
    const joined = new Set(businesses.map((b) => b.id));
    return pendingInvites(result.invites, result.at).filter((i) => !joined.has(i.businessId));
  }, [watching, key, result, businesses]);
}

/** A business's open invitations, for its owner (`enabled`); null while loading. */
export function useBusinessInvites(sharing: SharingStore, businessId: string, enabled: boolean): Invite[] | null {
  const [result, setResult] = useState<{ businessId: string; invites: Invite[]; at: number } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    return sharing.watchInvites(businessId, (invites) => setResult({ businessId, invites, at: Date.now() }));
  }, [sharing, businessId, enabled]);
  return useMemo(() => {
    if (!enabled) return [];
    return result?.businessId === businessId ? pendingInvites(result.invites, result.at) : null;
  }, [enabled, result, businessId]);
}
