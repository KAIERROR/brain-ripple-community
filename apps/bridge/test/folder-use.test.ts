// The list of folder tasks on its own: the real folder commands and the real store, with a ps, signals and Claude Codes that
// the test holds in its hand. What needs real programs is in folder-stop.test.ts and folder-run.test.ts.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DesktopOutput } from '@brain-ripple/contracts/desktop';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { StartedClaude } from '../src/claude-process.ts';
import { decideTool } from '../src/claude.ts';
import { folderCommand } from '../src/desktop-folders.ts';
import type { LocalEngine } from '../src/engine.ts';
import { FolderUse, stopWaitMs, type FolderRun } from '../src/folder-use.ts';
import { folderLog, folderStore, pairingMark, type AgentKind, type StoredFolder } from '../src/folders.ts';
import type { ProcessRow, ProcessesRead } from '../src/processes.ts';

const user = process.getuid?.() ?? 0;
const pairing = pairingMark('fake_pairing_token');
// No real program has numbers this high.
const bridgeGroup = 4_500_000;
/** For an answer that has to be that something still runs: long enough for the first looks when ps is quick. */
const soonMs = 400;
/** Longer than it takes from the request to end until a program is made to. */
const patientMs = 4000;

/** What ps shows, and what was sent. */
class World {
  readonly rows = new Map<number, ProcessRow>();
  readonly sent: string[] = [];
  ps: 'reads' | 'fails' | 'too slow' | 'cut off' = 'reads';
  /** What it takes to end a program; undefined: nothing does. */
  endsAt: 'SIGTERM' | 'SIGKILL' | undefined = 'SIGTERM';
  private next = 5_000_000;

  constructor() {
    this.rows.set(process.pid, { pid: process.pid, ppid: 1, pgid: bridgeGroup, uid: user, started: 'the Bridge' });
  }

  /** In a group of its own unless `pgid` says otherwise. */
  start(ppid: number, more: { pid?: number; pgid?: number; uid?: number } = {}) {
    const started = 'start ' + String(this.next += 1);
    const pid = more.pid ?? this.next;
    this.rows.set(pid, { pid, ppid, pgid: more.pgid ?? pid, uid: more.uid ?? user, started });
    return pid;
  }

  end(pid: number) {
    this.rows.delete(pid);
    for (const row of this.rows.values()) if (row.ppid === pid) this.rows.set(row.pid, { ...row, ppid: 1 });
  }

  readonly read = async (): Promise<ProcessesRead> => {
    await Promise.resolve();
    if (this.ps === 'too slow') await new Promise(resolve => setTimeout(resolve, 1000));
    if (this.ps === 'fails' || this.ps === 'too slow') throw new Error('ps failed');
    return { rows: new Map(this.rows), whole: this.ps !== 'cut off' };
  };

  readonly send = (target: number, signal: NodeJS.Signals) => {
    this.sent.push(String(target) + ' ' + signal);
    if (this.endsAt === undefined || (this.endsAt === 'SIGKILL' && signal !== 'SIGKILL')) return;
    for (const row of [...this.rows.values()]) if (target < 0 ? row.pgid === -target : row.pid === target) this.end(row.pid);
  };
}

class Claude implements StartedClaude {
  readonly pid: number;
  readonly got: string[] = [];
  endsAt: World['endsAt'] = 'SIGTERM';
  private over = false;
  private readonly told: (() => void)[] = [];

  constructor() { this.pid = world.start(process.pid, { pgid: bridgeGroup }); }
  readonly gone = () => this.over;
  readonly onGone = (told: () => void) => { if (this.over) told(); else this.told.push(told); };
  readonly kill = (signal: NodeJS.Signals) => {
    this.got.push(signal);
    if (this.endsAt === 'SIGTERM' || this.endsAt === signal) this.end();
  };

  end() {
    if (this.over) return;
    this.over = true;
    world.end(this.pid);
    for (const told of this.told) told();
  }
}

interface Work { folders: StoredFolder[]; run: FolderRun; claude: Claude; finish: () => void }

let home = '';
let app = '';
let inner = '';
let world: World;
let use: FolderUse;
let hooks: { foldersRead?: () => Promise<void>; saving?: () => Promise<void> };
let time: string;
/** The tasks that run, by id, as the Bridge has them. */
let running: Map<string, () => void>;
let stopped: string[];
let claudes: Claude[];

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-folder-use-')));
  app = join(home, 'Projects', 'app');
  inner = join(app, 'inner');
  await mkdir(join(inner, 'deep'), { recursive: true });
  world = new World();
  hooks = {};
  time = '2026-12-28T01:00:00.000Z';
  running = new Map();
  stopped = [];
  claudes = [];
  use = new FolderUse({
    stopTasks: (ids) => { for (const id of ids) { stopped.push(id); running.get(id)?.(); } },
    read: world.read, send: world.send, now: () => new Date(time),
    foldersRead: () => hooks.foldersRead?.() ?? Promise.resolve(), saving: () => hooks.saving?.() ?? Promise.resolve(),
  });
});
afterEach(async () => {
  for (const claude of claudes) claude.end();
  world.ps = 'reads';
  for (const pid of [...world.rows.keys()]) if (pid !== process.pid) world.end(pid);
  await rm(home, { recursive: true, force: true });
});

/** One person's folders on this computer, and the App's commands about them. */
function person(name = 'mine') {
  const key = 'lk_' + name;
  const root = join(home, '.brain-ripple', 'scopes', name);
  const store = folderStore({ root, home, pairing });
  const ask = (command: string, input: unknown = {}, waitMs = patientMs) => folderCommand(command, input, {
    store, log: folderLog(root), places: { home }, key, use,
    moment: { readAt: performance.now() - stopWaitMs + waitMs, saved: () => undefined },
  });
  const done = async (command: string, input: unknown = {}) => {
    const result = await ask(command, input);
    if (!result.ok) throw new Error(command + ': ' + result.error);
    return result.output;
  };
  return {
    key, store, ask, done,
    add: async (path: string, settings: Partial<Pick<StoredFolder, 'access' | 'agents'>> = {}) =>
      (await done('folder_add', { path, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal', ...settings }) as { id: string }).id,
    list: async () => await done('folders_list') as DesktopOutput<'folders_list'>,
  };
}
type Person = ReturnType<typeof person>;
const stopping = async (who: Person) => (await who.list()).stopping ?? [];

/** A task whose Claude Code runs. Told to stop, its run ends, and so does Claude Code unless it `stays`. */
async function work(who: Person, name: string, { agent = 'staff', stays = false }: { agent?: AgentKind; stays?: boolean } = {}): Promise<Work> {
  const id = 'tsk_' + name;
  const { folders, run } = await use.start({ taskId: id, agent, key: who.key }, who.store.load);
  if (!run) throw new Error('no folders');
  const claude = new Claude();
  claudes.push(claude);
  if (stays) claude.endsAt = undefined;
  run.started(claude);
  const finish = () => {
    if (running.get(id) === stop) running.delete(id);
    run.returned();
  };
  const stop = () => {
    run.aborted();
    if (!stays) claude.end();
    finish();
  };
  running.set(id, stop);
  return { folders, run, claude, finish };
}

/** A task that ended as it should, and what it left behind when Claude Code was gone. */
async function finished(who: Person, name: string, start: (claude: number) => void) {
  const task = await work(who, name);
  task.run.allowed();
  start(task.claude.pid);
  await task.run.look();
  task.claude.end();
  task.finish();
  return task;
}

const inUse = { ok: false, error: 'in_use' };
const stillStopping = { ok: false, error: 'still_stopping' };
const revoked = (tasks: string[], count = 1) => ({ ok: true, output: { revoked: count, stopped_task_ids: tasks } });

describe('which tasks a change is about', () => {
  it('a task of the key before, when the folder is made staff only: it is listed as that', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(app);
    await work(before, 'one', { agent: 'personal', stays: true });
    const id = await now.add(app);
    expect(await now.ask('folder_update', { id, agents: 'staff', confirm: true }, soonMs)).toEqual(stillStopping);
    expect(stopped).toEqual(['tsk_one']);
    expect(await stopping(now)).toEqual([{ id, name: 'app', change: 'staff_only', since: time }]);
  });

  it('a list that changed without a command: each folder is listed as what was taken away', async () => {
    const me = person();
    const [gone, staff, read] = [join(home, 'gone'), join(home, 'staff'), join(home, 'read')];
    for (const path of [gone, staff, read]) await mkdir(path);
    const ids = { gone: await me.add(gone), staff: await me.add(staff), read: await me.add(read) };
    await work(me, 'one', { agent: 'personal' });
    await me.store.revoke({ id: ids.gone });
    await me.store.update({ id: ids.staff, agents: 'staff' });
    await me.store.update({ id: ids.read, access: 'read' });
    const listed = await stopping(me);
    expect(Object.fromEntries(listed.map(each => [each.name, each.change]))).toEqual({ gone: 'revoked', staff: 'staff_only', read: 'read_only' });
  });

  it('a list that changed without a command: revoking all folders asks about the one that is gone too', async () => {
    const me = person();
    const id = await me.add(app);
    await work(me, 'one');
    await me.store.revoke({ id });
    expect(await me.ask('folder_revoke', { all: true })).toEqual(inUse);
    expect(await me.ask('folder_revoke', { all: true, confirm: true })).toEqual(revoked(['tsk_one'], 0));
  });

  it('read only and open to personal Agents in one step gives a writer less all the same', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(app);
    await work(before, 'one');
    const id = await now.add(app, { agents: 'staff' });
    const change = { id, access: 'read', agents: 'staff_and_personal' };
    expect(await now.ask('folder_update', change)).toEqual(inUse);
    expect(await now.ask('folder_update', { ...change, confirm: true })).toMatchObject({ ok: true });
    expect(stopped).toEqual(['tsk_one']);
  });

  it('the same folder counts whatever its id is: added again, or by the next key', async () => {
    const before = person('before');
    const now = person('now');
    const first = await before.add(app);
    await work(before, 'one', { stays: true });
    expect(await before.ask('folder_revoke', { id: first, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await before.ask('folder_revoke', { id: await before.add(app), confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await now.ask('folder_revoke', { id: await now.add(app), confirm: true }, soonMs)).toEqual(stillStopping);
  });

  it('a task of the key before that has a folder inside the revoked one ends', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(inner);
    await work(before, 'one');
    expect(await now.ask('folder_revoke', { id: await now.add(app), confirm: true })).toEqual(revoked(['tsk_one']));
  });

  it('a task of the key before that has a folder around the revoked one ends', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(app);
    await work(before, 'one');
    expect(await now.ask('folder_revoke', { id: await now.add(inner), confirm: true })).toEqual(revoked(['tsk_one']));
  });

  it('a change that gives more, or only another data level, is about nobody', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(app);
    await work(before, 'one');
    const id = await now.add(app, { access: 'read', agents: 'staff' });
    expect(await now.ask('folder_update', { id, access: 'read_write' })).toMatchObject({ ok: true });
    expect(await now.ask('folder_update', { id, agents: 'staff_and_personal' })).toMatchObject({ ok: true });
    expect(await now.ask('folder_update', { id, max_data_level: 'public' })).toMatchObject({ ok: true });
    expect(stopped).toEqual([]);
  });

  it('a folder that was deleted from the disk since counts by the path that was saved', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(app);
    await work(before, 'one', { stays: true });
    const id = await now.add(app);
    await rm(app, { recursive: true });
    expect(await now.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
  });

  it('a folder that was not there when the task started counts too', async () => {
    const me = person();
    const other = join(home, 'other');
    await mkdir(other);
    await me.add(other);
    const id = await me.add(app);
    await rm(app, { recursive: true });
    await work(me, 'one');
    await mkdir(app);
    expect(await me.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
  });

  it('what the list of the key before still gives does not matter', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(app);
    await work(before, 'one');
    expect(await now.ask('folder_revoke', { id: await now.add(app), confirm: true })).toEqual(revoked(['tsk_one']));
    expect((await before.list()).items).toHaveLength(1);
  });

  it('a task that has the folder around it, which is still given, goes on', async () => {
    const me = person();
    await me.add(app);
    await work(me, 'one');
    expect(await me.ask('folder_revoke', { id: await me.add(inner) })).toEqual(revoked([]));
    expect(stopped).toEqual([]);
  });

  it('a person never sees the folder names of another key', async () => {
    const before = person('before');
    const now = person('now');
    const [first, second] = [await before.add(app), await before.add(inner)];
    await work(before, 'one', { stays: true });
    expect(await before.ask('folder_revoke', { id: first, confirm: true }, soonMs)).toEqual(stillStopping);
    // This one without a command, so that only the list of tasks knows it.
    await before.store.revoke({ id: second });
    expect(await stopping(before)).toHaveLength(2);
    expect(await now.list()).toEqual({ items: [] });
  });
});

describe('a task that starts while the list changes', () => {
  /** Runs `meanwhile` once, after the task has read its folders and before it is on the list. */
  const once = (meanwhile: () => Promise<unknown>) => {
    hooks.foldersRead = async () => {
      delete hooks.foldersRead;
      await meanwhile();
    };
  };

  it('gets the new list when a folder was revoked in between', async () => {
    const me = person();
    const id = await me.add(app);
    once(() => me.done('folder_revoke', { id }));
    expect(await use.start({ taskId: 'tsk_one', agent: 'staff', key: me.key }, me.store.load)).toEqual({ folders: [], run: undefined });
  });

  it('gets the new list when a stricter folder inside was added in between', async () => {
    const me = person();
    await me.add(app);
    once(() => me.add(inner, { access: 'read' }));
    expect((await work(me, 'one')).folders.map(folder => folder.access)).toEqual(['read_write', 'read']);
  });

  it('ends when it came while the list was being saved', async () => {
    const me = person();
    const id = await me.add(app);
    hooks.saving = async () => { await work(me, 'late'); };
    expect(await me.ask('folder_revoke', { id })).toEqual(revoked(['tsk_late']));
    expect(stopped).toEqual(['tsk_late']);
  });

  it('nothing is stopped when the list could not be saved', async () => {
    const me = person();
    const id = await me.add(app);
    await work(me, 'one');
    hooks.saving = () => Promise.reject(new Error('the disk is full'));
    await expect(me.ask('folder_revoke', { id, confirm: true })).rejects.toThrow('the disk is full');
    expect(stopped).toEqual([]);
    expect(await me.list()).toMatchObject({ items: [{ id }] });
    expect(await stopping(me)).toEqual([]);
  });
});

describe('two changes at the same time', () => {
  /** Runs `meanwhile` once, after a change has asked about the tasks and before it is saved. */
  const once = (meanwhile: () => Promise<unknown>) => {
    hooks.saving = async () => {
      delete hooks.saving;
      await meanwhile();
    };
  };

  it('a folder that was revoked while another one was being changed stays revoked', async () => {
    const me = person();
    const [id, gone] = [await me.add(app), await me.add(inner)];
    once(() => me.done('folder_revoke', { id: gone }));
    await me.done('folder_update', { id, max_data_level: 'public' });
    expect((await me.list()).items).toMatchObject([{ id, max_data_level: 'public' }]);
  });

  it('a folder that was changed while another one was being revoked stays changed', async () => {
    const me = person();
    const [id, gone] = [await me.add(app), await me.add(inner)];
    once(() => me.done('folder_update', { id, access: 'read' }));
    await me.done('folder_revoke', { id: gone });
    expect((await me.list()).items).toMatchObject([{ id, access: 'read' }]);
  });
});

describe('a revoke of which there is no note', () => {
  it('and a task that has not stopped: the answer says both', async () => {
    const me = person();
    const id = await me.add(app);
    await work(me, 'one', { stays: true });
    const notes = join(home, '.brain-ripple', 'folder-notes');
    await rm(notes, { recursive: true });
    await writeFile(notes, 'not a folder');
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual({ ok: false, error: 'still_stopping_not_noted' });
    expect((await me.list()).items).toEqual([]);
    expect(await stopping(me)).toMatchObject([{ id, change: 'revoked' }]);
  });
});

describe('a run that is over', () => {
  it('while its Claude Code is not: that still counts, and the Bridge ends it itself', async () => {
    const me = person();
    const id = await me.add(app);
    const { claude, finish } = await work(me, 'one');
    finish();
    expect(await me.ask('folder_revoke', { id })).toEqual(inUse);
    expect(claude.gone()).toBe(false);
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(claude.gone()).toBe(true);
    expect(claude.got).toEqual(['SIGTERM']);
  });

  it('a Claude Code that does not end when the Bridge asks is made to', async () => {
    const me = person();
    const id = await me.add(app);
    const { claude, finish } = await work(me, 'one');
    claude.endsAt = 'SIGKILL';
    finish();
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(claude.got).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('is not stopped through its task id: the same task may run again', async () => {
    const me = person();
    const id = await me.add(app);
    const other = join(home, 'other');
    await mkdir(other);
    let program = 0;
    await finished(me, 'one', (claude) => { program = world.start(claude); });
    const second = await me.add(other);
    // Without the first folder: the same task again, with another list.
    await use.start({ taskId: 'tsk_one', agent: 'staff', key: me.key }, async () => (await me.store.load()).filter(folder => folder.id === second));
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(world.rows.has(program)).toBe(false);
    expect(stopped).toEqual([]);
  });

  it('a folder that was taken from it is remembered for that run, not for its task id', async () => {
    const me = person();
    const id = await me.add(app);
    const other = join(home, 'other');
    await mkdir(other);
    let program = 0;
    await finished(me, 'one', (claude) => { program = world.start(claude); });
    world.endsAt = undefined;
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    const second = await me.add(other);
    await work(me, 'one');
    expect(await me.ask('folder_revoke', { id }, soonMs)).toEqual(stillStopping);
    expect(stopped).toEqual([]);
    world.end(program);
    expect(await stopping(me)).toEqual([]);
    expect(await me.ask('folder_revoke', { id: second })).toEqual(inUse);
  });
});

describe('what a Claude Code left behind', () => {
  it('ps never answered: it still counts, and the folder is closed', async () => {
    const me = person();
    const id = await me.add(app);
    world.ps = 'fails';
    await finished(me, 'one', () => undefined);
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await me.list()).toMatchObject({ items: [], stopping: [{ id, change: 'revoked', restart_needed: true }] });
  });

  it('ps failed at the result and answers now, without that Claude Code: it still counts', async () => {
    const me = person();
    const id = await me.add(app);
    world.ps = 'fails';
    await finished(me, 'one', () => undefined);
    world.ps = 'reads';
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect((await me.list()).items).toEqual([]);
  });

  it('ps answered without a row for that Claude Code: that look does not count', async () => {
    const me = person();
    const id = await me.add(app);
    await finished(me, 'one', (claude) => { world.rows.delete(claude); });
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
  });

  it('ps answered with a line that cannot be read: that look does not count', async () => {
    const me = person();
    const id = await me.add(app);
    await finished(me, 'one', () => { world.ps = 'cut off'; });
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
  });

  it('ps fails or is too slow while a task is stopped: the answer is not that all has ended', async () => {
    const me = person();
    for (const ps of ['fails', 'too slow'] as const) {
      const id = await me.add(app);
      const { run } = await work(me, ps);
      run.allowed();
      await run.look();
      world.ps = ps;
      expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
      world.ps = 'reads';
      expect(await stopping(me)).toEqual([]);
    }
  });

  it('it failed at once and no command was allowed: nothing is waited for, even without ps', async () => {
    const me = person();
    const id = await me.add(app);
    world.ps = 'fails';
    const { claude, finish } = await work(me, 'one');
    claude.end();
    finish();
    expect(await me.ask('folder_revoke', { id })).toEqual(revoked([]));
  });

  it('a command that was allowed after the last look: nobody knows what it left', async () => {
    const me = person();
    const id = await me.add(app);
    const { run, claude, finish } = await work(me, 'one');
    run.allowed();
    await run.look();
    run.allowed();
    claude.end();
    finish();
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
  });

  it('a look between the question and the yes comes too early: the command starts after the yes', async () => {
    const me = person();
    const id = await me.add(app);
    const { run, claude, finish } = await work(me, 'one');
    const input = {
      model: '', cwd: home, local: { use: run },
      task: { task_id: 'tsk_one', agent: { name: '助理', system_prompt: '', model: { engine: 'claude', model: '' } }, prompt: 'x', context: [],
        action_level: 'A3', data_level: 'internal', allowed_accounts: ['personal'] },
      tools: { signal: new AbortController().signal, emit: () => Promise.resolve({ results: [] }), requestAction: async () => {
        await run.look();
        return true;
      } },
    } as unknown as Parameters<LocalEngine['run']>[0];
    expect(await decideTool(input, 'Bash', { command: 'make' })).toMatchObject({ allow: true });
    claude.end();
    finish();
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
  });

  it('a program that one of its programs started later ends too', async () => {
    const me = person();
    const id = await me.add(app);
    let first = 0;
    await finished(me, 'one', (claude) => { first = world.start(claude); });
    const later = world.start(first);
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect([first, later].filter(pid => world.rows.has(pid))).toEqual([]);
  });

  it('one that shows only in the last read before the first signal is sent ends too', async () => {
    const me = person();
    const id = await me.add(app);
    let first = 0;
    let later = 0;
    await finished(me, 'one', (claude) => { first = world.start(claude, { pgid: bridgeGroup }); });
    // After the question whether anybody uses the folder.
    hooks.saving = () => {
      later = world.start(first, { pgid: bridgeGroup });
      return Promise.resolve();
    };
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(later).not.toBe(0);
    expect(world.rows.has(later)).toBe(false);
  });

  it('a number that another program has now is left alone, with all that is under it', async () => {
    const me = person();
    const id = await me.add(app);
    let first = 0;
    await finished(me, 'one', (claude) => { first = world.start(claude, { pgid: bridgeGroup }); });
    world.end(first);
    world.start(1, { pid: first, pgid: bridgeGroup });
    world.start(first, { pgid: bridgeGroup });
    expect(await me.ask('folder_revoke', { id })).toEqual(revoked([]));
    expect(world.sent).toEqual([]);
  });

  it('programs of another user are not sent anything, and still count', async () => {
    const me = person();
    const id = await me.add(app);
    let leader = 0;
    let member = 0;
    let alone = 0;
    await finished(me, 'one', (claude) => {
      leader = world.start(claude);
      member = world.start(leader, { pgid: leader, uid: user + 1 });
      alone = world.start(claude, { pgid: bridgeGroup, uid: user + 1 });
    });
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    for (const target of [-leader, member, alone]) expect(world.sent.map(each => Number(each.split(' ')[0]))).not.toContain(target);
  });
});

describe('a group that a program of Claude Code leads', () => {
  it('the leader ended and another one stays: it still counts, and is made to end', async () => {
    const me = person();
    const id = await me.add(app);
    let leader = 0;
    let other = 0;
    await finished(me, 'one', (claude) => {
      leader = world.start(claude);
      other = world.start(leader, { pgid: leader });
    });
    world.end(leader);
    world.endsAt = 'SIGKILL';
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(world.rows.has(other)).toBe(false);
    expect(world.sent).toEqual([`-${String(leader)} SIGTERM`, `-${String(leader)} SIGKILL`]);
  });

  it('a member that no longer has a parent here counts from the read that shows the leader', async () => {
    const me = person();
    const id = await me.add(app);
    const { run, claude, finish } = await work(me, 'one');
    run.allowed();
    const leader = world.start(claude.pid);
    const other = world.start(1, { pgid: leader });
    await run.look();
    world.end(leader);
    claude.end();
    finish();
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(world.rows.has(other)).toBe(false);
  });

  it('only strangers have its number now: they are neither counted as ours nor sent anything', async () => {
    const me = person();
    const id = await me.add(app);
    let leader = 0;
    await finished(me, 'one', (claude) => { leader = world.start(claude); });
    world.end(leader);
    world.start(1, { pgid: leader });
    world.start(1, { pgid: leader });
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(world.sent).toEqual([]);
  });

  it('it was seen empty: whoever has its number later is a stranger', async () => {
    const me = person();
    const id = await me.add(app);
    let leader = 0;
    let alone = 0;
    const { run } = await finished(me, 'one', (claude) => {
      leader = world.start(claude);
      alone = world.start(claude, { pgid: bridgeGroup });
    });
    world.end(leader);
    await run.look();
    world.end(alone);
    world.start(1, { pgid: leader });
    expect(await me.ask('folder_revoke', { id })).toEqual(revoked([]));
    expect(world.sent).toEqual([]);
  });

  it('it was seen empty, and Claude Code leads one with the same number again: that counts whole', async () => {
    const me = person();
    const id = await me.add(app);
    const { run, claude, finish } = await work(me, 'one');
    const leader = world.start(claude.pid);
    await run.look();
    world.end(leader);
    await run.look();
    world.start(claude.pid, { pid: leader });
    const other = world.start(1, { pgid: leader });
    await run.look();
    claude.end();
    finish();
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(world.rows.has(other)).toBe(false);
  });

  it('a program that leads a group only later: from then on the group counts', async () => {
    const me = person();
    const id = await me.add(app);
    const { run, claude, finish } = await work(me, 'one');
    const first = world.start(claude.pid, { pgid: bridgeGroup });
    await run.look();
    const row = world.rows.get(first);
    if (row) world.rows.set(first, { ...row, pgid: first });
    const other = world.start(1, { pgid: first });
    await run.look();
    world.end(first);
    claude.end();
    finish();
    expect(await me.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_one']));
    expect(world.rows.has(other)).toBe(false);
  });
});

describe('a change that was asked for again while tasks are still being stopped', () => {
  it('revoked again, one folder or all of them: the answer is still not that all has ended', async () => {
    const me = person();
    const id = await me.add(app);
    await work(me, 'one', { stays: true });
    for (const input of [{ id }, { id }, { all: true }, { all: true }]) {
      expect(await me.ask('folder_revoke', { ...input, confirm: true }, soonMs)).toEqual(stillStopping);
    }
    expect(stopped).toEqual(['tsk_one']);
  });

  it('narrowed again: the answer is still not that all has ended', async () => {
    const me = person();
    const read = await me.add(app);
    const staff = await me.add(join(home, 'Projects'));
    await work(me, 'one', { agent: 'personal', stays: true });
    for (const input of [{ id: read, access: 'read' }, { id: read, access: 'read' }, { id: staff, agents: 'staff' }, { id: staff, agents: 'staff' }]) {
      expect(await me.ask('folder_update', { ...input, confirm: true }, soonMs)).toEqual(stillStopping);
    }
  });

  it('by another key that added the same folder: its own list tells of it until the task has ended', async () => {
    const before = person('before');
    const now = person('now');
    await before.add(app);
    const { claude } = await work(before, 'one', { stays: true });
    const id = await now.add(app);
    expect(await now.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await now.list()).toEqual({ items: [], stopping: [{ id, name: 'app', change: 'revoked', since: time }] });
    expect(await now.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await now.ask('folder_revoke', { all: true, confirm: true }, soonMs)).toEqual(stillStopping);
    claude.end();
    expect(await now.list()).toEqual({ items: [] });
    expect(await now.ask('folder_revoke', { id })).toEqual({ ok: false, error: 'not_found' });
  });

  it('it asks only when somebody would have to stop who was not told yet', async () => {
    const me = person();
    const id = await me.add(app);
    await work(me, 'one', { stays: true });
    expect(await me.ask('folder_update', { id, access: 'read', confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await me.ask('folder_update', { id, access: 'read' }, soonMs)).toEqual(stillStopping);
    await me.done('folder_update', { id, access: 'read_write' });
    await work(me, 'two');
    expect(await me.ask('folder_update', { id, access: 'read' }, soonMs)).toEqual(inUse);
  });

  it('another folder of a task that is already being stopped: its own change is saved all the same', async () => {
    const me = person();
    const other = join(home, 'other');
    await mkdir(other);
    const [first, second] = [await me.add(app), await me.add(other)];
    await work(me, 'one', { stays: true });
    expect(await me.ask('folder_revoke', { id: first, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await me.ask('folder_revoke', { id: second }, soonMs)).toEqual(stillStopping);
    expect((await me.list()).items).toEqual([]);
  });

  it('the folder was given again meanwhile: a new task is not mistaken for the old one', async () => {
    const me = person();
    const id = await me.add(app);
    const { claude } = await work(me, 'old', { stays: true });
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    await me.add(app);
    await work(me, 'new');
    claude.end();
    expect(await stopping(me)).toEqual([]);
    expect(stopped).toEqual(['tsk_old']);
  });
});

describe('what the list says about a folder that is still being taken away', () => {
  it('two changes of one folder are one entry: revoked before staff only before read only, since the first one', async () => {
    const me = person();
    const id = await me.add(app);
    await work(me, 'personal', { agent: 'personal', stays: true });
    expect(await me.ask('folder_update', { id, agents: 'staff', confirm: true }, soonMs)).toEqual(stillStopping);
    const first = time;
    time = '2026-12-28T02:00:00.000Z';
    await work(me, 'staff', { stays: true });
    expect(await me.ask('folder_update', { id, access: 'read', confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await stopping(me)).toEqual([{ id, name: 'app', change: 'staff_only', since: first }]);
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    const again = await me.add(app);
    await work(me, 'again', { stays: true });
    expect(await me.ask('folder_update', { id: again, access: 'read', confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await stopping(me)).toEqual([{ id: again, name: 'app', change: 'revoked', since: first, authorized_again: true }]);
  });

  it('it is given again only when it gives what was taken away', async () => {
    const me = person();
    const id = await me.add(app);
    await work(me, 'one', { agent: 'personal', stays: true });
    expect(await me.ask('folder_update', { id, access: 'read', confirm: true }, soonMs)).toEqual(stillStopping);
    expect((await stopping(me))[0]).not.toHaveProperty('authorized_again');
    await me.done('folder_update', { id, access: 'read_write' });
    expect(await stopping(me)).toMatchObject([{ change: 'read_only', authorized_again: true }]);
    expect(await me.ask('folder_update', { id, agents: 'staff', confirm: true }, soonMs)).toEqual(stillStopping);
    expect((await stopping(me))[0]).not.toHaveProperty('authorized_again');
    await me.done('folder_update', { id, agents: 'staff_and_personal' });
    expect(await stopping(me)).toMatchObject([{ change: 'staff_only', authorized_again: true }]);
  });

  it('only a restart helps for one of the tasks: it says so', async () => {
    const me = person();
    const id = await me.add(app);
    world.ps = 'fails';
    await finished(me, 'unsure', () => undefined);
    world.ps = 'reads';
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    const again = await me.add(app);
    await work(me, 'one', { stays: true });
    expect(await me.ask('folder_revoke', { id: again, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await stopping(me)).toMatchObject([{ id: again, restart_needed: true }]);
  });

  it('a folder around it is still given: the name of the innermost one, and only for a revoked folder', async () => {
    const me = person();
    const deep = join(inner, 'deep');
    await me.add(app);
    await me.add(inner);
    const id = await me.add(deep);
    await work(me, 'one', { agent: 'personal', stays: true });
    for (const change of [{ access: 'read' }, { agents: 'staff' }]) {
      expect(await me.ask('folder_update', { id, ...change, confirm: true }, soonMs)).toEqual(stillStopping);
      expect((await stopping(me))[0]).not.toHaveProperty('outer_name');
    }
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await stopping(me)).toMatchObject([{ id, change: 'revoked', outer_name: basename(inner) }]);
  });

  it('a folder inside it has its own settings: it says so for every change, and only then', async () => {
    const me = person();
    const id = await me.add(app);
    // Of another key: this person is not told about it.
    await person('before').add(inner);
    await work(me, 'one', { agent: 'personal', stays: true });
    expect(await me.ask('folder_update', { id, access: 'read', confirm: true }, soonMs)).toEqual(stillStopping);
    expect((await stopping(me))[0]).not.toHaveProperty('inner_granted');
    const own = await me.add(inner);
    expect(await stopping(me)).toMatchObject([{ change: 'read_only', inner_granted: true }]);
    expect(await me.ask('folder_update', { id, agents: 'staff', confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await stopping(me)).toMatchObject([{ change: 'staff_only', inner_granted: true }]);
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(await stopping(me)).toMatchObject([{ change: 'revoked', inner_granted: true }]);
    await me.store.revoke({ id: own });
    expect((await stopping(me)).find(each => each.id === id)).not.toHaveProperty('inner_granted');
  });
});

describe('a stricter folder is added inside another one', () => {
  const added = async (outer: Parameters<Person['add']>[1], settings: Parameters<Person['add']>[1], agent?: AgentKind) => {
    const me = person();
    await me.add(app, outer);
    if (agent) await work(me, 'one', { agent });
    const output = await me.done('folder_add', { path: inner, access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal', ...settings });
    expect(stopped).toEqual([]);
    return (output as DesktopOutput<'folder_add'>).outer_wider;
  };

  it('read only inside one that may be written, and a task has that one: it says so', async () => {
    expect(await added({}, { access: 'read' }, 'staff')).toBe('in_use');
  });
  it('staff only inside one for personal Agents, and the task of one has it: it says so', async () => {
    expect(await added({ access: 'read' }, { access: 'read', agents: 'staff' }, 'personal')).toBe('in_use');
  });
  it('the task there does not have more than the new one gives: only that the one around it is wider', async () => {
    expect(await added({ access: 'read' }, { access: 'read', agents: 'staff' }, 'staff')).toBe('unused');
  });
  it('no task has the one around it: only that it is wider', async () => {
    expect(await added({}, { access: 'read' })).toBe('unused');
  });
  it('it gives as much as the one around it: nothing is said', async () => {
    expect(await added({}, {}, 'staff')).toBeUndefined();
  });
});

describe('the Bridge itself ends', () => {
  it('who was told to stop is asked once more before being made to end, and nobody else is sent anything', async () => {
    const me = person();
    const other = join(home, 'other');
    await mkdir(other);
    const id = await me.add(app);
    let first = 0;
    await finished(me, 'one', (claude) => { first = world.start(claude); });
    await me.add(other);
    const mine = (await me.store.load()).filter(folder => folder.path === other);
    const { run } = await use.start({ taskId: 'tsk_two', agent: 'staff', key: me.key }, () => Promise.resolve(mine));
    const claude = new Claude();
    claudes.push(claude);
    run?.started(claude);
    const left = world.start(claude.pid);
    await run?.look();
    claude.end();
    run?.returned();
    world.endsAt = undefined;
    expect(await me.ask('folder_revoke', { id, confirm: true }, soonMs)).toEqual(stillStopping);
    expect(world.sent).toEqual([`-${String(first)} SIGTERM`]);
    await use.end(false, 5000);
    expect(world.sent.slice(0, 3)).toEqual([`-${String(first)} SIGTERM`, `-${String(first)} SIGTERM`, `-${String(first)} SIGKILL`]);
    expect(world.sent.some(each => each.startsWith(`-${String(left)} `))).toBe(false);
  }, 20_000);

  it('everything is to end: also what nobody was told to stop', async () => {
    const me = person();
    await me.add(app);
    let left = 0;
    await finished(me, 'one', (claude) => { left = world.start(claude); });
    await use.end(true, 5000);
    expect(world.rows.has(left)).toBe(false);
  }, 20_000);
});
