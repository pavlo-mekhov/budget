import type { FirebaseApp } from 'firebase/app';
import { Platform } from 'react-native';

import { startAppCheck } from '../app-check';

// Jest runs as iOS; each test says which platform it's on.
let os = 'web';
Object.defineProperty(Platform, 'OS', { get: () => os, configurable: true });
const mockInitialize = jest.fn();
jest.mock('firebase/app-check', () => ({
  initializeAppCheck: (...args: unknown[]) => mockInitialize(...args),
  ReCaptchaEnterpriseProvider: function (this: { siteKey: string }, mockSiteKey: string) {
    this.siteKey = mockSiteKey;
  },
}));

const app = { name: 'test' } as FirebaseApp;
const globals = globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean };

describe('startAppCheck', () => {
  beforeEach(() => {
    os = 'web';
    mockInitialize.mockClear();
    delete globals.FIREBASE_APPCHECK_DEBUG_TOKEN;
  });

  it('does nothing until a site key is set', () => {
    expect(startAppCheck(app, undefined)).toBe(false);
    expect(startAppCheck(app, '')).toBe(false);
    expect(mockInitialize).not.toHaveBeenCalled();
  });

  it('starts reCAPTCHA Enterprise on the web, refreshing its token', () => {
    expect(startAppCheck(app, 'site-key')).toBe(true);
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    const [onApp, options] = mockInitialize.mock.calls[0];
    expect(onApp).toBe(app);
    expect(options.provider.siteKey).toBe('site-key');
    expect(options.isTokenAutoRefreshEnabled).toBe(true);
  });

  it('uses the debug provider in development', () => {
    // Jest runs with __DEV__ true, as the dev server does.
    startAppCheck(app, 'site-key');
    expect(globals.FIREBASE_APPCHECK_DEBUG_TOKEN).toBe(true);
  });

  it('is web only', () => {
    os = 'ios';
    expect(startAppCheck(app, 'site-key')).toBe(false);
    expect(mockInitialize).not.toHaveBeenCalled();
  });
});
