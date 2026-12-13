import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { KeyboardAvoidingView, Linking, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Icon } from '@/components/icon';
import { SignInStep } from '@/components/sign-in-step';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, InlineError, Loading, Skeleton } from '@/components/ui';
import { APP_NAME } from '@/constants/app';
import { Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { approveConnect, denyConnect, getConnectRequest, isTooManyConnections, type ConnectRequest } from '@/data/connector';
import { useTheme } from '@/hooks/use-theme';

/** The ID the authorization server's link carries (connector/src/oauth/http.ts, handleAuthorize). */
const REQUEST_ID = /^[A-Za-z0-9_-]{43}$/;

/**
 * Where an AI app (Claude, or another that speaks MCP) sends the person to allow it to read their budget
 * (/connect?request=…, from the connector's /oauth/authorize). Opened signed in or out: they sign in here, see who's
 * asking and what it may do, and allow or deny. Either way they're sent back to the app.
 */
export default function ConnectScreen() {
  const theme = useTheme();
  const params = useLocalSearchParams<{ request?: string }>();
  const request = typeof params.request === 'string' && REQUEST_ID.test(params.request) ? params.request : null;
  const { status, mode, firebaseReady, signOut } = useAuth();

  let body: ReactNode;
  if (!request) {
    body = (
      <Card>
        <ThemedText type="subtitle">This link isn’t complete</ThemedText>
        <ThemedText themeColor="textSecondary">Go back to the app you’re connecting and start again from there.</ThemedText>
      </Card>
    );
  } else if (mode === 'demo') {
    body = (
      <Card>
        <ThemedText type="subtitle">You’re in the demo</ThemedText>
        <ThemedText themeColor="textSecondary">Connecting an app needs a real account. Exit the demo, then sign in here.</ThemedText>
        <Button label="Exit demo" variant="primary" onPress={signOut} style={{ alignSelf: 'flex-start' }} />
      </Card>
    );
  } else if (!firebaseReady) {
    body = (
      <Card>
        <ThemedText type="subtitle">Not set up for accounts</ThemedText>
        <ThemedText themeColor="textSecondary">This build has no Firebase project configured, so it can’t connect an app.</ThemedText>
      </Card>
    );
  } else if (status !== 'signedIn') {
    body = <SignInStep note="Sign in to the account whose budget the app will read." namePlaceholder="Your name" signInFirst />;
  } else {
    body = <ConsentStep request={request} />;
  }

  return (
    <SafeAreaView style={[styles.flex, { backgroundColor: theme.background }]}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.column}>
            <View style={styles.brand}>
              <View style={[styles.logo, { backgroundColor: theme.primary }]}>
                <Icon name="sparkle" size={22} color={theme.onPrimary} />
              </View>
              <ThemedText type="title" style={styles.balanced}>
                Connect an app to {APP_NAME}
              </ThemedText>
            </View>
            {body}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

/** Sends the person back to the app that asked (its redirect URI, with the answer). */
function goBack(url: string) {
  if (Platform.OS === 'web') window.location.assign(url);
  else void Linking.openURL(url);
}

/** Signed in: who's asking, what it may do, Allow or Deny. */
function ConsentStep({ request }: { request: string }) {
  const { email, signOut } = useAuth();
  const theme = useTheme();
  const [info, setInfo] = useState<ConnectRequest | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // At the most connected apps there can be: the way to Settings, to disconnect one (this request waits).
  const [full, setFull] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    let live = true;
    getConnectRequest(request).then(
      (i) => live && setInfo(i),
      (e: Error) => {
        if (!live) return;
        setInfo(null);
        setLoadError(e.message);
      }
    );
    return () => {
      live = false;
    };
  }, [request]);

  async function answer(kind: 'allow' | 'deny') {
    if (!info) return;
    setBusy(kind);
    setError(null);
    setFull(false);
    try {
      const url = kind === 'allow' ? await approveConnect(request, info.scopes.map((s) => s.id)) : await denyConnect(request);
      setLeaving(true);
      goBack(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t answer it. Check your connection and try again.');
      setFull(isTooManyConnections(e));
      setBusy(null);
    }
  }

  if (info === undefined) {
    // Shaped like the card that comes: a heading, two lines, a list, the buttons.
    return (
      <Card>
        <Loading label="Opening the request" style={{ gap: Spacing.two }}>
          <Skeleton width="70%" height={22} />
          <Skeleton width="90%" />
          <Skeleton width="60%" />
          <Skeleton width="100%" height={48} style={{ marginTop: Spacing.two }} />
          <Skeleton width={180} height={40} style={{ marginTop: Spacing.two }} />
        </Loading>
      </Card>
    );
  }

  if (!info) {
    return (
      <Card>
        <ThemedText type="subtitle">This request can’t be opened</ThemedText>
        <ThemedText themeColor="textSecondary">{loadError}</ThemedText>
      </Card>
    );
  }

  if (leaving) {
    return (
      <Card>
        <ThemedText type="subtitle">Taking you back to {info.clientName}…</ThemedText>
        <ThemedText themeColor="textSecondary">If nothing happens, go back to it yourself: it has the answer.</ThemedText>
      </Card>
    );
  }

  return (
    <Card>
      <ThemedText type="subtitle" accessibilityRole="header" style={styles.heading}>
        {info.clientName} wants to read your budget
      </ThemedText>
      {info.clientHost ? (
        <ThemedText themeColor="textSecondary">
          Its details come from <ThemedText style={styles.strong}>{info.clientHost}</ThemedText>. When you answer, you go back to{' '}
          <ThemedText style={styles.strong}>{info.returnsTo}</ThemedText>.
        </ThemedText>
      ) : (
        <>
          <Badge status="warning" label="This app named itself: the name isn’t checked" />
          <ThemedText themeColor="textSecondary">
            When you answer, you go back to <ThemedText style={styles.strong}>{info.returnsTo}</ThemedText>. Only allow it if you started connecting it yourself, just now.
          </ThemedText>
        </>
      )}

      <View style={[styles.scopes, { borderColor: theme.border }]}>
        <ThemedText type="small" themeColor="textSecondary">
          It will be able to:
        </ThemedText>
        {info.scopes.map((s) => (
          <View key={s.id} style={styles.scope}>
            <Icon name="check" size={18} color={theme.text} />
            <ThemedText style={styles.flex}>{s.label}</ThemedText>
          </View>
        ))}
      </View>

      <ThemedText type="small" themeColor="textSecondary" style={styles.pretty}>
        It reads as {email ?? 'you'}: what you can see in {APP_NAME}, and nothing more. It can’t change anything. Disconnect it any time in Settings, Connected apps.
      </ThemedText>

      <InlineError message={error} />
      {full ? <Button label="Open Settings" icon="settings" onPress={() => router.push('/settings')} style={{ alignSelf: 'flex-start' }} /> : null}
      <View style={styles.row}>
        <Button variant="primary" label="Allow" icon="check" onPress={() => answer('allow')} loading={busy === 'allow'} disabled={busy !== null} />
        <Button label="Deny" onPress={() => answer('deny')} loading={busy === 'deny'} disabled={busy !== null} />
        <Button variant="ghost" label="Use another account" onPress={signOut} disabled={busy !== null} />
      </View>
    </Card>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scroll: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.three },
  column: { width: '100%', maxWidth: 480, gap: Spacing.four, paddingVertical: Spacing.four },
  brand: { alignItems: 'center', gap: Spacing.two },
  logo: { width: 48, height: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  scopes: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: Spacing.three, gap: Spacing.two },
  scope: { flexDirection: 'row', gap: Spacing.two, alignItems: 'flex-start' },
  strong: { fontWeight: '600' },
  balanced: { textAlign: 'center', ...(Platform.OS === 'web' ? ({ textWrap: 'balance' } as object) : null) },
  heading: Platform.OS === 'web' ? ({ textWrap: 'balance' } as object) : {},
  pretty: Platform.OS === 'web' ? ({ textWrap: 'pretty' } as object) : {},
});
