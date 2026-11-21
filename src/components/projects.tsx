import { router, usePathname } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Radius, Spacing } from '@/constants/theme';
import { useFinance } from '@/data/finance';
import { clockOut } from '@/data/project-actions';
import { useNow, useProjects } from '@/data/projects';
import { useBreakpoint } from '@/hooks/use-breakpoint';
import { useTheme } from '@/hooks/use-theme';
import { categoryFitsOwner, categoryGroupsFor } from '@/lib/business';
import { addDays, formatDay, todayISO } from '@/lib/dates';
import { centsToInput, formatMoney, parseUserMoney } from '@/lib/money';
import {
  MAX_PROJECT_CENTS,
  MAX_PROJECT_NAME,
  MAX_PROJECT_TEXT,
  assignmentOf,
  atLocal,
  bankMatches,
  entryMs,
  entryTimes,
  formatDuration,
  localClock,
  localDate,
  newProjectDocId,
  parseClock,
  taggable,
  type Assignment,
  type Project,
  type ProjectCost,
  type TimeEntry,
} from '@/lib/projects';
import type { Transaction } from '@/lib/types';

import { CategoryPicker } from './finance';
import { ThemedText } from './themed-text';
import { Button, ChipGroup, DateField, Divider, InlineError, Sheet, TextField } from './ui';
import { useUndo, useUndoShowing } from './undo-toast';

/* ----------------------------------------------------------------- labels */

/**
 * Names what time or a cost counts for: "Studio · Supplies", "Studio", "Groceries" (a personal category), or "Not
 * assigned" for neither. A business or category that's gone reads as such.
 */
export function useAssignmentLabel(): (a: Assignment) => string {
  const { businesses, categoriesById } = useFinance();
  return useMemo(() => {
    const business = new Map(businesses.map((b) => [b.id, b.name]));
    return (a: Assignment) => {
      const parts = [
        a.businessId ? (business.get(a.businessId) ?? 'Removed business') : null,
        a.categoryId ? (categoriesById.get(a.categoryId)?.name ?? 'Deleted category') : null,
      ].filter(Boolean);
      return parts.length ? parts.join(' · ') : 'Not assigned';
    };
  }, [businesses, categoriesById]);
}

/** The categories offered for an assignment: a business's own, or the personal spending and income ones. */
const groupsFor = (businessId: string | null) => (businessId ? categoryGroupsFor(businessId).filter((g) => g !== 'transfer') : categoryGroupsFor(null).filter((g) => g !== 'transfer'));

/** Pick a business (or none) and a category (or none) for it. */
export function AssignmentFields({ value, onChange }: { value: Assignment; onChange: (a: Assignment) => void }) {
  const { businesses, categoriesById, categoriesOf } = useFinance();
  const options = [
    { value: '', label: 'No business' },
    ...businesses.map((b) => ({ value: b.id, label: b.name })),
    // One since deleted, or no longer shared: kept, so saving doesn't change it unseen.
    ...(value.businessId && !businesses.some((b) => b.id === value.businessId) ? [{ value: value.businessId, label: 'Removed business' }] : []),
  ];
  const pickBusiness = (id: string) => {
    const businessId = id || null;
    // A category of the other side can't stay: a business's supplies don't fit personal time. Nor can one not among
    // the new business's own (another business's), which the picker wouldn't show; a removed one has none to check.
    const open = !businessId || businesses.some((b) => b.id === businessId);
    const keeps =
      categoryFitsOwner(value.categoryId, businessId, categoriesById) && (!value.categoryId || !open || categoriesOf(businessId).some((c) => c.id === value.categoryId));
    onChange({ businessId, categoryId: keeps ? value.categoryId : null });
  };
  return (
    <View style={{ gap: Spacing.three }}>
      {/* Shown for a removed business too, even with none left: "No business" is the way off it. */}
      {businesses.length || value.businessId ? <ChipGroup label="Business" options={options} value={value.businessId ?? ''} onChange={pickBusiness} /> : null}
      <View style={{ gap: 6 }}>
        <ThemedText type="smallBold">Category</ThemedText>
        <CategoryPicker
          value={value.categoryId}
          onChange={(categoryId) => onChange({ ...value, categoryId })}
          groups={groupsFor(value.businessId)}
          businessId={value.businessId && businesses.some((b) => b.id === value.businessId) ? value.businessId : null}
        />
      </View>
    </View>
  );
}

/**
 * An entry's or cost's assignment: the project's, or one of its own. `value` null follows the project.
 */
function OverrideFields({ project, value, onChange }: { project: Project; value: Assignment | null; onChange: (a: Assignment | null) => void }) {
  const label = useAssignmentLabel();
  const projects = assignmentOf({}, project);
  return (
    <View style={{ gap: Spacing.three }}>
      <ChipGroup<'project' | 'own'>
        label="Counts for"
        options={[
          { value: 'project', label: `Same as the project (${label(projects)})` },
          { value: 'own', label: 'Something else' },
        ]}
        value={value ? 'own' : 'project'}
        onChange={(v) => onChange(v === 'own' ? (value ?? projects) : null)}
      />
      {value ? <AssignmentFields value={value} onChange={onChange} /> : null}
    </View>
  );
}

/* ---------------------------------------------------------------- project */

/** Add or change a project: its name, what it's for, its hourly rate. */
export function ProjectSheet({ visible, project, onClose, onCreated }: { visible: boolean; project: Project | null; onClose: () => void; onCreated?: (id: string) => void }) {
  if (!visible) return null;
  return <ProjectForm key={project?.id ?? 'new'} project={project} onClose={onClose} onCreated={onCreated} />;
}

function ProjectForm({ project, onClose, onCreated }: { project: Project | null; onClose: () => void; onCreated?: (id: string) => void }) {
  const { store } = useFinance();
  const [name, setName] = useState(project?.name ?? '');
  const [assignment, setAssignment] = useState<Assignment>({ businessId: project?.businessId ?? null, categoryId: project?.categoryId ?? null });
  const [rate, setRate] = useState(project?.hourlyRateCents ? centsToInput(project.hourlyRateCents) : '');
  const [error, setError] = useState<string | null>(null);
  // One ID per form: Save twice writes the same project, not two.
  const [id] = useState(() => project?.id ?? newProjectDocId());
  const draft = JSON.stringify([name, assignment, rate]);
  const [opened] = useState(draft);

  async function save() {
    const trimmed = name.trim();
    if (!trimmed) return setError('Give it a name.');
    const rateCents = rate.trim() ? parseUserMoney(rate) : null;
    if (rate.trim() && (rateCents == null || rateCents < 0 || rateCents > MAX_PROJECT_CENTS)) return setError('Enter a rate like 85, or leave it empty.');
    try {
      await store.writeProjectDocs([
        {
          kind: 'projects',
          put: {
            id,
            name: trimmed,
            businessId: assignment.businessId,
            categoryId: assignment.categoryId,
            hourlyRateCents: rateCents || null,
            archived: project?.archived ?? false,
            createdAt: project?.createdAt ?? Date.now(),
          },
        },
      ]);
      onClose();
      if (!project) onCreated?.(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={project ? 'Edit project' : 'New project'}
      dirty={draft !== opened}
      onSubmit={save}
      footer={
        <>
          <Button label="Cancel" onPress={onClose} />
          <Button label="Save" variant="primary" onPress={save} shortcut="Mod+Enter" />
        </>
      }>
      <TextField label="Name" value={name} onChangeText={setName} onSubmitEditing={save} placeholder="Kitchen reno, Acme website…" maxLength={MAX_PROJECT_NAME} autoFocus={!project} />
      <TextField
        label="Hourly rate"
        prefix="$"
        value={rate}
        onChangeText={setRate}
        onSubmitEditing={save}
        inputMode="decimal"
        keyboardType="decimal-pad"
        placeholder="Optional"
        hint="With a rate, the hours you clock show what they’re worth."
      />
      <ThemedText type="small" themeColor="textSecondary">
        What it’s for. Its time and costs follow this, unless you change one of them.
      </ThemedText>
      <AssignmentFields value={assignment} onChange={setAssignment} />
      <InlineError message={error} />
    </Sheet>
  );
}

/* ------------------------------------------------------------- time entry */

/** Add time afterwards, or change an entry: its day, from and to (to left empty keeps a running clock running). */
export function TimeEntrySheet({ visible, entry, project, onClose }: { visible: boolean; entry: TimeEntry | null; project: Project; onClose: () => void }) {
  if (!visible) return null;
  return <TimeEntryForm key={entry?.id ?? 'new'} entry={entry} project={project} onClose={onClose} />;
}

function TimeEntryForm({ entry, project, onClose }: { entry: TimeEntry | null; project: Project; onClose: () => void }) {
  const { store } = useFinance();
  const undo = useUndo();
  const [date, setDate] = useState(entry ? localDate(entry.start) : todayISO());
  const [from, setFrom] = useState(entry ? localClock(entry.start) : '');
  const [to, setTo] = useState(entry?.end != null ? localClock(entry.end) : '');
  const [note, setNote] = useState(entry?.note ?? '');
  const [assign, setAssign] = useState<Assignment | null>(entry?.assign ?? null);
  const [error, setError] = useState<string | null>(null);
  const [id] = useState(() => entry?.id ?? newProjectDocId());
  const running = !!entry && entry.end == null;
  const draft = JSON.stringify([date, from, to, note, assign]);
  const [opened] = useState(draft);

  // While the day, From and To are as the form showed them, the entry keeps its own times: ones the form can't show
  // (seconds, a clock run over days, one stopped in the minute it started) aren't rewritten by a changed note.
  const asOpened = !!entry && date === localDate(entry.start) && from === localClock(entry.start) && to === (entry.end != null ? localClock(entry.end) : '');
  const start = parseClock(from);
  const end = parseClock(to);
  const times =
    entry && asOpened && entry.end != null
      ? { start: entry.start, end: entry.end }
      : // The same time twice would be a whole day: surely a typo.
        start != null && end != null && start !== end
        ? entryTimes(date, start, end)
        : null;
  const length = times ? formatDuration(times.end - times.start) : null;
  const endDay = times ? localDate(times.end) : date;

  async function save() {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('Pick a day.');
    if (start == null) return setError('Enter when it started, like 9:00 or 1:30pm.');
    if (end == null && !(running && !to.trim())) return setError('Enter when it ended, like 17:30.');
    if (!asOpened && start === end) return setError('From and To are the same time.');
    const startMs = entry && asOpened ? entry.start : (times?.start ?? atLocal(date, start));
    const endMs = times?.end ?? null;
    if (endMs == null && startMs > Date.now()) return setError('A running clock can’t start in the future.');
    try {
      await store.writeProjectDocs([
        { kind: 'timeEntries', put: { id, projectId: project.id, start: startMs, end: endMs, note: note.trim(), assign, createdAt: entry?.createdAt ?? Date.now() } },
      ]);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  async function remove() {
    if (!entry) return;
    try {
      await store.writeProjectDocs([{ kind: 'timeEntries', delete: entry.id }]);
      onClose();
      undo({ message: `Deleted ${formatDuration(entryMs(entry, Date.now()))} on ${project.name}`, undo: () => store.writeProjectDocs([{ kind: 'timeEntries', put: entry }]) });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t delete.');
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={entry ? 'Edit time' : `Add time to ${project.name}`}
      dirty={draft !== opened}
      onSubmit={save}
      footer={
        <>
          {entry ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} style={{ marginRight: 'auto' }} /> : null}
          <Button label="Cancel" onPress={onClose} />
          <Button label="Save" variant="primary" onPress={save} shortcut="Mod+Enter" />
        </>
      }>
      <DateField label="Day" value={date} onChange={setDate} onSubmit={save} />
      <View style={styles.pair}>
        <TextField label="From" value={from} onChangeText={setFrom} onSubmitEditing={save} placeholder="9:00" autoCapitalize="none" style={styles.half} />
        <TextField
          label="To"
          value={to}
          onChangeText={setTo}
          onSubmitEditing={save}
          placeholder={running ? 'Still running' : '17:30'}
          autoCapitalize="none"
          style={styles.half}
        />
      </View>
      <ThemedText type="small" themeColor="textSecondary" tabular>
        {length
          ? `${length} h${endDay === date ? '' : endDay === addDays(date, 1) ? ', ending the next day' : `, ending ${formatDay(endDay)}`}`
          : running
            ? 'Leave “To” empty to keep the clock running.'
            : 'Times like 9:00, 13:30 or 1:30pm.'}
      </ThemedText>
      <TextField label="Note" value={note} onChangeText={setNote} placeholder="Optional" maxLength={MAX_PROJECT_TEXT} />
      <OverrideFields project={project} value={assign} onChange={setAssign} />
      <InlineError message={error} />
    </Sheet>
  );
}

/* ------------------------------------------------------------------- cost */

/**
 * Add a cost by hand, or change one. Once the money shows up on a statement, "Find it in the bank" offers the
 * rows of that amount near its day: picking one tags the row to the project and drops the typed-in cost, so it
 * isn't counted twice.
 */
export function CostSheet({ visible, cost, project, rows, onClose }: { visible: boolean; cost: ProjectCost | null; project: Project; rows: Transaction[] | null; onClose: () => void }) {
  if (!visible) return null;
  return <CostForm key={cost?.id ?? 'new'} cost={cost} project={project} rows={rows} onClose={onClose} />;
}

function CostForm({ cost, project, rows, onClose }: { cost: ProjectCost | null; project: Project; rows: Transaction[] | null; onClose: () => void }) {
  const { store, accountsById, roleOf } = useFinance();
  const undo = useUndo();
  const [date, setDate] = useState(cost?.date ?? todayISO());
  const [amount, setAmount] = useState(cost ? centsToInput(cost.cents) : '');
  const [description, setDescription] = useState(cost?.description ?? '');
  const [assign, setAssign] = useState<Assignment | null>(cost?.assign ?? null);
  const [error, setError] = useState<string | null>(null);
  const [id] = useState(() => cost?.id ?? newProjectDocId());
  const draft = JSON.stringify([date, amount, description, assign]);
  const [opened] = useState(draft);

  const matches = useMemo(
    () => (cost && rows ? bankMatches(cost, rows).filter((t) => t.projectId !== project.id && taggable(t, accountsById, roleOf)).slice(0, 5) : []),
    [cost, rows, project.id, accountsById, roleOf]
  );

  async function save() {
    const cents = parseUserMoney(amount);
    if (cents == null || cents <= 0 || cents > MAX_PROJECT_CENTS) return setError('Enter an amount, like 24.99.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return setError('Pick a day.');
    try {
      await store.writeProjectDocs([
        { kind: 'projectCosts', put: { id, projectId: project.id, date, cents, description: description.trim(), assign, createdAt: cost?.createdAt ?? Date.now() } },
      ]);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  async function remove() {
    if (!cost) return;
    try {
      await store.writeProjectDocs([{ kind: 'projectCosts', delete: cost.id }]);
      onClose();
      undo({ message: `Deleted ${formatMoney(cost.cents)} from ${project.name}`, undo: () => store.writeProjectDocs([{ kind: 'projectCosts', put: cost }]) });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t delete.');
    }
  }

  /** The typed-in cost becomes the bank row: the row is tagged, the cost goes. Undo does both back. */
  async function swapForRow(t: Transaction) {
    if (!cost) return;
    try {
      const before = t.projectId ?? null;
      await store.updateTransaction(t.id, { projectId: project.id });
      await store.writeProjectDocs([{ kind: 'projectCosts', delete: cost.id }]);
      onClose();
      undo({
        message: `Swapped for “${t.description}” from the bank`,
        undo: async () => {
          await store.writeProjectDocs([{ kind: 'projectCosts', put: cost }]);
          await store.updateTransaction(t.id, { projectId: before });
        },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  return (
    <Sheet
      visible
      onClose={onClose}
      title={cost ? 'Edit cost' : `Add a cost to ${project.name}`}
      dirty={draft !== opened}
      onSubmit={save}
      footer={
        <>
          {cost ? <Button label="Delete" icon="delete" variant="ghost" onPress={remove} style={{ marginRight: 'auto' }} /> : null}
          <Button label="Cancel" onPress={onClose} />
          <Button label="Save" variant="primary" onPress={save} shortcut="Mod+Enter" />
        </>
      }>
      <View style={styles.pair}>
        <TextField label="Amount" prefix="$" value={amount} onChangeText={setAmount} onSubmitEditing={save} inputMode="decimal" keyboardType="decimal-pad" placeholder="0.00" style={styles.half} autoFocus={!cost} />
        <DateField label="Day" value={date} onChange={setDate} onSubmit={save} style={styles.half} />
      </View>
      <TextField label="What for" value={description} onChangeText={setDescription} onSubmitEditing={save} placeholder="Lumber, parking…" maxLength={MAX_PROJECT_TEXT} />
      <OverrideFields project={project} value={assign} onChange={setAssign} />
      {cost ? (
        <View style={{ gap: Spacing.two }}>
          <Divider />
          <ThemedText type="smallBold">Find it in the bank</ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            Paid by card or from an account you import? Swap this for the bank row, so it isn’t counted twice.
          </ThemedText>
          {rows === null ? (
            <ThemedText type="small" themeColor="textMuted">
              Loading your transactions…
            </ThemedText>
          ) : matches.length === 0 ? (
            <ThemedText type="small" themeColor="textMuted">
              No bank row of {formatMoney(cost.cents)} within 10 days of {formatDay(cost.date)} yet.
            </ThemedText>
          ) : (
            matches.map((t) => <BankRow key={t.id} transaction={t} actionLabel="Use this" onPress={() => swapForRow(t)} />)
          )}
        </View>
      ) : null}
      <InlineError message={error} />
    </Sheet>
  );
}

/* -------------------------------------------------------------- bank rows */

function BankRow({ transaction: t, actionLabel, onPress, tagged }: { transaction: Transaction; actionLabel: string; onPress: () => void; tagged?: boolean }) {
  const { accountsById } = useFinance();
  return (
    <View style={styles.bankRow}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <ThemedText numberOfLines={1}>{t.description}</ThemedText>
        <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
          {formatDay(t.date)} · {accountsById.get(t.accountId)?.name ?? 'Unknown account'}
        </ThemedText>
      </View>
      <ThemedText tabular style={{ fontWeight: 600 }}>
        {formatMoney(-t.amountCents)}
      </ThemedText>
      <Button size="sm" variant={tagged ? 'ghost' : 'secondary'} label={actionLabel} onPress={onPress} />
    </View>
  );
}

/** How far back "Add from the bank" looks. */
const BANK_DAYS = 120;
const BANK_SHOWN = 40;

/**
 * Tag bank rows to the project: the last BANK_DAYS days' money out, searchable, the ones already tagged to it
 * first. A row tagged to another project says so, and moves here if picked.
 */
export function BankRowsSheet({ visible, project, rows, onClose }: { visible: boolean; project: Project; rows: Transaction[] | null; onClose: () => void }) {
  if (!visible) return null;
  return <BankRowsForm project={project} rows={rows} onClose={onClose} />;
}

function BankRowsForm({ project, rows, onClose }: { project: Project; rows: Transaction[] | null; onClose: () => void }) {
  const { store, accountsById, roleOf } = useFinance();
  const { projects } = useProjects();
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Tagged or untagged while the sheet is open: shown at once, before the rows come back changed.
  const [changed, setChanged] = useState<Record<string, string | null>>({});
  const since = addDays(todayISO(), -BANK_DAYS);
  const nameOf = useMemo(() => new Map((projects ?? []).map((p) => [p.id, p.name])), [projects]);
  const tagOf = (t: Transaction) => (t.id in changed ? changed[t.id] : (t.projectId ?? null));

  const shown = useMemo(() => {
    if (!rows) return [];
    const q = query.trim().toLowerCase();
    return rows
      // Money out of the user's own, in CAD (taggable).
      .filter((t) => t.amountCents < 0 && t.date >= since && !t.transferId && taggable(t, accountsById, roleOf))
      .filter((t) => !q || t.description.toLowerCase().includes(q) || centsToInput(-t.amountCents).includes(q))
      .sort((a, b) => Number(b.projectId === project.id) - Number(a.projectId === project.id) || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
      .slice(0, BANK_SHOWN);
  }, [rows, query, since, accountsById, roleOf, project.id]);

  async function toggle(t: Transaction) {
    const next = tagOf(t) === project.id ? null : project.id;
    setError(null);
    setChanged((c) => ({ ...c, [t.id]: next }));
    try {
      await store.updateTransaction(t.id, { projectId: next });
    } catch (e) {
      setChanged((c) => ({ ...c, [t.id]: t.projectId ?? null }));
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  return (
    <Sheet visible onClose={onClose} title={`Add from the bank`} footer={<Button label="Done" variant="primary" onPress={onClose} />}>
      <ThemedText type="small" themeColor="textSecondary">
        Money out in the last {BANK_DAYS} days. A row keeps its own category; tagging it only counts it toward {project.name}. You can also pick a project in any transaction’s editor.
      </ThemedText>
      <TextField label="Search" value={query} onChangeText={setQuery} placeholder="Description or amount" autoCapitalize="none" />
      {rows === null ? (
        <ThemedText type="small" themeColor="textMuted">
          Loading your transactions…
        </ThemedText>
      ) : shown.length === 0 ? (
        <ThemedText type="small" themeColor="textMuted">
          Nothing matches.
        </ThemedText>
      ) : (
        shown.map((t) => {
          const tag = tagOf(t);
          const here = tag === project.id;
          const elsewhere = tag && !here ? (nameOf.get(tag) ?? null) : null;
          return (
            <View key={t.id}>
              <BankRow transaction={t} actionLabel={here ? 'Remove' : elsewhere ? 'Move here' : 'Add'} tagged={here} onPress={() => toggle(t)} />
              {elsewhere ? (
                <ThemedText type="caption" themeColor="textMuted">
                  On {elsewhere} now
                </ThemedText>
              ) : null}
            </View>
          );
        })
      )}
      <InlineError message={error} />
    </Sheet>
  );
}

/* ------------------------------------------------------------- clock pill */

/**
 * While a clock runs: its project and time, over every screen but Projects (which shows it large), above the tab
 * bar on a phone. Tap for Projects; Stop clocks out, with Undo.
 */
export function ClockPill() {
  const { store } = useFinance();
  const { running, projects } = useProjects();
  const pathname = usePathname();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { hasSidebar } = useBreakpoint();
  const undo = useUndo();
  // The undo toast floats in the same place: the pill moves up above it, so Stop stays in reach.
  const toastUp = useUndoShowing();
  const now = useNow(!!running);
  const stopping = useRef(false);
  if (!running || pathname.startsWith('/projects')) return null;
  const project = projects?.find((p) => p.id === running.projectId);
  const name = project?.name ?? 'Deleted project';

  async function stop() {
    if (!running || stopping.current) return;
    stopping.current = true;
    try {
      undo(await clockOut(store, running, name));
    } finally {
      stopping.current = false;
    }
  }

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.pillWrap,
        hasSidebar
          ? { right: Spacing.four, bottom: Spacing.four + (toastUp ? TOAST_ROOM : 0), alignItems: 'flex-end' }
          : {
              left: Spacing.three + insets.left,
              right: Spacing.three + insets.right,
              // As the toast: above the tab bar (52 tall, padded for the home indicator).
              bottom: 52 + 6 + Math.max(insets.bottom, 6) + Spacing.two + (toastUp ? TOAST_ROOM : 0),
              alignItems: 'stretch',
            },
      ]}>
      <View style={[styles.pill, { backgroundColor: theme.primary }]}>
        <Pressable
          onPress={() => router.navigate('/projects')}
          accessibilityRole="button"
          accessibilityLabel={`Clocked in on ${name}, ${formatDuration(entryMs(running, now))}. Open Projects`}
          style={styles.pillMain}>
          <View style={[styles.liveDot, { backgroundColor: theme.good }]} />
          <ThemedText type="smallBold" numberOfLines={1} style={{ color: theme.onPrimary, flexShrink: 1 }}>
            {name}
          </ThemedText>
          <ThemedText type="smallBold" tabular style={{ color: theme.onPrimary }}>
            {formatDuration(entryMs(running, now), true)}
          </ThemedText>
        </Pressable>
        <Button size="sm" variant="ghost" icon="clock" label="Stop" textColor={theme.onPrimary} onPress={stop} />
      </View>
    </View>
  );
}

/** How far the clock pill moves up while the undo toast is showing. */
const TOAST_ROOM = 64;

const styles = StyleSheet.create({
  pair: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.three },
  half: { flexGrow: 1, flexBasis: 140 },
  bankRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingVertical: 6 },
  pillWrap: { position: 'absolute' },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.one,
    borderRadius: Radius.pill,
    paddingLeft: Spacing.three,
    paddingRight: 4,
    minHeight: 44,
    maxWidth: 460,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 6,
  },
  pillMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: Spacing.two, minHeight: 44 },
  liveDot: { width: 8, height: 8, borderRadius: 4 },
});
