import type { FirebaseApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { Platform } from 'react-native';

/**
 * App Check on the web (README, "App Check"): each request to Firestore, Storage and readReceipt carries a token
 * from reCAPTCHA Enterprise saying it came from this site, so the services can refuse calls made with the
 * project's (public) config from anywhere else. Started only when EXPO_PUBLIC_APPCHECK_SITE_KEY is set at build
 * time, so nothing changes until the key is registered in the console; and the services only refuse calls
 * without a token once enforcement is turned on there (and ENFORCE_APP_CHECK in functions/.env for readReceipt).
 *
 * Web only: reCAPTCHA needs a browser, and iOS/Android would need their own attestation providers.
 *
 * In development the SDK's debug provider is used instead (reCAPTCHA doesn't vouch for localhost): the first
 * run logs a debug token to the browser console, which is added in the console under App Check → Apps →
 * Manage debug tokens. A production build never sets it.
 */
export function startAppCheck(app: FirebaseApp, siteKey: string | undefined): boolean {
  if (Platform.OS !== 'web' || !siteKey) return false;
  if (__DEV__) (globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(siteKey), isTokenAutoRefreshEnabled: true });
  return true;
}
