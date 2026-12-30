// The files about the tasks that have authorized folders, on a real disk: what is there when a call comes back, and what
// is not there again after it was deleted. What the Bridge makes of them is in folder-use-kept.test.ts.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bootId, newStoppingId, newUseId, UseFiles, useFileActions, type RunningKept, type StoppingKept, type UseFileActions } from '../src/use-files.ts';
import { gate, shortMs, within } from './bridge-mac.ts';
import { busyThreads } from './busy-threads.ts';

const boot = '0F0E0D0C-1B2A-4c3d-8e5f-0123456789ab';
const earlier = '11111111-2222-4333-8444-555555555555';
const scope = '0123456789abcdef0123456789abcdef';
const run: RunningKept = {
  version: 1, task_id: 'tsk_quote', agent: 'staff', folders: [{ id: 'fld_a', path: '/Users/someone/quote', name: 'quote', writable: true }],
  bridge: { pid: 4_500_001, started: 'start 1', pgid: 4_500_001 }, claudes: [], user_mcp: false,
};
const taken: StoppingKept = {
  version: 1, id: 'fld_a', path: '/Users/someone/quote', name: 'quote', since: '2026-12-28T01:00:00.000Z',
  revoked: true, read_only: false, staff_only: false, held: [],
};

let root = '';
let mine = '';
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-use-files-')));
  mine = join(root, 'scopes', scope);
  await mkdir(mine, { recursive: true });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const filesWith = (actions: Partial<UseFileActions> = {}) => new UseFiles({ boot, root, actions });
const pathOf = (kind: 'running' | 'stopping', id: string, start = boot) => join(mine, kind, `${start}.${id}.json`);

describe('a folder that was taken away', () => {
  it('is noted on the disk before the call comes back, and its note is gone in the same way', async () => {
    const files = filesWith();
    const id = newStoppingId();
    const busy = busyThreads(root);
    try {
      // Otherwise this test says nothing: the threads have to be busy.
      expect(await within(shortMs, stat(root))).toBe('nothing yet');
      expect(files.writeStopping(scope, id, taken)).toBe(true);
      expect(existsSync(pathOf('stopping', id))).toBe(true);
      files.removeStopping(scope, id);
      expect(existsSync(pathOf('stopping', id))).toBe(false);
    } finally {
      await busy.free();
    }
  });

  it('says so when it could not be noted', () => {
    const files = filesWith({ writeNow: () => { throw new Error('disk is full'); } });
    expect(files.writeStopping(scope, newStoppingId(), taken)).toBe(false);
  });
});

describe('after the data of a key was deleted', () => {
  it('the late note of a run fails and does not bring the folder back', async () => {
    const files = filesWith();
    await files.writeRunning(scope, newUseId(), run);
    await rm(mine, { recursive: true });
    const late = await files.writeRunning(scope, newUseId(), run).then(() => 'written', () => 'failed');
    expect({ late, there: existsSync(mine) }).toEqual({ late: 'failed', there: false });
  });

  it('the late note of a folder that was taken away fails and does not bring the folder back', async () => {
    const files = filesWith();
    expect(files.writeStopping(scope, newStoppingId(), taken)).toBe(true);
    await rm(mine, { recursive: true });
    const written = files.writeStopping(scope, newStoppingId(), taken);
    expect({ written, there: existsSync(mine) }).toEqual({ written: false, there: false });
  });
});

describe('a slow disk', () => {
  /** The first note takes until `slow` is opened. */
  function slowFirst() {
    const slow = gate();
    let first = true;
    const files = filesWith({ write: async (path, text) => {
      if (first) {
        first = false;
        await slow.opened;
      }
      await useFileActions.write(path, text);
    } });
    return { slow, files };
  }

  it('keeps the last note of a run, not the one that took longest', async () => {
    const { slow, files } = slowFirst();
    const id = newUseId();
    const notes = [files.writeRunning(scope, id, run), files.writeRunning(scope, id, { ...run, user_mcp: true })];
    // Time for the second one, if it did not wait for the first.
    await within(shortMs, Promise.all(notes));
    slow.open();
    await Promise.all(notes);
    expect(JSON.parse(readFileSync(pathOf('running', id), 'utf8'))).toEqual({ ...run, user_mcp: true });
  });

  it('never brings back the file of a run that has ended', async () => {
    const { slow, files } = slowFirst();
    const id = newUseId();
    const work = [files.writeRunning(scope, id, run), files.removeRunning(scope, id)];
    await within(shortMs, Promise.all(work));
    slow.open();
    await Promise.all(work);
    expect(existsSync(pathOf('running', id))).toBe(false);
  });
});

describe('this start of the computer', () => {
  it('has an id', async () => {
    expect(await bootId()).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  });

  it.each(['read', 'readNow'] as const)('is the only one whose files count, and the older ones are deleted (%s)', async way => {
    const files = filesWith();
    const [now, old, half, oldHalf, note] = [newUseId(), newUseId(), newUseId(), newUseId(), newStoppingId()];
    for (const kind of ['running', 'stopping']) await mkdir(join(mine, kind));
    await mkdir(join(root, 'left'));
    await writeFile(pathOf('running', now), JSON.stringify(run));
    await writeFile(pathOf('running', old, earlier), JSON.stringify(run));
    await writeFile(pathOf('running', half) + '.tmp', '{"version":1,');
    await writeFile(pathOf('running', oldHalf, earlier) + '.tmp', '{"version":1,');
    await writeFile(pathOf('stopping', note, earlier), JSON.stringify(taken));
    await writeFile(join(root, 'left', earlier), '');

    expect(await files[way]()).toEqual({ running: [{ scope, id: now, kept: run }], stopping: [], unreadable: false, left: false, usable: true });
    expect((await readdir(join(mine, 'running'))).sort()).toEqual([`${boot}.${now}.json`, `${boot}.${half}.json.tmp`].sort());
    expect(await readdir(join(mine, 'stopping'))).toEqual([]);
    expect(await readdir(join(root, 'left'))).toEqual([]);
  });
});
