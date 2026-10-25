import { useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Radius, Spacing } from '@/constants/theme';
import { promptInstall, useInstallState, useUpdateAvailable } from '@/data/pwa';
import { useTheme } from '@/hooks/use-theme';

import { ThemedText } from './themed-text';
import { Button, Card } from './ui';

/**
 * Settings: install the web app. Chromium (Android, desktop) offers its own dialog; on iPhone and iPad
 * it's Share → Add to Home Screen. Hidden when running as the installed app, and in browsers that
 * offer neither.
 */
export function InstallCard() {
  const { standalone, canPrompt, ios, installed } = useInstallState();
  const [error, setError] = useState<string | null>(null);
  if (Platform.OS !== 'web' || standalone || (!canPrompt && !ios && !installed)) return null;

  return (
    <Card title="Install app">
      {installed ? (
        <ThemedText type="small" themeColor="textSecondary">
          Installed. Open Budget from your home screen or app list: it runs in its own window.
        </ThemedText>
      ) : canPrompt ? (
        <>
          <ThemedText type="small" themeColor="textSecondary">
            Add Budget to your home screen. It opens in its own window without the browser’s bars, and on Android you can share bank
            statements and receipts straight to it from other apps.
          </ThemedText>
          <Button
            label="Install app"
            icon="download"
            variant="primary"
            onPress={() => promptInstall().catch(() => setError('The browser didn’t open its install dialog. Use its menu: “Install app” or “Add to Home screen”.'))}
            style={{ alignSelf: 'flex-start' }}
          />
          {error ? (
            <ThemedText type="small" themeColor="textSecondary">
              {error}
            </ThemedText>
          ) : null}
        </>
      ) : (
        <ThemedText type="small" themeColor="textSecondary">
          To add Budget to your home screen, tap Share in the browser’s toolbar (the square with an arrow), then “Add to Home Screen”. It then
          opens in its own window without the browser’s bars.
        </ThemedText>
      )}
    </Card>
  );
}

/**
 * Shown when a newer build has been deployed than the one running: reloading loads it. Not automatic,
 * so a half-typed form isn't lost.
 */
export function UpdateBanner() {
  const available = useUpdateAvailable();
  const [dismissed, setDismissed] = useState(false);
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  if (Platform.OS !== 'web' || !available || dismissed) return null;

  return (
    <View pointerEvents="box-none" style={[styles.wrap, { top: insets.top + Spacing.three }]}>
      <View
        accessibilityRole="alert"
        style={[styles.banner, { backgroundColor: theme.surfaceRaised, borderColor: theme.borderStrong, shadowColor: '#000' }]}>
        <ThemedText type="small" style={{ flex: 1, minWidth: 160 }}>
          A new version of Budget is available.
        </ThemedText>
        <View style={styles.actions}>
          <Button size="sm" variant="ghost" label="Later" onPress={() => setDismissed(true)} />
          <Button size="sm" variant="primary" label="Reload" onPress={() => window.location.reload()} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: Spacing.three, right: Spacing.three, alignItems: 'center', zIndex: 1000 },
  banner: {
    width: '100%',
    maxWidth: 480,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.two,
    paddingVertical: Spacing.two,
    paddingHorizontal: Spacing.three,
    borderRadius: Radius.lg,
    borderWidth: 1,
    shadowOpacity: 0.15,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
  },
  actions: { flexDirection: 'row', gap: Spacing.one, marginLeft: 'auto' },
});
