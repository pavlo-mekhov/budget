import { router, useLocalSearchParams } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { useAssignmentLabel, BankRowsSheet, CostSheet, ProjectSheet, TimeEntrySheet } from '@/components/projects';
import { saveCsv } from '@/components/save-csv';
import { ThemedText } from '@/components/themed-text';
import { Button, Card, ChipGroup, Divider, EmptyState, Grid, InlineError, Screen, SkeletonCard } from '@/components/ui';
import { useUndo } from '@/components/undo-toast';
import { Radius, Spacing } from '@/constants/theme';
import { useAllTransactions, useFinance } from '@/data/finance';
import { archiveProject, clockIn, clockOut, deleteProject } from '@/data/project-actions';
import { useNow, useProjects } from '@/data/projects';
import { useTheme } from '@/hooks/use-theme';
import { businessOf } from '@/lib/business';
import { formatDay, monthKey, monthRange, todayISO } from '@/lib/dates';
import { rowCurrency } from '@/lib/mirrors';
import { formatMoney } from '@/lib/money';
import {
  ALL_TIME,
  LONG_RUNNING_MS,
  assignmentOf,
  bankCostCents,
  countsInCad,
  entryMs,
  formatDuration,
  localClock,
  localDate,
  projectCsv,
  projectFileName,
  projectTotals,
  rateText,
  timeValueCents,
  totalsByAssignment,
  type Period,
  type Project,
  type ProjectCost,
  type TimeEntry,
} from '@/lib/projects';
import type { Currency, Transaction } from '@/lib/types';

type PeriodKey = 'month' | 'year' | 'all';

/** The whole month or year, not up to today: a cost or time dated later this month still counts in it. */
function periodOf(key: PeriodKey, today: string): Period {
  if (key === 'month') return monthRange(monthKey(today));
  if (key === 'year') return { from: `${today.slice(0, 4)}-01-01`, to: `${today.slice(0, 4)}-12-31` };
  return ALL_TIME;
}

const PERIOD_OPTIONS: { value: PeriodKey; label: string }[] = [
  { value: 'month', label: 'This month' },
  { value: 'year', label: 'This year' },
  { value: 'all', label: 'All time' },
];

/**
 * Projects (projects.ts): clock in and out, add time afterwards, log costs by hand or tag bank rows, and see what
 * each project took, and what it all came to by business and category. `?id=` opens one project.
 */
export default function ProjectsScreen() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { projects, entries, costs, running, error } = useProjects();
  const { accountsById } = useFinance();
  // Bank rows tagged to projects can be from any time: the whole history, once (shared with the Business tab's).
  const all = useAllTransactions(true);
  // Counted in CAD only (countsInCad); one in another currency is listed on its project, not counted.
  const tagged = useMemo(() => (all ? all.filter((t) => t.projectId && countsInCad(t, accountsById)) : null), [all, accountsById]);
  const otherCurrency = useMemo(() => (all ? all.filter((t) => t.projectId && !countsInCad(t, accountsById)) : []), [all, accountsById]);
  const [periodKey, setPeriodKey] = useState<PeriodKey>('month');
  const [sheet, setSheet] = useState<{ kind: 'project'; project: Project | null } | null>(null);

  const loading = projects === null || entries === null || costs === null;
  const project = id && projects ? projects.find((p) => p.id === id) : undefined;
  const open = (projectId: string | null) => router.setParams({ id: projectId ?? undefined });

  if (!loading && project) {
    return <ProjectDetail project={project} entries={entries!} costs={costs!} all={all} tagged={tagged} otherCurrency={otherCurrency} running={running} periodKey={periodKey} setPeriodKey={setPeriodKey} onBack={() => open(null)} />;
  }

  return (
    <Screen
      title="Projects"
      subtitle="Clock in, log costs, and see what each project took."
      actions={<Button size="sm" icon="add" label="New project" variant="primary" onPress={() => setSheet({ kind: 'project', project: null })} />}>
      <InlineError message={error} />
      {loading ? (
        error ? null : (
          <>
            <SkeletonCard lines={2} />
            <SkeletonCard lines={4} hero={false} />
          </>
        )
      ) : (
        <ProjectList
          projects={projects!}
          entries={entries!}
          costs={costs!}
          tagged={tagged}
          running={running}
          periodKey={periodKey}
          setPeriodKey={setPeriodKey}
          onOpen={open}
          onNew={() => setSheet({ kind: 'project', project: null })}
        />
      )}
      <ProjectSheet visible={sheet?.kind === 'project'} project={sheet?.project ?? null} onClose={() => setSheet(null)} />
    </Screen>
  );
}

/* --------------------------------------------------------------- the list */

function ProjectList({
  projects,
  entries,
  costs,
  tagged,
  running,
  periodKey,
  setPeriodKey,
  onOpen,
  onNew,
}: {
  projects: Project[];
  entries: TimeEntry[];
  costs: ProjectCost[];
  tagged: Transaction[] | null;
  running: TimeEntry | null;
  periodKey: PeriodKey;
  setPeriodKey: (k: PeriodKey) => void;
  onOpen: (id: string) => void;
  onNew: () => void;
}) {
  const { accountsById, businesses } = useFinance();
  const label = useAssignmentLabel();
  const now = useNow(!!running, 30_000);
  const [showArchived, setShowArchived] = useState(false);
  const period = periodOf(periodKey, todayISO());

  const sorted = useMemo(() => [...projects].sort((a, b) => a.name.localeCompare(b.name)), [projects]);
  const active = sorted.filter((p) => !p.archived);
  const archived = sorted.filter((p) => p.archived);
  const byAssignment = useMemo(
    () =>
      totalsByAssignment(
        projects,
        entries,
        costs,
        tagged ?? [],
        (t) => ({ businessId: businessOf(t, accountsById, businesses), categoryId: t.splits?.length ? null : t.categoryId }),
        now,
        period
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the period's bounds, not its object
    [projects, entries, costs, tagged, accountsById, businesses, now, period.from, period.to]
  );

  if (projects.length === 0) {
    return (
      <Card>
        <EmptyState
          icon="project"
          title="No projects yet"
          body="Make one for each job or piece of work. Clock in when you start, add costs as they come, and tie it to a business or a category, or neither."
          action={<Button label="New project" icon="add" variant="primary" onPress={onNew} />}
        />
      </Card>
    );
  }

  return (
    <View style={{ gap: Spacing.three }}>
      {running ? <RunningCard running={running} project={projects.find((p) => p.id === running.projectId)} /> : null}
      <ChipGroup<PeriodKey> options={PERIOD_OPTIONS} value={periodKey} onChange={setPeriodKey} />
      {active.length === 0 ? (
        <Card>
          <ThemedText themeColor="textSecondary">Every project is archived.</ThemedText>
        </Card>
      ) : (
        <Grid columns={2} minItemWidth={300}>
          {active.map((p) => (
            <ProjectCard key={p.id} project={p} entries={entries} costs={costs} tagged={tagged} running={running} period={period} label={label} onOpen={() => onOpen(p.id)} />
          ))}
        </Grid>
      )}
      {archived.length ? (
        <>
          <Button size="sm" variant="ghost" label={showArchived ? 'Hide archived' : `Show archived (${archived.length})`} onPress={() => setShowArchived((v) => !v)} style={{ alignSelf: 'flex-start' }} />
          {showArchived ? (
            <Grid columns={2} minItemWidth={300}>
              {archived.map((p) => (
                <ProjectCard key={p.id} project={p} entries={entries} costs={costs} tagged={tagged} running={running} period={period} label={label} onOpen={() => onOpen(p.id)} />
              ))}
            </Grid>
          ) : null}
        </>
      ) : null}
      {byAssignment.length ? (
        <Card title="By business and category">
          {byAssignment.map((t, i) => (
            <View key={i}>
              {i > 0 ? <Divider /> : null}
              <View style={styles.totalRow}>
                <ThemedText style={{ flex: 1, minWidth: 160 }} numberOfLines={2} themeColor={t.assignment.businessId || t.assignment.categoryId ? undefined : 'textSecondary'}>
                  {label(t.assignment)}
                </ThemedText>
                <View style={styles.totalNums}>
                  {t.ms ? (
                    <ThemedText type="small" themeColor="textSecondary" tabular>
                      {formatDuration(t.ms)} h{t.valueCents ? ` · ${formatMoney(t.valueCents)}` : ''}
                    </ThemedText>
                  ) : null}
                  <ThemedText tabular style={{ fontWeight: 600 }}>
                    {t.costCents ? formatMoney(t.costCents) : '—'}
                  </ThemedText>
                </View>
              </View>
            </View>
          ))}
          <ThemedText type="caption" themeColor="textMuted">
            Hours (and what they’re worth at each project’s rate), then costs. A bank row counts under its own business and category. Nothing here changes your budget or tax totals.
          </ThemedText>
        </Card>
      ) : null}
    </View>
  );
}

function ProjectCard({
  project,
  entries,
  costs,
  tagged,
  running,
  period,
  label,
  onOpen,
}: {
  project: Project;
  entries: TimeEntry[];
  costs: ProjectCost[];
  tagged: Transaction[] | null;
  running: TimeEntry | null;
  period: Period;
  label: (a: ReturnType<typeof assignmentOf>) => string;
  onOpen: () => void;
}) {
  const theme = useTheme();
  const isRunning = running?.projectId === project.id;
  const now = useNow(isRunning, 30_000);
  const totals = projectTotals(project, entries, costs, tagged ?? [], now, period);
  // The card opens the project; Clock in sits beside it, not inside it (a button can't hold a button on the web).
  return (
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: isRunning ? theme.good : theme.border }]}>
      <Pressable
        onPress={onOpen}
        accessibilityRole="button"
        accessibilityLabel={`${project.name}, ${formatDuration(totals.ms)} hours, ${formatMoney(totals.costCents)} costs`}
        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.cardOpen, (pressed || hovered) && { opacity: 0.75 }]}>
        <View style={{ minWidth: 0 }}>
          <ThemedText type="heading" numberOfLines={1}>
            {project.name}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
            {label(assignmentOf({}, project))}
            {project.hourlyRateCents ? ` · ${rateText(project.hourlyRateCents)}` : ''}
          </ThemedText>
        </View>
        <View style={styles.stats}>
          <Stat label="Time" value={`${formatDuration(totals.ms)} h`} />
          {project.hourlyRateCents ? <Stat label="Worth" value={formatMoney(totals.valueCents)} /> : null}
          <Stat label="Costs" value={formatMoney(totals.costCents)} />
        </View>
      </Pressable>
      <ClockButton project={project} running={running} size="sm" />
    </View>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ gap: 2 }}>
      <ThemedText type="label">{label}</ThemedText>
      <ThemedText type="smallBold" tabular>
        {value}
      </ThemedText>
    </View>
  );
}

/** Clock in on this project (stopping any other), or out of it. Undo either way. */
function ClockButton({ project, running, size = 'md' }: { project: Project; running: TimeEntry | null; size?: 'sm' | 'md' }) {
  const { store } = useFinance();
  const undo = useUndo();
  const busy = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const here = running?.projectId === project.id;

  async function press() {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    try {
      undo(here && running ? await clockOut(store, running, project.name) : await clockIn(store, project, running));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    } finally {
      busy.current = false;
    }
  }

  return (
    <View style={{ gap: 4, alignItems: 'flex-end' }}>
      <Button size={size} icon="clock" variant={here ? 'secondary' : 'primary'} label={here ? 'Clock out' : 'Clock in'} onPress={press} disabled={project.archived && !here} />
      {error ? <InlineError message={error} /> : null}
    </View>
  );
}

/** The clock that's running, large, with Clock out; one left running over LONG_RUNNING_MS asks when it really ended. */
function RunningCard({ running, project }: { running: TimeEntry; project: Project | undefined }) {
  const theme = useTheme();
  const now = useNow(true);
  const label = useAssignmentLabel();
  const [fixing, setFixing] = useState(false);
  const ms = entryMs(running, now);
  const startedToday = localDate(running.start) === todayISO();
  const since = `${startedToday ? '' : `${formatDay(localDate(running.start), true)} `}${localClock(running.start)}`;
  const fallback: Project = project ?? { id: running.projectId, name: 'Deleted project', businessId: null, categoryId: null, hourlyRateCents: null, archived: false, createdAt: 0 };

  return (
    <View style={[styles.running, { backgroundColor: theme.surface, borderColor: theme.good }]} accessibilityLiveRegion="polite">
      <View style={{ flex: 1, minWidth: 200, gap: 2 }}>
        <ThemedText type="label">Clocked in</ThemedText>
        <ThemedText type="subtitle" numberOfLines={1}>
          {fallback.name}
        </ThemedText>
        <ThemedText type="small" themeColor="textSecondary" numberOfLines={1}>
          Since {since} · {label(assignmentOf(running, project))}
        </ThemedText>
      </View>
      <ThemedText type="title" tabular>
        {formatDuration(ms, true)}
      </ThemedText>
      <ClockButton project={fallback} running={running} />
      {ms > LONG_RUNNING_MS ? (
        <View style={[styles.warn, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText type="small" style={{ flex: 1 }}>
            Running since {since}. Forgot to clock out?
          </ThemedText>
          <Button size="sm" label="Set when it ended" onPress={() => setFixing(true)} />
        </View>
      ) : null}
      {project ? <TimeEntrySheet visible={fixing} entry={running} project={project} onClose={() => setFixing(false)} /> : null}
    </View>
  );
}

/* ------------------------------------------------------------- one project */

function ProjectDetail({
  project,
  entries,
  costs,
  all,
  tagged,
  otherCurrency,
  running,
  periodKey,
  setPeriodKey,
  onBack,
}: {
  project: Project;
  entries: TimeEntry[];
  costs: ProjectCost[];
  all: Transaction[] | null;
  tagged: Transaction[] | null;
  /** Tagged rows in another currency: listed in it, not counted. */
  otherCurrency: Transaction[];
  running: TimeEntry | null;
  periodKey: PeriodKey;
  setPeriodKey: (k: PeriodKey) => void;
  onBack: () => void;
}) {
  const { store, accountsById } = useFinance();
  const theme = useTheme();
  const label = useAssignmentLabel();
  const undo = useUndo();
  const isRunning = running?.projectId === project.id;
  const now = useNow(isRunning, 30_000);
  const period = periodOf(periodKey, todayISO());
  const [sheet, setSheet] = useState<
    { kind: 'edit' } | { kind: 'time'; entry: TimeEntry | null } | { kind: 'cost'; cost: ProjectCost | null } | { kind: 'bank' } | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  const totals = projectTotals(project, entries, costs, tagged ?? [], now, period);
  const inPeriod = (date: string) => (!period.from || date >= period.from) && (!period.to || date <= period.to);
  const ownEntries = entries.filter((e) => e.projectId === project.id && inPeriod(localDate(e.start))).sort((a, b) => b.start - a.start);
  type CostLine = { key: string; date: string; text: string; source: string; cents: number; currency?: Currency; cost?: ProjectCost };
  const lines: CostLine[] = [
    ...costs.filter((c) => c.projectId === project.id && inPeriod(c.date)).map((c) => ({ key: c.id, date: c.date, text: c.description || 'Cost', source: 'Typed in', cents: c.cents, cost: c })),
    ...[...(tagged ?? []), ...otherCurrency]
      .filter((t) => t.projectId === project.id && inPeriod(t.date))
      .map((t) => {
        const currency = rowCurrency(t, accountsById);
        const source = accountsById.get(t.accountId)?.name ?? 'Bank';
        return { key: t.id, date: t.date, text: t.description, source: currency === 'CAD' ? source : `${source} · in ${currency}, not counted`, cents: bankCostCents(t), currency };
      }),
  ].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  async function setArchived(archived: boolean) {
    setError(null);
    try {
      // A clock running on it stops with it, in the same write; Undo starts it again.
      undo(await archiveProject(store, project, archived, isRunning ? running : null));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t save.');
    }
  }

  async function remove() {
    setError(null);
    try {
      // A clock running on it goes with it, so nothing runs on a project that's gone.
      const done = await deleteProject(store, project, entries, costs);
      onBack();
      undo(done);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That didn’t delete.');
    }
  }

  async function download() {
    setError(null);
    try {
      await saveCsv(projectFileName(project), projectCsv(project, entries, costs, [...(tagged ?? []), ...otherCurrency], label, Date.now(), (t) => rowCurrency(t, accountsById)));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t make the file.');
    }
  }

  return (
    <Screen
      title={project.name}
      subtitle={`${label(assignmentOf({}, project))} · ${rateText(project.hourlyRateCents)}${project.archived ? ' · Archived' : ''}`}
      actions={
        <View style={styles.actions}>
          <Button size="sm" variant="ghost" icon="chevronLeft" label="Projects" onPress={onBack} />
          <Button size="sm" icon="edit" label="Edit" onPress={() => setSheet({ kind: 'edit' })} />
        </View>
      }>
      {isRunning && running ? <RunningCard running={running} project={project} /> : null}
      <View style={styles.toolbar}>
        {!isRunning ? <ClockButton project={project} running={running} /> : null}
        <ChipGroup<PeriodKey> options={PERIOD_OPTIONS} value={periodKey} onChange={setPeriodKey} />
      </View>
      <View style={[styles.tiles, { borderColor: theme.border, backgroundColor: theme.surface }]}>
        <Tile label="Time" value={`${formatDuration(totals.ms)} h`} />
        {project.hourlyRateCents ? <Tile label="Worth" value={formatMoney(totals.valueCents)} /> : null}
        <Tile label="Costs" value={formatMoney(totals.costCents)} />
        {totals.typedCents && totals.bankCents ? <Tile label="Typed in · bank" value={`${formatMoney(totals.typedCents)} · ${formatMoney(totals.bankCents)}`} /> : null}
      </View>
      <InlineError message={error} />

      <Card title="Time" padded={false} action={<Button size="sm" icon="add" label="Add time" onPress={() => setSheet({ kind: 'time', entry: null })} />}>
        {ownEntries.length === 0 ? (
          <ThemedText type="small" themeColor="textSecondary" style={styles.empty}>
            No time {periodKey === 'all' ? 'yet' : 'in this period'}. Clock in, or add time you worked.
          </ThemedText>
        ) : (
          ownEntries.map((e, i) => {
            const ms = entryMs(e, now);
            return (
              <View key={e.id}>
                {i > 0 ? <Divider /> : null}
                <Pressable
                  onPress={() => setSheet({ kind: 'time', entry: e })}
                  accessibilityRole="button"
                  accessibilityLabel={`Edit time on ${formatDay(localDate(e.start))}, ${formatDuration(ms)} hours`}
                  style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.line, (pressed || hovered) && { backgroundColor: theme.backgroundElement }]}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <ThemedText numberOfLines={1}>
                      {formatDay(localDate(e.start), true)} · {localClock(e.start)}–{e.end == null ? 'now' : localClock(e.end)}
                    </ThemedText>
                    {e.note || e.assign ? (
                      <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
                        {[e.note, e.assign ? label(e.assign) : ''].filter(Boolean).join(' · ')}
                      </ThemedText>
                    ) : null}
                  </View>
                  {project.hourlyRateCents ? (
                    <ThemedText type="small" themeColor="textSecondary" tabular>
                      {formatMoney(timeValueCents(ms, project.hourlyRateCents))}
                    </ThemedText>
                  ) : null}
                  <ThemedText tabular style={[styles.num, { fontWeight: 600 }]}>
                    {formatDuration(ms)}
                  </ThemedText>
                </Pressable>
              </View>
            );
          })
        )}
      </Card>

      <Card
        title="Costs"
        padded={false}
        action={
          <View style={styles.actions}>
            <Button size="sm" icon="import" label="From bank" onPress={() => setSheet({ kind: 'bank' })} />
            <Button size="sm" icon="add" label="Add cost" onPress={() => setSheet({ kind: 'cost', cost: null })} />
          </View>
        }>
        {lines.length === 0 ? (
          <ThemedText type="small" themeColor="textSecondary" style={styles.empty}>
            No costs {periodKey === 'all' ? 'yet' : 'in this period'}. Add one by hand, tag bank rows here, or pick this project in a transaction’s editor.
          </ThemedText>
        ) : (
          lines.map((l, i) => (
            <View key={l.key}>
              {i > 0 ? <Divider /> : null}
              <Pressable
                disabled={!l.cost}
                onPress={() => l.cost && setSheet({ kind: 'cost', cost: l.cost })}
                accessibilityRole={l.cost ? 'button' : undefined}
                style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [styles.line, l.cost && (pressed || hovered) && { backgroundColor: theme.backgroundElement }]}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <ThemedText numberOfLines={1}>{l.text}</ThemedText>
                  <ThemedText type="caption" themeColor="textMuted" numberOfLines={1}>
                    {formatDay(l.date)} · {l.source}
                    {l.cost?.assign ? ` · ${label(l.cost.assign)}` : ''}
                  </ThemedText>
                </View>
                <ThemedText tabular style={[styles.num, { fontWeight: 600 }]}>
                  {formatMoney(l.cents, { currency: l.currency })}
                </ThemedText>
              </Pressable>
            </View>
          ))
        )}
      </Card>

      <View style={styles.footerActions}>
        <Button size="sm" icon="download" label="Download CSV" onPress={download} />
        <Button size="sm" label={project.archived ? 'Unarchive' : 'Archive'} onPress={() => setArchived(!project.archived)} />
        <Button size="sm" variant="ghost" icon="delete" label="Delete project" onPress={remove} />
      </View>

      <ProjectSheet visible={sheet?.kind === 'edit'} project={project} onClose={() => setSheet(null)} />
      <TimeEntrySheet visible={sheet?.kind === 'time'} entry={sheet?.kind === 'time' ? sheet.entry : null} project={project} onClose={() => setSheet(null)} />
      <CostSheet visible={sheet?.kind === 'cost'} cost={sheet?.kind === 'cost' ? sheet.cost : null} project={project} rows={all} onClose={() => setSheet(null)} />
      <BankRowsSheet visible={sheet?.kind === 'bank'} project={project} rows={all} onClose={() => setSheet(null)} />
    </Screen>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.tile}>
      <ThemedText type="label">{label}</ThemedText>
      <ThemedText type="subtitle" tabular numberOfLines={1}>
        {value}
      </ThemedText>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { flexDirection: 'row', alignItems: 'flex-start', borderWidth: 1, borderRadius: Radius.lg, padding: Spacing.three, gap: Spacing.two },
  cardOpen: { flex: 1, minWidth: 0, gap: Spacing.three },
  stats: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.four },
  totalRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: Spacing.three, rowGap: 2, paddingVertical: Spacing.two },
  totalNums: { flexDirection: 'row', alignItems: 'baseline', gap: Spacing.three, marginLeft: 'auto' },
  num: { minWidth: 64, textAlign: 'right' },
  running: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.three, borderWidth: 2, borderRadius: Radius.lg, padding: Spacing.three },
  warn: { flexBasis: '100%', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two, padding: Spacing.two, borderRadius: Radius.md },
  toolbar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: Spacing.two },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.four, borderWidth: 1, borderRadius: Radius.lg, padding: Spacing.three },
  tile: { gap: 2, minWidth: 110 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, paddingHorizontal: Spacing.three, paddingVertical: 10, minHeight: 48 },
  empty: { padding: Spacing.three },
  footerActions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
});
