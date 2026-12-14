/**
 * The authorization server's records, in Firestore (README, "Connector"). Top-level collections the rules don't
 * open to anyone, so only these functions (Admin SDK) read or write them. Secrets (codes, tokens, client secrets,
 * the consent link's ID) are stored as their SHA-256 only: a copy of the database can't be used to connect.
 *
 * - connectorClients/{clientId}: a client registered with Dynamic Client Registration (RFC 7591).
 * - connectorRequests/{hash(id)}: an authorization waiting on the consent page, 10 minutes.
 * - connectorCodes/{hash(code)}: an authorization code, a minute; kept once used, to catch a second use.
 * - connectorGrants/{grantId}: a connection a person allowed: who, which client, what scopes, its refresh token.
 * - connectorTokens/{hash(token)}: an access token, an hour.
 */
import { getFirestore, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';

import { ACCESS_TTL_MS, CODE_TTL_MS, ISSUER, MAX_GRANTS_PER_USER, MCP_URL, REFRESH_REUSE_GRACE_MS, REFRESH_TTL_MS, REQUEST_TTL_MS, type Scope } from '../config';
import {
  accessToken,
  CLIENT_PREFIX,
  clientFromMetadataDocument,
  grantId as newGrantId,
  grantIdOfRefreshToken,
  hashSecret,
  isAccessTokenShape,
  isMetadataDocumentUrl,
  narrowScopes,
  parseScopes,
  randomToken,
  redirectWith,
  refreshToken as newRefreshToken,
  sameResource,
  sameSecret,
  verifyPkce,
  type ClientInfo,
} from './core';

const CLIENTS = 'connectorClients';
const REQUESTS = 'connectorRequests';
const CODES = 'connectorCodes';
const GRANTS = 'connectorGrants';
const TOKENS = 'connectorTokens';

const db = () => getFirestore();

/** A client and, for a registered confidential one, its secret's hash. */
export type StoredClient = ClientInfo & { secretHash: string | null };

/** Metadata documents fetched, by URL, for 10 minutes: a client asks for a token soon after it's sent to /authorize. */
const documents = new Map<string, { client: ClientInfo; at: number }>();
const DOCUMENT_CACHE_MS = 10 * 60_000;
/** The draft asks for documents under 5 KB; a little more is let through, not much. */
const MAX_DOCUMENT_BYTES = 10 * 1024;

/**
 * A response's body as text, or null once it passes `max` bytes: read as it comes, so a body with no
 * content-length (the URL is anyone's) is never held whole. Reading stops there, and the connection with it.
 */
async function readCapped(response: Response, max: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchMetadataDocument(url: string): Promise<ClientInfo | null> {
  const cached = documents.get(url);
  if (cached && Date.now() - cached.at < DOCUMENT_CACHE_MS) return cached.client;
  let response: Response;
  try {
    // No redirects: the document must be at the URL that's its client_id.
    response = await fetch(url, { redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const length = Number(response.headers.get('content-length') ?? 0);
  if (length > MAX_DOCUMENT_BYTES) return null;
  const text = await readCapped(response, MAX_DOCUMENT_BYTES);
  if (text === null) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const client = clientFromMetadataDocument(doc, url);
  if (client) {
    if (documents.size > 500) documents.clear();
    documents.set(url, { client, at: Date.now() });
  }
  return client;
}

/** The client a client_id names: a metadata document's URL, or one registered here. Null if neither. */
export async function findClient(clientId: unknown): Promise<StoredClient | null> {
  if (isMetadataDocumentUrl(clientId)) {
    const client = await fetchMetadataDocument(clientId);
    return client ? { ...client, secretHash: null } : null;
  }
  if (typeof clientId !== 'string' || !clientId.startsWith(CLIENT_PREFIX) || clientId.length > 100 || clientId.includes('/')) return null;
  const snap = await db().collection(CLIENTS).doc(clientId).get();
  if (!snap.exists) return null;
  const d = snap.data()!;
  return { clientId, name: d.name, redirectUris: d.redirectUris, authMethod: d.authMethod, documentHost: null, secretHash: d.secretHash ?? null };
}

/** Registers a client (RFC 7591). A confidential one gets a secret, returned this once and stored hashed. */
export async function registerClient(reg: { name: string; redirectUris: string[]; authMethod: ClientInfo['authMethod'] }) {
  const clientId = `${CLIENT_PREFIX}${randomToken(16)}`;
  const clientSecret = reg.authMethod === 'none' ? null : randomToken();
  const now = Date.now();
  await db()
    .collection(CLIENTS)
    .doc(clientId)
    .set({ name: reg.name, redirectUris: reg.redirectUris, authMethod: reg.authMethod, secretHash: clientSecret ? hashSecret(clientSecret) : null, createdAt: now });
  return { clientId, clientSecret, issuedAt: Math.floor(now / 1000) };
}

/** Whether a client proved itself at the token endpoint: a public one needs nothing, a confidential one its secret. */
export function clientAuthenticated(client: StoredClient, secret: string | null): boolean {
  if (client.authMethod === 'none') return true;
  return !!secret && !!client.secretHash && sameSecret(hashSecret(secret), client.secretHash);
}

/** An authorization waiting for the person to allow or deny it on the consent page. */
export interface PendingRequest {
  clientId: string;
  clientName: string;
  /** The metadata document's host (a client that's who it says it is), or null for a registered one. */
  clientHost: string | null;
  redirectUri: string;
  /** Whether /authorize was given redirect_uri (then the token request must give the same one). */
  redirectGiven: boolean;
  state: string | null;
  codeChallenge: string;
  scopes: Scope[];
  resource: string;
  expiresAt: number;
}

/** Saves an authorization for the consent page; returns the ID its link carries (stored hashed). */
export async function saveRequest(request: Omit<PendingRequest, 'expiresAt'>): Promise<string> {
  const id = randomToken();
  await db()
    .collection(REQUESTS)
    .doc(hashSecret(id))
    .set({ ...request, expiresAt: Date.now() + REQUEST_TTL_MS });
  return id;
}

const requestRef = (id: unknown) => (typeof id === 'string' && /^[A-Za-z0-9_-]{43}$/.test(id) ? db().collection(REQUESTS).doc(hashSecret(id)) : null);

/** The authorization a consent link names, if it's still waiting. */
export async function readRequest(id: unknown): Promise<PendingRequest | null> {
  const ref = requestRef(id);
  if (!ref) return null;
  const snap = await ref.get();
  const request = snap.exists ? (snap.data() as PendingRequest) : null;
  return request && request.expiresAt > Date.now() ? request : null;
}

const TOO_MANY = `You have ${MAX_GRANTS_PER_USER} connected apps, the most there can be. Disconnect one you don’t use in Settings, Connected apps, then connect again.`;

/** The person is at MAX_GRANTS_PER_USER connections: the consent page says so, rather than send them back to fail. */
export class TooManyConnectionsError extends Error {
  constructor() {
    super(TOO_MANY);
  }
}

/**
 * Whether the person has room for one more connection from `clientId`: the connections it replaces or makes way
 * for (revoked once it's made), or null if there's no room. A registered client's earlier connections are replaced:
 * a registration is one installation's. A metadata document's client_id is every installation's (each of the
 * person's computers, say), so its earlier connections are kept; but each reconnect leaves the one before behind,
 * its refresh token thrown away. So at the cap, that same app's connections with no access token still good (none
 * made or used for ACCESS_TTL_MS) make way, the longest unused first. Never one a device is using.
 */
function makeRoom(existing: QueryDocumentSnapshot[], clientId: string, now: number): string[] | null {
  const same = existing.filter((g) => g.get('clientId') === clientId);
  if (!isMetadataDocumentUrl(clientId)) return existing.length - same.length < MAX_GRANTS_PER_USER ? same.map((g) => g.id) : null;
  const over = existing.length + 1 - MAX_GRANTS_PER_USER;
  if (over <= 0) return [];
  const lastUsed = (g: QueryDocumentSnapshot) => (g.get('lastUsedAt') as number | undefined) ?? 0;
  const idle = same.filter((g) => now - lastUsed(g) > ACCESS_TTL_MS).sort((a, b) => lastUsed(a) - lastUsed(b));
  return idle.length >= over ? idle.slice(0, over).map((g) => g.id) : null;
}

/**
 * The person allowed it: the request becomes a one-minute code for `uid`, with the scopes they chose of those asked
 * for. Returns where to send them (the client's redirect URI with the code), or null if the request is gone or
 * expired, or no scope was chosen. One use: two clicks at once make one code. Throws TooManyConnectionsError, the
 * request kept, if the person has no room for it (checked again when the code is exchanged).
 */
export async function approveRequest(id: unknown, uid: string, chosen: unknown): Promise<string | null> {
  const ref = requestRef(id);
  if (!ref) return null;
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const request = snap.data() as PendingRequest;
    const existing = await tx.get(db().collection(GRANTS).where('uid', '==', uid));
    if (request.expiresAt > Date.now() && !makeRoom(existing.docs, request.clientId, Date.now())) throw new TooManyConnectionsError();
    tx.delete(ref);
    if (request.expiresAt <= Date.now()) return null;
    const scopes = narrowScopes(chosen, request.scopes);
    if (!scopes) return null;
    const code = randomToken();
    tx.set(db().collection(CODES).doc(hashSecret(code)), {
      ...request,
      scopes,
      uid,
      expiresAt: Date.now() + CODE_TTL_MS,
      usedAt: null,
      grantId: null,
    });
    return redirectWith(request.redirectUri, { code, state: request.state ?? undefined, iss: ISSUER });
  });
}

/** The person said no: the request is dropped, and they're sent back to the client with access_denied. */
export async function denyRequest(id: unknown): Promise<string | null> {
  const ref = requestRef(id);
  if (!ref) return null;
  return db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const request = snap.data() as PendingRequest;
    tx.delete(ref);
    return redirectWith(request.redirectUri, {
      error: 'access_denied',
      error_description: 'The person declined to connect.',
      state: request.state ?? undefined,
      iss: ISSUER,
    });
  });
}

/** An OAuth error from the token endpoint (RFC 6749 §5.2). */
export class TokenError extends Error {
  constructor(
    readonly error: 'invalid_request' | 'invalid_client' | 'invalid_grant' | 'unauthorized_client' | 'unsupported_grant_type' | 'invalid_scope' | 'invalid_target',
    readonly description: string
  ) {
    super(description);
  }
}

export interface IssuedTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** Writes a new access token for a grant, in the transaction; returns it. */
function writeAccessToken(tx: Transaction, grant: { id: string; uid: string; clientId: string; scopes: Scope[]; resource: string }): { token: string; expiresAt: number } {
  const token = accessToken();
  const expiresAt = Date.now() + ACCESS_TTL_MS;
  tx.set(db().collection(TOKENS).doc(hashSecret(token)), {
    grantId: grant.id,
    uid: grant.uid,
    clientId: grant.clientId,
    scopes: grant.scopes,
    resource: grant.resource,
    expiresAt,
  });
  return { token, expiresAt };
}

/** Deletes a grant and its access tokens. Outside a transaction: the token query can be long. */
export async function revokeGrant(grantId: string): Promise<void> {
  const tokens = await db().collection(TOKENS).where('grantId', '==', grantId).get();
  const batch = db().batch();
  for (const t of tokens.docs) batch.delete(t.ref);
  batch.delete(db().collection(GRANTS).doc(grantId));
  await batch.commit();
}

/**
 * authorization_code (OAuth 2.1 §4.1.3): the code, from the client it was issued to, with the redirect URI it was
 * sent to and the PKCE verifier. A code used twice revokes what the first use got (RFC 6749 §4.1.2): someone else
 * has it. The person's earlier connections this one replaces or makes way for are revoked (makeRoom).
 */
export async function exchangeCode(input: {
  code: unknown;
  client: StoredClient;
  redirectUri: unknown;
  codeVerifier: unknown;
  resource: unknown;
}): Promise<IssuedTokens> {
  if (typeof input.code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.code)) throw new TokenError('invalid_grant', 'The code is not valid.');
  const ref = db().collection(CODES).doc(hashSecret(input.code));
  const result = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new TokenError('invalid_grant', 'The code is not valid.');
    const code = snap.data() as PendingRequest & { uid: string; usedAt: number | null; grantId: string | null };
    if (code.usedAt) return { replayed: code.grantId };
    if (code.expiresAt <= Date.now()) throw new TokenError('invalid_grant', 'The code has expired. Connect again.');
    if (code.clientId !== input.client.clientId) throw new TokenError('invalid_grant', 'The code was issued to another client.');
    if ((code.redirectGiven || input.redirectUri !== undefined) && input.redirectUri !== code.redirectUri) {
      throw new TokenError('invalid_grant', 'redirect_uri does not match the authorization request.');
    }
    if (!verifyPkce(input.codeVerifier, code.codeChallenge)) throw new TokenError('invalid_grant', 'code_verifier does not match the code challenge.');
    if (input.resource !== undefined && (typeof input.resource !== 'string' || !sameResource(input.resource, MCP_URL))) {
      throw new TokenError('invalid_target', `The only resource is ${MCP_URL.href}.`);
    }

    const existing = await tx.get(db().collection(GRANTS).where('uid', '==', code.uid));
    const replaced = makeRoom(existing.docs, code.clientId, Date.now());
    if (!replaced) throw new TokenError('invalid_grant', TOO_MANY);

    const id = newGrantId();
    const refresh = newRefreshToken(id);
    const now = Date.now();
    const grant = {
      uid: code.uid,
      clientId: code.clientId,
      clientName: code.clientName,
      clientHost: code.clientHost,
      scopes: code.scopes,
      resource: code.resource,
      createdAt: now,
      lastUsedAt: now,
      refreshHash: hashSecret(refresh),
      previousRefreshHash: null,
      refreshExpiresAt: now + REFRESH_TTL_MS,
    };
    tx.set(db().collection(GRANTS).doc(id), grant);
    tx.update(ref, { usedAt: now, grantId: id });
    const access = writeAccessToken(tx, { id, ...grant });
    return { tokens: { access_token: access.token, token_type: 'Bearer' as const, expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: code.scopes.join(' ') }, replaced };
  });

  if ('replayed' in result) {
    if (result.replayed) await revokeGrant(result.replayed);
    throw new TokenError('invalid_grant', 'The code was already used.');
  }
  // The person's earlier connections this one replaces or makes way for: tokens a reconnect leaves behind would otherwise stay good.
  await Promise.all(result.replaced.map(revokeGrant));
  return result.tokens;
}

/**
 * refresh_token (OAuth 2.1 §4.3): a new access token and a new refresh token; the old refresh token stops working.
 * The one before it used again means it was copied (OAuth 2.1 §4.3.1): the grant is revoked, so whoever has it
 * and the client both have to connect again. Except within REFRESH_REUSE_GRACE_MS of the rotation: that's the client
 * refreshing twice at once, or retrying after a lost answer, so it's refused and the connection kept.
 */
export async function refreshTokens(input: { refreshToken: unknown; client: StoredClient; scope: unknown; resource: unknown }): Promise<IssuedTokens> {
  const id = grantIdOfRefreshToken(input.refreshToken);
  if (!id) throw new TokenError('invalid_grant', 'The refresh token is not valid.');
  if (input.resource !== undefined && (typeof input.resource !== 'string' || !sameResource(input.resource, MCP_URL))) {
    throw new TokenError('invalid_target', `The only resource is ${MCP_URL.href}.`);
  }
  const hash = hashSecret(input.refreshToken as string);
  const ref = db().collection(GRANTS).doc(id);
  const result = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new TokenError('invalid_grant', 'The connection was removed. Connect again.');
    const grant = snap.data()!;
    if (grant.clientId !== input.client.clientId) throw new TokenError('invalid_grant', 'The refresh token was issued to another client.');
    if (grant.previousRefreshHash && sameSecret(hash, grant.previousRefreshHash)) {
      // A grant rotated before rotatedAt was kept has none: its reuse is past the grace.
      if (Date.now() - (grant.rotatedAt ?? 0) < REFRESH_REUSE_GRACE_MS) {
        throw new TokenError('invalid_grant', 'The refresh token was just used: use the one that answer gave.');
      }
      return { reused: true as const };
    }
    if (!sameSecret(hash, grant.refreshHash)) throw new TokenError('invalid_grant', 'The refresh token is not valid.');
    if (grant.refreshExpiresAt <= Date.now()) throw new TokenError('invalid_grant', 'The connection expired. Connect again.');

    // A narrower scope may be asked for (RFC 6749 §6); never one the grant hasn't got.
    let scopes = grant.scopes as Scope[];
    if (input.scope !== undefined) {
      const asked = parseScopes(input.scope);
      const narrowed = asked ? narrowScopes(asked, scopes) : null;
      if (!narrowed) throw new TokenError('invalid_scope', 'The scope asked for is more than the connection was allowed.');
      scopes = narrowed;
    }
    const refresh = newRefreshToken(id);
    const now = Date.now();
    tx.update(ref, {
      refreshHash: hashSecret(refresh),
      previousRefreshHash: grant.refreshHash,
      rotatedAt: now,
      refreshExpiresAt: now + REFRESH_TTL_MS,
      lastUsedAt: now,
    });
    const access = writeAccessToken(tx, { id, uid: grant.uid, clientId: grant.clientId, scopes, resource: grant.resource });
    return {
      reused: false as const,
      tokens: { access_token: access.token, token_type: 'Bearer' as const, expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: scopes.join(' ') },
    };
  });
  if (result.reused) {
    await revokeGrant(id);
    throw new TokenError('invalid_grant', 'The refresh token was already used. Connect again.');
  }
  return result.tokens;
}

/** What a valid access token stands for. */
export interface VerifiedAccess {
  uid: string;
  grantId: string;
  clientId: string;
  scopes: Scope[];
  resource: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
  /** What the app called itself when connected, for the log of its changes (connectorChanges). */
  clientName: string;
  clientHost: string | null;
}

/** Last-used times are written at most this often per connection, not on every call. */
const LAST_USED_EVERY_MS = 10 * 60_000;

/** The access token's grant, if the token is one of ours, unexpired, and its connection is still there. */
export async function verifyAccessToken(token: string): Promise<VerifiedAccess | null> {
  if (!isAccessTokenShape(token)) return null;
  const snap = await db().collection(TOKENS).doc(hashSecret(token)).get();
  if (!snap.exists) return null;
  const t = snap.data()!;
  if (t.expiresAt <= Date.now()) return null;
  const grant = await db().collection(GRANTS).doc(t.grantId).get();
  if (!grant.exists) return null;
  if (Date.now() - (grant.get('lastUsedAt') ?? 0) > LAST_USED_EVERY_MS) {
    grant.ref.update({ lastUsedAt: Date.now() }).catch(() => undefined);
  }
  return {
    uid: t.uid,
    grantId: t.grantId,
    clientId: t.clientId,
    scopes: t.scopes,
    resource: t.resource,
    expiresAt: t.expiresAt,
    clientName: grant.get('clientName') ?? 'An app',
    clientHost: grant.get('clientHost') ?? null,
  };
}

/**
 * RFC 7009: an access token stops working; a refresh token takes its whole connection with it. Unknown tokens,
 * or another client's, change nothing, and the answer is the same (so it can't be used to test tokens).
 */
export async function revokeToken(token: unknown, client: StoredClient): Promise<void> {
  const grantOfRefresh = grantIdOfRefreshToken(token);
  if (grantOfRefresh) {
    const grant = await db().collection(GRANTS).doc(grantOfRefresh).get();
    if (grant.exists && grant.get('clientId') === client.clientId && sameSecret(hashSecret(token as string), grant.get('refreshHash'))) {
      await revokeGrant(grantOfRefresh);
    }
    return;
  }
  if (!isAccessTokenShape(token)) return;
  const ref = db().collection(TOKENS).doc(hashSecret(token));
  const snap = await ref.get();
  if (snap.exists && snap.get('clientId') === client.clientId) await ref.delete();
}

/** A connection as Settings lists it. */
export interface Connection {
  id: string;
  clientName: string;
  clientHost: string | null;
  scopes: Scope[];
  createdAt: number;
  lastUsedAt: number;
}

export async function listConnections(uid: string): Promise<Connection[]> {
  const snap = await db().collection(GRANTS).where('uid', '==', uid).get();
  return snap.docs
    .map((d) => ({
      id: d.id,
      clientName: d.get('clientName'),
      clientHost: d.get('clientHost') ?? null,
      scopes: d.get('scopes'),
      createdAt: d.get('createdAt'),
      lastUsedAt: d.get('lastUsedAt'),
    }))
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

/** Disconnects one of the person's own connections. False if it isn't theirs (or is gone). */
export async function disconnect(uid: string, grantId: unknown): Promise<boolean> {
  if (typeof grantId !== 'string' || !/^[A-Za-z0-9-]{20,64}$/.test(grantId)) return false;
  const snap = await db().collection(GRANTS).doc(grantId).get();
  if (!snap.exists || snap.get('uid') !== uid) return false;
  await revokeGrant(grantId);
  return true;
}

/** Every connection a person has, revoked: when their account is deleted, or they disconnect all. */
export async function disconnectAll(uid: string): Promise<number> {
  const snap = await db().collection(GRANTS).where('uid', '==', uid).get();
  await Promise.all(snap.docs.map((d) => revokeGrant(d.id)));
  return snap.size;
}

/** Old records: requests and codes past their time, access tokens expired, by the hour (cleanUpConnector). */
export async function deleteExpired(now = Date.now()): Promise<number> {
  let deleted = 0;
  // connectorChanges: the log of what connected apps changed (src/lib/connector-changes.ts), kept 90 days.
  for (const name of [REQUESTS, CODES, TOKENS, 'connectorChanges']) {
    // Codes are kept a day past their minute, so a replay soon after is still caught.
    const before = name === CODES ? now - 24 * 60 * 60_000 : now;
    const snap = await db().collection(name).where('expiresAt', '<', before).limit(450).get();
    if (snap.empty) continue;
    const batch = db().batch();
    for (const d of snap.docs) batch.delete(d.ref);
    await batch.commit();
    deleted += snap.size;
  }
  const grants = await db().collection(GRANTS).where('refreshExpiresAt', '<', now).limit(100).get();
  await Promise.all(grants.docs.map((d) => revokeGrant(d.id)));
  return deleted + grants.size;
}

