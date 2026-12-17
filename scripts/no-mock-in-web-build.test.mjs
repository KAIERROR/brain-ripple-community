import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { findMockHits, main, markers } from './check-no-mock-in-build.mjs';

const web = fileURLToPath(new URL('../apps/web', import.meta.url));
const made = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** Builds the web app into a folder of its own. Vitest's NODE_ENV=test would make it a development build. */
function build(flags) {
  const out = mkdtempSync(join(tmpdir(), 'br-web-build-'));
  made.push(out);
  const env = { ...process.env, ...flags };
  delete env.NODE_ENV;
  if (!flags.VITE_CHAT_MOCK) delete env.VITE_CHAT_MOCK;
  const { status, stderr } = spawnSync(process.execPath,
    [join(web, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], { cwd: web, env, encoding: 'utf8' });
  expect(status, stderr).toBe(0);
  return out;
}

test('the production web build carries no fake data', async () => {
  const lines = [];
  const code = await main([build({})], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) });
  expect({ code, output: lines.join('\n') }).toEqual({ code: 0, output: expect.stringContaining('no fake data') });
}, 120_000);

test('a real build that does carry the fake data is found, by every marker that minifying leaves in place', async () => {
  const hits = await findMockHits(build({ VITE_CHAT_MOCK: '1' }));
  expect(hits.map(({ marker }) => marker)).toEqual(expect.arrayContaining(markers.filter((marker) => marker !== 'createMock')));
}, 120_000);
