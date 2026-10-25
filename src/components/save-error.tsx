import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Radius, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

import { ThemedText } from './themed-text';
import { Button, StatusIcon } from './ui';

/**
 * Web: a write the server turned down after the screen had moved on (WriteNotices.onRejected), so the
 * change that reverted doesn't just vanish. Stays until dismissed. iOS and Android use an Alert instead,
 * which shows over an open Sheet.
 */
export function SaveErrorBanner({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  if (!message) return null;

  return (
    <View pointerEvents="box-none" style={[styles.wrap, { top: insets.top + Spacing.three }]}>
      <View accessibilityRole="alert" style={[styles.banner, { backgroundColor: theme.surfaceRaised, borderColor: theme.critical, shadowColor: '#000' }]}>
        <StatusIcon status="critical" size={18} />
        <ThemedText type="small" style={{ flex: 1, minWidth: 160 }}>
          {message}
        </ThemedText>
        <Button size="sm" variant="ghost" label="Dismiss" onPress={onDismiss} style={{ marginLeft: 'auto' }} />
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
});
