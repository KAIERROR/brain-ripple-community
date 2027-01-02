// The files that a command changes in an authorized folder are kept (command-versions.ts): with the copies that only a Mac
// makes, and commands in the real sandbox. Made-up files in temporary folders.
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CommandKeeper, type KeptManifest } from '../../src/command-versions.ts';
import { forgetScope, scopePaths, sessionStore, unlimited } from '../../src/local-scope.ts';
import { macDisk } from '../../src/version-disk.ts';
import { entry } from '../linked-folders.ts';
import { task, tools } from '../task-folder-runs.ts';
import { inSandbox } from './in-sandbox.ts';

const execute = promisify(execFile);
let dir = '';
let folder = '';
beforeEach(async () => {
  expect(process.platform).toBe('darwin');
  expect(SandboxManager.isSupportedPlatform()).toBe(true);
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-macos-kept-')));
  folder = join(dir, 'app');
  for (const each of ['cwd', 'app/docs', 'app/empty/inner', 'app/node_modules']) await mkdir(join(dir, each), { recursive: true });
  for (const name of ['quote.txt', 'docs/price.txt', 'locked.txt', 'run.sh', 'node_modules/x']) await writeFile(join(folder, name), 'old ' + name);
  await chmod(join(folder, 'run.sh'), 0o751);
});
afterEach(async () => {
  if (!dir) return;
  await execute('/usr/bin/chflags', ['-R', 'nouchg', dir]);
  await rm(dir, { recursive: true, force: true });
});

const versions = () => join(dir, 'versions');
const bases = () => join(dir, 'version-bases');
function setup() {
  const list = [entry(folder)];
  const rows = list.map(({ id, path }) => ({ id, path, writable: true }));
  const input = { model: '', cwd: join(dir, 'cwd'), task: task(), tools: tools(),
    local: { key: 'k', conversationId: 'msg_1', sessions: sessionStore(join(dir, 's.json')), limits: unlimited, projectsRoot: join(dir, 'p'),
      folders: { list, agent: 'staff' as const, versions: versions(), bases: bases() } } };
  const keeper = new CommandKeeper({ taskId: 'tsk_1', versions: versions(), bases: bases(), folders: rows, now: () => Promise.resolve(rows),
    signal: new AbortController().signal, disk: macDisk, limits: { free: 0 } });
  return { keeper, run: (command: string) => inSandbox(input, `cd '${folder}'; { ${command}; } 2>/dev/null; echo done`), id: rows[0]?.id ?? '' };
}

/** As on some folders that the Mac makes: not even their owner may delete them. */
const keepFromDeleting = (path: string) => execute('/bin/chmod', ['+a', 'everyone deny delete', path]);

describe('on a Mac: what a command in the real sandbox changes', () => {
  it('what a command overwrites, deletes or moves away is kept, also a locked file, with its rights', async () => {
    await execute('/usr/bin/chflags', ['uchg', join(folder, 'locked.txt')]);
    const { keeper, run, id } = setup();
    expect(await keeper.willKeep(true)).toBe(true);
    expect(await keeper.before('use_1', true)).toBeUndefined();
    expect(await run('echo new > quote.txt; rm -r docs empty node_modules; mv run.sh other.sh; chflags nouchg locked.txt; rm -f locked.txt')).toContain('done');
    expect((await readdir(folder)).sort()).toEqual(['other.sh', 'quote.txt']);
    await keeper.after('use_1');
    await keeper.end(() => Promise.resolve(true));

    const [name = '', ...others] = (await readdir(join(versions(), id))).filter(each => each.endsWith('.json'));
    expect(others).toEqual([]);
    const manifest = JSON.parse(await readFile(join(versions(), id, name), 'utf8')) as KeptManifest;
    expect(manifest).toMatchObject({ commands: ['use_1'], sure: true });
    expect(manifest.entries.map(({ path }) => path).sort()).toEqual(['docs', 'docs/price.txt', 'empty', 'empty/inner', 'locked.txt', 'quote.txt', 'run.sh']);
    const at = join(versions(), id, name.slice(0, -'.json'.length));
    for (const each of ['quote.txt', 'docs/price.txt', 'locked.txt', 'run.sh']) expect(await readFile(join(at, each), 'utf8')).toBe('old ' + each);
    expect((await stat(join(at, 'run.sh'))).mode & 0o777).toBe(0o751);
    expect((await stat(join(at, 'empty', 'inner'))).isDirectory()).toBe(true);
    expect(await readdir(bases())).toEqual([]);
  });

  it('a command cannot read, change or delete what is kept, and changes its own folder', async () => {
    const { keeper, run, id } = setup();
    expect(await keeper.before('use_1', true)).toBeUndefined();
    await writeFile(join(folder, 'quote.txt'), 'new');
    await keeper.after('use_1');
    expect(await keeper.before('use_2', true)).toBeUndefined();
    const [base = ''] = await readdir(bases());
    const [stamp = ''] = (await readdir(join(versions(), id))).filter(each => !each.endsWith('.json'));
    const places = [join(bases(), base, id, 'docs', 'price.txt'), join(versions(), id, stamp, 'quote.txt')];
    const tries = places.flatMap(place => [`cat '${place}'`, `echo new > '${place}'`, `rm -f '${place}'`, `mv '${place}' taken`]);
    const all = [...tries, `rm -rf '${versions()}' '${bases()}'`, `mv '${versions()}' taken`, 'echo new > docs/price.txt'];
    expect((await run(all.map((each, at) => `( ${each} ) && echo 'worked: ${String(at)}'`).join('; '))).split('\n').filter(line => /worked|old/.test(line)))
      .toEqual(['worked: ' + String(all.length - 1)]);
    expect(await Promise.all(places.map(place => readFile(place, 'utf8')))).toEqual(['old docs/price.txt', 'old quote.txt']);
    await keeper.end(() => Promise.resolve(true));
  });

  it('a command puts a link in place of a folder: nothing where it leads changes, and the folder is kept', async () => {
    const outside = join(dir, 'outside');
    await mkdir(outside);
    for (const name of ['price.txt', 'more.txt']) await writeFile(join(outside, name), 'OUTSIDE');
    const { keeper, run, id } = setup();
    expect(await keeper.before('use_1', true)).toBeUndefined();
    expect(await run(`rm -r docs; ln -s '${outside}' docs`)).toContain('done');
    expect((await lstat(join(folder, 'docs'))).isSymbolicLink()).toBe(true);
    await keeper.after('use_1');
    expect(await keeper.before('use_2', true)).toBeUndefined();
    expect(await run('rm docs')).toContain('done');
    await keeper.after('use_2');
    await keeper.end(() => Promise.resolve(true));
    expect((await readdir(outside)).sort()).toEqual(['more.txt', 'price.txt']);
    for (const name of ['price.txt', 'more.txt']) expect(await readFile(join(outside, name), 'utf8')).toBe('OUTSIDE');
    const [stamp = ''] = (await readdir(join(versions(), id))).filter(each => !each.endsWith('.json')).sort();
    expect(await readFile(join(versions(), id, stamp, 'docs', 'price.txt'), 'utf8')).toBe('old docs/price.txt');
    expect(await readdir(bases())).toEqual([]);
  });

  it('a copy reads nothing outside the folder and writes nothing outside its base, also through a link', async () => {
    const [outside, base] = [join(dir, 'outside'), join(dir, 'base')];
    for (const each of [outside, base]) await mkdir(each);
    await writeFile(join(outside, 'key.txt'), 'OUTSIDE');
    await symlink(outside, join(folder, 'way'));
    await symlink(outside, join(base, 'way'));
    const copy = (names: string[], to: string) => macDisk.copy(folder, names, to, new AbortController().signal, { root: folder, base });
    await copy(['way/key.txt', 'quote.txt'], base);
    expect((await readdir(base)).sort()).toEqual(['quote.txt', 'way']);
    await copy(['run.sh'], join(base, 'way'));
    expect(await readdir(outside)).toEqual(['key.txt']);
  });

  it('a folder that nobody may delete does not keep the copy from being deleted', async () => {
    await keepFromDeleting(join(folder, 'docs'));
    const { keeper, id } = setup();
    expect(await keeper.before('use_1', true)).toBeUndefined();
    await writeFile(join(folder, 'docs', 'price.txt'), 'new');
    await keeper.after('use_1');
    await keeper.end(() => Promise.resolve(true));
    const [stamp = ''] = (await readdir(join(versions(), id))).filter(each => !each.endsWith('.json'));
    expect(await readFile(join(versions(), id, stamp, 'docs', 'price.txt'), 'utf8')).toBe('old docs/price.txt');
    expect(await readdir(bases())).toEqual([]);
    await execute('/bin/chmod', ['-N', join(folder, 'docs')]);
  });

  it('what a stopped Bridge left with locked files is deleted when the person leaves', async () => {
    const roots = { dataRoot: join(dir, 'data'), workRoot: join(dir, 'work'), projectsRoot: join(dir, 'p') };
    const { root } = scopePaths({ key: 'k' }, roots);
    const left = join(root, 'version-bases', 'one', 'docs');
    await mkdir(left, { recursive: true });
    await writeFile(join(left, 'locked.txt'), 'x');
    await execute('/usr/bin/chflags', ['uchg', join(left, 'locked.txt')]);
    await keepFromDeleting(left);
    await forgetScope('k', roots);
    await expect(stat(root)).rejects.toThrow('ENOENT');
  });
});
