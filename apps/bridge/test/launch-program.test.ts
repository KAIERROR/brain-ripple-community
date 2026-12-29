import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findProgram, programsOf, safePath } from '../src/launch-program.ts';
import { CannotWalk, realDisk, type Disk } from '../src/path-walk.ts';

let dir = '';
const at = (path: string) => join(dir, path);
const folders = () => [{ path: at('elsewhere') }, { path: at('writable') }];
/** A file that may be run. */
const program = async (path: string, text = 'binary') => {
  await writeFile(at(path), text);
  await chmod(at(path), 0o755);
};
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-program-')));
  for (const folder of ['bin', 'more', 'writable/bin', 'open', 'bin/folder']) await mkdir(at(folder), { recursive: true });
  await chmod(at('open'), 0o777);
  for (const path of ['bin/node', 'bin/env', 'more/node', 'more/late', 'more/folder', 'writable/python']) await program(path);
  await writeFile(at('bin/late'), 'may not be run');
  await symlink(at('writable/python'), at('bin/python'));
  await symlink(at('writable/bin'), at('linked'));
  await symlink('circle', at('circle'));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** What runs for a script with this first line. */
const runs = async (line: string, disk = realDisk) => {
  await program('script', '#!' + line);
  return programsOf(at('script'), [at('bin'), at('more')], folders(), disk);
};
/** The programs after the script itself. */
const readBy = async (line: string) => {
  const found = await runs(line + '\n');
  return found.writable ? found : found.programs.slice(1).map(({ path }) => path);
};
/** What is given when the one that reads the script is where the agent can write. */
const writableInterpreter = () => ({ writable: { path: at('writable') }, interpreter: true });

describe('the PATH a server gets', () => {
  const safe = (...entries: string[]) => safePath(entries.join(':'), folders(), realDisk);

  it('leaves out a folder the agent can write, also through a link', async () => {
    expect(await safe(at('writable/bin'), at('bin'), at('linked'), at('more'))).toEqual([at('bin'), at('more')]);
  });

  it('leaves out a folder that everybody can write', async () => {
    expect(await safe(at('open'), at('bin'))).toEqual([at('bin')]);
  });

  it('leaves out what is not an absolute path', async () => {
    expect(await safe('', '.', 'bin', at('bin'))).toEqual([at('bin')]);
  });

  it('leaves out a folder that cannot be read', async () => {
    expect(await safe(at('circle'), at('bin'))).toEqual([at('bin')]);
  });

  it('keeps a folder that is not there yet', async () => {
    expect(await safe(at('later'), at('bin'))).toEqual([at('later'), at('bin')]);
  });
});

describe('a program by its name', () => {
  const find = (name: string) => findProgram(name, [at('bin'), at('more')], realDisk);

  it('is the first one on the PATH', async () => {
    expect(await find('node')).toBe(at('bin/node'));
  });

  it('is given before its links are followed', async () => {
    expect(await find('python')).toBe(at('bin/python'));
  });

  it('is not a file that may not be run, and not a folder', async () => {
    expect(await find('late')).toBe(at('more/late'));
    expect(await find('folder')).toBe(at('more/folder'));
  });

  it('is an absolute path as it is, and no other path', async () => {
    expect(await find(at('more/node'))).toBe(at('more/node'));
    expect(await find(at('more/nothing'))).toBeNull();
    await program('bin/folder/tool');
    expect(await find('folder/tool')).toBeNull();
    expect(await find('nothing')).toBeNull();
  });
});

describe('the programs that run', () => {
  it('are the program alone when it is not a script', async () => {
    expect(await programsOf(at('bin/node'), [], folders(), realDisk)).toEqual({ writable: null, programs: [{ path: at('bin/node'), real: at('bin/node'), folder: false }], args: [] });
  });

  it('are none when the program is where the agent can write, and it is not opened', async () => {
    const disk: Disk = { ...realDisk, head: () => Promise.reject(new Error('opened')) };
    expect(await programsOf(at('bin/python'), [], folders(), disk)).toEqual({ writable: { path: at('writable') }, interpreter: false });
  });

  it('are also the one that reads the script', async () => {
    expect(await readBy(at('bin/node'))).toEqual([at('bin/node')]);
    expect(await readBy(' \t' + at('bin/node') + '\t--flag')).toEqual([at('bin/node')]);
  });

  it('are none when the one that reads the script is where the agent can write', async () => {
    expect(await readBy(at('bin/python'))).toEqual(writableInterpreter());
  });

  it('come with what the script passes on', async () => {
    expect(await runs(at('bin/node') + ' --require /x/y.js\nrest')).toMatchObject({ args: ['--require /x/y.js'] });
  });

  it('are read from a script with one line only', async () => {
    expect(await runs(at('bin/node'))).toMatchObject({ programs: [{}, { path: at('bin/node') }] });
  });

  it('are also the one that env looks for', async () => {
    expect(await readBy(at('bin/env') + ' node --flag "x"')).toEqual([at('bin/env'), at('bin/node')]);
    expect(await readBy(at('bin/env') + ' python')).toEqual(writableInterpreter());
  });

  it('are found after env -S and after a variable', async () => {
    for (const rest of ['-S node --flag', '-Snode', 'A=1 node', '-S A=1 B=2 node']) {
      expect(await readBy(at('bin/env') + ' ' + rest), rest).toEqual([at('bin/env'), at('bin/node')]);
    }
  });

  it('are not guessed when env gets anything else', async () => {
    for (const rest of ['', '-i node', '-P /x node', 'PATH=/x node', '-S "node"', '-S $NAME', '--chdir=/x node', '-S A="x node y" late', '-S A=x\\ node late', 'nothing', 'bin/node']) {
      await expect(readBy(at('bin/env') + ' ' + rest), rest).rejects.toThrow(CannotWalk);
    }
  });

  it('are known by the name env, or by a link to it', async () => {
    await symlink(at('bin/env'), at('bin/other-name'));
    await program('bin/tool');
    await symlink(at('bin/tool'), at('more/env'));
    expect(await readBy(at('bin/other-name') + ' node')).toEqual([at('bin/other-name'), at('bin/node')]);
    expect(await readBy(at('more/env') + ' node')).toEqual([at('more/env'), at('bin/node')]);
  });

  it('are not guessed when env is a script itself', async () => {
    await mkdir(at('fake'));
    await program('fake/env', '#!' + at('bin/node') + '\n');
    await expect(readBy(at('fake/env') + ' node')).rejects.toThrow('env is a script');
  });

  it('are followed through four scripts, and no more', async () => {
    await program('step-1', '#!' + at('bin/node') + '\n');
    for (const step of [2, 3, 4]) await program('step-' + String(step), '#!' + at('step-' + String(step - 1)) + '\n');
    expect(await programsOf(at('step-4'), [], folders(), realDisk)).toMatchObject({ programs: [{}, {}, {}, {}, { path: at('bin/node') }] });
    await expect(readBy(at('step-4'))).rejects.toThrow('too many scripts');
  });

  it('are not guessed when there is no such program', async () => {
    for (const line of ['', 'node', at('bin/nothing'), at('bin'), at('bin/node') + '\r']) await expect(readBy(line), line).rejects.toThrow(CannotWalk);
  });

  it('are not guessed when the first line does not end', async () => {
    await expect(runs(at('bin/node') + ' ' + 'x'.repeat(2000) + '\n')).rejects.toThrow('too long');
  });

  it('are not guessed when a program cannot be read', async () => {
    await expect(runs(at('bin/node'), { ...realDisk, head: () => Promise.reject(new Error('no')) })).rejects.toThrow(CannotWalk);
  });
});
