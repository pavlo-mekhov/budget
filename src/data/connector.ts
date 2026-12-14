/**
 * The connector's calls (README, "Connector"; connector/src/oauth/consent.ts): what a request to connect is, allowing
 * or denying it, and the person's connected apps. Callables, signed in: the connection is made for whoever calls.
 */
import { getFirebase } from './firebase';
import { loadFunctions } from './firebase-lazy';
import { callableMessage } from './sharing';

/** Where the Cloud Functions run, next to the database. */
const FUNCTIONS_REGION = 'northamerica-northeast2';

/** The address an AI app connects to: given in Settings, to paste into the app. */
export const CONNECTOR_URL = 'https://mekhov-budget.web.app/mcp';

async function call<T>(name: string, data: object, fallback: string): Promise<T> {
  try {
    const { getFunctions, httpsCallable } = await loadFunctions();
    const { data: result } = await httpsCallable(getFunctions(getFirebase().app, FUNCTIONS_REGION), name, { timeout: 30_000 })(data);
    return result as T;
  } catch (e) {
    // The callable's code is kept (functions/resource-exhausted: the person is at the most connections there can be).
    throw Object.assign(new Error(callableMessage(e, fallback)), { code: (e as { code?: string })?.code });
  }
}

/** Whether a call failed because the person has the most connected apps there can be (Settings, Connected apps). */
export const isTooManyConnections = (e: unknown) => (e as { code?: string })?.code === 'functions/resource-exhausted';

export interface ScopeInfo {
  id: string;
  label: string;
}

/** A request to connect, as the consent page shows it. */
export interface ConnectRequest {
  /** The name the app gives itself. */
  clientName: string;
  /** The host its details were read from (it's who it says it is), or null for an app that registered itself. */
  clientHost: string | null;
  /** Where allowing or denying sends the person: a domain, "an app on this computer", or "the … app". */
  returnsTo: string;
  scopes: ScopeInfo[];
  expiresAt: number;
}

/** The scopes (connector/src/config.ts): reading is always allowed; changing and deleting, as the person chooses. */
export const SCOPE_READ = 'budget.read';
export const SCOPE_WRITE = 'budget.write';
export const SCOPE_DELETE = 'budget.delete';

/**
 * The scopes to allow, of those asked for: changing only if `write` is on, and deleting only if both are (it needs
 * changing). Reading always.
 */
export function chosenScopes(asked: string[], write: boolean, del: boolean): string[] {
  const kept = asked.filter((id) => (id === SCOPE_WRITE ? write : id === SCOPE_DELETE ? write && del : true));
  return kept.includes(SCOPE_READ) ? kept : [SCOPE_READ, ...kept];
}

export const getConnectRequest = (request: string) => call<ConnectRequest>('connectorRequest', { request }, 'Couldn’t open the request. Check your connection and try again.');

/** Allows it; resolves to where to send the person back. */
export const approveConnect = (request: string, scopes: string[]) =>
  call<{ redirect: string }>('approveConnector', { request, scopes }, 'Couldn’t connect it. Check your connection and try again.').then((r) => r.redirect);

/** Denies it; resolves to where to send the person back. */
export const denyConnect = (request: string) =>
  call<{ redirect: string }>('denyConnector', { request }, 'Couldn’t answer it. Check your connection and try again.').then((r) => r.redirect);

export interface ConnectedApp {
  id: string;
  clientName: string;
  clientHost: string | null;
  scopes: ScopeInfo[];
  createdAt: number;
  lastUsedAt: number;
}

export const listConnectedApps = () =>
  call<{ connections: ConnectedApp[] }>('listConnectedApps', {}, 'Couldn’t load your connected apps.').then((r) => r.connections);

export const disconnectApp = (id: string) => call<{ ok: true }>('disconnectApp', { id }, 'Couldn’t disconnect it. Check your connection and try again.');
