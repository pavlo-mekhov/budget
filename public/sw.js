/* Budget's service worker: a minimal, safe one.
 *
 * - Pages (navigations): network first, so a deploy reaches the user on the next load. Offline, the last
 *   index.html seen is shown instead (the app is a single-page app: every route is the same index.html).
 * - Hashed build files (/_expo/static/, /assets/): cache first. Their names change whenever their
 *   content does, so a cached copy is never stale.
 * - Everything else, and anything on another origin (Firestore, Firebase Auth, Google sign-in, Storage),
 *   goes straight to the network: this worker doesn't touch it. Firestore keeps its own offline copy.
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

self.addEventListener('install', (event) => {
  // Only the tiny HTML shell is fetched up front; the app's files are cached as the page loads them.
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.add(new Request(SHELL_URL, { cache: 'no-cache' })))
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
  // Other origins (Firestore, Auth, Google, Storage) and Firebase's reserved /__/ paths: not ours.
  if (url.origin !== self.location.origin || url.pathname.startsWith('/__/')) return;

  if (request.method === 'POST' && url.pathname === '/share') {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== 'GET') return;

  if (request.mode === 'navigate' && isAppRoute(url)) {
    event.respondWith(networkFirstPage());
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
async function networkFirstPage() {
  try {
    let response = await fetch(SHELL_URL, { cache: 'no-cache', credentials: 'same-origin' });
    // A page can't be answered with a redirected response (a host that redirects '/', say): copy it.
    if (response.redirected) response = new Response(response.body, { status: response.status, statusText: response.statusText, headers: response.headers });
    if (response.ok && isHtml(response)) {
      const copy = response.clone();
      caches.open(SHELL_CACHE).then((cache) => cache.put(SHELL_URL, copy)).catch(() => undefined);
    }
    return response;
  } catch (error) {
    const cached = await caches.match(SHELL_URL, { cacheName: SHELL_CACHE });
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  // Firebase Hosting answers a file that's gone (an old build's) with index.html: never keep that as a script.
  if (response.status === 200 && response.type === 'basic' && !isHtml(response)) {
    await cache.put(request, response.clone());
    trimStatic();
  }
  return response;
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
        // keys() lists entries oldest first.
        await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_STATIC_ENTRIES)).map((k) => cache.delete(k)));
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
