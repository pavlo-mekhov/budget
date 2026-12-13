/**
 * Where the connector lives and what it offers (README, "Connector"). One origin serves everything: the web app,
 * the consent page (/connect), the OAuth endpoints (/oauth/*), their discovery documents (/.well-known/*) and the
 * MCP endpoint (/mcp), the last three rewritten by Hosting to the `connector` function. One origin means the
 * issuer, the resource and the consent page can't be split across hosts an attacker could stand between.
 */

/** Next to the Firestore database (Toronto), as the other functions. */
export const REGION = 'northamerica-northeast2';

/**
 * The site's origin. CONNECTOR_ORIGIN overrides it for the emulator tests only (an http://127.0.0.1 origin):
 * nothing sets it in a deploy.
 */
export const ORIGIN = (process.env.CONNECTOR_ORIGIN || 'https://mekhov-budget.web.app').replace(/\/$/, '');

/** The OAuth issuer (RFC 8414): the origin, no path. */
export const ISSUER = ORIGIN;

/** The MCP endpoint, and the resource (RFC 8707) every token is issued for. */
export const MCP_URL = new URL(`${ORIGIN}/mcp`);

/** The web app's page where the person signs in and allows or denies a connection. */
export const CONSENT_PATH = '/connect';

/**
 * What a connection may do. Read only for now: write and delete come in their own scopes, so a connection made
 * before them never gains them without being allowed again.
 */
export const SCOPES = ['budget.read'] as const;
export type Scope = (typeof SCOPES)[number];
export const DEFAULT_SCOPES: Scope[] = ['budget.read'];

/** What each scope means, for the consent page and the discovery documents. */
export const SCOPE_LABELS: Record<Scope, string> = {
  'budget.read': 'See your accounts, transactions, categories, businesses and shared groups',
};

/** Lifetimes, in milliseconds. */
export const REQUEST_TTL_MS = 10 * 60_000; // an authorization waiting on the consent page
export const CODE_TTL_MS = 60_000; // an authorization code, between the redirect and the token request
export const ACCESS_TTL_MS = 60 * 60_000; // an access token
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000; // a refresh token; each use makes a new one, good 30 days on

/** The most connections one person may have at once: each is listed in Settings, and each can be revoked. */
export const MAX_GRANTS_PER_USER = 20;
