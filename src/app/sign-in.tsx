import { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/icon';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, Divider, InlineError, TextField } from '@/components/ui';
import { APP_NAME } from '@/constants/app';
import { Spacing } from '@/constants/theme';
import { authErrorMessage, useAuth } from '@/data/auth';
import { useTheme } from '@/hooks/use-theme';
import { MAX_NAME_LENGTH } from '@/lib/types';

type Mode = 'signIn' | 'signUp' | 'reset';

export default function SignInScreen() {
  const theme = useTheme();
  const { firebaseReady, signInWithEmail, signUpWithEmail, signInWithGoogle, resetPassword, enterDemo } = useAuth();
  const [mode, setMode] = useState<Mode>('signIn');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'email' | 'google' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function run(kind: 'email' | 'google', fn: () => Promise<void>) {
    setError(null);
    setNotice(null);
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
    if (mode === 'reset') {
      return run('email', async () => {
        await resetPassword(email);
        setNotice('If an account exists for that email, a reset link is on its way.');
      });
    }
    if (password.length < (mode === 'signUp' ? 8 : 1)) {
      return setError(mode === 'signUp' ? 'Use at least 8 characters for your password.' : 'Enter your password.');
    }
    return run('email', () => (mode === 'signUp' ? signUpWithEmail(name, email, password) : signInWithEmail(email, password)));
  }

  const heading = { signIn: 'Sign in', signUp: 'Create your account', reset: 'Reset your password' }[mode];

  return (
    <SafeAreaView style={[styles.flex, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.column}>
            <View style={styles.brand}>
              <View style={[styles.logo, { backgroundColor: theme.primary }]}>
                <Icon name="wallet" size={22} color={theme.onPrimary} />
              </View>
              <ThemedText type="title">{APP_NAME}</ThemedText>
              <ThemedText themeColor="textSecondary" style={{ textAlign: 'center' }}>
                Know what’s safe to spend — after bills and savings.
              </ThemedText>
            </View>

            {firebaseReady ? (
              <Card>
                <ThemedText type="subtitle" accessibilityRole="header">
                  {heading}
                </ThemedText>
                {mode === 'signUp' ? (
                  <TextField label="Name" value={name} onChangeText={setName} autoComplete="name" placeholder="What should we call you?" maxLength={MAX_NAME_LENGTH} />
                ) : null}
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
                {mode !== 'reset' ? (
                  <TextField
                    label="Password"
                    value={password}
                    onChangeText={setPassword}
                    secureTextEntry
                    autoComplete={mode === 'signUp' ? 'new-password' : 'current-password'}
                    hint={mode === 'signUp' ? 'At least 8 characters.' : undefined}
                    onSubmitEditing={submit}
                  />
                ) : null}

                <InlineError message={error} />
                {notice ? <ThemedText type="small">{notice}</ThemedText> : null}

                <Button
                  variant="primary"
                  label={{ signIn: 'Sign in', signUp: 'Create account', reset: 'Send reset link' }[mode]}
                  onPress={submit}
                  loading={busy === 'email'}
                  disabled={busy !== null}
                />

                {/* Google uses a popup, which only exists on web. Native needs its own OAuth flow. */}
                {mode !== 'reset' && Platform.OS === 'web' ? (
                  <>
                    <View style={styles.orRow}>
                      <View style={styles.flex}>
                        <Divider />
                      </View>
                      <ThemedText type="caption">or</ThemedText>
                      <View style={styles.flex}>
                        <Divider />
                      </View>
                    </View>
                    <Button
                      label="Continue with Google"
                      onPress={() => run('google', signInWithGoogle)}
                      loading={busy === 'google'}
                      disabled={busy !== null}
                    />
                  </>
                ) : null}

                <View style={styles.links}>
                  {mode === 'signIn' ? (
                    <>
                      <Button variant="ghost" size="sm" label="Create an account" onPress={() => setMode('signUp')} />
                      <Button variant="ghost" size="sm" label="Forgot password?" onPress={() => setMode('reset')} />
                    </>
                  ) : (
                    <Button variant="ghost" size="sm" label="Back to sign in" onPress={() => setMode('signIn')} />
                  )}
                </View>
              </Card>
            ) : (
              <Card>
                <ThemedText type="subtitle">Connect Firebase to save real data</ThemedText>
                <ThemedText themeColor="textSecondary">
                  This build has no Firebase project configured yet. Follow the setup steps in the project README, put your
                  web config in <ThemedText type="code">.env</ThemedText>, then restart the dev server.
                </ThemedText>
                <ThemedText themeColor="textSecondary">Meanwhile, you can explore every screen with sample data.</ThemedText>
              </Card>
            )}

            {!firebaseReady || __DEV__ ? (
              <View style={styles.demo}>
                <Button
                  variant={firebaseReady ? 'ghost' : 'primary'}
                  icon="sparkle"
                  label="Try the demo with sample data"
                  onPress={enterDemo}
                />
                <ThemedText type="caption" style={{ textAlign: 'center' }}>
                  Demo data stays in this browser only.
                </ThemedText>
              </View>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scroll: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.three },
  column: { width: '100%', maxWidth: 420, gap: Spacing.four, paddingVertical: Spacing.four },
  brand: { alignItems: 'center', gap: Spacing.two },
  logo: { width: 48, height: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  orRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  links: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: Spacing.two },
  demo: { alignItems: 'center', gap: Spacing.one },
});
