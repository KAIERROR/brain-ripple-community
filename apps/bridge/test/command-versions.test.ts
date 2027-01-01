// The files that a command changes or deletes are kept (command-versions.ts). What a command does is done here by the
// test itself, between `before` and `after`.
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  adoptLeft, CommandKeeper, keepFailedText, takenBackText, type KeeperFolder, type KeeperOptions, type KeptManifest,
} from '../src/command-versions.ts';
import { pruneVersions } from '../src/folders.ts';
import { LeadsAway, placeIn, removeIn } from '../src/version-disk.ts';
import { plainDisk } from './plain-disk.ts';

let dir = '';
let folder = '';
/** The folder with the bases and the kept versions. */
let home = '';
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-command-versions-')));
  home = dir;
  folder = join(dir, 'app');
  await mkdir(join(folder, 'docs'), { recursive: true });
  await writeFile(join(folder, 'quote.txt'), 'first');
  await writeFile(join(folder, 'docs', 'price.txt'), 'plan');
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const versions = () => join(home, 'versions');
const bases = () => join(home, 'version-bases');
const rows = (): KeeperFolder[] => [{ id: 'fld_app', path: folder, writable: true }];
const keeper = (more: Partial<KeeperOptions> = {}) => new CommandKeeper({
  taskId: 'tsk_one', versions: versions(), bases: bases(), folders: rows(), now: () => Promise.resolve(rows()),
  signal: new AbortController().signal, disk: plainDisk(), synced: () => Promise.resolve(false), ...more,
});
const allGone = () => Promise.resolve(true);

/** One command: what it does, and that it ended. */
async function command(of: CommandKeeper, id: string, work: () => Promise<unknown>) {
  expect(await of.before(id, true)).toBeUndefined();
  await work();
  await of.after(id);
}

interface Kept { manifest: KeptManifest; stamp: string; at: string }
/** Every set of kept files, the oldest first. */
async function kept(id = 'fld_app'): Promise<Kept[]> {
  const names = await readdir(join(versions(), id)).catch(() => []);
  const all = await Promise.all(names.filter(name => name.endsWith('.json')).map(async (name) => {
    const stamp = name.slice(0, -'.json'.length);
    return { stamp, at: join(versions(), id, stamp), manifest: JSON.parse(await readFile(join(versions(), id, name), 'utf8')) as KeptManifest };
  }));
  return all.sort((a, b) => a.manifest.at.localeCompare(b.manifest.at));
}
/** The contents of every kept version of one file. */
async function textsOf(path: string) {
  const found = await Promise.all((await kept()).map(({ at }) => readFile(join(at, path), 'utf8').catch(() => undefined)));
  return found.filter(text => text !== undefined).sort();
}

describe('what a command changes or deletes', () => {
  it('a file that was overwritten, deleted or moved away is kept as it was', async () => {
    await writeFile(join(folder, 'moved.txt'), 'moved');
    const one = keeper();
    await command(one, 'use_1', async () => {
      await writeFile(join(folder, 'quote.txt'), 'second');
      await rm(join(folder, 'docs', 'price.txt'));
      await rename(join(folder, 'moved.txt'), join(dir, 'elsewhere.txt'));
    });
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect(await textsOf('docs/price.txt')).toEqual(['plan']);
    expect(await textsOf('moved.txt')).toEqual(['moved']);
    const [only, ...others] = await kept();
    expect(others).toEqual([]);
    expect(only?.manifest).toMatchObject({ version: 1, task: 'tsk_one', commands: ['use_1'], sure: true });
    expect(only?.manifest.entries.map(({ path, gone }) => [path, gone]).sort()).toEqual([
      ['docs/price.txt', true], ['moved.txt', true], ['quote.txt', false]]);
  });

  it('nothing is kept of a command that changes nothing or only adds files', async () => {
    const one = keeper();
    await command(one, 'use_1', () => Promise.resolve());
    await command(one, 'use_2', () => writeFile(join(folder, 'new.txt'), 'new'));
    await one.end(allGone);
    expect(await kept()).toEqual([]);
    expect(await readdir(bases())).toEqual([]);
  });

  it('what a person changed and added between two commands is kept when the second one deletes it', async () => {
    const one = keeper();
    await command(one, 'use_1', () => Promise.resolve());
    await writeFile(join(folder, 'quote.txt'), 'by a person');
    await writeFile(join(folder, 'contract.txt'), 'contract');
    await command(one, 'use_2', async () => {
      await rm(join(folder, 'quote.txt'));
      await rm(join(folder, 'contract.txt'));
    });
    expect(await textsOf('quote.txt')).toEqual(['by a person', 'first']);
    expect(await textsOf('contract.txt')).toEqual(['contract']);
    // The first of them was changed while no command ran.
    expect((await kept()).map(({ manifest }) => [manifest.commands, manifest.sure])).toEqual([[[], false], [['use_2'], true]]);
  });

  it('a file that was changed after the card came and before the yes is kept as it was at the yes', async () => {
    const one = keeper();
    expect(await one.willKeep(true)).toBe(true);
    await writeFile(join(folder, 'quote.txt'), 'changed while the card waited');
    await command(one, 'use_1', () => rm(join(folder, 'quote.txt')));
    expect(await textsOf('quote.txt')).toEqual(['changed while the card waited']);
  });

  it('two commands that change the same file leave two versions of it', async () => {
    const one = keeper();
    await command(one, 'use_1', () => writeFile(join(folder, 'quote.txt'), 'second'));
    await command(one, 'use_2', () => writeFile(join(folder, 'quote.txt'), 'third'));
    expect(await textsOf('quote.txt')).toEqual(['first', 'second']);
  });

  it('two that change only the same file further down leave two versions of it', async () => {
    const one = keeper();
    await command(one, 'use_1', () => writeFile(join(folder, 'docs', 'price.txt'), 'second'));
    await command(one, 'use_2', () => writeFile(join(folder, 'docs', 'price.txt'), 'third'));
    expect(await one.willKeep(true)).toBe(true);
    expect(await textsOf('docs/price.txt')).toEqual(['plan', 'second']);
  });

  it('a change is found also when the size and the time are the same as before', async () => {
    const time = new Date('2026-01-02T03:04:05Z');
    await utimes(join(folder, 'quote.txt'), time, time);
    const one = keeper();
    await command(one, 'use_1', async () => {
      // The clock of a file system may go in steps.
      await sleep(50);
      await writeFile(join(folder, 'quote.txt'), 'FIRST');
      await utimes(join(folder, 'quote.txt'), time, time);
    });
    expect(await textsOf('quote.txt')).toEqual(['first']);
  });

  it('empty folders, links and the rights of a program are kept', async () => {
    await mkdir(join(folder, '.git', 'refs', 'tags'), { recursive: true });
    await writeFile(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(folder, 'run.sh'), '#!/bin/sh\n');
    await chmod(join(folder, 'run.sh'), 0o751);
    await writeFile(join(dir, 'outside.txt'), 'OUTSIDE');
    await symlink(join(dir, 'outside.txt'), join(folder, 'link'));
    const one = keeper();
    await command(one, 'use_1', async () => {
      for (const name of ['.git', 'run.sh', 'link']) await rm(join(folder, name), { recursive: true });
    });
    const [{ at, manifest } = { at: '', manifest: undefined }] = await kept();
    expect((await stat(join(at, '.git', 'refs', 'tags'))).isDirectory()).toBe(true);
    expect(await readFile(join(at, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
    expect((await stat(join(at, 'run.sh'))).mode & 0o777).toBe(0o751);
    expect((await lstat(join(at, 'link'))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(at, 'link'))).toBe(join(dir, 'outside.txt'));
    expect(manifest?.entries).toContainEqual({ path: 'run.sh', kind: 'file', mode: 0o751, gone: true });
    expect(manifest?.entries.map(({ path }) => path)).toContain('.git/refs/tags');
  });

  it('nobody but the person can open the folder with the kept files', async () => {
    const one = keeper();
    await command(one, 'use_1', () => rm(join(folder, 'quote.txt')));
    for (const each of [versions(), join(versions(), 'fld_app'), bases()]) expect((await stat(each)).mode & 0o777).toBe(0o700);
  });

  it('node_modules and a folder that the command may not write to are left out, and a folder in it that it may is not', async () => {
    const closed = join(folder, 'closed');
    const open = join(closed, 'open');
    for (const each of [open, join(folder, 'node_modules', 'one')]) await mkdir(each, { recursive: true });
    await writeFile(join(folder, 'node_modules', 'one', 'index.js'), 'x');
    await writeFile(join(closed, 'secret.txt'), 'x');
    await writeFile(join(open, 'notes.txt'), 'notes');
    const all = [...rows(), { id: 'fld_closed', path: closed, writable: false }, { id: 'fld_open', path: open, writable: true }];
    const one = keeper({ folders: all, now: () => Promise.resolve(all) });
    expect(await one.before('use_1', true)).toBeUndefined();
    const [base = ''] = await readdir(bases());
    expect((await readdir(join(bases(), base))).sort()).toEqual(['fld_app', 'fld_open', 'owner.json']);
    expect((await readdir(join(bases(), base, 'fld_app'))).sort()).toEqual(['docs', 'quote.txt']);
    await rm(join(open, 'notes.txt'));
    await one.after('use_1');
    expect((await kept('fld_open')).map(({ manifest }) => manifest.entries.map(({ path }) => path))).toEqual([['notes.txt']]);
    expect(await kept()).toEqual([]);
  });
});

describe('several commands at once, and commands in the background', () => {
  it('the original is kept when the next command starts while one in the background is halfway through', async () => {
    const one = keeper();
    expect(await one.before('use_1', true)).toBeUndefined();
    await one.after('use_1', true);
    await writeFile(join(folder, 'quote.txt'), 'half');
    await command(one, 'use_2', () => Promise.resolve());
    await writeFile(join(folder, 'quote.txt'), 'all of it');
    await one.after('use_1');
    expect(await textsOf('quote.txt')).toEqual(['first', 'half']);
    // It may have been the one in the background, and nobody can tell for sure.
    expect((await kept())[0]?.manifest).toMatchObject({ commands: ['use_1'], sure: false });
  });

  it('two that end at the same moment leave whole files, and both are named', async () => {
    const big = 'x'.repeat(200_000);
    for (let n = 0; n < 50; n += 1) await writeFile(join(folder, 'docs', String(n)), big + String(n));
    const one = keeper();
    expect(await Promise.all([one.before('use_1', true), one.before('use_2', true)])).toEqual([undefined, undefined]);
    expect(await readdir(bases())).toHaveLength(1);
    for (let n = 0; n < 50; n += 1) await writeFile(join(folder, 'docs', String(n)), 'new');
    await Promise.all([one.after('use_1'), one.after('use_2')]);
    for (let n = 0; n < 50; n += 1) expect(await textsOf('docs/' + String(n))).toEqual([big + String(n)]);
    expect((await kept())[0]?.manifest).toMatchObject({ commands: ['use_1', 'use_2'], sure: false });
  });

  it('two tasks in the same folder: the one that ends first takes nothing from the other', async () => {
    const [one, two] = [keeper(), keeper({ taskId: 'tsk_two' })];
    expect(await one.before('use_1', true)).toBeUndefined();
    expect(await two.before('use_2', true)).toBeUndefined();
    expect(await readdir(bases())).toHaveLength(2);
    await one.end(allGone);
    await adoptLeft(bases(), versions(), plainDisk());
    expect(await readdir(bases())).toHaveLength(1);
    await writeFile(join(folder, 'quote.txt'), 'second');
    await two.after('use_2');
    expect(await textsOf('quote.txt')).toEqual(['first']);
    await two.end(allGone);
    expect(await readdir(bases())).toEqual([]);
  });
});

describe('the end of a task', () => {
  it('a command that was stopped, and never said that it ended: what it changed is kept', async () => {
    const one = keeper();
    expect(await one.before('use_1', true)).toBeUndefined();
    await one.end(async () => {
      // Its programs are still ending.
      await rm(join(folder, 'quote.txt'));
      return true;
    });
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect((await kept())[0]?.manifest.commands).toEqual(['use_1']);
    expect(await readdir(bases())).toEqual([]);
  });

  it('when the last look fails, all of the base is kept, and the next clean-up does not delete it', async () => {
    const one = keeper();
    expect(await one.before('use_1', true)).toBeUndefined();
    const old = new Date(Date.now() - 30 * 86_400_000);
    await utimes(join(bases(), (await readdir(bases()))[0] ?? '', 'fld_app'), old, old);
    await rm(join(folder, 'quote.txt'));
    await one.end(() => Promise.reject(new Error('ps failed')));
    await pruneVersions(versions());
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect((await kept())[0]?.manifest).toMatchObject({ whole: true, commands: ['use_1'], entries: [] });
    expect(await readdir(bases())).toEqual([]);
  });

  it('when one folder cannot be looked at any more in the last look, all of the base is kept', async () => {
    let broken = false;
    const one = keeper({ disk: plainDisk({ place: (_, path) => {
      if (broken) throw new Error('the disk went away');
      return path;
    } }) });
    await command(one, 'use_1', () => Promise.resolve());
    broken = true;
    await one.end(allGone);
    expect((await kept()).map(({ manifest }) => manifest.whole)).toEqual([true]);
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect(await textsOf('docs/price.txt')).toEqual(['plan']);
    expect(await readdir(bases())).toEqual([]);
  });

  it('when an old file cannot be moved to the kept ones, all of the base is kept', async () => {
    const one = keeper();
    expect(await one.before('use_1', true)).toBeUndefined();
    // Nothing is there to move.
    await rm(join(bases(), (await readdir(bases()))[0] ?? '', 'fld_app', 'quote.txt'));
    await rm(join(folder, 'quote.txt'));
    await one.after('use_1');
    expect(await one.willKeep(true)).toBe(false);
    await one.end(allGone);
    expect((await kept()).filter(({ manifest }) => manifest.whole)).toHaveLength(1);
    expect(await textsOf('docs/price.txt')).toEqual(['plan']);
    expect(await readdir(bases())).toEqual([]);
  });

  it('when a program of the task may still run, all of the base is kept', async () => {
    const one = keeper();
    expect(await one.before('use_1', true)).toBeUndefined();
    await one.after('use_1', true);
    await one.end(() => Promise.resolve(false));
    expect((await kept()).at(-1)?.manifest.whole).toBe(true);
    expect(await textsOf('quote.txt')).toEqual(['first']);
  });

  it('a task without a command leaves nothing behind', async () => {
    const one = keeper();
    expect(await one.willKeep(true)).toBe(true);
    await one.end(() => Promise.reject(new Error('nobody asks')));
    expect(await readdir(dir)).toEqual(['app']);
  });

  it('kept files are deleted after 7 days, with what is noted about them', async () => {
    const one = keeper();
    await command(one, 'use_1', () => rm(join(folder, 'quote.txt')));
    await pruneVersions(versions());
    expect(await textsOf('quote.txt')).toEqual(['first']);
    await pruneVersions(versions(), undefined, Date.now() + 8 * 86_400_000);
    expect(await readdir(join(versions(), 'fld_app'))).toEqual([]);
  });
});

describe('what a Bridge that ended left behind', () => {
  const gonePid = 2 ** 30;
  async function left(name: string, owner?: { pid: number }) {
    await mkdir(join(bases(), name, 'fld_app'), { recursive: true });
    await writeFile(join(bases(), name, 'fld_app', 'quote.txt'), name);
    if (owner) await writeFile(join(bases(), name, 'owner.json'), JSON.stringify({ ...owner, task: 'tsk_old' }));
  }

  it('is kept as a whole when its Bridge is gone, and stays when that one still runs', async () => {
    await left('gone', { pid: gonePid });
    await left('running', { pid: process.ppid });
    await adoptLeft(bases(), versions(), plainDisk());
    expect(await readdir(bases())).toEqual(['running']);
    expect(await textsOf('quote.txt')).toEqual(['gone']);
    expect((await kept())[0]?.manifest).toMatchObject({ task: 'tsk_old', commands: [], whole: true });
  });

  it('one without an owner is left alone for an hour', async () => {
    await left('new');
    await adoptLeft(bases(), versions(), plainDisk());
    expect(await readdir(bases())).toEqual(['new']);
    await adoptLeft(bases(), versions(), plainDisk(), Date.now() + 2 * 60 * 60_000);
    expect(await readdir(bases())).toEqual([]);
    expect(await textsOf('quote.txt')).toEqual(['new']);
  });

  it('one that was compared to the end is only deleted', async () => {
    await left('old.done', { pid: gonePid });
    await adoptLeft(bases(), versions(), plainDisk());
    expect(await readdir(bases())).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it('a new task has a base of its own and does not touch it', async () => {
    await left('tsk_one-left', { pid: process.ppid });
    const one = keeper();
    await command(one, 'use_1', () => writeFile(join(folder, 'quote.txt'), 'second'));
    await one.end(allGone);
    expect(await readdir(bases())).toEqual(['tsk_one-left']);
    expect(await readFile(join(bases(), 'tsk_one-left', 'fld_app', 'quote.txt'), 'utf8')).toBe('tsk_one-left');
  });
});

describe('what the card says, and what happens when it cannot be kept', () => {
  it('nothing is said when the command can write to no authorized folder', async () => {
    const read = [{ id: 'fld_app', path: folder, writable: false }];
    const one = keeper({ folders: read, now: () => Promise.resolve(read) });
    expect(await one.willKeep(true)).toBeUndefined();
    expect(await one.before('use_1', false)).toBeUndefined();
    expect(await readdir(dir)).toEqual(['app']);
  });

  it.each([
    ['on a system that cannot copy like this', { disk: undefined }],
    ['on another disk', { disk: plainDisk({ shares: () => Promise.resolve(false) }) }],
    ['in a synced folder', { synced: () => Promise.resolve(true) }],
    ['with too many files', { limits: { files: 2 } }],
    ['with too little space', { disk: plainDisk({ free: () => Promise.resolve(1) }) }],
    ['with a file that is not on this disk', { disk: plainDisk({ whole: () => false }) }],
    ['with a disk that does not answer', { limits: { firstMs: 50 }, disk: plainDisk({ shares: () => new Promise(() => undefined) }) }],
  ] satisfies [string, Partial<KeeperOptions>][])('%s: not everything is kept', async (_, more) => {
    expect(await keeper(more).willKeep(true)).toBe(false);
  });

  it('a disk that does not answer: the command does not wait for it forever', async () => {
    const one = keeper({ limits: { firstMs: 50 }, disk: plainDisk({ shares: () => new Promise(() => undefined) }) });
    expect(await Promise.race([one.before('use_1', true), sleep(10_000, 'still waiting')])).toBe(keepFailedText);
    expect(await one.before('use_1', false)).toBeUndefined();
  });

  it('without a sandbox nothing is promised, and what can be kept is kept all the same', async () => {
    const one = keeper();
    expect(await one.willKeep(false)).toBe(false);
    expect(await one.before('use_1', false)).toBeUndefined();
    await rm(join(folder, 'quote.txt'));
    await one.after('use_1');
    expect(await textsOf('quote.txt')).toEqual(['first']);
  });

  it('too many files after the card said yes: the command does not run, and the next card says no', async () => {
    const one = keeper({ limits: { files: 5 } });
    expect(await one.willKeep(true)).toBe(true);
    for (let n = 0; n < 10; n += 1) await writeFile(join(folder, String(n)), 'x');
    expect(await one.before('use_1', true)).toBe(keepFailedText);
    expect(await one.willKeep(true)).toBe(false);
    expect(await one.before('use_2', false)).toBeUndefined();
    await one.end(allGone);
    expect(await readdir(bases())).toEqual([]);
  });

  it('two cards said yes, and then one of the folders cannot be kept: neither command runs', async () => {
    const other = join(dir, 'other');
    await mkdir(other);
    const all = [...rows(), { id: 'fld_other', path: other, writable: true }];
    let synced = false;
    const one = keeper({ folders: all, now: () => Promise.resolve(all), synced: path => Promise.resolve(synced && path === other) });
    expect([await one.willKeep(true), await one.willKeep(true)]).toEqual([true, true]);
    synced = true;
    expect(await one.before('use_1', true)).toBe(keepFailedText);
    expect(await one.before('use_2', true)).toBe(keepFailedText);
    expect(await one.before('use_3', false)).toBeUndefined();
  });

  it('the same later in the task: what was kept until then stays', async () => {
    const one = keeper({ limits: { files: 5 } });
    await command(one, 'use_1', () => writeFile(join(folder, 'quote.txt'), 'second'));
    for (let n = 0; n < 10; n += 1) await writeFile(join(folder, String(n)), 'x');
    expect(await one.before('use_2', true)).toBe(keepFailedText);
    expect(await one.willKeep(true)).toBe(false);
    expect(await textsOf('quote.txt')).toEqual(['first']);
  });

  it('a command that makes too many files itself: what it deleted is kept', async () => {
    const one = keeper({ limits: { files: 5 } });
    await command(one, 'use_1', async () => {
      for (let n = 0; n < 10; n += 1) await writeFile(join(folder, String(n)), 'x');
      await rm(join(folder, 'quote.txt'));
    });
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect(await one.willKeep(true)).toBe(false);
  });

  it('too many files, and then a command in the background deletes an old one: the end of the task still keeps it', async () => {
    const one = keeper({ limits: { files: 5 } });
    expect(await one.before('use_1', true)).toBeUndefined();
    await one.after('use_1', true);
    for (let n = 0; n < 10; n += 1) await writeFile(join(folder, String(n)), 'x');
    expect(await one.before('use_2', false)).toBeUndefined();
    await one.after('use_2');
    await rm(join(folder, 'quote.txt'));
    await one.end(allGone);
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect(await readdir(bases())).toEqual([]);
  });

  it('a copy that fails: the command does not run when its card promised it, and runs when it did not', async () => {
    const disk = plainDisk({ copy: () => Promise.resolve() });
    expect(await keeper({ disk }).before('use_1', true)).toBe(keepFailedText);
    expect(await keeper({ disk }).before('use_1', false)).toBeUndefined();
    expect((await readdir(folder)).sort()).toEqual(['docs', 'quote.txt']);
  });

  it('a folder that is taken back while a command runs: what it changed is kept, and nothing new is copied', async () => {
    let given = rows();
    const one = keeper({ now: () => Promise.resolve(given) });
    await command(one, 'use_1', async () => {
      await writeFile(join(folder, 'quote.txt'), 'second');
      given = [];
    });
    expect(await textsOf('quote.txt')).toEqual(['first']);
    const [base = ''] = await readdir(bases());
    expect(await readdir(join(bases(), base, 'fld_app'))).toEqual(['docs']);
  });

  it('a folder that was taken back: the command does not run, and nothing is copied', async () => {
    let given = rows();
    const one = keeper({ now: () => Promise.resolve(given) });
    expect(await one.willKeep(true)).toBe(true);
    given = [];
    expect(await one.before('use_1', true)).toBe(takenBackText);
    given = rows().map(row => ({ ...row, writable: false }));
    expect(await one.before('use_1', true)).toBe(takenBackText);
    expect(await readdir(dir)).toEqual(['app']);
  });

  it('a folder that is taken back during the copy: the command does not run', async () => {
    let given = rows();
    const copy = plainDisk();
    const one = keeper({ now: () => Promise.resolve(given), disk: { ...copy, copy: async (...args) => { given = []; await copy.copy(...args); } } });
    expect(await one.before('use_1', true)).toBe(takenBackText);
  });

  it('a task that is stopped during the copy: the command does not run, and no base is left', async () => {
    const over = new AbortController();
    const copy = plainDisk();
    const one = keeper({ signal: over.signal, disk: { ...copy, copy: async (...args) => { over.abort(); await copy.copy(...args); } } });
    expect(await one.before('use_1', true)).toBe(keepFailedText);
    expect(await readdir(bases())).toEqual([]);
  });
});

/** Everything in `at`, with what is in the files. */
async function allIn(at: string) {
  const found: Record<string, string> = {};
  for (const each of await readdir(at, { recursive: true, withFileTypes: true })) {
    const path = join(each.parentPath, each.name);
    found[path] = each.isFile() ? await readFile(path, 'utf8') : '';
  }
  return found;
}
/** A folder that is not authorized, with the same names in it as in the folder `path` of the authorized one, and more. */
async function outsideLike(path: string) {
  const outside = join(dir, 'outside');
  await cp(join(folder, path), outside, { recursive: true });
  for (const at of ['', ...Object.keys(await allIn(outside)).filter(each => !each.endsWith('.txt')).map(each => each.slice(outside.length))]) {
    await writeFile(join(outside, at, 'price.txt'), 'OUTSIDE');
    await writeFile(join(outside, at, 'more.txt'), 'OUTSIDE');
  }
  return outside;
}

describe('a link in place of a folder', () => {
  beforeEach(async () => {
    for (const at of ['docs/inner', 'docs/inner/deep', 'docs/inner/deep/last']) {
      await mkdir(join(folder, at));
      await writeFile(join(folder, at, 'price.txt'), 'plan');
    }
  });

  it.each(['docs', 'docs/inner', 'docs/inner/deep'])('%s becomes one before it is copied: nothing where it leads is lost, and the link is kept', async (path) => {
    const outside = await outsideLike(path);
    const there = await allIn(outside);
    expect(Object.keys(there).length).toBeGreaterThan(3);
    const copy = plainDisk();
    let first = true;
    const one = keeper({ disk: { ...copy, copy: async (...args) => {
      if (first) {
        await rename(join(folder, path), join(dir, 'away'));
        await symlink(outside, join(folder, path));
      }
      first = false;
      await copy.copy(...args);
    } } });
    await command(one, 'use_1', () => Promise.resolve());
    await command(one, 'use_2', () => rm(join(folder, path)));
    await one.end(allGone);
    expect(await allIn(outside)).toEqual(there);
    const all = await kept();
    expect(all.map(({ manifest }) => manifest.entries.map(each => [each.path, each.kind]))).toEqual([[[path, 'link']]]);
    expect(await readlink(join(all[0]?.at ?? '', path))).toBe(outside);
    expect(await readdir(bases())).toEqual([]);
  });

  it('it cannot be deleted from a copy that was stopped: nothing where it leads is deleted', async () => {
    const outside = await outsideLike('docs');
    const there = await allIn(outside);
    const over = new AbortController();
    const copy = plainDisk();
    let closed = '';
    const one = keeper({ signal: over.signal, disk: { ...copy, copy: async (from, names, to, ...rest) => {
      await rename(join(folder, 'docs'), join(dir, 'away'));
      await symlink(outside, join(folder, 'docs'));
      await copy.copy(from, names, to, ...rest);
      closed = to;
      await chmod(to, 0o500);
      over.abort();
    } } });
    expect(await one.before('use_1', true)).toBe(keepFailedText);
    // Gone when the test runs as root, who may delete it all the same.
    await chmod(closed, 0o700).catch(() => undefined);
    expect(await allIn(outside)).toEqual(there);
  });

  it('one that a command without a sandbox made in the copy itself: nothing where it leads is moved, replaced or deleted', async () => {
    const outside = await outsideLike('docs');
    await writeFile(join(outside, 'new.txt'), 'OUTSIDE');
    const there = await allIn(outside);
    const one = keeper();
    expect(await one.before('use_1', false)).toBeUndefined();
    const [base = ''] = await readdir(bases());
    await rm(join(bases(), base, 'fld_app', 'docs'), { recursive: true });
    await symlink(outside, join(bases(), base, 'fld_app', 'docs'));
    await rm(join(folder, 'docs', 'inner'), { recursive: true });
    await rm(join(folder, 'docs', 'price.txt'));
    await writeFile(join(folder, 'docs', 'new.txt'), 'new');
    await one.after('use_1');
    expect(await one.willKeep(true)).toBe(false);
    await one.end(allGone);
    expect(await allIn(outside)).toEqual(there);
  });

  it('a path through one is refused, and the link itself is deleted without what it leads to', async () => {
    const outside = await outsideLike('docs');
    const there = await allIn(outside);
    const top = join(dir, 'top');
    await mkdir(join(top, 'a'), { recursive: true });
    await symlink(outside, join(top, 'a', 'link'));
    await symlink(top, join(dir, 'other-top'));
    expect(await placeIn(top, 'a/link')).toBe(join(top, 'a', 'link'));
    for (const path of ['a/link/price.txt', 'a/link/inner/price.txt']) {
      await expect(placeIn(top, path)).rejects.toThrow(LeadsAway);
      await expect(removeIn(top, path, plainDisk())).rejects.toThrow(LeadsAway);
    }
    await expect(placeIn(join(dir, 'other-top'), 'a')).rejects.toThrow(LeadsAway);
    await removeIn(top, 'a/link', plainDisk());
    expect(await readdir(join(top, 'a'))).toEqual([]);
    expect(await allIn(outside)).toEqual(there);
  });
});

describe('a link in place of a base, or of a folder around the bases or the kept versions', () => {
  /** A folder that is not authorized, and looks like a base of a Bridge that still runs, or like the kept versions. */
  async function outsideBase() {
    const outside = join(dir, 'outside');
    for (const at of ['fld_app/docs', 'old/fld_app', 'old.done']) await mkdir(join(outside, at), { recursive: true });
    for (const at of ['quote.txt', 'fld_app/quote.txt', 'fld_app/docs/price.txt', 'old/quote.txt', 'old/fld_app/quote.txt', 'old.done/quote.txt']) {
      await writeFile(join(outside, at), 'OUTSIDE');
    }
    await writeFile(join(outside, 'owner.json'), JSON.stringify({ pid: process.ppid, task: 'tsk_old' }));
    return outside;
  }
  const later = () => Date.now() + 2 * 60 * 60_000;
  async function leftBase() {
    await mkdir(join(bases(), 'left', 'fld_app'), { recursive: true });
    await writeFile(join(bases(), 'left', 'fld_app', 'quote.txt'), 'left');
  }

  it('in place of one that was left behind: only the link goes, and the others are kept', async () => {
    const outside = await outsideBase();
    const there = await allIn(outside);
    await leftBase();
    for (const name of ['link', 'link.done']) await symlink(outside, join(bases(), name));
    await adoptLeft(bases(), versions(), plainDisk(), later());
    expect(await allIn(outside)).toEqual(there);
    expect(await readdir(bases())).toEqual([]);
    expect(await textsOf('quote.txt')).toEqual(['left']);
  });

  it('in place of the folder with all bases: nothing where it leads is moved or deleted', async () => {
    const outside = await outsideBase();
    const there = await allIn(outside);
    await symlink(outside, bases());
    await adoptLeft(bases(), versions(), plainDisk(), later());
    expect(await allIn(outside)).toEqual(there);
    expect(await readdir(dir)).not.toContain('versions');
  });

  it('in place of the base of a task that runs: nothing where it leads is moved or deleted, and at the end only the link goes', async () => {
    const outside = await outsideBase();
    const there = await allIn(outside);
    const one = keeper();
    expect(await one.before('use_1', false)).toBeUndefined();
    const base = join(bases(), (await readdir(bases()))[0] ?? '');
    await rename(base, join(dir, 'away'));
    await symlink(outside, base);
    await rm(join(folder, 'quote.txt'));
    await one.after('use_1');
    expect(await allIn(outside)).toEqual(there);
    await one.end(() => Promise.resolve(false));
    expect(await allIn(outside)).toEqual(there);
    expect(await readdir(bases())).toEqual([]);
  });

  it.each(['version-bases', 'versions', 'versions/fld_app'])('%s is one: the card does not say that the files are kept, and a command with a yes does not run', async (path) => {
    const outside = await outsideBase();
    const there = await allIn(outside);
    await mkdir(versions());
    if (path === 'versions') await rm(versions(), { recursive: true });
    await symlink(outside, join(dir, path));
    expect(await keeper().willKeep(true)).toBe(false);
    expect(await keeper().before('use_1', true)).toBe(keepFailedText);
    expect(await allIn(outside)).toEqual(there);
  });

  it.each(['versions', 'versions/fld_app'])('%s becomes one while a command runs: nothing goes where it leads, and what was kept waits for the next task', async (path) => {
    const outside = await outsideBase();
    const there = await allIn(outside);
    const one = keeper();
    expect(await one.before('use_1', true)).toBeUndefined();
    await mkdir(versions(), { recursive: true });
    if (path === 'versions') await rm(versions(), { recursive: true });
    await symlink(outside, join(dir, path));
    await rm(join(folder, 'quote.txt'));
    await one.after('use_1');
    expect(await one.willKeep(true)).toBe(false);
    await one.end(allGone);
    expect(await allIn(outside)).toEqual(there);
    await rm(join(dir, path));
    await adoptLeft(bases(), versions(), plainDisk());
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect(await readdir(bases())).toEqual([]);
  });
});

describe('a link in place of another folder on the way to the bases and the kept versions', () => {
  beforeEach(async () => {
    home = join(dir, 'data', 'scopes', 'key');
    await mkdir(home, { recursive: true });
  });
  const cases = [['one', 'data/scopes'], ['two', 'data/scopes/key']] as const;
  const outside = () => join(dir, 'outside');
  /** Moves the folder outside, with all that is in it, and puts a link to it in its place. Gives what is there. */
  async function linkInPlaceOf(path: string) {
    await rename(join(dir, path), outside());
    await symlink(outside(), join(dir, path));
    return await allIn(outside());
  }

  it.each(cases)('case %s: nothing that was left behind where it leads is moved or deleted', async (_, path) => {
    for (const name of ['left', 'old.done']) {
      await mkdir(join(bases(), name, 'fld_app'), { recursive: true });
      await writeFile(join(bases(), name, 'fld_app', 'quote.txt'), 'OUTSIDE');
    }
    const there = await linkInPlaceOf(path);
    await adoptLeft(bases(), versions(), plainDisk(), Date.now() + 2 * 60 * 60_000);
    expect(await allIn(outside())).toEqual(there);
  });

  it.each(cases)('case %s: the card does not say that the files are kept, and a command with a yes does not run', async (_, path) => {
    const there = await linkInPlaceOf(path);
    expect(await keeper().willKeep(true)).toBe(false);
    expect(await keeper().before('use_1', true)).toBe(keepFailedText);
    expect(await allIn(outside())).toEqual(there);
  });

  it.each(cases)('case %s, while a command runs: nothing changes where it leads, and what was kept waits for the next task', async (_, path) => {
    const one = keeper();
    expect(await one.before('use_1', true)).toBeUndefined();
    const there = await linkInPlaceOf(path);
    await rm(join(folder, 'quote.txt'));
    await writeFile(join(folder, 'new.txt'), 'new');
    await one.after('use_1');
    expect(await allIn(outside())).toEqual(there);
    await one.end(allGone);
    expect(await allIn(outside())).toEqual(there);
    await rm(join(dir, path));
    await rename(outside(), join(dir, path));
    await adoptLeft(bases(), versions(), plainDisk());
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect(await readdir(bases())).toEqual([]);
  });

  it('one that may be there is fine: what a command deletes is kept', async () => {
    await linkInPlaceOf('data');
    const one = keeper();
    expect(await one.willKeep(true)).toBe(true);
    await command(one, 'use_1', () => rm(join(folder, 'quote.txt')));
    await one.end(allGone);
    expect(await textsOf('quote.txt')).toEqual(['first']);
    expect(await readdir(bases())).toEqual([]);
  });
});

describe('a folder that changes while it is copied', () => {
  it('a file that changed after it was listed is copied again', async () => {
    const copy = plainDisk();
    let first = true;
    const one = keeper({ disk: { ...copy, copy: async (...args) => {
      if (first) await writeFile(join(folder, 'quote.txt'), 'changed meanwhile');
      first = false;
      await copy.copy(...args);
    } } });
    await command(one, 'use_1', () => rm(join(folder, 'quote.txt')));
    expect(await textsOf('quote.txt')).toEqual(['changed meanwhile']);
  });

  it('a folder that became a link after it was listed: nothing from where it leads is kept', async () => {
    const outside = join(dir, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'price.txt'), 'OUTSIDE');
    await writeFile(join(outside, 'key.txt'), 'OUTSIDE');
    const copy = plainDisk();
    let first = true;
    const one = keeper({ disk: { ...copy, copy: async (from, names, to, ...rest) => {
      if (!first) { await copy.copy(from, names, to, ...rest); return; }
      first = false;
      // As if the folder was a link only while cp was in it: cp made a folder with what is in the other one.
      await copy.copy(from, names.filter(name => name !== 'docs'), to, ...rest);
      await copy.copy(dir, ['outside'], to, ...rest);
      await rename(join(to, 'outside'), join(to, 'docs'));
    } } });
    expect(await one.before('use_1', true)).toBeUndefined();
    const [base = ''] = await readdir(bases());
    expect(await readdir(join(bases(), base, 'fld_app', 'docs'))).toEqual(['price.txt']);
    expect(await readFile(join(bases(), base, 'fld_app', 'docs', 'price.txt'), 'utf8')).toBe('plan');
  });

  it('a folder that is there, and its number leads nowhere: the card does not say that everything is kept', async () => {
    const one = keeper({ disk: plainDisk({ place: (_, path) => path.endsWith('docs') ? path + '-not-there' : path }) });
    expect(await one.willKeep(true)).toBe(false);
  });

  it('a folder that cannot be read: its files do not count as deleted, and at the end all of the base is kept', async () => {
    let unreadable = false;
    const one = keeper({ disk: plainDisk({ place: (_, path) => unreadable && path.endsWith('docs') ? '/' + 'x'.repeat(5000) : path }) });
    await command(one, 'use_1', () => { unreadable = true; return Promise.resolve(); });
    expect(await kept()).toEqual([]);
    expect(await one.willKeep(true)).toBe(false);
    await one.end(allGone);
    expect((await kept()).map(({ manifest }) => manifest.whole)).toEqual([true]);
    expect(await textsOf('docs/price.txt')).toEqual(['plan']);
  });
});
