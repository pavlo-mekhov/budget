/**
 * The callables behind the web app's consent page (/connect) and its "Connected apps" list in Settings. Called
 * signed in, so the person allowing a connection is the one it's for: the code is made for request.auth.uid,
 * never for an ID sent in the call.
 */
import { HttpsError, onCall } from 'firebase-functions/https';
import { defineBoolean } from 'firebase-functions/params';

import { REGION, SCOPE_LABELS, type Scope } from '../config';
import { redirectLabel } from './core';
import { approveRequest, denyRequest, disconnect, listConnections, readRequest, TooManyConnectionsError } from './store';

/** As the other functions (functions/src/params.ts): set in connector/.env, false until App Check is enforced. */
const enforceAppCheck = defineBoolean('ENFORCE_APP_CHECK', { default: false, description: 'Refuse the connector callables without an App Check token' });

const options = { region: REGION, enforceAppCheck, maxInstances: 5 };

function signedIn(auth: { uid: string } | undefined): string {
  if (!auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  return auth.uid;
}

const GONE = 'This request to connect has expired or was already answered. Go back to the app you came from and connect again.';

/** What the consent page shows: who's asking, where it sends the person back, and what it may do. */
export const connectorRequest = onCall(options, async (request) => {
  signedIn(request.auth);
  const pending = await readRequest((request.data as { request?: unknown })?.request);
  if (!pending) throw new HttpsError('not-found', GONE);
  return {
    clientName: pending.clientName,
    // A client known by its metadata document is on that host; a registered one says only what it calls itself.
    clientHost: pending.clientHost,
    returnsTo: redirectLabel(pending.redirectUri),
    scopes: pending.scopes.map((id: Scope) => ({ id, label: SCOPE_LABELS[id] })),
    expiresAt: pending.expiresAt,
  };
});

/** Allow: returns where to send the person (the client's redirect URI, with the code). resource-exhausted at the cap. */
export const approveConnector = onCall(options, async (request) => {
  const uid = signedIn(request.auth);
  const data = (request.data ?? {}) as { request?: unknown; scopes?: unknown };
  const redirect = await approveRequest(data.request, uid, data.scopes).catch((e: unknown) => {
    throw e instanceof TooManyConnectionsError ? new HttpsError('resource-exhausted', e.message) : e;
  });
  if (!redirect) throw new HttpsError('not-found', GONE);
  return { redirect };
});

/** Deny: returns where to send the person (the client's redirect URI, with access_denied). */
export const denyConnector = onCall(options, async (request) => {
  signedIn(request.auth);
  const redirect = await denyRequest((request.data as { request?: unknown })?.request);
  if (!redirect) throw new HttpsError('not-found', GONE);
  return { redirect };
});

/** Settings: the person's connected apps. */
export const listConnectedApps = onCall(options, async (request) => {
  const uid = signedIn(request.auth);
  const connections = await listConnections(uid);
  return { connections: connections.map((c) => ({ ...c, scopes: c.scopes.map((id) => ({ id, label: SCOPE_LABELS[id] ?? id })) })) };
});

/** Settings: disconnect one. Its tokens stop working at once. */
export const disconnectApp = onCall(options, async (request) => {
  const uid = signedIn(request.auth);
  if (!(await disconnect(uid, (request.data as { id?: unknown })?.id))) throw new HttpsError('not-found', 'That connection isn’t there any more.');
  return { ok: true };
});
