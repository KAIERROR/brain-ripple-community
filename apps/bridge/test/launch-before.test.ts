// What the agent could write once still stops a server after the folder was taken back: by the folder, by the mark of
// the server, and by the marks of the places where npm and uv keep what they download.
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notesFolder } from '../src/folder-notes.ts';
import { FolderUse } from '../src/folder-use.ts';
import { foldersInUse, holdFolders } from '../src/folders-in-use.ts';
import { folderStore, pairingMark } from '../src/folders.ts';
import { launchGuard } from '../src/launch-guard.ts';
import { mayGive } from '../src/launch-lock.ts';
import { scopePaths } from '../src/local-scope.ts';
import { packageMarks } from '../src/package-marks.ts';
import { realDisk, type Disk } from '../src/path-walk.ts';
import { serverMarks } from '../src/server-marks.ts';
import { UseFiles, useFileActions, type UseFileActions } from '../src/use-files.ts';
import { Claude, World } from './folder-world.ts';

const mine = pairingMark('mine');
interface Server { command?: string; args?: string[]; path?: string }

let home = '';
const at = (path: string) => join(home, path);
const roots = () => ({ dataRoot: at('.brain-ripple'), workRoot: at('work'), projectsRoot: at('projects') });
const user = () => ({ dir: home, user: 'me', tmp: at('tmp') });
const notesDir = () => notesFolder(roots().dataRoot);
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-before-')));
  for (const folder of ['bin', 'given', 'safe', 'tmp']) await mkdir(at(folder));
  for (const program of ['bin/tool', 'given/tool', 'given/only']) {
    await writeFile(at(program), 'binary');
    await chmod(at(program), 0o755);
  }
  await writeFile(at('given/server.js'), 'its text');
  await settings({ other: {} });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

/** The user's settings file. Each server has a PATH of its own, so nothing depends on the computer. */
let servers: Record<string, Server> = {};
const written = ({ command = at('bin/tool'), args = [], path = at('bin') }: Server) => ({ command, args, env: { PATH: path } });
function settings(next: Record<string, Server>) {
  servers = next;
  return writeFile(at('claude.json'), JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(next).map(([name, server]) => [name, written(server)])) }));
}
type Tasks = Parameters<ReturnType<typeof serverMarks>['watch']>[0];
const tasksOf = (isReady = true): Tasks => ({ isReady, unfinished: false, reread: () => undefined });
/** `tasks`: the list of local tasks. Null: the marks do not get one. */
function marksOf(disk: Disk = realDisk, tasks: Tasks | null = tasksOf()) {
  const marks = serverMarks({ roots: roots(), pairing: mine, files: () => [{ source: 'claude', path: at('claude.json') }], user: user(), disk });
  if (tasks) marks.watch(tasks);
  return marks;
}
const storeOf = (marks?: ReturnType<typeof serverMarks>) =>
  folderStore({ root: scopePaths({ key: 'tnt_a:usr_me' }, roots()).root, home, pairing: mine, marks });
/** A person gives the folder, and gets a way to take it back. Null: no marks are written, as before there were any. */
async function give(path = 'given', marks: ReturnType<typeof serverMarks> | null = marksOf()) {
  const store = storeOf(marks ?? undefined);
  const { id } = await store.add({ path: at(path), access: 'read_write' });
  return async () => {
    const answer = await store.revoke({ id });
    await marks?.settled();
    return answer;
  };
}
/** What the check says of the server with this name in the settings. */
async function says(name = 'other', inUse = foldersInUse) {
  const { command, args, env } = written(servers[name] ?? {});
  const checked = await launchGuard({ roots: roots(), pairing: mine, user: user(), inUse })({ argv: [command, ...args], env, cwd: at('mcp'), from: { source: 'claude', name } });
  return checked.ok ? 'may start' : checked.reason === 'packages' ? checked.name : checked.reason;
}

describe('after a folder was taken back', () => {
  it('a server that is in it does not start, also one that nobody had in the settings then', async () => {
    const takeBack = await give();
    await takeBack();
    await settings({ late: { args: [at('given/server.js')] }, other: {} });
    expect([await says('late'), await says('other')]).toEqual(['was_writable', 'may start']);
  });

  it('it is the same when the folder is only one to read now', async () => {
    const store = storeOf(marksOf());
    const { id } = await store.add({ path: at('given'), access: 'read_write' });
    await store.update({ id, access: 'read' });
    await settings({ late: { args: [at('given/server.js')] } });
    expect(await says('late')).toBe('was_writable');
  });

  it('the folder is still found under another name', async () => {
    await (await give())();
    await rename(at('given'), at('moved'));
    await settings({ late: { args: [at('moved/server.js')] } });
    expect(await says('late')).toBe('was_writable');
  });

  it('what is only in the PATH is passed over, and a program that is nowhere else is named', async () => {
    await (await give())();
    const path = at('given') + ':' + at('bin');
    await settings({ both: { command: 'tool', path }, there: { command: 'only', path }, nowhere: { command: 'no-such-tool', path } });
    expect([await says('both'), await says('there'), await says('nowhere')]).toEqual(['may start', 'was_writable', 'not_found']);
  });

  it('the PATH has neither the folder of before nor the one that the agent can write now', async () => {
    await (await give())();
    // A folder that is given now is one of before too, from the moment it is given. The working folder never is.
    for (const folder of ['now', 'work']) {
      await mkdir(at(folder));
      await copyFile(at('given/tool'), at(folder + '/tool'));
      await chmod(at(folder + '/tool'), 0o755);
    }
    await give('now');
    const env = { PATH: ['work', 'now', 'given', 'bin'].map(at).join(':') };
    expect(await launchGuard({ roots: roots(), pairing: mine, user: user() })({ argv: ['tool'], env, cwd: at('mcp'), from: { source: 'claude', name: 'other' } }))
      .toEqual({ ok: true, program: { path: at('bin/tool'), real: at('bin/tool'), folder: false }, path: at('bin') });
  });

  it('it is known also when that could not be written down, for as long as the Bridge runs', async () => {
    const takeBack = await give();
    await rm(notesDir(), { recursive: true });
    await writeFile(notesDir(), 'not a folder');
    expect(await takeBack()).toMatchObject({ not_noted: true });
    await rm(notesDir());
    await settings({ late: { args: [at('given/server.js')] } });
    expect(await says('late')).toBe('was_writable');
  });

  it('nothing starts while a note cannot be read', async () => {
    await (await give())();
    expect(await says()).toBe('may start');
    await writeFile(join(notesDir(), 'note_AAAAAAAAAAAAAAAA.json'), 'damaged');
    expect(await says()).toBe('unreadable');
  });
});

describe('a server that used something in the folder', () => {
  it('does not start in another place, but does with a new name there', async () => {
    await settings({ notes: { args: [at('given/server.js')] } });
    await (await give())();
    await copyFile(at('given/server.js'), at('safe/server.js'));
    await settings({ notes: { args: [at('safe/server.js')] }, fresh: { args: [at('safe/server.js')] } });
    expect([await says('notes'), await says('fresh')]).toEqual(['was_used', 'may start']);
    // The old place under the new name.
    await settings({ fresh: { args: [at('given/server.js')] } });
    expect(await says('fresh')).toBe('was_writable');
  });
});

describe('a server that could not be looked at when a folder was given', () => {
  /** The disk of the server, or the one at `path`, gives no answer to a look until it is back. */
  const away = (tasks?: Tasks | null) => {
    const state = { isAway: true, path: at('safe') };
    const lstat: Disk['lstat'] = path => state.isAway && path.startsWith(state.path)
      ? Promise.reject(Object.assign(new Error('away'), { code: 'EIO' })) : realDisk.lstat(path);
    return { state, marks: marksOf({ ...realDisk, lstat }, tasks) };
  };
  beforeEach(async () => {
    await writeFile(at('safe/server.js'), 'its text');
    await settings({ far: { args: [at('safe/server.js')] }, other: {} });
  });

  it('does not start until all of it was looked at', async () => {
    const { state, marks } = away();
    await give('given', marks);
    await marks.refresh();
    expect([await says('far'), await says('other')]).toEqual(['was_used', 'may start']);
    state.isAway = false;
    await marks.refresh();
    expect(await says('far')).toBe('may start');
  });

  it('does not start any more once a run could write before that look', async () => {
    const { state, marks } = away();
    const takeBack = await give('given', marks);
    holdFolders([at('given')])();
    state.isAway = false;
    await takeBack();
    await marks.refresh();
    expect(await says('far')).toBe('was_used');
  });

  it('nor when such a run had begun before the folder was given', async () => {
    const { state, marks } = away();
    const free = holdFolders([at('given')]);
    const takeBack = await give('given', marks);
    free();
    state.isAway = false;
    await takeBack();
    await marks.refresh();
    expect(await says('far')).toBe('was_used');
  });

  it('nor when a task had ended before that and a program of it goes on', async () => {
    const world = new World();
    const use = new FolderUse({ stopTasks: () => undefined, read: world.read, send: world.send });
    const { state, marks } = away(use);
    const { run } = await use.start({ taskId: 'tsk_one', agent: 'staff', key: 'lk_mine' }, storeOf().load);
    const claude = new Claude(world);
    run.started(claude);
    await run.allowed();
    const program = world.start(claude.pid);
    await run.look();
    claude.end();
    run.returned();
    await run.look();
    expect([foldersInUse(), use.unfinished]).toEqual([[], true]);
    await give('given', marks);
    // The program ended before the look.
    world.end(program);
    await run.look();
    expect(use.unfinished).toBe(false);
    state.isAway = false;
    await marks.refresh();
    expect(await says('far')).toBe('was_used');
  });

  /** What the check says after a look at all of it. `then`: what the list of tasks says by that look. */
  async function seenLater(tasks: Tasks | null, then: Partial<Tasks>) {
    const { state, marks } = away(tasks);
    await give('given', marks);
    if (tasks) Object.assign(tasks, then);
    state.isAway = false;
    await marks.refresh();
    return says('far');
  }

  it('nor while a program of a task goes on at that look', async () => {
    expect(await seenLater(tasksOf(), { unfinished: true })).toBe('was_used');
  });

  it('nor when the list of tasks was not read yet at first', async () => {
    expect(await seenLater(tasksOf(false), { isReady: true })).toBe('was_used');
  });

  it('nor when nobody knows the tasks', async () => {
    expect(await seenLater(null, {})).toBe('was_used');
  });

  it('but does when no task was left at any time', async () => {
    expect(await seenLater(tasksOf(), {})).toBe('may start');
  });

  describe('while another Bridge runs on this computer', () => {
    const running = () => join(scopePaths({ key: 'tnt_a:usr_me' }, roots()).root, 'running');
    /** Both have read the files of the tasks, and there were none. `use`: the list of the Bridge that has the marks. */
    async function twoBridges(actions: Partial<UseFileActions> = {}) {
      const world = new World();
      const listOf = (own: Partial<UseFileActions>) => new FolderUse({ stopTasks: () => undefined, read: world.read, send: world.send,
        files: new UseFiles({ boot: '0F0E0D0C-1B2A-4c3d-8e5f-0123456789ab', root: roots().dataRoot, actions: own }) });
      await mkdir(join(running(), '..'), { recursive: true });
      const [use, other] = [listOf(actions), listOf({})];
      await Promise.all([use.whenReady(), other.whenReady()]);
      const start = async () => (await other.start({ taskId: 'tsk_other', agent: 'staff', key: 'tnt_a:usr_me' }, storeOf().load)).run;
      /** Its file goes a moment after it. */
      const end = async (run: Awaited<ReturnType<typeof start>>) => {
        run.returned();
        await vi.waitFor(async () => { expect(await readdir(running())).toEqual([]); });
      };
      return { use, start, end };
    }

    it('does not start when a task of that one had begun before, and has ended by the look', async () => {
      const { use, start, end } = await twoBridges();
      const { state, marks } = away(use);
      const run = await start();
      // Nobody has read the files since.
      expect(use.unfinished).toBe(false);
      await give('given', marks);
      await end(run);
      state.isAway = false;
      await marks.refresh();
      expect(await says('far')).toBe('was_used');
    });

    it('does not start when a task of that one began later and goes on at the look', async () => {
      const { use, start } = await twoBridges();
      const { state, marks } = away(use);
      await give('given', marks);
      await start();
      expect(use.unfinished).toBe(false);
      state.isAway = false;
      await marks.refresh();
      expect(await says('far')).toBe('was_used');
    });

    it('does not start when the files of the tasks cannot be read at the look', async () => {
      let canRead = true;
      const { use } = await twoBridges({ listNow: path => {
        if (!canRead) throw Object.assign(new Error('not now'), { code: 'EACCES' });
        return useFileActions.listNow(path);
      } });
      const { state, marks } = away(use);
      await give('given', marks);
      canRead = false;
      state.isAway = false;
      await marks.refresh();
      expect(await says('far')).toBe('was_used');
    });

    it('starts when the task of that one had ended before', async () => {
      const { use, start, end } = await twoBridges();
      const { state, marks } = away(use);
      await end(await start());
      await give('given', marks);
      state.isAway = false;
      await marks.refresh();
      expect(await says('far')).toBe('may start');
    });
  });

  it('does not start either while the folder is what cannot be looked at', async () => {
    const { state, marks } = away();
    await give('given', marks);
    state.path = at('given');
    await marks.refresh();
    expect(await says('far')).toBe('was_used');
    state.isAway = false;
    await marks.refresh();
    expect(await says('far')).toBe('may start');
  });

  it('stays marked when something was found in the meantime', async () => {
    const { state, marks } = away();
    await give('given', marks);
    await settings({ far: { args: [at('given/server.js')] } });
    await marks.refresh();
    state.isAway = false;
    await settings({ far: { args: [at('safe/server.js')] } });
    await marks.refresh();
    expect(await says('far')).toBe('was_used');
  });

  it('stays marked when something was found before that', async () => {
    const { state, marks } = away();
    await mkdir(at('second'));
    await settings({ far: { args: [at('given/server.js')] } });
    await give('given', marks);
    await settings({ far: { args: [at('safe/server.js')] } });
    await give('second', marks);
    state.isAway = false;
    await marks.refresh();
    expect(await says('far')).toBe('was_used');
  });

  it('does not start either when its settings were not complete then', async () => {
    const marks = marksOf();
    await writeFile(at('claude.json'), JSON.stringify({ mcpServers: {
      far: { args: [at('given/server.js')] }, near: { ...written({ args: [at('given/server.js')] }), env: { KEY: 1 } }, other: written({}),
    } }));
    await give('given', marks);
    await settings({ far: { args: [at('safe/server.js')] }, near: {}, other: {} });
    const all = async () => [await says('far'), await says('near'), await says('other')];
    expect(await all()).toEqual(['was_used', 'was_used', 'may start']);
    await marks.refresh();
    expect(await all()).toEqual(['may start', 'may start', 'may start']);
  });

  it('a look that began before another folder was given does not count for that one', async () => {
    let away = at('safe');
    let goOn: () => void = () => undefined;
    const back = new Promise<void>(resolve => { goOn = resolve; });
    const lstat = vi.fn<Disk['lstat']>(async path => {
      if (path === '/Volumes/Slow') await back;
      if (path.startsWith(away)) throw Object.assign(new Error('away'), { code: 'EIO' });
      // Not every computer has this folder.
      return realDisk.lstat(path === '/Volumes' ? '/' : path);
    });
    const marks = marksOf({ ...realDisk, lstat });
    for (const folder of ['moved', 'second']) await mkdir(at(folder));
    await writeFile(at('moved/server.js'), 'its text');
    await give('given', marks);
    await marks.refresh();
    expect(await says('far')).toBe('was_used');

    away = at('moved');
    try {
      // It sees all of the server, and waits for the other one.
      await settings({ far: { args: [at('safe/server.js')] }, slow: { args: ['/Volumes/Slow/server.js'] } });
      void marks.refresh();
      await vi.waitFor(() => { expect(lstat).toHaveBeenCalledWith('/Volumes/Slow'); });
      await settings({ far: { args: [at('moved/server.js')] } });
      await give('second', marks);
    } finally {
      goOn();
    }
    await marks.refresh();
    expect(await says('far')).toBe('was_used');
    away = at('nothing');
    await marks.refresh();
    expect(await says('far')).toBe('may start');
  });
});

describe('the places of npm and uv', () => {
  const settingsOfUv = '~/.config/uv/uv.toml';
  beforeEach(async () => { await mkdir(at('.config/uv'), { recursive: true }); });

  it('stop every server until the Bridge sees that the place is empty, and not when it is there again later', async () => {
    await mkdir(at('given/cache'));
    await symlink(at('given/cache'), at('.npm'));
    await (await give())();
    expect(await says()).toBe('~/.npm');
    // A link that leads nowhere is not an empty place.
    await rm(at('given/cache'), { recursive: true });
    expect(await says()).toBe('~/.npm');
    await rm(at('.npm'));
    expect(await says()).toBe('may start');
    await mkdir(at('.npm'));
    expect(await says()).toBe('may start');
  });

  it('are marked as they were when the folder was given, also when the link leads elsewhere by then', async () => {
    await mkdir(at('given/cache'));
    await symlink(at('given/cache'), at('.npm'));
    const takeBack = await give();
    await rm(at('.npm'));
    await rename(at('given/cache'), at('.npm'));
    await takeBack();
    expect(await says()).toBe('~/.npm');
  });

  it('are marked too when the link was made after the folder was given, and nobody looked until it was taken back', async () => {
    await writeFile(at('given/npmrc'), 'its text');
    const takeBack = await give();
    expect(await says()).toBe('may start');
    await symlink(at('given/npmrc'), at('.npmrc'));
    await takeBack();
    expect(await says()).toBe('~/.npmrc');
    await rm(at('.npmrc'));
    expect(await says()).toBe('may start');
    await writeFile(at('.npmrc'), 'made again');
    expect(await says()).toBe('may start');
  });

  it('are marked too when such a link leads to a folder that has the given one in it', async () => {
    await mkdir(at('safe/cache/sub'), { recursive: true });
    await (await give('safe/cache/sub'))();
    expect(await says()).toBe('may start');
    await symlink(at('safe/cache'), at('.npm'));
    expect(await says()).toBe('~/.npm');
  });

  it('are marked too when the folder itself was moved to be on the way there', async () => {
    await mkdir(at('given/conf/uv'), { recursive: true });
    await writeFile(at('given/conf/uv/uv.toml'), 'its text');
    await (await give('given/conf'))();
    expect(await says()).toBe('may start');
    await rm(at('.config'), { recursive: true });
    await rename(at('given/conf'), at('.config'));
    expect(await says()).toBe(settingsOfUv);
  });

  it('are marked also for a folder that is in one of them', async () => {
    await mkdir(at('.npm/_npx'), { recursive: true });
    await (await give('.npm/_npx'))();
    expect(await says()).toBe('~/.npm');
  });

  it('are marked also when it is a run that can write there', async () => {
    for (const folder of ['given', 'safe']) await writeFile(at(folder + '/npmrc'), 'its text');
    const free = holdFolders([at('given')]);
    await symlink(at('given/npmrc'), at('.npmrc'));
    expect(await says()).toBe('writable');
    free();
    await rm(at('.npmrc'));
    await symlink(at('safe/npmrc'), at('.npmrc'));
    expect(await says()).toBe('~/.npmrc');
  });

  it('that cannot be looked at count when a folder is given, and later are no answer', async () => {
    await mkdir(at('.npm'));
    const lstat: Disk['lstat'] = path => path === at('.npm')
      ? Promise.reject(Object.assign(new Error('away'), { code: 'EIO' })) : realDisk.lstat(path);
    const left = (ids: string[], dir = notesDir()) =>
      packageMarks({ dir, user: user(), disk: { ...realDisk, lstat } }).left(ids.map(id => ({ id, path: at('given') })), [{ path: at('given') }], () => true);
    await expect(left([])).rejects.toThrow('cannot be looked at');
    expect(await says()).toBe('may start');
    expect(await left(['fld_old'], at('other notes'))).toEqual(['.npm']);
    await (await give('given', marksOf({ ...realDisk, lstat })))();
    expect(await says()).toBe('~/.npm');
  });

  it('stay marked when such a link was seen once and leads elsewhere by then', async () => {
    for (const folder of ['given', 'safe']) await writeFile(at(folder + '/npmrc'), 'its text');
    const takeBack = await give();
    await symlink(at('given/npmrc'), at('.npmrc'));
    expect(await says()).toBe('writable');
    await rm(at('.npmrc'));
    await symlink(at('safe/npmrc'), at('.npmrc'));
    await takeBack();
    expect(await says()).toBe('~/.npmrc');
  });

  it('may be made again behind a link to the folder, but not lead to another place in it', async () => {
    for (const folder of ['conf', 'more']) {
      await mkdir(at('given/' + folder + '/uv'), { recursive: true });
      await writeFile(at('given/' + folder + '/uv/uv.toml'), 'its text');
    }
    await rm(at('.config'), { recursive: true });
    await symlink(at('given/conf'), at('.config'));
    await (await give())();
    expect(await says()).toBe(settingsOfUv);
    await rm(at('.config/uv/uv.toml'));
    expect(await says()).toBe('may start');
    await writeFile(at('.config/uv/uv.toml'), 'made again');
    expect(await says()).toBe('may start');
    await rm(at('.config'));
    await symlink(at('given/more'), at('.config'));
    expect(await says()).toBe(settingsOfUv);
  });

  it('that were seen empty behind such a link are looked at again when the same folder is given again', async () => {
    await mkdir(at('given/conf/uv'), { recursive: true });
    await rm(at('.config'), { recursive: true });
    await symlink(at('given/conf'), at('.config'));
    const store = storeOf(marksOf());
    const { id } = await store.add({ path: at('given'), access: 'read_write' });
    await store.update({ id, access: 'read' });
    expect(await says()).toBe('may start');
    await rm(at('.config'));
    await store.update({ id, access: 'read_write' });
    await writeFile(at('given/conf/uv/uv.toml'), 'of the run');
    await store.update({ id, access: 'read' });
    await symlink(at('given/conf'), at('.config'));
    expect(await says()).toBe(settingsOfUv);
  });

  it('have no mark because every sandbox may write its logs in one of them', async () => {
    await mkdir(at('.npm/_logs'), { recursive: true });
    const takeBack = await give();
    expect(await says()).toBe('may start');
    await takeBack();
    expect(await says()).toBe('may start');
  });

  it('have no mark because a folder elsewhere is gone, unless they lead there', async () => {
    const marks = packageMarks({ dir: notesDir(), user: user() });
    const left = () => marks.left([{ id: 'fld_old', path: at('old') }], [{ path: at('old') }], () => true);
    expect(await left()).toEqual([]);
    await symlink(at('old/npm'), at('.npm'));
    expect(await left()).toEqual(['.npm']);
  });

  it('are not empty behind a link that leads nowhere now', async () => {
    await mkdir(at('given/conf/uv'), { recursive: true });
    await rm(at('.config'), { recursive: true });
    await symlink(at('given/conf'), at('.config'));
    await (await give())();
    await rm(at('given/conf'), { recursive: true });
    expect(await says()).toBe(settingsOfUv);
    await rm(at('.config'));
    expect(await says()).toBe('may start');
  });

  it('a server in a cache that was made again starts, and one in the old cache does not, wherever that was moved', async () => {
    // Not right in the cache: every command may write to its _logs.
    for (const cache of ['.npm', 'new']) {
      await mkdir(at(cache + '/_npx'), { recursive: true });
      await writeFile(at(cache + '/_npx/server.js'), 'its text');
    }
    await (await give('.npm'))();
    await rename(at('.npm'), at('old'));
    expect(await says()).toBe('may start');
    // Made before the other one was gone, so the two never have the same numbers.
    await rename(at('new'), at('.npm'));
    await settings({ again: { args: [at('.npm/_npx/server.js')] }, old: { args: [at('old/_npx/server.js')] } });
    expect([await says('again'), await says('old')]).toEqual(['may start', 'was_writable']);
  });

  it('a new file with the same text proves nothing', async () => {
    await writeFile(at('.config/uv/uv.toml'), 'the same');
    await (await give('.config/uv'))();
    await rm(at('.config/uv/uv.toml'));
    await writeFile(at('.config/uv/uv.toml'), 'the same');
    expect(await says()).toBe(settingsOfUv);
    await rm(at('.config/uv/uv.toml'));
    expect(await says()).toBe('may start');
    await writeFile(at('.config/uv/uv.toml'), 'the same');
    expect(await says()).toBe('may start');
  });

  it('that they are empty counts only when the agent cannot write there any more, also not in a run', async () => {
    const takeBack = await give('.config/uv');
    expect(await says()).toBe('writable');
    const free = holdFolders([at('.config/uv')]);
    await takeBack();
    expect(await says()).toBe('writable');
    await writeFile(at('.config/uv/uv.toml'), 'of the run');
    free();
    expect(await says()).toBe(settingsOfUv);
  });

  it('nor when the folder itself is gone while it is given, because the agent can make it again', async () => {
    await mkdir(at('.npm'));
    const takeBack = await give('.npm');
    await rm(at('.npm'), { recursive: true });
    await says();
    await mkdir(at('.npm'));
    await takeBack();
    expect(await says()).toBe('~/.npm');
  });

  it('nor when a folder in the place is given and all of it is gone, for the same reason', async () => {
    await mkdir(at('.npm/_npx'), { recursive: true });
    const takeBack = await give('.npm/_npx');
    await rm(at('.npm'), { recursive: true });
    await says();
    await mkdir(at('.npm'));
    await takeBack();
    expect(await says()).toBe('~/.npm');
  });

  it('nor when a folder was given since the look began', async () => {
    await (await give('.config/uv'))();
    const marks = packageMarks({ dir: notesDir(), user: user() });
    expect(await marks.left([], [], () => false)).toEqual(['.config/uv/uv.toml']);
    expect(await marks.left([], [], () => true)).toEqual([]);
  });

  it('nor when one is given while a server is checked', async () => {
    await (await give('.config/uv'))();
    expect(await says('other', () => { mayGive(); return []; })).toBe(settingsOfUv);
    expect(await says()).toBe('may start');
  });

  it('are looked at also for a folder that was given before there were such marks', async () => {
    await mkdir(at('.npm'));
    await (await give('.npm', null))();
    expect(await says()).toBe('~/.npm');
  });

  it('all count when their marks are damaged', async () => {
    await mkdir(at('.npm'));
    await mkdir(notesDir(), { recursive: true });
    await writeFile(join(notesDir(), 'packages.json'), '{ damaged');
    expect(await says()).toBe('~/.npm');
    // The ones that are not there are out of it again.
    expect(JSON.parse(await readFile(join(notesDir(), 'packages.json'), 'utf8'))).toMatchObject({ marked: ['.npm'] });
  });
});
