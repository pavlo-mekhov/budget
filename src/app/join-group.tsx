import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/icon';
import { SignInStep } from '@/components/sign-in-step';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, InlineError } from '@/components/ui';
import { APP_NAME } from '@/constants/app';
import { Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { useTheme } from '@/hooks/use-theme';
import { joinGroupParams, linkOpen, type JoinLink } from '@/lib/groups';

/**
 * A shared group's join link (/join-group?g=<group>&t=<token>, made by the createGroupLink function). Opened signed in
 * or out: the person signs in or creates an account here, then joins as the person the link is for, and lands on
 * the group. Unlike a business's invitation it isn't tied to an address: the link itself is the invitation.
 */
export default function JoinGroupScreen() {
  const theme = useTheme();
  const params = useLocalSearchParams<{ g?: string; t?: string }>();
  const target = joinGroupParams(params.g, params.t);
  const { status, mode, firebaseReady, signOut } = useAuth();

  let body: ReactNode;
  if (!target) {
    body = (
      <Card>
        <ThemedText type="subtitle">This link isn’t complete</ThemedText>
        <ThemedText themeColor="textSecondary">Open the whole link you were sent, or ask for a new one.</ThemedText>
        <Button label="Open the app" onPress={() => router.replace('/')} style={{ alignSelf: 'flex-start' }} />
      </Card>
    );
  } else if (mode === 'demo') {
    body = (
      <Card>
        <ThemedText type="subtitle">You’re in the demo</ThemedText>
        <ThemedText themeColor="textSecondary">Joining a group needs a real account. Exit the demo, then sign in here.</ThemedText>
        <Button label="Exit demo" variant="primary" onPress={signOut} style={{ alignSelf: 'flex-start' }} />
      </Card>
    );
  } else if (!firebaseReady) {
    body = (
      <Card>
        <ThemedText type="subtitle">Not set up for accounts</ThemedText>
        <ThemedText themeColor="textSecondary">This build has no Firebase project configured, so it can’t open a group’s link.</ThemedText>
      </Card>
    );
  } else if (status !== 'signedIn') {
    body = <SignInStep note="Any email address: the link is your invitation." namePlaceholder="How the others see you" />;
  } else {
    body = <JoinStep groupId={target.groupId} token={target.token} />;
  }

  return (
    <SafeAreaView style={[styles.flex, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.column}>
            <View style={styles.brand}>
              <View style={[styles.logo, { backgroundColor: theme.primary }]}>
                <Icon name="people" size={22} color={theme.onPrimary} />
              </View>
              <ThemedText type="title" style={styles.balanced}>
                Share costs in {APP_NAME}
              </ThemedText>
              <ThemedText themeColor="textSecondary" style={[styles.balanced, { textAlign: 'center' }]}>
                You were invited to a shared group: add what you pay, see what you owe. Your own money stays yours: they don’t see it.
              </ThemedText>
            </View>
            {body}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/** Signed in: what the link is for, and Join. */
function JoinStep({ groupId, token }: { groupId: string; token: string }) {
  const { root, signOut } = useAuth();
  const [link, setLink] = useState<JoinLink | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now] = useState(() => Date.now());

  useEffect(() => {
    if (!root) return;
    let live = true;
    root.groups.getJoinLink(groupId, token).then((l) => live && setLink(l));
    return () => {
      live = false;
    };
  }, [root, groupId, token]);

  async function join() {
    if (!root) return;
    setBusy(true);
    setError(null);
    try {
      const joined = await root.groups.joinGroup(groupId, token);
      router.replace({ pathname: '/shared', params: { id: joined.groupId } });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t join. Check your connection and try again.');
      setBusy(false);
    }
  }

  const usable = !!link && linkOpen(link, now);
  return (
    <Card>
      {link === undefined ? (
        <ThemedText themeColor="textSecondary">Opening the link…</ThemedText>
      ) : link ? (
        <>
          <ThemedText type="subtitle">{link.groupName || 'A shared group'}</ThemedText>
          <ThemedText>
            {link.invitedByName || 'Someone'} invited you to join as {link.partyName || 'a member'}.
          </ThemedText>
          {link.status === 'used' ? <ThemedText type="small">This link has been used. If that was you, open the app to see the group; if not, ask for a new one.</ThemedText> : null}
          {link.status === 'revoked' ? <ThemedText type="small">It was withdrawn. Ask for a new one.</ThemedText> : null}
          {link.status === 'open' && !usable ? <ThemedText type="small">It has expired. Ask for a new one.</ThemedText> : null}
        </>
      ) : (
        <ThemedText themeColor="textSecondary">This link isn’t there any more. Ask whoever sent it for a new one.</ThemedText>
      )}
      <InlineError message={error} />
      <View style={styles.row}>
        {link?.status === 'used' ? (
          <Button variant="primary" label="Open Shared" onPress={() => router.replace('/shared')} />
        ) : (
          <Button variant="primary" label="Join" icon="check" onPress={join} loading={busy} disabled={busy || !usable} />
        )}
        <Button variant="ghost" label="Not now" onPress={() => router.replace('/')} disabled={busy} />
        <Button variant="ghost" label="Use another account" onPress={signOut} disabled={busy} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scroll: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.three },
  column: { width: '100%', maxWidth: 440, gap: Spacing.four, paddingVertical: Spacing.four },
  brand: { alignItems: 'center', gap: Spacing.two },
  logo: { width: 48, height: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  balanced: { textAlign: 'center', ...(Platform.OS === 'web' ? ({ textWrap: 'balance' } as object) : null) },
});
