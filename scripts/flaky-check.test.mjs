import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { most, planRuns, report, resultOf, whole } from './flaky-check.mjs';
import { sources } from './mutation-check.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const script = path.join(repository, 'scripts/flaky-check.mjs');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:VITEST|NODE_ENV|NODE_OPTIONS|TEST|VITE|GITHUB_)/.test(key)));
const folders = [];
afterAll(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });

describe('the input', () => {
  test.each([
    ['scripts/flaky-check.test.mjs', 'unit'],
    ['apps/api/test/a2a-locked.integration.ts', 'integration'],
    ['apps/web/e2e/a11y.spec.ts', 'e2e'],
  ])('runs %s as a %s test', (file, kind) => {
    expect(planRuns(repository, file, '3')).toEqual({ test: file, env: kind, runs: [1, 2, 3] });
    expect(planRuns(repository, file, String(most)).runs).toHaveLength(20);
  });
  test.each(['0', '21', '100', '-1', '1.5', ' 3', '3 ', '', 'ten', undefined])('refuses %s runs', (times) => {
    expect(() => planRuns(repository, 'scripts/flaky-check.test.mjs', times)).toThrow('the number of runs must be 1 to 20');
  });
  test.each([
    ['a file that is not there', 'scripts/none.test.mjs', 'there is no test file'],
    ['a path out of the repository', '../scripts/flaky-check.test.mjs', 'not a plain path'],
    ['an option in its place', '--help', 'not a plain path'],
    ['a file that is not a test', 'scripts/flaky-check.mjs', 'not a kind of test'],
    ['a test that only runs on macOS', 'apps/desktop/vault-helper/AgentAppTests.swift', 'only runs on macOS'],
  ])('refuses %s', (_, file, reason) => {
    expect(() => planRuns(repository, file, '2')).toThrow(reason);
  });
});

describe('one run', () => {
  const tests = [
    { title: 'a', path: 'file > a', state: 'passed' },
    { title: 'b', path: 'file > b', state: 'failed' },
    { title: 'c', path: 'file > c', state: 'skipped' },
    { title: 'd', path: 'file > d', state: 'timeout' },
  ];
  test('names the tests that did not pass, with how', () => {
    expect(resultOf({ code: 1, tests })).toEqual({ passed: 1, notPassed: [['file > b', 'failed'], ['file > d', 'timeout']] });
  });
  test('a run that failed with every test passed failed as a whole', () => {
    expect(resultOf({ code: 1, tests: [tests[0], tests[2]] })).toEqual({ passed: 1, notPassed: [[whole, 'failed']] });
    expect(resultOf({ code: 0, tests: [tests[0], tests[2]] })).toEqual({ passed: 1, notPassed: [] });
  });
});

describe('the report', () => {
  const line = (passed, ...notPassed) => JSON.stringify({ passed, notPassed });
  test('tells a test that passed only sometimes from one that never passed', () => {
    const runs = [line(3, ['b', 'failed'], ['c', 'failed']), line(4, ['c', 'timeout']), line(5), line(4, ['c', 'failed'])];
    const { flaky, failing, runs: count, missing, lines } = report(runs.join('\n'), 4);
    expect([count, missing]).toEqual([4, 0]);
    expect(flaky.map(({ name }) => name)).toEqual(['c', 'b']);
    expect(failing).toEqual([]);
    expect(lines).toContain('| c | failed 2, timeout 1 |');
    expect(lines).toContain('| b | failed 1 |');
    expect(lines[0]).toBe('4 of 4 runs left a result.');
  });
  test('a test that failed in every run with a result is not taken for one that passed sometimes', () => {
    const { flaky, failing, runs, missing } = report([line(1, ['b', 'failed']), '', line(1, ['b', 'failed'])].join('\n'), 3);
    expect([flaky, failing.map(({ name }) => name), runs, missing]).toEqual([[], ['b'], 2, 1]);
  });
  test('a line that is not a result counts as a run without one, and lines past the plan are not read', () => {
    const text = ['{"passed": "1", "notPassed": []}', 'not json', line(2), line(0, ['x', 'failed'])].join('\n');
    const { runs, missing, flaky, failing } = report(text, 3);
    expect([runs, missing, flaky, failing]).toEqual([1, 2, [], []]);
  });
  test('a name cannot break the table or the line', () => {
    const { lines } = report(line(0, ['a | b\n::stop-commands::x', 'failed']), 1);
    expect(lines.filter((text) => text.startsWith('| a'))).toEqual(['| a \\| b ::stop-commands::x | failed 1 |']);
  });
  test('the command writes the summary, and is red only without any result', () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'flaky-check-'));
    folders.push(folder);
    const summary = path.join(folder, 'summary');
    const run = (runs, planned = '2') => spawnSync(process.execPath, [script, 'report'], { encoding: 'utf8', env: { ...env, PLANNED: planned, RUNS: runs, GITHUB_STEP_SUMMARY: summary } });
    const good = run([line(1), line(0, ['b', 'failed'])].join('\n'));
    expect(good.status).toBe(0);
    expect(readFileSync(summary, 'utf8')).toContain('Passed in some runs and not in others (1):');
    expect(run('\n\n').status).toBe(1);
    expect(run(line(1), '21').status).toBe(1);
  });
});

describe('the workflows', () => {
  const workflow = (file) => readFileSync(path.join(repository, '.github/workflows', file), 'utf8');
  const plain = (file) => workflow(file).replace(/^\s*#.*$/gm, '');
  // The checks main requires, and the one result of a pull request's patches.
  const taken = ['lint', 'unit', 'integration', 'e2e', 'mutations', 'agents'];
  test.each(['nightly.yml', 'flaky.yml'])('%s asks for nothing it does not need', (file) => {
    // The schedule that started a run is one of the lines in the file.
    const used = plain(file).replaceAll('github.event.schedule', 'schedule');
    expect(used).not.toMatch(/secrets[.:]|actions\/cache|upload-artifact|pull_request|push:|github\.(?:event|head_ref|actor)|self-hosted|contents: write/);
    expect(used.match(/^permissions:\n(?: .*\n)+/m)?.[0]).toBe('permissions:\n  contents: read\n');
    expect(used.match(/permissions:/g)).toHaveLength(1);
    const uses = [...used.matchAll(/uses: (\S+)/g)].map((match) => match[1]).filter((action) => action !== './.github/workflows/mutations.yml');
    expect(uses.filter((action) => !/@[0-9a-f]{40}$/.test(action))).toEqual([]);
    expect(used.match(/persist-credentials: false/g) ?? []).toHaveLength(uses.filter((action) => action.startsWith('actions/checkout@')).length);
    expect(used.match(/package-manager-cache: false/g) ?? []).toHaveLength(uses.filter((action) => action.startsWith('actions/setup-node@')).length);
    // Values reach a command through the environment only.
    expect(used.match(/^ *(?:- )?run: .*\$\{\{/gm)).toBeNull();
    expect(used.match(/^ {8,}.*\$\{\{ *(?:inputs|github)\.[^}]*\}\}.*$/gm)?.filter((text) => !/^ +[A-Z_]+: /.test(text)) ?? []).toEqual([]);
  });
  test.each(['nightly.yml', 'flaky.yml'])('no check of %s has the name of one that main requires', (file) => {
    const text = plain(file);
    const jobs = [...text.matchAll(/^ {2}([a-z0-9-]+):\n/gm)].map((match) => match[1]);
    const names = [...text.matchAll(/^ {4}name: ([^(\n]+)/gm)].map((match) => match[1].trim());
    expect(jobs.length).toBeGreaterThan(2);
    for (const name of [...jobs, ...names]) expect(taken).not.toContain(name);
    expect(text).not.toMatch(/^ {4}name: \$\{\{/m);
  });
  test('the nightly run starts nine times between 02:00 and 11:00 in Taipei, each time with one part of every patch', () => {
    const text = plain('nightly.yml');
    const crons = [...text.matchAll(/^ {4}- cron: '([^']+)'$/gm)].map((match) => match[1]);
    expect(crons).toHaveLength(9);
    for (const cron of crons) expect([18, 19, 20, 21, 22, 23, 0, 1, 2]).toContain(Number(cron.split(' ')[1]));
    const parts = crons.map((cron) => new RegExp(`'${cron.replaceAll('*', '\\*')}'\\) PART=(\\d)`).exec(text)?.[1]);
    expect(parts).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9']);
    expect(text).toContain("[1-9]) PART=\"$PART/9\"");
    expect(text).toContain('uses: ./.github/workflows/mutations.yml');
    expect(text).toContain('listed: false\n      part: ${{ needs.choose.outputs.part }}\n');
    expect(sources.all.groups).toBe(10);
  });
  test('the repeated runs pass on as many results as there can be runs', () => {
    const text = plain('flaky.yml');
    const all = Array.from({ length: most }, (_, i) => 'run_' + String(i + 1));
    expect([...text.matchAll(/steps\.run\.outputs\.(run_\d+)/g)].map((match) => match[1])).toEqual(all);
    expect([...text.matchAll(/needs\.repeat\.outputs\.(run_\d+)/g)].map((match) => match[1])).toEqual(all);
    expect(text).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
  });
});
