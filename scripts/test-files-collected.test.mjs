import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { configDefaults } from 'vitest/config';
import { describe, expect, test, vi } from 'vitest';
import config from '../vitest.config.ts';
import { globToRegExp, quickSkipsFrom, uncollected } from './test-files-collected.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => readFileSync(root + path, 'utf8');

/** The runners of this repository, from their settings. */
async function runners(vitestConfig = config) {
  const list = [];
  for (const project of vitestConfig.test.projects) {
    if (typeof project !== 'string') {
      list.push({ name: 'vitest ' + project.test.name, include: project.test.include.map((glob) => globToRegExp(glob)),
        exclude: (project.test.exclude ?? configDefaults.exclude).map((glob) => globToRegExp(glob)) });
      continue;
    }
    // 'packages/*': every package folder is its own project.
    const folders = project.endsWith('/*')
      ? readdirSync(root + project.slice(0, -2), { withFileTypes: true }).filter((entry) => entry.isDirectory()
        && existsSync(root + project.slice(0, -2) + '/' + entry.name + '/package.json')).map((entry) => project.slice(0, -1) + entry.name)
      : [project];
    for (const folder of folders) {
      const own = ['vitest.config.ts', 'vitest.config.mjs', 'vite.config.ts'].find((name) => existsSync(root + folder + '/' + name));
      const test = own ? (await import(root + folder + '/' + own)).default?.test ?? {} : {};
      list.push({ name: 'vitest ' + folder, include: (test.include ?? configDefaults.include).map((glob) => globToRegExp(glob, folder + '/')),
        exclude: (test.exclude ?? configDefaults.exclude).map((glob) => globToRegExp(glob, folder + '/')) });
    }
  }
  // The API's integration tests run with node --test from apps/api (package.json test:integration).
  const api = JSON.parse(read('apps/api/package.json')).scripts['test:integration'];
  list.push({ name: 'api test:integration', include: api.split(/\s+/).filter((word) => /\.integration\.ts$/.test(word)).map((glob) => globToRegExp(glob, 'apps/api/')) });
  const playwright = read('apps/web/playwright.config.ts');
  const testDir = /testDir:\s*'\.\/([^']+)'/.exec(playwright)?.[1];
  list.push({ name: 'playwright', include: [globToRegExp('**/*.@(spec|test).?(c|m)[jt]s?(x)', 'apps/web/' + testDir + '/')] });
  return list;
}
const ci = () => read('.github/workflows/ci.yml');
const quickSkips = () => quickSkipsFrom(ci());
const tracked = () => execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);

describe('every test file is run by some runner', () => {
  test('the repository has none left out, checked in under 2 seconds', async () => {
    const started = performance.now();
    const problems = uncollected(tracked(), await runners(), quickSkips());
    const took = performance.now() - started;
    expect(problems.map(({ file, why }) => file + '：' + why)).toEqual([]);
    expect(took).toBeLessThan(2000);
  });

  test('the settings it reads are where it expects them', () => {
    expect(read('apps/web/playwright.config.ts')).toMatch(/testDir:\s*'\.\/e2e'/);
    expect(quickSkips().exclude.length).toBeGreaterThan(0);
  });

  test('Playwright leaves out only the spec files listed here (each runs in the other mode)', () => {
    const line = read('apps/web/playwright.config.ts').split('\n').find((text) => text.includes('testIgnore')) ?? '';
    expect([...line.matchAll(/'\*\*\/([^']+)'/g)].map((match) => match[1]).sort())
      .toEqual(['agent-thread.spec.ts', 'agents.spec.ts', 'k5-human-click.spec.ts', 'live-s4a.spec.ts', 'live-s4b.spec.ts', 'this-mac.spec.ts']);
  });

  test('the Playwright projects together run every spec', async () => {
    vi.stubEnv('PLAYWRIGHT_USE_DEMO', '');
    vi.stubEnv('LIVE_AI', '');
    const { default: playwright } = await import('../apps/web/playwright.config.ts');
    vi.unstubAllEnvs();
    expect([playwright.testMatch, playwright.grep, playwright.grepInvert]).toEqual([undefined, undefined, undefined]);
    expect(playwright.testIgnore).toEqual(['**/agents.spec.ts', '**/live-s4a.spec.ts', '**/live-s4b.spec.ts']);
    const alone = playwright.projects.find((project) => project.name === 'membership').testMatch;
    expect(playwright.projects).toEqual([
      { name: 'join', testMatch: '**/join.setup.ts' },
      { name: 'main', dependencies: ['join'], testIgnore: [...playwright.testIgnore, ...alone] },
      { name: 'membership', dependencies: ['main'], testMatch: alone, workers: 1 },
    ]);
    // A renamed spec would drop back into the parallel project unnoticed.
    expect(alone.filter((glob) => !existsSync(root + 'apps/web/e2e/' + glob.replace('**/', '')))).toEqual([]);
    // Everyone the desktop fixture lets in joins before the first spec.
    const people = (path) => /\['default',[^\]]*\]/.exec(read(path))?.[0];
    expect(people('apps/web/e2e/join.setup.ts')).toBeDefined();
    expect(people('apps/web/e2e/join.setup.ts')).toBe(people('apps/api/test/desktop-fixture.ts'));
    const later = /const joinLater = \[([^\]]*)\]/.exec(read('apps/api/test/desktop-fixture.ts'))?.[1];
    expect(later).toBeDefined();
    const names = [...(later ?? '').matchAll(/'([a-z]+)'/g)].map((match) => match[1]);
    const specs = readdirSync(root + 'apps/web/e2e').filter((file) => file.endsWith('.ts'));
    const users = (name) => specs.filter((file) => new RegExp(`['\`]${name}['\`]`).test(read('apps/web/e2e/' + file)));
    for (const name of names) {
      expect(users(name).filter((file) => !alone.includes('**/' + file)), name + ' 只能用在 membership 專案的 spec').toEqual([]);
    }
  }, 60_000);

  test('every --exclude of quick counts, and a file named only in a comment is not run', async () => {
    const quick = "pnpm test --exclude '**/*.integration.test.ts'";
    const authz = 'run: pnpm test packages/authz/src/authz.integration.test.ts';
    expect(ci()).toContain(quick);
    expect(ci()).toContain(authz);
    const twice = quickSkipsFrom(ci().replace(quick, quick + " --exclude '**/csp.test.ts'"));
    expect(uncollected(tracked(), await runners(), twice).map(({ file }) => file)).toEqual(['apps/web/src/csp.test.ts']);
    const commented = quickSkipsFrom(ci().replace(authz, 'run: true # was pnpm test packages/authz/src/authz.integration.test.ts'));
    expect(uncollected(tracked(), await runners(), commented).map(({ file }) => file)).toEqual(['packages/authz/src/authz.integration.test.ts']);
  });

  test('blocks a test file no runner takes, and one quick skips that no other step runs', async () => {
    const files = [...tracked(), 'apps/web/src/x.spec.tsx', 'apps/api/src/y.test.ts', 'apps/api/test/z.test.ts',
      'packages/contracts/src/w.integration.test.ts', 'tools/v.test.ts'];
    const problems = uncollected(files, await runners(), quickSkips());
    expect(problems.map(({ file }) => file).sort()).toEqual(['apps/api/src/y.test.ts', 'apps/api/test/z.test.ts',
      'apps/web/src/x.spec.tsx', 'packages/contracts/src/w.integration.test.ts', 'tools/v.test.ts']);
    expect(problems.find(({ file }) => file === 'apps/web/src/x.spec.tsx')?.why).toContain('vitest.config.ts 裡 web 的 include');
    expect(problems.find(({ file }) => file === 'packages/contracts/src/w.integration.test.ts')?.why).toContain('quick 的 --exclude');
  });

  test('with the old web include, the two web files that never ran are caught', async () => {
    const old = { test: { projects: config.test.projects.map((project) => typeof project !== 'string' && project.test.name === 'web'
      ? { test: { ...project.test, include: ['apps/web/src/**/*.test.tsx'] } } : project) } };
    const problems = uncollected(tracked(), await runners(old), quickSkips());
    expect(problems.map(({ file }) => file)).toEqual(expect.arrayContaining(['apps/web/src/csp.test.ts', 'apps/web/src/agent-thread/dm-api.test.ts']));
  });

  test('passes new files in the places each runner takes', async () => {
    const files = ['packages/contracts/src/new.test.ts', 'apps/bridge/test/new.test.ts', 'apps/bridge-mock/src/new.test.ts',
      'scripts/new.test.mjs', 'apps/desktop/scripts/new.test.mjs', 'apps/api/test/new.integration.ts', 'apps/web/e2e/new.spec.ts',
      'apps/web/e2e/deep/new.spec.ts', 'apps/web/src/new.test.ts', 'apps/web/src/a/new.test.tsx', 'packages/authz/src/authz.integration.test.ts'];
    expect(uncollected(files, await runners(), quickSkips())).toEqual([]);
  });

  test('globs read as vitest and Playwright read them', () => {
    const vitest = globToRegExp(configDefaults.include[0]);
    for (const path of ['a.test.ts', 'a/b/c.spec.mjs', 'x.test.cjs', 'c.test.tsx', 'd.spec.js']) expect(path).toMatch(vitest);
    for (const path of ['a.tests.ts', 'b.test.json', 'c.test.tsx.snap', 'test.ts']) expect(path).not.toMatch(vitest);
    expect('apps/web/src/a/b.test.ts').toMatch(globToRegExp('apps/web/src/**/*.test.{ts,tsx}'));
    expect('apps/web/src/b.test.tsx').toMatch(globToRegExp('apps/web/src/**/*.test.{ts,tsx}'));
    expect('apps/web/src/b.test.mts').not.toMatch(globToRegExp('apps/web/src/**/*.test.{ts,tsx}'));
    expect('apps/web/e2e/a.spec.ts').toMatch(globToRegExp('**/*.@(spec|test).?(c|m)[jt]s?(x)', 'apps/web/e2e/'));
    expect('apps/web/e2e/a.specs.ts').not.toMatch(globToRegExp('**/*.@(spec|test).?(c|m)[jt]s?(x)', 'apps/web/e2e/'));
  });
});
