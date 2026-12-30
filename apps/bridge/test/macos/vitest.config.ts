import { defineConfig } from 'vitest/config';

// The tests that need a Mac: `pnpm exec vitest run --root apps/bridge/test/macos`. `pnpm test` leaves them out by their
// file names. .github/workflows/bridge-sandbox-macos.yml runs them and names each one.
export default defineConfig({
  test: { name: 'bridge-macos', include: ['*.macos.ts'], testTimeout: 60_000, hookTimeout: 20_000 },
});
