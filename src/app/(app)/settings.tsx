import { useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { useSheetConfirm } from '@/components/confirm';
import { groupColor } from '@/components/finance';
import { Icon } from '@/components/icon';
import { ThemedText } from '@/components/themed-text';
import { Badge, Button, Card, ChipGroup, Divider, InlineError, Screen, Sheet, TextField } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAuth } from '@/data/auth';
import { useFinance } from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';
import { GROUP_LABELS, GROUP_ORDER } from '@/lib/defaults';
import type { Category, CategoryGroup } from '@/lib/types';

export default function SettingsScreen() {
  const { mode, signOut } = useAuth();
  const { profile } = useFinance();

  return (
    <Screen title="Settings">
      <ProfileCard key={`${profile?.displayName ?? ''}|${(profile?.ownNames ?? []).join('|')}`} />

      <CategoriesCard />
      <RulesCard />

      <Card title="Session">
        {mode === 'demo' ? <Badge status="info" label="Exiting demo deletes the sample data from this browser" /> : null}
        <Button label={mode === 'demo' ? 'Exit demo' : 'Sign out'} icon="logout" onPress={signOut} style={{ alignSelf: 'flex-start' }} />
      </Card>
    </Screen>
  );
}

function ProfileCard() {
  const { user, mode } = useAuth();
  const { profile, store } = useFinance();
  const [name, setName] = useState(profile?.displayName ?? '');
  const [otherNames, setOtherNames] = useState((profile?.ownNames ?? []).join(', '));

  return (
    <Card title="Profile">
      <View style={styles.inline}>
        <TextField label="Your name" value={name} onChangeText={setName} style={{ flexGrow: 1, flexBasis: 220 }} />
        <Button
          label="Save"
          disabled={name.trim() === (profile?.displayName ?? '')}
          onPress={() => store.updateProfile({ displayName: name.trim() })}
        />
      </View>
      <View style={styles.inline}>
        <TextField
          label="Other names your bank shows for you"
          value={otherNames}
          onChangeText={setOtherNames}
          placeholder="e.g. your legal name, a business name"
          hint="Separate them with commas. An e-Transfer to or from any of your names counts as a transfer, not income or spending."
          style={{ flexGrow: 1, flexBasis: 220 }}
        />
        <Button
          label="Save"
          disabled={splitNames(otherNames).join('|') === (profile?.ownNames ?? []).join('|')}
          onPress={() => store.updateProfile({ ownNames: splitNames(otherNames) })}
        />
      </View>
      <ThemedText type="small" themeColor="textSecondary">
        {mode === 'demo' ? 'Demo mode: sample data saved in this browser only.' : `Signed in as ${user?.email ?? user?.displayName}`}
      </ThemedText>
    </Card>
  );
}

const splitNames = (s: string) => s.split(',').map((n) => n.trim()).filter(Boolean);

function CategoriesCard() {
  const theme = useTheme();
  const { categories, store } = useFinance();
  const [editing, setEditing] = useState<Category | 'new' | null>(null);

  return (
    <Card title="Categories" action={<Button size="sm" icon="add" label="Add" onPress={() => setEditing('new')} />}>
      <ThemedText type="small" themeColor="textSecondary">
        Each category belongs to a group. Needs, wants and savings drive the 50/30/20 split; transfers (like paying off your
        credit card) are ignored so they aren’t counted twice.
      </ThemedText>
      {GROUP_ORDER.map((g) => {
        const list = categories.filter((c) => c.group === g);
        return (
          <View key={g} style={{ gap: 4 }}>
            <ThemedText type="label">{GROUP_LABELS[g]}</ThemedText>
            <View style={styles.categoryWrap}>
              {list.map((c) => (
                <Pressable
                  key={c.id}
                  onPress={() => setEditing(c)}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit ${c.name}`}
                  style={({ pressed }) => [styles.categoryChip, { borderColor: theme.borderStrong, backgroundColor: theme.surfaceRaised }, pressed && { opacity: 0.8 }]}>
                  <View style={[styles.dot, { backgroundColor: groupColor(theme, g) }]} />
                  <ThemedText type="small">{c.name}</ThemedText>
                  <Icon name="edit" size={12} color={theme.textMuted} />
                </Pressable>
              ))}
            </View>
          </View>
        );
      })}
      <CategoryEditor
        category={editing === 'new' ? null : editing}
        visible={editing !== null}
        nextOrder={categories.length}
        onClose={() => setEditing(null)}
        onDelete={(c) => store.deleteCategory(c.id)}
      />
    </Card>
  );
}

interface CategoryEditorProps {
  category: Category | null;
  visible: boolean;
  nextOrder: number;
  onClose: () => void;
  onDelete: (c: Category) => Promise<void>;
}

function CategoryEditor(props: CategoryEditorProps) {
  if (!props.visible) return null;
  return <CategoryForm key={props.category?.id ?? 'new'} {...props} />;
}

function CategoryForm({ category, visible, nextOrder, onClose, onDelete }: CategoryEditorProps) {
  const { store } = useFinance();
  const [confirmFooter, confirm] = useSheetConfirm();
  const [name, setName] = useState(category?.name ?? '');
  const [group, setGroup] = useState<CategoryGroup>(category?.group ?? 'wants');
  const [error, setError] = useState<string | null>(null);
  // Each save of a new category creates a document, so a double tap mustn't save twice.
  const saving = useRef(false);

  async function save() {
    if (saving.current) return;
    if (!name.trim()) return setError('Give the category a name.');
    saving.current = true;
    try {
      await store.saveCategory({
        id: category?.id,
        name: name.trim(),
        group,
        monthlyLimitCents: category?.monthlyLimitCents ?? null,
        order: category?.order ?? nextOrder,
      });
      onClose();
    } catch (e) {
      saving.current = false;
      setError(e instanceof Error ? e.message : 'Could not save.');
    }
  }

  async function remove() {
    if (!category) return;
    const ok = await confirm({
      title: `Delete “${category.name}”?`,
      message: 'Transactions in this category become uncategorized, and rules that point to it are removed.',
      confirmLabel: 'Delete category',
      destructive: true,
    });
    if (!ok) return;
    try {
      await onDelete(category);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not delete.');
    }
  }

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      title={category ? 'Edit category' : 'New category'}
      footer={
        confirmFooter ?? (
          <>
            {category ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} style={{ marginRight: 'auto' }} /> : null}
            <Button label="Cancel" onPress={onClose} />
            <Button label="Save" variant="primary" onPress={save} />
          </>
        )
      }>
      <TextField label="Name" value={name} onChangeText={setName} placeholder="e.g. Pet care" autoFocus />
      <ChipGroup label="Group" options={GROUP_ORDER.map((g) => ({ value: g, label: GROUP_LABELS[g] }))} value={group} onChange={setGroup} />
      <InlineError message={error} />
    </Sheet>
  );
}

function RulesCard() {
  const { rules, categoriesById, store } = useFinance();
  const sorted = [...rules].sort((a, b) => a.pattern.localeCompare(b.pattern));
  return (
    <Card title="Learned rules">
      <ThemedText type="small" themeColor="textSecondary">
        Created when you re-categorize a transaction and choose “Remember”. Rules beat the built-in merchant list.
      </ThemedText>
      {sorted.length === 0 ? (
        <ThemedText themeColor="textMuted">No rules yet.</ThemedText>
      ) : (
        <View>
          {sorted.map((r, i) => (
            <View key={r.id}>
              {i > 0 ? <Divider /> : null}
              <View style={styles.ruleRow}>
                <ThemedText type="code" style={{ flexShrink: 1 }}>
                  {r.pattern}
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary" style={{ flex: 1 }} numberOfLines={1}>
                  → {categoriesById.get(r.categoryId)?.name ?? 'Deleted category'}
                </ThemedText>
                <Button size="sm" variant="ghost" icon="delete" accessibilityLabel={`Delete rule ${r.pattern}`} onPress={() => store.deleteRule(r.id)} />
              </View>
            </View>
          ))}
        </View>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'flex-end', gap: Spacing.two, flexWrap: 'wrap' },
  categoryWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  categoryChip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 34, paddingHorizontal: 10, borderRadius: 999, borderWidth: 1 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  ruleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 4 },
});
