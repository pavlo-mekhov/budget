/**
 * The OAuth 2.1 checks that need no database: PKCE, redirect URIs, scopes, client metadata, token formats.
 * Pure, so the unit tests run in plain Node (connector/src/__tests__/oauth-core.test.ts).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { DEFAULT_SCOPES, SCOPES, type Scope } from '../config';

/** URL-safe random text: `bytes` of randomness, base64url. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** What's stored in place of a secret (a code, a token, a client secret): its SHA-256, hex. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Two strings compared in constant time (for secrets and their hashes). */
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** RFC 7636: 43–128 characters of [A-Z a-z 0-9 - . _ ~]. */
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
/** An S256 challenge: base64url SHA-256, 43 characters. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export const isCodeChallenge = (challenge: unknown): challenge is string => typeof challenge === 'string' && CHALLENGE.test(challenge);

/** Whether `verifier` is the one the S256 `challenge` was made from. Only S256: `plain` is refused at /authorize. */
export function verifyPkce(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !VERIFIER.test(verifier)) return false;
  return sameSecret(createHash('sha256').update(verifier).digest('base64url'), challenge);
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Schemes that must never be a redirect: they run code, read files or go nowhere. */
const BANNED_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:']);

/**
 * A redirect URI a client may register (RFC 8252, OAuth 2.1 §2.3.1): https anywhere; http only to a loopback
 * address (a desktop app's local listener, as Claude Code uses); or an app's own scheme (an editor's
 * `cursor://…`). Never with a fragment or credentials.
 */
export function isAllowedRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 2000) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || uri.includes('#') || url.username || url.password) return false;
  if (url.protocol === 'https:') return !!url.hostname;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  if (BANNED_SCHEMES.has(url.protocol)) return false;
  // A private-use scheme: letters, digits, + - . (RFC 3986), at least one of them a dot or long enough to be an
  // app's own (a reverse domain such as com.example.app is what RFC 8252 asks for; editors use their name).
  return /^[a-z][a-z0-9+.-]{2,}:$/.test(url.protocol);
}

/**
 * Whether `requested` is one of `registered`. Exact, as OAuth 2.1 asks, except a loopback http URI's port: a
 * desktop app picks a free port each time it listens (RFC 8252 §7.3), so the port may differ, not the rest.
 */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let want: URL;
  try {
    want = new URL(requested);
  } catch {
    return false;
  }
  if (want.protocol !== 'http:' || !LOOPBACK.has(want.hostname)) return false;
  return registered.some((r) => {
    try {
      const have = new URL(r);
      return have.protocol === 'http:' && have.hostname === want.hostname && have.pathname === want.pathname && have.search === want.search;
    } catch {
      return false;
    }
  });
}

/**
 * The scopes asked for, as a list of the ones this server has. None asked: the default. Asked only for ones it
 * doesn't have: null (invalid_scope). Unknown ones beside known ones are dropped (RFC 6749 §3.3 lets the server
 * grant fewer than asked, and says which in the token response).
 */
export function parseScopes(scope: unknown): Scope[] | null {
  if (scope === undefined || scope === null || scope === '') return [...DEFAULT_SCOPES];
  if (typeof scope !== 'string' || scope.length > 1000) return null;
  const asked = new Set(scope.split(' ').filter(Boolean));
  return coherent(SCOPES.filter((s) => asked.has(s)));
}

/** `chosen`, kept only where it's within `allowed`; null if nothing is left. */
export function narrowScopes(chosen: unknown, allowed: readonly Scope[]): Scope[] | null {
  if (!Array.isArray(chosen)) return null;
  const set = new Set(chosen);
  return coherent(allowed.filter((s) => set.has(s)));
}

/**
 * A set of scopes that makes sense (null: none): reading comes with the others, as every tool looks things up first,
 * and deleting only with writing, as deleting a linked transfer frees its other side, a write.
 */
function coherent(scopes: Scope[]): Scope[] | null {
  if (!scopes.length) return null;
  const kept = scopes.includes('budget.write') ? scopes : scopes.filter((s) => s !== 'budget.delete');
  return SCOPES.filter((s) => s === 'budget.read' || kept.includes(s));
}

/** The resource a token is for: the MCP URL, compared without one trailing slash (RFC 8707 asks for no fragment). */
export function sameResource(resource: string, mcpUrl: URL): boolean {
  const trim = (s: string) => s.replace(/\/$/, '');
  try {
    const url = new URL(resource);
    if (url.hash) return false;
    // Scheme and host are case-insensitive; the path isn't.
    return trim(`${url.protocol}//${url.host}${url.pathname}${url.search}`) === trim(mcpUrl.href);
  } catch {
    return false;
  }
}

/**
 * A client ID that's a Client ID Metadata Document's URL (draft-ietf-oauth-client-id-metadata-document): https,
 * with a path, and no fragment, credentials, dot segments or IP literal. The document it names is fetched
 * from the internet, so it mustn't point at this server's own network.
 */
export function isMetadataDocumentUrl(clientId: unknown): clientId is string {
  if (typeof clientId !== 'string' || clientId.length > 2000 || !clientId.startsWith('https://')) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.hash || clientId.includes('#') || url.username || url.password) return false;
  // Dot segments on the text as given: URL() has already resolved them away. And it must be the URL as written
  // (no normalising), as the document's client_id is compared with it character for character.
  if (url.pathname === '/' || /\/\.\.?(\/|\?|$)/.test(clientId.slice('https://'.length)) || url.href !== clientId) return false;
  const host = url.hostname;
  if (!host.includes('.') || LOOPBACK.has(host) || host.endsWith('.internal') || host.endsWith('.local') || host.endsWith('.localhost')) return false;
  // IPv4 or IPv6 literals: a name is needed, so the certificate check ties the document to its domain.
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.startsWith('[')) return false;
  return true;
}

/** A client, from a metadata document or a registration: what the consent page shows and what the token endpoint checks. */
export interface ClientInfo {
  clientId: string;
  /** The name the client gives itself. Shown beside the host it's really on, never alone. */
  name: string;
  redirectUris: string[];
  /** How it proves itself at the token endpoint: 'none' for a public client (PKCE only). */
  authMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  /** Where the client's metadata came from: its document's host, or null for a registered one. */
  documentHost: string | null;
}

/** The longest name kept, and the most redirect URIs a client may have. */
const MAX_CLIENT_NAME = 100;
const MAX_REDIRECT_URIS = 10;

/** A client's name as shown: its own, trimmed and stripped of control characters, or the fallback. */
export function clientName(name: unknown, fallback: string): string {
  if (typeof name !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim();
  return clean ? clean.slice(0, MAX_CLIENT_NAME) : fallback;
}

/** The redirect URIs in a client's metadata, if every one is allowed; null if any isn't, or there are none or too many. */
function redirectUrisOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REDIRECT_URIS) return null;
  return value.every(isAllowedRedirectUri) ? [...value] : null;
}

/** grant_types and response_types, where given, must be ones this server does. */
function typesOk(metadata: Record<string, unknown>): boolean {
  const grants = metadata.grant_types;
  if (grants !== undefined && !(Array.isArray(grants) && grants.every((g) => g === 'authorization_code' || g === 'refresh_token'))) return false;
  const responses = metadata.response_types;
  return responses === undefined || (Array.isArray(responses) && responses.every((r) => r === 'code'));
}

/**
 * A Client ID Metadata Document, checked: its client_id must be the URL it was fetched from, its redirect URIs
 * allowed, and it a public client (this server takes no private_key_jwt). Null if it doesn't pass.
 */
export function clientFromMetadataDocument(doc: unknown, url: string): ClientInfo | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  if (d.client_id !== url) return null;
  const redirectUris = redirectUrisOf(d.redirect_uris);
  if (!redirectUris || !typesOk(d)) return null;
  const method = d.token_endpoint_auth_method;
  if (method !== undefined && method !== 'none') return null;
  const host = new URL(url).host;
  return { clientId: url, name: clientName(d.client_name, host), redirectUris, authMethod: 'none', documentHost: host };
}

/** RFC 7591 metadata, checked for a registration. The error is an RFC 7591 error code and a description. */
export type Registration =
  | { ok: true; name: string; redirectUris: string[]; authMethod: ClientInfo['authMethod'] }
  | { ok: false; error: 'invalid_redirect_uri' | 'invalid_client_metadata'; description: string };

export function checkRegistration(body: unknown): Registration {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid_client_metadata', description: 'The body must be a JSON object.' };
  }
  const d = body as Record<string, unknown>;
  const redirectUris = redirectUrisOf(d.redirect_uris);
  if (!redirectUris) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      description: 'Give 1 to 10 redirect_uris: https, http to localhost/127.0.0.1/[::1], or an app scheme; no fragments.',
    };
  }
  if (!typesOk(d)) {
    return { ok: false, error: 'invalid_client_metadata', description: 'Only the authorization_code and refresh_token grants and the code response type are supported.' };
  }
  // RFC 7591 §2: unset means client_secret_basic.
  const method = d.token_endpoint_auth_method ?? 'client_secret_basic';
  if (method !== 'none' && method !== 'client_secret_post' && method !== 'client_secret_basic') {
    return { ok: false, error: 'invalid_client_metadata', description: 'token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.' };
  }
  return { ok: true, name: clientName(d.client_name, 'An app'), redirectUris, authMethod: method };
}

/** The prefixes that say what a token is, so one kind is never taken for another. */
export const ACCESS_PREFIX = 'mba_';
export const REFRESH_PREFIX = 'mbr_';
export const CLIENT_PREFIX = 'mbc_';

/** A refresh token carries its grant's ID, so it's found without a query: mbr_<grantId>_<secret>. */
export function refreshToken(grantId: string): string {
  return `${REFRESH_PREFIX}${grantId}_${randomToken()}`;
}

export function grantIdOfRefreshToken(token: unknown): string | null {
  if (typeof token !== 'string' || !token.startsWith(REFRESH_PREFIX) || token.length > 200) return null;
  const match = /^mbr_([A-Za-z0-9-]{20,64})_[A-Za-z0-9_-]{43}$/.exec(token);
  return match ? match[1] : null;
}

export const accessToken = () => `${ACCESS_PREFIX}${randomToken()}`;
export const isAccessTokenShape = (token: unknown): token is string => typeof token === 'string' && /^mba_[A-Za-z0-9_-]{43}$/.test(token);

/** A grant's ID: 20 random bytes, URL-safe, with no underscore (the refresh token's separator). */
export function grantId(): string {
  return randomToken(20).replace(/_/g, 'A');
}

/** Where the authorization server sends the person back: the client's redirect URI with these added to its query. */
export function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

/** The host to show for a redirect URI: the domain for https, "this computer" for loopback, the app's scheme otherwise. */
export function redirectLabel(redirectUri: string): string {
  const url = new URL(redirectUri);
  if (url.protocol === 'https:') return url.host;
  if (url.protocol === 'http:') return 'an app on this computer';
  return `the ${url.protocol.slice(0, -1)} app`;
}
