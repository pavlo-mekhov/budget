import { router } from 'expo-router';
import { StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Button, Card, Divider, Screen } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { OPEN_QUESTION_GROUPS, OPEN_QUESTIONS } from '@/lib/open-questions';

/**
 * Everything still undecided or unchecked (open-questions.ts), by group, read-only. Reached from Settings.
 */
export default function OpenQuestionsScreen() {
  const back = <Button size="sm" icon="chevronLeft" label="Settings" onPress={() => router.navigate('/settings')} />;

  return (
    <Screen title="Open questions" subtitle={`${OPEN_QUESTIONS.length} still open`} actions={back}>
      <ThemedText type="small" themeColor="textSecondary">
        These are things the app assumes or hasn’t been able to check. Tell Claude when one is settled and it’ll update the app and remove it here.
      </ThemedText>
      {OPEN_QUESTION_GROUPS.map((group) => {
        const items = OPEN_QUESTIONS.filter((q) => q.group === group.id);
        if (!items.length) return null;
        return (
          <Card key={group.id} title={`${group.title} (${items.length})`}>
            {items.map((q, i) => (
              <View key={q.id} style={{ gap: Spacing.three }}>
                {i > 0 ? <Divider /> : null}
                <View style={styles.item}>
                  <ThemedText type="smallBold">{q.title}</ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    {q.detail}
                  </ThemedText>
                  {q.link ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      label={`Open ${q.link.label}`}
                      onPress={() => router.navigate(q.link!.path)}
                      style={styles.link}
                    />
                  ) : null}
                </View>
              </View>
            ))}
          </Card>
        );
      })}
    </Screen>
  );
}

const styles = StyleSheet.create({
  item: { gap: 4 },
  link: { alignSelf: 'flex-start', paddingHorizontal: 8, marginLeft: -8 },
});
