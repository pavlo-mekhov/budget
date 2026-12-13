/**
 * Which handler answers which path, on web-standard Request/Response: the connector function (index.ts) adapts its
 * request to this, and the end-to-end tests (tests/connector) call it directly.
 */
import { handleMcp, metadataResponse } from './mcp/endpoint';
import { CORS, handleAuthorize, handleRegister, handleRevoke, handleToken } from './oauth/http';

/** `apiKey`: the web app's public API key, which the client SDK signs in as the person with (data/as-user.ts). */
export async function route(request: Request, apiKey: string): Promise<Response> {
  const path = new URL(request.url).pathname.replace(/\/$/, '') || '/';
  if (path.startsWith('/.well-known/')) return metadataResponse(request) ?? new Response('Not found', { status: 404 });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  switch (path) {
    case '/mcp':
      return handleMcp(request, apiKey);
    case '/oauth/authorize':
      return handleAuthorize(request);
    case '/oauth/token':
      return handleToken(request);
    case '/oauth/register':
      return handleRegister(request);
    case '/oauth/revoke':
      return handleRevoke(request);
    default:
      return new Response('Not found', { status: 404 });
  }
}
