/**
 * The connector (README, "Connector"): lets Claude and other AI apps that speak MCP read the person's budget, once
 * they've allowed it. Its own functions codebase (firebase.json), bundled with esbuild so it can use the app's own
 * src/lib, which the other functions (functions/) don't.
 *
 * - connector: one HTTP function for the OAuth endpoints, their discovery documents and the MCP endpoint, which
 *   Hosting rewrites to from https://mekhov-budget.web.app (/oauth/*, /.well-known/oauth-*, /mcp).
 * - connectorRequest, approveConnector, denyConnector: the consent page's callables.
 * - listConnectedApps, disconnectApp: Settings' "Connected apps".
 * - cleanUpConnector: hourly, deletes expired requests, codes, tokens and connections.
 */
import { initializeApp } from 'firebase-admin/app';
import { onRequest, type Request as FunctionRequest } from 'firebase-functions/https';
import { logger } from 'firebase-functions/logger';
import { defineString } from 'firebase-functions/params';
import { onSchedule } from 'firebase-functions/scheduler';
import type { Response as FunctionResponse } from 'express';

import { ORIGIN, REGION } from './config';
import { deleteExpired } from './oauth/store';
import { route } from './router';

initializeApp();

export { approveConnector, connectorRequest, denyConnector, disconnectApp, listConnectedApps } from './oauth/consent';

/**
 * The web app's public API key (EXPO_PUBLIC_FIREBASE_API_KEY): the client SDK signs in as the person with it.
 * Public (the web bundle has it): CI writes it into connector/.env from the repository variable (README).
 */
const webApiKey = defineString('WEB_API_KEY', { description: 'The web app’s Firebase API key (public), for signing in as the person' });

/** The function's request as a web-standard Request, at its public URL (the origin is ours, never the Host header's). */
function toRequest(req: FunctionRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
  return new Request(new URL(req.originalUrl || req.url, ORIGIN), {
    method: req.method,
    headers,
    body: hasBody && req.rawBody ? Uint8Array.from(req.rawBody) : null,
  });
}

async function send(res: FunctionResponse, response: Response): Promise<void> {
  res.status(response.status);
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

export const connector = onRequest(
  // Public: every route checks its own caller (a token, a client, or nothing secret). 60 s is Hosting's limit.
  { region: REGION, invoker: 'public', memory: '512MiB', timeoutSeconds: 60, maxInstances: 10, concurrency: 40 },
  async (req, res) => {
    try {
      await send(res, await route(toRequest(req), webApiKey.value()));
    } catch (e) {
      logger.error('connector failed', { path: req.path, message: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) {
        res.status(500).set({ 'content-type': 'application/json', 'cache-control': 'no-store' }).send(JSON.stringify({ error: 'server_error' }));
      }
    }
  }
);

export const cleanUpConnector = onSchedule({ region: REGION, schedule: 'every 60 minutes', timeoutSeconds: 120 }, async () => {
  const deleted = await deleteExpired();
  if (deleted) logger.info('connector clean-up', { deleted });
});
