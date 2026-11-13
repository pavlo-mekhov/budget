/**
 * The Cloud Functions' end-to-end tests (tests/functions), apart from the default `npx jest` run: they call the
 * functions on the Auth, Firestore, Functions and Storage emulators (deleteMyData deletes files), which `npm run test:functions` builds and starts around
 * them (a demo-* project: nothing reaches a live one). Plain Node, as for the rules' tests.
 */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/functions/**/*.test.ts'],
  transform: { '\.ts$': ['babel-jest', { presets: ['babel-preset-expo'] }] },
  moduleNameMapper: { '^@/(.*)$': '<rootDir>/src/$1' },
  testTimeout: 60000,
};
