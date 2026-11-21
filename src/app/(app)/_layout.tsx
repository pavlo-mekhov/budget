import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AppShell } from '@/components/app-shell';
import { SharedCategories } from '@/components/group-bank';
import { Icon } from '@/components/icon';
import { ThemedText } from '@/components/themed-text';
import { Button, InlineError, Loading, Skeleton, SkeletonCard } from '@/components/ui';
import { UndoProvider } from '@/components/undo-toast';
import { APP_NAME } from '@/constants/app';
import { Radius, Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { FinanceProvider, useFinance } from '@/data/finance';
import { GroupsProvider } from '@/data/groups';
import { ProjectsProvider } from '@/data/projects';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';

export default function AppLayout() {
  return (
    <FinanceProvider>
      <ReadyGate />
    </FinanceProvider>
  );
}

function ReadyGate() {
  const { ready, setupError, retrySetup } = useFinance();
  const { signOut } = useAuth();
  const theme = useTheme();
  if (!ready) {
    if (!setupError) return <ShellSkeleton />;
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.three, backgroundColor: theme.background }}>
        <View style={{ width: '100%', maxWidth: 420, gap: Spacing.three }}>
          <InlineError message={setupError} />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two }}>
            <Button label="Try again" variant="primary" onPress={retrySetup} />
            <Button label="Sign out" variant="ghost" onPress={signOut} />
          </View>
        </View>
      </View>
    );
  }
  // The undo toast sits over every screen; so does a running clock (ProjectsProvider).
  return (
    <UndoProvider>
      <ProjectsProvider>
        <GroupsProvider>
          <SharedCategories />
          <AppShell />
        </GroupsProvider>
      </ProjectsProvider>
    </UndoProvider>
  );
}

/**
 * The app's frame while the profile and accounts load: the sidebar or the tab bar where AppShell puts them, and
 * a screen's title and cards, so the app arrives in place rather than after a spinner.
 */
function ShellSkeleton() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { hasSidebar, isCompact } = useBreakpoint();
  const pad = isCompact ? Spacing.three : Spacing.five;

  const nav = hasSidebar ? (
    <View
      style={[
        styles.sidebar,
        { width: 232 + insets.left, paddingLeft: Spacing.three + insets.left, backgroundColor: theme.surface, borderRightColor: theme.border },
      ]}>
      <View style={styles.brand}>
        <View style={[styles.logo, { backgroundColor: theme.primary }]}>
          <Icon name="wallet" size={18} color={theme.onPrimary} />
        </View>
        <ThemedText type="subtitle">{APP_NAME}</ThemedText>
      </View>
      {Array.from({ length: 7 }, (_, i) => (
        <View key={i} style={styles.sideItem}>
          <Skeleton width={20} height={20} radius={Radius.sm} />
          <Skeleton width={70 + ((i * 23) % 40)} height={14} />
        </View>
      ))}
    </View>
  ) : (
    <View style={[styles.bar, { backgroundColor: theme.surface, borderTopColor: theme.border, paddingBottom: Math.max(insets.bottom, 6) }]}>
      {Array.from({ length: 6 }, (_, i) => (
        <View key={i} style={styles.barItem}>
          <Skeleton width={30} height={22} radius={Radius.pill} />
          <Skeleton width={40} height={10} />
        </View>
      ))}
    </View>
  );

  return (
    <Loading
      label="Loading your budget"
      style={[styles.frame, { flexDirection: hasSidebar ? 'row' : 'column-reverse', backgroundColor: theme.background }]}>
      {nav}
      <View style={styles.main}>
        <View style={[styles.content, { padding: pad, paddingTop: pad + insets.top }]}>
          <Skeleton width={180} height={30} radius={Radius.md} />
          <SkeletonCard lines={3} />
          <SkeletonCard lines={5} hero={false} />
        </View>
      </View>
    </Loading>
  );
}

const styles = StyleSheet.create({
  frame: { flex: 1 },
  sidebar: { paddingVertical: Spacing.four, paddingRight: Spacing.three, gap: 2, borderRightWidth: StyleSheet.hairlineWidth },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: Spacing.two, marginBottom: Spacing.four },
  logo: { width: 32, height: 32, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  sideItem: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 42, paddingHorizontal: 12 },
  bar: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 6 },
  barItem: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 4, minHeight: 52 },
  main: { flex: 1, alignItems: 'center' },
  content: { width: '100%', maxWidth: 1200, gap: Spacing.three },
});
