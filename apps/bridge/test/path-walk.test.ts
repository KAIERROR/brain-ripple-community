import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CannotWalk, inAny, readOnce, realDisk, walk, type Disk, type Place } from '../src/path-walk.ts';

// safe/a -> writable/b -> safe/c: both ends are in safe.
let dir = '';
const at = (...names: string[]) => join(dir, ...names);
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-walk-')));
  await mkdir(at('safe', 'inner'), { recursive: true });
  await mkdir(at('writable', 'deep'), { recursive: true });
  for (const file of [at('safe', 'c'), at('safe', 'run.js'), at('writable', 'run.js')]) await writeFile(file, 'x');
  await symlink(at('writable', 'b'), at('safe', 'a'));
  await symlink(at('safe', 'c'), at('writable', 'b'));
  await symlink('../run.js', at('safe', 'inner', 'up'));
  await symlink(at('writable', 'deep'), at('safe', 'folder'));
  await symlink(at('writable', 'not-there-yet'), at('safe', 'new'));
  await symlink('round-2', at('safe', 'round-1'));
  await symlink('round-1', at('safe', 'round-2'));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const never = () => false;
const seenOn = async (path: string) => {
  const seen: string[] = [];
  await walk(path, place => { seen.push(place.path); return false; });
  return seen;
};
const numbers = async (path: string) => {
  const { dev, ino } = await lstat(path, { bigint: true });
  return { dev, ino };
};
/** The real disk, which writes down what is read and fails on `broken`. */
const diskWith = (read: string[], broken: { lstat?: string; readlink?: string } = {}): Disk => ({
  lstat: path => {
    read.push(path);
    return path === broken.lstat ? Promise.reject(Object.assign(new Error('no'), { code: 'EACCES' })) : lstat(path, { bigint: true });
  },
  readlink: path => path === broken.readlink ? Promise.reject(Object.assign(new Error('no'), { code: 'EIO' })) : readlink(path),
  head: path => realDisk.head(path),
  mayRun: path => realDisk.mayRun(path),
});

describe('the walk along a path', () => {
  it('finds a file and its numbers', async () => {
    expect(await walk(at('safe', 'run.js'), never)).toMatchObject({ end: 'found', path: at('safe', 'run.js'), stats: await numbers(at('safe', 'run.js')) });
  });

  it('shows every folder from / on', async () => {
    const seen = await seenOn(at('safe', 'run.js'));
    expect(seen.slice(0, 2)).toEqual(['/', dir.slice(0, dir.indexOf('/', 1))]);
    expect(seen.slice(-3)).toEqual([dir, at('safe'), at('safe', 'run.js')]);
  });

  it('shows a link in the middle, when both ends are somewhere else', async () => {
    expect(await seenOn(at('safe', 'a'))).toEqual(expect.arrayContaining([at('safe', 'a'), at('writable'), at('writable', 'b'), at('safe', 'c')]));
    expect(await walk(at('safe', 'a'), never)).toMatchObject({ end: 'found', path: at('safe', 'c') });
  });

  it('follows a link with a relative target from the folder of the link', async () => {
    expect(await walk(at('safe', 'inner', 'up'), never)).toMatchObject({ end: 'found', path: at('safe', 'run.js') });
  });

  it('goes up from where a link leads', async () => {
    expect(await walk(at('safe', 'folder') + '/../run.js', never)).toMatchObject({ end: 'found', path: at('writable', 'run.js') });
  });

  it('takes no notice of empty names and dots', async () => {
    for (const path of [at('safe') + '//run.js/', at('safe') + '/./run.js/.']) {
      expect(await walk(path, never), path).toMatchObject({ end: 'found', path: at('safe', 'run.js') });
    }
  });

  it('says how far it got when there is nothing', async () => {
    expect(await walk(at('safe', 'x', 'y'), never)).toEqual({ end: 'missing', nearest: at('safe'), path: at('safe', 'x', 'y') });
  });

  it('follows a link to something that is not there yet', async () => {
    expect(await walk(at('safe', 'new'), never)).toEqual({ end: 'missing', nearest: at('writable'), path: at('writable', 'not-there-yet') });
  });

  it('has nothing behind a file', async () => {
    expect(await walk(at('safe', 'run.js') + '/../c', never)).toEqual({ end: 'missing', nearest: at('safe', 'run.js'), path: at('safe', 'c') });
  });

  it('has nothing at a name that is too long', async () => {
    expect(await walk(at('safe', 'x'.repeat(5000)), never)).toMatchObject({ end: 'missing', nearest: at('safe') });
  });

  it('gives up on links that go round in a circle', async () => {
    await expect(walk(at('safe', 'round-1'), never)).rejects.toThrow('too many links');
  });

  it('gives up on a place that cannot be read', async () => {
    await expect(walk(at('safe', 'run.js'), never, diskWith([], { lstat: at('safe') }))).rejects.toThrow(CannotWalk);
  });

  it('gives up on a link that cannot be read', async () => {
    await expect(walk(at('safe', 'a'), never, diskWith([], { readlink: at('safe', 'a') }))).rejects.toThrow(CannotWalk);
  });

  it('gives up on a relative path', async () => {
    await expect(walk('safe/run.js', never)).rejects.toThrow('not an absolute path');
  });

  it('reads nothing behind the place where it stops', async () => {
    const read: string[] = [];
    const stopped = await walk(at('safe', 'a'), place => place.path === at('writable'), diskWith(read));
    expect(stopped).toMatchObject({ end: 'stopped', place: { path: at('writable') } });
    expect(read.at(-1)).toBe(at('writable'));
  });

  it('can stop at / itself', async () => {
    expect(await walk(at('safe'), place => place.path === '/')).toMatchObject({ end: 'stopped', place: { path: '/' } });
  });
});

describe('the first bytes of a file', () => {
  it('are given as text, and no more than a line needs', async () => {
    await writeFile(at('safe', 'long'), '#!/bin/é\n' + 'x'.repeat(5000));
    const start = await realDisk.head(at('safe', 'long'));
    expect(start.startsWith('#!/bin/é\n')).toBe(true);
    expect(Buffer.byteLength(start)).toBe(1024);
    expect(await realDisk.head(at('safe', 'c'))).toBe('x');
  });

  it('are not read through a link', async () => {
    await expect(realDisk.head(at('safe', 'a'))).rejects.toThrow('ELOOP');
  });

  it('are not waited for when it is a pipe', async () => {
    execFileSync('mkfifo', [at('safe', 'pipe')]);
    await expect(realDisk.head(at('safe', 'pipe'))).rejects.toThrow('not a file');
  });
});

describe('a disk that is read once', () => {
  it('gives the same answer without reading a folder again', async () => {
    const read: string[] = [];
    const disk = readOnce(diskWith(read));
    for (const name of ['run.js', 'c', 'nothing', 'nothing']) await walk(at('safe', name), never, disk);
    expect(read.filter(path => path === at('safe'))).toHaveLength(1);
    expect(read.filter(path => path === at('safe', 'nothing'))).toHaveLength(1);
    expect(await walk(at('safe', 'run.js'), never, disk)).toMatchObject({ end: 'found', path: at('safe', 'run.js') });
  });

  it('asks again when there was no answer in time', async () => {
    let late = true;
    const disk = readOnce({ ...realDisk, lstat: path => {
      if (!late) return realDisk.lstat(path);
      late = false;
      return Promise.reject(new CannotWalk('no answer'));
    } });
    await expect(disk.lstat('/')).rejects.toThrow('no answer');
    expect((await disk.lstat('/')).isDirectory()).toBe(true);
  });

  it('gives the same answer without reading a link again', async () => {
    const read: string[] = [];
    const real = diskWith([]);
    const disk = readOnce({ ...real, readlink: path => { read.push(path); return real.readlink(path); } });
    for (let round = 0; round < 2; round++) expect(await walk(at('safe', 'a'), never, disk)).toMatchObject({ end: 'found', path: at('safe', 'c') });
    expect(read).toEqual([at('safe', 'a'), at('writable', 'b')]);
  });
});

describe('a place in a folder the agent can write', () => {
  const place: Place = { path: '/Users/me/Proj', dev: 1n, ino: 2n };

  it('is known by its number when the folder has another name', () => {
    expect(inAny([{ path: '/Volumes/other/name', dev: 1n, ino: 2n }])(place)).toBe(true);
  });

  it('is not known by half of its number', () => {
    expect(inAny([{ path: '/x', dev: 1n, ino: 3n }, { path: '/y', dev: 3n, ino: 2n }])(place)).toBe(false);
  });

  it('is known by its name when the number is another one or missing', () => {
    expect(inAny([{ path: '/Users/me/Proj', dev: 1n, ino: 3n }])(place)).toBe(true);
    expect(inAny([{ path: '/users/me/proj' }])(place)).toBe(true);
  });

  it('is not a folder with a longer name', () => {
    expect(inAny([{ path: '/Users/me/Proj-old' }, { path: '/Users/me/Pro' }])(place)).toBe(false);
  });

  it('is found on the way through links', async () => {
    const writable = inAny([{ path: at('writable') }]);
    expect(await walk(at('safe', 'a'), writable)).toMatchObject({ end: 'stopped', place: { path: at('writable') } });
    expect(await walk(at('safe', 'new'), writable)).toMatchObject({ end: 'stopped' });
    expect(await walk(at('safe', 'run.js'), writable)).toMatchObject({ end: 'found' });
  });
});
