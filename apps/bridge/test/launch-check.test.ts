import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checkLaunch, type Launch } from '../src/launch-check.ts';
import type { Part } from '../src/launch-targets.ts';
import { realDisk, type Disk, type WritableFolder } from '../src/path-walk.ts';

let dir = '';
const at = (path: string) => join(dir, path);
const caches = ['.npm', '.cache/uv', '.local/share/uv/tools', 'Library/pnpm/store'];
/** A file that may be run. */
const program = async (path: string, text = 'binary') => {
  await writeFile(at(path), text);
  await chmod(at(path), 0o755);
};
beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-launch-')));
  for (const folder of [
    'bin', 'one', 'two', 'app/lib', 'home/notes', 'home/work/mcp', 'home/work/node_modules', 'home/.npm/_logs', 'home/.npm/_npx', 'home/.cache/uv/part', 'home/.local/share/uv/tools/part',
    'home/Library/pnpm/store/part', 'linked-home', 'new-home', 'other-home', 'tmp/run', 'links',
    'npm-home', 'npm-later', 'npm-shared', 'uv-home/.config/uv', 'uv-later/.config/uv', 'uv-linked/.config', 'config-linked',
  ]) await mkdir(at(folder), { recursive: true });
  for (const path of ['bin/npx', 'bin/node', 'two/npx', 'two/tool', 'app/run']) await program(path);
  for (const path of ['app/package.json', 'app/data.db', 'two/x.js', 'two/npmrc', 'two/uv.toml', 'home/.npmrc']) await writeFile(at(path), 'x');
  await symlink(at('two'), at('links/two'));
  await symlink(at('two/tool'), at('links/tool'));
  await symlink('circle', at('links/circle'));
  await symlink(at('two/x.js'), at('home/own.js'));
  await symlink(at('two/x.js'), at('other-home/other.js'));
  await symlink(at('two'), at('linked-home/.npm'));
  await symlink(at('two/npmrc'), at('npm-home/.npmrc'));
  await symlink(at('two/later'), at('npm-later/.npmrc'));
  await symlink(at('tmp/run/npmrc'), at('npm-shared/.npmrc'));
  await symlink(at('two/uv.toml'), at('uv-home/.config/uv/uv.toml'));
  await symlink(at('two/later'), at('uv-later/.config/uv/uv.toml'));
  await symlink(at('two'), at('uv-linked/.config/uv'));
  await symlink(at('two'), at('config-linked/.config'));
  await program('bin/read-by-tool', '#!' + at('links/tool') + '\n');
  await program('bin/read-by-app', '#!' + at('app/run') + '\n');
  await program('bin/with-args', '#!' + at('bin/node') + ' --require ' + at('links/two') + '/x.js\n');
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

/** Checks a server when people gave the agent `one` and `two`. */
const start = (argv: string[], { given = ['one', 'two'], home = 'home', disk, ...launch }: Partial<Launch> & { given?: string[]; home?: string; disk?: Disk } = {}) => checkLaunch(
  { argv, env: {}, path: at('bin'), cwd: at('home/work/mcp'), ...launch },
  { given: given.map(path => ({ path: at(path) })), always: [{ path: at('home/.npm/_logs') }, { path: at('tmp/run') }] },
  { dir: at(home), user: 'me', tmp: at('tmp') }, disk,
);
const ready = (path: string) => ({ ok: true, program: { path: at(path), real: at(path), folder: false }, path: at('bin') });
const stopped = (kind: Part['kind'], name = '', folder = 'two') => ({ ok: false, reason: 'writable', part: { kind, name }, folder: { path: at(folder) } satisfies WritableFolder });

describe('a server that the agent cannot change', () => {
  it('may start', async () => {
    expect(await start(['npx', '-y', '@some/server', 'https://example.com/a', '--port=80'], { env: { TOKEN: 'abc/def' } })).toEqual(ready('bin/npx'));
  });

  it('may start with a document next to a folder that the agent can write', async () => {
    expect(await start(['node', at('app/data.db')], { given: ['app/lib'] })).toEqual(ready('bin/node'));
  });

  it('may start when it names the home folder or the temporary folder', async () => {
    expect(await start(['node', at('home'), at('tmp')], { given: ['home/notes'] })).toEqual(ready('bin/node'));
  });

  it('may start before its working folder and the caches are there', async () => {
    expect(await start(['node'], { cwd: at('home/work/later'), home: 'new-home' })).toEqual(ready('bin/node'));
  });

  it('gets a PATH without the folders that the agent can write', async () => {
    expect(await start(['npx'], { path: at('two') + ':' + at('bin'), env: { PATH: at('two') + ':' + at('bin') } })).toEqual(ready('bin/npx'));
  });
});

describe('a server that the agent could change does not start', () => {
  it('by its program', async () => {
    expect(await start([at('links/tool')])).toEqual(stopped('program'));
  });

  it('by the program that reads it', async () => {
    expect(await start(['read-by-tool'])).toEqual(stopped('interpreter'));
  });

  it('by what is next to its program', async () => {
    expect(await start([at('app/run')], { given: ['one', 'app/lib'] })).toEqual(stopped('program', '', 'app/lib'));
  });

  it('by what is next to the program that reads it', async () => {
    expect(await start(['read-by-app'], { given: ['one', 'app/lib'] })).toEqual(stopped('interpreter', '', 'app/lib'));
  });

  it('by an argument, and says which one', async () => {
    expect(await start(['node', '--require', at('links/two/x.js')])).toEqual(stopped('argument', '2'));
  });

  it('by what is next to an argument', async () => {
    expect(await start(['node', at('app/run')], { given: ['one', 'app/lib'] })).toEqual(stopped('argument', '1', 'app/lib'));
  });

  it('by what the first line of the script passes on', async () => {
    expect(await start(['with-args'])).toEqual(stopped('interpreter'));
  });

  it('by a variable, and says its name and not its value', async () => {
    expect(await start(['node'], { env: { TOKEN: 'abc', OPTIONS: '--require ' + at('links/two/x.js') } })).toEqual(stopped('variable', 'OPTIONS'));
  });

  it('by a document in a variable, for what is next to it', async () => {
    expect(await start(['node'], { env: { DATA: at('app/data.db') }, given: ['one', 'app/lib'] })).toEqual(stopped('variable', 'DATA', 'app/lib'));
  });

  it('by a path in the home folder, the one of the settings and the own one', async () => {
    const env = { HOME: at('other-home') };
    expect(await start(['node', '~/other.js'], { env })).toEqual(stopped('argument', '1'));
    expect(await start(['node', '~/own.js'], { env })).toEqual(stopped('argument', '1'));
  });

  it('by its working folder', async () => {
    expect(await start(['node', 'x.js'], { cwd: at('links/two') })).toEqual(stopped('working_folder'));
  });

  it('by the node_modules above its working folder', async () => {
    for (const cwd of ['home/work/mcp', 'home/work/later']) {
      expect(await start(['node'], { cwd: at(cwd), given: ['one', 'home/work/node_modules'] }), cwd).toEqual(stopped('working_folder', '', 'home/work/node_modules'));
    }
  });

  it('by each package cache, or a part of it', async () => {
    const parts = ['.npm/_npx', '.cache/uv/part', '.local/share/uv/tools/part', 'Library/pnpm/store/part'];
    for (const [index, cache] of caches.entries()) {
      for (const folder of ['home/' + cache, 'home/' + (parts[index] ?? '')]) {
        expect(await start(['node'], { given: ['one', folder] }), folder).toEqual(stopped('package_cache', '~/' + cache, folder));
      }
    }
  });

  it('by a package cache that is a link', async () => {
    expect(await start(['node'], { home: 'linked-home' })).toEqual(stopped('package_cache', '~/.npm'));
  });

  it('by a settings file of npm or uv that is a link', async () => {
    expect(await start(['node'], { home: 'npm-home' })).toEqual(stopped('package_settings', '~/.npmrc'));
    expect(await start(['node'], { home: 'uv-home' })).toEqual(stopped('package_settings', '~/.config/uv/uv.toml'));
  });

  it('by a settings file that is not there yet, when the agent could make it', async () => {
    expect(await start(['node'], { home: 'npm-later' })).toEqual(stopped('package_settings', '~/.npmrc'));
    expect(await start(['node'], { home: 'uv-later' })).toEqual(stopped('package_settings', '~/.config/uv/uv.toml'));
  });

  it('by a folder on the way to a settings file that is a link', async () => {
    for (const home of ['uv-linked', 'config-linked']) {
      expect(await start(['node'], { home }), home).toEqual(stopped('package_settings', '~/.config/uv/uv.toml'));
    }
  });

  it('by a settings file in a folder that every command of the agent can write', async () => {
    expect(await start(['node'], { home: 'npm-shared' })).toEqual(stopped('package_settings', '~/.npmrc', 'tmp/run'));
  });

  it('by the settings files and the caches of both home folders, the one of the settings and the own one', async () => {
    expect(await start(['node'], { env: { HOME: at('npm-home') } })).toEqual(stopped('package_settings', '~/.npmrc'));
    expect(await start(['node'], { home: 'npm-home', env: { HOME: at('new-home') } })).toEqual(stopped('package_settings', '~/.npmrc'));
    expect(await start(['node'], { env: { HOME: at('linked-home') } })).toEqual(stopped('package_cache', '~/.npm'));
    expect(await start(['node'], { home: 'linked-home', env: { HOME: at('new-home') } })).toEqual(stopped('package_cache', '~/.npm'));
  });

  it('by a folder that every command of the agent can write', async () => {
    expect(await start(['node', at('tmp/run/x.js')])).toEqual(stopped('argument', '1', 'tmp/run'));
  });
});

describe('a disk that does not answer', () => {
  /** The real disk, and one more in /Volumes that never answers. */
  const disk: Disk = { ...realDisk, lstat: path => {
    if (path === '/Volumes') return realDisk.lstat('/');
    return path.startsWith('/Volumes/') ? new Promise(() => { /* never comes back */ }) : realDisk.lstat(path);
  } };
  const reach = (path: string) => ({ given: [{ path }, { path: at('app/lib') }], always: [] });
  const user = () => ({ dir: at('home'), user: 'me', tmp: at('tmp') });
  const launch = (...argv: string[]) => ({ argv, env: {}, path: at('bin'), cwd: at('home/work/mcp') });

  it('does not stop a server elsewhere when a folder of the agent is on it', async () => {
    expect(await checkLaunch(launch('node'), reach('/Volumes/Gone/project'), user(), disk)).toEqual(ready('bin/node'));
  });

  it('hides no other folder of the agent', async () => {
    expect(await checkLaunch(launch('node', at('app/run')), reach('/Volumes/Gone/project'), user(), disk)).toEqual(stopped('argument', '1', 'app/lib'));
  });

  it('stops a server that uses it', async () => {
    const late = new Promise(resolve => { setTimeout(resolve, 8000, 'no answer in time'); });
    const checked = checkLaunch(launch('node', '/Volumes/Slow/run.js'), reach(at('one')), user(), disk);
    expect(await Promise.race([checked, late])).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('a server that cannot be checked', () => {
  it('is not found when there is no such program', async () => {
    for (const argv of [['nothing'], ['bin/node'], []]) expect(await start(argv), argv.join(' ')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('is first checked for all the rest when there is no such program', async () => {
    expect(await start(['nothing', at('links/two/x.js')])).toEqual(stopped('argument', '1'));
  });

  it('does not start when a place on the way cannot be read', async () => {
    expect(await start(['node', at('links/circle')])).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('does not hide a mistake of the check itself', async () => {
    const disk: Disk = { ...realDisk, mayRun: () => Promise.reject(new Error('a mistake')) };
    await expect(start(['node'], { disk })).rejects.toThrow('a mistake');
  });

  it('has each place read once', async () => {
    const read: string[] = [];
    const disk: Disk = { ...realDisk, lstat: path => { read.push(path); return realDisk.lstat(path); } };
    await start(['node', at('app/run'), at('app/data.db')], { disk });
    expect(read).toContain(at('app/run'));
    expect(read).toHaveLength(new Set(read).size);
  });
});
