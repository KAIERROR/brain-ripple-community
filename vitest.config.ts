import { defineConfig } from 'vitest/config';

// One `vitest run` covers every workspace package (ADR 0002).
export default defineConfig({
  test: {
    projects: ['packages/*', 'apps/bridge-mock', 'apps/bridge',
      { test: { name: 'web', include: ['apps/web/src/**/*.test.{ts,tsx}'], testTimeout: 20_000, hookTimeout: 20_000 } },
      { test: { name: 'scripts', include: ['scripts/**/*.test.mjs', 'apps/desktop/scripts/**/*.test.mjs'],
        testTimeout: 20_000, hookTimeout: 20_000 } }],
  },
});
