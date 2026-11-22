/**
 * Pure helpers for the installable web app: what a file shared to the app is, and whether a newer
 * build has been deployed. The browser side (service worker, install prompt) is in src/data/pwa.ts.
 */

/**
 * The Cache Storage cache the service worker (public/sw.js) puts shared files in. Not versioned: a new
 * service worker mustn't delete files that were shared but not yet opened. Keep in step with sw.js.
 */
export const SHARE_CACHE = 'budget-share';
/** Where in SHARE_CACHE the service worker files each shared file: `${SHARE_INBOX}<share id>/<index>`. */
export const SHARE_INBOX = '/share-inbox/';

/** What a shared file can be used for. A PDF is either a Neo statement or a receipt, so the user picks. */
export type SharedKind = 'statement' | 'image' | 'pdf' | 'unsupported';

export const STATEMENT_EXTENSIONS = ['csv', 'ofx', 'qfx', 'qbo'] as const;
export const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif'] as const;

const STATEMENT_TYPES = new Set([
  'text/csv',
  'text/comma-separated-values',
  'text/x-csv',
  'application/csv',
  'application/x-csv',
  // Windows (and some Android file managers) label CSV files as Excel.
  'application/vnd.ms-excel',
  'application/x-ofx',
  'application/ofx',
  'application/vnd.intu.qfx',
  'application/x-qfx',
  'application/vnd.intu.qbo',
  'application/x-qbo',
]);

/** The file name's extension, lower case, without the dot ('' if none). */
export function extensionOf(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * What a shared file is, from its name and MIME type. The extension wins when it's one we know, since
 * phones often label bank files `application/octet-stream`; an unknown extension (.xlsx, .txt) is
 * unsupported whatever the type says. With no extension, the type decides.
 */
export function classifySharedFile(file: { name: string; type: string }): SharedKind {
  const ext = extensionOf(file.name);
  if ((STATEMENT_EXTENSIONS as readonly string[]).includes(ext)) return 'statement';
  if ((IMAGE_EXTENSIONS as readonly string[]).includes(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (ext) return 'unsupported';
  const type = file.type.toLowerCase().split(';')[0].trim();
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('image/')) return 'image';
  if (STATEMENT_TYPES.has(type)) return 'statement';
  return 'unsupported';
}

const IMAGE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  gif: 'image/gif',
};

/**
 * The MIME type to keep a shared file under as a receipt, or null if it isn't an image or PDF. Phones
 * often label files `application/octet-stream`, which the receipt reader won't take and would try to
 * open as an image, so the type comes from what the file was classified as. Images other than JPEG, PNG
 * and WebP keep an image/* type, so the app converts them to JPEG before uploading.
 */
export function receiptTypeOf(file: { name: string; type: string }): string | null {
  const kind = classifySharedFile(file);
  if (kind === 'pdf') return 'application/pdf';
  if (kind !== 'image') return null;
  const type = file.type.toLowerCase().split(';')[0].trim();
  return IMAGE_TYPES[extensionOf(file.name)] ?? (type.startsWith('image/') ? type : null);
}

/**
 * Whether a file is HEIC/HEIF (an iPhone's photos), by its first 12 bytes: the brand in its `ftyp` box. By content,
 * not name or type, since Chrome on Windows often gives a .heic file no type and a renamed one keeps its brand.
 */
export function isHeic(head: Uint8Array): boolean {
  if (head.length < 12) return false;
  const box = String.fromCharCode(...head.slice(4, 8));
  const brand = String.fromCharCode(...head.slice(8, 12));
  return box === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].includes(brand);
}

/**
 * What the receipt pickers offer. On the web the file dialog filters by this, and Windows doesn't count .heic as
 * image/* unless the HEIF extension is installed, so the extensions are named too. Native pickers take MIME types only.
 */
export const RECEIPT_PICK_TYPES: string[] = ['image/*', 'application/pdf'];
export const RECEIPT_PICK_TYPES_WEB: string[] = ['image/*', '.heic', '.heif', 'application/pdf'];

/**
 * Which of the shared files to open: the first one the app can use (the import screen and a receipt
 * take one file at a time). `extra` counts the other usable files, `unsupported` names the rest.
 */
export function pickSharedFile<T extends { name: string; type: string }>(files: T[]): { file: T | null; kind: SharedKind; extra: number; unsupported: string[] } {
  const kinds = files.map((f) => classifySharedFile(f));
  const index = kinds.findIndex((k) => k !== 'unsupported');
  return {
    file: index >= 0 ? files[index] : null,
    kind: index >= 0 ? kinds[index] : 'unsupported',
    extra: kinds.filter((k, i) => k !== 'unsupported' && i !== index).length,
    unsupported: files.filter((_, i) => kinds[i] === 'unsupported').map((f) => f.name || 'A file'),
  };
}

/**
 * The path of the app's entry script in an exported index.html (`/_expo/static/js/web/entry-<hash>.js`).
 * Its hash changes with every build that changes the app, so a different one means a new deploy.
 */
export function entryScriptOf(html: string): string | null {
  const m = /\bsrc="((?:https?:\/\/[^"/]+)?\/_expo\/static\/js\/web\/entry-[0-9a-f]+\.js)"/.exec(html);
  if (!m) return null;
  return m[1].replace(/^https?:\/\/[^/]+/, '');
}

/**
 * Every build file (/_expo/static/: scripts and stylesheets) an exported index.html loads, as paths
 * on `origin`. The page can't start without all of them, so the service worker keeps a new index.html
 * for offline only once they're all cached. Files on other origins aren't the worker's to cache.
 * public/sw.js has its own copy (it can't import this): keep the two in step.
 */
export const SHELL_FILE = /\b(?:src|href)="([^"]*\/_expo\/static\/[^"]+)"/g;

export function shellFilesOf(html: string, origin: string): string[] {
  const paths = new Set<string>();
  for (const m of html.matchAll(SHELL_FILE)) {
    const url = new URL(m[1], origin);
    if (url.origin === origin && url.pathname.startsWith('/_expo/static/')) paths.add(url.pathname + url.search);
  }
  return [...paths];
}

/** Whether the deployed index.html runs a different build from the one on screen. Unknown counts as no. */
export function isNewDeploy(currentEntry: string | null, deployedHtml: string): boolean {
  const deployed = entryScriptOf(deployedHtml);
  return !!currentEntry && !!deployed && deployed !== currentEntry;
}
