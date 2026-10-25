import { router } from 'expo-router';
import { useEffect, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

import { isNewDeploy, SHARE_CACHE, SHARE_INBOX } from '@/lib/pwa';

/**
 * The installable web app, in the browser: the service worker (public/sw.js), the install prompt, the
 * "new version" check, and files shared to the app (Android's share sheet). Everything here is a no-op
 * on iOS/Android builds and during tests.
 */
const isWeb = () => Platform.OS === 'web' && typeof window !== 'undefined' && typeof document !== 'undefined';
const hasCaches = () => isWeb() && typeof caches !== 'undefined';

/** A tiny store React reads with useSyncExternalStore. */
function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      value = next;
      listeners.forEach((l) => l());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/* ------------------------------------------------------------ Install prompt */

/** Chromium's install prompt event (not in TypeScript's DOM types). */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export interface InstallState {
  /** Running as the installed app (no browser bars): nothing to install. */
  standalone: boolean;
  /** Chromium offered to install: show a button that opens its dialog. */
  canPrompt: boolean;
  /** iPhone or iPad, where installing is Share → Add to Home Screen. */
  ios: boolean;
  /** Installed during this visit. */
  installed: boolean;
}

const install = createStore<InstallState>({ standalone: false, canPrompt: false, ios: false, installed: false });
let deferredPrompt: BeforeInstallPromptEvent | null = null;

function isStandalone() {
  return window.matchMedia?.('(display-mode: standalone)').matches === true || (navigator as { standalone?: boolean }).standalone === true;
}

function isIos() {
  // iPadOS reports itself as a Mac, but Macs have no touch screen.
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

export function useInstallState(): InstallState {
  return useSyncExternalStore(install.subscribe, install.get, install.get);
}

/** Opens Chromium's install dialog. The event can be used once, so the button goes either way. */
export async function promptInstall(): Promise<void> {
  const event = deferredPrompt;
  if (!event) return;
  deferredPrompt = null;
  install.set({ ...install.get(), canPrompt: false });
  await event.prompt();
  const { outcome } = await event.userChoice;
  if (outcome === 'accepted') install.set({ ...install.get(), installed: true });
}

/* ------------------------------------------------------------- New version */

const update = createStore(false);
let lastCheck = 0;
const CHECK_EVERY_MS = 30 * 60 * 1000;
const MIN_GAP_MS = 60 * 1000;

/** True once a newer build is deployed than the one on screen. */
export function useUpdateAvailable(): boolean {
  return useSyncExternalStore(update.subscribe, update.get, update.get);
}

/** The entry script this page runs, as index.html names it. */
function currentEntry(): string | null {
  const script = document.querySelector<HTMLScriptElement>('script[src*="/_expo/static/js/web/entry-"]');
  return script ? new URL(script.src, window.location.href).pathname : null;
}

async function checkForUpdate() {
  if (update.get() || Date.now() - lastCheck < MIN_GAP_MS) return;
  lastCheck = Date.now();
  try {
    // The service worker leaves this request alone; no-store skips the HTTP cache too.
    const res = await fetch('/', { cache: 'no-store', credentials: 'same-origin' });
    if (res.ok && isNewDeploy(currentEntry(), await res.text())) update.set(true);
  } catch {
    // Offline: check again later.
  }
}

/* ---------------------------------------------------------- Service worker */

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const register = () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then(async () => {
        const ready = await navigator.serviceWorker.ready;
        // The hashed files this page already loaded, so the first visit works offline as well. They come
        // from the browser's HTTP cache: nothing is downloaded twice.
        const urls = performance
          .getEntriesByType('resource')
          .map((e) => e.name)
          .filter((u) => {
            const url = new URL(u);
            return url.origin === window.location.origin && (url.pathname.startsWith('/_expo/static/') || url.pathname.startsWith('/assets/'));
          });
        ready.active?.postMessage({ type: 'cache-files', urls });
      })
      .catch(() => undefined);
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

let started = false;

/**
 * Called once at startup (the root layout). The install prompt fires early, so it's listened for before
 * any screen mounts. The service worker and update checks run in production builds only: in development
 * any worker left over from a production build on this origin is removed instead.
 */
export function startPwa() {
  if (!isWeb() || started) return;
  started = true;

  install.set({ ...install.get(), standalone: isStandalone(), ios: isIos() });
  window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', () => install.set({ ...install.get(), standalone: isStandalone() }));
  window.addEventListener('beforeinstallprompt', (e) => {
    // Keep it for the button in Settings instead of Chrome's own banner.
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;
    install.set({ ...install.get(), canPrompt: true });
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    install.set({ ...install.get(), canPrompt: false, installed: true });
  });

  if (__DEV__) {
    navigator.serviceWorker
      ?.getRegistrations()
      .then((all) => all.forEach((r) => r.unregister()))
      .catch(() => undefined);
    return;
  }

  registerServiceWorker();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void checkForUpdate();
  });
  window.addEventListener('online', () => void checkForUpdate());
  setInterval(() => {
    if (document.visibilityState === 'visible') void checkForUpdate();
  }, CHECK_EVERY_MS);
}

/* ------------------------------------------------------------ Shared files */

export interface SharedFile {
  name: string;
  type: string;
  size: number;
  blob: Blob;
}

async function readEntry(cache: Cache, request: Request): Promise<SharedFile | null> {
  const res = await cache.match(request);
  if (!res) return null;
  const blob = await res.blob();
  let name = '';
  try {
    name = decodeURIComponent(res.headers.get('X-File-Name') ?? '');
  } catch {
    // A malformed name: go without.
  }
  return { name: name || 'Shared file', type: res.headers.get('Content-Type') ?? blob.type, size: blob.size, blob };
}

async function inboxKeys(cache: Cache) {
  const keys = await cache.keys();
  return keys.filter((r) => new URL(r.url).pathname.startsWith(SHARE_INBOX)).sort((a, b) => a.url.localeCompare(b.url, 'en', { numeric: true }));
}

/** Whether files shared to the app are waiting to be opened. */
export async function hasSharedFiles(): Promise<boolean> {
  if (!hasCaches()) return false;
  return (await inboxKeys(await caches.open(SHARE_CACHE))).length > 0;
}

/** The files shared to the app, in the order shared. They're removed: whoever takes them handles them. */
export async function takeSharedFiles(): Promise<SharedFile[]> {
  if (!hasCaches()) return [];
  const cache = await caches.open(SHARE_CACHE);
  const keys = await inboxKeys(cache);
  const files: SharedFile[] = [];
  for (const key of keys) {
    const file = await readEntry(cache, key);
    if (file) files.push(file);
  }
  await Promise.all(keys.map((k) => cache.delete(k)));
  return files;
}

/**
 * Opens the import screen when files were shared but not opened: the share landed on the sign-in
 * screen, say. Called once the signed-in app is showing.
 */
export function useOpenSharedFiles() {
  useEffect(() => {
    if (!isWeb() || window.location.pathname === '/import') return;
    let live = true;
    hasSharedFiles().then(
      (has) => {
        if (live && has) router.navigate({ pathname: '/import', params: { shared: '1' } });
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, []);
}

/* --------------------------------------------- A shared receipt, waiting */

/** Where a shared receipt waits (in SHARE_CACHE) until it's attached to a transaction or discarded. */
const RECEIPT_KEY = '/shared-receipt';
const receipt = createStore<SharedFile | null>(null);
let receiptLoaded = false;

function loadReceipt() {
  if (receiptLoaded || !hasCaches()) return;
  receiptLoaded = true;
  caches
    .open(SHARE_CACHE)
    .then((cache) => readEntry(cache, new Request(RECEIPT_KEY)))
    .then((file) => {
      // One kept meanwhile wins over the stored one.
      if (file && !receipt.get()) receipt.set(file);
    })
    .catch(() => undefined);
}

function subscribeReceipt(listener: () => void) {
  loadReceipt();
  return receipt.subscribe(listener);
}

/** The receipt shared to the app and waiting for a transaction, if any. Always null outside the web. */
export function useSharedReceipt(): SharedFile | null {
  return useSyncExternalStore(subscribeReceipt, receipt.get, receipt.get);
}

/** Keeps a shared image or PDF until it's attached to a transaction (it survives a reload). */
export async function keepSharedReceipt(file: SharedFile): Promise<void> {
  receiptLoaded = true;
  receipt.set(file);
  if (!hasCaches()) return;
  const cache = await caches.open(SHARE_CACHE);
  await cache.put(
    new Request(RECEIPT_KEY),
    new Response(file.blob, { headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) } })
  );
}

export async function discardSharedReceipt(): Promise<void> {
  receiptLoaded = true;
  receipt.set(null);
  if (!hasCaches()) return;
  await (await caches.open(SHARE_CACHE)).delete(new Request(RECEIPT_KEY));
}
