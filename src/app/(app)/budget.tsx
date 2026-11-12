import { useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { CategorySpendRow, groupColor, MonthSwitcher } from '@/components/finance';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, ChipGroup, Grid, InlineError, Meter, Screen, Sheet, TextField } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useFinance, useMonthOverview } from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';
import { targetsAreValid } from '@/lib/budget';
import { monthKey, todayISO } from '@/lib/dates';
import { GROUP_LABELS } from '@/lib/defaults';
import { centsToInput, formatMoney, parseUserMoney } from '@/lib/money';
import { SPENDING_GROUPS, type BudgetTargets, type Category, type Profile } from '@/lib/types';

const PRESETS: { label: string; targets: BudgetTargets }[] = [
  { label: '50 / 30 / 20', targets: { needs: 50, wants: 30, savings: 20 } },
  { label: '60 / 20 / 20', targets: { needs: 60, wants: 20, savings: 20 } },
  { label: '70 / 20 / 10', targets: { needs: 70, wants: 20, savings: 10 } },
];

export default function BudgetScreen() {
  const theme = useTheme();
  const { categories, profile } = useFinance();
  const [month, setMonth] = useState(() => monthKey(todayISO()));
  const overview = useMonthOverview(month);
  const [editingLimit, setEditingLimit] = useState<Category | null>(null);

  const spentById = useMemo(() => new Map(overview?.summary.byCategory.map((c) => [c.category.id, c.spentCents]) ?? []), [overview]);

  return (
    <Screen title="Budget" subtitle="Split take-home pay into needs, wants and savings." actions={<MonthSwitcher month={month} onChange={setMonth} />}>
      {/* Remount when the saved plan changes so the form starts from it. */}
      {profile ? (
        <PlanCard
          key={[profile.monthlyIncomeCents, profile.targets.needs, profile.targets.wants, profile.targets.savings].join('|')}
          profile={profile}
        />
      ) : null}

      <Grid columns={3} minItemWidth={300}>
        {SPENDING_GROUPS.map((g) => {
          const s = overview?.summary.groups[g];
          const groupCategories = categories.filter((c) => c.group === g);
          return (
            <Card key={g}>
              <View style={styles.groupHead}>
                <View style={[styles.dot, { backgroundColor: groupColor(theme, g) }]} />
                <ThemedText type="heading" style={{ flex: 1 }}>
                  {GROUP_LABELS[g]}
                </ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  {s?.targetPercent ?? 0}%
                </ThemedText>
              </View>
              {s ? (
                <View style={{ gap: 6 }}>
                  <ThemedText type="subtitle" tabular>
                    {formatMoney(s.spentCents)}
                    <ThemedText themeColor="textSecondary" tabular>
                      {' '}
                      / {formatMoney(s.targetCents, { compact: true })}
                    </ThemedText>
                  </ThemedText>
                  <Meter value={s.spentCents} max={s.targetCents} color={groupColor(theme, g)} accessibilityLabel={`${GROUP_LABELS[g]} progress`} />
                </View>
              ) : null}
              <View>
                {groupCategories.map((c) => (
                  <CategorySpendRow key={c.id} category={c} spentCents={spentById.get(c.id) ?? 0} onPress={() => setEditingLimit(c)} />
                ))}
              </View>
              <ThemedText type="caption">Tap a category to set a monthly limit.</ThemedText>
            </Card>
          );
        })}
      </Grid>

      <LimitEditor category={editingLimit} onClose={() => setEditingLimit(null)} />
    </Screen>
  );
}

function PlanCard({ profile }: { profile: Profile }) {
  const { store } = useFinance();
  const [income, setIncome] = useState(centsToInput(profile.monthlyIncomeCents));
  const [targets, setTargets] = useState<BudgetTargets>(profile.targets);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sum = targets.needs + targets.wants + targets.savings;
  const dirty =
    centsToInput(profile.monthlyIncomeCents) !== income ||
    profile.targets.needs !== targets.needs ||
    profile.targets.wants !== targets.wants ||
    profile.targets.savings !== targets.savings;

  const setPart = (key: keyof BudgetTargets) => (text: string) => {
    const n = Number(text.replace(/[^0-9]/g, '') || '0');
    setTargets((t) => ({ ...t, [key]: Math.min(n, 100) }));
  };

  async function save() {
    const cents = income.trim() ? parseUserMoney(income) : null;
    if (income.trim() && cents == null) return setError('Monthly income should be a number, like 4800.');
    if (!targetsAreValid(targets)) return setError(`Your split adds up to ${sum}%. It needs to be exactly 100%.`);
    setError(null);
    setSaving(true);
    try {
      await store.updateProfile({ monthlyIncomeCents: cents, targets });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card title="Your plan">
      <View style={styles.planRow}>
        <TextField
          label="Monthly take-home pay"
          prefix="$"
          value={income}
          onChangeText={setIncome}
          inputMode="decimal"
          placeholder="Leave blank to use actual income"
          hint="After tax and deductions. Blank = use what actually came in each month."
          style={styles.incomeField}
        />
        <View style={styles.splitFields}>
          <TextField label="Needs %" value={String(targets.needs)} onChangeText={setPart('needs')} inputMode="numeric" style={styles.pctField} />
          <TextField label="Wants %" value={String(targets.wants)} onChangeText={setPart('wants')} inputMode="numeric" style={styles.pctField} />
          <TextField label="Savings %" value={String(targets.savings)} onChangeText={setPart('savings')} inputMode="numeric" style={styles.pctField} />
        </View>
      </View>
      <ChipGroup
        label="Presets"
        options={PRESETS.map((p) => ({ value: p.label, label: p.label }))}
        value={PRESETS.find((p) => p.targets.needs === targets.needs && p.targets.wants === targets.wants && p.targets.savings === targets.savings)?.label ?? null}
        onChange={(label) => setTargets(PRESETS.find((p) => p.label === label)!.targets)}
      />
      <ThemedText type="caption">
        Total: {sum}%{sum !== 100 ? ' — must equal 100%' : ''}. If 50% doesn’t cover rent and essentials where you live, try 60/20/20.
      </ThemedText>
      <InlineError message={error} />
      <View style={styles.saveRow}>
        {!dirty ? (
          <ThemedText type="small" themeColor="textSecondary">
            Plan saved
          </ThemedText>
        ) : null}
        <Button label="Save plan" variant="primary" onPress={save} loading={saving} disabled={!dirty} />
      </View>
    </Card>
  );
}

function LimitEditor({ category, onClose }: { category: Category | null; onClose: () => void }) {
  if (!category) return null;
  return <LimitForm key={category.id} category={category} onClose={onClose} />;
}

function LimitForm({ category, onClose }: { category: Category; onClose: () => void }) {
  const { store } = useFinance();
  const [value, setValue] = useState(centsToInput(category.monthlyLimitCents));
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);

  async function save(clear = false) {
    if (saving.current) return;
    const cents = clear || !value.trim() ? null : parseUserMoney(value);
    if (!clear && value.trim() && cents == null) return setError('Enter an amount, like 300.');
    saving.current = true;
    try {
      await store.saveCategory({ ...category, monthlyLimitCents: cents });
      onClose();
    } catch (e) {
      saving.current = false;
      setError(e instanceof Error ? e.message : 'Could not save.');
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      dirty={value !== centsToInput(category.monthlyLimitCents)}
      title={`${category.name} limit`}
      footer={
        <>
          {category.monthlyLimitCents != null ? <Button label="Remove limit" variant="ghost" onPress={() => save(true)} style={{ marginRight: 'auto' }} /> : null}
          <Button label="Cancel" onPress={onClose} />
          <Button label="Save" variant="primary" onPress={() => save()} />
        </>
      }>
      <TextField label="Monthly limit" prefix="$" value={value} onChangeText={setValue} inputMode="decimal" placeholder="e.g. 300" autoFocus onSubmitEditing={() => save()} />
      <ThemedText type="small" themeColor="textSecondary">
        You’ll get an insight when you reach 90% of the limit, and another if you go over.
      </ThemedText>
      <InlineError message={error} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  groupHead: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  dot: { width: 10, height: 10, borderRadius: 5 },
  planRow: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three, alignItems: 'flex-start' },
  incomeField: { flexGrow: 1, flexBasis: 260 },
  splitFields: { flexDirection: 'row', gap: Spacing.two, flexGrow: 1, flexBasis: 300 },
  pctField: { flex: 1, minWidth: 80 },
  saveRow: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: Spacing.three },
});
