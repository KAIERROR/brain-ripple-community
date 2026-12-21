import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

/** Closing a repair has to leave a record of who did it, and the database function does not write one itself: only
 *  confirmLinkRepairs does, in the same transaction. So nothing else in the API may name the function. */
test('only kb-link-repairs.ts closes the repairs of a document, and it does so in one place', () => {
  const dir = fileURLToPath(new URL('../apps/api/src/', import.meta.url));
  const files = readdirSync(dir, { recursive: true }).filter((name) => /\.[cm]?[jt]sx?$/.test(name) && !/\.test\.[cm]?[jt]sx?$/.test(name));
  const calls = files.flatMap((name) => (readFileSync(dir + name, 'utf8').match(/link_confirm/gi) ?? []).map(() => name));
  expect(calls, 'call confirmLinkRepairs from apps/api/src/kb-link-repairs.ts instead: it records who confirmed').toEqual(['kb-link-repairs.ts']);
});
