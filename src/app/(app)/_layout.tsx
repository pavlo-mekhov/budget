import { ActivityIndicator, View } from 'react-native';

import { AppShell } from '@/components/app-shell';
import { Button, InlineError } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { FinanceProvider, useFinance } from '@/data/finance';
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
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.three, backgroundColor: theme.background }}>
        {setupError ? (
          <View style={{ width: '100%', maxWidth: 420, gap: Spacing.three }}>
            <InlineError message={setupError} />
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two }}>
              <Button label="Try again" variant="primary" onPress={retrySetup} />
              <Button label="Sign out" variant="ghost" onPress={signOut} />
            </View>
          </View>
        ) : (
          <ActivityIndicator color={theme.text} />
        )}
      </View>
    );
  }
  return <AppShell />;
}
