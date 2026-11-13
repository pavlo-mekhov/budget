/**
 * Runs before every unit test file. Reanimated and its worklets load a native module on import, which Jest
 * hasn't got: anything that renders the shared UI (ui.tsx's sheet animates) gets their mocks instead.
 */
jest.mock('react-native-worklets', () => require('react-native-worklets/src/mock'));
jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'));
