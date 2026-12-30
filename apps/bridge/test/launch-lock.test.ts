import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { folderStore, pairingMark } from '../src/folders.ts';
import { mayGive, noneGivenSince, serverStarts } from '../src/launch-lock.ts';

describe('while an MCP server starts or runs', () => {
  it('no folder is given to write, and the person is told why; one to read is', async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-lock-')));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    for (const folder of ['one', 'two']) await mkdir(join(home, folder));
    const store = folderStore({ root: join(home, '.brain-ripple/scopes/a'), home, pairing: pairingMark('mine') });
    const lock = serverStarts();
    try {
      await expect(store.add({ path: join(home, 'one'), access: 'read_write' })).rejects.toMatchObject({ code: 'mcp_running' });
      const { id } = await store.add({ path: join(home, 'one'), access: 'read' });
      await expect(store.update({ id, access: 'read_write' })).rejects.toMatchObject({ code: 'mcp_running' });
      expect(await store.load()).toMatchObject([{ access: 'read' }]);
      lock.ended();
      await store.update({ id, access: 'read_write' });
      await store.add({ path: join(home, 'two'), access: 'read_write' });
      expect(await store.load()).toMatchObject([{ access: 'read_write' }, { access: 'read_write' }]);
    } finally {
      lock.ended();
    }
  });

  it('it is each of them that counts', () => {
    const [one, two] = [serverStarts(), serverStarts()];
    one.ended();
    expect(mayGive()).toBe(false);
    two.ended();
    expect(mayGive()).toBe(true);
  });

  it('one that was told to end and still runs counts until nothing of it is left', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    const { pid } = child;
    if (pid === undefined) throw new Error('not started');
    onTestFinished(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* it has ended */ } });
    const lock = serverStarts();
    lock.started(pid);
    lock.ended();
    expect(mayGive()).toBe(false);
    const exit = once(child, 'exit');
    process.kill(-pid, 'SIGKILL');
    await exit;
    // Nobody says that it has ended now: the system does.
    await vi.waitFor(() => { expect(mayGive()).toBe(true); });
  });
});

it('a check can tell that a folder was given since it began', () => {
  const none = noneGivenSince();
  expect(none()).toBe(true);
  const lock = serverStarts();
  mayGive();
  lock.ended();
  expect(none()).toBe(true); // it was refused
  mayGive();
  expect([none(), noneGivenSince()()]).toEqual([false, true]);
});
