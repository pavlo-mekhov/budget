import { defineBoolean } from 'firebase-functions/params';

/**
 * Whether the callables refuse calls without a valid App Check token (README, "App Check"). Set in functions/.env,
 * false until the web app sends tokens and the console's metrics show they're all verified: turned on sooner, it
 * would refuse every call from a browser that has none. The deploy reads it when it builds the functions. Shared by
 * index.ts and sharing.ts, so every callable follows the one setting.
 */
export const enforceAppCheck = defineBoolean('ENFORCE_APP_CHECK', {
  default: false,
  description: 'Refuse calls to readReceipt, exportMyData, deleteMyData and the shared-business callables without an App Check token',
});
