/**
 * The MCP endpoint (/mcp) and the protected resource's discovery document (RFC 9728), on web-standard
 * Request/Response. A request without a valid token gets 401 with a WWW-Authenticate challenge naming the
 * metadata document, which names this origin as the authorization server: that's how a client finds where to
 * sign the person in. Stateless (a fresh server per request, from the SDK's createMcpHandler), so any instance
 * answers any request; 2025-era clients (initialize handshake) and 2026-era ones are both served.
 */
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
  oauthMetadataResponse,
  requireBearerAuth,
  type AuthInfo,
  type OAuthMetadata,
} from '@modelcontextprotocol/server';

import { MCP_URL, SCOPES, type Scope } from '../config';
import { AccountUnavailableError, drop, firestoreAs } from '../data/as-user';
import { authorizationServerMetadata, CORS } from '../oauth/http';
import { revokeGrant, verifyAccessToken } from '../oauth/store';
import { buildServer } from './tools';

const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(MCP_URL);

const metadataOptions = {
  oauthMetadata: authorizationServerMetadata() as unknown as OAuthMetadata,
  resourceServerUrl: MCP_URL,
  scopesSupported: [...SCOPES],
  resourceName: 'Mekhov Budget',
  // Only for the emulator tests, whose origin is http://127.0.0.1 (config.ts).
  dangerouslyAllowInsecureIssuerUrl: MCP_URL.protocol === 'http:',
};

/**
 * The discovery documents: the protected resource's at its path-aware place (/.well-known/oauth-protected-resource/mcp)
 * and, for clients that look at the origin's root, at /.well-known/oauth-protected-resource too; and the
 * authorization server's. Undefined for any other path.
 */
export function metadataResponse(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (url.pathname === '/.well-known/oauth-protected-resource') {
    const moved = new Request(new URL('/.well-known/oauth-protected-resource/mcp', url), { method: request.method, headers: request.headers });
    return oauthMetadataResponse(moved, metadataOptions);
  }
  return oauthMetadataResponse(request, metadataOptions);
}

async function verifier(token: string): Promise<AuthInfo> {
  const access = await verifyAccessToken(token);
  if (!access) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token is not valid or has expired.');
  return {
    token,
    clientId: access.clientId,
    scopes: access.scopes,
    expiresAt: Math.floor(access.expiresAt / 1000),
    resource: new URL(access.resource),
    extra: { uid: access.uid, grantId: access.grantId, clientName: access.clientName, clientHost: access.clientHost },
  };
}

const requireRead = requireBearerAuth({
  verifier: { verifyAccessToken: verifier },
  requiredScopes: ['budget.read'],
  resourceMetadataUrl,
  expectedResource: MCP_URL,
});

/**
 * Every call needs budget.read; writing and deleting are checked per tool (only those allowed are listed). A client
 * asks for the scopes a 401's challenge names (MCP authorization, scope selection), so it names them all: the person
 * picks which to allow on the consent page.
 */
async function gate(request: Request): Promise<AuthInfo | Response> {
  const auth = await requireRead(request);
  if (!(auth instanceof Response) || auth.status !== 401) return auth;
  const challenge = auth.headers.get('www-authenticate');
  if (!challenge) return auth;
  const headers = new Headers(auth.headers);
  headers.set('www-authenticate', challenge.replace(/scope="[^"]*"/, `scope="${SCOPES.join(' ')}"`));
  return new Response(auth.body, { status: auth.status, statusText: auth.statusText, headers });
}

/** The MCP handler, made once per instance with the web API key the client SDK signs in with. */
let handler: ReturnType<typeof createMcpHandler> | null = null;

function handlerFor(apiKey: string) {
  if (handler) return handler;
  handler = createMcpHandler(
    ({ authInfo }) => {
      const { uid, grantId, clientName, clientHost, held } = (authInfo?.extra ?? {}) as {
        uid?: string;
        grantId?: string;
        clientName?: string;
        clientHost?: string | null;
        held?: (() => void)[];
      };
      if (!uid || !grantId || !authInfo || !held) throw new Error('A request reached the MCP server without a verified token.');
      const scopes = authInfo.scopes as Scope[];
      return buildServer({
        uid,
        scopes,
        connection: { grantId, clientName: clientName ?? 'An app', clientHost: clientHost ?? null },
        db: () => {
          // Held until the request is answered (handleMcp), so its writes and their log entry aren't cut short.
          const session = firestoreAs(uid, grantId, scopes, apiKey);
          held.push(session.release);
          return session.db.catch(async (e) => {
            // The account was deleted or switched off: the connection goes with it.
            if (e instanceof AccountUnavailableError) {
              drop(grantId);
              await revokeGrant(grantId);
            }
            throw e;
          });
        },
      });
    },
    // One JSON answer per request: Hosting doesn't stream, and no tool sends progress.
    { responseMode: 'json' }
  );
  return handler;
}

/** POST /mcp (GET and DELETE are 2025 session operations this stateless server answers with 405). */
export async function handleMcp(request: Request, apiKey: string): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const auth = await gate(request);
  if (auth instanceof Response) return withCors(auth);
  // The sessions this request's tools use (firestoreAs): let go once its answer is written in full, which is after its
  // tool call has finished. A 2025-era client's answer is an event stream (responseMode is only for 2026-era ones),
  // returned as soon as the call starts: read to its end here. It isn't streamed on anyway (index.ts buffers it).
  const held: (() => void)[] = [];
  try {
    const response = await handlerFor(apiKey).fetch(request, { authInfo: { ...auth, extra: { ...auth.extra, held } } });
    const body = response.body ? await response.arrayBuffer() : null;
    return withCors(new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }));
  } finally {
    for (const release of held) release();
  }
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS)) if (!headers.has(k)) headers.set(k, v);
  headers.set('cache-control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
