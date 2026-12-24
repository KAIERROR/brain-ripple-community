import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { filesIn, filesOfPart, integrationPart } from './ci-part.mjs';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const list = (folder, ending) => readdirSync(new URL('../' + folder, import.meta.url), { recursive: true }).filter((file) => file.endsWith(ending));
const partsOf = (total) => Array.from({ length: total }, (_, index) => `${index + 1}/${total}`);

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('each test file runs on exactly one machine', () => {
  test.each([1, 2, 3, 4])('integration tests on %i machines', (total) => {
    const all = list('apps/api/test', '.integration.ts').map((file) => 'test/' + file);
    expect(all.length).toBeGreaterThan(50);
    expect(partsOf(total).flatMap(integrationPart).sort()).toEqual(all.sort());
  });

  test.each([1, 2, 3, 4])('specs on %i machines, the membership ones together and after the others', async (total) => {
    const load = async (part) => {
      vi.resetModules();
      for (const name of ['PLAYWRIGHT_USE_DEMO', 'LIVE_AI']) vi.stubEnv(name, '');
      vi.stubEnv('E2E_PART', part);
      return (await import('../apps/web/playwright.config.ts')).default;
    };
    const whole = await load(undefined);
    const alone = whole.projects.find(({ name }) => name === 'membership').testMatch;
    const all = list('apps/web/e2e', '.spec.ts').map((file) => '**/' + file).filter((glob) => !whole.testIgnore.includes(glob));
    const main = [];
    let membership = 0;
    for (const part of partsOf(total)) {
      const { projects } = await load(part);
      expect(projects[0]).toEqual({ name: 'join', testMatch: '**/join.setup.ts' });
      expect(projects[1]).toMatchObject({ name: 'main', dependencies: ['join'] });
      main.push(...projects[1].testMatch);
      if (projects.length > 2) {
        expect(projects.slice(2)).toEqual([{ name: 'membership', dependencies: ['main'], testMatch: alone, workers: 1 }]);
        membership += 1;
      }
    }
    expect(membership).toBe(1);
    expect([...main, ...alone].sort()).toEqual(all.sort());
  }, 60_000);
});

test('a test file in a folder below counts too', () => {
  const folder = mkdtempSync(join(tmpdir(), 'ci-part-'));
  try {
    mkdirSync(join(folder, 'deep/er'), { recursive: true });
    for (const file of ['a.spec.ts', 'deep/b.spec.ts', 'deep/er/c.spec.ts', 'deep/helper.ts']) writeFileSync(join(folder, file), '');
    expect(filesIn(pathToFileURL(folder + '/'), '.spec.ts').sort()).toEqual(['a.spec.ts', 'deep/b.spec.ts', 'deep/er/c.spec.ts']);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('the order of the list does not matter, and the parts are about the same size', () => {
  const groups = [9, 7, 5, 5, 3, 1].map((size, index) => ({ size, files: [`file-${index}`] }));
  for (const part of ['1/2', '2/2']) {
    const files = filesOfPart(groups, part);
    expect(filesOfPart([...groups].reverse(), part)).toEqual(files);
    expect(groups.filter((one) => files.includes(one.files[0])).reduce((sum, one) => sum + one.size, 0)).toBe(15);
  }
});

test.each(['', '0/2', '3/2', '1', '1/2 ', '2/2'])('a wrong or an empty part fails instead of running everything: "%s"', (part) => {
  expect(() => filesOfPart([{ size: 1, files: ['only'] }], part)).toThrow();
});

const job = (id) => new RegExp(`\\n  ${id}:\\n((?:    .*\\n|\\n)+)`).exec(read('.github/workflows/ci.yml'))?.[1] ?? '';

describe.each(['integration', 'e2e', 'agents'])('the check %s', (name) => {
  test('runs whatever happened to the parts, and is green only when all of them passed', () => {
    const gate = job(name);
    expect(gate).toContain(`    needs: ${name}-part\n    if: always()\n`);
    expect(gate).toContain('      - run: test "$RESULT" = success\n');
    expect(gate).toContain(`RESULT: '\${{ needs.${name}-part.result }}'`);
    expect(gate).not.toContain('continue-on-error');
    expect(job(name + '-part')).not.toContain('continue-on-error');
  });
});

describe.each(['integration', 'e2e'])('the machines of %s', (name) => {
  test('its parts are numbered from 1 without a gap', () => {
    const parts = job(name + '-part');
    const numbers = /matrix: \{ part: \[([\d, ]+)\] \}/.exec(parts)?.[1]?.split(', ').map(Number) ?? [];
    expect(numbers.length).toBeGreaterThan(1);
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
    expect(parts).toContain('PART: ${{ matrix.part }}/${{ strategy.job-total }}\n');
  });
});

test('the agents run with mock Bridges and with the scripted runner', () => {
  const parts = job('agents-part');
  expect(parts).toContain('      matrix: { runner: [mock, fake] }\n');
  expect(parts).toContain("DEMO_RUNNER: '${{ matrix.runner }}' }\n");
});

test('the desktop checks also run when a file outside the crate that its code reads changed', () => {
  const step = /Did the desktop crate change\?[\s\S]*?; then\n/.exec(job('desktop-rust'))?.[0] ?? '';
  const watched = step.split('git diff --quiet "$BASE" HEAD --')[1]?.split(';')[0]?.split(/[\s\\]+/).filter(Boolean) ?? [];
  expect(watched).toContain('apps/desktop/src-tauri');
  const crate = 'apps/desktop/src-tauri/';
  const outside = list(crate + 'src', '.rs').flatMap((file) =>
    [...read(crate + 'src/' + file).matchAll(/include_(?:str|bytes)!\("([^"]+)"\)/g)]
      .map(([, path]) => posix.join(crate + 'src', posix.dirname(file), path)))
    .filter((path) => !path.startsWith(crate));
  expect(outside).toContain('apps/bridge/src/computer-use.ts');
  for (const path of outside) expect(watched).toContain(path);
});
