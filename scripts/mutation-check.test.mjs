import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, test } from 'vitest';
import { declaredTests, findTest, kindOf, mustFail, parseHeader, partOf, plan, readPart, readSwift, runItems, runOnce, sources, split, summarize } from './mutation-check.mjs';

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
  describe('a patch that main already has', () => {
    const other = 'packages/demo/src/other.mjs';
    const changes = `diff --git a/${other} b/${other}\n--- a/${other}\n+++ b/${other}\n@@ -1 +1 @@\n-export const other = 1;\n+export const other = 2;\n`;
    test.each(['changes', 'list'])('keeps a file this branch leaves alone when only its header changes (--from %s)', (from) => {
      const repo = project({ 'test/mutations/known.patch': header() + changes });
      repo.add('known.patch', header(guardTest, 'the label is right') + changes);
      if (from === 'list') list(repo, 'test/mutations/known.patch\n');
      const { items, problems } = plan(repo.root, 'main', from);
      expect(problems).toEqual([]);
      expect(items.map(({ name, expect: names, files, kept }) => [name, names, files, kept])).toEqual([['test/mutations/known.patch', ['the label is right'], [other], true]]);
    });
    test('says so in the plan, and not for a patch of a file this branch changes', () => {
      const repo = project({ 'test/mutations/known.patch': header() + changes });
      repo.add('known.patch', header(guardTest, 'the label is right') + changes);
      repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
      expect(plan(repo.root, 'main', 'changes').items.find(({ name }) => name === 'test/mutations/a.patch')).not.toHaveProperty('kept');
      const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('  test/mutations/known.patch -> packages/demo/src/guard.test.mjs\n'
        + '    header-only: test/mutations/known.patch may change files this branch leaves alone, because main has the same changes\n');
      expect(result.stdout.match(/header-only/g)).toHaveLength(1);
    });
    test.each([
      ['what the patch does', changes.replace('= 2', '= 3')],
      ['only white space at the end of a line', changes.replace('= 2;\n', '= 2; \n')],
    ])('refuses the file again when the branch also changes %s', (_, changed) => {
      const repo = project({ 'test/mutations/known.patch': header() + changes });
      repo.add('known.patch', header(guardTest, 'the label is right') + changed);
      expect(why(repo)).toContain(`only change files this branch changes, not "${other}"`);
    });
    test('refuses the file when the branch lists the patch but leaves it alone', () => {
      const repo = project({ 'test/mutations/known.patch': header() + changes });
      list(repo, 'test/mutations/known.patch\n');
      expect(why(repo, 'list')).toContain(`only change files this branch changes, not "${other}"`);
    });
    test('refuses the file again when the branch also changes the test file of the patch', () => {
      const repo = project({ 'test/mutations/known.patch': header() + changes, [apiTest]: "import { test } from 'node:test';\nvoid test('outer', () => {});\n" });
      repo.add('known.patch', header(apiTest, 'outer') + changes);
      expect(why(repo)).toContain(`only change files this branch changes, not "${other}"`);
    });
    test('refuses it as a new patch under another name', () => {
      const repo = project({ 'test/mutations/known.patch': header() + changes });
      repo.add('copy.patch', header() + changes);
      expect(why(repo)).toContain(`only change files this branch changes, not "${other}"`);
    });
    test('refuses it when the branch renames it', () => {
      const repo = project({ 'test/mutations/known.patch': header() + changes });
      repo.git('mv', 'test/mutations/known.patch', 'test/mutations/renamed.patch');
      repo.commit();
      expect(why(repo)).toContain(`only change files this branch changes, not "${other}"`);
    });
  });
  describe('a patch of main with other lines', () => {
    const other = 'packages/demo/src/other.mjs';
    const third = 'packages/demo/src/third.mjs';
    const notProduct = 'scripts/third.mjs';
    // The branch changes guardTest, so these patches name another test file.
    const [stillTest, nextTest] = ['still', 'next'].map((name) => `packages/demo/src/${name}.test.mjs`);
    const known = 'test/mutations/known.patch';
    const files = {
      [third]: 'export const third = 1;\n',
      [notProduct]: 'export const third = 1;\n',
      [stillTest]: "import { expect, test } from 'vitest';\nimport { other } from './other.mjs';\n"
        + "test('other is one', () => { expect(other).toBe(1); });\ntest('other is small', () => { expect(other).toBeLessThan(5); });\n",
      [nextTest]: "import { test } from 'vitest';\ntest('other is one', () => {});\n",
    };
    const head = header(stillTest, 'other is one');
    /** A patch that puts `value` in for the 1 of other.mjs or third.mjs. */
    const puts = (value, file = other) => {
      const name = path.basename(file, '.mjs');
      return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-export const ${name} = 1;\n+export const ${name} = ${value};\n`;
    };
    /** main has known.patch as `was`, and the branch makes it `now`. */
    const rewrite = ({ was = head + puts(9), now = head + puts(2) } = {}) => {
      const repo = project({ ...files, [known]: was });
      repo.add('known.patch', now);
      return repo;
    };

    test.each(['changes', 'list'])('is taken, and is one of the patches to run (--from %s)', (from) => {
      const repo = rewrite();
      if (from === 'list') list(repo, known + '\n');
      const { items, problems } = plan(repo.root, 'main', from);
      expect(problems).toEqual([]);
      expect(items.map(({ name, test: file, expect: names, files: changed, kept, rewritten, moved }) => [name, file, names, changed, kept, rewritten, moved]))
        .toEqual([[known, stillTest, ['other is one'], [other], undefined, true, undefined]]);
    });
    test('may keep two files', () => {
      const { items, problems } = plan(rewrite({ was: head + puts(9) + puts(9, third), now: head + puts(2, third) + puts(2) }).root, 'main', 'changes');
      expect(problems).toEqual([]);
      expect(items.map(({ files: changed, rewritten }) => [changed, rewritten])).toEqual([[[other, third], true]]);
    });
    test('is named in the plan, and a patch of a file this branch changes is not', () => {
      const repo = rewrite();
      repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
      const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: repo.root, encoding: 'utf8', env });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`  ${known} -> ${stillTest}\n    rewritten: ${known} has other lines than on main, for the same files and the same tests\n`);
      expect(result.stdout.match(/rewritten:/g)).toHaveLength(1);
      expect(result.stdout).toContain('\n2 checks\n');
    });
    test('runs with its new lines, and must turn its test red', { timeout: slow }, async () => {
      const red = await run(rewrite(), { from: 'changes' });
      expect(red.log).toContain(`ok   ${known}\n  red: "other is one"`);
      expect(red.done).toBe(1);
      // main's lines turn the test red, and the new ones do not.
      const green = await run(rewrite({ now: head + puts('1 + 0') }), { from: 'changes' });
      expect(green.log).toContain(`FAIL ${known}`);
      expect(green.done).toBe(0);
    });

    const either = 'It may not have other lines than on main either: ';
    const lines = either + 'its "# test:" and "# expect-red:" lines must stay the same';
    const elsewhere = 'On main it changes other files, or does not apply. It does not follow a function to its last version either: ';
    test.each([
      ['another test file', { now: header(nextTest, 'other is one') + puts(2) }, other, lines],
      ['another test', { now: header(stillTest, 'other is small') + puts(2) }, other, lines],
      ['one test more', { now: header(stillTest, 'other is one', 'other is small') + puts(2) }, other, lines],
      ['one test less', { was: header(stillTest, 'other is one', 'other is small') + puts(9) }, other, lines],
      ['its tests in another order', { was: header(stillTest, 'other is one', 'other is small') + puts(9), now: header(stillTest, 'other is small', 'other is one') + puts(2) }, other, lines],
      ['another file', { now: head + puts(2, third) }, third, elsewhere],
      ['one file more', { now: head + puts(2) + puts(2, third) }, other, elsewhere],
      ['one file less', { was: head + puts(9) + puts(9, third) }, other, elsewhere],
    ])('is refused with %s', (_, options, file, reason) => {
      const reasons = why(rewrite(options));
      expect(reasons).toContain(`only change files this branch changes, not "${file}"`);
      expect(reasons).toContain(reason);
    });
    test.each([
      ['a file more that this branch changes', (repo) => head + puts(2) + change(repo, guard, without(noGuard)), elsewhere],
      ['a change to its test file', (repo) => { appendFileSync(path.join(repo.root, stillTest), '\n'); return head + puts(2); }, either + 'this branch also changes its test file'],
    ])('is refused with %s', (_, make, reason) => {
      const repo = project({ ...files, [known]: head + puts(9) });
      repo.add('known.patch', make(repo));
      const reasons = why(repo);
      expect(reasons).toContain(`only change files this branch changes, not "${other}"`);
      expect(reasons).toContain(reason);
    });
    test('is refused under another name, also when the old one goes', () => {
      const copied = project({ ...files, [known]: head + puts(9) });
      copied.add('copy.patch', head + puts(2));
      const renamed = project({ ...files, [known]: head + puts(9) });
      renamed.git('mv', known, 'test/mutations/copy.patch');
      renamed.add('copy.patch', head + puts(2));
      for (const repo of [copied, renamed]) expect(why(repo)).toBe(`it may only change files this branch changes, not "${other}"`);
    });
    test('is refused when it does not apply on main', () => {
      expect(why(rewrite({ was: head + puts(9).replace('= 1;', '= 7;') }))).toContain(`only change files this branch changes, not "${other}". ${elsewhere}`);
    });
    test('may still not change a file that is not product code', () => {
      expect(why(rewrite({ was: head + puts(9, notProduct), now: head + puts(2, notProduct) }))).toBe(`it may only change product code, not "${notProduct}"`);
    });
  });
  describe('a patch that follows a function to a later migration', () => {
    const migration = (name) => `apps/api/migrations/${name}.sql`;
    const [first, second, third, later] = ['001-first', '002-second', '003-third', '004-later'].map(migration);
    // The branch changes guardTest, so these patches name another test file.
    const [leaveTest, otherTest] = ['leave', 'other'].map((name) => `packages/demo/src/${name}.test.mjs`);
    const leaving = (...names) => header(leaveTest, ...names);
    const seats = '  DELETE FROM seats WHERE id = member;';
    const drafts = '  DELETE FROM drafts WHERE author = member;';
    const gone = '  DELETE FROM notes WHERE author = member;';
    const put = '  DELETE FROM notes WHERE false;';
    const makes = (name, ...lines) => [`CREATE OR REPLACE FUNCTION ${name}(member text) RETURNS void LANGUAGE plpgsql`, 'SECURITY DEFINER', 'AS $$', 'BEGIN', ...lines, 'END $$;', ''].join('\n');
    const plainly = (text) => text.replace(' OR REPLACE', '');
    const files = {
      [first]: plainly(makes('br_leave', seats)),
      [second]: makes('br_leave', seats, gone),
      [third]: '-- Also clears the drafts.\n' + makes('br_leave', seats, drafts, gone),
      [leaveTest]: "import { test } from 'vitest';\ntest('a guest is refused', () => {});\ntest('an admin is let in', () => {});\n",
      [otherTest]: "import { test } from 'vitest';\ntest('a guest is refused', () => {});\n",
    };
    /** A patch that takes the lines `out` out of a file where they stand for the nth time, and puts `into` in. */
    const patchOf = (file, text, { out = [gone], into = [put], nth = 0, below = 1 }) => {
      const lines = text.split('\n');
      const at = lines.flatMap((line, i) => (out.every((one, n) => one === lines[i + n]) ? [i] : []))[nth];
      const kept = (from, to) => lines.slice(from, to).map((line) => ` ${line}\n`).join('');
      const lined = [...out.map((line) => `-${line}\n`), ...into.map((line) => `+${line}\n`)].join('');
      return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -${at},${out.length + 1 + below} +${at},${into.length + 1 + below} @@\n`
        + kept(at - 1, at) + lined + kept(at + out.length, at + out.length + below);
    };
    /** main has a patch of the second migration, and the branch points it at the third. `was` and `now` change the two. */
    const follow = ({ more = {}, was = {}, now = {}, head = leaving(), nowHead = head } = {}) => {
      const all = { ...files, ...more };
      const make = ({ file, edit = (text) => text, ...options }) => edit(patchOf(file, all[file], options), all);
      const repo = project({ ...all, 'test/mutations/known.patch': head + make({ file: second, ...was }) });
      repo.add('known.patch', nowHead + make({ file: third, ...now }));
      return repo;
    };

    test.each(['changes', 'list'])('may move to the last version of the function (--from %s)', (from) => {
      const repo = follow();
      if (from === 'list') list(repo, 'test/mutations/known.patch\n');
      const { items, problems } = plan(repo.root, 'main', from);
      expect(problems).toEqual([]);
      expect(items.map(({ name, files: changed, kept, moved }) => [name, changed, kept, moved])).toEqual([['test/mutations/known.patch', [third], undefined, 'br_leave']]);
    });
    test('says so in the plan', () => {
      const result = spawnSync(process.execPath, [script, 'plan', '--base', 'main', '--from', 'changes'], { cwd: follow().root, encoding: 'utf8', env });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('  test/mutations/known.patch -> packages/demo/src/leave.test.mjs\n'
        + '    moved: test/mutations/known.patch makes the same change as on main, in the last version of br_leave\n');
    });
    test.each([
      ['a later migration only names it', { more: { [later]: "-- DROP FUNCTION br_leave(text);\n/* CREATE FUNCTION br_leave() */\nGRANT EXECUTE ON FUNCTION br_leave(text) TO app;\nSELECT br_leave('a');\n" + makes('br_other', "  PERFORM br_leave('b');") } }],
      ['another function after it has the same line', { more: { [third]: makes('br_leave', gone) + makes('br_other', gone) } }],
      ['a migration with a higher number runs before it', { more: { [migration('0021-between')]: makes('br_leave', seats) } }],
      ['it was dropped and made again before that', { more: { [migration('0021-between')]: 'DROP FUNCTION br_leave(text);\n' + plainly(makes('br_leave', seats)) } }],
    ])('may also move when %s', (_, options) => {
      const { items, problems } = plan(follow(options).root, 'main', 'changes');
      expect(problems).toEqual([]);
      expect(items.map(({ moved }) => moved)).toEqual(['br_leave']);
    });

    const renumber = (by) => (patch) => patch.replace(/^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/m, (_, a, b, c, d) => `@@ -${Number(a) + by},${b} +${Number(c) + by},${d} @@`);
    const onlyPuts = (patch) => patch.replace(`\n-${gone}\n`, `\n ${gone}\n`).replace(/ \+(\d+),3 @@/, ' +$1,4 @@');
    const elsewhere = 'packages/demo/src/leave.sql';
    const inside = migration('old/003-third');
    const vote = '  DELETE FROM votes WHERE author = member;';
    const inOther = makes('br_other', drafts, gone);
    const claim = 'CREATE OR REPLACE FUNCTION br_leave(member text) RETURNS void AS $$';
    const renamed = 'it changed br_leave, and now changes br_other';
    test.each([
      // The header.
      ['with another test file', { nowHead: header(otherTest) }, 'lines must stay the same'],
      ['with another test', { nowHead: leaving('an admin is let in') }, 'lines must stay the same'],
      ['with one test less', { head: leaving('a guest is refused', 'an admin is let in'), nowHead: leaving() }, 'lines must stay the same'],
      ['with one test more', { nowHead: leaving('a guest is refused', 'an admin is let in') }, 'lines must stay the same'],
      ['when the branch also changes the test file', { head: header(guardTest) }, 'this branch also changes its test file'],
      // The changed lines.
      ['with another line put in', { now: { into: ['  DELETE FROM notes WHERE true;'] } }, 'takes out and puts in must stay the same'],
      ['with another line taken out', { now: { out: [drafts] } }, 'takes out and puts in must stay the same'],
      ['with one more line taken out', { now: { out: [drafts, gone] } }, 'takes out and puts in must stay the same'],
      ['with one more line put in', { now: { into: [put, '  PERFORM 1;'] } }, 'takes out and puts in must stay the same'],
      ['with the same lines in another order', { was: { into: [put, '  PERFORM 1;'] }, now: { into: ['  PERFORM 1;', put] } }, 'takes out and puts in must stay the same'],
      ['with a space at the end of a line', { now: { into: [put + ' '] } }, 'takes out and puts in must stay the same'],
      // The files and places.
      ['to a file that is no migration', { more: { [elsewhere]: makes('br_leave', gone) }, now: { file: elsewhere } }, 'must each change one place'],
      ['from a file that is no migration', { more: { [elsewhere]: makes('br_leave', gone) }, was: { file: elsewhere } }, 'must each change one place'],
      ['to a folder inside the migrations', { more: { [inside]: makes('br_leave', gone) }, now: { file: inside } }, 'must each change one place'],
      ['with a second place in the file', { more: { [third]: makes('br_leave', gone) + makes('br_other', vote) }, now: { edit: (patch, all) => patch + patchOf(third, all[third], { out: [vote] }).replace(/^[^]*?(?=@@ )/, '') } }, 'must each change one place'],
      ['with a second file', { now: { edit: (patch, all) => patch + patchOf(second, all[second], {}) } }, 'must each change one place'],
      ['with a line that git skips', { now: { edit: (patch) => `${patch}-${seats}\n` } }, 'must each change one place'],
      // The function around the place.
      ['to a function when only a comment has the name', { more: { [third]: `-- ${claim}\n${inOther}` } }, renamed],
      ['to a function when only a long comment has the name', { more: { [third]: `/* /* */ ${claim} */\n${inOther}` } }, renamed],
      ['to a function when only a text has the name', { more: { [third]: `COMMENT ON TABLE notes IS 'it''s ${claim}';\n${inOther}` } }, renamed],
      ['to a function when only the heading of the place has the name', { more: { [third]: inOther }, now: { edit: (patch) => patch.replace(/^(@@ .* @@)$/m, `$1 ${claim.replaceAll('$', '$$$$')}`) } }, renamed],
      ['to another function in the same file', { more: { [third]: makes('br_leave', gone) + inOther }, now: { nth: 1 } }, renamed],
      ['to a line above the body', { was: { out: ['SECURITY DEFINER'], into: ['SECURITY INVOKER'] }, now: { out: ['SECURITY DEFINER'], into: ['SECURITY INVOKER'] } }, 'must change the body of one CREATE OR REPLACE FUNCTION in "' + second],
      ['to a line outside any function', { more: { [third]: `BEGIN;\n${gone}\nCOMMIT;\n` } }, 'must change the body of one CREATE OR REPLACE FUNCTION in "' + third],
      ['to a function made without OR REPLACE', { more: { [third]: plainly(makes('br_leave', gone)) } }, 'must change the body of one CREATE OR REPLACE FUNCTION in "' + third],
      ['from a function made without OR REPLACE', { more: { [second]: plainly(makes('br_leave', gone)) } }, 'must change the body of one CREATE OR REPLACE FUNCTION in "' + second],
      ['to a line the function has twice', { more: { [third]: makes('br_leave', gone, drafts, gone) } }, `must be in br_leave in "${third}" exactly once`],
      ['when it only puts lines in', { was: { edit: onlyPuts }, now: { edit: onlyPuts } }, `must be in br_leave in "${second}" exactly once`],
      ['with a wrong line number', { now: { edit: renumber(1) } }, `its lines are not in "${third}" at the line it gives`],
      ['when git finds the lines at the end of the file instead', { more: { [third]: `${makes('br_leave', drafts, gone)}${drafts}\n${gone}\n` }, now: { below: 0 } }, 'git applies it at another place'],
    ])('may not move %s', (_, options, reason) => {
      const reasons = why(follow(options));
      expect(reasons).toContain('only change files this branch changes, not "');
      expect(reasons).toContain('It does not follow a function to its last version either: ');
      expect(reasons).toContain(reason);
    });

    const last = `the last version of br_leave is in "${later}"`;
    const changed = `"${later}" alters or drops br_leave after its last version`;
    const another = `"${later}" has another kind of br_leave, or one with other arguments`;
    const unclear = `"${later}" has a statement this cannot judge`;
    test.each([
      ['replaces it', makes('br_leave', gone), last],
      ['replaces it, in other letters', makes('br_leave', gone).replace('CREATE OR REPLACE FUNCTION br_leave', 'create or replace function BR_Leave'), last],
      ['drops it and makes it again', 'DROP FUNCTION br_leave(text);\n' + plainly(makes('br_leave', gone)), last],
      ['drops it', 'DROP FUNCTION IF EXISTS br_other(text), br_leave(text);\n', changed],
      ['drops what it needs', 'DROP TYPE note CASCADE;\n', changed],
      ['alters it', 'ALTER FUNCTION br_leave(text) SECURITY INVOKER;\n', changed],
      ['renames it', 'ALTER FUNCTION br_leave(text) RENAME TO br_gone;\n', `"${later}" renames br_leave`],
      ['gives its name to another function', 'ALTER FUNCTION br_other(text) RENAME TO br_leave;\n', `"${later}" renames br_leave`],
      ['makes one with other arguments', makes('br_leave', gone).replace('(member text)', '(member text, team text)'), another],
      ['makes one in a schema', makes('app.br_leave', gone), another],
      ['makes one with its name in quotes', makes('"br_leave"', gone), another],
      ['makes a procedure of that name', makes('br_leave', gone).replace('FUNCTION', 'PROCEDURE').replace(' RETURNS void', ''), another],
      ['drops a function from inside a block', "DO $$ BEGIN EXECUTE 'DROP FUNCTION br_leave(text)'; END $$;\n", unclear],
      ['changes the text of a function from inside a block', "DO $$ BEGIN EXECUTE replace(pg_get_functiondef('br_leave'::regproc), 'a', 'b'); END $$;\n", unclear],
      ['changes the list of functions', "UPDATE pg_proc SET prosrc = '' WHERE proname = 'br_leave';\n", unclear],
      ['drops a schema', 'DROP SCHEMA app;\n', unclear],
      ['looks for functions in another schema', 'SET search_path = app;\n', unclear],
      ['undoes what ran before', 'ROLLBACK;\n', unclear],
      ['has a text without an end', "SELECT 1;\nSELECT 'open;\n", `cannot read the SQL in "${later}" at line 2`],
      ['has a comment without an end', '/* /* open */\n', `cannot read the SQL in "${later}" at line 1`],
      ['has a body without an end', 'DO $do$ BEGIN END $$;\n', `cannot read the SQL in "${later}" at line 1`],
    ])('may not move when a later migration %s', (_, text, reason) => {
      expect(why(follow({ more: { [later]: text } }))).toContain(reason);
    });
    test('may not move when the same file has a later version', () => {
      expect(why(follow({ more: { [third]: makes('br_leave', gone) + makes('br_leave', gone) } }))).toContain(`the last version of br_leave is in "${third}"`);
    });
    test('may not move when a migration is a link', () => {
      const repo = follow();
      symlinkSync('001-first.sql', path.join(repo.root, later));
      repo.commit();
      expect(why(repo)).toContain(`"${later}" is not a regular file`);
    });
    test('may not be new, or a patch the branch leaves alone', () => {
      const repo = project({ ...files, 'test/mutations/known.patch': leaving() + patchOf(third, files[third], {}) });
      repo.add('copy.patch', leaving() + patchOf(third, files[third], {}));
      list(repo, 'test/mutations/copy.patch\ntest/mutations/known.patch\n');
      const { problems } = plan(repo.root, 'main', 'list');
      expect(problems.map((problem) => problem.why)).toEqual([0, 1].map(() => `it may only change files this branch changes, not "${third}"`));
    });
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

describe('every patch, a part at a time', () => {
  const other = 'packages/demo/src/other.mjs';
  const otherTest = 'packages/demo/src/other.test.mjs';
  const names = Array.from({ length: 900 }, (_, i) => `test/mutations/patch-${String(i)}.patch`);
  test('a patch is always in the same part, and every part gets about as many', () => {
    expect(names.map((name) => partOf(name, 9))).toEqual(names.map((name) => partOf(name, 9)));
    const sizes = Array.from({ length: 9 }, (_, i) => names.filter((name) => partOf(name, 9) === i + 1).length);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(900);
    for (const size of sizes) expect(Math.abs(size - 100)).toBeLessThan(35);
    expect(names.every((name) => partOf(name, 1) === 1)).toBe(true);
  });
  test.each(['', '0/5', '6/5', '1/0', '1', '1/5 ', ' 1/5', '10/12', '1/5/5'])('refuses the part "%s"', (part) => {
    expect(() => readPart(part)).toThrow('not a part');
  });
  test('takes the patches of one part, also of files the branch does not change, and every patch is in one part', () => {
    const repo = project({ [otherTest]: "import { expect, test } from 'vitest';\nimport { other } from './other.mjs';\ntest('one', () => { expect(other).toBe(1); });\n" });
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
    repo.add('b.patch', header(otherTest, 'one') + change(repo, other, (text) => text.replace('1', '2')));
    repo.add('c.patch', header(otherTest, 'one') + change(repo, other, (text) => text.replace('1', '3')));
    const { items, problems } = plan(repo.root, 'HEAD', 'all', '1/1');
    expect(items.map(({ name }) => name)).toEqual(['test/mutations/a.patch', 'test/mutations/b.patch', 'test/mutations/c.patch']);
    // The one that came with the project has no header.
    expect(problems.map(({ name }) => name)).toEqual(['test/mutations/old.patch']);
    // Only every patch is free of the rule on the files of the branch.
    expect(why(repo)).toContain('only change files this branch changes');
    const parts = ['1/4', '2/4', '3/4', '4/4'].map((part) => plan(repo.root, 'HEAD', 'all', part));
    const named = (part) => [...part.items, ...part.problems].map(({ name }) => name);
    expect(parts.flatMap(named).sort()).toEqual([...items, ...problems].map(({ name }) => name).sort());
    // From the name of the patch alone, so the many patches of one test file do not all land in one part.
    expect(parts.map((part) => named(part).map((name) => name.slice('test/mutations/'.length)))).toEqual([['a.patch', 'c.patch'], [], ['b.patch', 'old.patch'], []]);
  });
  test('a patch that cannot run counts as failed, and the others are still planned', () => {
    const repo = project();
    repo.add('a.patch', header() + change(repo, guard, without(noGuard)));
    const output = path.join(repo.root, 'node-output');
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'HEAD', '--from', 'all', '--part', '1/1'], { cwd: repo.root, encoding: 'utf8', env: { ...env, GITHUB_OUTPUT: output } });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('FAIL "test/mutations/old.patch"');
    expect(result.stdout).toContain('1 checks\n1 more cannot run, and count as failed\n');
    expect(readFileSync(output, 'utf8')).toMatch(/^count=2\ngroups=\[\{"group":1,"env":"unit"\}\]\n/);
  });
  test.each([
    ['every patch without a part', ['--from', 'all']],
    ['a part of the changes', ['--from', 'changes', '--part', '1/2']],
    ['a part that is not one', ['--from', 'all', '--part', '3/2']],
  ])('refuses %s', (_, options) => {
    const repo = project();
    const result = spawnSync(process.execPath, [script, 'plan', '--base', 'HEAD', ...options], { cwd: repo.root, encoding: 'utf8', env });
    expect([result.status, result.stdout]).toEqual([1, expect.stringMatching(/^FAIL (?:usage|not a part)/)]);
  });
  test('one run of a test file as it is, for the repeated runs', { timeout: slow }, async () => {
    const repo = project();
    const { code, tests } = await runOnce(repo.root, guardTest, { env, database: (root, given, use) => use() });
    expect(code).toBe(0);
    expect(tests.map(({ title, state }) => [title, state])).toEqual([['a guest is refused', 'passed'], ['an admin is let in', 'passed'], ['the label is right', 'passed']]);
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
    ['ten groups, the last one on macOS', { plan: 'success', run: 'success', macos: 'success', count: '10', done: '1,1,1,1,1,1,1,1,1,,,,,,,,,,,1' }, true],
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
  test.each(['mutations.yml', 'listed-checks.yml'])('%s asks for nothing it does not need', (file) => {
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
    expect(own).toContain("name: ${{ (inputs.listed || inputs.part) && 'result' || 'mutations' }}");
  });
  test('the workflow passes on the result of as many groups as there can be', () => {
    const used = workflow('mutations.yml');
    const all = Array.from({ length: Math.max(...Object.values(sources).map(({ groups }) => groups)) }, (_, i) => 'done_' + String(i + 1));
    // Once in the Ubuntu job and once in the macOS job.
    expect([...used.matchAll(/steps\.run\.outputs\.(done_\d+)/g)].map((match) => match[1])).toEqual([...all, ...all]);
    expect([...used.matchAll(/needs\.run\.outputs\.(done_\d+)/g)].map((match) => match[1])).toEqual(all);
    expect([...used.matchAll(/needs\.macos\.outputs\.(done_\d+)/g)].map((match) => match[1])).toEqual(all);
    expect(used).toContain('MACOS: ${{ needs.macos.result }}');
    expect(used).toContain('needs: [plan, run, macos]');
  });
});
