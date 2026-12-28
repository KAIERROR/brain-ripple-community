// The App's folder commands, and the tasks, while a Bridge that has just started still reads which tasks have folders: what
// waits for it, what never does, and what happens to those that wait. The Bridge and its files are real (bridge-mac.ts); the
// read stops until a test lets it go on, and so does the clock of the commands that wait.
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withdrawnText } from '../src/local-rights.ts';
import { useFileActions } from '../src/use-files.ts';
import { gate, inUse, Mac, offline, revoked, shortMs, soonMs, stillStopping, within, type Bridge } from './bridge-mac.ts';

const mine = 'lk_mine';
const other = 'lk_other';
/** The App waits ten seconds for an answer. */
const waitMs = 5000;
/** For what comes without waiting for the files: an answer that comes later than this waits for something else. */
const answerMs = 5000;
const nothing = 'nothing yet';

let mac: Mac;
beforeEach(async () => { mac = await Mac.start(); });
afterEach(async () => { await mac.remove(); });

/** A Bridge that has just started: it reads the files of the tasks, and is not done before `read` is opened. */
async function starting(setup: { key?: string | null | undefined } = {}) {
  const [reached, read] = [gate(), gate()];
  const bridge = mac.bridge({ ...setup, actions: { list: async path => {
    if (path.endsWith('left')) {
      reached.open();
      await read.opened;
    }
    return useFileActions.list(path);
  } } });
  await reached.opened;
  return { bridge, read };
}

/** The folder `quote` on the list, and then the Bridge was started again. */
async function startingWith(settings: Parameters<Bridge['add']>[1] = {}) {
  const before = mac.bridge();
  const id = await before.add(await mac.folder('quote'), settings);
  before.crash();
  return { ...await starting(), id };
}

const added = async (name: string) => ({ path: await mac.folder(name), access: 'read_write', max_data_level: 'internal', agents: 'staff_and_personal' });
const waiting = (bridge: Bridge, count = 1) => expect.poll(() => bridge.aside, { timeout: answerMs }).toBe(count);
const names = (key = mine) => mac.listed(key).map(folder => folder.name);

/** Every save stops until `free`, and `begun` says how many there were. */
function slowSaves(bridge: Bridge) {
  const [reached, free] = [gate(), gate()];
  const saves = { begun: 0 };
  bridge.saving = async () => {
    saves.begun += 1;
    reached.open();
    await free.opened;
  };
  return { reached, free, saves };
}

/** A folder that is being added waits, and its turn comes only after a change that is still being saved. */
async function behindASave() {
  const { bridge, read, id } = await startingWith();
  const add = bridge.ask('folder_add', await added('plan'));
  await waiting(bridge);
  const { reached, free, saves } = slowSaves(bridge);
  const narrowed = bridge.ask('folder_update', { id, access: 'read' });
  await reached.opened;
  read.open();
  await bridge.use.whenReady();
  return { bridge, add, narrowed, free, saves };
}

describe('while the files are read, taking away does not wait', () => {
  const narrower = [
    ['made read only', 'staff', { access: 'read' }, 'read_only'],
    ['kept from the personal agent', 'personal', { agents: 'staff' }, 'staff_only'],
  ] as const;

  it('a folder is taken away at once, and what an earlier task may still do is known', async () => {
    const before = mac.bridge();
    const id = await before.add(await mac.folder('quote'));
    await before.work('quote', { allowed: true });
    before.crash();
    mac.world.endAll();
    const { bridge } = await starting();
    expect(await within(answerMs, bridge.ask('folder_revoke', { id }))).toEqual(inUse);
    expect(await within(answerMs, bridge.ask('folder_revoke', { id, confirm: true }))).toEqual(stillStopping);
    expect(names()).toEqual([]);
  });

  it.each(narrower)('a folder is %s at once, and its earlier task is known', async (_, agent, settings, change) => {
    const before = mac.bridge();
    const id = await before.add(await mac.folder('quote'));
    await before.work('quote', { agent, allowed: true });
    before.crash();
    mac.world.endAll();
    const { bridge, read } = await starting();
    expect(await within(answerMs, bridge.ask('folder_update', { id, ...settings }))).toEqual(inUse);
    expect(await within(answerMs, bridge.ask('folder_update', { id, ...settings, confirm: true }))).toEqual(stillStopping);
    expect(mac.listed(mine)).toMatchObject([settings]);
    read.open();
    expect(await bridge.stopping()).toMatchObject([{ id, change }]);
  });

  it('a folder that may only be read is added at once', async () => {
    const { bridge } = await startingWith();
    expect(await within(answerMs, bridge.ask('folder_add', { ...await added('plan'), access: 'read' }))).toMatchObject({ ok: true });
  });

  it('without a key the answer comes at once', async () => {
    const { bridge } = await starting({ key: undefined });
    expect(await within(answerMs, bridge.ask('folders_list'))).toEqual(offline);
  });
});

describe('while the files are read, these wait', () => {
  it('a task', async () => {
    const { bridge, read } = await startingWith();
    const { result } = bridge.task('quote');
    expect(await within(soonMs, result)).toBe(nothing);
    expect(bridge.opened).toEqual([]);
    read.open();
    expect(await result).toMatchObject({ status: 'succeeded' });
    expect(bridge.opened).toEqual(['tsk_quote']);
  });

  it('the list of folders', async () => {
    const { bridge, read, id } = await startingWith();
    const list = bridge.ask('folders_list');
    await waiting(bridge);
    read.open();
    expect(await list).toMatchObject({ ok: true, output: { items: [{ id }] } });
  });

  it('a new folder that may be written in', async () => {
    const { bridge, read } = await startingWith();
    const add = bridge.ask('folder_add', await added('plan'));
    await waiting(bridge);
    expect(names()).toEqual(['quote']);
    read.open();
    expect(await add).toMatchObject({ ok: true });
    expect(names()).toEqual(['quote', 'plan']);
  });

  it.each([
    ['may be written in from now on', { access: 'read' }, { access: 'read_write' }],
    ['is for the personal agent too', { agents: 'staff' }, { agents: 'staff_and_personal' }],
    ['takes more limited data', { max_data_level: 'public' }, { max_data_level: 'internal' }],
    ['may be written in, but only by the staff agent', { access: 'read' }, { access: 'read_write', agents: 'staff' }],
  ] as const)('a folder that %s', async (_, settings, wider) => {
    const { bridge, read, id } = await startingWith(settings);
    const update = bridge.ask('folder_update', { id, ...wider });
    await waiting(bridge);
    expect(mac.listed(mine)).toMatchObject([settings]);
    read.open();
    expect(await update).toMatchObject({ ok: true });
    expect(mac.listed(mine)).toMatchObject([wider]);
  });
});

describe('what is asked for while something waits', () => {
  it('goes first when it takes a folder away', async () => {
    const { bridge, read, id } = await startingWith();
    const list = bridge.ask('folders_list');
    await waiting(bridge);
    expect(await within(answerMs, bridge.ask('folder_revoke', { id }))).toEqual(revoked([]));
    expect(bridge.answered).toEqual(['folder_revoke']);
    read.open();
    expect(await list).toEqual({ ok: true, output: { items: [] } });
  });

  type Line = readonly [command: string, input: unknown];
  const wider = (id: string): Line => ['folder_update', { id, access: 'read_write' }];
  const later: [what: string, earlier: (id: string) => Line | Promise<Line>, then: (id: string) => Line][] = [
    ['a new folder gives way to taking any folder away', async () => ['folder_add', await added('plan')], id => ['folder_revoke', { id }]],
    ['a wider folder gives way to taking it away', wider, id => ['folder_revoke', { id }]],
    ['a wider folder gives way to taking all away', wider, () => ['folder_revoke', { all: true }]],
    ['a wider folder gives way to a later change of it', wider, id => ['folder_update', { id, access: 'read' }]],
  ];

  it.each(later)('%s', async (_, earlier, then) => {
    const { bridge, read, id } = await startingWith({ access: 'read' });
    const [command, input] = await earlier(id);
    const first = bridge.ask(command, input);
    await waiting(bridge);
    const second = bridge.ask(...then(id));
    expect(await within(answerMs, first)).toEqual(offline);
    expect(await within(answerMs, second)).toMatchObject({ ok: true });
    read.open();
    await bridge.list();
    expect(mac.listed(mine).filter(folder => folder.access === 'read_write')).toEqual([]);
  });

  it('counts also when both come in the same moment', async () => {
    const { bridge, id } = await startingWith({ access: 'read' });
    const first = bridge.ask(...wider(id));
    const second = bridge.ask('folder_revoke', { id });
    expect(await within(answerMs, first)).toEqual(offline);
    expect(await within(answerMs, second)).toEqual(revoked([]));
  });

  it('counts from the moment it comes, also when it could not be saved', async () => {
    const { bridge, id } = await startingWith({ access: 'read' });
    const first = bridge.ask(...wider(id));
    await waiting(bridge);
    bridge.saving = () => Promise.reject(new Error('the disk is full'));
    expect(await within(answerMs, bridge.ask('folder_revoke', { all: true }))).toEqual({ ok: false, error: 'invalid' });
    expect(await within(answerMs, first)).toEqual(offline);
    expect(mac.listed(mine)).toMatchObject([{ id, access: 'read' }]);
  });

  it('takes nothing back when it is about another folder', async () => {
    const before = mac.bridge();
    const plan = await before.add(await mac.folder('plan'));
    before.crash();
    const { bridge, read, id } = await startingWith({ access: 'read' });
    const first = bridge.ask(...wider(id));
    await waiting(bridge);
    expect(await within(answerMs, bridge.ask('folder_revoke', { id: plan }))).toEqual(revoked([]));
    read.open();
    expect(await within(answerMs, first)).toMatchObject({ ok: true });
    expect(mac.listed(mine)).toMatchObject([{ id, access: 'read_write' }]);
  });
});

describe('a command that waited', () => {
  it('begins only after the change that is being saved', async () => {
    const { add, narrowed, free, saves } = await behindASave();
    expect(await within(shortMs, add)).toBe(nothing);
    expect(saves.begun).toBe(1);
    free.open();
    expect(await narrowed).toMatchObject({ ok: true });
    expect(await add).toMatchObject({ ok: true });
    expect(mac.listed(mine)).toMatchObject([{ name: 'quote', access: 'read' }, { name: 'plan', access: 'read_write' }]);
  });

  it('reads the list only then, and brings back nothing that was taken away meanwhile', async () => {
    const before = mac.bridge();
    const plan = await before.add(await mac.folder('plan'));
    before.crash();
    const { bridge, read, id } = await startingWith({ access: 'read' });
    const update = bridge.ask('folder_update', { id, access: 'read_write' });
    await waiting(bridge);
    expect(await within(answerMs, bridge.ask('folder_revoke', { id: plan }))).toEqual(revoked([]));
    read.open();
    expect(await update).toMatchObject({ ok: true });
    expect(names()).toEqual(['quote']);
  });

  it('is given up after five seconds', async () => {
    const { bridge } = await startingWith();
    const list = bridge.ask('folders_list');
    await waiting(bridge);
    bridge.advance(waitMs - 1);
    expect(await within(shortMs, list)).toBe(nothing);
    bridge.advance(1);
    expect(await within(answerMs, list)).toEqual(offline);
  });

  it('is given up after five seconds also when only its turn has not come', async () => {
    const { bridge, add, narrowed, free } = await behindASave();
    bridge.advance(waitMs);
    free.open();
    expect(await narrowed).toMatchObject({ ok: true });
    expect(await within(answerMs, add)).toEqual(offline);
    expect(names()).toEqual(['quote']);
  });

  it('is given up when the person has another key by the time its turn comes', async () => {
    const { bridge, add, narrowed, free } = await behindASave();
    bridge.key = other;
    free.open();
    expect(await narrowed).toMatchObject({ ok: true });
    expect(await within(answerMs, add)).toEqual(offline);
    expect([names(), names(other)]).toEqual([['quote'], []]);
  });

  it('is not given up any more once it has begun', async () => {
    const { bridge, read } = await startingWith();
    const add = bridge.ask('folder_add', await added('plan'));
    await waiting(bridge);
    const { reached, free } = slowSaves(bridge);
    read.open();
    await reached.opened;
    bridge.advance(waitMs);
    expect(await within(shortMs, add)).toBe(nothing);
    free.open();
    expect(await add).toMatchObject({ ok: true });
    expect(names()).toEqual(['quote', 'plan']);
  });
});

describe('a task that waited', () => {
  it('does not start when it was cancelled meanwhile, and ends at once', async () => {
    const { bridge, read } = await startingWith();
    const { result, cancel } = bridge.task('quote');
    expect(await within(shortMs, result)).toBe(nothing);
    cancel();
    expect(await within(answerMs, result.then(() => 'it ran', () => 'cancelled'))).toBe('cancelled');
    read.open();
    await bridge.use.whenReady();
    await sleep(shortMs);
    expect(bridge.opened).toEqual([]);
  });

  it('does not start when the person has another key meanwhile', async () => {
    const { bridge, read } = await startingWith();
    const { result } = bridge.task('quote');
    expect(await within(shortMs, result)).toBe(nothing);
    bridge.key = other;
    read.open();
    expect(await result).toMatchObject({ status: 'stopped', text: withdrawnText });
    expect(bridge.opened).toEqual([]);
  });
});

describe('when the person leaves the workspace', () => {
  it('a command that waits is given up, and nothing is written for them any more', async () => {
    const { bridge, read } = await startingWith();
    const add = bridge.ask('folder_add', await added('plan'));
    await waiting(bridge);
    await bridge.leave();
    expect(await within(answerMs, add)).toEqual(offline);
    read.open();
    await bridge.use.whenReady();
    await sleep(shortMs);
    expect(mac.places(mine)).toEqual([]);
  });

  it('a task that waits does not start, and nothing is written for them any more', async () => {
    const { bridge, read } = await startingWith();
    const { result } = bridge.task('quote');
    expect(await within(shortMs, result)).toBe(nothing);
    await bridge.leave();
    read.open();
    await bridge.use.whenReady();
    await within(soonMs, result.catch(() => undefined));
    expect(bridge.opened).toEqual([]);
    expect(mac.places(mine)).toEqual([]);
  });

  it('a command that waited and has begun is saved first, and deleted with the rest', async () => {
    const { bridge, read } = await startingWith();
    void bridge.ask('folder_add', await added('plan'));
    await waiting(bridge);
    const { reached, free } = slowSaves(bridge);
    read.open();
    await reached.opened;
    const left = bridge.leave();
    expect(await within(soonMs, left)).toBe(nothing);
    expect(bridge.forgetting).toBe(false);
    free.open();
    await left;
    await sleep(shortMs);
    expect(mac.places(mine)).toEqual([]);
  });

  it('a task that has just seen that it may start brings nothing back', async () => {
    const { bridge, read } = await startingWith();
    const { result } = bridge.task('quote');
    const left = new Promise<void>((resolve, reject) => {
      bridge.looked = () => { bridge.leave().then(resolve, reject); };
    });
    read.open();
    await left;
    await within(answerMs, result.catch(() => undefined));
    expect(mac.places(mine)).toEqual([]);
  });
});
