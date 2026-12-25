import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { declaredTests, findTest, kindOf, mustFail, parseHeader, plan, readSwift, runItems, sources, split, summarize } from './mutation-check.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const script = path.join(repository, 'scripts/mutation-check.mjs');
// Each run here starts vitest, node --test or Playwright on a tiny project of its own.
const slow = 120_000;
// The runs inside must not take themselves for workers of the vitest that runs this file.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:VITEST|NODE_ENV|NODE_OPTIONS|TEST|VITE)/.test(key)));
const folders = [];
afterAll(() => { for (const folder of folders) rmSync(folder, { recursive: true, force: true }); });

const guard = 'packages/demo/src/guard.mjs';
const guardTest = 'packages/demo/src/guard.test.mjs';
const apiTest = 'apps/api/test/guard.integration.ts';
const specFile = 'apps/web/e2e/guard.spec.ts';
const guardCode = "export function allowed(role) {\n  if (role !== 'admin') return false;\n  return true;\n}\nexport const label = 'guard';\n";
const noGuard = ["-  if (role !== 'admin') return false;"];

/** A small repository: `main`, and a branch that changes guard.mjs. Files given here are in both. */
function project(files = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mutation-check-')));
  folders.push(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (name, text) => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  };
  const commit = () => {
    git('add', '--all');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'change');
  };
  git('init', '-q', '-b', 'main');
  const all = {
    '.gitignore': 'node_modules\ntest-results\n',
    'package.json': '{ "type": "module" }\n',
    'pnpm-lock.yaml': 'lock\n',
    'vitest.config.mjs': "export default { test: { include: ['packages/**/*.test.mjs'], testTimeout: 1000 } };\n",
    '.github/workflows/ci.yml': 'name: CI\n',
    'scripts/tool.mjs': 'export const tool = 1;\n',
    [guard]: "export const label = 'guard';\n",
    'packages/demo/src/other.mjs': 'export const other = 1;\n',
    'packages/demo/vitest.config.ts': 'export default {};\n',
    [guardTest]: "import { expect, test } from 'vitest';\nimport { allowed, label } from './guard.mjs';\n"
      + "test('a guest is refused', () => { expect(allowed('guest')).toBe(false); });\n"
      + "test('an admin is let in', async () => { expect(await allowed('admin')).toBe(true); });\n"
      + "test('the label is right', () => { expect(label).toBe('guard'); });\n",
    'test/mutations/old.patch': 'old\n',
    ...files,
  };
  for (const [name, text] of Object.entries(all)) write(name, text);
  symlinkSync(path.join(repository, 'node_modules'), path.join(root, 'node_modules'));
  commit();
  git('checkout', '-q', '-b', 'change');
  // The branch also changes files that a patch may never touch, so that only the rule on the kind of file refuses them.
  write(guard, guardCode);
  for (const name of ['package.json', 'pnpm-lock.yaml', '.github/workflows/ci.yml', 'scripts/tool.mjs', 'packages/demo/vitest.config.ts', guardTest]) {
    appendFileSync(path.join(root, name), '\n');
  }
  commit();
  return { root, git, write, commit, add: (name, text) => { write('test/mutations/' + name, text); commit(); } };
}

/** A patch of one file: `change` lists the new text, or the lines of guard.mjs to take out as '-line' and put in as '+line'. */
function change(repo, file, edit) {
  const before = readFileSync(path.join(repo.root, file), 'utf8');
  repo.write(file, edit(before));
  const patch = repo.git('diff', '--', file);
  repo.write(file, before);
  return patch;
}
const without = (lines, more = '') => (text) => lines.reduce((all, line) => {
  if (!all.includes(line.slice(1) + '\n')) throw new Error('no such line: ' + line);
  return all.replace(line.slice(1) + '\n', more);
}, text);
const header = (testFile = guardTest, ...names) => `# test: ${testFile}\n` + (names.length ? names : ['a guest is refused']).map((name) => `# expect-red: ${name}\n`).join('');
const why = (repo, from) => plan(repo.root, 'main', from).problems.map((problem) => problem.why).join('\n');
const list = (repo, text) => { repo.write('test/check-list.txt', text); repo.commit(); };

/** Runs the patches of a project and returns { done, log }, the log without the times. */
async function run(repo, { from, ...options } = {}) {
  const { items, problems } = plan(repo.root, 'main', from);
  expect(problems).toEqual([]);
  const lines = [];
  const database = (root, given, use) => use();
  const done = await runItems(repo.root, items, { env, database, log: (line) => lines.push(line), ...options });
  expect(repo.git('status', '--porcelain')).toBe('');
  return { done, log: lines.join('\n').replace(/ \(\d+ s\)/g, '') };
}

describe('the header', () => {
  test('takes one test file and the names that must fail', () => {
    expect(parseHeader('# test: a.test.ts\n# expect-red: one\n# expect-red: two; $(x)\ndiff --git a/x b/x\n'))
      .toMatchObject({ test: 'a.test.ts', expect: ['one', 'two; $(x)'] });
  });
  test.each([
    ['a command', '# prove-red: touch pwned\n', 'the header takes only'],
    ['a comment', '# a note\n', 'the header takes only'],
    ['an empty line', '\n', 'the header takes only'],
    ['a control character', '# expect-red: a\tb\n', 'the header takes only'],
    ['a second test file', '# test: b.test.ts\n', 'one "# test:" line, not 2'],
    ['the same name twice', '# expect-red: one\n', 'the same test twice'],
  ])('refuses %s', (_, line, reason) => {
    expect(() => parseHeader('# test: a.test.ts\n# expect-red: one\n' + line + 'diff --git a/x b/x\n')).toThrow(reason);
  });
  test('refuses a patch without a test file, without a name or without a change', () => {
    expect(() => parseHeader('# expect-red: one\ndiff --git a/x b/x\n')).toThrow('one "# test:" line, not 0');
    expect(() => parseHeader('# test: a.test.ts\ndiff --git a/x b/x\n')).toThrow('needs an "# expect-red:" line');
    expect(() => parseHeader('# test: a.test.ts\n# expect-red: one\n')).toThrow('no "diff --git" line');
  });
});

describe('the names in the header', () => {
  const names = 'packages/demo/src/names.test.mjs';
  // Titles built when the tests run: rows of .each, a template in a loop, texts joined with "+", a subtest of node:test.
  const files = {
    [names]: "import { describe, expect, test } from 'vitest';\n"
      + "describe.each(['phone', 'desktop'])('on a %s', (size) => {\n  test('the menu opens', () => { expect(size).toBeTruthy(); });\n});\n"
      + "test.each([1, 2])('row %i is kept', (row) => { expect(row).toBeTruthy(); });\n"
      + "test('a title ' + 'in two parts', () => {});\n"
      + "test.skipIf(false)('a test it may skip', () => {});\n",
    [specFile]: "import { test } from '@playwright/test';\n"
      + "for (const width of [720, 1120]) {\n"
      + "  test(`the header fits (${String(width)} wide)`, async () => {\n"
      + "    test.skip(process.env['DEMO'] === '1', 'only with the real API');\n"
      + "  });\n}\n"
      + "test.describe('doors', () => { test('a guest is refused', () => {}); });\n",
    [apiTest]: "import { test } from 'node:test';\n"
      + "void test('outer', async (t) => { await t.test('a subtest by name', () => {}); });\n",
  };
  test('a template stands for every title it can make, and a condition to skip is not a test', () => {
    expect(declaredTests(files[specFile], 'playwright')).toEqual([
      { title: ['the header fits (', null, ' wide)'], path: ['the header fits (', null, ' wide)'] },
      { title: ['a guest is refused'], path: ['doors > a guest is refused'] },
    ]);
    expect(declaredTests(files[names], 'vitest').map(({ path: full }) => full)).toEqual([
      ['on a ', null, ' > the menu opens'], ['row ', null, ' is kept'], ['a title in two parts'], ['a test it may skip'],
    ]);
  });
  test('takes the names of tests the file declares, also of those whose titles are only known when they run', () => {
    const repo = project(files);
    const patch = change(repo, guard, without(noGuard));
    repo.add('a.patch', header(names, 'on a phone > the menu opens', 'menu opens', 'row 2 is kept', 'a title in two parts', 'a test it may skip') + patch);
    repo.add('b.patch', header(specFile, 'the header fits (720 wide)', 'the header fits (1120 wide)', 'doors > a guest is refused') + patch);
    repo.add('c.patch', header(apiTest, 'a subtest by name', 'outer') + patch);
    expect(why(repo)).toBe('');
  });
  test('refuses a name that no test has any more, and names the closest test of the file', () => {
    const repo = project();
    // The test was renamed after the patch was written. A suite title with a hole does not let the old name through.
    repo.write(guardTest, readFileSync(path.join(repo.root, guardTest), 'utf8').replace("'a guest is refused'", "'a guest is turned away'")
      .replace('{ expect, test }', '{ describe, expect, test }') + "for (const size of ['phone']) describe(`on a ${size}`, () => { test('the label fits', () => {}); });\n");
    repo.commit();
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
    const message = `no test in ${guardTest} has the name "a guest is refused"; the closest is "a guest is turned away". Write the test's current name in the patch header`;
    expect(why(repo)).toBe(message);
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env });
    expect([result.status, result.stdout]).toEqual([1, `FAIL "test/mutations/a.patch": ${message}\n`]);
  });
});

describe('the test file', () => {
  test('a command in its place is refused and never runs', () => {
    const repo = project();
    const marker = path.join(repo.root, 'pwned');
    const patch = change(repo, guard, without(noGuard));
    const fields = [`${guardTest}; touch ${marker}`, `${guardTest} && touch pwned`, '$(touch pwned).test.mjs', '`touch pwned`.test.mjs', `${guardTest}|touch pwned`];
    fields.forEach((field, i) => { repo.write(`test/mutations/${String(i)}.patch`, header(field) + patch); });
    repo.commit();
    for (const command of [['plan'], ['run', '--group', '1']]) {
      const result = spawnSync(process.execPath, [script, ...command, '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env });
      expect(result.status).toBe(1);
      expect(result.stdout.match(/is not a plain path from the repository root/g)).toHaveLength(fields.length);
    }
    expect(existsSync(marker)).toBe(false);
  });
  test.each([
    ['a parent folder', 'packages/demo/../demo/src/guard.test.mjs', 'not a plain path'],
    ['a path from the root of the disk', '/etc/passwd', 'not a plain path'],
    ['an option', '--config=x.test.mjs', 'not a plain path'],
    ['an option as a file name', 'packages/demo/src/-x.test.mjs', 'not a plain path'],
    ['a pattern', 'packages/demo/src/*.test.mjs', 'not a plain path'],
    ['a file that is not there', 'packages/demo/src/none.test.mjs', 'there is no test file'],
    ['a folder', 'packages/demo/src', 'there is no test file'],
    ['a link', 'packages/demo/src/link.test.mjs', 'is not a regular file'],
    ['a file no test tool runs', guard, 'is not a kind of test this can run'],
  ])('refuses %s', (_, file, reason) => {
    const repo = project();
    symlinkSync('guard.test.mjs', path.join(repo.root, 'packages/demo/src/link.test.mjs'));
    repo.add('a.patch', header(file) + change(repo, guard, without(noGuard)));
    expect(why(repo)).toContain(reason);
  });
  test('its place decides how it runs', () => {
    expect([guardTest, 'packages/authz/src/authz.integration.test.ts', apiTest, specFile, 'apps/web/src/a.test.tsx', 'scripts/a.test.mjs'].map((file) => kindOf(file)?.env))
      .toEqual(['unit', 'integration', 'integration', 'e2e', 'unit', 'unit']);
    expect(kindOf('apps/desktop/vault-helper/VaultFillTests.swift')?.env).toBe('macos');
    expect(kindOf('apps/desktop/src-tauri/tests/click_position.rs')?.env).toBe('macos');
    expect(['apps/desktop/src-tauri/src/notch.rs', 'apps/desktop/src-tauri/tests/shared/mod.rs', 'apps/desktop/vault-helper/VaultFill.swift', 'apps/desktop/vault-helper/helper/MainTests.swift', 'apps/desktop/vault-helper/test.sh', 'apps/api/test/run-parallel.ts', 'apps/web/e2e/join.setup.ts'].map(kindOf))
      .toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('what a patch may change', () => {
  const add = '+++ b/packages/demo/src/new.mjs\n@@ -0,0 +1 @@\n+export {};\n';
  test.each([
    ['a test file', guardTest, 'only change product code'],
    ['a workflow', '.github/workflows/ci.yml', 'only change product code'],
    ['a script', 'scripts/tool.mjs', 'only change product code'],
    ['package.json', 'package.json', 'only change product code'],
    ['the lock file', 'pnpm-lock.yaml', 'only change product code'],
    ['a settings file', 'packages/demo/vitest.config.ts', 'only change product code'],
    ['another patch', 'test/mutations/old.patch', 'only change product code'],
    ['a product file this branch leaves alone', 'packages/demo/src/other.mjs', 'only change files this branch changes'],
  ])('refuses %s', (_, file, reason) => {
    const repo = project();
    repo.add('a.patch', header() + change(repo, file, (text) => text + '// more\n'));
    expect(why(repo)).toContain(reason);
  });
  test.each([
    ['a new file', () => `diff --git a/packages/demo/src/new.mjs b/packages/demo/src/new.mjs\nnew file mode 100644\n--- /dev/null\n${add}`, 'unexpected "new file mode 100644"'],
    ['a deleted file', (repo) => { repo.git('rm', '-q', guard); const text = repo.git('diff', 'HEAD'); repo.git('reset', '-q', '--hard'); return text; }, 'unexpected "deleted file mode 100644"'],
    ['a renamed file', (repo) => { repo.git('mv', guard, guard + '2'); const text = repo.git('diff', '-M', 'HEAD'); repo.git('reset', '-q', '--hard'); return text; }, 'the same on both sides'],
    ['new permissions', () => `diff --git a/${guard} b/${guard}\nold mode 100644\nnew mode 100755\n`, 'unexpected "old mode 100644"'],
    ['binary content', (repo) => {
      repo.write(guard, 'a\0b');
      const text = repo.git('diff', '--binary');
      repo.git('reset', '-q', '--hard');
      return text;
    }, 'unexpected "GIT binary patch"'],
    ['a link', () => `diff --git a/${guard} b/${guard}\nindex 1111111..2222222 120000\n--- a/${guard}\n+++ b/${guard}\n@@ -1 +1 @@\n-a\n+b\n`, 'unexpected "index 1111111..2222222 120000"'],
    ['a name in quotes', () => `diff --git "a/${guard}" "b/${guard}"\n--- "a/${guard}"\n+++ "b/${guard}"\n@@ -5 +5 @@\n-export const label = 'guard';\n+export const label = 1;\n`, 'without quotes'],
    ['another name in quotes below the first line', () => `diff --git a/${guard} b/${guard}\n--- "a/${guard}"\n+++ "b/${guard}"\n@@ -5 +5 @@\n-export const label = 'guard';\n+export const label = 1;\n`, 'unexpected "--- \\"a/'],
    ['a first line that names another file', (repo) => change(repo, guardTest, (text) => text + '// more\n').replace(/^diff .*$/m, `diff --git a/${guard} b/${guard}`), 'unexpected "--- a/' + guardTest],
  ])('refuses %s', (_, make, reason) => {
    const repo = project();
    repo.add('a.patch', header() + make(repo));
    expect(why(repo)).toContain(reason);
  });
  // git also takes sections without a "diff --git" line. These hide behind a good one, so only what git really changes shows them.
  test.each([
    ['changes a test file', (repo) => change(repo, guardTest, (text) => text + '// more\n').replace(/^(?:diff|index) .*\n/gm, ''), `not "${guardTest}"`],
    ['adds a file', () => '--- /dev/null\n' + add, '"packages/demo/src/new.mjs" is added'],
    ['deletes a file', () => "--- a/packages/demo/src/other.mjs\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const other = 1;\n", '"packages/demo/src/other.mjs" is added, deleted'],
  ])('refuses a hidden section that %s', (_, make, reason) => {
    const repo = project();
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)) + make(repo));
    expect(why(repo)).toContain(reason);
  });
  test('refuses a product file that is a link, and a patch that is one', () => {
    const repo = project();
    symlinkSync('guard.mjs', path.join(repo.root, 'packages/demo/src/link.mjs'));
    repo.commit();
    const file = 'packages/demo/src/link.mjs';
    repo.write('test/mutations/a.patch', header() + `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-guard.mjs\n\\ No newline at end of file\n+other.mjs\n\\ No newline at end of file\n`);
    symlinkSync('a.patch', path.join(repo.root, 'test/mutations/b.patch'));
    repo.commit();
    expect(why(repo)).toMatch(/link\.mjs" is added, deleted or of another type\nit is not a regular file/);
  });
  test('refuses a patch that does not apply, and other files in the folder', () => {
    const repo = project();
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)).replace('-  if (role', '-  if (person'));
    repo.add('notes.txt', 'notes\n');
    repo.add('Upper.patch', header());
    const reasons = why(repo);
    expect(reasons).toContain('it does not apply');
    expect(reasons.match(/only lower-case \*\.patch files/g)).toHaveLength(2);
  });
  test("a patch of a script is proved by that script's own test, and by no other", () => {
    const toolTest = 'scripts/tool.test.mjs';
    const repo = project({ [toolTest]: "import { expect, test } from 'vitest';\nimport { tool } from './tool.mjs';\ntest('the tool is one', () => { expect(tool).toBe(1); });\n" });
    const patch = change(repo, 'scripts/tool.mjs', (text) => text.replace('= 1', '= 2'));
    repo.add('tool-own.patch', header(toolTest, 'the tool is one') + patch);
    repo.add('tool-other.patch', header() + patch);
    const { items, problems } = plan(repo.root, 'main');
    expect(items.map(({ name }) => name)).toEqual(['test/mutations/tool-own.patch']);
    expect(problems).toEqual([{ name: 'test/mutations/tool-other.patch', why: 'it may only change product code, not "scripts/tool.mjs"' }]);
  });
  test.each([
    ['in a folder of scripts', 'scripts/sub/tool.test.mjs', ['scripts/sub/tool.mjs']],
    ['of its own test', 'scripts/tool.test.mjs', ['scripts/tool.test.mjs']],
    ['proved by the test of another script', 'scripts/other.test.mjs', ['scripts/tool.mjs']],
    ['that also changes another script', 'scripts/tool.test.mjs', ['scripts/more.mjs', 'scripts/tool.mjs']],
  ])('refuses a patch of a script %s', (_, proofFile, files) => {
    const proof = "import { expect, test } from 'vitest';\ntest('the tool is one', () => { expect(1).toBe(1); });\n";
    const repo = project({
      'scripts/sub/tool.mjs': 'export const tool = 1;\n', 'scripts/more.mjs': 'export const more = 1;\n',
      'scripts/sub/tool.test.mjs': proof, 'scripts/tool.test.mjs': proof, 'scripts/other.test.mjs': proof,
    });
    repo.add('tool.patch', header(proofFile, 'the tool is one') + files.map((file) => change(repo, file, (text) => text + '// more\n')).join(''));
    expect(why(repo)).toBe(`it may only change product code, not "${files[0]}"`);
  });
});

describe('running vitest patches', () => {
  test('passes a patch whose test turns red, and says what turned red', { timeout: slow }, async () => {
    const repo = project();
    repo.add('no-guard.patch', header() + change(repo, guard, without(noGuard)));
    const { done, log } = await run(repo);
    expect(log).toContain('ok   test/mutations/no-guard.patch\n  red: "a guest is refused"\n    | AssertionError');
    expect(done).toBe(1);
  });
  test.each([
    ['no test notices', (text) => text + '// more\n', ['a guest is refused'], 'still passes with the patch'],
    ['only another test fails', (text) => text.replace("label = 'guard'", "label = 'other'"), ['a guest is refused'], 'still passes with the patch'],
    ['one of two named tests fails', without(noGuard), ['a guest is refused', 'an admin is let in'], '"an admin is let in" still passes'],
    ['the code no longer compiles', (text) => text.replace('return true;', 'return true ('), ['a guest is refused'], 'does not compile with the patch'],
    ['the file no longer loads', (text) => "import './none.mjs';\n" + text, ['a guest is refused'], 'did not run with the patch'],
    ['the test runs out of time', (text) => text.replace('return true;', 'return new Promise(() => {});'), ['an admin is let in'], 'it is timeout'],
    ['the name fits several tests', without(noGuard), ['is'], '"is" fits 3 tests'],
  ])('does not count it as red when %s', { timeout: slow }, async (_, edit, names, reason) => {
    const repo = project();
    repo.add('a.patch', header(guardTest, ...names) + change(repo, guard, edit));
    const { done, log } = await run(repo);
    expect(log).toContain(reason);
    expect(done).toBe(0);
  });
  test('does not count a run that had to be stopped, and goes on with the next patch', { timeout: slow }, async () => {
    const repo = project();
    repo.add('a.patch', header() + change(repo, guard, without(noGuard, '  for (;;);\n')));
    repo.add('b.patch', header() + change(repo, guard, without(noGuard)));
    const { done, log } = await run(repo, { timeout: 15_000 });
    expect(log).toMatch(/FAIL test\/mutations\/a\.patch: the run took too long and was stopped[^]*ok {3}test\/mutations\/b\.patch/);
    expect(done).toBe(1);
  });
  test('needs the test file to pass without the patch', { timeout: slow }, async () => {
    const repo = project();
    repo.write(guardTest, readFileSync(path.join(repo.root, guardTest), 'utf8').replace("toBe('guard')", "toBe('other')"));
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
    repo.add('b.patch', header() + change(repo, guard, without(noGuard, '  // gone\n')));
    const { done, log } = await run(repo);
    for (const name of ['a', 'b']) expect(log).toContain(`FAIL test/mutations/${name}.patch: ${guardTest} must pass without the patch\n    "the label is right"`);
    // It ran once, not once for each patch.
    expect(log.match(/without a patch$/gm)).toHaveLength(1);
    expect(done).toBe(0);
  });
  test('stops when a run leaves files behind', { timeout: slow }, async () => {
    const repo = project();
    appendFileSync(path.join(repo.root, guardTest), "import { writeFileSync } from 'node:fs';\nwriteFileSync('left-behind', '');\n");
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
    await expect(run(repo)).rejects.toThrow('left files behind: "?? left-behind"');
  });
});

describe('running the other kinds', () => {
  test('node --test: the named test must fail by itself', { timeout: slow }, async () => {
    const repo = project({
      // Stands in for the real one, which needs a database.
      'apps/api/test/run-parallel.ts': "import { spawnSync } from 'node:child_process';\n"
        + "process.exit(spawnSync(process.execPath, ['--test', ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1);\n",
      [apiTest]: "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { allowed } from '../../../packages/demo/src/guard.mjs';\n"
        + "test('a guest is refused', () => { assert.equal(allowed('guest'), false); });\n"
        + "test('an admin is let in', { timeout: 500 }, async () => { const keep = setTimeout(() => {}, 5000); assert.equal(await allowed('admin'), true); clearTimeout(keep); });\n",
    });
    repo.add('a-red.patch', header(apiTest) + change(repo, guard, without(noGuard)));
    repo.add('b-late.patch', header(apiTest, 'an admin is let in') + change(repo, guard, (text) => text.replace('return true;', 'return new Promise(() => {});')));
    repo.add('c-load.patch', header(apiTest) + change(repo, guard, (text) => "import './none.mjs';\n" + text));
    const { done, log } = await run(repo);
    expect(log).toContain('ok   test/mutations/a-red.patch\n  red: "a guest is refused"');
    expect(log).toContain('FAIL test/mutations/b-late.patch: "an admin is let in" did not fail by itself with the patch, it is timeout');
    expect(log).toContain('FAIL test/mutations/c-load.patch: "a guest is refused" did not run with the patch');
    expect(done).toBe(1);
  });
  test('Playwright: runs the sign-ins and the one spec', { timeout: slow }, async () => {
    const head = "import { expect, test } from '@playwright/test';\n";
    const repo = project({
      'apps/web/package.json': '{ "type": "module" }\n',
      'apps/web/playwright.config.ts': "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './e2e', projects: [\n"
        + "  { name: 'join', testMatch: '**/join.setup.ts' }, { name: 'main', dependencies: ['join'] }] });\n",
      'apps/web/e2e/join.setup.ts': head + "test('sign in', () => {});\n",
      // Its name fits guard.spec.ts read as a pattern without its folder; it must not run.
      'apps/web/e2e/other-guard.spec.ts': head + "test('other', () => { expect(1).toBe(2); });\n",
      [specFile]: head + "import { allowed } from '../../../packages/demo/src/guard.mjs';\n"
        + "test.describe('doors', () => { test('a guest is refused', () => { expect(allowed('guest')).toBe(false); }); });\n",
    });
    symlinkSync(path.join(repository, 'apps/web/node_modules'), path.join(repo.root, 'apps/web/node_modules'));
    repo.add('a.patch', header(specFile, 'doors > a guest is refused') + change(repo, guard, without(noGuard)));
    const { done, log } = await run(repo);
    expect(log).toContain('ok   test/mutations/a.patch\n  red: "a guest is refused"');
    expect(done).toBe(1);
  });
  test('Swift: reads the lines that test.sh copies to the report', { timeout: slow }, async () => {
    const swift = 'apps/desktop/vault-helper/Guard.swift';
    const swiftTest = 'apps/desktop/vault-helper/GuardTests.swift';
    const repo = project({
      // Stands in for the real one, which builds with swiftc on macOS: a "test" passes while its line is in Guard.swift.
      // A Guard.swift with "broken" in it does not build, and leaves no report.
      'apps/desktop/vault-helper/test.sh': '#!/usr/bin/env bash\nset -euo pipefail\ncd "$(dirname "$0")"\n'
        + '[[ "$1" == *GuardTests.swift ]] || exit 2\n'
        + 'if grep -q broken Guard.swift; then echo "error: does not build"; exit 1; fi\n'
        + 'failures=0\nfor name in "a guest is refused" "the label is right"; do\n'
        + '  if grep -qF "// $name" Guard.swift; then echo "✓ $name"; else echo "✖ $name"; failures=$((failures + 1)); fi\n'
        + 'done | tee -a "$VAULT_HELPER_REPORT"\n'
        + 'grep -q "^✖" "$VAULT_HELPER_REPORT" && { echo "✖ 1 check(s) failed" | tee -a "$VAULT_HELPER_REPORT"; exit 1; }\nexit 0\n',
      [swift]: 'let label = "guard"\n',
      [swiftTest]: '// The checks are in test.sh here.\n',
    });
    repo.write(swift, 'let label = "guard" // the label is right\nfunc allowed() {} // a guest is refused\n');
    repo.commit();
    const swiftPatch = (edit) => change(repo, swift, edit);
    repo.add('a-red.patch', header(swiftTest) + swiftPatch((text) => text.replace(' // a guest is refused', '')));
    repo.add('b-other.patch', header(swiftTest) + swiftPatch((text) => text.replace(' // the label is right', '')));
    repo.add('c-build.patch', header(swiftTest) + swiftPatch((text) => text + '// broken\n'));
    const { done, log } = await run(repo);
    expect(log).toContain('ok   test/mutations/a-red.patch\n  red: "a guest is refused"');
    expect(log).toContain('FAIL test/mutations/b-other.patch: "a guest is refused" still passes with the patch');
    expect(log).toContain('FAIL test/mutations/c-build.patch: the run left no results');
    expect(done).toBe(1);
    // Its groups go to the macOS job, the others to the Ubuntu one.
    repo.add('d-js.patch', header() + change(repo, guard, without(noGuard)));
    const output = path.join(repo.root, 'node-output');
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env: { ...env, GITHUB_OUTPUT: output } });
    expect(result.status).toBe(0);
    const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2)));
    expect([outputs.count, JSON.parse(outputs.groups).map(({ env: kind }) => kind), JSON.parse(outputs.macos).map(({ env: kind }) => kind)]).toEqual(['4', ['unit'], ['macos']]);
  });
  test('Swift: a patch may not change test.sh, which writes the report, or any other file that is not Swift', () => {
    const runner = 'apps/desktop/vault-helper/test.sh';
    const swiftTest = 'apps/desktop/vault-helper/GuardTests.swift';
    const repo = project({ [runner]: '#!/usr/bin/env bash\nexit 0\n', [swiftTest]: '// checks\n' });
    repo.write(runner, '#!/usr/bin/env bash\n# changed\nexit 0\n');
    repo.commit();
    repo.add('a-runner.patch', header(swiftTest) + change(repo, runner, (text) => text.replace('exit 0', 'echo "✖ a guest is refused" >> "$VAULT_HELPER_REPORT"; exit 1')));
    repo.add('b-js.patch', header(swiftTest) + change(repo, guard, without(noGuard)));
    expect(why(repo)).toBe([
      `a patch for a Swift test may only change Swift files, not "${runner}"`,
      `a patch for a Swift test may only change Swift files, not "${guard}"`,
    ].join('\n'));
  });
  test('Swift: only check lines are results, and the count at the end is not one', () => {
    expect(readSwift('✓ a guest is refused\n✖ an admin is let in\nwarning: something\n✓  \n✖ 1 check(s) failed\n')).toEqual([
      { title: 'a guest is refused', path: 'a guest is refused', state: 'passed', detail: '' },
      { title: 'an admin is let in', path: 'an admin is let in', state: 'failed', detail: '' },
    ]);
  });
  test('Rust: runs the one test file with cargo, and reads the lines it writes to the report', { timeout: slow }, async () => {
    const rust = 'apps/desktop/src-tauri/src/guard.rs';
    const rustTest = 'apps/desktop/src-tauri/tests/guard_window.rs';
    const repo = project({ [rust]: '// guard\n', [rustTest]: '// The checks are in the stand-in for cargo here.\n' });
    // Stands in for cargo: the "test" passes while its line is in guard.rs. One with "broken" in it does not build.
    const tools = mkdtempSync(path.join(tmpdir(), 'mutation-check-cargo-'));
    folders.push(tools);
    writeFileSync(path.join(tools, 'cargo'), '#!/usr/bin/env bash\nset -euo pipefail\n'
      + '[[ "$*" == "test --locked --test guard_window" ]] || exit 2\n'
      + 'if grep -q broken src/guard.rs; then echo "error: does not build"; exit 1; fi\n'
      + 'if grep -q "// a guest is refused" src/guard.rs; then echo "✓ a guest is refused" > "$WINDOW_TEST_REPORT"; exit 0; fi\n'
      + 'echo "✖ a guest is refused" > "$WINDOW_TEST_REPORT"; exit 1\n', { mode: 0o755 });
    repo.write(rust, '// guard\nfn allowed() {} // a guest is refused\nfn label() {}\n');
    repo.commit();
    const rustPatch = (edit) => change(repo, rust, edit);
    repo.add('a-red.patch', header(rustTest) + rustPatch((text) => text.replace(' // a guest is refused', '')));
    repo.add('b-other.patch', header(rustTest) + rustPatch((text) => text.replace('fn label() {}\n', '')));
    repo.add('c-build.patch', header(rustTest) + rustPatch((text) => text + '// broken\n'));
    const { done, log } = await run(repo, { env: { ...env, PATH: tools + path.delimiter + env.PATH } });
    expect(log).toContain('ok   test/mutations/a-red.patch\n  red: "a guest is refused"');
    expect(log).toContain('FAIL test/mutations/b-other.patch: "a guest is refused" still passes with the patch');
    expect(log).toContain('FAIL test/mutations/c-build.patch: the run left no results');
    expect(done).toBe(1);
    repo.add('d-js.patch', header(rustTest) + change(repo, guard, without(noGuard)));
    expect(why(repo)).toBe(`a patch for a Rust test may only change Rust files, not "${guard}"`);
  });
  test('a database that cannot be prepared with the patch proves nothing', { timeout: slow }, async () => {
    const repo = project({ [apiTest]: '', 'apps/api/test/run-parallel.ts': '' });
    repo.add('a.patch', header(apiTest) + change(repo, guard, without(noGuard)));
    const { done, log } = await run(repo, { database: () => { throw new Error('the database could not be prepared (migrate)'); } });
    expect(log).toBe(`${apiTest} without a patch\nFAIL test/mutations/a.patch: the database could not be prepared (migrate)`);
    expect(done).toBe(0);
  });
  test('every run gets a new database and new roles, made with the patched migrations', { timeout: slow }, async () => {
    const migration = 'apps/api/migrations/001.sql';
    const repo = project({
      'apps/api/package.json': '{ "type": "module" }\n',
      'scripts/postgres/init.sql': 'CREATE ROLES',
      // These stand in for the real ones, which need a server. They write down what they are asked to do.
      'apps/api/src/db-cli.ts': "import { appendFileSync, readFileSync } from 'node:fs';\n"
        + "appendFileSync('node_modules/pg/log', process.argv[2] + (process.argv[2] === 'migrate' ? ' ' + readFileSync('migrations/001.sql', 'utf8') : '\\n'));\n",
      'apps/api/test/run-parallel.ts': "import { appendFileSync } from 'node:fs';\nimport { spawnSync } from 'node:child_process';\nappendFileSync('node_modules/pg/log', 'test\\n');\n"
        + "process.exit(spawnSync(process.execPath, ['--test', ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1);\n",
      [apiTest]: "import assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport { test } from 'node:test';\nimport { allowed } from '../../../packages/demo/src/guard.mjs';\n"
        + "test('a guest is refused', () => { assert.equal(allowed('guest'), false); });\n"
        + "test('the table is locked', () => { assert.match(readFileSync('migrations/001.sql', 'utf8'), /^locked/); });\n",
    });
    const pg = path.join(repo.root, 'apps/api/node_modules/pg');
    mkdirSync(pg, { recursive: true });
    writeFileSync(path.join(pg, 'index.js'), `const write = (line) => require('node:fs').appendFileSync(${JSON.stringify(path.join(pg, 'log'))}, line + '\\n');
      module.exports = { Client: class {
        async connect() {}
        async end() {}
        async query(text) {
          if (text.includes('FROM pg_database')) return { rows: [{ name: 'mutation_run_f1' }] };
          if (text.includes('FROM pg_roles')) return { rows: [{ name: 'brain_ripple_app' }, { name: 'brain_ripple_sync' }] };
          write(text);
        }
      } };\n`);
    repo.write(migration, 'locked\n');
    repo.commit();
    repo.add('a.patch', header(apiTest, 'the table is locked') + change(repo, migration, () => 'open\n'));
    repo.add('b.patch', header(apiTest) + change(repo, guard, without(noGuard)));
    const url = 'postgresql://someone:secret@127.0.0.1:1/mutation_run';
    const { done, log } = await run(repo, { database: undefined, env: { ...env, DATABASE_URL: url, DATABASE_MIGRATION_URL: url } });
    expect(log).toContain('ok   test/mutations/a.patch\n  red: "the table is locked"');
    expect(done).toBe(2);
    const steps = (state) => ['DROP DATABASE mutation_run_f1 WITH (FORCE)', 'DROP ROLE brain_ripple_app, brain_ripple_sync', 'CREATE ROLES',
      'CREATE DATABASE mutation_run', 'migrate ' + state, 'seed', 'test', 'DROP DATABASE mutation_run WITH (FORCE)'];
    expect(readFileSync(path.join(pg, 'log'), 'utf8').trim().split('\n')).toEqual([...steps('locked'), ...steps('open'), ...steps('locked')]);
  });
  test('only a database made for this is dropped', { timeout: slow }, async () => {
    const repo = project({ [apiTest]: '', 'apps/api/test/run-parallel.ts': '' });
    repo.add('a.patch', header(apiTest) + change(repo, guard, without(noGuard)));
    const url = 'postgresql://someone:secret@127.0.0.1:1/mutation_run';
    const { done, log } = await run(repo, { database: undefined, env: { ...env, DATABASE_URL: url, DATABASE_MIGRATION_URL: url.replace('mutation_run', 'mine') } });
    expect(log).toContain('FAIL test/mutations/a.patch: the database settings must name mutation_run');
    expect(done).toBe(0);
  });
});

describe('names', () => {
  const tests = [
    { title: 'a guest is refused', path: 'api > a guest is refused', state: 'passed' },
    { title: 'a guest is refused', path: 'web > a guest is refused', state: 'passed' },
    { title: 'skipped here', path: 'skipped here', state: 'skipped' },
  ];
  test('the full path picks one of two tests with the same title', () => {
    expect(findTest(tests, 'web > a guest is refused')).toBe(tests[1]);
    expect(() => findTest(tests, 'a guest is refused')).toThrow('fits 2 tests');
    expect(() => findTest(tests, 'skipped here')).toThrow('must pass without the patch, but it is skipped');
    expect(() => findTest(tests, 'a stranger is refused')).toThrow('no test named "a stranger is refused" ran without the patch');
  });
  test('only a failure of the test itself counts', () => {
    for (const state of ['timeout', 'skipped', 'hookFailed', 'subtestsFailed', 'cancelledByParent', 'interrupted']) {
      expect(() => mustFail([{ ...tests[0], state }], tests[0])).toThrow('did not fail by itself with the patch, it is ' + state);
    }
    expect(mustFail([{ ...tests[0], state: 'failed' }], tests[0]).state).toBe('failed');
  });
});

describe('the list of a check/ branch', () => {
  const other = 'packages/demo/src/other.test.mjs';
  const listed = () => {
    const repo = project({ [other]: "import { test } from 'vitest';\ntest('fine', () => {});\n" });
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
    return repo;
  };
  test('names the patches and test files to run, and nothing else runs', { timeout: slow }, async () => {
    const repo = listed();
    repo.add('not-listed.patch', 'not a patch\n');
    list(repo, `test/mutations/a.patch\n${other}\n`);
    const { done, log } = await run(repo, { from: 'list' });
    expect(log).toContain('ok   test/mutations/a.patch\n  red: "a guest is refused"');
    expect(log).toContain(`${other} without a patch\nok   ${other}`);
    expect(log).not.toContain('not-listed');
    expect(done).toBe(2);
  });
  test.each([
    ['fails', "test('broken', () => { expect(1).toBe(2); });", `${other} must pass without the patch\n    "broken"`],
    ['skips all its tests', "test.skip('later', () => { expect(1).toBe(1); });", 'none of its tests ran'],
  ])('does not count a listed test file that %s', { timeout: slow }, async (_, code, reason) => {
    const repo = listed();
    repo.write(other, "import { expect, test } from 'vitest';\n" + code + '\n');
    list(repo, other + '\n');
    const { done, log } = await run(repo, { from: 'list' });
    expect(log).toContain(`FAIL ${other}: ${reason}`);
    expect(done).toBe(0);
  });
  test.each([
    ['nothing in it', '', 'not a plain path'],
    ['an empty line', `${guardTest}\n\n${other}\n`, 'not a plain path'],
    ['a comment', `# tests\n${guardTest}\n`, 'not a plain path'],
    ['a command', `${guardTest}; touch pwned\n`, 'not a plain path'],
    ['a command in place of a name', '$(touch pwned)\n', 'not a plain path'],
    ['two names on a line', `${guardTest} ${other}\n`, 'not a plain path'],
    ['an option', '--config=x.test.mjs\n', 'not a plain path'],
    ['a pattern', 'packages/demo/src/*.test.mjs\n', 'not a plain path'],
    ['a parent folder', 'packages/../packages/demo/src/guard.test.mjs\n', 'not a plain path'],
    ['a path from the root of the disk', '/etc/passwd\n', 'not a plain path'],
    ['a Windows line end', guardTest + '\r\n', 'not a plain path'],
    ['a control character', guardTest + '\u001b[2K\n', 'not a plain path'],
    ['a test file that is not there', 'packages/demo/src/none.test.mjs\n', 'there is no test file'],
    ['a folder', 'packages/demo/src\n', 'there is no test file'],
    ['a link', 'packages/demo/src/link.test.mjs\n', 'is not a regular file'],
    ['a product file', guard + '\n', 'is not a kind of test this can run'],
    ['a patch in another folder', 'packages/demo/a.patch\n', 'is not a kind of test this can run'],
    ['a patch that is not there', 'test/mutations/none.patch\n', 'it is not a regular file'],
    ['a patch reached through another folder', 'test/mutations/../mutations/a.patch\n', 'only lower-case *.patch files'],
    ['a patch with an upper-case name', 'test/mutations/A.patch\n', 'only lower-case *.patch files'],
    ['a patch and a command', 'test/mutations/a.patch; touch pwned\n', 'only lower-case *.patch files'],
  ])('refuses a list with %s', (_, text, reason) => {
    const repo = listed();
    symlinkSync('guard.test.mjs', path.join(repo.root, 'packages/demo/src/link.test.mjs'));
    repo.write('packages/demo/a.patch', 'text\n');
    list(repo, text);
    expect(why(repo, 'list')).toContain(reason);
    // One bad line stops the whole list, before anything runs.
    for (const command of [['plan'], ['run', '--group', '1']]) {
      const result = spawnSync(process.execPath, [script, ...command, '--base', 'main', '--from', 'list'], { cwd: repo.root, encoding: 'utf8', env });
      expect([result.status, result.stdout.split('\n').filter((line) => line && !line.startsWith('FAIL '))]).toEqual([1, []]);
    }
    expect(existsSync(path.join(repo.root, 'pwned'))).toBe(false);
  });
  test('refuses a name that is there twice', () => {
    const repo = listed();
    list(repo, `${guardTest}\n${other}\n${guardTest}\n`);
    expect(() => plan(repo.root, 'main', 'list')).toThrow(`test/check-list.txt names "${guardTest}" twice`);
  });
  test('refuses a list that is a link, is missing, or came from the main branch', () => {
    const linked = listed();
    linked.write('test/names.txt', guardTest + '\n');
    symlinkSync('names.txt', path.join(linked.root, 'test/check-list.txt'));
    linked.commit();
    expect(() => plan(linked.root, 'main', 'list')).toThrow('test/check-list.txt is not a regular file');
    for (const files of [{}, { 'test/check-list.txt': guardTest + '\n' }]) {
      expect(() => plan(project(files).root, 'main', 'list')).toThrow('this branch does not bring a test/check-list.txt');
    }
  });
  test.each([
    ['a product file this branch leaves alone', 'packages/demo/src/other.mjs', 'only change files this branch changes'],
    ['a test file', guardTest, 'only change product code'],
    ['a workflow', '.github/workflows/ci.yml', 'only change product code'],
    ['a script', 'scripts/tool.mjs', 'only change product code'],
  ])('refuses a listed patch that changes %s', (_, file, reason) => {
    const repo = project();
    repo.add('a.patch', header() + change(repo, file, (text) => text + '// more\n'));
    list(repo, 'test/mutations/a.patch\n');
    expect(why(repo, 'list')).toContain(reason);
  });
  test('refuses a listed patch with a command in its header', () => {
    const repo = project();
    repo.add('a.patch', '# prove-red: touch pwned\n' + header() + change(repo, guard, without(noGuard)));
    list(repo, 'test/mutations/a.patch\n');
    expect(why(repo, 'list')).toContain('the header takes only');
  });
  test('measures against the point where the branch left main, also when main has moved on', () => {
    const repo = listed();
    list(repo, 'test/mutations/a.patch\n');
    const from = repo.git('rev-parse', 'main');
    repo.git('checkout', '-q', 'main');
    repo.write('packages/demo/src/other.mjs', 'export const other = 2;\n');
    repo.commit();
    repo.git('checkout', '-q', 'change');
    const output = path.join(repo.root, 'node-output');
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'list'], { cwd: repo.root, encoding: 'utf8', env: { ...env, GITHUB_OUTPUT: output } });
    expect([result.status, readFileSync(output, 'utf8')]).toEqual([0, 'count=1\ngroups=[{"group":1,"env":"unit"}]\nmacos=[]\nbase=' + from]);
  });
  test('has to be asked for by name', () => {
    const repo = listed();
    for (const from of [[], ['--from'], ['--from', 'all'], ['--from', 'toString']]) {
      const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', ...from], { cwd: repo.root, encoding: 'utf8', env });
      expect([result.status, result.stdout]).toEqual([1, expect.stringContaining('FAIL usage:')]);
    }
  });
});

describe('groups and the one result', () => {
  const workflow = (file) => readFileSync(path.join(repository, '.github/workflows', file), 'utf8').replace(/^\s*#.*$/gm, '');
  const many = (count, kind, seconds, testFile = kind) => Array.from({ length: count }, (_, i) => ({ name: `${testFile}-${String(i)}`, test: testFile, env: kind, seconds }));
  const names = (patches) => patches.map(({ name }) => name).sort();
  test('at most four groups, one environment each, and no patch left out', () => {
    const patches = [...many(9, 'unit', 5), ...many(5, 'integration', 20, 'a'), ...many(2, 'integration', 30, 'b'), ...many(1, 'integration', 10, 'c'), ...many(1, 'e2e', 60)];
    const groups = split(patches);
    expect(groups.map(({ group }) => group)).toEqual([1, 2, 3, 4]);
    for (const { env: kind, items } of groups) expect(new Set(items.map((item) => item.env))).toEqual(new Set([kind]));
    expect(names(groups.flatMap((group) => group.items))).toEqual(names(patches));
    expect(split([])).toEqual([]);
  });
  test('the patches of one test file stay together, and the groups get about the same work', () => {
    const groups = split([...many(5, 'integration', 20, 'a'), ...many(2, 'integration', 30, 'b'), ...many(1, 'integration', 10, 'c')], { ...sources.changes, groups: 2 });
    expect(groups.map(({ seconds, items }) => [seconds, [...new Set(items.map((item) => item.test))]])).toEqual([[120, ['a']], [110, ['b', 'c']]]);
    expect(split(many(9, 'integration', 20))).toHaveLength(1);
  });
  test('only a file with too much work for one group is split', () => {
    const patches = many(40, 'integration', 100);
    const groups = split(patches);
    expect(groups.map((group) => group.items.length)).toEqual([17, 17, 6]);
    expect(names(groups.flatMap((group) => group.items))).toEqual(names(patches));
  });
  test('a list gets at most eight groups, and only as many as its work needs', () => {
    expect(split(many(3, 'integration', 100, 'a').concat(many(1, 'integration', 30, 'b')), sources.list)).toHaveLength(1);
    const tests = Array.from({ length: 24 }, (_, i) => many(1, 'integration', 100, 'file-' + String(i))).flat();
    const groups = split(tests, sources.list);
    expect(groups.map(({ group }) => group)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(names(groups.flatMap((group) => group.items))).toEqual(names(tests));
    expect(split(many(9, 'integration', 100), sources.list).map((group) => group.items.length)).toEqual([3, 3, 3]);
  });
  test('a list with more work than eight groups may take is refused', () => {
    const tests = Array.from({ length: 60 }, (_, i) => many(1, 'integration', 100, 'file-' + String(i))).flat();
    expect(() => split(tests, sources.list)).toThrow('a group would take about 27 min, and the limit is 12');
  });
  test('a listed test file adds no run to those of its patches', () => {
    const patches = many(2, 'unit', 10, 'a');
    const file = { name: 'a', test: 'a', env: 'unit', seconds: 10 };
    expect([[file], patches, [file, ...patches]].map((items) => split(items, sources.list)[0].seconds)).toEqual([10, 30, 30]);
  });
  test.each([
    ['every patch red', { plan: 'success', run: 'success', count: '3', done: '2,1,,,,,,' }, true],
    ['every patch red, also on macOS', { plan: 'success', run: 'success', macos: 'success', count: '3', done: '2,,,,,,,,,,1,,,,,,' }, true],
    ['only patches for macOS', { plan: 'success', run: 'skipped', macos: 'success', count: '1', done: ',,,,,,,,1,,,,,,,' }, true],
    ['a failed macOS run', { plan: 'success', run: 'success', macos: 'failure', count: '3', done: '2,,,,,,,,,1,,,,,,' }, false],
    ['a cancelled macOS run', { plan: 'success', run: 'skipped', macos: 'cancelled', count: '1', done: ',,,,,,,,1,,,,,,,' }, false],
    ['a macOS result that is missing', { plan: 'success', run: 'success', macos: '', count: '3', done: '2,1,,,,,,' }, false],
    ['both runs skipped', { plan: 'success', run: 'skipped', macos: 'skipped', count: '1', done: '1,,,' }, false],
    ['no patches', { plan: 'success', run: 'skipped', count: '0', done: ',,,' }, true],
    ['no patches, but a macOS run', { plan: 'success', run: 'skipped', macos: 'success', count: '0', done: ',,,' }, false],
    ['one patch missing', { plan: 'success', run: 'success', count: '3', done: '2,,,' }, false],
    ['one patch too many', { plan: 'success', run: 'success', count: '3', done: '2,2,,' }, false],
    ['eight groups', { plan: 'success', run: 'success', count: '8', done: '1, 1, 1, 1, 1, 1, 1, 1' }, true],
    ['a failed run', { plan: 'success', run: 'failure', count: '3', done: '2,1,,' }, false],
    ['a cancelled run', { plan: 'success', run: 'cancelled', count: '3', done: '2,1,,' }, false],
    ['a skipped run', { plan: 'success', run: 'skipped', count: '3', done: ',,,' }, false],
    ['a failed plan', { plan: 'failure', run: 'skipped', count: '', done: ',,,' }, false],
    ['a cancelled plan', { plan: 'cancelled', run: 'skipped', count: '0', done: ',,,' }, false],
    ['a plan without a count', { plan: 'success', run: 'skipped', count: '', done: ',,,' }, false],
  ])('%s', (_, given, ok) => {
    const results = { macos: 'skipped', ...given };
    expect(summarize(results).ok).toBe(ok);
    const { status } = spawnSync(process.execPath, [script, 'summary'], { env: { ...env, PLAN: results.plan, RUN: results.run, MACOS: results.macos, COUNT: results.count, DONE: results.done } });
    expect(status).toBe(ok ? 0 : 1);
  });
  test('a branch without patches has an empty plan', () => {
    const repo = project();
    const output = path.join(repo.root, 'node-output');
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env: { ...env, GITHUB_OUTPUT: output } });
    expect([result.status, result.stdout, readFileSync(output, 'utf8')]).toEqual([0, 'no patches\n', `count=0\ngroups=[]\nmacos=[]\nbase=${repo.git('rev-parse', 'main')}`]);
  });
  test.each(['mutations.yml', 'listed-checks.yml', 'guard-patches.yml'])('%s asks for nothing it does not need', (file) => {
    const used = workflow(file);
    expect(used).not.toMatch(/secrets[.:]|upload-artifact|pull_request_target|github\.(?:event|head_ref|actor)|self-hosted/);
    // The one cache is only read (scripts/model-cache.test.mjs has the rest).
    expect(used.match(/actions\/cache.*/g) ?? []).toEqual(file === 'mutations.yml' ? ['actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0'] : []);
    expect(used.match(/^permissions:\n(?: .*\n)+/m)?.[0]).toBe('permissions:\n  contents: read\n');
    expect(used.match(/permissions:/g)).toHaveLength(1);
    const uses = [...used.matchAll(/uses: (\S+)/g)].map((match) => match[1]).filter((action) => action !== './.github/workflows/mutations.yml');
    expect(uses.filter((action) => !/@[0-9a-f]{40}$/.test(action))).toEqual([]);
    expect(used.match(/persist-credentials: false/g) ?? []).toHaveLength(uses.filter((action) => action.startsWith('actions/checkout@')).length);
    expect(used.match(/package-manager-cache: false/g) ?? []).toHaveLength(uses.filter((action) => action.startsWith('actions/setup-node@')).length);
    // Values reach a command through the environment only.
    expect(used.match(/^ *(?:- )?run: .*\$\{\{/gm)).toBeNull();
  });
  test('a check/ branch starts a workflow of another name, whose one result has another name too', () => {
    const [own, listed] = ['mutations.yml', 'listed-checks.yml'].map(workflow);
    expect([own, listed].map((text) => /^name: (.*)$/m.exec(text)?.[1])).toEqual(['Mutations', 'Listed checks']);
    expect(listed).toContain("on:\n  push:\n    branches: ['check/**']\n\n");
    expect(own).not.toMatch(/^ {2}push:/m);
    expect(own).toContain("name: ${{ inputs.listed && 'result' || 'mutations' }}");
  });
  test('the workflow passes on the result of as many groups as there can be', () => {
    const used = workflow('mutations.yml');
    const all = Array.from({ length: Math.max(sources.changes.groups, sources.list.groups) }, (_, i) => 'done_' + String(i + 1));
    // Once in the Ubuntu job and once in the macOS job.
    expect([...used.matchAll(/steps\.run\.outputs\.(done_\d+)/g)].map((match) => match[1])).toEqual([...all, ...all]);
    expect([...used.matchAll(/needs\.run\.outputs\.(done_\d+)/g)].map((match) => match[1])).toEqual(all);
    expect([...used.matchAll(/needs\.macos\.outputs\.(done_\d+)/g)].map((match) => match[1])).toEqual(all);
    expect(used).toContain('MACOS: ${{ needs.macos.result }}');
    expect(used).toContain('needs: [plan, run, macos]');
  });
});

describe('every guard the branch adds has a patch that breaks it', () => {
  const migration = 'apps/api/migrations/002-rooms.sql';
  const routeSource = 'apps/api/src/rooms.ts';
  const ownerCheck = (name = 'br_room_owner') => `CREATE FUNCTION ${name}(p_room text) RETURNS boolean\n`
    + '  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp\n'
    + 'AS $$\n  SELECT EXISTS (SELECT FROM rooms r WHERE r.id = p_room AND r.owner_id = br_user())\n$$;\n';
  // A function with a company check and another check in its body.
  const otherOwner = 'CREATE FUNCTION br_room_has_other_owner(p_tenant text, p_room text) RETURNS boolean\n'
    + '  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp\n'
    + 'AS $$ SELECT p_tenant = br_tenant() AND br_user() IS NOT NULL AND EXISTS (SELECT FROM room_members o\n'
    + "  WHERE o.tenant_id = p_tenant AND o.room_id = p_room AND o.role = 'owner' AND o.user_id <> br_user()) $$;\n";
  const leavePolicy = 'CREATE POLICY room_member_leave ON room_members FOR DELETE\n  USING (tenant_id = br_tenant() AND user_id = br_user());\n';
  const routeCode = "import { Hono } from 'hono';\nimport { ApiError } from './http.ts';\n\nexport const rooms = new Hono();\n"
    + "rooms.post('/rooms/:id/leave', async (c) => {\n  const member = await findMember(c);\n  if (!member) throw new ApiError('FORBIDDEN');\n"
    + '  return c.json({ ok: true });\n});\n';
  const route = "route check \"!member\" in post '/rooms/:id/leave'";

  /** A project whose branch adds or changes `files`; `before` is on the main branch too. */
  function guarded(files, before = {}) {
    const repo = project(before);
    for (const [name, text] of Object.entries(files)) repo.write(name, text);
    repo.commit();
    return repo;
  }
  const guards = (repo) => plan(repo.root, 'main').guards;
  const missing = (what, place, breaks) => `guard without a patch: ${what} (${place}) — add test/mutations/<name>.patch that breaks ${breaks}, with # test: and # expect-red: of the test that catches it`;
  const unreadable = (what, place) => `guard this cannot read: ${what} (${place}) — `;
  const patchOf = (repo, file, from, to) => header() + change(repo, file, (text) => {
    if (!text.includes(from)) throw new Error('no such text: ' + from);
    // A function, so that a $$ in `to` stays as it is.
    return text.replace(from, () => to);
  });

  test('a new security definer function without a patch fails the plan', () => {
    const repo = guarded({ [migration]: ownerCheck() });
    expect(guards(repo)).toEqual({ failures: [missing('function br_room_owner', `${migration}:1`, 'one check in br_room_owner')], exempt: [] });
  });
  test('a new security definer function passes with a patch that breaks its body', () => {
    const repo = guarded({ [migration]: ownerCheck() });
    repo.add('room-owner-anyone.patch', patchOf(repo, migration, ' AND r.owner_id = br_user()', ''));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a company check in a new security definer function without a patch of its own fails the plan', () => {
    const repo = guarded({ [migration]: otherOwner });
    // It breaks the function, but not its company check.
    repo.add('room-own-owner-row.patch', patchOf(repo, migration, ' AND o.user_id <> br_user()', ''));
    expect(guards(repo).failures).toEqual([
      missing('company check "p_tenant = br_tenant()" in function br_room_has_other_owner', `${migration}:3`, 'this company check in br_room_has_other_owner'),
    ]);
  });
  test('a company check passes with a patch that breaks it, and its function with another', () => {
    const repo = guarded({ [migration]: otherOwner });
    repo.add('room-other-company.patch', patchOf(repo, migration, 'p_tenant = br_tenant() AND ', ''));
    repo.add('room-own-owner-row.patch', patchOf(repo, migration, ' AND o.user_id <> br_user()', ''));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('one patch counts for one guard only, also when it breaks a function and its company check', () => {
    const repo = guarded({ [migration]: otherOwner });
    repo.add('room-other-company.patch', patchOf(repo, migration, 'p_tenant = br_tenant() AND ', ''));
    expect(guards(repo).failures).toEqual([
      missing('company check "p_tenant = br_tenant()" in function br_room_has_other_owner', `${migration}:3`, 'this company check in br_room_has_other_owner'),
    ]);
  });
  test('one patch that breaks guards in two files counts for one of them', () => {
    const more = 'apps/api/migrations/003-more.sql';
    const repo = guarded({ [migration]: ownerCheck('br_room_owner'), [more]: ownerCheck('br_room_keeper') });
    repo.add('room-owner-keeper-anyone.patch', patchOf(repo, migration, ' AND r.owner_id = br_user()', '')
      + change(repo, more, (text) => text.replace(' AND r.owner_id = br_user()', '')));
    expect(guards(repo).failures).toEqual([missing('function br_room_keeper', `${more}:1`, 'one check in br_room_keeper')]);
  });
  test('a new policy without a patch fails the plan', () => {
    const repo = guarded({ [migration]: leavePolicy });
    expect(guards(repo).failures).toEqual([missing('policy room_member_leave on room_members', `${migration}:1`, 'one condition of policy room_member_leave')]);
  });
  test('a new policy passes with a patch that breaks it', () => {
    const repo = guarded({ [migration]: leavePolicy });
    repo.add('room-leave-anyone.patch', patchOf(repo, migration, ' AND user_id = br_user()', ''));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a new FORBIDDEN refusal in a route without a patch fails the plan', () => {
    const repo = guarded({ [routeSource]: routeCode });
    expect(guards(repo).failures).toEqual([missing(route, `${routeSource}:7`, 'this check (its condition or its throw)')]);
  });
  test('a new FORBIDDEN refusal in a route passes with a patch that breaks its condition', () => {
    const repo = guarded({ [routeSource]: routeCode });
    repo.add('room-leave-stranger.patch', patchOf(repo, routeSource, 'if (!member)', 'if (!member && false)'));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a patch that changes the path of a route, and not its check, does not count', () => {
    const repo = guarded({ [routeSource]: routeCode });
    repo.add('room-quit.patch', patchOf(repo, routeSource, "'/rooms/:id/leave'", "'/rooms/:id/quit'"));
    expect(guards(repo).failures).toEqual([missing(route, `${routeSource}:7`, 'this check (its condition or its throw)')]);
  });
  test('on one line with its route, a patch counts only when it changes the check or its throw', () => {
    const repo = guarded({ [routeSource]: "import { ApiError } from './http.ts';\n\nexport const rooms = new Hono();\n"
      + "rooms.post('/rooms/:id/leave', async (c) => { if (!(await findMember(c))) throw new ApiError('FORBIDDEN'); return c.json({ ok: true }); });\n" });
    repo.add('room-quit.patch', patchOf(repo, routeSource, "'/rooms/:id/leave'", "'/rooms/:id/quit'"));
    expect(guards(repo).failures).toEqual([
      missing("route check \"!(await findMember(c))\" in post '/rooms/:id/leave'", `${routeSource}:4`, 'this check (its condition or its throw)'),
    ]);
    repo.add('room-leave-not-found.patch', patchOf(repo, routeSource, "ApiError('FORBIDDEN')", "ApiError('NOT_FOUND')"));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a FORBIDDEN refusal through the module of ApiError is a guard too', () => {
    const code = routeCode.replace("import { ApiError } from './http.ts';", "import * as errors from './http.ts';").replace('new ApiError(', 'new errors.ApiError(');
    const repo = guarded({ [routeSource]: code });
    expect(guards(repo).failures).toEqual([missing(route, `${routeSource}:7`, 'this check (its condition or its throw)')]);
  });
  test('a FORBIDDEN refusal under another name of ApiError is a guard too', () => {
    const renamed = (name) => routeCode.replace("import { ApiError } from './http.ts';", name).replace('new ApiError(', 'new Refusal(');
    const repo = guarded({
      [routeSource]: renamed("import { ApiError as Refusal } from './http.ts';"),
      'apps/api/src/members.ts': renamed("import { ApiError } from './http.ts';\nconst Refusal = ApiError;"),
    });
    expect(guards(repo).failures).toEqual([
      missing(route, 'apps/api/src/members.ts:8', 'this check (its condition or its throw)'),
      missing(route, `${routeSource}:7`, 'this check (its condition or its throw)'),
    ]);
  });
  test.each([
    ['const X = errors.ApiError', "import * as errors from './http.ts';\nconst Refusal = errors.ApiError;", 8],
    ['const { ApiError: X } = errors', "import * as errors from './http.ts';\nconst { ApiError: Refusal } = errors;", 8],
    ['const { ApiError: X } = await import(...)', "const { ApiError: Refusal } = await import('./http.ts');", 7],
    ['const X = Y, with Y named further down', "const Refusal = Denied;\nimport { ApiError as Denied } from './http.ts';", 8],
    ['const { errors: { ApiError: X } } = module', "import * as http from './http.ts';\nconst { errors: { ApiError: Refusal } } = http;", 8],
    ['for (const { ApiError: X } of modules)', "import * as errors from './http.ts';\nfor (const { ApiError: Refusal } of [errors]) void Refusal;", 8],
    ['the type in let a, b: { ApiError: X } = errors', "import * as errors from './http.ts';\nlet first, second: { ApiError: Refusal } = errors;", 8],
  ])('a FORBIDDEN refusal under a name kept as %s is a guard too', (_, named, line) => {
    const code = routeCode.replace("import { ApiError } from './http.ts';", named).replace('new ApiError(', 'new Refusal(');
    const repo = guarded({ [routeSource]: code });
    expect(guards(repo).failures).toEqual([missing(route, `${routeSource}:${String(line)}`, 'this check (its condition or its throw)')]);
  });
  test('names that are given one another in a loop are followed, and the plan ends', () => {
    const code = routeCode.replace("from './http.ts';\n", "from './http.ts';\nvar Refusal = Denied;\nvar Denied = Refusal;\nvar Denied = ApiError;\n")
      .replace('new ApiError(', 'new Refusal(');
    const repo = guarded({ [routeSource]: code });
    expect(guards(repo).failures).toEqual([missing(route, `${routeSource}:10`, 'this check (its condition or its throw)')]);
  });
  const keepIt = 'keep it as const <name> = ApiError, const <name> = <module>.ApiError, const { ApiError: <name> } = <module>, or import { ApiError as <name> }'
    + ', or put "// no mutation patch: <why>" on the line above it';
  test.each([
    ['given to a name after it is declared', 'let Refusal;\nRefusal = ApiError;\n', 'ApiError kept under a name this cannot follow, in (top level)', 4, 9],
    ['taken out of an object into a property', "import * as errors from './http.ts';\nconst holder = {};\n({ ApiError: holder.Refusal } = errors);\n",
      'ApiError taken out of an object into a name this cannot follow, in (top level)', 5, 10],
    ['given out by return', 'function refusal() {\n  return ApiError;\n}\n', 'ApiError given out by return, in refusal', 4, 10],
    ['taken out of what a call gives', "const Refusal = require('./http.ts').ApiError;\n", 'ApiError taken out of a value this cannot follow, in (top level)', 3, 8],
    ['taken out of what brackets give', "const Refusal = (await import('./http.ts')).ApiError;\n", 'ApiError taken out of a value this cannot follow, in (top level)', 3, 8],
    ['taken out with ?.', 'const Refusal = errors?.ApiError;\n', 'ApiError taken out of a value this cannot follow, in (top level)', 3, 8],
    ['given to a name on the line after a value called type', 'let type, Refusal;\ntype\nRefusal = ApiError;\n',
      'ApiError kept under a name this cannot follow, in (top level)', 5, 10],
    ['given to a name after a comparison on the line after a value called type', 'let type, Denied, Refusal;\ntype\nDenied < 1, Refusal = ApiError;\n',
      'ApiError kept under a name this cannot follow, in (top level)', 5, 10],
    ['given to a name with = right behind the angle brackets of its type', 'let Refusal: Kept<string>= ApiError;\n',
      'ApiError kept under a name this cannot follow, in (top level)', 3, 8],
    ['in brackets of its own', 'const Refusal = (ApiError);\n', 'ApiError used as a value this cannot follow, in (top level)', 3, 8],
    ['in brackets after new', "export const refuse = (open) => { if (!open) throw new (ApiError)('FORBIDDEN'); };\n",
      'ApiError used as a value this cannot follow, in refuse', 3, 8],
    ['in brackets after extends', 'export class RoomRefusal extends (ApiError) {}\n', 'ApiError used as a value this cannot follow, in (top level)', 3, 8],
    ['after await', 'const Refusal = await ApiError;\n', 'ApiError used as a value this cannot follow, in (top level)', 3, 8],
    ['after a type in angle brackets', 'const Refusal = <any>ApiError;\n', 'ApiError used as a value this cannot follow, in (top level)', 3, 8],
    ['read as any', 'const Refusal = (ApiError as any);\n', 'ApiError used as a value this cannot follow, in (top level)', 3, 8],
    ['checked with satisfies', 'const Refusal = (ApiError satisfies unknown);\n', 'ApiError used as a value this cannot follow, in (top level)', 3, 8],
    ['as the type a parameter of a type of a method has when none is given', 'export class Rooms {\n  pick<E = ApiError>() {}\n}\n',
      'ApiError kept under a name this cannot follow, in (top level)', 4, 10],
    ['as the type a parameter of a type of an async arrow function has when none is given', 'export const pick = async <E = ApiError>() => {};\n',
      'ApiError kept under a name this cannot follow, in (top level)', 3, 8],
    ['in the type of a second name of one let', 'let first, second: { ApiError: typeof ApiError } = errors;\n',
      'ApiError taken out of an object into a name this cannot follow, in (top level)', 3, 8],
    ['in the type of a parameter with a default value', 'export function pick(given: { ApiError: typeof ApiError } = errors) { return given; }\n',
      'ApiError taken out of an object into a name this cannot follow, in (top level)', 3, 8],
    ['in the type of a class field with a value', 'export class Held {\n  errors: { ApiError: typeof ApiError } = errors;\n}\n',
      'ApiError taken out of an object into a name this cannot follow, in (top level)', 4, 10],
  ])('ApiError %s cannot be followed and fails the plan', (_, lines, what, line, guardLine) => {
    const repo = guarded({ [routeSource]: routeCode.replace("from './http.ts';\n", "from './http.ts';\n" + lines) });
    expect(guards(repo).failures).toEqual([
      unreadable(what, `${routeSource}:${String(line)}`) + keepIt,
      missing(route, `${routeSource}:${String(guardLine)}`, 'this check (its condition or its throw)'),
    ]);
  });
  test('a type, a comparison, a key, an export or instanceof that names ApiError is no guard', () => {
    const repo = guarded({ [routeSource]: "import { ApiError } from './http.ts';\nexport type Refusal = ApiError;\nexport const schemas = { ApiError: {} };\n"
      + 'export const isRefusal = (error, kind) => error instanceof ApiError || kind === ApiError;\nexport { ApiError };\n' });
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test.each([
    ['a type with parameters', 'export type Refusal<T> = ApiError;\n'],
    ['the type a parameter of a type has when none is given', 'export function pick<E = ApiError>(error: E) { return error; }\n'
      + 'export class Box<T, E extends Map<string, number> = ApiError> {}\nexport interface Held<E = ApiError> { error: E }\n'
      + 'export type Kept<F extends (code: string) => void, E = ApiError> = [F, E];\nexport function* each<E = ApiError>() {}\n'],
    ['the type parameters of an arrow function or a function without a name', 'export const hold = <E = ApiError>(error: E) => error;\n'
      + 'export const make = function <E = ApiError>() {};\n'],
    ['the type of a destructuring', 'const { ApiError: Refusal }: { ApiError: typeof ApiError } = errors;\n'],
    ['the type of a const', 'export const typed: { ApiError: typeof ApiError } = errors;\n'],
    ['the return type of an arrow function', 'export const pick = (): { ApiError: typeof ApiError } => errors;\n'],
    ['an object compared with ==', 'export const same = (errors) => ({ ApiError: errors.ApiError } == errors);\n'],
    ['the type of a module that is not loaded', "export type Refusal = import('./http.ts').ApiError;\n"],
    ['a comparison with !=', 'export const differs = (kind) => kind != ApiError;\n'],
    ['a comparison with <=', 'export const below = (kind) => kind <= ApiError;\n'],
    ['a comparison with >=', 'export const above = (kind) => kind >= ApiError;\n'],
    ['the argument of a call', 'register(ApiError);\nregister[0](ApiError);\nregister()(ApiError);\n'],
    ['a list of exported names', 'export { type Kept, ApiError as Refusal };\nexport { type ApiError as Denied };\n'],
  ])('ApiError in %s is no guard', (_, lines) => {
    const repo = guarded({ [routeSource]: "import { ApiError } from './http.ts';\n" + lines });
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a FORBIDDEN refusal in the source of another app or of a package is a guard too', () => {
    const repo = guarded({ 'apps/bridge/src/rooms.ts': routeCode, 'packages/rooms/src/rooms.mts': routeCode });
    expect(guards(repo).failures).toEqual([
      missing(route, 'apps/bridge/src/rooms.ts:7', 'this check (its condition or its throw)'),
      missing(route, 'packages/rooms/src/rooms.mts:7', 'this check (its condition or its throw)'),
    ]);
  });

  test('a patch of another function in the same migration does not count', () => {
    const repo = guarded({ [migration]: ownerCheck('br_room_owner') + ownerCheck('br_room_keeper') });
    repo.add('room-keeper-anyone.patch', patchOf(repo, migration, ownerCheck('br_room_keeper'), ownerCheck('br_room_keeper').replace(' AND r.owner_id = br_user()', '')));
    expect(guards(repo).failures).toEqual([missing('function br_room_owner', `${migration}:1`, 'one check in br_room_owner')]);
  });
  test('a patch that only changes comments and spaces does not count', () => {
    const repo = guarded({ [migration]: ownerCheck(), [routeSource]: routeCode });
    repo.add('room-owner-comment.patch', patchOf(repo, migration, '  SELECT EXISTS (', '  -- the owner\n    SELECT /* only */ EXISTS  ('));
    repo.add('room-leave-comment.patch', patchOf(repo, routeSource, 'if (!member)', '// a member\n  if ( !member )'));
    expect(guards(repo).failures).toEqual([
      missing('function br_room_owner', `${migration}:1`, 'one check in br_room_owner'),
      missing(route, `${routeSource}:7`, 'this check (its condition or its throw)'),
    ]);
  });
  test('a patch written for the old name of a renamed function does not count', () => {
    const repo = guarded({ [migration]: ownerCheck('br_room_owner') });
    repo.add('room-owner-anyone.patch', patchOf(repo, migration, ' AND r.owner_id = br_user()', ''));
    repo.write(migration, ownerCheck('br_room_holder'));
    repo.commit();
    expect(guards(repo).failures).toEqual([missing('function br_room_holder', `${migration}:1`, 'one check in br_room_holder')]);
  });
  test('a patch that takes the whole function out does not count', () => {
    const repo = guarded({ [migration]: ownerCheck() + '-- The end.\n' });
    // Its test would turn red because the function is missing, not because a check in it is gone.
    repo.add('room-owner-gone.patch', patchOf(repo, migration, ownerCheck(), ''));
    expect(guards(repo).failures).toEqual([missing('function br_room_owner', `${migration}:1`, 'one check in br_room_owner')]);
  });
  test('two new functions in one migration need a patch each', () => {
    const repo = guarded({ [migration]: ownerCheck('br_room_owner') + ownerCheck('br_room_keeper') });
    repo.add('room-owner-anyone.patch', patchOf(repo, migration, ' AND r.owner_id = br_user()', ''));
    expect(guards(repo).failures).toEqual([missing('function br_room_keeper', `${migration}:6`, 'one check in br_room_keeper')]);
  });
  const seen = 'CREATE FUNCTION br_room_seen(p_tenant text, p_room text) RETURNS boolean\n'
    + '  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp\n'
    + 'AS $$ SELECT p_tenant = br_tenant()\n  AND EXISTS (SELECT FROM rooms r WHERE r.id = p_room AND p_tenant = br_tenant()) $$;\n';
  const second = missing('company check "p_tenant = br_tenant()" in function br_room_seen', `${migration}:4`, 'this company check in br_room_seen');
  test('the same company check twice in one function needs a patch for each', () => {
    const repo = guarded({ [migration]: seen });
    repo.add('room-seen-body.patch', patchOf(repo, migration, 'WHERE r.id = p_room AND', 'WHERE true AND'));
    repo.add('room-seen-first.patch', patchOf(repo, migration, 'SELECT p_tenant = br_tenant()\n', 'SELECT true\n'));
    expect(guards(repo).failures).toEqual([second]);
    repo.add('room-seen-second.patch', patchOf(repo, migration, 'r.id = p_room AND p_tenant = br_tenant()', 'r.id = p_room'));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('two patches that break one company check do not count for another that reads the same', () => {
    const repo = guarded({ [migration]: seen });
    repo.add('room-seen-body.patch', patchOf(repo, migration, 'WHERE r.id = p_room AND', 'WHERE true AND'));
    repo.add('room-seen-first.patch', patchOf(repo, migration, 'SELECT p_tenant = br_tenant()\n', 'SELECT true\n'));
    repo.add('room-seen-first-other.patch', patchOf(repo, migration, 'SELECT p_tenant = br_tenant()\n', 'SELECT p_tenant <> br_tenant()\n'));
    expect(guards(repo).failures).toEqual([second]);
  });
  test('a patch that takes out two company checks that read the same counts for one of them', () => {
    const repo = guarded({ [migration]: seen });
    repo.add('room-seen-body.patch', patchOf(repo, migration, 'WHERE r.id = p_room AND', 'WHERE true AND'));
    repo.add('room-seen-both.patch', patchOf(repo, migration,
      'SELECT p_tenant = br_tenant()\n  AND EXISTS (SELECT FROM rooms r WHERE r.id = p_room AND p_tenant = br_tenant())',
      'SELECT EXISTS (SELECT FROM rooms r WHERE r.id = p_room)'));
    expect(guards(repo).failures).toEqual([second]);
  });

  /** A security definer function whose body has `check` and, on the next line, a row filter. */
  const checked = (check) => 'CREATE FUNCTION br_room_in(p_tenant text, p_room text) RETURNS boolean\n'
    + '  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp\n'
    + `AS $$ SELECT ${check}\n  AND EXISTS (SELECT FROM rooms r WHERE r.id = p_room) $$;\n`;
  const unpatched = (check) => [
    missing('function br_room_in', `${migration}:1`, 'one check in br_room_in'),
    missing(`company check ${JSON.stringify(check)} in function br_room_in`, `${migration}:3`, 'this company check in br_room_in'),
  ];
  test.each([
    ['p_tenant IS NOT DISTINCT FROM br_tenant()', 'p_tenant IS DISTINCT FROM br_tenant()'],
    ['br_tenant() IS NOT NULL', 'br_tenant() IS NULL'],
    ['br_tenant() IS NOT DISTINCT FROM p_tenant', 'br_tenant() IS DISTINCT FROM p_tenant'],
    ['br_tenant() IS DISTINCT FROM p_tenant', 'br_tenant() IS NOT DISTINCT FROM p_tenant'],
  ])('the company check %s is a guard of its own, and a patch that reverses it breaks it', (check, turned) => {
    const repo = guarded({ [migration]: checked(check) });
    expect(guards(repo).failures).toEqual(unpatched(check));
    repo.add('room-in-anyone.patch', patchOf(repo, migration, 'WHERE r.id = p_room', 'WHERE true'));
    repo.add('room-in-turned.patch', patchOf(repo, migration, check, turned));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a company check that calls br_tenant through its schema is a guard of its own', () => {
    const repo = guarded({ [migration]: checked('p_tenant = public.br_tenant()') });
    expect(guards(repo).failures).toEqual(unpatched('p_tenant = public.br_tenant()'));
    repo.add('room-in-anyone.patch', patchOf(repo, migration, 'WHERE r.id = p_room', 'WHERE true'));
    repo.add('room-in-turned.patch', patchOf(repo, migration, 'p_tenant = public', 'p_tenant <> public'));
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a company check that calls br_tenant by a quoted name is a guard of its own', () => {
    const repo = guarded({ [migration]: checked('p_tenant = "br_tenant"()') });
    expect(guards(repo).failures).toEqual(unpatched('p_tenant = "br_tenant"()'));
  });
  test('a security definer procedure is a guard, and so is each company check in it', () => {
    const close = 'CREATE PROCEDURE br_room_close(p_room text)\n  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp\n'
      + 'AS $$ UPDATE rooms SET closed = true WHERE id = p_room AND tenant_id = br_tenant() $$;\n';
    const repo = guarded({ [migration]: close });
    expect(guards(repo).failures).toEqual([
      missing('function br_room_close', `${migration}:1`, 'one check in br_room_close'),
      missing('company check "tenant_id = br_tenant()" in function br_room_close', `${migration}:3`, 'this company check in br_room_close'),
    ]);
  });
  test('ALTER POLICY is a guard, and ALTER POLICY ... RENAME is not', () => {
    const repo = guarded({ [migration]: 'ALTER POLICY room_member_leave ON room_members USING (tenant_id = br_tenant());\n'
      + 'ALTER POLICY room_member_leave ON room_members RENAME TO room_member_quit;\n' });
    expect(guards(repo).failures).toEqual([missing('policy room_member_leave on room_members', `${migration}:1`, 'one condition of policy room_member_leave')]);
  });

  test('a policy made by dynamic SQL cannot be read and fails the plan', () => {
    const repo = guarded({ [migration]: "DO $$\nBEGIN\n  EXECUTE format('CREATE POLICY %I ON rooms USING (tenant_id = br_tenant())', 'rooms_read');\nEND $$;\n" });
    expect(guards(repo).failures).toEqual([unreadable('a statement that makes a security definer function or a policy in a way this cannot read', `${migration}:1`)
      + 'write it as a plain CREATE FUNCTION or CREATE POLICY statement, or put "-- no mutation patch: <why>" on the line above it']);
  });
  test('a security definer function without a $$ body cannot be read and fails the plan', () => {
    const repo = guarded({ [migration]: ownerCheck().replace('AS $$\n', "AS '\n").replace('\n$$;', "\n';") });
    expect(guards(repo).failures).toEqual([unreadable('function br_room_owner, which has no $$ body', `${migration}:1`)
      + 'write its body as AS $$ ... $$, or put "-- no mutation patch: <why>" on the line above it']);
  });
  test.each([
    ['whose code is not a plain text', "if (!member) throw new ApiError(member === null ? 'NOT_FOUND' : 'FORBIDDEN');", 'an ApiError whose code is not a plain text'],
    ['that is not thrown', "if (!member) return Promise.reject(new ApiError('FORBIDDEN'));", 'a FORBIDDEN refusal that is not directly under an if'],
    ['under a loop', "while (!member) throw new ApiError('FORBIDDEN');", 'a FORBIDDEN refusal that is not directly under an if'],
  ])('a refusal %s cannot be read and fails the plan', (_, line, what) => {
    const repo = guarded({ [routeSource]: routeCode.replace("if (!member) throw new ApiError('FORBIDDEN');", line) });
    expect(guards(repo).failures).toEqual([unreadable(`${what}, in post '/rooms/:id/leave'`, `${routeSource}:7`)
      + "write each refusal as if (<condition>) throw new ApiError('FORBIDDEN', ...), or put \"// no mutation patch: <why>\" on the line above it"]);
  });
  test('a FORBIDDEN refusal thrown in the block of an if is a guard too', () => {
    const repo = guarded({ [routeSource]: routeCode.replace("  if (!member) throw new ApiError('FORBIDDEN');", "  if (!member) {\n    log(c);\n    throw new ApiError('FORBIDDEN');\n  }") });
    expect(guards(repo).failures).toEqual([missing(route, `${routeSource}:7`, 'this check (its condition or its throw)')]);
  });
  test('a source file that cannot be read at all fails the plan', () => {
    const repo = guarded({ [routeSource]: routeCode + "const note = 'no end;\n" });
    expect(guards(repo)).toEqual({ failures: [unreadable(`${routeSource}, which this cannot read (a string does not end)`, routeSource)
      + 'write it so that it can be read'], exempt: [] });
  });
  test('a source file that does not name ApiError is not read', () => {
    const repo = guarded({ [routeSource]: "export const note = 'no end;\n" });
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('a patch that leaves the file unreadable does not count', () => {
    const repo = guarded({ [routeSource]: routeCode });
    repo.add('room-leave-open-comment.patch', patchOf(repo, routeSource, 'if (!member)', 'if (!member /* no end)'));
    expect(guards(repo).failures).toEqual([missing(route, `${routeSource}:7`, 'this check (its condition or its throw)')]);
  });
  test('a method of ApiError, or a class that extends it, cannot be read and fails the plan', () => {
    const repo = guarded({ [routeSource]: routeCode.replace("new ApiError('FORBIDDEN')", 'ApiError.forbidden()') + 'export class RoomRefusal extends ApiError {}\n' });
    expect(guards(repo).failures).toEqual([
      unreadable("an ApiError made by ApiError.forbidden(), in post '/rooms/:id/leave'", `${routeSource}:7`)
        + "write each refusal as if (<condition>) throw new ApiError('FORBIDDEN', ...), or put \"// no mutation patch: <why>\" on the line above it",
      unreadable('a class that extends ApiError, in (top level)', `${routeSource}:10`) + 'throw ApiError itself, or put "// no mutation patch: <why>" on the line above it',
    ]);
  });

  test('an exemption the branch writes right above a guard lets it pass, and the plan keeps it', () => {
    const repo = guarded({
      [migration]: '-- Rooms.\n-- no mutation patch: the room tests call it directly\n' + ownerCheck(),
      [routeSource]: routeCode.replace('  if (!member)', '  // no mutation patch: the sign-in refuses first\n  if (!member)'),
    });
    expect(guards(repo)).toEqual({ failures: [], exempt: [
      `function br_room_owner (${migration}:3): the room tests call it directly`,
      `${route} (${routeSource}:8): the sign-in refuses first`,
    ] });
  });
  test('an exemption right above a company check lets that check pass', () => {
    const repo = guarded({ [migration]: 'CREATE FUNCTION br_room_in(p_tenant text, p_room text) RETURNS boolean\n'
      + '  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp\n'
      + 'AS $$ SELECT EXISTS (SELECT FROM rooms r WHERE r.id = p_room)\n'
      + '  -- no mutation patch: the company tests call it for each tenant\n  AND p_tenant = br_tenant() $$;\n' });
    repo.add('room-in-anyone.patch', patchOf(repo, migration, 'WHERE r.id = p_room', 'WHERE true'));
    expect(guards(repo)).toEqual({ failures: [], exempt: [
      `company check "p_tenant = br_tenant()" in function br_room_in (${migration}:5): the company tests call it for each tenant`,
    ] });
  });
  test('an exemption whose reason has fewer than 10 letters or digits fails the plan', () => {
    for (const reason of ['', '... -- !!', 'not needed']) {
      const repo = guarded({ [migration]: `-- no mutation patch: ${reason}\n` + ownerCheck() });
      expect(guards(repo)).toEqual({ failures: [`exemption too short to say why: function br_room_owner (${migration}:2) — write after "-- no mutation patch:" why`
        + ' no patch can break this guard, in at least 10 letters or digits'], exempt: [] });
    }
  });
  test('an exemption from the main branch, or one that is not right above the guard, does not count', () => {
    const old = '-- no mutation patch: an old reason\n';
    const repo = guarded({ [migration]: old + ownerCheck(), 'apps/api/migrations/003-more.sql': '-- no mutation patch: a reason\n\n' + leavePolicy }, { [migration]: old });
    expect(guards(repo)).toEqual({ failures: [
      missing('function br_room_owner', `${migration}:2`, 'one check in br_room_owner'),
      missing('policy room_member_leave on room_members', 'apps/api/migrations/003-more.sql:3', 'one condition of policy room_member_leave'),
    ], exempt: [] });
  });
  test('guards already on the main branch need no patch, also when they move to another file', () => {
    const old = 'apps/api/migrations/001-rooms.sql';
    const repo = project({ [old]: ownerCheck() + leavePolicy, [routeSource]: routeCode });
    repo.git('rm', '-q', old);
    repo.write(migration, leavePolicy + '\n' + ownerCheck());
    repo.write(routeSource, routeCode + '// more\n');
    repo.commit();
    expect(guards(repo)).toEqual({ failures: [], exempt: [] });
  });
  test('of two refusals that read the same, the one on lines the branch adds is the new one', () => {
    // The new one is above the one from the main branch, and only the new one has an exemption.
    const repo = guarded({ [routeSource]: routeCode.replace('  if (!member) throw',
      "  // no mutation patch: the sign-in refuses first\n  if (!member) throw new ApiError('FORBIDDEN', 'twice');\n  if (!member) throw") }, { [routeSource]: routeCode });
    expect(guards(repo)).toEqual({ failures: [], exempt: [`${route} (${routeSource}:8): the sign-in refuses first`] });
  });
  test('a rewrite with CREATE OR REPLACE of a function from the main branch needs a patch', () => {
    const repo = guarded({ [migration]: ownerCheck().replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION') }, { 'apps/api/migrations/001-rooms.sql': ownerCheck() });
    expect(guards(repo).failures).toEqual([missing('function br_room_owner', `${migration}:1`, 'one check in br_room_owner')]);
  });
  test('the plan prints each exemption and each guard without a patch, and fails', () => {
    const repo = guarded({ [migration]: '-- no mutation patch: the room tests call it directly\n' + ownerCheck(), [routeSource]: routeCode });
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env: { ...env, GITHUB_STEP_SUMMARY: undefined } });
    expect([result.status, result.stdout]).toEqual([1, `EXEMPT function br_room_owner (${migration}:2): the room tests call it directly\n`
      + `FAIL ${missing(route, `${routeSource}:7`, 'this check (its condition or its throw)')}\n`]);
  });
  test('in CI the plan also writes each exemption to the summary of the job, as plain text', () => {
    const repo = guarded({ [migration]: '-- no mutation patch: the room tests call it **directly**\n' + ownerCheck() });
    const summary = path.join(repo.root, 'summary.md');
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env: { ...env, GITHUB_STEP_SUMMARY: summary } });
    expect(result.status).toBe(0);
    expect(readFileSync(summary, 'utf8')).toBe('### Guards exempted from a mutation patch\n\n'
      + `    function br_room_owner (${migration}:2): the room tests call it **directly**\n\n`);
  });
  test('the guard workflow runs only the plan, on every pull request', () => {
    const used = readFileSync(path.join(repository, '.github/workflows/guard-patches.yml'), 'utf8').replace(/^\s*#.*$/gm, '');
    expect(used).toContain('on:\n  pull_request:\n\n');
    expect(used).not.toContain('paths');
    expect([...used.matchAll(/run: (.*)/g)].map((match) => match[1])).toEqual(['node scripts/mutation-check.mjs plan --base HEAD^1 --from changes']);
  });
});
