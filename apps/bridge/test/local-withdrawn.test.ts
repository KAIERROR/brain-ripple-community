// What a Bridge does as soon as a heartbeat comes without the key for local work, or with another one: the tasks that run,
// those that are just coming, and the App's folder commands. The Bridge and its files are real; the programs and the
// heartbeats are in the test's hand (bridge-mac.ts). With the real command and a service: local-withdrawn-service.test.ts.
import { readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LocalRights, withdrawnText } from '../src/local-rights.ts';
import { gate, Mac, revoked, shortMs, within, type Bridge } from './bridge-mac.ts';

const mine = 'lk_mine';
const other = 'lk_other';
const nothing = 'nothing yet';
const notAllowed = { ok: false, error: 'local_not_allowed' };
const didNotBegin = { status: 'stopped', text: withdrawnText };

let mac: Mac;
beforeEach(async () => { mac = await Mac.start(); });
afterEach(async () => { await mac.remove(); });

const names = (key = mine) => mac.listed(key).map(folder => folder.name);
const added = async (name: string) => ({ path: await mac.folder(name), access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal' });

/** A Bridge with one authorized folder. */
async function withFolder(settings: Parameters<Bridge['add']>[1] = {}) {
  const bridge = mac.bridge();
  return { bridge, id: await bridge.add(await mac.folder('quote'), settings) };
}

/** The next save of a list of folders stops until `free`. */
function slowSave(bridge: Bridge) {
  const [reached, free] = [gate(), gate()];
  bridge.saving = async () => {
    reached.open();
    await free.opened;
  };
  return { reached, free };
}

describe('when a heartbeat comes without the key', () => {
  it('a local task is stopped with the programs it started, and its result says why', async () => {
    const { bridge } = await withFolder();
    const { run, claude } = await bridge.work('quote', { allowed: true });
    const server = mac.world.start(claude.pid);
    await run.look();
    bridge.key = null;
    expect(bridge.stopped).toEqual(['tsk_quote']);
    expect(bridge.whyStopped.get('tsk_quote')).toBe(withdrawnText);
    await expect.poll(() => mac.world.rows.has(server)).toBe(false);
  });

  it('a local task without any folder is stopped too', async () => {
    const bridge = mac.bridge();
    await bridge.work('plain');
    bridge.key = null;
    expect(bridge.stopped).toEqual(['tsk_plain']);
  });

  it('what a finished task left running is ended', async () => {
    const { bridge } = await withFolder();
    let server = 0;
    await bridge.finished('build', claude => { server = mac.world.start(claude); });
    expect(mac.world.rows.has(server)).toBe(true);
    bridge.key = null;
    await expect.poll(() => mac.world.rows.has(server)).toBe(false);
  });

  it('what an earlier Bridge left running is ended', async () => {
    const { bridge: before } = await withFolder();
    let server = 0;
    await before.finished('build', claude => { server = mac.world.start(claude); });
    before.crash();
    const bridge = mac.bridge({ key: undefined });
    await bridge.use.whenReady();
    expect(mac.world.rows.has(server)).toBe(true);
    bridge.key = null;
    await expect.poll(() => mac.world.rows.has(server)).toBe(false);
  });

  it('what an earlier Bridge left running under the earlier key is ended with another key, and not with the first one that comes', async () => {
    const { bridge: before } = await withFolder();
    let server = 0;
    await before.finished('build', claude => { server = mac.world.start(claude); });
    before.crash();
    const bridge = mac.bridge({ key: undefined });
    await bridge.use.whenReady();
    bridge.key = other;
    expect(bridge.use.withdrawn()).toEqual({});
    expect(mac.world.rows.has(server)).toBe(true);
    bridge.key = mine;
    bridge.key = other;
    await expect.poll(() => mac.world.rows.has(server)).toBe(false);
  });

  it('a task that began since the last time is stopped, also while an earlier one has not ended', async () => {
    const { bridge } = await withFolder();
    await bridge.work('one', { stays: true });
    bridge.key = null;
    bridge.key = mine;
    await bridge.work('two');
    bridge.key = null;
    expect(bridge.stopped).toEqual(['tsk_one', 'tsk_two']);
  });

  it('with another key, only the tasks of the earlier key are stopped', async () => {
    const { bridge } = await withFolder();
    await bridge.work('before');
    await bridge.work('after', { key: other });
    bridge.key = other;
    expect(bridge.stopped).toEqual(['tsk_before']);
    bridge.key = other;
    expect(bridge.stopped).toEqual(['tsk_before']);
  });
});

describe('a local task that has just come', () => {
  it('does not begin when the key goes while its folders are read', async () => {
    const { bridge } = await withFolder();
    let looks = 0;
    // The second look is the one right before the folders are read, and then the heartbeat comes.
    bridge.looked = () => { if ((looks += 1) === 2) queueMicrotask(() => { bridge.key = null; }); };
    expect(await bridge.task('quote').result).toMatchObject(didNotBegin);
    expect(looks).toBe(2);
    expect(bridge.opened).toEqual([]);
  });

  it('waits a moment for the key, also past a heartbeat that still has none', async () => {
    const { bridge } = await withFolder();
    bridge.key = null;
    const { result } = bridge.task('quote', mine);
    expect(await within(shortMs, result)).toBe(nothing);
    bridge.key = null;
    expect(await within(shortMs, result)).toBe(nothing);
    bridge.key = mine;
    expect(await result).toMatchObject({ status: 'succeeded' });
    expect(bridge.opened).toEqual(['tsk_quote']);
  });

  it('begins before the first heartbeat is answered', async () => {
    const bridge = mac.bridge({ key: undefined });
    expect(await bridge.task('quote', mine).result).toMatchObject({ status: 'succeeded' });
  });

  it('does not begin with the key that is only there to take folders away, and makes no folder', async () => {
    const bridge = mac.bridge({ key: undefined });
    bridge.beat({ local_key_off: mine });
    expect(await bridge.task('quote', mine).result).toMatchObject(didNotBegin);
    expect(bridge.opened).toEqual([]);
    expect(mac.places(mine)).toEqual([]);
  });
});

describe('without the key, the folder commands', () => {
  it('still list the folders and take one of them away', async () => {
    const { bridge, id } = await withFolder();
    await bridge.add(await mac.folder('plan'));
    bridge.key = null;
    for (const command of ['folders_saved', 'folders_list'] as const) {
      expect(await bridge.ask(command)).toMatchObject({ ok: true, output: { items: [{ name: 'quote' }, { name: 'plan' }] } });
    }
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
    expect(names()).toEqual(['plan']);
  });

  it('still take all of them away', async () => {
    const { bridge } = await withFolder();
    await bridge.add(await mac.folder('plan'));
    bridge.key = null;
    expect(await bridge.ask('folder_revoke', { all: true })).toEqual(revoked([], 2));
    expect(names()).toEqual([]);
  });

  it('do it in a Bridge that never had the key, when the service names the one to take away with', async () => {
    const { bridge: before, id } = await withFolder();
    before.crash();
    const bridge = mac.bridge({ key: undefined });
    bridge.beat({ local_key_off: mine });
    expect(await bridge.ask('folders_list')).toMatchObject({ ok: true, output: { items: [{ id }] } });
    expect(await bridge.ask('folder_revoke', { id })).toEqual(revoked([]));
    expect(names()).toEqual([]);
  });

  it('give nothing: no new folder and no wider one', async () => {
    const { bridge, id } = await withFolder({ access: 'read' });
    bridge.key = null;
    expect(await bridge.ask('folder_add', await added('plan'))).toEqual(notAllowed);
    expect(await bridge.ask('folder_update', { id, access: 'read_write' })).toEqual(notAllowed);
    expect(mac.listed(mine)).toMatchObject([{ name: 'quote', access: 'read' }]);
  });
});

describe('when the key goes while a list of folders is being saved', () => {
  const next = [['without a key', null], ['with another key', other]] as const;

  it.each(next)('%s, the new folder is not saved', async (_, key) => {
    const { bridge } = await withFolder();
    const { reached, free } = slowSave(bridge);
    const add = bridge.ask('folder_add', await added('plan'));
    await reached.opened;
    bridge.key = key;
    free.open();
    expect(await add).toEqual(notAllowed);
    expect({ mine: names(), other: names(other) }).toEqual({ mine: ['quote'], other: [] });
    expect(readdirSync(dirname(mac.store(mine).file)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it.each(next)('%s, the folder is not made wider', async (_, key) => {
    const { bridge, id } = await withFolder({ access: 'read' });
    const { reached, free } = slowSave(bridge);
    const wider = bridge.ask('folder_update', { id, access: 'read_write' });
    await reached.opened;
    bridge.key = key;
    free.open();
    expect(await wider).toEqual(notAllowed);
    expect(mac.listed(mine)).toMatchObject([{ access: 'read' }]);
  });

  it.each([
    ['opened to the personal agent', { agents: 'staff' }, { agents: 'staff_and_personal' }],
    ['given more confidential data', { max_data_level: 'public' }, { max_data_level: 'internal' }],
    ['made read only and opened to the personal agent in one step', { access: 'read_write', agents: 'staff' }, { access: 'read', agents: 'staff_and_personal' }],
  ] as const)('without a key, the folder is not %s', async (_, settings, asked) => {
    const { bridge, id } = await withFolder(settings);
    const { reached, free } = slowSave(bridge);
    const update = bridge.ask('folder_update', { id, ...asked });
    await reached.opened;
    bridge.key = null;
    free.open();
    expect(await update).toEqual(notAllowed);
    expect(mac.listed(mine)).toMatchObject([settings]);
  });

  it.each([
    ['made read only', { access: 'read' }],
    ['kept from the personal agent', { agents: 'staff' }],
    ['given less confidential data', { max_data_level: 'public' }],
  ] as const)('a folder that is %s is changed all the same', async (_, less) => {
    const { bridge, id } = await withFolder();
    const { reached, free } = slowSave(bridge);
    const update = bridge.ask('folder_update', { id, ...less });
    await reached.opened;
    bridge.key = null;
    free.open();
    expect(await update).toMatchObject({ ok: true });
    expect(mac.listed(mine)).toMatchObject([less]);
  });

  it('a folder that is taken away is taken away all the same', async () => {
    const { bridge, id } = await withFolder();
    const { reached, free } = slowSave(bridge);
    const revoke = bridge.ask('folder_revoke', { id });
    await reached.opened;
    bridge.key = null;
    free.open();
    expect(await revoke).toEqual(revoked([]));
    expect(names()).toEqual([]);
  });
});

describe('no answer to the App holds', () => {
  // The path of a folder is in the answers about it, so a folder with the name of the key would show it.
  const hidden = { ok: false, error: 'invalid' };

  it('the key that is only there to take folders away', async () => {
    const before = mac.bridge();
    await before.ask('folder_add', await added('of ' + mine));
    before.crash();
    expect(names()).toEqual(['of ' + mine]);
    const bridge = mac.bridge({ key: undefined });
    bridge.beat({ local_key_off: mine });
    expect(await bridge.ask('folders_list')).toEqual(hidden);
  });

  it('the last key, when the service names none', async () => {
    const { bridge } = await withFolder();
    await bridge.ask('folder_add', await added('of ' + mine));
    bridge.key = null;
    expect(names()).toEqual(['quote', 'of ' + mine]);
    expect(await bridge.ask('folders_list')).toEqual(hidden);
  });
});

describe('the list of folders says what became of the tasks', () => {
  it('that they are still stopping, and then that they have stopped', async () => {
    const { bridge } = await withFolder();
    const { claude } = await bridge.work('quote', { stays: true });
    expect((await bridge.list()).withdrawn).toBeUndefined();
    bridge.key = null;
    expect(await bridge.list()).toMatchObject({ withdrawn: 'stopping' });
    claude.end();
    await expect.poll(async () => (await bridge.list()).withdrawn).toBe('stopped');
  });

  it('that only a restart of the Mac is sure, also in a later Bridge, and not after the restart', async () => {
    const { bridge: before } = await withFolder();
    await before.work('quote', { allowed: true, stays: true });
    before.key = null;
    before.crash();
    mac.world.endAll();
    const later = mac.bridge({ key: undefined });
    later.beat({ local_key_off: mine });
    expect(await later.list()).toMatchObject({ withdrawn: 'restart_needed' });
    expect(later.use.unfinished).toBe(true);
    mac.restart();
    const last = mac.bridge({ key: undefined });
    last.beat({ local_key_off: mine });
    expect(await last.list()).toMatchObject({ withdrawn: 'stopped' });
    expect(last.use.unfinished).toBe(false);
  });

  it('that they are still stopping when the person may work here again, until they have stopped', async () => {
    const { bridge } = await withFolder();
    const { claude } = await bridge.work('quote', { stays: true });
    bridge.key = null;
    bridge.key = mine;
    expect(await bridge.list()).toMatchObject({ withdrawn: 'stopping', given_back: true });
    claude.end();
    await expect.poll(async () => {
      const { withdrawn, given_back } = await bridge.list();
      return { withdrawn, given_back };
    }).toEqual({ withdrawn: undefined, given_back: undefined });
  });
});

it('a key is told when it comes, and not again with every heartbeat', () => {
  const onKey = vi.fn<(key: string) => void>();
  const rights = new LocalRights({ use: { heard: () => undefined }, onKey });
  for (const local_key of [mine, mine, other]) rights.heard({ local_key });
  rights.heard({ local_key_off: other });
  expect(onKey.mock.calls).toEqual([[mine], [other]]);
});
