import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { useSheetConfirm } from '@/components/confirm';
import { groupColor, isLiability } from '@/components/finance';
import { Icon } from '@/components/icon';
import { InvoiceSyncCard } from '@/components/invoices';
import { InstallCard } from '@/components/pwa';
import { saveJson } from '@/components/save-csv';
import { ThemedText } from '@/components/themed-text';
import { useUndo } from '@/components/undo-toast';
import { Badge, Button, Card, ChipGroup, Divider, InlineError, Screen, Sheet, TextField, TouchSlop, touchSlop } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { authErrorMessage, useAuth } from '@/data/auth';
import { useFinance, useRules } from '@/data/finance';
import { useTheme } from '@/hooks/use-theme';
import { missingBusinessCategories, ruleSide } from '@/lib/business';
import { todayISO, toISODate } from '@/lib/dates';
import { BUSINESS_CATEGORIES, GROUP_LABELS, GROUP_ORDER } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import { defaultHstFor, QUICK_RATE_PERMILLE } from '@/lib/hst';
import { OPEN_QUESTIONS } from '@/lib/open-questions';
import { DEFAULT_TAX_SET_ASIDE_PERCENT, setAsidePercent } from '@/lib/tax-reserve';
import { MAX_BUSINESSES, MAX_NAME_LENGTH, ownNamesProblem, type Business, type Category, type CategoryGroup, type HstRegistration, type HstTreatment, type Rule } from '@/lib/types';

export default function SettingsScreen() {
  const { mode, signOut } = useAuth();
  const { profile } = useFinance();

  return (
    <Screen title="Settings">
      <ProfileCard key={`${profile?.displayName ?? ''}|${(profile?.ownNames ?? []).join('|')}`} />

      <BusinessesCard />
      {profile?.businesses?.length ? <HstCard key={JSON.stringify(profile.hst ?? null)} /> : null}
      {profile?.businesses?.length ? <TaxSetAsideCard key={`${profile.taxSetAsidePercent ?? ''}|${profile.taxSavingsAccountId ?? ''}`} /> : null}
      {profile?.businesses?.length ? <InvoiceSyncCard /> : null}
      <CategoriesCard />
      <RulesCard />
      <OpenQuestionsCard />
      <InstallCard />
      <YourDataCard />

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
  const namesProblem = ownNamesProblem(splitNames(otherNames));

  return (
    <Card title="Profile">
      <View style={styles.inline}>
        <TextField label="Your name" value={name} onChangeText={setName} maxLength={MAX_NAME_LENGTH} style={{ flexGrow: 1, flexBasis: 220 }} />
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
          placeholder="e.g. your legal name"
          error={namesProblem}
          hint="Separate them with commas. An e-Transfer to or from any of your names counts as a transfer, not income or spending. Add a business under Businesses instead, so the pay you take from it counts as income."
          style={{ flexGrow: 1, flexBasis: 220 }}
        />
        <Button
          label="Save"
          disabled={!!namesProblem || splitNames(otherNames).join('|') === (profile?.ownNames ?? []).join('|')}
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

/** A sole proprietor's businesses: their accounts and money stay out of the household budget. */
function BusinessesCard() {
  const { profile, accounts, categories, store } = useFinance();
  const [editing, setEditing] = useState<Business | 'new' | null>(null);
  const businesses = profile?.businesses ?? [];

  return (
    <Card
      title="Businesses"
      action={<Button size="sm" icon="add" label="Add" disabled={businesses.length >= MAX_BUSINESSES} onPress={() => setEditing('new')} />}>
      <ThemedText type="small" themeColor="textSecondary">
        If you run a business as a sole proprietor, add it here, then mark its accounts as the business’s on the Accounts tab.
        Its money stays out of your personal budget and is filed on the lines of the CRA’s T2125 form.
      </ThemedText>
      {businesses.map((b, i) => (
        <View key={b.id}>
          {i > 0 ? <Divider /> : null}
          <Pressable onPress={() => setEditing(b)} accessibilityRole="button" accessibilityLabel={`Edit ${b.name}`} style={styles.businessRow}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <ThemedText numberOfLines={1}>{b.name}</ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {accounts.filter((a) => a.businessId === b.id).length} account
                {accounts.filter((a) => a.businessId === b.id).length === 1 ? '' : 's'}
              </ThemedText>
            </View>
          </Pressable>
        </View>
      ))}
      <BusinessEditor
        business={editing === 'new' ? null : editing}
        visible={editing !== null}
        onClose={() => setEditing(null)}
        onSave={async (b) => {
          const exists = businesses.some((x) => x.id === b.id);
          // The edit onto the stored business: the form has only the name, and the rest (webhookSecretAt) stays.
          await store.updateProfile({ businesses: exists ? businesses.map((x) => (x.id === b.id ? { ...x, ...b } : x)) : [...businesses, b] });
          // The T2125 categories come with the first business.
          for (const c of missingBusinessCategories(categories)) await store.saveCategory(c);
        }}
        onDelete={async (b) => {
          // Its accounts go back to personal first, so none points at a business that's gone. Its invoice sync
          // secret goes too (the function also refuses a business that's no longer in the profile).
          for (const a of accounts.filter((x) => x.businessId === b.id)) await store.updateAccount(a.id, { businessId: null });
          await store.deleteWebhookSecret(b.id);
          await store.updateProfile({ businesses: businesses.filter((x) => x.id !== b.id) });
        }}
      />
    </Card>
  );
}

/** A real calendar date typed as "YYYY-MM-DD". */
const isISODate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && toISODate(Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))) === s;

/**
 * The user's GST/HST registration. It's the person's, not a business's, so one registration and one return
 * cover all of their businesses.
 */
function HstCard() {
  const { profile, store } = useFinance();
  const stored = profile?.hst;
  const [registered, setRegistered] = useState(stored?.registered ?? false);
  const [method, setMethod] = useState<NonNullable<HstRegistration['method']>>(stored?.method ?? 'regular');
  const [quickRate, setQuickRate] = useState<NonNullable<HstRegistration['quickRate']>>(stored?.quickRate ?? 'services');
  const [period, setPeriod] = useState<NonNullable<HstRegistration['period']>>(stored?.period ?? 'annual');
  const [registeredFrom, setRegisteredFrom] = useState(stored?.registeredFrom ?? '');
  const [itcSource, setItcSource] = useState<NonNullable<HstRegistration['itcSource']>>(stored?.itcSource ?? 'estimate');
  const [error, setError] = useState<string | null>(null);
  const several = (profile?.businesses?.length ?? 0) > 1;

  function save() {
    const from = registeredFrom.trim();
    if (from && !isISODate(from)) return setError('Enter the registration date as YYYY-MM-DD, or leave it blank.');
    setError(null);
    // The settings stay while unregistered, so registering again brings them back. Null clears the date:
    // Firestore merges a map field by field, so leaving it out would keep the old one.
    const hst: HstRegistration = { registered, method, quickRate, period, registeredFrom: from || null, itcSource };
    return store.updateProfile({ hst }).catch((e) => setError(e instanceof Error ? e.message : 'Could not save.'));
  }

  const unchanged =
    registered === (stored?.registered ?? false) &&
    method === (stored?.method ?? 'regular') &&
    quickRate === (stored?.quickRate ?? 'services') &&
    period === (stored?.period ?? 'annual') &&
    registeredFrom.trim() === (stored?.registeredFrom ?? '') &&
    itcSource === (stored?.itcSource ?? 'estimate');

  return (
    <Card title="GST/HST">
      <ThemedText type="small" themeColor="textSecondary">
        Registration is yours, not a business’s: {several ? 'one registration and one return cover all your businesses' : 'it covers any business you add'}.
        The Business tab works out the return from your businesses’ money.
      </ThemedText>
      <ChipGroup multiple options={[{ value: 'gst', label: 'Registered for GST/HST' }]} value={registered ? ['gst'] : []} onChange={() => setRegistered((v) => !v)} />
      {registered ? (
        <>
          <ChipGroup
            label="Method"
            options={[
              { value: 'regular', label: 'Regular: HST collected less ITCs' },
              { value: 'quick', label: 'Quick Method' },
            ]}
            value={method}
            onChange={setMethod}
          />
          {method === 'quick' ? (
            <>
              <ChipGroup
                label="Quick Method rate"
                options={[
                  { value: 'services', label: `Services · ${QUICK_RATE_PERMILLE.services / 10}%` },
                  { value: 'goods', label: `Goods for resale · ${QUICK_RATE_PERMILLE.goods / 10}%` },
                ]}
                value={quickRate}
                onChange={setQuickRate}
              />
              <ThemedText type="caption">
                The rates are Ontario’s, from the CRA’s tables, and are estimates here: check them each year.
                {several ? ' One rate is used for all your businesses; if they sell different kinds of things, check which applies with your accountant.' : ''}
              </ThemedText>
            </>
          ) : null}
          <ChipGroup
            label="Files a return"
            options={[
              { value: 'annual', label: 'Yearly' },
              { value: 'quarterly', label: 'Quarterly' },
            ]}
            value={period}
            onChange={setPeriod}
          />
          <TextField
            label="Registered from"
            value={registeredFrom}
            onChangeText={setRegisteredFrom}
            placeholder="YYYY-MM-DD"
            autoCapitalize="none"
            hint="The day registration took effect: HST is worked out on money from then. Leave it blank if you’ve been registered all along."
          />
          <ChipGroup
            label="Input tax credits (ITCs)"
            options={[
              { value: 'estimate', label: 'Estimate where there’s no receipt' },
              { value: 'receipts', label: 'Claim only from receipts that were read' },
            ]}
            value={itcSource}
            onChange={setItcSource}
          />
          <ThemedText type="caption">
            {itcSource === 'receipts'
              ? 'Only purchases with a receipt read count toward your ITCs; the rest count with their HST, as a cost. The return shows what’s left unclaimed.'
              : 'A purchase with no receipt read is taken to include 13% HST, and claimed. The return shows how much is backed by receipts and how much is estimated.'}{' '}
            Software billed from abroad (Adobe, Microsoft, OpenAI and the like) gets no estimate either way. Ask your accountant which to use: the CRA
            expects a receipt or invoice behind each ITC.
          </ThemedText>
        </>
      ) : null}
      <InlineError message={error} />
      <Button label="Save" variant="primary" disabled={unchanged} onPress={save} style={{ alignSelf: 'flex-start' }} />
    </Card>
  );
}

/**
 * The tax set-aside on the Business tab: the share of net business income kept for income tax and CPP,
 * and the account it's kept in (an asset in CAD, as the amounts are).
 */
function TaxSetAsideCard() {
  const { profile, accounts, store } = useFinance();
  const storedPercent = setAsidePercent(profile?.taxSetAsidePercent);
  const storedAccount = profile?.taxSavingsAccountId ?? null;
  const [percent, setPercent] = useState(String(storedPercent));
  const [accountId, setAccountId] = useState<string>(storedAccount && accounts.some((a) => a.id === storedAccount) ? storedAccount : '');
  const [error, setError] = useState<string | null>(null);
  const eligible = accounts.filter((a) => a.currency === 'CAD' && !isLiability(a));
  const typed = Number(percent.trim().replace(/%$/, ''));

  function save() {
    if (!percent.trim() || !Number.isFinite(typed) || typed < 0 || typed > 100) return setError('Enter a rate from 0 to 100.');
    setError(null);
    // Null clears the account: Firestore's merge would keep a field left out.
    return store
      .updateProfile({ taxSetAsidePercent: Math.round(typed * 10) / 10, taxSavingsAccountId: accountId || null })
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not save.'));
  }

  const unchanged = percent.trim() !== '' && typed === storedPercent && accountId === (storedAccount ?? '');

  return (
    <Card title="Tax set-aside">
      <ThemedText type="small" themeColor="textSecondary">
        The Business tab suggests what to keep aside for tax: any GST/HST owing, plus this share of your net business income for income tax
        and CPP. It’s a rough reserve, not a tax calculation: a common rule of thumb is 25–30%, but ask your accountant what fits your income.
      </ThemedText>
      <TextField
        label="Share of net business income (%)"
        value={percent}
        onChangeText={setPercent}
        keyboardType="decimal-pad"
        placeholder={String(DEFAULT_TAX_SET_ASIDE_PERCENT)}
        hint={`From 0 to 100. Until you set one, it’s ${DEFAULT_TAX_SET_ASIDE_PERCENT}%.`}
        style={{ maxWidth: 260 }}
      />
      <ChipGroup
        label="Tax savings account"
        options={[{ value: '', label: 'None' }, ...eligible.map((a) => ({ value: a.id, label: a.name }))]}
        value={accountId}
        onChange={setAccountId}
      />
      <ThemedText type="caption">Its balance is compared with what to keep aside. Only accounts in CAD that hold money (not cards or loans) are listed.</ThemedText>
      <InlineError message={error} />
      <Button label="Save" variant="primary" disabled={unchanged} onPress={save} style={{ alignSelf: 'flex-start' }} />
    </Card>
  );
}

function BusinessEditor(props:{ business: Business | null; visible: boolean; onClose: () => void; onSave: (b: Business) => Promise<void>; onDelete: (b: Business) => Promise<void> }) {
  if (!props.visible) return null;
  return <BusinessForm key={props.business?.id ?? 'new'} {...props} />;
}

function BusinessForm({ business, visible, onClose, onSave, onDelete }: { business: Business | null; visible: boolean; onClose: () => void; onSave: (b: Business) => Promise<void>; onDelete: (b: Business) => Promise<void> }) {
  const [name, setName] = useState(business?.name ?? '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmFooter, confirm] = useSheetConfirm();

  async function run(action: () => Promise<void>) {
    setSaving(true);
    setError(null);
    try {
      await action();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save.');
    } finally {
      setSaving(false);
    }
  }

  function save() {
    if (!name.trim()) return setError('Give the business a name.');
    return run(() => onSave({ id: business?.id ?? randomId(), name: name.trim() }));
  }

  async function remove() {
    if (!business) return;
    const ok = await confirm({
      title: `Delete ${business.name}?`,
      message: 'Its accounts become personal again, and their money counts in your personal budget. No transactions are deleted.',
      confirmLabel: 'Delete business',
      destructive: true,
    });
    if (ok) await run(() => onDelete(business));
  }

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dirty={name !== (business?.name ?? '')}
      title={business ? 'Edit business' : 'Add business'}
      footer={
        confirmFooter ?? (
          <>
            {business ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} style={{ marginRight: 'auto' }} /> : null}
            <Button label="Cancel" onPress={onClose} />
            <Button
              label="Save"
              variant="primary"
              loading={saving}
              onPress={save}
            />
          </>
        )
      }>
      <TextField label="Name" value={name} onChangeText={setName} placeholder="e.g. Mekhov Consulting" maxLength={MAX_NAME_LENGTH} />
      <InlineError message={error} />
    </Sheet>
  );
}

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
                  hitSlop={CATEGORY_CHIP_SLOP}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit ${c.name}`}
                  style={({ pressed }) => [styles.categoryChip, { borderColor: theme.borderStrong, backgroundColor: theme.surfaceRaised }, pressed && { opacity: 0.8 }]}>
                  <TouchSlop slop={CATEGORY_CHIP_SLOP} />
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

/**
 * The T2125 lines a business category can go on: the built-in categories' (meals keep their 50%). The
 * percent is always written, as Firestore merges nested fields: moving Meals to another line would keep its 50.
 */
const T2125_LINES = BUSINESS_CATEGORIES.flatMap((c) => (c.t2125 ? [{ t2125: { deductiblePercent: 100, ...c.t2125 }, name: c.name }] : []));

/** A business category's GST/HST treatment, picked next to its line (see hstTreatment). */
const HST_TREATMENTS: { value: HstTreatment; label: string; hint: string }[] = [
  { value: 'taxable', label: 'Taxable', hint: '13% HST is in its money: collected on sales, claimed back as an ITC on costs.' },
  { value: 'zero-rated', label: 'Zero-rated', hint: 'Taxable at 0%, like most exports: no HST, but its sales count toward the $30,000 small-supplier limit.' },
  {
    value: 'exempt',
    label: 'Exempt or no HST',
    hint: 'No HST and no ITC: interest and bank charges, insurance, wages, property taxes, or a vendor that charges none (software billed from abroad).',
  },
];

function CategoryForm({ category, visible, nextOrder, onClose, onDelete }: CategoryEditorProps) {
  const { store } = useFinance();
  const [confirmFooter, confirm] = useSheetConfirm();
  const [name, setName] = useState(category?.name ?? '');
  const [group, setGroup] = useState<CategoryGroup>(category?.group ?? 'wants');
  const [line, setLine] = useState<string | null>(category?.t2125?.line ?? null);
  // Unset until picked (or saved): it then follows the line's usual treatment.
  const [hst, setHst] = useState<HstTreatment | null>(category?.hst ?? null);
  const shownHst = hst ?? (line ? defaultHstFor(line) : null);
  const [error, setError] = useState<string | null>(null);
  const dirty = name !== (category?.name ?? '') || group !== (category?.group ?? 'wants') || line !== (category?.t2125?.line ?? null) || hst !== (category?.hst ?? null);
  // Each save of a new category creates a document, so a double tap mustn't save twice.
  const saving = useRef(false);

  async function save() {
    if (saving.current) return;
    if (!name.trim()) return setError('Give the category a name.');
    const t2125 = group === 'business' ? T2125_LINES.find((l) => l.t2125.line === line)?.t2125 : undefined;
    // Without a line, the Business tab can't tell income from an expense, so it leaves the money out.
    if (group === 'business' && !t2125) return setError('Pick the T2125 line it goes on.');
    saving.current = true;
    try {
      await store.saveCategory({
        id: category?.id,
        name: name.trim(),
        group,
        ...(t2125 ? { t2125, hst: hst ?? defaultHstFor(t2125.line) } : {}),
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
      dirty={dirty}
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
      <TextField label="Name" value={name} onChangeText={setName} placeholder="e.g. Pet care" autoFocus maxLength={MAX_NAME_LENGTH} />
      <ChipGroup label="Group" options={GROUP_ORDER.map((g) => ({ value: g, label: GROUP_LABELS[g] }))} value={group} onChange={setGroup} />
      {group === 'business' ? (
        <>
          <ChipGroup
            label="T2125 line"
            options={T2125_LINES.map((l) => ({ value: l.t2125.line, label: `${l.t2125.line} · ${l.name}` }))}
            value={line}
            onChange={(l) => {
              // A new line brings its usual treatment, which can then be changed.
              setLine(l);
              setHst(null);
            }}
          />
          <ChipGroup label="GST/HST" options={HST_TREATMENTS.map((t) => ({ value: t.value, label: t.label }))} value={shownHst} onChange={setHst} />
          <ThemedText type="caption">
            {shownHst ? HST_TREATMENTS.find((t) => t.value === shownHst)?.hint : 'Pick the line first: it sets the usual treatment.'} Check it with
            your accountant.
          </ThemedText>
        </>
      ) : null}
      <InlineError message={error} />
    </Sheet>
  );
}

function RulesCard() {
  const { categoriesById, store } = useFinance();
  const rules = useRules();
  const undo = useUndo();
  const sorted = [...rules].sort((a, b) => a.pattern.localeCompare(b.pattern));
  // One tap deletes; Undo saves it again, on the side its category is on (as the editor saved it).
  const remove = (r: Rule) => {
    store.deleteRule(r.id).catch(() => undefined);
    undo({ message: `Deleted the rule for ${r.pattern}`, undo: () => store.saveRule(r.pattern, r.categoryId, ruleSide(r.categoryId, categoriesById)) });
  };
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
                <Button size="sm" variant="ghost" icon="delete" accessibilityLabel={`Delete rule ${r.pattern}`} onPress={() => remove(r)} />
              </View>
            </View>
          ))}
        </View>
      )}
    </Card>
  );
}

/** The way to Open questions: what the app assumes or hasn't checked yet. */
function OpenQuestionsCard() {
  return (
    <Card title={`Open questions (${OPEN_QUESTIONS.length})`}>
      <ThemedText type="small" themeColor="textSecondary">
        What the app assumes or hasn’t been able to check yet: questions for your accountant, checks against your real statements, and what
        isn’t built.
      </ThemedText>
      <Button size="sm" icon="info" label="See open questions" onPress={() => router.navigate('/open-questions')} style={{ alignSelf: 'flex-start' }} />
    </Card>
  );
}

/** The category chips are small, so their touch area reaches past them. */
const CATEGORY_CHIP_HEIGHT = 34;
const CATEGORY_CHIP_SLOP = touchSlop(CATEGORY_CHIP_HEIGHT);

/** What the user types to delete everything: a slip of the finger can't. */
const DELETE_WORD = 'DELETE';

/** A copy of everything stored for the user, or all of it deleted with the account (the exportMyData and deleteMyData functions). */
function YourDataCard() {
  const { mode } = useAuth();
  const { store } = useFinance();
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const demo = mode === 'demo';

  async function download() {
    setExporting(true);
    setError(null);
    try {
      await saveJson(`budget-${demo ? 'demo-' : ''}data-${todayISO()}.json`, await store.exportMyData());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t get your data.');
    } finally {
      setExporting(false);
    }
  }

  return (
    <Card title="Your data">
      <ThemedText type="small" themeColor="textSecondary">
        {demo
          ? 'The demo’s sample data is kept in this browser only. Download it as a file, or delete it and leave the demo.'
          : 'Download everything stored for you as one file: settings, accounts, transactions, categories, rules, imports, receipts and what was read off them, the receipt log, and synced invoices. Or delete your account and all of it.'}
      </ThemedText>
      <View style={styles.inline}>
        <Button icon="download" label="Download all my data (JSON)" loading={exporting} onPress={download} />
        <Button icon="delete" variant="danger" label={demo ? 'Delete the demo data' : 'Delete my account and data'} onPress={() => setDeleting(true)} />
      </View>
      <InlineError message={error} />
      {deleting ? <DeleteMyDataSheet onClose={() => setDeleting(false)} /> : null}
    </Card>
  );
}

/** Deleting everything can't be undone, so it's a dialog: the word typed out, and the password (or Google) again. */
function DeleteMyDataSheet({ onClose }: { onClose: () => void }) {
  const { mode, user, reauthWith, deleteMyData } = useAuth();
  const [typed, setTyped] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const demo = mode === 'demo';
  const ready = typed.trim().toUpperCase() === DELETE_WORD && (reauthWith !== 'password' || password.length > 0);

  async function run() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      // On success this signs out (or leaves the demo), and the screen goes with it.
      await deleteMyData(password);
    } catch (e) {
      setError(authErrorMessage(e));
      setBusy(false);
    }
  }

  return (
    <Sheet
      visible
      onClose={busy ? () => undefined : onClose}
      title={demo ? 'Delete the demo data?' : 'Delete your account?'}
      footer={
        <>
          <Button label="Cancel" onPress={onClose} disabled={busy} />
          <Button label={demo ? 'Delete and exit' : 'Delete everything'} variant="danger" loading={busy} disabled={!ready} onPress={run} />
        </>
      }>
      <ThemedText themeColor="textSecondary">
        {demo
          ? 'This deletes the sample data and your changes to it from this browser, and leaves the demo. It can’t be undone.'
          : `This deletes your account${user?.email ? ` (${user.email})` : ''} and everything stored for it: settings, accounts, transactions, categories, rules, imports, receipts and their files, the receipt log, and synced invoices and payments. Your invoicing platform’s sync for it stops working. It can’t be undone, so download your data first if you want a copy.`}
      </ThemedText>
      <TextField label={`Type ${DELETE_WORD} to confirm`} value={typed} onChangeText={setTyped} autoCapitalize="characters" autoCorrect={false} autoComplete="off" />
      {reauthWith === 'password' ? (
        <TextField
          label="Your password"
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          autoComplete="current-password"
          hint="To check it’s you, sign in once more."
          onSubmitEditing={run}
        />
      ) : reauthWith === 'google' ? (
        <ThemedText type="small" themeColor="textSecondary">
          To check it’s you, Google asks you to sign in once more.
        </ThemedText>
      ) : null}
      <InlineError message={error} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'flex-end', gap: Spacing.two, flexWrap: 'wrap' },
  categoryWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  categoryChip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: CATEGORY_CHIP_HEIGHT, paddingHorizontal: 10, borderRadius: 999, borderWidth: 1 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  ruleRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 4 },
  businessRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: Spacing.two },
});
