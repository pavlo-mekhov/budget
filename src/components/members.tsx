import { router } from 'expo-router';
import { useState } from 'react';
import { Platform, Share, StyleSheet, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { useFinance } from '@/data/finance';
import { useBusinessInvites, useMyInvites } from '@/data/members';
import type { InviteLink } from '@/data/store';
import { useTheme } from '@/hooks/use-theme';
import { inviteEmail, membersOf, ROLE_HINTS, ROLE_LABELS } from '@/lib/members';
import type { BusinessAccess, Invite, Role } from '@/lib/types';

import { useSheetConfirm } from './confirm';
import { ThemedText } from './themed-text';
import { Badge, Button, Card, ChipGroup, Divider, InlineError, Sheet, TextField } from './ui';

type MemberRole = Exclude<Role, 'owner'>;

const ROLE_OPTIONS: { value: MemberRole; label: string }[] = [
  { value: 'editor', label: ROLE_LABELS.editor },
  { value: 'viewer', label: ROLE_LABELS.viewer },
];

/** Web only: copy to the clipboard where the browser allows it (as invoice sync's secret is copied). */
const clipboard = Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null;
/** The share sheet: always on iOS and Android; on the web where the browser has one (most phones). */
const canShare = Platform.OS !== 'web' || (typeof navigator !== 'undefined' && typeof navigator.share === 'function');

/**
 * Who can open a business, and (its owner) letting people in: each member with their role, the invitations waiting,
 * and a new invitation by email, whose link the owner sends themselves. A member sees who else is in, and can leave.
 * Every change goes through the Cloud Functions (SharingStore), so it needs a connection.
 */
export function MembersSheet({ business, visible, onClose }: { business: BusinessAccess; visible: boolean; onClose: () => void }) {
  if (!visible) return null;
  return <MembersForm key={business.id} business={business} onClose={onClose} />;
}

function MembersForm({ business, onClose }: { business: BusinessAccess; onClose: () => void }) {
  const { user } = useAuth();
  const { sharing } = useFinance();
  const [confirmFooter, confirm] = useSheetConfirm();
  const owner = business.role === 'owner';
  const invites = useBusinessInvites(sharing, business.id, owner);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A role picked shows at once; it goes back, and says why, if the server refuses it.
  const [picked, setPicked] = useState<Record<string, MemberRole>>({});
  const members = membersOf(business.members);

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t work. Check your connection and try again.');
    } finally {
      setBusy(null);
    }
  }

  function changeRole(uid: string, role: MemberRole) {
    setPicked((p) => ({ ...p, [uid]: role }));
    void run(`role|${uid}`, async () => {
      try {
        await sharing.setMemberRole(business.id, uid, role);
      } finally {
        setPicked(({ [uid]: _, ...rest }) => rest);
      }
    });
  }

  async function remove(uid: string, name: string) {
    const ok = await confirm({
      title: `Remove ${name}?`,
      message: `They can’t open ${business.name} any more. To let them back in, invite them again.`,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (ok) await run(`remove|${uid}`, () => sharing.removeMember(business.id, uid));
  }

  async function makeOwner(uid: string, name: string) {
    const ok = await confirm({
      title: `Make ${name} the owner?`,
      message: `${business.name} becomes theirs: its settings, categories, invoice sync and members. You stay on as a bookkeeper, and only they can make you the owner again. Its GST/HST registration and invoice sync secret are cleared: they’re theirs to set. Anything on its accounts filed as your own money or another business’s has to be re-filed to ${business.name} first, as does anything on your other businesses’ accounts filed to it, and transfers between it and your own accounts or your other businesses unlinked.`,
      confirmLabel: 'Make owner',
      destructive: true,
    });
    if (ok) await run(`owner|${uid}`, () => sharing.transferOwnership(business.id, uid));
  }

  async function leave() {
    const ok = await confirm({
      title: `Leave ${business.name}?`,
      message: `You can’t open it any more. ${business.ownerName || 'Its owner'} can invite you again.`,
      confirmLabel: 'Leave',
      destructive: true,
    });
    if (!ok) return;
    await run('leave', async () => {
      await sharing.leaveBusiness(business.id);
      onClose();
    });
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={`People in ${business.name}`}
      footer={
        confirmFooter ?? (
          <>
            {!owner ? <Button label="Leave business" variant="ghost" icon="logout" loading={busy === 'leave'} disabled={!!busy} onPress={leave} style={{ marginRight: 'auto' }} /> : null}
            <Button label="Done" onPress={onClose} />
          </>
        )
      }>
      <View>
        {members.map((m, i) => {
          const role = m.role === 'owner' ? 'owner' : (picked[m.uid] ?? m.role);
          const you = m.uid === user?.uid;
          return (
            <View key={m.uid}>
              {i > 0 ? <Divider /> : null}
              <View style={styles.member}>
                <View style={{ flex: 1, minWidth: 160 }}>
                  <ThemedText numberOfLines={1}>
                    {m.name || m.email || 'Member'}
                    {you ? ' (you)' : ''}
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
                    {[ROLE_LABELS[role], m.email].filter(Boolean).join(' · ')}
                  </ThemedText>
                </View>
                {owner && m.role !== 'owner' ? (
                  <View style={styles.memberActions}>
                    <ChipGroup options={ROLE_OPTIONS} value={role as MemberRole} onChange={(r) => r !== role && changeRole(m.uid, r)} disabled={!!busy} />
                    <Button size="sm" variant="ghost" label="Make owner…" disabled={!!busy} loading={busy === `owner|${m.uid}`} onPress={() => makeOwner(m.uid, m.name || m.email || 'them')} />
                    <Button size="sm" variant="ghost" icon="delete" label="Remove" disabled={!!busy} loading={busy === `remove|${m.uid}`} onPress={() => remove(m.uid, m.name || m.email || 'them')} />
                  </View>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>
      <InlineError message={error} />
      {owner ? <InviteForm business={business} /> : null}
      {owner && invites?.length ? <PendingInvites businessId={business.id} invites={invites} /> : null}
      {!owner ? (
        <ThemedText type="caption">
          {ROLE_LABELS[business.role]}: {business.role === 'editor' ? ROLE_HINTS.editor : ROLE_HINTS.viewer} Only {business.ownerName || 'the owner'} changes who’s in it.
        </ThemedText>
      ) : null}
    </Sheet>
  );
}

/** A new invitation: an email and a role. The link it makes is shown to copy or share; nothing is emailed. */
function InviteForm({ business }: { business: BusinessAccess }) {
  const { mode } = useAuth();
  const { sharing } = useFinance();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<MemberRole>('editor');
  const [sending, setSending] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<(InviteLink & { email: string }) | null>(null);
  // Invitations wait until the owner's personal-card business expenses are in the business (the mirrors), so a
  // member sees the same totals as the owner.
  const ready = mode === 'demo' || business.mirrorsSyncedAt !== undefined;

  // Copies the owner's personal-card business expenses into each business they own (syncMirrors); the business
  // document's mirrorsSyncedAt then opens invitations here.
  async function syncMirrors() {
    setSyncing(true);
    setError(null);
    try {
      await sharing.syncMirrors();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t share them. Check your connection and try again.');
    } finally {
      setSyncing(false);
    }
  }

  async function invite() {
    const address = inviteEmail(email);
    if (!address) return setError('Enter the email address they sign in with.');
    setSending(true);
    setError(null);
    try {
      setLink({ ...(await sharing.inviteMember(business.id, address, role)), email: address });
      setEmail('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t make the invitation.');
    } finally {
      setSending(false);
    }
  }

  return (
    <View style={styles.section}>
      <ThemedText type="smallBold">Invite someone</ThemedText>
      {!ready ? (
        <>
          <Badge status="info" label="Invitations open once your business expenses paid from personal cards are shared with the business." />
          <Button size="sm" label="Share them now" loading={syncing} disabled={syncing} onPress={syncMirrors} style={{ alignSelf: 'flex-start' }} />
        </>
      ) : null}
      <TextField
        label="Their email"
        value={email}
        onChangeText={setEmail}
        autoCapitalize="none"
        autoComplete="off"
        keyboardType="email-address"
        inputMode="email"
        placeholder="name@example.com"
        hint="The address they sign in with. Only someone signed in with it, confirmed, can accept."
        onSubmitEditing={ready ? invite : undefined}
      />
      <ChipGroup label="As" options={ROLE_OPTIONS} value={role} onChange={setRole} />
      <ThemedText type="caption">{ROLE_HINTS[role]}</ThemedText>
      <InlineError message={error} />
      <Button label="Make an invitation link" variant="primary" icon="person" loading={sending} disabled={!ready || sending} onPress={invite} style={{ alignSelf: 'flex-start' }} />
      {link ? <InviteLinkShown link={link} businessName={business.name} /> : null}
    </View>
  );
}

/** The link just made, to copy or share: the app doesn't email it. */
function InviteLinkShown({ link, businessName }: { link: InviteLink & { email: string }; businessName: string }) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const message = `You’re invited to ${businessName} in Budget. Sign in with ${link.email} and open: ${link.url}`;
  return (
    <View style={[styles.link, { borderColor: theme.borderStrong, backgroundColor: theme.backgroundElement }]}>
      <ThemedText type="small">Send this link to {link.email}. It works for 14 days, for that address only.</ThemedText>
      <ThemedText type="code" selectable>
        {link.url}
      </ThemedText>
      <View style={styles.row}>
        {clipboard ? (
          <Button
            size="sm"
            icon="copy"
            label={copied ? 'Link copied' : 'Copy link'}
            onPress={() =>
              clipboard
                .writeText(link.url)
                .then(() => setCopied(true))
                .catch(() => setCopied(false))
            }
          />
        ) : null}
        {canShare ? <Button size="sm" label="Share…" onPress={() => Share.share({ message, title: `Join ${businessName}` }).catch(() => undefined)} /> : null}
      </View>
    </View>
  );
}

/** Invitations still waiting, each withdrawn with Revoke (its link then stops working). */
function PendingInvites({ businessId, invites }: { businessId: string; invites: Invite[] }) {
  const { sharing } = useFinance();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <View style={styles.section}>
      <ThemedText type="smallBold">Waiting to accept</ThemedText>
      {invites.map((i) => (
        <View key={i.id} style={styles.member}>
          <View style={{ flex: 1, minWidth: 160 }}>
            <ThemedText numberOfLines={1}>{i.email}</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {ROLE_LABELS[i.role]} · until {new Date(i.expiresAt).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' })}
            </ThemedText>
          </View>
          <Button
            size="sm"
            variant="ghost"
            label="Revoke"
            loading={busy === i.id}
            disabled={!!busy}
            onPress={() => {
              setBusy(i.id);
              setError(null);
              sharing
                .revokeInvite(businessId, i.id)
                .catch((e) => setError(e instanceof Error ? e.message : 'Couldn’t revoke it.'))
                .finally(() => setBusy(null));
            }}
          />
        </View>
      ))}
      <InlineError message={error} />
    </View>
  );
}

/**
 * Settings: invitations sent to the user's address, to accept here (the same as opening the link). Only once the
 * address is confirmed: the rules show none before.
 */
export function InvitationsCard() {
  const { mode, email, emailVerified } = useAuth();
  const { sharing } = useFinance();
  const invites = useMyInvites();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (mode !== 'firebase' || !email) return null;
  if (!emailVerified) return null;
  if (!invites?.length) return null;

  async function accept(i: Invite) {
    setBusy(i.id);
    setError(null);
    try {
      await sharing.acceptInvite(i.businessId, i.id);
      router.navigate('/business');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t accept it.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Invitations for you">
      {invites.map((i, n) => (
        <View key={`${i.businessId}/${i.id}`}>
          {n > 0 ? <Divider /> : null}
          <View style={styles.member}>
            <View style={{ flex: 1, minWidth: 180 }}>
              <ThemedText numberOfLines={1}>{i.businessName || 'A business'}</ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                From {i.invitedByName || 'its owner'} · as {ROLE_LABELS[i.role].toLowerCase()}
              </ThemedText>
            </View>
            <Button size="sm" variant="primary" label="Accept" loading={busy === i.id} disabled={!!busy} onPress={() => accept(i)} />
          </View>
        </View>
      ))}
      <ThemedText type="caption">Accepting lets you open the business from your account. Your own money stays yours: they don’t see it.</ThemedText>
      <InlineError message={error} />
    </Card>
  );
}

const styles = StyleSheet.create({
  member: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap', paddingVertical: Spacing.two },
  memberActions: { flexDirection: 'row', alignItems: 'center', gap: Spacing.one, flexWrap: 'wrap' },
  section: { gap: Spacing.two },
  link: { gap: Spacing.two, padding: Spacing.three, borderRadius: 12, borderWidth: 1 },
  row: { flexDirection: 'row', gap: Spacing.two, flexWrap: 'wrap' },
});
