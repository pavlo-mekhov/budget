import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useEffect } from 'react';
import { ActivityIndicator, View } from 'react-native';

import { UpdateBanner } from '@/components/pwa';
import { Colors } from '@/constants/theme';
import { AuthProvider, useAuth } from '@/data/auth';
import { startPwa } from '@/data/pwa';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useTheme } from '@/hooks/use-theme';

SplashScreen.preventAutoHideAsync();
// Web: the install prompt and service worker (a no-op elsewhere). Early, as the prompt fires once.
startPwa();

export default function RootLayout() {
  const scheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
  const navTheme = {
    ...base,
    colors: { ...base.colors, background: Colors[scheme].background, card: Colors[scheme].surface, text: Colors[scheme].text, border: Colors[scheme].border },
  };

  return (
    <ThemeProvider value={navTheme}>
      <AuthProvider>
        <RootNavigator />
        <UpdateBanner />
      </AuthProvider>
    </ThemeProvider>
  );
}

function RootNavigator() {
  const { status } = useAuth();
  const theme = useTheme();

  useEffect(() => {
    if (status !== 'loading') SplashScreen.hideAsync();
  }, [status]);

  if (status === 'loading') {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.background }}>
        <ActivityIndicator color={theme.text} />
      </View>
    );
  }

  const signedIn = status === 'signedIn';
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="(app)" />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="sign-in" />
      </Stack.Protected>
      {/* An invitation's link: opened signed in or out (it signs in there), so it isn't guarded. Last, so it's never the anchor. */}
      <Stack.Screen name="join" />
      {/* A shared group's link, the same way. */}
      <Stack.Screen name="join-group" />
      {/* Where an AI app sends the person to allow it to read their budget (README, "Connector"), the same way. */}
      <Stack.Screen name="connect" />
    </Stack>
  );
}
