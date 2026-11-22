import { router, usePathname } from 'expo-router';
import { TabList, TabSlot, TabTrigger, Tabs, type TabListProps, type TabTriggerSlotProps } from 'expo-router/ui';
import { forwardRef, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { APP_NAME } from '@/constants/app';
import { Radius, Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { useMigrationRunning } from '@/data/business-actions';
import { useFinance } from '@/data/finance';
import { useOpenSharedFiles } from '@/data/pwa';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { isMac, keyLabel } from '@/hooks/use-shortcuts';
import { useTheme } from '@/hooks/use-theme';
import { landsOnBusiness } from '@/lib/members';

import { CommandPalette, openCommandPalette } from './command-palette';
import { Icon, type IconName } from './icon';
import { ClockPill } from './projects';
import { ThemedText } from './themed-text';
import { Badge, Button } from './ui';

/**
 * Responsive app frame: a sidebar on tablets/desktops, a bottom tab bar on
 * phones. Expo Router reads the TabTriggers statically, so every route is
 * declared here once and the nav item decides how to draw itself.
 */
export function AppShell() {
  const { hasSidebar } = useBreakpoint();
  const variant = hasSidebar ? 'sidebar' : 'bar';
  const { businesses, migration, accounts } = useFinance();
  const hasBusiness = businesses.length > 0;
  const migrating = useMigrationRunning(migration);
  // Web: files shared to the app while signed out wait until now.
  useOpenSharedFiles();
  // Someone who only keeps a business's books (no accounts of their own) starts on it, not on an empty Overview.
  // Once, as the app opens: after that the Overview is theirs to choose.
  const pathname = usePathname();
  const landed = useRef(false);
  useEffect(() => {
    if (landed.current) return;
    landed.current = true;
    if (pathname === '/' && landsOnBusiness(accounts, businesses)) router.replace('/business');
  }, [pathname, accounts, businesses]);

  return (
    <Tabs style={[styles.flex, { flexDirection: hasSidebar ? 'row' : 'column-reverse' }]}>
      <TabList asChild>
        <NavContainer variant={variant}>
          <TabTrigger name="index" href="/" asChild>
            <NavItem variant={variant} icon="home" label="Overview" shortLabel="Home" />
          </TabTrigger>
          <TabTrigger name="transactions" href="/transactions" asChild>
            <NavItem variant={variant} icon="transactions" label="Transactions" shortLabel="Activity" />
          </TabTrigger>
          <TabTrigger name="budget" href="/budget" asChild>
            <NavItem variant={variant} icon="budget" label="Budget" shortLabel="Budget" />
          </TabTrigger>
          <TabTrigger name="plan" href="/plan" asChild>
            {/* On phones, Plan is reached from the Overview, to keep the bar to six items. */}
            <NavItem variant={variant} icon="plan" label="Plan" shortLabel="Plan" hiddenInBar />
          </TabTrigger>
          <TabTrigger name="receipts" href="/receipts" asChild>
            {/* In the phone's bar: logging a receipt is done standing at the till. */}
            <NavItem variant={variant} icon="receipt" label="Receipts" shortLabel="Receipts" />
          </TabTrigger>
          <TabTrigger name="projects" href="/projects" asChild>
            {/* On phones, Projects is reached from the Overview (and the clock pill while one runs), to keep the bar to six items. */}
            <NavItem variant={variant} icon="clock" label="Projects" shortLabel="Projects" hiddenInBar />
          </TabTrigger>
          <TabTrigger name="shared" href="/shared" asChild>
            {/* On phones, Shared is reached from the Overview, to keep the bar to six items. */}
            <NavItem variant={variant} icon="people" label="Shared" shortLabel="Shared" hiddenInBar />
          </TabTrigger>
          <TabTrigger name="business" href="/business" asChild>
            {/* Only for someone who runs a business: six items still fit a phone's bar. */}
            <NavItem variant={variant} icon="business" label="Business" shortLabel="Business" hidden={!hasBusiness} />
          </TabTrigger>
          <TabTrigger name="invoices" href="/invoices" asChild>
            {/* Reached from the Business tab. */}
            <NavItem variant={variant} icon="transactions" label="Invoices" shortLabel="Invoices" hidden />
          </TabTrigger>
          <TabTrigger name="accounts" href="/accounts" asChild>
            <NavItem variant={variant} icon="accounts" label="Accounts" shortLabel="Accounts" />
          </TabTrigger>
          <TabTrigger name="import" href="/import" asChild>
            {/* On phones, Import is reached from Transactions/Accounts to keep the bar at 5 items. */}
            <NavItem variant={variant} icon="import" label="Import" shortLabel="Import" hiddenInBar />
          </TabTrigger>
          <TabTrigger name="settings" href="/settings" asChild>
            {/* On phones, Settings is the gear on the Overview, to keep the bar to six items with Receipts in it. */}
            <NavItem variant={variant} icon="settings" label="Settings" shortLabel="Settings" hiddenInBar />
          </TabTrigger>
          <TabTrigger name="open-questions" href="/open-questions" asChild>
            {/* Reached from Settings. */}
            <NavItem variant={variant} icon="info" label="Open questions" shortLabel="Questions" hidden />
          </TabTrigger>
        </NavContainer>
      </TabList>
      <TabSlot style={styles.flex} />
      <ClockPill />
      {migration && migrating ? <MigrationScreen step={migration.step} /> : null}
      <CommandPalette />
    </Tabs>
  );
}

/**
 * Over every screen while the businesses are moved into spaces of their own (migrateToSharedBusinesses): a change
 * made meanwhile might land in the old copy after it's been copied, and be left behind. On every device signed in,
 * as it follows the migration's progress document.
 */
function MigrationScreen({ step }: { step: string }) {
  const theme = useTheme();
  return (
    <View style={[StyleSheet.absoluteFill, styles.migrating, { backgroundColor: theme.background }]} accessibilityRole="alert" accessibilityLiveRegion="polite">
      <ActivityIndicator color={theme.text} />
      <ThemedText type="subtitle">Moving your businesses</ThemedText>
      <ThemedText type="small" themeColor="textSecondary" style={{ textAlign: 'center' }}>
        {step || 'Starting…'}
      </ThemedText>
      <ThemedText type="small" themeColor="textSecondary" style={{ textAlign: 'center', maxWidth: 420 }}>
        Each business is getting a space of its own. Nothing is deleted, and the app picks up where you were once it’s done.
      </ThemedText>
    </View>
  );
}

function NavContainer({ variant, children, style: _ignored, ...rest }: TabListProps & { variant: 'sidebar' | 'bar'; children: ReactNode }) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { user, mode, signOut } = useAuth();

  if (variant === 'bar') {
    return (
      <View
        {...rest}
        accessibilityRole="tablist"
        style={[
          styles.bar,
          {
            backgroundColor: theme.surface,
            borderTopColor: theme.border,
            paddingBottom: Math.max(insets.bottom, 6),
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}>
        {children}
      </View>
    );
  }

  return (
    // A phone held sideways has its notch on the left.
    <View {...rest} style={[styles.sidebar, { backgroundColor: theme.surface, borderRightColor: theme.border, paddingLeft: insets.left, width: SIDEBAR_WIDTH + insets.left }]}>
      <ScrollView contentContainerStyle={styles.sidebarScroll}>
        <View style={styles.brand}>
          <View style={[styles.logo, { backgroundColor: theme.primary }]}>
            <Icon name="wallet" size={18} color={theme.onPrimary} />
          </View>
          <ThemedText type="subtitle">{APP_NAME}</ThemedText>
        </View>
        <Pressable
          onPress={openCommandPalette}
          accessibilityRole="button"
          accessibilityLabel="Go to or do something"
          {...({ 'aria-keyshortcuts': isMac ? 'Meta+K' : 'Control+K' } as object)}
          style={({ pressed }) => [styles.jump, { borderColor: theme.borderStrong, backgroundColor: theme.surfaceRaised }, pressed && { opacity: 0.8 }]}>
          <Icon name="search" size={16} color={theme.textSecondary} />
          <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }}>
            Go to or do…
          </ThemedText>
          <ThemedText type="caption" themeColor="textMuted">
            {keyLabel('Mod+k')}
          </ThemedText>
        </Pressable>
        <View accessibilityRole="tablist" style={styles.sidebarItems}>
          {children}
        </View>
        <View style={[styles.sidebarFooter, { borderTopColor: theme.border }]}>
          {mode === 'demo' ? <Badge status="info" label="Demo mode · sample data" /> : null}
          <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
            {user?.email ?? user?.displayName}
          </ThemedText>
          <Button
            label={mode === 'demo' ? 'Exit demo' : 'Sign out'}
            icon="logout"
            size="sm"
            variant="ghost"
            onPress={signOut}
            style={{ alignSelf: 'flex-start', paddingHorizontal: 8 }}
          />
        </View>
      </ScrollView>
    </View>
  );
}

type NavItemProps = TabTriggerSlotProps & {
  variant: 'sidebar' | 'bar';
  icon: IconName;
  label: string;
  shortLabel: string;
  hiddenInBar?: boolean;
  /** Not shown at all. */
  hidden?: boolean;
};

const NavItem = forwardRef<View, NavItemProps>(function NavItem(
  { variant, icon, label, shortLabel, hiddenInBar, hidden, isFocused, style: _style, ...props },
  ref
) {
  const theme = useTheme();
  const [hovered, setHovered] = useState(false);

  if (hidden) return <View ref={ref} style={{ display: 'none' }} />;
  if (variant === 'bar') {
    if (hiddenInBar) return <View ref={ref} style={{ display: 'none' }} />;
    return (
      <Pressable
        ref={ref}
        {...props}
        accessibilityRole="tab"
        accessibilityState={{ selected: isFocused }}
        accessibilityLabel={label}
        style={styles.barItem}>
        <View style={[styles.barIcon, isFocused && { backgroundColor: theme.backgroundSelected }]}>
          <Icon name={icon} size={22} color={isFocused ? theme.text : theme.textSecondary} />
        </View>
        <ThemedText type="caption" themeColor={isFocused ? 'text' : 'textSecondary'} style={isFocused && { fontWeight: 700 }}>
          {shortLabel}
        </ThemedText>
      </Pressable>
    );
  }

  return (
    <Pressable
      ref={ref}
      {...props}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      accessibilityRole="tab"
      accessibilityState={{ selected: isFocused }}
      style={[
        styles.sideItem,
        (isFocused || hovered) && { backgroundColor: isFocused ? theme.backgroundSelected : theme.backgroundElement },
      ]}>
      <Icon name={icon} size={20} color={isFocused ? theme.text : theme.textSecondary} />
      <ThemedText type="default" themeColor={isFocused ? 'text' : 'textSecondary'} style={{ fontWeight: isFocused ? 600 : 500 }}>
        {label}
      </ThemedText>
    </Pressable>
  );
});

const SIDEBAR_WIDTH = 232;

const styles = StyleSheet.create({
  flex: { flex: 1 },
  migrating: { alignItems: 'center', justifyContent: 'center', gap: Spacing.three, padding: Spacing.four, zIndex: 10 },
  bar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 6,
  },
  barItem: { flex: 1, alignItems: 'center', gap: 2, minHeight: 52, justifyContent: 'center' },
  barIcon: { width: 56, height: 30, borderRadius: Radius.pill, alignItems: 'center', justifyContent: 'center' },
  sidebar: { width: SIDEBAR_WIDTH, borderRightWidth: StyleSheet.hairlineWidth },
  sidebarScroll: { flexGrow: 1, paddingVertical: Spacing.four, paddingHorizontal: Spacing.three, gap: Spacing.four },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: Spacing.two },
  logo: { width: 32, height: 32, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  jump: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 40, paddingHorizontal: 12, borderRadius: Radius.md, borderWidth: 1 },
  sidebarItems: { gap: 2, flexGrow: 1 },
  sideItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 42,
    paddingHorizontal: 12,
    borderRadius: Radius.md,
  },
  sidebarFooter: { gap: Spacing.two, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: Spacing.three },
});
