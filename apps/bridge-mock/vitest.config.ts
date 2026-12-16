import { defineProject } from 'vitest/config';

// CI fix: main's quick run 48145286873 failed four tests here while three quick jobs shared
// the CI machine. Every wait already waits for its condition (fake.waitFor polls, with a 20 s safety net), so the
// test limit is 30 s, as did for apps/bridge/test/dm.test.ts; no assertion changes. A test that really hangs
// still fails, at its first wait that reaches 20 s.
export default defineProject({
  test: {
    name: '@brain-ripple/bridge-mock',
    testTimeout: 30_000,
    hookTimeout: 20_000,
  },
});
