import { useState } from 'react';
import { Platform } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Button, Card, InlineError, TextField } from '@/components/ui';
import { authErrorMessage, useAuth } from '@/data/auth';

/**
 * Signed out, on an invitation's screen: sign in, or create an account, there and then. `note`: which address to use.
 * `namePlaceholder`: who'll see the name given. `signInFirst`: opens on signing in (for someone who has an account
 * already, as connecting an app needs one with money in it), not on creating one.
 */
export function SignInStep({ note, namePlaceholder, signInFirst = false }: { note: string; namePlaceholder: string; signInFirst?: boolean }) {
  const { signInWithEmail, signUpWithEmail, signInWithGoogle } = useAuth();
  const [signUp, setSignUp] = useState(!signInFirst);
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
        {note}
      </ThemedText>
      {signUp ? <TextField label="Name" value={name} onChangeText={setName} autoComplete="name" placeholder={namePlaceholder} /> : null}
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
      {/* Google uses a popup, which only exists on web. */}
      {Platform.OS === 'web' ? <Button label="Continue with Google" onPress={() => run('google', signInWithGoogle)} loading={busy === 'google'} disabled={busy !== null} /> : null}
      <Button variant="ghost" size="sm" label={signUp ? 'I have an account: sign in' : 'Create an account instead'} onPress={() => setSignUp((v) => !v)} style={{ alignSelf: 'flex-start' }} />
    </Card>
  );
}
