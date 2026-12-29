import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';

// Not for main. Each patch in rewritten-patch-rules/ takes one rule out of a copy of mutation-check.mjs, and the test it
// names must then fail there. mutation-check.mjs itself takes no patches for scripts/, so this runs them.
const repository = fileURLToPath(new URL('..', import.meta.url));
const folder = path.join(repository, 'scripts/rewritten-patch-rules');
const checked = 'scripts/mutation-check.test.mjs';
const group = 'what a patch may change';
// The run inside must not take itself for a worker of the vitest that runs this file.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:VITEST|NODE_ENV|NODE_OPTIONS|TEST|VITE)/.test(key)));
const folders = [];
afterAll(() => { for (const one of folders) rmSync(one, { recursive: true, force: true }); });

/** The tests of the group in a copy of the scripts, with one patch or none: [{ name, passed, message }]. */
async function runWith(patch) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'rewritten-patch-rules-')));
  folders.push(root);
  for (const name of ['scripts', '.github', 'package.json']) cpSync(path.join(repository, name), path.join(root, name), { recursive: true });
  symlinkSync(path.join(repository, 'node_modules'), path.join(root, 'node_modules'));
  writeFileSync(path.join(root, 'vitest.config.mjs'), `export default { test: { include: ['${checked}'], testTimeout: 60_000, hookTimeout: 60_000 } };\n`);
  if (patch) execFileSync('git', ['apply', path.join(folder, patch)], { cwd: root });
  const tool = (from) => readFileSync(path.join(from, 'scripts/mutation-check.mjs'), 'utf8');
  expect(tool(root) === tool(repository)).toBe(!patch);
  const report = path.join(root, 'report.json');
  await new Promise((done) => {
    execFile(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '-t', group, '--reporter=json', `--outputFile=${report}`, checked], { cwd: root, env, maxBuffer: 1e8 }, done);
  });
  const { testResults } = JSON.parse(readFileSync(report, 'utf8'));
  return testResults.flatMap(({ assertionResults }) => assertionResults).filter(({ status }) => ['passed', 'failed'].includes(status))
    .map(({ ancestorTitles, title, status, failureMessages }) => ({ name: [...ancestorTitles, title].join(' > '), passed: status === 'passed', message: failureMessages.join('\n') }));
}

describe('each rule for a patch with other lines has a test', () => {
  const patches = readdirSync(folder).sort();
  test('all of them pass without a patch', async () => {
    const results = await runWith();
    console.log(`without a patch: ${String(results.length)} tests, ${String(results.filter(({ passed }) => !passed).length)} failed`);
    expect(results.length).toBeGreaterThan(80);
    expect(results.filter(({ passed }) => !passed)).toEqual([]);
  }, 600_000);
  test.concurrent.each(patches)('%s', async (patch) => {
    const named = [...readFileSync(path.join(folder, patch), 'utf8').matchAll(/^# expect-red: (.*)$/gm)].map(([, name]) => name);
    const results = await runWith(patch);
    const failed = results.filter(({ passed }) => !passed);
    console.log([`${patch}: ${String(results.length)} tests, ${String(failed.length)} failed`,
      ...failed.map(({ name, message }) => `  ${named.includes(name) ? 'NAMED' : 'also'} ${name}\n    ${message.slice(0, 700).replaceAll('\n', '\n    ')}`)].join('\n'));
    expect(named).toHaveLength(1);
    expect(failed.map(({ name }) => name)).toEqual(expect.arrayContaining(named));
  }, 600_000);
});
