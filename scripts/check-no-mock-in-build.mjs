#!/usr/bin/env node
// Fails when a production build of the web app carries the fake people and messages of the mock preview.
//
//   node scripts/check-no-mock-in-build.mjs [<build folder>]      (apps/web/dist when none is given)
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Text only the fake data has: its ids (usr_mock_alice, fld_mock_clients, usr_demo_peer), its browser storage keys, and
 * the label on what it says. A minified build keeps these strings. It renames the createMock* functions, so that last
 * marker only helps with a build that is not minified and with source maps.
 */
export const markers = ['_mock_', '_demo_', 'br-mock-', '假資料', 'createMock'];
const scanned = /\.(?:js|mjs|cjs|html|css|map)$/;

async function files(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await files(path));
    else if (scanned.test(entry.name)) out.push(path);
  }
  return out;
}

/** Every { file, marker } hit under dist (file relative to dist); throws when dist holds no script at all. */
export async function findMockHits(dist) {
  const hits = [];
  const found = await files(dist);
  if (!found.some((file) => /\.[cm]?js$/.test(file))) throw new Error('no .js file');
  for (const file of found) {
    const text = await readFile(file, 'utf8');
    for (const marker of markers) if (text.includes(marker)) hits.push({ file: relative(dist, file), marker });
  }
  return hits;
}

export async function main(argv = process.argv.slice(2), env = process.env, log = console) {
  if (env.VITE_CHAT_MOCK === '1') {
    log.log('check-no-mock-in-build: VITE_CHAT_MOCK=1 is the mock page build; fake data is expected, not checked.');
    return 0;
  }
  const dist = resolve(argv[0] ?? fileURLToPath(new URL('../apps/web/dist', import.meta.url)));
  let hits;
  try {
    hits = await findMockHits(dist);
  } catch (error) {
    log.error(`check-no-mock-in-build: cannot read ${dist} (${error.code ?? error.message}). Run vite build first.`);
    return 1;
  }
  if (hits.length === 0) {
    log.log(`check-no-mock-in-build: no fake data in ${dist}.`);
    return 0;
  }
  for (const { file, marker } of hits) log.error(`check-no-mock-in-build: ${file} contains "${marker}".`);
  log.error('The production build carries fake data. Import mock-*.ts files only from mock-app.ts (loaded by main.tsx '
    + "behind import.meta.env.VITE_CHAT_MOCK === '1'), or use them only behind that same condition. Write the flag in "
    + 'the dot form: vite replaces import.meta.env.VITE_CHAT_MOCK with a constant and drops the mock branch, but keeps '
    + "import.meta.env['VITE_CHAT_MOCK'] and everything behind it.");
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
