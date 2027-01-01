import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { locate, projectCheck, sharedFolders } from '../src/launch-projects.ts';
import { CannotWalk, realDisk, type Disk, type WritableFolder } from '../src/path-walk.ts';

let dir = '';
const at = (path: string) => join(dir, path);
const dataEndings = ['db', 'sqlite', 'sqlite3', 'csv', 'tsv', 'txt', 'md', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'xlsx', 'docx', 'pptx', 'jsonl', 'parquet'];
const marks = ['package.json', 'pyproject.toml', 'setup.py', '.venv', '.git'];
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-projects-')));
  for (const folder of [
    'home/.git', 'home/notes', 'home/plain/deep', 'home/weather/lib', 'home/weather/build', 'home/tools/srv', 'home/tools/other', 'home/loose/other',
    'home/bot/.venv/bin', 'home/bot/.venv/lib', 'home/bin', 'home/pkg/dist', 'home/pkg/lib', 'home/app/lib', 'home/Documents/proj',
    'home/linked/sub/deep', 'home/node_modules/one', 'node_modules', 'python/bin', 'writable', 'alias/node_modules', ...marks.map(mark => 'home/by-' + mark + '/src'), ...marks.map(mark => 'home/by-' + mark + '/lib'),
  ]) await mkdir(at(folder), { recursive: true });
  for (const file of [
    'home/run.js', 'home/plain/deep/run.js', 'home/weather/package.json', 'home/weather/build/package.json', 'home/weather/build/index.js', 'home/tools/index.js',
    'home/tools/srv/run.js', 'home/loose/run.js', 'home/pkg/package.json', 'home/pkg/dist/cli.js', 'home/linked/sub/deep/run.js', 'home/Documents/run.js', 'python/bin/python3',
    ...dataEndings.map(ending => 'home/Documents/a.' + ending), 'home/Documents/runs.db', ...marks.map(mark => 'home/by-' + mark + '/src/run.js'),
  ]) await writeFile(at(file), 'x');
  for (const mark of marks) await mkdir(at('home/by-' + mark + '/' + mark));
  await writeFile(at('home/Documents/script.txt'), '#!/bin/sh\n');
  await chmod(at('home/Documents/runs.db'), 0o755);
  execFileSync('mkfifo', [at('home/Documents/pipe.db')]);
  await symlink(at('home/Documents/run.js'), at('home/Documents/link.csv'));
  await symlink(at('home/Documents/a.db'), at('home/Documents/link.js'));
  await symlink(at('python/bin/python3'), at('home/bot/.venv/bin/python'));
  await symlink(at('home/pkg/dist/cli.js'), at('home/bin/cli'));
  await symlink(at('writable'), at('home/linked/node_modules'));
  await symlink(at('home/weather'), at('alias/weather'));
  await symlink(at('home'), at('alias/home'));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** The folder the agent can write that `path` loads from, when it can write to `writable`. `located` is the disk while
 *  the folders are looked for. */
async function loadsFrom(path: string, writable: string, { data = false, disk = realDisk, located = disk, home = 'home', folders = [{ path: at(writable) }] }: {
  data?: boolean; disk?: Disk; located?: Disk; home?: string; folders?: WritableFolder[];
} = {}) {
  const check = await projectCheck(await locate(folders, located), [...sharedFolders, at(home)], disk);
  const real = await realpath(at(path));
  return check({ path: at(path), real, folder: (await disk.lstat(real)).isDirectory() }, data);
}
const loads = async (...given: Parameters<typeof loadsFrom>) => await loadsFrom(...given) !== null;

describe('what a program loads from the folders around it', () => {
  it('is its whole project, also when an inner folder has a mark too', async () => {
    expect(await loads('home/weather/build/index.js', 'home/weather/lib')).toBe(true);
    expect(await loads('home/weather/build/index.js', 'home/notes')).toBe(false);
  });

  it('knows a project by each mark', async () => {
    for (const mark of marks) expect(await loads('home/by-' + mark + '/src/run.js', 'home/by-' + mark + '/lib'), mark).toBe(true);
  });

  it('does not take an index.js for the mark of a project', async () => {
    expect(await loads('home/tools/srv/run.js', 'home/tools/other')).toBe(false);
  });

  it('is the folder of the file when there is no project', async () => {
    expect(await loads('home/loose/run.js', 'home/loose/other')).toBe(true);
  });

  it('is not all of the home folder, also when that is a repository', async () => {
    expect(await loads('home/run.js', 'home/notes')).toBe(false);
    expect(await loads('home/plain/deep/run.js', 'home/notes')).toBe(false);
  });

  it('knows a shared folder that is given through a link', async () => {
    expect(await loads('home/run.js', 'home/notes', { home: 'alias/home' })).toBe(false);
  });

  it('is the project around the name in the settings', async () => {
    expect(await loads('home/bot/.venv/bin/python', 'home/bot/.venv/lib')).toBe(true);
  });

  it('is the project around the real file', async () => {
    expect(await loads('home/bin/cli', 'home/pkg/lib')).toBe(true);
  });

  it('is all that is in a folder, whatever is in it', async () => {
    expect(await loads('home/app', 'home/app/lib')).toBe(true);
    expect(await loads('home/app', 'home/notes')).toBe(false);
  });

  it('is not all that is in a shared folder', async () => {
    expect(await loads('home', 'home/notes')).toBe(false);
    expect(sharedFolders).toEqual(['/', '/Users', '/opt/homebrew', '/usr/local', '/Applications', '/tmp']);
  });

  it('is the node_modules of each folder above, a shared one too', async () => {
    expect(await loads('home/plain/deep/run.js', 'home/node_modules')).toBe(true);
    expect(await loads('home/plain/deep/run.js', 'node_modules')).toBe(true);
    expect(await loads('home/plain/deep', 'home/node_modules')).toBe(true);
  });

  it('is a node_modules with one package that the agent can write', async () => {
    expect(await loads('home/plain/deep/run.js', 'home/node_modules/one')).toBe(true);
  });

  it('is a node_modules that is a link', async () => {
    expect(await loads('home/linked/sub/deep/run.js', 'writable')).toBe(true);
  });

  it('is the node_modules above the name in the settings, and above the real file', async () => {
    expect(await loads('alias/weather/build/index.js', 'alias/node_modules')).toBe(true);
    expect(await loads('alias/weather/build/index.js', 'home/node_modules')).toBe(true);
  });

  it('is a node_modules in the folder itself', async () => {
    expect(await loads('home/linked', 'writable')).toBe(true);
    expect(await loads('home/linked', 'home/notes')).toBe(false);
  });

  it('says which folder it is', async () => {
    for (const [path, folder] of [
      ['home/weather/build/index.js', 'home/weather/lib'], ['home/weather', 'home/weather/lib'],
      ['home/plain/deep/run.js', 'home/node_modules/one'], ['home/linked/sub/deep/run.js', 'writable'],
    ] as const) {
      expect(await loadsFrom(path, '', { folders: [{ path: at('home/notes') }, { path: at(folder) }] }), path).toEqual({ path: at(folder) });
    }
  });

  it('counts a folder that is not there any more', async () => {
    expect(await loads('home/weather/build/index.js', 'home/weather/gone')).toBe(true);
  });

  it('counts a folder that is given through a link', async () => {
    expect(await loads('home/weather/build/index.js', 'alias/weather/lib')).toBe(true);
  });

  it('goes on when a folder of the agent cannot be read', async () => {
    const disk: Disk = { ...realDisk, lstat: path => path === at('writable') ? Promise.reject(new Error('gone')) : realDisk.lstat(path) };
    const folders = [{ path: at('writable') }, { path: at('home/weather/lib') }];
    expect(await loads('home/weather/build/index.js', '', { disk, folders })).toBe(true);
    expect(await loads('home/tools/srv/run.js', '', { disk, folders })).toBe(false);
  });

  it('knows by its name where a folder is that cannot be read', async () => {
    const located: Disk = { ...realDisk, lstat: path => path === '/' ? realDisk.lstat(path) : Promise.reject(new Error('gone')) };
    expect(await loads('home/weather/build/index.js', 'home/weather/lib', { located })).toBe(true);
    expect(await loads('home/tools/srv/run.js', 'home/weather/lib', { located })).toBe(false);
  });

  it('gives up when a folder around the program cannot be read', async () => {
    const disk: Disk = { ...realDisk, lstat: path => path === at('home/weather/package.json') ? Promise.reject(new Error('gone')) : realDisk.lstat(path) };
    await expect(loads('home/weather/build/index.js', 'home/notes', { disk })).rejects.toThrow(CannotWalk);
  });
});

describe('what is next to a data file', () => {
  const next = 'home/Documents/proj';

  it('does not count for an argument', async () => {
    for (const ending of dataEndings) expect(await loads('home/Documents/a.' + ending, next, { data: true }), ending).toBe(false);
  });

  it('counts for anything else', async () => {
    expect(await loads('home/Documents/a.db', next)).toBe(true);
  });

  it('counts for a program', async () => {
    expect(await loads('home/Documents/run.js', next, { data: true })).toBe(true);
  });

  it('counts when the real file has another name', async () => {
    expect(await loads('home/Documents/link.csv', next, { data: true })).toBe(true);
  });

  it('counts when the settings give another name', async () => {
    expect(await loads('home/Documents/link.js', next, { data: true })).toBe(true);
  });

  it('counts when the file may be run', async () => {
    expect(await loads('home/Documents/runs.db', next, { data: true })).toBe(true);
  });

  it('counts when the file is a script', async () => {
    expect(await loads('home/Documents/script.txt', next, { data: true })).toBe(true);
  });

  it('counts when it is a pipe, which is not opened', async () => {
    const opened: string[] = [];
    const disk: Disk = { ...realDisk, head: path => { opened.push(path); return Promise.resolve(''); } };
    expect(await loads('home/Documents/pipe.db', next, { data: true, disk })).toBe(true);
    expect(opened).toEqual([]);
  });

  it('counts when the start of the file cannot be read', async () => {
    const disk: Disk = { ...realDisk, head: () => Promise.reject(new Error('no')) };
    expect(await loads('home/Documents/a.db', next, { data: true, disk })).toBe(true);
  });
});
