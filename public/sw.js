/* Budget's service worker: a minimal, safe one.
 *
 * - Pages (navigations): network first, so a deploy reaches the user on the next load. Offline, the last
 *   index.html whose build files were all cached is shown instead (the app is a single-page app: every
 *   route is the same index.html).
 * - Hashed build files (/_expo/static/, /assets/): cache first. Their names change whenever their
 *   content does, so a cached copy is never stale.
 * - Everything else, and anything on another origin (Firestore, Firebase Auth, Google sign-in, Storage),
 *   goes straight to the network: this worker doesn't touch it. Firestore keeps its own offline copy.
 * - The paths Hosting sends to a function (SERVER_PATHS: the connector's /oauth/authorize, which a browser opens,
 *   and the rest) aren't the app's routes: never answered with index.html, they go to the network too.
 * - POST /share: the Web Share Target (Android). The shared files are kept in Cache Storage, then the
 *   app is opened at /import?shared=1 to pick them up.
 *
 * It takes over as soon as it's installed (skipWaiting + clients.claim). That's safe because it never
 * serves an old app: pages always come from the network when online, and cached files are only ever
 * the exact hashed files a page asks for. The app itself notices a newer deploy and offers to reload.
 *
 * Registered by src/data/pwa.ts, in production builds only. Firebase Hosting serves this file with
 * Cache-Control: no-cache (firebase.json), so the browser checks for a new version on every load.
 */

// Bump when the caching below changes: activate then deletes the old caches.
const VERSION = 'v1';
const SHELL_CACHE = `budget-shell-${VERSION}`;
const STATIC_CACHE = `budget-static-${VERSION}`;
// Not versioned: files shared but not yet opened must survive an update. Keep in step with src/lib/pwa.ts.
const SHARE_CACHE = 'budget-share';
const SHARE_INBOX = '/share-inbox/';
// The app's HTML: every route of this single-page app is the same index.html, which '/' serves.
const SHELL_URL = '/';
// Each deploy adds a few hashed files; keep the newest ones so the cache doesn't grow forever.
const MAX_STATIC_ENTRIES = 60;
// Every build file a page loads: its src= and href= under /_expo/static/. Keep in step with src/lib/pwa.ts.
const SHELL_FILE = /\b(?:src|href)="([^"]*\/_expo\/static\/[^"]+)"/g;
// Paths that aren't the app's: Firebase's reserved /__/, and the ones firebase.json's rewrites send to the connector.
const SERVER_PATHS = ['/__/', '/mcp', '/oauth/', '/.well-known/'];

self.addEventListener('install', (event) => {
  // Only the HTML shell and the build files it loads are fetched up front. The page registering this
  // worker has just loaded those files, so they come from the browser's HTTP cache.
  event.waitUntil(
    fetch(SHELL_URL, { cache: 'no-cache', credentials: 'same-origin' })
      .then((response) => (response.ok && isHtml(response) ? keepShell(response) : undefined))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, STATIC_CACHE, SHARE_CACHE]);
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith('budget-') && !keep.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })()
  );
});

/** The page sends the hashed files it already loaded, so the first visit works offline too. */
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'cache-files' || !Array.isArray(data.urls)) return;
  const urls = data.urls.filter((u) => typeof u === 'string' && isHashedAsset(new URL(u, self.location.origin)));
  event.waitUntil(Promise.all(urls.slice(0, 50).map((u) => cacheFirst(new Request(u)).catch(() => undefined))).then(trimStatic));
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  // Other origins (Firestore, Auth, Google, Storage), Firebase's reserved /__/ paths and the connector's: not ours.
  if (url.origin !== self.location.origin || SERVER_PATHS.some((p) => url.pathname.startsWith(p))) return;

  if (request.method === 'POST' && url.pathname === '/share') {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== 'GET') return;

  if (request.mode === 'navigate' && isAppRoute(url)) {
    event.respondWith(networkFirstPage(event));
    return;
  }
  if (isHashedAsset(url)) {
    event.respondWith(cacheFirst(request));
  }
  // Anything else (manifest, icons, sw.js, the app's own update check): the network, as without a worker.
});

/** A route of the single-page app: no file extension (or index.html itself). */
function isAppRoute(url) {
  const last = url.pathname.split('/').pop() || '';
  return url.pathname === '/index.html' || !last.includes('.');
}

function isHashedAsset(url) {
  return url.origin === self.location.origin && (url.pathname.startsWith('/_expo/static/') || url.pathname.startsWith('/assets/'));
}

/**
 * Every route is the same index.html, so fetch that (revalidated, never a stale HTTP-cached copy) and
 * keep it for offline. The address bar keeps the route; the app's router reads it from there.
 */
async function networkFirstPage(event) {
  try {
    let response = await fetch(SHELL_URL, { cache: 'no-cache', credentials: 'same-origin' });
    // A page can't be answered with a redirected response (a host that redirects '/', say): copy it.
    if (response.redirected) response = new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
    // Kept for offline once its build files are too; the page doesn't wait for that.
    if (response.ok && isHtml(response)) event.waitUntil(keepShell(response.clone()));
    return response;
  } catch (error) {
    const cached = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE });
    if (cached) return cached;
    throw error;
  }
}

/**
 * Keeps a page as the offline copy, but only once every build file it loads is in the static cache,
 * fetching any that aren't. A page kept before its files (a load cut off on a weak signal) would open
 * blank offline, while the previous page and its files still work: so if any file can't be had, or
 * the page names none (not the app: a captive portal's page, say), the previous page stays.
 */
async function keepShell(response) {
  try {
    const files = shellFilesOf(await response.clone().text());
    if (!files.length) return;
    const kept = await Promise.all(files.map(ensureCached));
    if (!kept.every(Boolean)) return;
    await (await caches.open(SHELL_CACHE)).put(SHELL_URL, response);
  } catch {
    // Keep the previous page.
  }
}

/** The same-origin build files (absolute URLs) a page loads. Keep in step with shellFilesOf in src/lib/pwa.ts. */
function shellFilesOf(html) {
  const urls = new Set();
  for (const m of html.matchAll(SHELL_FILE)) {
    const url = new URL(m[1], self.location.origin);
    if (url.origin === self.location.origin && url.pathname.startsWith('/_expo/static/')) urls.add(url.href);
  }
  return [...urls];
}

async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = (await cache.match(request)) || ((await fetching.get(request.url)) && (await cache.match(request)));
  if (cached) return cached;
  const response = fetch(request);
  await intoCache(request.url, response.then((r) => r.clone()));
  return response;
}

/** Whether a build file is in the static cache, fetching it if it isn't. */
async function ensureCached(url) {
  const cache = await caches.open(STATIC_CACHE);
  // Waits for a fetch already under way (the page's own). If that one fails (the page was closed, say),
  // this one isn't tied to the page, so it tries again.
  if ((await cache.match(url)) || (await fetching.get(url))) return true;
  return intoCache(url, fetch(url, { credentials: 'same-origin' }));
}

// Build files on their way into the static cache, by URL: a promise of whether each got there. The page
// and keepShell often want the same files at once (a 2.7 MB entry script), so one waits for the other.
const fetching = new Map();

/** Puts a fetched build file into the static cache. Resolves to whether it was kept; never rejects. */
function intoCache(url, responsePromise) {
  const done = responsePromise
    .then(async (response) => {
      // Firebase Hosting answers a file that's gone (an old build's) with index.html: never keep that as a script.
      if (response.status !== 200 || response.type !== 'basic' || isHtml(response)) return false;
      await (await caches.open(STATIC_CACHE)).put(url, response);
      trimStatic();
      return true;
    })
    .catch(() => false);
  fetching.set(url, done);
  done.then(() => {
    if (fetching.get(url) === done) fetching.delete(url);
  });
  return done;
}

function isHtml(response) {
  return (response.headers.get('content-type') || '').includes('text/html');
}

let trimming = null;
function trimStatic() {
  trimming =
    trimming ||
    (async () => {
      try {
        const cache = await caches.open(STATIC_CACHE);
        const keys = await cache.keys();
        // The offline page's own files stay, however old: it can't start without them. A newer build's
        // files, waiting for its page to replace that one (keepShell), are the newest, so they stay too.
        const shell = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE });
        const needed = new Set(shell ? shellFilesOf(await shell.text()) : []);
        // keys() lists entries oldest first.
        const old = keys.filter((k) => !needed.has(k.url));
        await Promise.all(old.slice(0, Math.max(0, keys.length - MAX_STATIC_ENTRIES)).map((k) => cache.delete(k)));
      } finally {
        trimming = null;
      }
    })();
  return trimming;
}

/**
 * The share target: keep the shared files (replacing any not yet opened) and open the import screen,
 * which routes each one (statements to the import, images and PDFs on to a receipt). 303 turns the
 * POST into a GET of that page.
 */
async function receiveShare(request) {
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter((f) => f && typeof f === 'object' && 'arrayBuffer' in f);
    const cache = await caches.open(SHARE_CACHE);
    const old = await cache.keys();
    await Promise.all(old.filter((r) => new URL(r.url).pathname.startsWith(SHARE_INBOX)).map((r) => cache.delete(r)));
    const id = Date.now().toString(36);
    await Promise.all(
      files.map((file, i) =>
        cache.put(
          new Request(`${SHARE_INBOX}${id}/${i}`),
          new Response(file, {
            headers: {
              'Content-Type': file.type || 'application/octet-stream',
              'X-File-Name': encodeURIComponent(file.name || ''),
              'X-Shared-At': String(Date.now()),
            },
          })
        )
      )
    );
    return Response.redirect(files.length ? '/import?shared=1' : '/import?shared=none', 303);
  } catch {
    return Response.redirect('/import?shared=error', 303);
  }
}
