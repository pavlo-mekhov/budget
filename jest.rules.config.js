/**
 * The security rules' tests (tests/rules), apart from the default `npx jest` run: they need the Firestore and
 * Storage emulators, which `npm run test:rules` starts around them. Plain Node, not jest-expo's React Native
 * preset: the Firebase SDK then loads its Node build, as @firebase/rules-unit-testing expects.
 */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/rules/**/*.test.ts'],
  transform: { '\.ts$': ['babel-jest', { presets: ['babel-preset-expo'] }] },
  moduleNameMapper: { '^@/(.*)$': '<rootDir>/src/$1' },
  testTimeout: 30000,
  // One suite at a time: storage.rules read receiptReaders in Firestore, which the Firestore suite clears and seeds,
  // so in parallel a storage test can see another suite's documents now and then.
  maxWorkers: 1,
};
