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

import { MCP_URL, SCOPES } from '../config';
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
    extra: { uid: access.uid, grantId: access.grantId },
  };
}

const gate = requireBearerAuth({
  verifier: { verifyAccessToken: verifier },
  requiredScopes: ['budget.read'],
  resourceMetadataUrl,
  expectedResource: MCP_URL,
});

/** The MCP handler, made once per instance with the web API key the client SDK signs in with. */
let handler: ReturnType<typeof createMcpHandler> | null = null;

function handlerFor(apiKey: string) {
  if (handler) return handler;
  handler = createMcpHandler(
    ({ authInfo }) => {
      const { uid, grantId } = (authInfo?.extra ?? {}) as { uid?: string; grantId?: string };
      if (!uid || !grantId) throw new Error('A request reached the MCP server without a verified token.');
      return buildServer({
        uid,
        db: () =>
          firestoreAs(uid, grantId, apiKey).catch(async (e) => {
            // The account was deleted or switched off: the connection goes with it.
            if (e instanceof AccountUnavailableError) {
              drop(grantId);
              await revokeGrant(grantId);
            }
            throw e;
          }),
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
  return withCors(await handlerFor(apiKey).fetch(request, { authInfo: auth }));
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS)) if (!headers.has(k)) headers.set(k, v);
  headers.set('cache-control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
