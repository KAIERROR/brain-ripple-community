import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { targetsOf, type Setting } from '../src/launch-targets.ts';
import { realDisk, type Disk } from '../src/path-walk.ts';

// Nearly every setting here goes through a link: the text of a path in the folder itself is found without the disk.
let dir = '';
const at = (...names: string[]) => join(dir, ...names);
const endings = ['.js', '.cjs', '.mjs', '.json', '.node', '.ts', '.py'];
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-targets-')));
  for (const folder of ['work', 'home', 'writable', 'safe/app', 'safe/both', 'safe/one/two', 'other/app']) await mkdir(at(folder), { recursive: true });
  for (const file of ['writable/run.js', 'safe/run.js', 'safe/app/run.js']) await writeFile(at(file), 'x');
  await symlink(at('writable'), at('safe', 'link'));
  await symlink(at('writable'), at('other', 'way'));
  await symlink(at('writable'), at('safe', 'one', 'two', 'deep'));
  await symlink(at('writable', 'not-there-yet'), at('safe', 'new'));
  await symlink(at('other', 'app'), at('safe', 'out'));
  await symlink(at('writable', 'run.js'), at('safe', 'both.js'));
  for (const ending of endings) await symlink(at('writable', 'run.js'), at('safe', 'server-' + ending.slice(1) + ending));
  await symlink('circle', at('safe', 'circle'));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const argument = (text: string): Setting => ({ kind: 'argument', name: '1', text });
const variable = (text: string): Setting => ({ kind: 'variable', name: 'X', text });
const look = (settings: Setting[], cwd = at('work'), disk?: Disk) =>
  targetsOf(settings, cwd, { dir: at('home'), user: 'me' }, [{ path: at('elsewhere') }, { path: at('writable') }], disk);
/** The text of the first setting that leads into the writable folder. */
const caught = async (settings: Setting[], cwd?: string) => {
  const pointed = await look(settings, cwd);
  return pointed.writable ? pointed.setting.text : null;
};
const realDiskWith = (read: string[]): Disk => ({ ...realDisk, lstat: path => { read.push(path); return realDisk.lstat(path); } });

describe('what the settings of a server point to', () => {
  it('finds a link into the folder, and says which folder', async () => {
    const link = variable(at('safe', 'link', 'run.js'));
    expect(await look([argument(at('safe', 'run.js')), link])).toEqual({ writable: { path: at('writable') }, setting: link });
  });

  it('finds a link to something in the folder that is not there yet', async () => {
    expect(await caught([argument(at('safe', 'new'))])).toBe(at('safe', 'new'));
  });

  it('finds the folder in the middle of a text, and reads nothing', async () => {
    const read: string[] = [];
    const text = 'pre/fix#' + at('writable') + '/x';
    expect(await look([argument(text)], at('work'), realDiskWith(read))).toEqual({ writable: { path: at('writable') }, setting: argument(text) });
    expect(read).toEqual([]);
  });

  it('follows a relative path from the working folder', async () => {
    expect(await caught([argument('link/run.js')], at('safe'))).toBe('link/run.js');
  });

  it('follows a relative path from a folder that another argument names', async () => {
    expect(await caught([argument('run'), argument('--directory'), argument(at('safe', 'app')), argument('../link/run.js')])).toBe('../link/run.js');
    expect(await caught([argument('../link/run.js'), argument(at('safe', 'app'))])).toBe('../link/run.js');
  });

  it('follows a relative path from a folder written right after a flag', async () => {
    expect(await caught([argument('--directory=' + at('safe', 'app')), argument('../link/run.js')])).toBe('../link/run.js');
  });

  it('follows a relative path from a folder that a variable names', async () => {
    expect(await caught([variable(at('safe', 'app')), argument('../link/run.js')])).toBe('../link/run.js');
  });

  it('follows a relative path from a folder with a relative name', async () => {
    expect(await caught([argument('app'), argument('../link/run.js')], at('safe'))).toBe('../link/run.js');
  });

  it('starts from the folders of one round only', async () => {
    expect(await caught([argument('one'), argument('two'), argument('deep')], at('safe'))).toBeNull();
    expect(await caught([argument('one/two'), argument('deep')], at('safe'))).toBe('deep');
  });

  it('goes up from where a link leads', async () => {
    expect(await caught([argument(at('safe') + '/out/../way/run.js')])).toBe(at('safe') + '/out/../way/run.js');
    expect(await caught([argument('out'), argument('../way/run.js')], at('safe'))).toBe('../way/run.js');
  });

  it('goes up from the link itself', async () => {
    expect(await caught([argument(at('safe') + '/out/../link/run.js')])).toBe(at('safe') + '/out/../link/run.js');
  });

  it('tries the endings that a program adds', async () => {
    for (const ending of endings) {
      const name = at('safe', 'server-' + ending.slice(1));
      expect(await caught([argument(name)]), ending).toBe(name);
    }
  });

  it('tries the endings next to a folder with the same name', async () => {
    expect(await caught([argument(at('safe', 'both'))])).toBe(at('safe', 'both'));
  });

  it('tries the endings on a name with a slash after it', async () => {
    expect(await caught([argument(at('safe', 'both') + '/')])).toBe(at('safe', 'both') + '/');
  });

  it('has nothing for an address, a key and a flag', async () => {
    expect(await look([argument('-y'), argument('https://example.test/mcp?x=1'), variable('not-a-key-0123')])).toEqual({ writable: null, targets: [] });
  });

  it('gives each file and folder that is there, as written and as it is', async () => {
    const settings = [argument('run.js'), variable(at('safe', 'out'))];
    expect(await look(settings, at('safe'))).toEqual({ writable: null, targets: [
      { setting: settings[0], path: at('safe', 'run.js'), real: at('safe', 'run.js'), folder: false },
      { setting: settings[1], path: at('safe', 'out'), real: at('other', 'app'), folder: true },
    ] });
  });

  it('gives what is there from a folder that a setting names', async () => {
    const settings = [argument(at('safe', 'app')), argument('run.js')];
    expect(await look(settings)).toMatchObject({ targets: [{ folder: true }, { setting: settings[1], path: at('safe', 'app', 'run.js') }] });
  });

  it('gives up on a place that cannot be read', async () => {
    await expect(look([argument(at('safe', 'circle'))])).rejects.toThrow('too many links');
  });

  it('reads each place once', async () => {
    const read: string[] = [];
    await look([argument(at('safe', 'app')), argument(at('safe', 'run.js'))], at('work'), realDiskWith(read));
    expect(read.filter(path => path === at('safe'))).toHaveLength(1);
  });
});
