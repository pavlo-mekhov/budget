/**
 * The month and category a receipt was filed under, from its path in a folder tree of receipts (the backlog
 * import): "2025/03 March/Gas/IMG_0001.jpg", "2025-03/Materials/home depot.pdf", "Receipts 2025/March/Food - lunch.jpg"
 * and the like. Folders are read before the file's name, deepest first; a date in the file's name ("IMG_20250314")
 * only fills in a month no folder gave. Pure, so it's tested on paths (scan/__tests__).
 */

export interface FolderCategory {
  id: string;
  label: string;
}

export interface PathHint {
  year: number | null;
  month: number | null;
  categoryId: string | null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "March", "mar", "Sept" → 3, 9; anything else null. */
function monthWord(word: string): number | null {
  const w = word.toLowerCase();
  if (w.length < 3) return null;
  const i = MONTHS.findIndex((m) => w.startsWith(m) && (w === m || 'january february march april may june july august september october november december sept'.split(' ').some((full) => full.startsWith(w))));
  return i === -1 ? null : i + 1;
}

const validYear = (y: number) => y >= 1990 && y <= 2100;
const validMonth = (m: number) => m >= 1 && m <= 12;

/** The year and month a folder's name holds, as far as it says. */
export function dateOfFolder(name: string): { year: number | null; month: number | null } {
  const s = name.trim();
  // 2025-03, 2025_03, 2025.03, 2025 03
  let m = /(?:^|\D)((?:19|20)\d{2})[-_. ](\d{1,2})(?:\D|$)/.exec(s);
  if (m && validMonth(Number(m[2]))) return { year: Number(m[1]), month: Number(m[2]) };
  // 03-2025, 3.2025
  m = /(?:^|\D)(\d{1,2})[-_. ]((?:19|20)\d{2})(?:\D|$)/.exec(s);
  if (m && validMonth(Number(m[1]))) return { year: Number(m[2]), month: Number(m[1]) };
  const words = s.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const year = words.map(Number).find((n) => Number.isInteger(n) && validYear(n)) ?? null;
  const named = words.map(monthWord).find((n) => n != null) ?? null;
  if (named) return { year, month: named };
  // "03", "3", "03 - receipts": a folder named for a month by its number alone.
  const lead = /^(\d{1,2})(?:\D|$)/.exec(s);
  if (lead && validMonth(Number(lead[1])) && !year) return { year: null, month: Number(lead[1]) };
  return { year, month: null };
}

/**
 * A date in a file's name: 2025-03-14, 2025_03_14, 20250314 (as phones and scanners name them). It's when the photo
 * was taken, which may be months after the receipt (a backlog photographed in one go), so it's never a filing month:
 * only the latest the receipt can be dated (takenAt).
 */
export function dateOfFileName(name: string): { year: number; month: number; day: number } | null {
  const m = /(?:^|\D)((?:19|20)\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:\D|$)/.exec(name);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  return validYear(year) && validMonth(month) && day >= 1 && day <= 31 ? { year, month, day } : null;
}

/** The end of the day a file's name says its photo was taken (epoch ms, UTC), or null. */
export function takenAt(path: string): number | null {
  const file = (path.split(/[\\/]+/).pop() ?? '').replace(/\.[A-Za-z0-9]+$/, '');
  const d = dateOfFileName(file);
  if (!d) return null;
  const t = Date.UTC(d.year, d.month - 1, d.day, 23, 59, 59);
  return new Date(t).getUTCDate() === d.day ? t : null;
}

const key = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '');

/**
 * The category a name points to: a category's label or ID, or an alias ("fuel" → gas), as the whole name or one of
 * its words. Null when none, or more than one, does.
 */
export function categoryOfName(name: string, categories: FolderCategory[], aliases: Record<string, string> = {}): string | null {
  const byKey = new Map<string, string>();
  for (const c of categories) {
    byKey.set(key(c.label), c.id);
    byKey.set(key(c.id), c.id);
  }
  for (const [alias, id] of Object.entries(aliases)) if (categories.some((c) => c.id === id)) byKey.set(key(alias), id);
  const whole = byKey.get(key(name));
  if (whole) return whole;
  const found = new Set(name.split(/[^A-Za-z0-9]+/).flatMap((w) => byKey.get(key(w)) ?? []));
  return found.size === 1 ? [...found][0] : null;
}

/** What a receipt's path (relative to the backlog's folder, with / or \) says it was filed under. */
export function hintFromPath(relPath: string, categories: FolderCategory[], aliases: Record<string, string> = {}): PathHint {
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  const file = (parts.pop() ?? '').replace(/\.[A-Za-z0-9]+$/, '');
  let year: number | null = null;
  let month: number | null = null;
  let categoryId: string | null = null;
  for (const folder of [...parts].reverse()) {
    const d = dateOfFolder(folder);
    if (year == null && d.year != null) year = d.year;
    if (month == null && d.month != null) month = d.month;
    if (categoryId == null && d.year == null && d.month == null) categoryId = categoryOfName(folder, categories, aliases);
  }
  if (categoryId == null) categoryId = categoryOfName(file, categories, aliases);
  return { year, month, categoryId };
}
