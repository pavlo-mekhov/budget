import { addDays, daysBetween, toISODate } from './dates';
import { randomId } from './hash';
import { moneyHolder, rowEditable } from './members';
import { isMirror, rowCurrency } from './mirrors';
import { formatMoney } from './money';
import { MAX_NAME_LENGTH, type Account, type Currency, type Role, type Transaction } from './types';

/**
 * Projects: work the user clocks time on and logs costs against, each for a business, a category, both or neither.
 * A view of its own: nothing here counts in the budget, the Business tab or tax (a bank row tagged to a project
 * already counts there through its own category).
 *
 * Firestore: users/{uid}/projects, users/{uid}/timeEntries and users/{uid}/projectCosts, the user's own (like the
 * receipt log), whichever business a project is for. A bank row is tagged by its projectId (Transaction.projectId).
 */

/** Whose an entry or cost is, and under which category: a business's ID or null (personal), and a category or none. */
export interface Assignment {
  businessId: string | null;
  categoryId: string | null;
}

export interface Project {
  id: string;
  name: string;
  /** The business it's for; null for none (personal). */
  businessId: string | null;
  /** The category its time and costs go under; null for none. */
  categoryId: string | null;
  /** What an hour of it is worth, in cents; null for hours only. */
  hourlyRateCents: number | null;
  /** Done with: kept, with its time and costs, out of the list. */
  archived: boolean;
  createdAt: number;
}

/** A stretch of time on a project: clocked in and out, or typed in afterwards. */
export interface TimeEntry {
  id: string;
  projectId: string;
  /** Epoch ms. */
  start: number;
  /** Epoch ms; null while the clock is running. */
  end: number | null;
  note: string;
  /** Unset or null: the project's. */
  assign?: Assignment | null;
  createdAt: number;
}

/** A cost typed in for a project: one no bank row has (cash, materials on hand), or not imported yet. */
export interface ProjectCost {
  id: string;
  projectId: string;
  /** "YYYY-MM-DD" */
  date: string;
  /** Positive integer cents. */
  cents: number;
  description: string;
  /** Unset or null: the project's. */
  assign?: Assignment | null;
  createdAt: number;
}

export type ProjectDocs = { projects: Project; timeEntries: TimeEntry; projectCosts: ProjectCost };
export type ProjectKind = keyof ProjectDocs;
/** One write to the projects' collections: a document put whole (created, changed or put back), or deleted. */
export type ProjectWrite = { [K in ProjectKind]: { kind: K; put: ProjectDocs[K] } | { kind: K; delete: string } }[ProjectKind];

/** firestore.rules rejects longer or larger. */
export const MAX_PROJECT_NAME = MAX_NAME_LENGTH;
export const MAX_PROJECT_TEXT = 500;
export const MAX_PROJECT_CENTS = 100_000_000 - 1;

export const newProjectDocId = () => randomId();

const isId = (v: unknown) => typeof v === 'string' && v.length >= 1 && v.length <= 128;
const isIdOrNull = (v: unknown) => v == null || isId(v);
const isCents = (v: unknown, min: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= MAX_PROJECT_CENTS;

function isValidAssignment(a: unknown): boolean {
  if (a == null) return true;
  if (typeof a !== 'object') return false;
  const { businessId, categoryId } = a as Partial<Assignment>;
  return isIdOrNull(businessId) && isIdOrNull(categoryId);
}

export function isValidProject(p: Omit<Project, 'id'>): boolean {
  return (
    typeof p.name === 'string' &&
    p.name.trim().length > 0 &&
    p.name.length <= MAX_PROJECT_NAME &&
    isIdOrNull(p.businessId) &&
    isIdOrNull(p.categoryId) &&
    (p.hourlyRateCents == null || isCents(p.hourlyRateCents, 0)) &&
    (p.archived == null || typeof p.archived === 'boolean') &&
    Number.isInteger(p.createdAt)
  );
}

export function isValidTimeEntry(e: Omit<TimeEntry, 'id'>): boolean {
  return (
    isId(e.projectId) &&
    Number.isInteger(e.start) &&
    e.start > 0 &&
    (e.end == null || (Number.isInteger(e.end) && e.end >= e.start)) &&
    (e.note == null || (typeof e.note === 'string' && e.note.length <= MAX_PROJECT_TEXT)) &&
    isValidAssignment(e.assign) &&
    Number.isInteger(e.createdAt)
  );
}

export function isValidProjectCost(c: Omit<ProjectCost, 'id'>): boolean {
  return (
    isId(c.projectId) &&
    typeof c.date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(c.date) &&
    isCents(c.cents, 1) &&
    (c.description == null || (typeof c.description === 'string' && c.description.length <= MAX_PROJECT_TEXT)) &&
    isValidAssignment(c.assign) &&
    Number.isInteger(c.createdAt)
  );
}

export const PROJECT_VALIDATORS: { [K in ProjectKind]: (row: ProjectDocs[K]) => boolean } = {
  projects: isValidProject,
  timeEntries: isValidTimeEntry,
  projectCosts: isValidProjectCost,
};

/** A stored document as the app reads it: fields older documents may lack get their defaults. */
export function normalizeProjectDoc<K extends ProjectKind>(kind: K, row: ProjectDocs[K]): ProjectDocs[K] {
  if (kind === 'projects') {
    const p = row as Project;
    return { ...p, businessId: p.businessId ?? null, categoryId: p.categoryId ?? null, hourlyRateCents: p.hourlyRateCents ?? null, archived: !!p.archived } as ProjectDocs[K];
  }
  if (kind === 'timeEntries') {
    const e = row as TimeEntry;
    return { ...e, end: e.end ?? null, note: e.note ?? '', assign: e.assign ?? null } as ProjectDocs[K];
  }
  const c = row as ProjectCost;
  return { ...c, description: c.description ?? '', assign: c.assign ?? null } as ProjectDocs[K];
}

/** What's stored for a document: every field, null where unset (Firestore can't store undefined). */
export function projectDocData<K extends ProjectKind>(kind: K, row: ProjectDocs[K]): Record<string, unknown> {
  const normalized = normalizeProjectDoc(kind, row);
  if (!PROJECT_VALIDATORS[kind](normalized)) throw new Error('That can’t be saved: check the name, times and amounts.');
  const { id: _, ...rest } = normalized as ProjectDocs[K] & { id: string };
  const assign = (a: Assignment | null | undefined) => (a ? { businessId: a.businessId ?? null, categoryId: a.categoryId ?? null } : null);
  return 'assign' in rest ? { ...rest, assign: assign((rest as { assign?: Assignment | null }).assign) } : rest;
}

/* ------------------------------------------------------------------ assignment */

export function assignmentOf(item: { assign?: Assignment | null }, project: Pick<Project, 'businessId' | 'categoryId'> | undefined): Assignment {
  return item.assign ?? { businessId: project?.businessId ?? null, categoryId: project?.categoryId ?? null };
}

export const assignmentKey = (a: Assignment) => `${a.businessId ?? ''}|${a.categoryId ?? ''}`;

/* ------------------------------------------------------------------------ time */

/** The clock that's running, if any: the latest started, should there somehow be two. */
export function runningEntry(entries: readonly TimeEntry[]): TimeEntry | null {
  let found: TimeEntry | null = null;
  for (const e of entries) if (e.end == null && (!found || e.start > found.start)) found = e;
  return found;
}

/** How long an entry ran: until now, while it's running. */
export function entryMs(e: Pick<TimeEntry, 'start' | 'end'>, now: number): number {
  return Math.max(0, (e.end ?? now) - e.start);
}

/** "1:05" (hours and minutes), or with seconds "1:05:09", for a running clock. */
export function formatDuration(ms: number, withSeconds = false): string {
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const mm = String(m).padStart(2, '0');
  return withSeconds ? `${h}:${mm}:${String(s).padStart(2, '0')}` : `${h}:${mm}`;
}

/** What time at a rate is worth, to the cent. */
export function timeValueCents(ms: number, rateCents: number | null): number {
  return rateCents ? Math.round((ms * rateCents) / 3_600_000) : 0;
}

/** The local calendar day an instant falls on, "YYYY-MM-DD". */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return toISODate(d.getFullYear(), d.getMonth() + 1, d.getDate())!;
}

/** "09:05", local. */
export function localClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * A typed length of time, in ms: "1:30", "1.5", "1.5h", "90m", "2h 15m", "45 min". Null when it isn't one, or is
 * none or over a day and a half (36 hours: a longer one is surely a typo).
 */
export function parseDuration(text: string): number | null {
  const s = text.trim().toLowerCase().replace(/,/g, '.');
  if (!s) return null;
  let minutes: number | null = null;
  let m: RegExpExecArray | null;
  if ((m = /^(\d{1,2}):([0-5]\d)$/.exec(s))) minutes = Number(m[1]) * 60 + Number(m[2]);
  else if ((m = /^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?)?$/.exec(s))) minutes = Number(m[1]) * 60;
  else if ((m = /^(\d+)\s*(?:m|min|mins|minutes?)$/.exec(s))) minutes = Number(m[1]);
  else if ((m = /^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hours?)\s*(\d+)\s*(?:m|min|mins|minutes?)?$/.exec(s))) minutes = Number(m[1]) * 60 + Number(m[2]);
  if (minutes == null || !Number.isFinite(minutes)) return null;
  const ms = Math.round(minutes * 60_000);
  return ms > 0 && ms <= 36 * 3_600_000 ? ms : null;
}

/** A typed time of day, as minutes after midnight: "9", "9:05", "09:05", "14:30", "2:30pm", "9am". Null when it isn't one. */
export function parseClock(text: string): number | null {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/.exec(text.trim().toLowerCase());
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (min > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (m[3].startsWith('p') ? 12 : 0);
  } else if (h > 23) return null;
  return h * 60 + min;
}

/** The instant a local day and time of day (minutes after midnight) fall on. */
export function atLocal(date: string, minutes: number): number {
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(y, mo - 1, d, 0, minutes).getTime();
}

/**
 * Start and end of an entry typed as a day and two times: an end at or before the start is the next day's.
 * Null while the day is half typed (not YYYY-MM-DD), so a form can call it on every render.
 */
export function entryTimes(date: string, startMinutes: number, endMinutes: number): { start: number; end: number } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const start = atLocal(date, startMinutes);
  const end = atLocal(endMinutes <= startMinutes ? addDays(date, 1) : date, endMinutes);
  return { start, end };
}

/** A clock running longer than this probably wasn't stopped: the screen asks. */
export const LONG_RUNNING_MS = 12 * 3_600_000;

/* ---------------------------------------------------------------------- totals */

/** What a bank row tagged to a project cost it: money out is positive, a refund takes off. */
export const bankCostCents = (t: Pick<Transaction, 'amountCents'>) => -t.amountCents;

/**
 * Whether a tagged bank row counts in a project's totals: only in CAD. One in another currency (a US card) is left
 * out, as everywhere the app adds up money, there being no FX conversion; it's listed in its own currency instead.
 */
export const countsInCad = (t: Pick<Transaction, 'accountId' | 'currency'>, accountsById: Map<string, Pick<Account, 'currency'>>) =>
  rowCurrency(t, accountsById) === 'CAD';

/**
 * Is a row's tag another member's? Projects are each user's own, but a business's row is shared, with one projectId:
 * on a business's row shared with the user (moneyHolder), a tag that isn't one of `projectIds` is its owner's, and is
 * left as it is. On the user's own money (personal, or a business they own) only they tag (taggable), so an unknown
 * tag there is one of theirs since deleted, and reads as none.
 */
export function taggedByOthers(
  t: Pick<Transaction, 'accountId' | 'projectId'>,
  accountsById: Map<string, Pick<Account, 'businessId'>>,
  roleOf: (businessId: string) => Role | null,
  projectIds: ReadonlySet<string>
): boolean {
  return !!t.projectId && !projectIds.has(t.projectId) && !!moneyHolder(accountsById.get(t.accountId), roleOf);
}

/**
 * May the user tag this row to one of their projects? Their own money (personal, or a business they own:
 * moneyHolder) that they may change (rowEditable; not a mirror), in CAD (countsInCad). A bookkeeper's tag on the
 * owner's row would be a project the owner's app can't read, and the reverse, so each would replace the other's unseen.
 */
export function taggable(
  t: Pick<Transaction, 'accountId' | 'businessId' | 'source' | 'currency'>,
  accountsById: Map<string, Pick<Account, 'businessId' | 'currency'>>,
  roleOf: (businessId: string) => Role | null
): boolean {
  return !isMirror(t) && rowEditable(t, accountsById, roleOf) && !moneyHolder(accountsById.get(t.accountId), roleOf) && countsInCad(t, accountsById);
}

export interface Period {
  /** Inclusive "YYYY-MM-DD"; null: open. */
  from: string | null;
  to: string | null;
}

export const ALL_TIME: Period = { from: null, to: null };

const within = (date: string, p: Period) => (!p.from || date >= p.from) && (!p.to || date <= p.to);

export interface ProjectTotals {
  ms: number;
  /** Time at the project's rate. */
  valueCents: number;
  /** Typed-in costs. */
  typedCents: number;
  /** Bank rows tagged to it. */
  bankCents: number;
  costCents: number;
}

/** A project's time and costs in a period (by the day an entry started, a cost's or row's date). `rows`: in CAD (countsInCad). */
export function projectTotals(
  project: Pick<Project, 'id' | 'hourlyRateCents'>,
  entries: readonly TimeEntry[],
  costs: readonly ProjectCost[],
  rows: readonly Transaction[],
  now: number,
  period: Period = ALL_TIME
): ProjectTotals {
  let ms = 0;
  for (const e of entries) if (e.projectId === project.id && within(localDate(e.start), period)) ms += entryMs(e, now);
  let typedCents = 0;
  for (const c of costs) if (c.projectId === project.id && within(c.date, period)) typedCents += c.cents;
  let bankCents = 0;
  for (const t of rows) if (t.projectId === project.id && within(t.date, period)) bankCents += bankCostCents(t);
  return { ms, valueCents: timeValueCents(ms, project.hourlyRateCents), typedCents, bankCents, costCents: typedCents + bankCents };
}

export interface AssignmentTotals {
  assignment: Assignment;
  ms: number;
  valueCents: number;
  costCents: number;
}

/**
 * Every project's time and costs in a period, by what they're assigned to: an entry's or typed cost's own
 * assignment, else its project's; a bank row's own owner and category (`rowAssignment`), as the rest of the app
 * files it. Projects not in `projects` (deleted) are left out. `rows`: in CAD (countsInCad). Largest first.
 */
export function totalsByAssignment(
  projects: readonly Project[],
  entries: readonly TimeEntry[],
  costs: readonly ProjectCost[],
  rows: readonly Transaction[],
  rowAssignment: (t: Transaction) => Assignment,
  now: number,
  period: Period = ALL_TIME
): AssignmentTotals[] {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const out = new Map<string, AssignmentTotals>();
  const add = (a: Assignment, patch: Partial<Omit<AssignmentTotals, 'assignment'>>) => {
    const key = assignmentKey(a);
    const t = out.get(key) ?? { assignment: a, ms: 0, valueCents: 0, costCents: 0 };
    t.ms += patch.ms ?? 0;
    t.valueCents += patch.valueCents ?? 0;
    t.costCents += patch.costCents ?? 0;
    out.set(key, t);
  };
  for (const e of entries) {
    const p = byId.get(e.projectId);
    if (!p || !within(localDate(e.start), period)) continue;
    const ms = entryMs(e, now);
    add(assignmentOf(e, p), { ms, valueCents: timeValueCents(ms, p.hourlyRateCents) });
  }
  for (const c of costs) {
    const p = byId.get(c.projectId);
    if (p && within(c.date, period)) add(assignmentOf(c, p), { costCents: c.cents });
  }
  for (const t of rows) {
    if (t.projectId && byId.has(t.projectId) && within(t.date, period)) add(rowAssignment(t), { costCents: bankCostCents(t) });
  }
  return [...out.values()].sort((a, b) => b.costCents + b.valueCents - (a.costCents + a.valueCents) || b.ms - a.ms);
}

/* ------------------------------------------------------------- bank matching */

/** How far a bank row's date may be from a typed cost's to be offered as the same money. */
export const MATCH_DAYS = 10;

/**
 * Bank rows that may be the money a typed cost recorded: the same amount out, within MATCH_DAYS, not tagged to
 * another project. Closest first. The caller keeps the ones the user may tag (taggable).
 */
export function bankMatches(cost: Pick<ProjectCost, 'cents' | 'date' | 'projectId'>, rows: readonly Transaction[]): Transaction[] {
  return rows
    .filter((t) => t.amountCents === -cost.cents && Math.abs(daysBetween(cost.date, t.date)) <= MATCH_DAYS && (!t.projectId || t.projectId === cost.projectId))
    .sort((a, b) => Math.abs(daysBetween(cost.date, a.date)) - Math.abs(daysBetween(cost.date, b.date)) || (a.id < b.id ? -1 : 1));
}

/* ------------------------------------------------------------------------- CSV */

/** A number's cell (money, hours): never escaped as a formula, even when negative, so a spreadsheet adds it up. */
class NumberCell {
  constructor(readonly text: string) {}
}
type Cell = string | NumberCell;

/** Text that starts like a formula (=, +, -, @, a tab or CR) gets a leading apostrophe, so it's shown, not run. */
const cell = (v: Cell) => {
  const safe = v instanceof NumberCell ? v.text : /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const decimal = (cents: number) => new NumberCell((cents / 100).toFixed(2));
const hours = (ms: number) => new NumberCell((ms / 3_600_000).toFixed(2));

/**
 * One project's time and costs as a CSV, oldest first: what to bill from, or keep. Hours as a decimal (to the
 * hundredth) for a spreadsheet to add up. `assignmentLabel` names an assignment ("Studio · Supplies"). A bank row in
 * another currency (`currencyOf`) is listed in it, marked not counted, and left out of the totals (countsInCad).
 */
export function projectCsv(
  project: Project,
  entries: readonly TimeEntry[],
  costs: readonly ProjectCost[],
  rows: readonly Transaction[],
  assignmentLabel: (a: Assignment) => string,
  now: number,
  currencyOf: (t: Transaction) => Currency
): string {
  const lines: Cell[][] = [['Project', project.name], ['For', assignmentLabel(assignmentOf({}, project))]];
  if (project.hourlyRateCents) lines.push(['Rate per hour', decimal(project.hourlyRateCents)]);
  const totals = projectTotals(project, entries, costs, rows.filter((t) => currencyOf(t) === 'CAD'), now);
  lines.push(['Hours', hours(totals.ms)]);
  if (project.hourlyRateCents) lines.push(['Time value', decimal(totals.valueCents)]);
  lines.push(['Costs', decimal(totals.costCents)], []);

  lines.push(['Time'], ['Date', 'Start', 'End', 'Hours', 'Value', 'Note', 'For']);
  for (const e of entries.filter((x) => x.projectId === project.id).sort((a, b) => a.start - b.start)) {
    const ms = entryMs(e, now);
    lines.push([
      localDate(e.start),
      localClock(e.start),
      e.end == null ? 'running' : localClock(e.end),
      hours(ms),
      project.hourlyRateCents ? decimal(timeValueCents(ms, project.hourlyRateCents)) : '',
      e.note,
      assignmentLabel(assignmentOf(e, project)),
    ]);
  }
  lines.push([], ['Costs'], ['Date', 'Amount', 'Description', 'From', 'For']);
  const bankFrom = (currency: Currency) => (currency === 'CAD' ? 'Bank' : `Bank, in ${currency}: not counted`);
  const costRows: [string, Cell[]][] = [
    ...costs.filter((c) => c.projectId === project.id).map((c): [string, Cell[]] => [c.date, [c.date, decimal(c.cents), c.description, 'Typed in', assignmentLabel(assignmentOf(c, project))]]),
    ...rows.filter((t) => t.projectId === project.id).map((t): [string, Cell[]] => [t.date, [t.date, decimal(bankCostCents(t)), t.description, bankFrom(currencyOf(t)), '']]),
  ];
  for (const [, row] of costRows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) lines.push(row);
  return lines.map((l) => l.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function projectFileName(project: Pick<Project, 'name'>): string {
  const slug = project.name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
  return `project_${slug}.csv`;
}

/** "$1,234.00 at $80.00/h" style text for a project's rate. */
export function rateText(rateCents: number | null): string {
  return rateCents ? `${formatMoney(rateCents)}/h` : 'No rate';
}
