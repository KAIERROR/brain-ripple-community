import { defineConfig } from 'vitest/config';

// The tests that need a Mac: `pnpm exec vitest run --root apps/bridge/test/macos`. `pnpm test` leaves them out by their
// file names. .github/workflows/bridge-sandbox-macos.yml runs them and names each one. One file after the other: some
// tests measure how soon programs end, and each one starts its own Claude Code.
export default defineConfig({
  test: { name: 'bridge-macos', include: ['*.macos.ts'], fileParallelism: false, testTimeout: 60_000, hookTimeout: 20_000 },
});
