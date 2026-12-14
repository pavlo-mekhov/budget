import { router } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';

import { useConfirm, useSheetConfirm } from '@/components/confirm';
import { ConnectorChangesList } from '@/components/connector-changes';
import { groupColor, isLiability } from '@/components/finance';
import { Icon } from '@/components/icon';
import { InvoiceSyncCard } from '@/components/invoices';
import { InvitationsCard, MembersSheet } from '@/components/members';
import { InstallCard } from '@/components/pwa';
import { saveJson } from '@/components/save-csv';
import { ThemedText } from '@/components/themed-text';
import { useUndo } from '@/components/undo-toast';
import { Badge, Button, Card, ChipGroup, Divider, InlineError, Loading, Screen, Sheet, Skeleton, TextField, TouchSlop, touchSlop } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { authErrorMessage, useAuth } from '@/data/auth';
import { addBusiness, deleteBusiness, saveRegistration, updateBusiness, useMigrationRunning } from '@/data/business-actions';
import { CONNECTOR_URL, disconnectApp, listConnectedApps, SCOPE_DELETE, SCOPE_WRITE, type ConnectedApp } from '@/data/connector';
import { useFinance, useRuleCopies, useRulesOf } from '@/data/finance';
import { useGroups } from '@/data/groups';
import { useTheme } from '@/hooks/use-theme';
import { ruleSide } from '@/lib/business';
import { todayISO, toISODate } from '@/lib/dates';
import { BUSINESS_CATEGORIES, GROUP_LABELS, GROUP_ORDER } from '@/lib/defaults';
import { randomId } from '@/lib/hash';
import { defaultHstFor, QUICK_RATE_PERMILLE } from '@/lib/hst';
import { OPEN_QUESTIONS } from '@/lib/open-questions';
import { accessLabel } from '@/lib/members';
import { DEFAULT_TAX_SET_ASIDE_PERCENT, setAsidePercent } from '@/lib/tax-reserve';
import { MAX_BUSINESSES, MAX_NAME_LENGTH, ownNamesProblem, type Business, type BusinessAccess, type Category, type CategoryGroup, type HstRegistration, type HstTreatment, type Rule } from '@/lib/types';

export default function SettingsScreen() {
  const { mode, signOut } = useAuth();
  const { profile, businesses } = useFinance();
  // GST/HST registration, the tax set-aside and invoice sync are an owner's: a business shared with the user is
  // someone else's to set up.
  const owns = businesses.some((b) => b.role === 'owner');

  return (
    <Screen title="Settings">
      <ProfileCard key={`${profile?.displayName ?? ''}|${(profile?.ownNames ?? []).join('|')}`} />

      <InvitationsCard />
      <BusinessesCard />
      {owns ? <HstCard key={JSON.stringify(profile?.hst ?? null)} /> : null}
      {owns ? <TaxSetAsideCard key={`${profile?.taxSetAsidePercent ?? ''}|${profile?.taxSavingsAccountId ?? ''}`} /> : null}
      {owns ? <InvoiceSyncCard /> : null}
      <CategoriesCard />
      <RulesCard />
      <OpenQuestionsCard />
      <InstallCard />
      <ConnectedAppsCard />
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

/**
 * A sole proprietor's businesses: their accounts and money stay out of the household budget. On layout 2 each is a
 * space of its own (shared businesses); in legacy mode they're in the profile, with the offer to move them.
 */
function BusinessesCard() {
  const finance = useFinance();
  const { accounts, categories, businesses, shared } = finance;
  const [editing, setEditing] = useState<Business | 'new' | null>(null);
  // The business whose people are shown (MembersSheet): its ID, so the sheet follows the business as it changes.
  const [people, setPeople] = useState<string | null>(null);
  const peopleOf: BusinessAccess | undefined = businesses.find((b) => b.id === people);
  const owned = businesses.filter((b) => b.role === 'owner');

  return (
    <Card
      title="Businesses"
      action={<Button size="sm" icon="add" label="Add" disabled={owned.length >= MAX_BUSINESSES} onPress={() => setEditing('new')} />}>
      <ThemedText type="small" themeColor="textSecondary">
        If you run a business as a sole proprietor, add it here, then mark its accounts as the business’s on the Accounts tab.
        Its money stays out of your personal budget and is filed on the lines of the CRA’s T2125 form.
      </ThemedText>
      {!shared && businesses.length ? <MoveToSharedBusinesses /> : null}
      {finance.profile?.layout === 2 && finance.profile.businesses?.length ? <FinishTheMove /> : null}
      {businesses.map((b, i) => (
        <View key={b.id}>
          {i > 0 ? <Divider /> : null}
          <View style={styles.businessRow}>
            <Pressable
              onPress={() => b.role === 'owner' && setEditing(b)}
              disabled={b.role !== 'owner'}
              accessibilityRole="button"
              accessibilityLabel={`Edit ${b.name}`}
              style={styles.businessName}>
              <ThemedText numberOfLines={1}>{b.name}</ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {shared ? `${accessLabel(b)} · ` : ''}
                {accounts.filter((a) => a.businessId === b.id).length} account
                {accounts.filter((a) => a.businessId === b.id).length === 1 ? '' : 's'}
                {shared && b.members && Object.keys(b.members).length > 1 ? ` · ${Object.keys(b.members).length} people` : ''}
              </ThemedText>
            </Pressable>
            {shared ? (
              <Button size="sm" icon="person" label={b.role === 'owner' ? 'People' : 'Who’s in it'} onPress={() => setPeople(b.id)} accessibilityLabel={`People in ${b.name}`} />
            ) : null}
          </View>
        </View>
      ))}
      <BusinessEditor
        business={editing === 'new' ? null : editing}
        visible={editing !== null}
        shared={shared}
        onClose={() => setEditing(null)}
        onSave={async (b) => {
          // Only the name is in the form: the rest (webhookSecretAt, the revenue basis) stays.
          if (businesses.some((x) => x.id === b.id)) await updateBusiness(finance, b.id, { name: b.name });
          else await addBusiness(finance, b.name, categories);
        }}
        onDelete={(b) => deleteBusiness(finance, b.id, accounts)}
      />
      {peopleOf ? <MembersSheet business={peopleOf} visible onClose={() => setPeople(null)} /> : null}
    </Card>
  );
}

/**
 * Legacy mode: the offer to move the businesses out of the profile into spaces of their own (migrateToSharedBusinesses),
 * which sharing them needs. The function copies everything and leaves the old copies; the app switches over once it's
 * done. Its progress comes from users/{uid}/meta/migration, so another tab or device shows it too.
 */
function MoveToSharedBusinesses() {
  const { mode } = useAuth();
  const { sharing, migration } = useFinance();
  const [confirmDialog, confirm] = useConfirm();
  const [error, setError] = useState<string | null>(null);
  const running = useMigrationRunning(migration);
  if (mode === 'demo') return null;

  async function start() {
    const ok = await confirm({
      title: 'Move to shared businesses?',
      message:
        'Each business gets a space of its own, so you can later let a bookkeeper or accountant in. Your accounts, transactions, receipts and invoices are copied there; nothing is deleted. Note the Business tab’s totals and GST/HST returns first, to compare after. The app is paused while it runs, usually under a minute.',
      confirmLabel: 'Move them',
    });
    if (!ok) return;
    setError(null);
    try {
      await sharing.migrate();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The move didn’t finish. Nothing was lost: try again.');
    }
  }

  const counts = migration ? Object.entries(migration.counts).filter(([, n]) => n > 0).map(([kind, n]) => `${n} ${kind}`).join(', ') : '';
  return (
    <View style={{ gap: Spacing.two }}>
      <Badge status="info" label="Move to shared businesses (needed to invite people)" />
      {running ? (
        <ThemedText type="small">
          {migration?.step}
          {counts ? ` · ${counts}` : ''}
        </ThemedText>
      ) : null}
      {migration?.state === 'failed' ? <InlineError message={migration.error ?? 'The last try didn’t finish. Nothing was lost: try again.'} /> : null}
      <InlineError message={error} />
      <Button size="sm" label={running ? 'Moving…' : 'Move to shared businesses'} loading={running} disabled={running} onPress={start} style={{ alignSelf: 'flex-start' }} />
      {confirmDialog}
    </View>
  );
}

/**
 * After the move, while its old copies are still in the user's own space (the profile keeps `businesses` until
 * cleanupLegacyBusinessData deletes them): the two ways to finish it. Clearing them once the numbers match, which
 * can't be undone, so it asks first; or moving back (rollbackSharedBusinesses) if they don't. Both are the server's:
 * the app shows what it answers, including why a move back is refused (people still in a business, or one joined).
 */
function FinishTheMove() {
  const { mode } = useAuth();
  const { sharing } = useFinance();
  const [confirmDialog, confirm] = useConfirm();
  const [busy, setBusy] = useState<'clear' | 'back' | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (mode === 'demo') return null;

  async function run(kind: 'clear' | 'back') {
    const ok = await confirm(
      kind === 'clear'
        ? {
            title: 'Clear the old copies?',
            message:
              'Only once the Business tab’s totals and GST/HST returns match what you noted before the move. This deletes the copies the move left behind, and can’t be undone: after it, moving back starts from your shared businesses as they are.',
            confirmLabel: 'Clear them',
            destructive: true,
          }
        : {
            title: 'Move back?',
            message:
              'Your businesses go back to how they were before the move, with any changes made since. Anyone you let in has to be removed first, and you leave businesses shared with you.',
            confirmLabel: 'Move back',
          }
    );
    if (!ok) return;
    setError(null);
    setBusy(kind);
    try {
      await (kind === 'clear' ? sharing.cleanupLegacy() : sharing.rollback());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t finish. Try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <View style={{ gap: Spacing.two }}>
      <Badge status="info" label="Check your numbers, then finish the move" />
      <ThemedText type="small" themeColor="textSecondary">
        Compare the Business tab’s totals and GST/HST returns with what you noted before the move. If they match, clear the old copies. If they don’t, move back.
      </ThemedText>
      <InlineError message={error} />
      <View style={styles.inline}>
        <Button size="sm" label={busy === 'clear' ? 'Clearing…' : 'Clear old copies'} loading={busy === 'clear'} disabled={!!busy} onPress={() => run('clear')} />
        <Button size="sm" variant="secondary" label={busy === 'back' ? 'Moving back…' : 'Move back'} loading={busy === 'back'} disabled={!!busy} onPress={() => run('back')} />
      </View>
      {confirmDialog}
    </View>
  );
}

/** A real calendar date typed as "YYYY-MM-DD". */
const isISODate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && toISODate(Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))) === s;

/**
 * The user's GST/HST registration. It's the person's, not a business's, so one registration and one return
 * cover all of their businesses.
 */
function HstCard() {
  const finance = useFinance();
  const { profile, businesses } = finance;
  const stored = profile?.hst;
  const [registered, setRegistered] = useState(stored?.registered ?? false);
  const [method, setMethod] = useState<NonNullable<HstRegistration['method']>>(stored?.method ?? 'regular');
  const [quickRate, setQuickRate] = useState<NonNullable<HstRegistration['quickRate']>>(stored?.quickRate ?? 'services');
  const [period, setPeriod] = useState<NonNullable<HstRegistration['period']>>(stored?.period ?? 'annual');
  const [registeredFrom, setRegisteredFrom] = useState(stored?.registeredFrom ?? '');
  const [itcSource, setItcSource] = useState<NonNullable<HstRegistration['itcSource']>>(stored?.itcSource ?? 'estimate');
  const [error, setError] = useState<string | null>(null);
  const several = businesses.length > 1;

  function save() {
    const from = registeredFrom.trim();
    if (from && !isISODate(from)) return setError('Enter the registration date as YYYY-MM-DD, or leave it blank.');
    setError(null);
    // The settings stay while unregistered, so registering again brings them back. Null clears the date:
    // Firestore merges a map field by field, so leaving it out would keep the old one.
    const hst: HstRegistration = { registered, method, quickRate, period, registeredFrom: from || null, itcSource };
    return saveRegistration(finance, hst, businesses).catch((e) => setError(e instanceof Error ? e.message : 'Could not save.'));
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
  // The user's own accounts only (ownAccounts): a business shared with them is someone else's money.
  const { profile, ownAccounts: accounts, store } = useFinance();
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

interface BusinessEditorProps {
  business: Business | null;
  visible: boolean;
  /** Shared businesses (layout 2): deleting one deletes its space. */
  shared: boolean;
  onClose: () => void;
  onSave: (b: Business) => Promise<void>;
  onDelete: (b: Business) => Promise<void>;
}

function BusinessEditor(props: BusinessEditorProps) {
  if (!props.visible) return null;
  return <BusinessForm key={props.business?.id ?? 'new'} {...props} />;
}

function BusinessForm({ business, visible, shared, onClose, onSave, onDelete }: BusinessEditorProps) {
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
      message: shared
        ? 'Its accounts move back to your personal accounts with their transactions and receipts, and their money counts in your personal budget. Its synced invoices and settings are deleted.'
        : 'Its accounts become personal again, and their money counts in your personal budget. No transactions are deleted.',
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
  const { categories: all, categoriesOf, store, shared, businesses } = useFinance();
  const [editing, setEditing] = useState<Category | 'new' | null>(null);
  // A business category's definition (its T2125 line) is its owner's: someone who owns no business sees those of the
  // businesses shared with them, and can't change them (firestore.rules).
  const lockBusiness = shared && businesses.length > 0 && !businesses.some((b) => b.role === 'owner');
  // The user's own (categoriesOf(null)), then the business categories only a business shared with them has, which
  // show but can't be changed here: a save would write a copy into the user's own businesses, not change its owner's.
  const own = useMemo(() => categoriesOf(null), [categoriesOf]);
  const ownIds = useMemo(() => new Set(own.map((c) => c.id)), [own]);
  const categories = useMemo(() => [...own, ...all.filter((c) => c.group === 'business' && !ownIds.has(c.id))].sort((a, b) => a.order - b.order), [own, ownIds, all]);
  const locked = (c: Category) => c.group === 'business' && (lockBusiness || !ownIds.has(c.id));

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
            {g === 'business' && list.some(locked) ? (
              <ThemedText type="caption">Each business’s owner defines its categories.</ThemedText>
            ) : null}
            <View style={styles.categoryWrap}>
              {list.map((c) => (
                <Pressable
                  key={c.id}
                  onPress={() => setEditing(c)}
                  disabled={locked(c)}
                  hitSlop={CATEGORY_CHIP_SLOP}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit ${c.name}`}
                  style={({ pressed }) => [styles.categoryChip, { borderColor: theme.borderStrong, backgroundColor: theme.surfaceRaised }, pressed && { opacity: 0.8 }]}>
                  <TouchSlop slop={CATEGORY_CHIP_SLOP} />
                  <View style={[styles.dot, { backgroundColor: groupColor(theme, g) }]} />
                  <ThemedText type="small">{c.name}</ThemedText>
                  {locked(c) ? null : <Icon name="edit" size={12} color={theme.textMuted} />}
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
        groups={lockBusiness ? GROUP_ORDER.filter((g) => g !== 'business') : GROUP_ORDER}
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
  /** The groups a category can be put in. */
  groups: CategoryGroup[];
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

function CategoryForm({ category, visible, nextOrder, groups, onClose, onDelete }: CategoryEditorProps) {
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
      <ChipGroup label="Group" options={groups.map((g) => ({ value: g, label: GROUP_LABELS[g] }))} value={group} onChange={setGroup} />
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
  const { categoriesById, store, roleOf } = useFinance();
  const rulesOf = useRulesOf();
  const copiesOf = useRuleCopies();
  const undo = useUndo();
  // The user's own rules: their personal ones and those of the businesses they own, the only ones the store deletes.
  // A business shared with them keeps its rules (its owner's), which an accountant can't delete and a bookkeeper
  // shouldn't from here, where one row stands for every copy of a rule ID.
  const ownCopiesOf = (id: string) => copiesOf(id).filter(({ businessId }) => businessId === null || roleOf(businessId) === 'owner');
  const sorted = [...rulesOf(null)].sort((a, b) => a.pattern.localeCompare(b.pattern));
  // One tap deletes; Undo saves it again, on the side its category is on (as the editor saved it), in each space
  // it was deleted from.
  const remove = (r: Rule) => {
    const copies = ownCopiesOf(r.id);
    store.deleteRule(r.id).catch(() => undefined);
    undo({
      message: `Deleted the rule for ${r.pattern}`,
      undo: async () => {
        await Promise.all(copies.map(({ rule, businessId }) => store.saveRule(rule.pattern, rule.categoryId, ruleSide(rule.categoryId, categoriesById), businessId)));
      },
    });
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
/** Web only: copy to the clipboard where the browser allows it. */
const clipboard = Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard : null;

/**
 * AI apps the person allowed to read their budget (README, "Connector"), and the address to connect one with.
 * Disconnecting waits for the server: until it has, the app can still read, so the list doesn't say otherwise.
 */
function ConnectedAppsCard() {
  const { mode } = useAuth();
  const [confirmDialog, confirm] = useConfirm();
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const demo = mode === 'demo';

  useEffect(() => {
    if (demo) return;
    let live = true;
    listConnectedApps().then(
      (list) => live && setApps(list),
      (e: Error) => {
        if (!live) return;
        setApps([]);
        setError(e.message);
      }
    );
    return () => {
      live = false;
    };
  }, [demo]);

  if (demo) return null;

  async function remove(app: ConnectedApp) {
    const ok = await confirm({
      title: `Disconnect ${app.clientName}?`,
      message: 'It stops reading your budget straight away. To use it again, connect it again from that app.',
      confirmLabel: 'Disconnect',
      destructive: true,
    });
    if (!ok) return;
    setBusy(app.id);
    setError(null);
    try {
      await disconnectApp(app.id);
      setApps((list) => list?.filter((a) => a.id !== app.id) ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t disconnect it.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Connected apps">
      <ThemedText type="small" themeColor="textSecondary">
        Let Claude, or another AI app that takes MCP connectors, read your budget and answer questions about it. In the app, add a custom connector
        with this address; it sends you here to sign in and allow it. You choose then whether it may also add, change or delete transactions:
        everything it changes is listed below, where you can undo it.
      </ThemedText>
      <View style={styles.inline}>
        <ThemedText type="code" selectable style={{ flexShrink: 1 }}>
          {CONNECTOR_URL}
        </ThemedText>
        {clipboard ? (
          <Button
            size="sm"
            icon="copy"
            label={copied ? 'Copied' : 'Copy'}
            onPress={() =>
              clipboard
                .writeText(CONNECTOR_URL)
                .then(() => setCopied(true))
                .catch(() => setCopied(false))
            }
          />
        ) : null}
      </View>
      {apps === null ? (
        <Loading label="Loading your connected apps" style={{ gap: Spacing.two }}>
          <Skeleton width="60%" height={18} />
          <Skeleton width="40%" />
        </Loading>
      ) : apps.length === 0 ? (
        error ? null : (
          <ThemedText type="small" themeColor="textSecondary">
            No apps are connected.
          </ThemedText>
        )
      ) : (
        apps.map((app, i) => (
          <View key={app.id}>
            {i > 0 ? <Divider /> : null}
            <View style={styles.businessRow}>
              <View style={styles.businessName}>
                <ThemedText type="smallBold">{app.clientName}</ThemedText>
                <ThemedText type="caption" themeColor="textSecondary">
                  {[app.clientHost, accessOf(app), `connected ${shortDate(app.createdAt)}`, `last used ${shortDate(app.lastUsedAt)}`].filter(Boolean).join(' · ')}
                </ThemedText>
              </View>
              <Button size="sm" variant="danger" label="Disconnect" loading={busy === app.id} disabled={busy !== null} onPress={() => remove(app)} />
            </View>
          </View>
        ))
      )}
      <InlineError message={error} />
      <Divider />
      <ConnectorChangesList />
      {confirmDialog}
    </Card>
  );
}

/** What a connected app may do, in a few words, from the scopes it was allowed. */
function accessOf(app: ConnectedApp): string {
  const ids = new Set(app.scopes.map((s) => s.id));
  if (ids.has(SCOPE_DELETE)) return 'can read, change and delete';
  if (ids.has(SCOPE_WRITE)) return 'can read and change';
  return 'read only';
}

/** A day as the person's locale writes it, short. */
const shortDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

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
  // The businesses the user owns in spaces of their own go too (deleteMyData), and they leave those shared with them:
  // named, so it's not a surprise.
  const { businesses, shared } = useFinance();
  const owned = businesses.filter((b) => b.role === 'owner');
  const joined = businesses.filter((b) => b.role !== 'owner');
  const { groups } = useGroups();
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
          : `This deletes your account${user?.email ? ` (${user.email})` : ''} and everything stored for it: settings, accounts, transactions, categories, rules, imports, receipts and their files, the receipt log, and synced invoices and payments.${shared && owned.length ? ` Your ${owned.length === 1 ? 'business' : 'businesses'} (${owned.map((b) => b.name).join(', ')}) ${owned.length === 1 ? 'is' : 'are'} deleted too, with everything in ${owned.length === 1 ? 'it' : 'them'}.` : ''}${joined.length ? ` You leave ${joined.map((b) => b.name).join(', ')}, shared with you: ${joined.length === 1 ? 'it stays its owner’s' : 'they stay their owners’'}.` : ''}${groups?.length ? ' You leave your shared groups: what’s in them stays for the others, and a group only you are in is deleted.' : ''} Your invoicing platform’s sync for it stops working. It can’t be undone, so download your data first if you want a copy.`}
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
  businessRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  businessName: { flex: 1, minWidth: 0, paddingVertical: Spacing.two },
});
