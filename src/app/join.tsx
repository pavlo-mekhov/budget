import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/icon';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, InlineError, TextField } from '@/components/ui';
import { APP_NAME } from '@/constants/app';
import { Spacing } from '@/constants/theme';
import { authErrorMessage, useAuth } from '@/data/auth';
import { useTheme } from '@/hooks/use-theme';
import { joinParams, ROLE_HINTS, ROLE_LABELS } from '@/lib/members';
import type { Invite } from '@/lib/types';

/**
 * An invitation's link (/join?b=<business>&i=<invitation>, made by the inviteMember function). Opened signed in or
 * out: the person signs in or creates an account here, confirms their email address if it's a password account (the
 * invitation is only for that address, confirmed), then accepts, and lands on the Business tab.
 */
export default function JoinScreen() {
  const theme = useTheme();
  const params = useLocalSearchParams<{ b?: string; i?: string }>();
  const target = joinParams(params.b, params.i);
  const { status, mode, firebaseReady, emailVerified, verifying, signOut } = useAuth();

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
        <ThemedText themeColor="textSecondary">Joining a business needs a real account. Exit the demo, then sign in here.</ThemedText>
        <Button label="Exit demo" variant="primary" onPress={signOut} style={{ alignSelf: 'flex-start' }} />
      </Card>
    );
  } else if (!firebaseReady) {
    body = (
      <Card>
        <ThemedText type="subtitle">Not set up for accounts</ThemedText>
        <ThemedText themeColor="textSecondary">This build has no Firebase project configured, so it can’t open an invitation.</ThemedText>
      </Card>
    );
  } else if (status !== 'signedIn') {
    body = <SignInStep />;
  } else if (verifying) {
    // The account says the address is confirmed; the ID token, which the rules and acceptInvite read, is being
    // brought up to date. Neither step yet: the invitation would read as not theirs, or another link be emailed.
    body = (
      <Card>
        <ThemedText themeColor="textSecondary">Checking your account…</ThemedText>
      </Card>
    );
  } else if (!emailVerified) {
    body = <VerifyStep />;
  } else {
    body = <AcceptStep businessId={target.businessId} inviteId={target.inviteId} />;
  }

  return (
    <SafeAreaView style={[styles.flex, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.column}>
            <View style={styles.brand}>
              <View style={[styles.logo, { backgroundColor: theme.primary }]}>
                <Icon name="business" size={22} color={theme.onPrimary} />
              </View>
              <ThemedText type="title" style={styles.balanced}>
                Join a business in {APP_NAME}
              </ThemedText>
              <ThemedText themeColor="textSecondary" style={[styles.balanced, { textAlign: 'center' }]}>
                Its owner invited you to keep its books or read them. Your own money stays yours: they don’t see it.
              </ThemedText>
            </View>
            {body}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/** Signed out: sign in, or create an account, with the address the invitation was sent to. */
function SignInStep() {
  const { signInWithEmail, signUpWithEmail, signInWithGoogle } = useAuth();
  const [signUp, setSignUp] = useState(true);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'email' | 'google' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: 'email' | 'google', fn: () => Promise<void>) {
    setError(null);
    setBusy(kind);
    try {
      await fn();
    } catch (e) {
      setError(authErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  function submit() {
    if (!email.trim()) return setError('Enter your email.');
    if (password.length < (signUp ? 8 : 1)) return setError(signUp ? 'Use at least 8 characters for your password.' : 'Enter your password.');
    return run('email', () => (signUp ? signUpWithEmail(name, email, password) : signInWithEmail(email, password)));
  }

  return (
    <Card>
      <ThemedText type="subtitle" accessibilityRole="header">
        {signUp ? 'Create your account' : 'Sign in'}
      </ThemedText>
      <ThemedText type="small" themeColor="textSecondary">
        Use the email address the invitation was sent to.
      </ThemedText>
      {signUp ? <TextField label="Name" value={name} onChangeText={setName} autoComplete="name" placeholder="How the owner sees you" /> : null}
      <TextField
        label="Email"
        value={email}
        onChangeText={setEmail}
        autoCapitalize="none"
        autoComplete="email"
        keyboardType="email-address"
        inputMode="email"
        placeholder="you@example.com"
        onSubmitEditing={submit}
      />
      <TextField
        label="Password"
        value={password}
        onChangeText={setPassword}
        secureTextEntry
        autoComplete={signUp ? 'new-password' : 'current-password'}
        hint={signUp ? 'At least 8 characters.' : undefined}
        onSubmitEditing={submit}
      />
      <InlineError message={error} />
      <Button variant="primary" label={signUp ? 'Create account' : 'Sign in'} onPress={submit} loading={busy === 'email'} disabled={busy !== null} />
      {/* Google uses a popup, which only exists on web. Its address is confirmed already. */}
      {Platform.OS === 'web' ? (
        <Button label="Continue with Google" onPress={() => run('google', signInWithGoogle)} loading={busy === 'google'} disabled={busy !== null} />
      ) : null}
      <Button variant="ghost" size="sm" label={signUp ? 'I have an account: sign in' : 'Create an account instead'} onPress={() => setSignUp((v) => !v)} style={{ alignSelf: 'flex-start' }} />
    </Card>
  );
}

/**
 * A password account's address isn't confirmed yet: the link is emailed (once, as this opens; again on request), and
 * "I've confirmed it" reloads the account and gets a new token, which then says so.
 */
function VerifyStep() {
  const { email, sendVerification, refreshToken, signOut } = useAuth();
  const [busy, setBusy] = useState<'send' | 'check' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sent = useRef(false);

  async function send() {
    setBusy('send');
    setError(null);
    try {
      await sendVerification();
      setNotice(`We emailed a link to ${email}. Open it, then come back here.`);
    } catch (e) {
      setError(authErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    void send();
    // Once, as the step opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function check() {
    setBusy('check');
    setError(null);
    try {
      if (!(await refreshToken())) setError('It isn’t confirmed yet. Open the link in the email (check spam too), then try again.');
    } catch (e) {
      setError(authErrorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <ThemedText type="subtitle">Confirm your email</ThemedText>
      <ThemedText themeColor="textSecondary">
        The invitation is for one address, so first confirm that {email} is yours.
      </ThemedText>
      {notice ? <ThemedText type="small">{notice}</ThemedText> : null}
      <InlineError message={error} />
      <Button variant="primary" label="I’ve confirmed it" onPress={check} loading={busy === 'check'} disabled={busy !== null} />
      <View style={styles.row}>
        <Button size="sm" variant="ghost" label="Send the link again" onPress={send} loading={busy === 'send'} disabled={busy !== null} />
        <Button size="sm" variant="ghost" label="Use another account" onPress={signOut} disabled={busy !== null} />
      </View>
    </Card>
  );
}

/** Signed in, address confirmed: what the invitation is, and Accept. */
function AcceptStep({ businessId, inviteId }: { businessId: string; inviteId: string }) {
  const { root, email, signOut } = useAuth();
  const [invite, setInvite] = useState<Invite | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!root) return;
    let live = true;
    root.sharing.getInvite(businessId, inviteId).then((i) => live && setInvite(i));
    return () => {
      live = false;
    };
  }, [root, businessId, inviteId]);

  async function accept() {
    if (!root) return;
    setBusy(true);
    setError(null);
    try {
      await root.sharing.acceptInvite(businessId, inviteId);
      router.replace('/business');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t accept it. Check your connection and try again.');
      setBusy(false);
    }
  }

  const open = invite && invite.status === 'pending';
  return (
    <Card>
      {invite === undefined ? (
        <ThemedText themeColor="textSecondary">Opening the invitation…</ThemedText>
      ) : invite ? (
        <>
          <ThemedText type="subtitle">{invite.businessName || 'A business'}</ThemedText>
          <ThemedText>
            {invite.invitedByName || 'Its owner'} invited you as {ROLE_LABELS[invite.role].toLowerCase()}. {ROLE_HINTS[invite.role]}
          </ThemedText>
          {invite.status === 'accepted' ? <ThemedText type="small">It’s been accepted: open the app to see the business.</ThemedText> : null}
          {invite.status === 'revoked' ? <ThemedText type="small">The owner withdrew it. Ask them for a new one.</ThemedText> : null}
        </>
      ) : (
        // Not readable: another address's, withdrawn and deleted, or a link with a typo. Accepting says which.
        <ThemedText themeColor="textSecondary">
          This invitation isn’t for {email}, or isn’t there any more. If it was sent to another address, sign in with that one.
        </ThemedText>
      )}
      <InlineError message={error} />
      <View style={styles.row}>
        {invite?.status === 'accepted' ? (
          <Button variant="primary" label="Open the business" onPress={() => router.replace('/business')} />
        ) : (
          <Button variant="primary" label="Accept" icon="check" onPress={accept} loading={busy} disabled={busy || invite === undefined || (!!invite && !open)} />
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
