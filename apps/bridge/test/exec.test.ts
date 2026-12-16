import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { execPath, finder, locateExecutable, spawnPath } from '../src/exec.ts';

let root = '';
let safe = '';
let open = '';
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'br-exec-')));
  safe = join(root, 'safe');
  open = join(root, 'open');
  for (const dir of [safe, open]) {
    await mkdir(dir);
    await writeFile(join(dir, 'tool'), '#!/bin/sh\necho ' + dir + '\n');
    await chmod(join(dir, 'tool'), 0o755);
  }
  // Anyone may write here: a planted program.
  await chmod(open, 0o777);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('locateExecutable', () => {
  it('finds a program on PATH by its real path, skipping relative and world-writable entries', async () => {
    expect(await locateExecutable('tool', [open, 'relative', safe].join(delimiter))).toBe(join(safe, 'tool'));
    expect(await locateExecutable('tool', [open, 'relative'].join(delimiter))).toBeNull();
  });

  it('takes an absolute path as is and refuses a relative one', async () => {
    expect(await locateExecutable(join(open, 'tool'), '')).toBe(join(open, 'tool'));
    expect(await locateExecutable('safe/tool', root)).toBeNull();
  });
});

describe('finder', () => {
  it('looks a program up once and keeps the path', async () => {
    let calls = 0;
    const find = finder('tool', () => {
      calls += 1;
      return Promise.resolve('/opt/tool');
    });
    expect(await find()).toBe('/opt/tool');
    expect(await find()).toBe('/opt/tool');
    expect(calls).toBe(1);
  });

  it('reports a missing program as ENOENT, as spawning it would', async () => {
    const find = finder('missing', () => Promise.resolve(null));
    await expect(find()).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('execPath and spawnPath', () => {
  it('run a program by its absolute path', async () => {
    const { stdout } = await execPath(join(safe, 'tool'), []);
    expect(stdout.trim()).toBe(safe);
  });

  it('refuse a name, a launcher and a shell', () => {
    expect(() => execPath('tool', [])).toThrow('absolute path');
    expect(() => spawnPath('git', ['status'])).toThrow('absolute path');
    expect(() => execPath('/usr/bin/env', ['gh'])).toThrow('env');
    expect(() => spawnPath('/bin/sh', ['-c', 'gh'])).toThrow('sh');
    expect(() => execPath(join(safe, 'tool'), [], { shell: true })).toThrow('shell');
  });
});
