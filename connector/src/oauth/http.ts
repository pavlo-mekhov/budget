/**
 * The authorization server's HTTP endpoints, on web-standard Request/Response (index.ts adapts the function's
 * request to them): /oauth/authorize, /oauth/token, /oauth/register, /oauth/revoke, and the metadata (RFC 8414)
 * that names them. The consent step in between is the web app's /connect page and the callables in consent.ts.
 */
import { CONSENT_PATH, ISSUER, MCP_URL, ORIGIN, SCOPES } from '../config';
import { checkRegistration, isAllowedRedirectUri, isCodeChallenge, parseScopes, redirectUriMatches, redirectWith, sameResource } from './core';
import {
  clientAuthenticated,
  exchangeCode,
  findClient,
  refreshTokens,
  registerClient,
  revokeToken,
  saveRequest,
  TokenError,
  type StoredClient,
} from './store';

/** RFC 8414 metadata. Also says it takes metadata document URLs as client IDs, and adds `iss` to redirects (RFC 9207). */
export function authorizationServerMetadata() {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ORIGIN}/oauth/authorize`,
    token_endpoint: `${ORIGIN}/oauth/token`,
    registration_endpoint: `${ORIGIN}/oauth/register`,
    revocation_endpoint: `${ORIGIN}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [...SCOPES],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${ORIGIN}/connect`,
  };
}

/** No caching anywhere on the way: these answers carry tokens or one-time state. */
const NO_STORE = { 'cache-control': 'no-store', pragma: 'no-cache' };
/** The token, registration and revocation endpoints are called from browser-based clients too (an MCP inspector). */
export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-method, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'www-authenticate, mcp-session-id, mcp-protocol-version',
  'access-control-max-age': '86400',
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...NO_STORE, ...CORS, ...headers } });
}

const oauthError = (status: number, error: string, description: string, headers: Record<string, string> = {}) =>
  json(status, { error, error_description: description }, headers);

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/**
 * A plain page for an authorization that can't be sent back to its client: the client or its redirect URI is
 * unknown, so redirecting would hand the error (or worse) to whoever crafted the link (OAuth 2.1 §4.1.2.1).
 */
function errorPage(message: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Can’t connect</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1f2328}h1{font-size:1.4rem;text-wrap:balance}p{text-wrap:pretty}</style></head>
<body><h1>This connection can’t be made</h1><p>${escapeHtml(message)}</p><p>Go back to the app you came from and try connecting again.</p></body></html>`;
  return new Response(html, {
    status: 400,
    headers: { 'content-type': 'text/html; charset=utf-8', ...NO_STORE, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-frame-options': 'DENY' },
  });
}

/** Back to the client's redirect URI with an error (once it and the client are known to go together). */
const redirectError = (redirectUri: string, state: string | null, error: string, description: string) =>
  new Response(null, {
    status: 302,
    headers: { location: redirectWith(redirectUri, { error, error_description: description, state: state ?? undefined, iss: ISSUER }), ...NO_STORE },
  });

/**
 * GET /oauth/authorize (OAuth 2.1 §4.1.1): checks the request, saves it, and sends the person to the consent page.
 * Only the code flow with S256 PKCE, and only for this server's one resource.
 */
export async function handleAuthorize(request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
  const params = request.method === 'GET' ? new URL(request.url).searchParams : new URLSearchParams(await request.text());
  const one = (name: string) => {
    const values = params.getAll(name);
    return values.length === 1 ? values[0] : values.length === 0 ? undefined : null; // null: given twice (refused)
  };

  const clientId = one('client_id');
  if (!clientId) return errorPage('The link is missing who is asking to connect (client_id).');
  const client = await findClient(clientId);
  if (!client) return errorPage('The app asking to connect isn’t known, or its details couldn’t be read.');

  const asked = one('redirect_uri');
  if (asked === null) return errorPage('The link gives redirect_uri more than once.');
  let redirectUri: string;
  if (asked === undefined) {
    // Allowed only when there's no doubt where to go back to.
    if (client.redirectUris.length !== 1) return errorPage('The link doesn’t say where to go back to (redirect_uri).');
    redirectUri = client.redirectUris[0];
  } else if (isAllowedRedirectUri(asked) && redirectUriMatches(client.redirectUris, asked)) {
    redirectUri = asked;
  } else {
    return errorPage('The address the app asked to go back to isn’t one it registered.');
  }

  // From here, errors go back to the client.
  const state = one('state');
  if (state === null || (state !== undefined && state.length > 2000)) return errorPage('The link’s state is not valid.');
  const st = state ?? null;
  if (one('response_type') !== 'code') return redirectError(redirectUri, st, 'unsupported_response_type', 'Only response_type=code is supported.');
  const challenge = one('code_challenge');
  if (!isCodeChallenge(challenge)) return redirectError(redirectUri, st, 'invalid_request', 'A PKCE code_challenge is required.');
  if (one('code_challenge_method') !== 'S256') return redirectError(redirectUri, st, 'invalid_request', 'code_challenge_method must be S256.');
  const resource = one('resource');
  if (resource === null || (resource !== undefined && !sameResource(resource, MCP_URL))) {
    return redirectError(redirectUri, st, 'invalid_target', `The only resource is ${MCP_URL.href}.`);
  }
  const scopes = parseScopes(one('scope'));
  if (!scopes) return redirectError(redirectUri, st, 'invalid_scope', `Scopes offered: ${SCOPES.join(' ')}.`);

  const id = await saveRequest({
    clientId: client.clientId,
    clientName: client.name,
    clientHost: client.documentHost,
    redirectUri,
    redirectGiven: asked !== undefined,
    state: st,
    codeChallenge: challenge,
    scopes,
    resource: MCP_URL.href,
  });
  return new Response(null, { status: 302, headers: { location: `${ORIGIN}${CONSENT_PATH}?request=${encodeURIComponent(id)}`, ...NO_STORE } });
}

/** The form fields of a token or revocation request (RFC 6749: application/x-www-form-urlencoded). */
async function formOf(request: Request): Promise<URLSearchParams | null> {
  const type = request.headers.get('content-type') ?? '';
  if (!type.startsWith('application/x-www-form-urlencoded')) return null;
  const text = await request.text();
  if (text.length > 16 * 1024) return null;
  const params = new URLSearchParams(text);
  // A field given twice is refused (RFC 6749 §3.1, §3.2).
  const names = [...params.keys()];
  return new Set(names).size === names.length ? params : null;
}

/** The client a token or revocation request is from, and whether it proved itself; or the 401 to answer. */
async function clientOf(request: Request, form: URLSearchParams): Promise<StoredClient | Response> {
  let id = form.get('client_id');
  let secret = form.get('client_secret');
  let basic = false;
  const header = request.headers.get('authorization');
  if (header?.toLowerCase().startsWith('basic ')) {
    // RFC 6749 §2.3.1: both parts form-encoded, then base64.
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0 || secret) return oauthError(401, 'invalid_client', 'Client authentication failed.', { 'www-authenticate': 'Basic realm="oauth"' });
    let headerId: string;
    try {
      headerId = decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' '));
      secret = decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' '));
    } catch {
      return oauthError(401, 'invalid_client', 'Client authentication failed.', { 'www-authenticate': 'Basic realm="oauth"' });
    }
    if (id && id !== headerId) return oauthError(401, 'invalid_client', 'Client authentication failed.', { 'www-authenticate': 'Basic realm="oauth"' });
    id = headerId;
    basic = true;
  }
  const client = id ? await findClient(id) : null;
  if (!client || !clientAuthenticated(client, secret)) {
    return oauthError(401, 'invalid_client', 'Client authentication failed.', basic ? { 'www-authenticate': 'Basic realm="oauth"' } : {});
  }
  return client;
}

/** POST /oauth/token: the authorization_code and refresh_token grants. */
export async function handleToken(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', ...CORS } });
  const form = await formOf(request);
  if (!form) return oauthError(400, 'invalid_request', 'Send a form (application/x-www-form-urlencoded), each field once.');
  const client = await clientOf(request, form);
  if (client instanceof Response) return client;
  const field = (name: string) => form.get(name) ?? undefined;
  try {
    switch (form.get('grant_type')) {
      case 'authorization_code':
        return json(
          200,
          await exchangeCode({ code: field('code'), client, redirectUri: field('redirect_uri'), codeVerifier: field('code_verifier'), resource: field('resource') })
        );
      case 'refresh_token':
        return json(200, await refreshTokens({ refreshToken: field('refresh_token'), client, scope: field('scope'), resource: field('resource') }));
      default:
        return oauthError(400, 'unsupported_grant_type', 'Supported: authorization_code, refresh_token.');
    }
  } catch (e) {
    if (e instanceof TokenError) return oauthError(e.error === 'invalid_client' ? 401 : 400, e.error, e.description);
    throw e;
  }
}

/** POST /oauth/register (RFC 7591). Anyone may register; a registration alone can do nothing until a person allows it. */
export async function handleRegister(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', ...CORS } });
  if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) {
    return oauthError(400, 'invalid_client_metadata', 'Send the client metadata as JSON.');
  }
  const text = await request.text();
  if (text.length > 16 * 1024) return oauthError(400, 'invalid_client_metadata', 'The client metadata is too long.');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthError(400, 'invalid_client_metadata', 'The body is not JSON.');
  }
  const reg = checkRegistration(body);
  if (!reg.ok) return oauthError(400, reg.error, reg.description);
  const { clientId, clientSecret, issuedAt } = await registerClient(reg);
  return json(201, {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: issuedAt,
    client_name: reg.name,
    redirect_uris: reg.redirectUris,
    token_endpoint_auth_method: reg.authMethod,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
}

/** POST /oauth/revoke (RFC 7009): always 200 for a known client, whether the token was found or not. */
export async function handleRevoke(request: Request): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST', ...CORS } });
  const form = await formOf(request);
  if (!form) return oauthError(400, 'invalid_request', 'Send a form (application/x-www-form-urlencoded), each field once.');
  const client = await clientOf(request, form);
  if (client instanceof Response) return client;
  await revokeToken(form.get('token'), client);
  return new Response(null, { status: 200, headers: { ...NO_STORE, ...CORS } });
}
