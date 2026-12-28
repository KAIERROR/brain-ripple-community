// How long sandbox-runtime takes to turn the read rules into paths on Linux, where it lists folders for every pattern
// before each command. Three lists are compared in the same run: A without the Conda and Mamba settings patterns, B the
// settings as they are, C with one more group of patterns, for a made-up folder with 500 folders in it. The times are
// printed, never judged: a test here is red only when the lists, the samples or the made-up folders are not what they
// should be, or when nothing could be measured (any machine but GitHub's Linux ones: red, with NOT MEASURED). No sandbox
// is started.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sandboxSettings, systemDataPaths, systemTokenFiles, withRealPaths } from '../src/sandbox.ts';
import { configNames, configPatternCount, configPatterns, morePatternCount, morePatterns } from './sandbox-config-patterns.ts';

const rounds = 30;
const wideFolders = 500;
const groups = ['A', 'B', 'C'] as const;
type Group = typeof groups[number];
type PerGroup<T> = Record<Group, T>;
// Every order equally often, so that no group always runs first or always after the same other one.
const orders: Group[][] = [['A', 'B', 'C'], ['B', 'C', 'A'], ['C', 'A', 'B'], ['A', 'C', 'B'], ['C', 'B', 'A'], ['B', 'A', 'C']];

const home = homedir();
const mark = `bridge-rules-timing-${randomUUID().slice(0, 8)}`;
const network = { allowedDomains: [], deniedDomains: [], strictAllowlist: true };

interface Situation { name: string; installations: number; environments: number; otherFolders: number; settingsFiles: boolean }
const situations: Situation[] = [
  { name: 'as-is', installations: 0, environments: 0, otherFolders: 0, settingsFiles: false },
  { name: 'small-with-files', installations: 1, environments: 2, otherFolders: 0, settingsFiles: true },
  { name: 'small-without-files', installations: 1, environments: 2, otherFolders: 0, settingsFiles: false },
  { name: 'large-with-files', installations: 3, environments: 50, otherFolders: 97, settingsFiles: true },
  { name: 'large-without-files', installations: 3, environments: 50, otherFolders: 97, settingsFiles: false },
];

const timed = async <T>(work: () => T | Promise<T>) => {
  const start = performance.now();
  const value = await work();
  return { value, ms: performance.now() - start };
};
const short = (ms: number) => Math.round(ms * 1000) / 1000;
function summary(samples: readonly number[]) {
  const sorted = [...samples].sort((x, y) => x - y);
  const at = (rank: number) => sorted[rank - 1] ?? Number.NaN;
  const half = sorted.length / 2;
  return { median: short((at(Math.floor(half + 0.5)) + at(Math.floor(half) + 1)) / 2), p95: short(at(Math.ceil(sorted.length * 0.95))),
    max: short(at(sorted.length)) };
}
/** Each group, and how much longer B and C took than A in the same round. */
function compared(samples: PerGroup<number[]>) {
  const longer = (group: Group) => summary(samples[group].map((ms, round) => ms - (samples.A[round] ?? Number.NaN)));
  return { A: summary(samples.A), B: summary(samples.B), C: summary(samples.C), 'B-A': longer('B'), 'C-A': longer('C') };
}
const perGroup = <T>(value: (group: Group) => T): PerGroup<T> => ({ A: value('A'), B: value('B'), C: value('C') });

// The patterns as written. A and C are made from the product's own list, which is B. `wide` is the folder C has patterns for.
const added = configPatterns(home);
const product = [...systemDataPaths, ...systemTokenFiles(home)];
const listsWith = (wide: string): PerGroup<string[]> => ({
  A: product.filter((path) => !added.includes(path)), B: product, C: [...product, ...morePatterns(wide)] });

describe('the three lists of read rules', () => {
  it('A has none of the settings patterns, B has all of them, and C has one more group', () => {
    const wide = join(tmpdir(), mark, 'wide');
    const lists = listsWith(wide);
    expect(new Set(added).size).toBe(configPatternCount);
    expect(new Set(morePatterns(wide)).size).toBe(morePatternCount);
    expect(product.filter((path) => added.includes(path)).sort()).toEqual([...added].sort());
    expect(lists.B.length - lists.A.length).toBe(configPatternCount);
    expect(new Set(lists.C).size - new Set(lists.B).size).toBe(morePatternCount);
  });
});

describe('how long the read rules take to expand', () => {
  const before = SandboxManager.getConfig();
  let work = '';
  /** Where the made-up installations go: /opt, or a temporary folder where /opt cannot be written. */
  let root = '/opt';
  /** A made-up folder with 500 folders in it, the same in every situation. */
  let wide = '';

  beforeAll(async () => {
    // Only Linux turns the patterns into paths beforehand, and this makes folders in /opt: never on a person's own machine.
    if (process.platform !== 'linux' || process.env['GITHUB_ACTIONS'] !== 'true') {
      throw new Error('NOT MEASURED: this times Linux and makes folders in /opt, so it runs on a GitHub Linux machine only');
    }
    work = await realpath(await mkdtemp(join(tmpdir(), `${mark}-`)));
    wide = join(work, 'wide');
    await mkdir(wide);
    for (let each = 0; each < wideFolders; each++) await mkdir(join(wide, `folder-${String(each)}`));
    const trial = join('/opt', `${mark}-trial`);
    try {
      await mkdir(trial);
      await rm(trial, { recursive: true });
    } catch {
      root = join(work, 'installations');
      await mkdir(root);
    }
  });
  afterAll(async () => {
    // Nothing was made and no settings were stored.
    if (!work) return;
    // updateConfig only stores the settings, so storing the earlier ones (or empty ones) puts everything back.
    SandboxManager.updateConfig(before ?? { network, filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] } });
    await rm(work, { recursive: true, force: true });
  });

  /** Makes the folders of a situation. `made` gets each top folder as soon as it exists, so only those are removed. */
  async function makeFolders(situation: Situation, made: string[]) {
    const files: string[] = [];
    const top = async (name: string) => {
      const folder = join(root, `${mark}-${name}`);
      await mkdir(folder);
      made.push(folder);
      return folder;
    };
    const fill = async (folder: string) => {
      for (const name of ['bin', 'conda-meta', 'etc', 'include', 'lib', 'share', 'ssl', 'var']) await mkdir(join(folder, name), { recursive: true });
      if (!situation.settingsFiles) return;
      for (const name of configNames) {
        const path = join(folder, name);
        if (name === 'condarc.d') await mkdir(path);
        await writeFile(name === 'condarc.d' ? join(path, 'channels.yml') : path, 'channels: [fake-channel-for-this-test]\n');
        files.push(await realpath(path));
      }
    };
    for (let each = 0; each < situation.installations; each++) {
      const installation = await top(`conda-${String(each)}`);
      await fill(installation);
      for (let env = 0; env < situation.environments; env++) await fill(join(installation, 'envs', `env-${String(env)}`));
    }
    for (let each = 0; each < situation.otherFolders; each++) {
      const other = await top(`other-${String(each)}`);
      await mkdir(join(other, 'bin'));
      await writeFile(join(other, 'README'), 'made-up\n');
    }
    return files;
  }

  it.each(situations)('$name: every round is timed, and the settings patterns close the settings files', async (situation) => {
    const made: string[] = [];
    try {
      const files = await makeFolders(situation, made);

      // Without a writable /opt, the patterns for its folders point at the temporary folder instead.
      const moved = made.length > 0 && root !== '/opt';
      const placed = (paths: string[]) => moved ? paths.map((path) => path.startsWith('/opt/*/') ? join(root, path.slice('/opt/'.length)) : path) : paths;
      const lists = listsWith(wide);
      const written = perGroup((group) => placed(lists[group]));

      // The rules as the product makes them: the list above, with real paths, is the end of denyRead.
      const makeSettings = () => sandboxSettings({ writable: [work], readable: [], probe: { available: true, reason: '' }, home });
      const { filesystem } = await makeSettings();
      const denyRead = filesystem?.denyRead ?? [];
      const closed = await withRealPaths(product);
      expect(denyRead.slice(-closed.length)).toEqual(closed);
      const others = denyRead.slice(0, -closed.length);
      const allowRead = [...filesystem?.allowRead ?? [], ...moved ? [root] : []];
      const configOf = async (group: Group): Promise<SandboxRuntimeConfig> => ({ network, filesystem: {
        denyRead: [...others, ...await withRealPaths(written[group])], allowRead,
        allowWrite: filesystem?.allowWrite ?? [], denyWrite: filesystem?.denyWrite ?? [] } });
      const configs: PerGroup<SandboxRuntimeConfig> = { A: await configOf('A'), B: await configOf('B'), C: await configOf('C') };
      const rules = perGroup((group) => configs[group].filesystem.denyRead.length);
      expect(rules.B - rules.A).toBe((await withRealPaths(placed(added))).length);
      expect(rules.C - rules.B).toBe((await withRealPaths(morePatterns(wide))).length);

      const paths = perGroup(() => 0);
      const one = async (group: Group) => {
        const realPaths = await timed(() => withRealPaths(written[group]));
        SandboxManager.updateConfig(configs[group]);
        const expand = await timed(() => SandboxManager.getFsReadConfig());
        paths[group] = expand.value.denyOnly.length;
        return { realPaths: realPaths.ms, expand: expand.ms, denied: expand.value.denyOnly };
      };

      const firstSettings = await timed(makeSettings);
      const first = { A: await one('A'), B: await one('B'), C: await one('C') };
      const denied = perGroup((group) => new Set(first[group].denied));

      const settings: number[] = [];
      const realPaths = perGroup((): number[] => []);
      const expand = perGroup((): number[] => []);
      for (let round = 0; round < rounds; round++) {
        settings.push((await timed(makeSettings)).ms);
        for (const group of orders[round % orders.length] ?? []) {
          const sample = await one(group);
          realPaths[group].push(sample.realPaths);
          expand[group].push(sample.expand);
        }
      }

      // One line to find in the log, before anything below can fail. Milliseconds and counts only: no path of this machine.
      console.log(`SANDBOX_READ_RULES_TIMING ${JSON.stringify({ situation: situation.name, place: moved ? 'temporary folder' : '/opt', rounds,
        rules, paths, settingsFiles: files.length, closedFiles: perGroup((group) => files.filter((path) => denied[group].has(path)).length),
        first: { settings: short(firstSettings.ms), ...perGroup((group) => ({ realPaths: short(first[group].realPaths), expand: short(first[group].expand) })) },
        settings: summary(settings), realPaths: compared(realPaths), expand: compared(expand) })}`);

      expect(settings).toHaveLength(rounds);
      for (const group of groups) {
        expect(realPaths[group]).toHaveLength(rounds);
        expect(expand[group]).toHaveLength(rounds);
      }
      // The patterns do something: B and C close every made-up settings file, A none of them.
      expect(files).toHaveLength(situation.settingsFiles ? situation.installations * (1 + situation.environments) * configNames.length : 0);
      expect(files.filter((path) => !denied.B.has(path))).toEqual([]);
      expect(files.filter((path) => !denied.C.has(path))).toEqual([]);
      expect(files.filter((path) => denied.A.has(path))).toEqual([]);
    } finally {
      for (const folder of made) await rm(folder, { recursive: true, force: true });
    }
  }, 240_000);
});
