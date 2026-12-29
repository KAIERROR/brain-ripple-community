// How long the read rules take on Linux, where sandbox-runtime lists folders for every pattern before each command.
// Three versions are compared in the same run: A without the Conda and Mamba settings patterns, B the settings as they
// are, C with more full paths, found by listing made-up folders again in every round. The times are printed, never
// judged: a test here is red only when the rules, the samples or the made-up files are not what they should be, or when
// nothing could be measured (any machine but GitHub's Linux ones: red, with NOT MEASURED). No sandbox is started.
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { sandboxSettings, systemDataPaths, systemTokenFiles, withRealPaths } from '../src/sandbox.ts';

const rounds = 30;
const network = { allowedDomains: [], deniedDomains: [], strictAllowlist: true };
const configNames = ['.condarc', 'condarc', 'condarc.d', '.mambarc'];
const isPattern = (path: string) => /[*?[\]]/u.test(path);
/** Each of `names` in an installation and in each of its environments. */
const inInstallations = (places: readonly string[], names: readonly string[]) =>
  places.flatMap((place) => names.flatMap((name) => [join(place, name), join(place, 'envs', '*', name)]));

// The Conda and Mamba settings patterns, listed here and not taken from sandbox.ts: a test that takes them out of the
// settings to compare must notice when one of them is renamed there.
const configPatternCount = 44;
const configPatterns = (home: string) => [
  '/etc/conda', '/private/etc/conda',
  ...inInstallations(['/opt/*', '/opt/homebrew/*', '/usr/local/*', '/opt/homebrew/Caskroom/*/base', '/usr/local/Caskroom/*/base'], configNames),
  join(home, '.pyenv', 'versions', '*', '.mambarc'), join(home, '.pyenv', 'versions', '*', 'envs', '*', '.mambarc'),
];

// What C has more than B. Every path is in a folder this test makes: `many` has 500 folders in it, `few` has 10, and
// `missing` is not there.
const manyFolders = 500;
const manyInstallations = 3;
const manyEnvironments = 50;
const fewFolders = 10;
const fewEnvironments = 2;
const madeUpName = 'made-up-5.conf';
const madeUpNames = ['made-up-1.conf', 'made-up-2.conf', 'made-up-3.conf', 'made-up-4.conf', madeUpName];
/** The settings names that are a folder with a file in it. */
const folderNames = ['condarc.d', 'made-up-3.conf'];
const madeUpFixed = (root: string) => [...madeUpNames.map((name) => join(root, 'few', name)), join(root, madeUpName)];
const madeUpPatterns = (root: string) => {
  const missing = join(root, 'missing');
  return [
    ...inInstallations([join(root, 'many', '*'), join(root, 'few', '*')], [madeUpName]),
    ...Array.from({ length: 12 }, (_, place) => join(missing, `place-${String(place + 1)}`, '*', madeUpName)),
  ];
};

/** What `read` returns, or undefined when nothing is there. */
function ifThere<Value>(read: () => Value) {
  try {
    return read();
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined;
    throw error;
  }
}
const namesIn = (folder: string) => ifThere(() => statSync(folder, { throwIfNoEntry: false }) && readdirSync(folder)) ?? [];
const literal = (path: string) => path.replace(/\*|\?|\[/gu, (character) => `[${character}]`);

/** The files that match `patterns` (at most one `*` in each part of a path), as written and by real path. */
function findFiles(patterns: readonly string[]) {
  const files = new Set<string>();
  const listed = new Map<string, string[]>();
  const matching = (folder: string, part: string) => {
    const [start = '', end] = part.split('*');
    if (end === undefined) return [join(folder, part)];
    const names = listed.get(folder) ?? namesIn(folder);
    listed.set(folder, names);
    return names.filter((name) => name.length >= start.length + end.length && name.startsWith(start) && name.endsWith(end))
      .map((name) => join(folder, name));
  };
  for (const pattern of patterns) {
    const paths = pattern.split(sep).slice(1)
      .reduce<string[]>((folders, part) => folders.flatMap((folder) => matching(folder, part)), [sep]);
    for (const path of paths) {
      if (!ifThere(() => lstatSync(path, { throwIfNoEntry: false }))) continue;
      const folder = ifThere(() => realpathSync.native(dirname(path))) ?? dirname(path);
      const real = ifThere(() => realpathSync.native(path)) ?? path;
      for (const each of [path, join(folder, relative(dirname(path), path)), real]) files.add(literal(each));
    }
  }
  return [...files];
}

/** Each made-up settings name in each environment of an installation, whether it is there or not. */
function inEnvironments(prefixes: readonly string[]) {
  const folders = prefixes.flatMap((prefix) => namesIn(join(prefix, 'envs')).map((name) => join(prefix, 'envs', name)));
  const real = folders.map((folder) => ifThere(() => realpathSync.native(folder)) ?? folder);
  const written = [...new Set([...folders, ...real])].flatMap((folder) => madeUpNames.map((name) => join(folder, name)));
  return [...written, ...written.map((path) => ifThere(() => realpathSync.native(path)) ?? path)].map(literal);
}

/** Each made-up settings name in each installation directly in `folder` and in its environments. */
async function inEachInstallation(folder: string) {
  const installations = (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => /^set-/iu.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()));
  const paths = await Promise.all(installations.map(async (entry) => {
    const prefix = join(folder, entry.name);
    const real = await realpath(prefix).catch(() => prefix);
    const files = await Promise.all(madeUpNames.map((name) => realpath(join(real, name)).catch(() => join(real, name))));
    return [...[prefix, real].flatMap((place) => madeUpNames.map((name) => literal(join(place, name)))),
      ...inEnvironments([prefix, real]), ...files.map(literal)];
  }));
  return [...new Set(paths.flat())];
}

/** The full paths C adds after its list, read from the disk again on each call. */
const listMadeUp = async (root: string) => [...await inEachInstallation(join(root, 'many')), ...findFiles(madeUpPatterns(root))];

/** How many paths listMadeUp gives for the folders below. */
const madeUpPathCount = (settingsFiles: boolean) => manyInstallations * (1 + manyEnvironments) * madeUpNames.length
  + (settingsFiles ? manyInstallations * (1 + manyEnvironments) + 1 + fewEnvironments : 0);

async function writeSettings(folder: string, names: readonly string[]) {
  return Promise.all(names.map(async (name) => {
    const path = join(folder, name);
    if (folderNames.includes(name)) await mkdir(path);
    await writeFile(folderNames.includes(name) ? join(path, 'channels.yml') : path, 'channels: [fake-channel-for-this-test]\n');
    return realpath(path);
  }));
}

/** Makes `many` and `few`, and gives back the settings files in them. */
async function makeMadeUpFolders(root: string, settingsFiles: boolean) {
  const files: string[] = [];
  const installation = async (folder: string, environments: number, names: readonly string[]) => {
    const places = [folder, ...Array.from({ length: environments }, (_, env) => join(folder, 'envs', `env-${String(env)}`))];
    for (const place of places) {
      await mkdir(place, { recursive: true });
      if (settingsFiles) files.push(...await writeSettings(place, names));
    }
  };
  for (let each = 0; each < manyFolders; each++) {
    if (each < manyInstallations) await installation(join(root, 'many', `set-${String(each)}`), manyEnvironments, madeUpNames);
    else await mkdir(join(root, 'many', `other-${String(each)}`));
  }
  await installation(join(root, 'few', 'tool-0'), fewEnvironments, [madeUpName]);
  for (let each = 1; each < fewFolders; each++) await mkdir(join(root, 'few', `tool-${String(each)}`));
  return files;
}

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

const groups = ['A', 'B', 'C'] as const;
type Group = typeof groups[number];
type PerGroup<T> = Record<Group, T>;
// Every order equally often, so that no group always runs first or always after the same other one.
const orders: Group[][] = [['A', 'B', 'C'], ['B', 'C', 'A'], ['C', 'A', 'B'], ['A', 'C', 'B'], ['C', 'B', 'A'], ['B', 'A', 'C']];
const perGroup = <T>(value: (group: Group) => T): PerGroup<T> => ({ A: value('A'), B: value('B'), C: value('C') });
/** Each group, and how much longer B and C took than A in the same round. */
function compared(samples: PerGroup<number[]>) {
  const longer = (group: Group) => summary(samples[group].map((ms, round) => ms - (samples.A[round] ?? Number.NaN)));
  return { ...perGroup((group) => summary(samples[group])), 'B-A': longer('B'), 'C-A': longer('C') };
}

interface Situation { name: string; installations: number; environments: number; otherFolders: number; settingsFiles: boolean }
const situations: Situation[] = [
  { name: 'as-is', installations: 0, environments: 0, otherFolders: 0, settingsFiles: false },
  { name: 'small-with-files', installations: 1, environments: 2, otherFolders: 0, settingsFiles: true },
  { name: 'small-without-files', installations: 1, environments: 2, otherFolders: 0, settingsFiles: false },
  { name: 'large-with-files', installations: 3, environments: 50, otherFolders: 97, settingsFiles: true },
  { name: 'large-without-files', installations: 3, environments: 50, otherFolders: 97, settingsFiles: false },
  { name: 'largest-with-files', installations: 3, environments: 50, otherFolders: 497, settingsFiles: true },
  { name: 'largest-without-files', installations: 3, environments: 50, otherFolders: 497, settingsFiles: false },
];

const home = homedir();
const mark = `bridge-rules-timing-${randomUUID().slice(0, 8)}`;
// The lists as written. A and C are made from the product's own list, which is B. C also gets what listMadeUp finds.
const added = configPatterns(home);
const product = [...systemDataPaths, ...systemTokenFiles(home)];
const listsWith = (madeUp: string): PerGroup<string[]> => ({
  A: product.filter((path) => !added.includes(path)), B: product, C: [...product, ...madeUpFixed(madeUp)] });

/** How many folders directly in `top` this account cannot look into: the folder, its environments or one of them. */
const notReadable = (top: string) => namesIn(top).filter((name) => {
  const folder = join(top, name);
  try {
    for (const place of [folder, ...namesIn(join(folder, 'envs')).map((env) => join(folder, 'envs', env))]) {
      ifThere(() => lstatSync(join(place, madeUpName)));
    }
    return false;
  } catch {
    return true;
  }
}).length;

describe('the three lists of read rules', () => {
  it('A has none of the settings patterns, B has all of them, and C has six more full paths', () => {
    const madeUp = join(tmpdir(), mark);
    const lists = listsWith(madeUp);
    expect(new Set(added).size).toBe(configPatternCount);
    expect(product.filter((path) => added.includes(path)).sort()).toEqual([...added].sort());
    expect(lists.B.length - lists.A.length).toBe(configPatternCount);
    expect(new Set(lists.C).size - new Set(lists.B).size).toBe(6);
    expect(lists.C.filter(isPattern)).toEqual(lists.B.filter(isPattern));
    expect(new Set(madeUpPatterns(madeUp)).size).toBe(16);
  });
});

describe('how long the read rules take', () => {
  const before = SandboxManager.getConfig();
  let work = '';
  /** Where the made-up installations go: /opt, or a temporary folder where /opt cannot be written. */
  let root = '/opt';
  /** The made-up folders only C has paths for, the same in every situation: one set with settings files, one without. */
  const madeUp = { withFiles: '', withoutFiles: '' };
  let madeUpFiles: string[] = [];

  beforeAll(async () => {
    // Only Linux turns the patterns into paths beforehand, and this makes folders in /opt: only on a machine GitHub
    // throws away afterwards, never on a person's own machine or one that is kept.
    if (process.platform !== 'linux' || process.env['GITHUB_ACTIONS'] !== 'true' || process.env['RUNNER_ENVIRONMENT'] !== 'github-hosted') {
      throw new Error('NOT MEASURED: this times Linux and makes folders in /opt, so it runs on a GitHub Linux machine only');
    }
    work = await realpath(await mkdtemp(join(tmpdir(), `${mark}-`)));
    madeUp.withFiles = join(work, 'with-files');
    madeUp.withoutFiles = join(work, 'without-files');
    madeUpFiles = await makeMadeUpFolders(madeUp.withFiles, true);
    await makeMadeUpFolders(madeUp.withoutFiles, false);
    const trial = join('/opt', `${mark}-trial`);
    try {
      await mkdir(trial);
      await rm(trial, { recursive: true });
    } catch {
      root = join(work, 'installations');
      await mkdir(root);
    }
  }, 120_000);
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
      if (situation.settingsFiles) files.push(...await writeSettings(folder, configNames));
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

  it.each(situations)('$name: every round is timed, and each version closes the settings files it lists', async (situation) => {
    const made: string[] = [];
    try {
      const files = await makeFolders(situation, made);
      const listedFolder = situation.settingsFiles ? madeUp.withFiles : madeUp.withoutFiles;
      const listedFiles = situation.settingsFiles ? madeUpFiles : [];

      // Without a writable /opt, the patterns for its folders point at the temporary folder instead.
      const moved = made.length > 0 && root !== '/opt';
      const placed = (paths: string[]) => moved ? paths.map((path) => path.startsWith('/opt/*/') ? join(root, path.slice('/opt/'.length)) : path) : paths;
      const lists = listsWith(listedFolder);
      const written = perGroup((group) => placed(lists[group]));

      // The rules as the product makes them: the list above, with real paths, is the end of denyRead.
      const { filesystem } = await sandboxSettings({ writable: [work], readable: [], probe: { available: true, reason: '' }, home });
      const denyRead = filesystem?.denyRead ?? [];
      const closed = await withRealPaths(product);
      const others = denyRead.slice(0, -closed.length);
      const allowRead = [...filesystem?.allowRead ?? [], ...moved ? [root] : []];

      const one = async (group: Group) => {
        const prepare = await timed(async () => [...await withRealPaths(written[group]), ...group === 'C' ? await listMadeUp(listedFolder) : []]);
        const rules = [...others, ...prepare.value];
        const config: SandboxRuntimeConfig = { network, filesystem: {
          denyRead: rules, allowRead, allowWrite: filesystem?.allowWrite ?? [], denyWrite: filesystem?.denyWrite ?? [] } };
        SandboxManager.updateConfig(config);
        const expand = await timed(() => SandboxManager.getFsReadConfig());
        const denied = expand.value.denyOnly;
        return { denied, ms: { prepare: prepare.ms, expand: expand.ms, total: prepare.ms + expand.ms },
          counts: { rules: rules.length, patterns: rules.filter(isPattern).length, paths: denied.length } };
      };

      const first = { A: await one('A'), B: await one('B'), C: await one('C') };
      const samples = perGroup((): Awaited<ReturnType<typeof one>>[] => []);
      for (let round = 0; round < rounds; round++) {
        for (const group of orders[round % orders.length] ?? []) samples[group].push(await one(group));
      }

      const denied = perGroup((group) => new Set(first[group].denied));
      const counts = perGroup((group) => first[group].counts);
      const times = (part: 'prepare' | 'expand' | 'total') => compared(perGroup((group) => samples[group].map(({ ms }) => ms[part])));
      const closedOf = (paths: string[]) => perGroup((group) => paths.filter((path) => denied[group].has(path)).length);
      // One line to find in the log, before anything below can fail. Milliseconds and counts only: no path of this machine.
      console.log(`SANDBOX_READ_RULES_TIMING ${JSON.stringify({ situation: situation.name, place: moved ? 'temporary folder' : '/opt', rounds,
        counts, settingsFiles: files.length, closedFiles: closedOf(files), listedFiles: listedFiles.length, closedListedFiles: closedOf(listedFiles),
        notReadable: { opt: notReadable('/opt'), usrLocal: notReadable('/usr/local') },
        first: perGroup((group) => ({ prepare: short(first[group].ms.prepare), expand: short(first[group].ms.expand), total: short(first[group].ms.total) })),
        prepare: times('prepare'), expand: times('expand'), total: times('total') })}`);

      expect(denyRead.slice(-closed.length)).toEqual(closed);
      for (const group of groups) {
        expect(samples[group]).toHaveLength(rounds);
        // Every round had the same rules.
        expect(samples[group].filter((sample) => sample.counts.rules !== counts[group].rules || sample.counts.patterns !== counts[group].patterns)).toEqual([]);
      }
      expect(counts.B.rules - counts.A.rules).toBe((await withRealPaths(placed(added))).length);
      expect(counts.C.rules - counts.B.rules).toBe(6 + madeUpPathCount(situation.settingsFiles));
      expect(counts.C.patterns).toBe(counts.B.patterns);
      // The rules do something: B and C close every settings file of the situation, and only C closes the ones it lists.
      expect(files).toHaveLength(situation.settingsFiles ? situation.installations * (1 + situation.environments) * configNames.length : 0);
      expect(closedOf(files)).toEqual({ A: 0, B: files.length, C: files.length });
      expect(listedFiles).toHaveLength(situation.settingsFiles ? manyInstallations * (1 + manyEnvironments) * madeUpNames.length + 1 + fewEnvironments : 0);
      expect(closedOf(listedFiles)).toEqual({ A: 0, B: 0, C: listedFiles.length });
    } finally {
      for (const folder of made) await rm(folder, { recursive: true, force: true });
    }
  }, 240_000);
});
