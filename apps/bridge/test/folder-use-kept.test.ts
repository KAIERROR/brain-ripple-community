// What the Bridge still knows about the tasks that have authorized folders after it ended and started again, and what two
// Bridges on one Mac know of each other. The files are real, and so are the App's commands; the programs are in the test's
// hand (bridge-mac.ts). The commands that have to wait for the files are in desktop-waiting.test.ts.
import { existsSync, rmSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { newUseId, useFileActions } from '../src/use-files.ts';
import { gate, inUse, Mac, never, revoked, shortMs, soonMs, stillStopping, within, type Bridge } from './bridge-mac.ts';

const mine = 'lk_mine';
const other = 'lk_other';
/** Nobody can tell what is left: only a restart of the Mac is sure. */
const unknown = { restart_needed: true, not_ended_cleanly: true };

let mac: Mac;
beforeEach(async () => { mac = await Mac.start(); });
afterEach(async () => { await mac.remove(); });

const quote = () => mac.folder('quote');
const refused = (code: string) => Object.assign(new Error(code), { code });
/** Where the files of this key are. */
const kept = (key: string, kind: 'running' | 'stopping') => join(mac.places(key)[0] ?? '', kind);

/** A Bridge with one authorized folder. */
async function withFolder(key = mine) {
  const bridge = mac.bridge({ key });
  return { bridge, id: await bridge.add(await quote()) };
}

/** The Bridge ended from one moment to the next while a task ran, and then what it had started ended too. */
async function endedAtWork(how: Parameters<Bridge['work']>[1] = {}) {
  const { bridge: before, id } = await withFolder(how.key);
  const { claude } = await before.work('quote', how);
  before.crash();
  mac.world.endAll();
  return { before, id, claude };
}

/** The Bridge ends while the App's change is being saved: noted, and not made. */
async function endedAtSaving(bridge: Bridge, command: string, input: unknown) {
  const saving = gate();
  bridge.saving = () => {
    saving.open();
    return never();
  };
  void bridge.ask(command, input);
  await saving.opened;
  expect(mac.files('stopping')).toHaveLength(1);
  bridge.crash();
}

describe('after the Bridge ended while a task ran', () => {
  it('a folder whose task was allowed a command is still in use, and only a restart of the Mac is sure', async () => {
    const { id } = await endedAtWork({ allowed: true });
    const bridge = mac.bridge();
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    expect(await bridge.stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time, ...unknown }]);
  });

  it('a restart of the Mac ends everything, and the files of before are deleted', async () => {
    const { id } = await endedAtWork({ allowed: true });
    mac.restart();
    const bridge = mac.bridge();
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
    await expect.poll(() => mac.files('running')).toEqual([]);
  });

  it('a folder whose task was never allowed a command is free as soon as its Claude Code is gone', async () => {
    const { id } = await endedAtWork();
    const bridge = mac.bridge();
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
    await expect.poll(() => mac.files('running')).toEqual([]);
  });

  it('a Claude Code that was about to start may run, although nobody noted its number', async () => {
    const { bridge: before, id } = await withFolder();
    const { run } = await before.use.start({ taskId: 'tsk_quote', agent: 'staff', key: mine }, mac.store(mine).load);
    await run.opening(true);
    expect(before.noted('tsk_quote')).toMatchObject({ claudes: [{ state: 'opening' }], user_mcp: true });
    before.crash();
    expect(await mac.bridge().ask('folder_revoke', { id })).toEqual(inUse);
  });

  it('what a task left behind is found again and ended as a whole group, once the person says so', async () => {
    const { bridge: before, id } = await withFolder();
    let server = 0;
    await before.finished('build', claude => { server = mac.world.start(claude); });
    before.crash();
    const bridge = mac.bridge();
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
    expect(mac.world.sent).toEqual([]);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_build']));
    expect(mac.world.sent).toEqual([`-${String(server)} SIGTERM`]);
    await expect.poll(() => [...mac.files('running'), ...mac.files('stopping')]).toEqual([]);
  });

  it('a group whose first program is gone still counts as a whole, with what joined it later', async () => {
    const { bridge: before, id } = await withFolder();
    let first = 0;
    await before.finished('build', claude => {
      first = mac.world.start(claude);
      mac.world.start(first, { pgid: first });
    });
    before.crash();
    mac.world.end(first);
    const later = mac.world.start(1, { pgid: first });
    expect(await mac.bridge().ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_build']));
    expect({ sent: mac.world.sent, later: mac.world.rows.has(later) }).toEqual({ sent: [`-${String(first)} SIGTERM`], later: false });
  });

  it('a later program with the same number is not what the task left, and gets no signal', async () => {
    const { bridge: before, id } = await withFolder();
    const task = await before.work('build', { allowed: true });
    let left = 0;
    await before.finished('build', claude => { left = mac.world.start(claude, { pgid: before.pid }); }, task);
    before.crash();
    mac.world.end(left);
    for (const pid of [left, task.claude.pid]) mac.world.start(1, { pid });
    expect(await mac.bridge().ask('folder_revoke', { id })).toEqual(revoked([]));
    expect(mac.world.sent).toEqual([]);
  });

  it('a later program with the number of the Bridge does not count as that Bridge', async () => {
    const { before, id } = await endedAtWork();
    mac.world.start(1, { pid: before.pid });
    expect(await mac.bridge().ask('folder_revoke', { id })).toEqual(revoked([]));
  });

  it('the group which the earlier Bridge was in is never ended as a whole', async () => {
    const { bridge: before, id } = await withFolder();
    let left = 0;
    await before.finished('build', claude => {
      left = mac.world.start(claude);
      const row = mac.world.rows.get(before.pid);
      if (row) mac.world.rows.set(before.pid, { ...row, pgid: left });
    });
    before.crash();
    const own = mac.world.start(1, { pgid: left });
    expect(await mac.bridge().ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_build']));
    expect({ sent: mac.world.sent, own: mac.world.rows.has(own) }).toEqual({ sent: [`${String(left)} SIGTERM`], own: true });
  });

  it('the same folder is in use for another key too, and says so under its own id', async () => {
    await endedAtWork({ key: other, allowed: true });
    const { bridge, id } = await withFolder();
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    expect(await bridge.stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time, ...unknown }]);
  });

  it('a folder that was taken away and given again is not free either, although its id is new', async () => {
    const { id } = await endedAtWork({ allowed: true });
    const bridge = mac.bridge();
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    const again = await bridge.add(await quote());
    expect(again).not.toBe(id);
    expect(await bridge.ask('folder_revoke', { id: again, confirm: true })).toEqual(stillStopping);
  });
});

describe('the files of a task', () => {
  it('hold what a later Bridge needs and nothing else', async () => {
    const { bridge, id } = await withFolder();
    const { claude } = await bridge.work('quote');
    const own = mac.world.rows.get(bridge.pid);
    expect(mac.files('running').map(file => file.says)).toEqual([{
      version: 1, task_id: 'tsk_quote', agent: 'staff', folders: [{ id, path: await quote(), name: 'quote', writable: true }],
      bridge: { pid: bridge.pid, started: own?.started, pgid: own?.pgid },
      claudes: [{ state: 'open', pid: claude.pid, started: mac.world.rows.get(claude.pid)?.started, programs: [], groups: [], allowed: false, whole: false }],
      user_mcp: false,
    }]);
  });

  it('are deleted when it has ended as it should', async () => {
    const { bridge } = await withFolder();
    const { claude, finish } = await bridge.work('quote');
    expect(mac.files('running')).toHaveLength(1);
    claude.end();
    finish();
    await expect.poll(() => mac.files('running')).toEqual([]);
  });

  it('never share a name with those of a task from before', async () => {
    const { bridge: before } = await withFolder();
    await before.work('one');
    before.crash();
    await mac.bridge().work('two');
    expect(mac.files('running').map(file => file.says.task_id).sort()).toEqual(['tsk_one', 'tsk_two']);
  });

  it('say that a command may run before the command is allowed', async () => {
    const { bridge } = await withFolder();
    const { run } = await bridge.work('quote');
    const slow = gate();
    bridge.actions = { write: async (path, text) => {
      await slow.opened;
      await useFileActions.write(path, text);
    } };
    const yes = run.allowed();
    expect(await within(shortMs, yes)).toBe('nothing yet');
    slow.open();
    expect(await yes).toBe(true);
    expect(bridge.noted('tsk_quote')?.claudes[0]?.allowed).toBe(true);
  });

  it('must say it, or the command is refused; the next one asks again', async () => {
    const { bridge } = await withFolder();
    const { run } = await bridge.work('quote');
    bridge.actions = { write: () => Promise.reject(new Error('disk is full')) };
    expect(await run.allowed()).toBe(false);
    bridge.actions = {};
    expect(await run.allowed()).toBe(true);
  });
});

describe('a task whose files cannot be written', () => {
  it('does not start', async () => {
    const { bridge } = await withFolder();
    bridge.actions = { write: () => Promise.reject(new Error('disk is full')) };
    const result = await bridge.task('quote').result;
    expect({ status: result.status, kind: result.error_kind, opened: bridge.opened }).toEqual({ status: 'failed', kind: 'blocked', opened: [] });
  });

  it('does not start its Claude Code when only that cannot be noted', async () => {
    const { bridge } = await withFolder();
    const { run } = await bridge.use.start({ taskId: 'tsk_quote', agent: 'staff', key: mine }, mac.store(mine).load);
    bridge.actions = { write: () => Promise.reject(new Error('disk is full')) };
    expect(await run.opening(false).then(() => 'opened', () => 'refused')).toBe('refused');
  });

  it('does not start while nobody could find them again, and starts once that is over', async () => {
    const { bridge: before } = await withFolder();
    before.crash();
    const closed = { list: () => Promise.reject(refused('EACCES')), listNow: () => { throw refused('EACCES'); } };
    const bridge = mac.bridge({ actions: closed });
    expect((await bridge.task('quote').result).error_kind).toBe('blocked');
    expect(bridge.opened).toEqual([]);
    bridge.actions = {};
    await bridge.task('again').result;
    expect(bridge.opened).toEqual(['tsk_again']);
  });

  it('does not start when nobody can tell which start of the Mac this is, and then no folder counts as free', async () => {
    mac.boot = undefined;
    const { bridge, id } = await withFolder();
    expect((await bridge.task('quote').result).error_kind).toBe('blocked');
    expect(bridge.opened).toEqual([]);
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
  });
});

describe('the App is told whether a task may still run', () => {
  it('before the Claude Code of the task may start, and once when all has ended', async () => {
    const { bridge } = await withFolder();
    const heard = gate();
    bridge.telling = () => heard.opened;
    const { run } = await bridge.use.start({ taskId: 'tsk_quote', agent: 'staff', key: mine }, mac.store(mine).load);
    const opening = run.opening(false).then(() => 'may start');
    await expect.poll(() => bridge.unfinished).toEqual([false, true]);
    expect(await within(shortMs, opening)).toBe('nothing yet');
    heard.open();
    expect(await opening).toBe('may start');
    run.returned();
    await expect.poll(() => bridge.unfinished).toEqual([false, true, false]);
  });

  it('before the next Bridge asks the service anything, and a restart of the Mac makes it false', async () => {
    await endedAtWork({ allowed: true });
    const heard = gate();
    const bridge = mac.bridge({ key: undefined });
    bridge.telling = () => heard.opened;
    const ready = bridge.use.whenReady().then(() => 'may ask');
    await expect.poll(() => bridge.unfinished).toEqual([true]);
    expect(await within(shortMs, ready)).toBe('nothing yet');
    heard.open();
    expect(await ready).toBe('may ask');
    mac.restart();
    const later = mac.bridge({ key: undefined });
    await later.use.whenReady();
    expect(later.unfinished).toEqual([false]);
  });

  it('also when nobody can tell: a damaged file, somebody who left, a start of the Mac without an id', async () => {
    const { bridge: before } = await withFolder();
    await before.work('quote');
    const [file] = mac.files('running');
    before.crash();
    mac.world.endAll();
    await writeFile(file?.path ?? '', '{');
    const said = async () => {
      const bridge = mac.bridge({ key: undefined });
      await bridge.use.whenReady();
      bridge.key = null;
      const { withdrawn } = bridge.use.withdrawn();
      bridge.crash();
      return { unfinished: bridge.unfinished, withdrawn };
    };
    const [unsure, ended] = [{ unfinished: [true], withdrawn: 'restart_needed' }, { unfinished: [false], withdrawn: 'stopped' }];
    expect(await said()).toEqual(unsure);
    mac.restart();
    expect(await said()).toEqual(ended);
    mac.mark();
    expect(await said()).toEqual(unsure);
    mac.restart();
    mac.boot = undefined;
    expect(await said()).toEqual(unsure);
  });
});

describe('a folder that was taken away while a task has it', () => {
  it('is still shown by the next Bridge, and taking it away again says that it has not ended', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('quote', { allowed: true });
    before.waitMs = soonMs;
    expect(await before.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    before.crash();
    const bridge = mac.bridge();
    expect(await bridge.ask('folder_revoke', { id })).toEqual(stillStopping);
    expect(await bridge.ask('folder_revoke', { all: true })).toEqual(stillStopping);
    expect(await bridge.stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time, ...unknown }]);
    mac.restart();
    const last = mac.bridge();
    expect(await last.stopping()).toEqual([]);
    expect(await last.ask('folder_revoke', { all: true })).toEqual(revoked([], 0));
  });

  it('is noted before the list is saved, and no longer when the task has ended', async () => {
    const { bridge, id } = await withFolder();
    await bridge.work('quote');
    const held = mac.files('running').map(file => file.id);
    let noted: unknown;
    bridge.saving = () => {
      noted = mac.files('stopping').map(file => file.says);
      return Promise.resolve();
    };
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_quote']));
    expect(noted).toEqual([{
      version: 1, id, path: await quote(), name: 'quote', since: mac.time, revoked: true, read_only: false, staff_only: false, held,
    }]);
    expect(mac.files('stopping')).toEqual([]);
  });

  it('is noted too when the task came while the list was being saved', async () => {
    const { bridge, id } = await withFolder();
    bridge.saving = async () => { await bridge.work('late', { stays: true }); };
    bridge.waitMs = soonMs;
    expect(await bridge.ask('folder_revoke', { id })).toEqual(stillStopping);
    expect(mac.files('stopping').map(file => file.says.held)).toEqual([mac.files('running').map(file => file.id)]);
  });

  it('is noted once when it was taken away while all of them were being taken away', async () => {
    const { bridge, id } = await withFolder();
    const { claude } = await bridge.work('quote', { stays: true });
    // The task began before this one was allowed: it does not have it.
    await bridge.add(await mac.folder('plan'));
    bridge.waitMs = soonMs;
    bridge.saving = async () => {
      bridge.saving = undefined;
      expect(mac.files('stopping')).toHaveLength(1);
      expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    };
    expect(await bridge.ask('folder_revoke', { all: true, confirm: true })).toEqual(stillStopping);
    expect(mac.listed(mine)).toEqual([]);
    expect(mac.files('stopping').map(file => file.says.id)).toEqual([id]);
    claude.end();
    await expect.poll(() => mac.files('stopping')).toEqual([]);
  });

  it('was not taken away when the Bridge ended before the list was saved', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('quote');
    await endedAtSaving(before, 'folder_revoke', { id, confirm: true });
    const bridge = mac.bridge();
    expect(await bridge.stopping()).toEqual([]);
    expect(mac.files('stopping')).toEqual([]);
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
  });

  it('was not made read only when the Bridge ended before the list was saved', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('quote');
    await endedAtSaving(before, 'folder_update', { id, access: 'read', confirm: true });
    const bridge = mac.bridge();
    expect(await bridge.stopping()).toEqual([]);
    expect(await bridge.ask('folder_update', { id, access: 'read' })).toEqual(inUse);
  });

  it('was not kept from the personal agent when the Bridge ended before the list was saved', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('plan', { agent: 'personal' });
    await endedAtSaving(before, 'folder_update', { id, agents: 'staff', confirm: true });
    const bridge = mac.bridge();
    expect(await bridge.stopping()).toEqual([]);
    expect(await bridge.ask('folder_update', { id, agents: 'staff' })).toEqual(inUse);
  });

  it('is shown by the next Bridge when it was kept from the personal agent', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('plan', { agent: 'personal', allowed: true });
    before.waitMs = soonMs;
    expect(await before.ask('folder_update', { id, agents: 'staff', confirm: true })).toEqual(stillStopping);
    before.crash();
    expect(await mac.bridge().stopping()).toEqual([{ id, name: 'quote', change: 'staff_only', since: mac.time, ...unknown }]);
  });

  it('is still shown when only one part of what was taken away was given again', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('plan', { agent: 'personal', allowed: true });
    before.waitMs = soonMs;
    expect(await before.ask('folder_update', { id, access: 'read', agents: 'staff', confirm: true })).toEqual(stillStopping);
    expect(await before.ask('folder_update', { id, agents: 'staff_and_personal' })).toEqual(stillStopping);
    before.crash();
    expect(await mac.bridge().stopping()).toEqual([{ id, name: 'quote', change: 'staff_only', since: mac.time, ...unknown, authorized_again: true }]);
  });

  it('keeps the time of the first change when it was made read only before', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('quote', { stays: true });
    before.waitMs = soonMs;
    const first = mac.time;
    expect(await before.ask('folder_update', { id, access: 'read', confirm: true })).toEqual(stillStopping);
    mac.time = '2026-12-28T02:00:00.000Z';
    expect(await before.ask('folder_revoke', { id })).toEqual(stillStopping);
    before.crash();
    expect(await mac.bridge().stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: first }]);
    expect(mac.files('stopping')).toHaveLength(2);
  });

  it('leaves no note when the list could not be saved', async () => {
    const { bridge, id } = await withFolder();
    await bridge.work('quote');
    bridge.saving = () => Promise.reject(new Error('disk is full'));
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual({ ok: false, error: 'invalid' });
    expect(mac.files('stopping')).toEqual([]);
    expect(mac.listed(mine).map(folder => folder.id)).toEqual([id]);
    expect(bridge.stopped).toEqual([]);
  });

  it('is taken away and its task is stopped also when that cannot be noted, but it does not count as done', async () => {
    const { bridge, id } = await withFolder();
    await bridge.work('quote');
    bridge.actions = { writeNow: () => { throw new Error('disk is full'); } };
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    expect({ listed: mac.listed(mine), stopped: bridge.stopped }).toEqual({ listed: [], stopped: ['tsk_quote'] });
  });

  it('is noted later when that did not work at first', async () => {
    const { bridge, id } = await withFolder();
    await bridge.work('quote', { stays: true });
    bridge.actions = { writeNow: () => { throw new Error('disk is full'); } };
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    bridge.actions = {};
    expect(mac.files('stopping')).toEqual([]);
    expect(await bridge.stopping()).toHaveLength(1);
    expect(mac.files('stopping').map(file => file.says.id)).toEqual([id]);
  });

  it('is free in time although the last note of its task hangs, and that note does not count any more', async () => {
    const { bridge, id } = await withFolder();
    bridge.actions = { write: (path, text) => text.includes('"state":"open"') ? never() : useFileActions.write(path, text) };
    await bridge.work('quote', { noted: false });
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(revoked(['tsk_quote']));
    expect(mac.files('running')).toHaveLength(1);
    expect(await bridge.stopping()).toEqual([]);
  });
});

describe('a file that is not what it should be', () => {
  it('makes every folder count as in use when it is damaged, also one of another key, until the Mac restarts', async () => {
    const { bridge: before } = await withFolder(other);
    before.crash();
    await mkdir(kept(other, 'running'));
    await writeFile(join(kept(other, 'running'), `${mac.boot ?? ''}.${newUseId()}.json`), '{"version":1,');
    const { bridge, id } = await withFolder();
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    mac.restart();
    const next = await withFolder();
    expect(await next.bridge.ask('folder_revoke', { id: next.id })).toEqual(revoked([]));
  });

  it('says nothing when it was only half written', async () => {
    const { bridge, id } = await withFolder();
    await mkdir(kept(mine, 'running'));
    await writeFile(join(kept(mine, 'running'), `${mac.boot ?? ''}.${newUseId()}.json.tmp`), '{"version":1,');
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
  });

  it('says nothing when some other program put it there', async () => {
    const { bridge, id } = await withFolder();
    for (const folder of [kept(mine, 'running'), kept(mine, 'stopping'), join(mac.root, 'left')]) {
      await mkdir(folder);
      await writeFile(join(folder, '.DS_Store'), 'icons');
    }
    await writeFile(join(mac.root, 'scopes', '.DS_Store'), 'icons');
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
  });

  it('says nothing when it was deleted between the list and the look into it', async () => {
    const { id } = await endedAtWork({ allowed: true });
    // This Bridge knows only what it reads now, at once.
    const bridge = mac.bridge({ actions: { list: never, readNow: path => {
      rmSync(path);
      return useFileActions.readNow(path);
    } } });
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
  });

  it('no file at all means that no task ran', async () => {
    const { bridge, id } = await withFolder();
    expect(existsSync(kept(mine, 'running'))).toBe(false);
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
  });

  it('a folder of files that cannot be read may be about any folder', async () => {
    const { bridge, id } = await withFolder();
    bridge.actions = { listNow: path => {
      if (path.endsWith('running')) throw refused('EACCES');
      return useFileActions.listNow(path);
    } };
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
  });
});

describe('after somebody left the workspace here', () => {
  it('while nobody saw their task end, no folder counts as free until the Mac restarts, also for the next person', async () => {
    const { bridge: before } = await withFolder();
    await before.work('quote', { allowed: true });
    await before.leave();
    expect({ places: mac.places(mine), marks: mac.marks }).toEqual({ places: [], marks: [mac.boot] });
    before.crash();
    const { bridge, id } = await withFolder(other);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    mac.restart();
    const last = await withFolder(other);
    expect(await last.bridge.ask('folder_revoke', { id: last.id, confirm: true })).toEqual(revoked([]));
    expect(mac.marks).toEqual([]);
  });

  it('and their task was seen to end, nothing stays, also when its file was not deleted yet', async () => {
    const { bridge } = await withFolder();
    await bridge.work('quote');
    bridge.actions = { remove: never };
    let there = 0;
    bridge.forgets = () => { there = mac.files('running').length; };
    await bridge.leave();
    expect({ there, places: mac.places(mine), marks: mac.marks }).toEqual({ there: 1, places: [], marks: [] });
  });

  it('the mark is there before their data is deleted, so that it stays when the Bridge ends in between', async () => {
    const { bridge } = await withFolder();
    await bridge.work('quote', { allowed: true });
    const forgetting = gate();
    bridge.forgets = () => {
      bridge.crash();
      forgetting.open();
    };
    void bridge.leave();
    await forgetting.opened;
    expect(mac.marks).toEqual([mac.boot]);
  });

  it('their data is deleted also when the mark cannot be written', async () => {
    const { bridge } = await withFolder();
    await bridge.work('quote', { allowed: true });
    bridge.actions = { writeNow: () => { throw new Error('disk is full'); } };
    const left = await bridge.leave().then(() => 'left', () => 'failed');
    expect({ left, places: mac.places(mine) }).toEqual({ left: 'left', places: [] });
  });

  it('all folders at once do not count as free either, also when none is on the list', async () => {
    mac.mark();
    expect(await mac.bridge().ask('folder_revoke', { all: true, confirm: true })).toEqual(stillStopping);
  });

  it('a folder whose task has no file any more stays in the list of those that are still stopping', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('quote', { allowed: true });
    before.waitMs = soonMs;
    expect(await before.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    before.crash();
    for (const file of mac.files('running')) await rm(file.path);
    mac.mark();
    expect(await mac.bridge().stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time, ...unknown }]);
  });

  it('a Bridge that reads the files meanwhile finds the mark, whatever it misses', async () => {
    // It knows only what it reads now, at once. A folder that is only read does not wait for more.
    const bridge = mac.bridge({ actions: { list: never } });
    const id = await bridge.add(await quote(), { access: 'read' });
    const { bridge: before } = await withFolder(other);
    await before.work('quote', { allowed: true });
    const [theirs = ''] = mac.places(other);
    let gone = false;
    bridge.actions = { list: never, listNow: path => {
      if (path.endsWith('running') && !gone) {
        gone = true;
        mac.mark();
        rmSync(theirs, { recursive: true });
      }
      return useFileActions.listNow(path);
    } };
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    expect(gone).toBe(true);
  });

  it('a mark that cannot be read counts as one', async () => {
    const { bridge, id } = await withFolder();
    bridge.actions = { listNow: path => {
      if (path.endsWith('left')) throw refused('EACCES');
      return useFileActions.listNow(path);
    } };
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
  });
});

describe('two Bridges on one Mac', () => {
  it('each finds the tasks that the other started since, and does not end them', async () => {
    const { bridge: one, id } = await withFolder();
    const two = mac.bridge();
    await two.list();
    const { claude, finish } = await one.work('quote');
    expect(await two.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await two.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    // Time for a signal, if there was one.
    await within(soonMs, never());
    expect({ sent: mac.world.sent, got: claude.got, stopped: one.stopped }).toEqual({ sent: [], got: [], stopped: [] });
    expect(await two.stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time }]);
    claude.end();
    finish();
    await expect.poll(() => mac.files('running')).toEqual([]);
    expect(await two.stopping()).toEqual([]);
  });

  it('when the other person leaves and nobody saw their task end, only a restart of the Mac is sure', async () => {
    const { bridge: theirs } = await withFolder(other);
    const { bridge, id } = await withFolder();
    await theirs.work('quote', { allowed: true });
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    await theirs.leave();
    expect(await bridge.stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time, ...unknown }]);
  });
});

describe('what the first read of the files brings late', () => {
  /** The first read stops before the last thing that it looks at. */
  function slowStart() {
    const [reached, late] = [gate(), gate()];
    const bridge = mac.bridge({ actions: { list: async path => {
      if (path.endsWith('left')) {
        reached.open();
        await late.opened;
      }
      return useFileActions.list(path);
    } } });
    return { bridge, reached, late };
  }

  it('does not take the place of what was noted since', async () => {
    const { id } = await endedAtWork({ allowed: true });
    const { bridge, reached, late } = slowStart();
    await reached.opened;
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    late.open();
    await bridge.use.whenReady();
    expect(await bridge.stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time, ...unknown }]);
    expect(mac.files('stopping')).toHaveLength(1);
  });

  it('does not bring back a note that was deleted since', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('quote', { stays: true });
    mac.world.endsAt = undefined;
    await endedAtSaving(before, 'folder_revoke', { id, confirm: true });
    const { bridge, reached, late } = slowStart();
    await reached.opened;
    bridge.waitMs = soonMs;
    mac.time = '2026-12-28T02:00:00.000Z';
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    late.open();
    await bridge.use.whenReady();
    expect(await bridge.stopping()).toEqual([{ id, name: 'quote', change: 'revoked', since: mac.time }]);
  });
});

describe('a change that was confirmed before the Bridge ended', () => {
  it('is asked about again only for a task that has come since', async () => {
    const { bridge: before, id } = await withFolder();
    await before.work('quote', { allowed: true });
    before.waitMs = soonMs;
    expect(await before.ask('folder_update', { id, access: 'read', confirm: true })).toEqual(stillStopping);
    before.crash();
    const bridge = mac.bridge();
    await bridge.work('later');
    expect(await bridge.ask('folder_revoke', { id })).toEqual(inUse);
    expect(await bridge.ask('folder_revoke', { id, confirm: true })).toEqual(stillStopping);
    expect(bridge.stopped).toEqual(['tsk_later']);
  });
});
