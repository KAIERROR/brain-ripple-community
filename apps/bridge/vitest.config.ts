import { defineProject } from 'vitest/config';

export default defineProject({
  test: {
    name: '@brain-ripple/bridge',
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
