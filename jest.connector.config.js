/**
 * The connector's end-to-end tests (connector/test), apart from the default `npx jest` run: they need the Auth and
 * Firestore emulators, which `npm run test:connector` starts around them (a demo-* project: nothing reaches a live
 * one). They sit in the connector's folder, so they load the same copies of its packages (connector/node_modules)
 * that its code does.
 */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/connector/test/**/*.test.ts'],
  // jose (firebase-admin's JWT library) is published as ES modules only, which Jest can't require: Babel makes it CommonJS.
  transform: { '\\.[jt]s$': ['babel-jest', { presets: ['babel-preset-expo'] }] },
  transformIgnorePatterns: ['/node_modules/(?!jose/)'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    // The app's store (src/data) writes for the write tools: with the connector's copy of the Firebase client, as in
    // the bundle (firebase stays outside it), or the root's copy would refuse the connector's Firestore as another's.
    '^firebase/(.*)$': '<rootDir>/connector/node_modules/firebase/$1',
  },
  setupFiles: ['<rootDir>/connector/test/env.js'],
  testTimeout: 60000,
};
