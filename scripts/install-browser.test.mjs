import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';

const script = fileURLToPath(new URL('install-browser.sh', import.meta.url));
const workflow = (name) => readFileSync(new URL('../.github/workflows/' + name, import.meta.url), 'utf8');
let folder;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'install-browser-')); });
afterEach(() => { rmSync(folder, { recursive: true }); });

/** Runs the script with a pnpm that fails this many times, and a sleep that does not wait. */
function install(failures, ...args) {
  const log = join(folder, 'log');
  writeFileSync(log, '');
  writeFileSync(join(folder, 'pnpm'), `#!/bin/sh\necho "pnpm $*" >> "${log}"\n[ "$(grep -c ^pnpm "${log}")" -gt ${failures} ]\n`);
  writeFileSync(join(folder, 'sleep'), `#!/bin/sh\necho "sleep $*" >> "${log}"\n`);
  for (const name of ['pnpm', 'sleep']) chmodSync(join(folder, name), 0o755);
  const { status } = spawnSync('bash', [script, ...args], { env: { ...process.env, PATH: folder + ':' + process.env.PATH } });
  return { status, calls: readFileSync(log, 'utf8').trim().split('\n') };
}
const call = 'pnpm --filter @brain-ripple/web exec playwright install --with-deps chromium';

test('installs once when it works', () => {
  expect(install(0)).toEqual({ status: 0, calls: [call] });
});

test('installs the browser it is given', () => {
  expect(install(0, 'firefox')).toEqual({ status: 0, calls: [call.replace('chromium', 'firefox')] });
});

test('tries again after a pause when the install fails', () => {
  expect(install(1)).toEqual({ status: 0, calls: [call, 'sleep 15', call] });
  expect(install(2)).toEqual({ status: 0, calls: [call, 'sleep 15', call, 'sleep 45', call] });
});

test('fails after the third time', () => {
  expect(install(9)).toEqual({ status: 1, calls: [call, 'sleep 15', call, 'sleep 45', call] });
});

test('every workflow installs the browser with this script, and runs nothing else again', () => {
  const ci = workflow('ci.yml');
  const mutations = workflow('mutations.yml');
  expect(ci.match(/run: bash scripts\/install-browser\.sh$/gm)).toHaveLength(2);
  expect(mutations.match(/run: bash scripts\/install-browser\.sh$/gm)).toHaveLength(1);
  const firefox = workflow('csp-firefox.yml');
  expect(firefox.match(/run: bash scripts\/install-browser\.sh firefox$/gm)).toHaveLength(1);
  expect(ci + mutations + firefox).not.toMatch(/playwright install|--retries=|--retry/);
});
