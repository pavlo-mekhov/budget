/**
 * Where the connector lives and what it offers (README, "Connector"). One origin serves everything: the web app,
 * the consent page (/connect), the OAuth endpoints (/oauth/*), their discovery documents (/.well-known/*) and the
 * MCP endpoint (/mcp), the last three rewritten by Hosting to the `connector` function. One origin means the
 * issuer, the resource and the consent page can't be split across hosts an attacker could stand between.
 */

/** Next to the Firestore database (Toronto), as the other functions. */
export const REGION = 'northamerica-northeast2';

/**
 * The app's days (a balance's "as of", src/lib/dates todayISO) are the phone's local ones; a function runs in UTC,
 * where a balance typed at 9 pm in Toronto is the next day's. The connector doesn't know the phone's zone, so it
 * takes the one the app is made for (the scheduled functions' too). Set as this module loads, before any date is read.
 */
export const TIME_ZONE = 'America/Toronto';
process.env.TZ = TIME_ZONE;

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
 * What a connection may do: read; add and change transactions (write); delete them (delete, only with write). The
 * person picks on the consent page, and a connection made with fewer never gains more without being allowed again.
 * firestore.rules check the same scopes, from the custom token's connectorScopes claim (data/as-user.ts).
 */
export const SCOPES = ['budget.read', 'budget.write', 'budget.delete'] as const;
export type Scope = (typeof SCOPES)[number];
/** Asked for when a client names none: everything, for the person to narrow on the consent page. */
export const DEFAULT_SCOPES: Scope[] = [...SCOPES];

/** What each scope means, for the consent page and Settings. */
export const SCOPE_LABELS: Record<Scope, string> = {
  'budget.read': 'See your accounts, transactions, categories, businesses and shared groups',
  'budget.write': 'Add transactions and change their category, description, notes, date or amount',
  'budget.delete': 'Delete transactions (each can be put back from Settings)',
};

/** Lifetimes, in milliseconds. */
export const REQUEST_TTL_MS = 10 * 60_000; // an authorization waiting on the consent page
export const CODE_TTL_MS = 60_000; // an authorization code, between the redirect and the token request
export const ACCESS_TTL_MS = 60 * 60_000; // an access token
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000; // a refresh token; each use makes a new one, good 30 days on
export const REFRESH_REUSE_GRACE_MS = 60_000; // after a refresh, the old token used again is refused, not taken as stolen

/** The most connections one person may have at once: each is listed in Settings, and each can be revoked. */
export const MAX_GRANTS_PER_USER = 20;
