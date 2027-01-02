import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpNotStarted } from '@brain-ripple/contracts/desktop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { engineEnv } from '../src/engine.ts';
import { noteOldFolders } from '../src/folder-lists.ts';
import { folderNotes, notesFolder } from '../src/folder-notes.ts';
import { foldersInUse, holdFolders } from '../src/folders-in-use.ts';
import { pairingMark } from '../src/folders.ts';
import { launchGuard, pathOf, shownReason, whyNotStarted, type GuardOptions } from '../src/launch-guard.ts';
import { giveFolder, takeBack } from './start-checks.ts';

const mine = pairingMark('mine');
const before = pairingMark('before');
const from = { source: 'claude', name: 'notes' };
const row = () => ({ id: 'fld_given', path: at('given') });

let dir = '';
const at = (path: string) => join(dir, path);
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-guard-')));
  for (const folder of ['bin', 'given', 'home/.npm/_logs', 'home/.claude/debug', 'tmp/brain-ripple-task-1', 'work/one', 'mcp']) {
    await mkdir(at(folder), { recursive: true });
    await writeFile(at(folder + '/tool'), 'binary');
    await chmod(at(folder + '/tool'), 0o755);
  }
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const guardOf = (options: Partial<GuardOptions> = {}) => launchGuard({
  roots: { dataRoot: at('data'), workRoot: at('work') }, pairing: mine, user: { dir: at('home'), user: 'me', tmp: at('tmp') }, ...options,
});
/** What it says of a server with this argv. Its PATH is its own, so nothing depends on the computer. */
async function says(guard = guardOf(), argv = [at('given/tool')]) {
  const checked = await guard({ argv, env: { PATH: at('bin') }, cwd: at('mcp'), from });
  return checked.ok ? 'may start' : checked.reason;
}
const give = (company: string, pairing = mine) => giveFolder(at('data/scopes/' + company), at('given'), pairing);

describe('a server that uses a folder of the agent', () => {
  it('may start until a person of any company gives that folder, and not again when it is taken back', async () => {
    const guard = guardOf();
    expect(await says(guard)).toBe('may start');
    const list = await give('b');
    expect(await says(guard)).toBe('writable');
    await takeBack(join(dir, 'data'), row(), list);
    expect(await says(guard)).toBe('was_writable');
  });

  it('is stopped by a folder of an earlier pairing until that one is written down', async () => {
    await give('a', before);
    expect(await says()).toBe('writable');
    expect(folderNotes(notesFolder(at('data'))).old([row()], false)).toEqual([]);
    expect(await says()).toBe('was_writable');
  });

  it('is stopped as long as the start of the Bridge could not write that folder down, and by a run that still has it', async () => {
    await give('a', before);
    await writeFile(at('data/folder-notes'), 'not a folder');
    noteOldFolders(mine, { dataRoot: at('data') });
    expect(await says()).toBe('writable');
    await rm(at('data/folder-notes'));
    noteOldFolders(mine, { dataRoot: at('data') });
    expect(await says()).toBe('was_writable');
    const free = holdFolders([at('given')]);
    try {
      expect(await says()).toBe('writable');
    } finally {
      free();
    }
  });

  it('is told that the folder is of an earlier pairing only when nobody gave it again and no run has it', async () => {
    const which = async () => {
      const checked = await guardOf()({ argv: [at('given/tool')], env: { PATH: at('bin') }, cwd: at('mcp') });
      return checked.ok || checked.reason !== 'writable' ? checked : [checked.folder.path, checked.earlier];
    };
    await give('a', before);
    expect(await which()).toEqual([at('given'), true]);
    const free = holdFolders([at('given')]);
    try {
      expect(await which()).toEqual([at('given'), false]);
    } finally {
      free();
    }
    // The company that is read last gave it now.
    await give('b');
    expect(await which()).toEqual([at('given'), false]);
  });

  it('is stopped by the folder also under another name, by the numbers in its note', async () => {
    const { dev, ino } = await stat(at('given'), { bigint: true });
    const moved = { id: 'fld_given', path: at('was-here') };
    await giveFolder(at('data/scopes/a'), moved.path, mine);
    expect(await says()).toBe('may start');
    folderNotes(notesFolder(at('data'))).given(moved, { dev, ino });
    expect(await says()).toBe('writable');
  });

  it('is stopped by a folder of a run until every run with it has ended', async () => {
    const first = holdFolders([at('other'), at('given')]);
    const second = holdFolders([at('given')]);
    try {
      expect(await says()).toBe('writable');
      first();
      expect(await says()).toBe('writable');
    } finally {
      first();
      second();
    }
    expect(foldersInUse()).toEqual([]);
    expect(await says()).toBe('may start');
  });

  it('is stopped by the folders that every command can write', async () => {
    for (const folder of ['work/one', 'tmp/brain-ripple-task-1', 'home/.npm/_logs', 'home/.claude/debug']) {
      expect(await says(guardOf(), [at(folder + '/tool')]), folder).toBe('writable');
    }
  });

  it('is stopped by the temporary folders of the sandbox, also before they are there', async () => {
    for (const folder of ['/tmp/claude', '/tmp/claude-' + String(process.getuid?.())]) {
      expect(await says(guardOf(), [at('bin/tool'), folder + '/server.js']), folder).toBe('writable');
    }
  });
});

describe('a server that cannot be checked', () => {
  it('does not start when nobody says where in the settings it is, because its mark cannot be looked for', async () => {
    expect(await guardOf()({ argv: [at('bin/tool')], env: { PATH: at('bin') }, cwd: at('mcp') })).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('does not start when a list cannot be read', async () => {
    await writeFile(await give('a'), '{ damaged');
    expect(await says()).toBe('lists_unreadable');
  });

  it('does not start when the check itself fails, and the problem goes nowhere', async () => {
    const inUse = vi.fn(() => { throw new Error('T3stOnly-in-a-problem'); });
    expect(await guardOf({ inUse })({ argv: [at('bin/tool')], env: {}, cwd: at('mcp'), from })).toEqual({ ok: false, reason: 'unreadable' });
    expect(inUse).toHaveBeenCalledOnce();
  });
});

describe('the PATH of a server', () => {
  it('is the one of its settings, or else the one of the Bridge', () => {
    expect(pathOf({ PATH: '/only/here' })).toBe('/only/here');
    expect(pathOf({ OTHER: '/not/here' })).toBe(engineEnv()['PATH']);
  });

  it('is given back without the folder of the agent', async () => {
    await give('a');
    expect(await guardOf()({ argv: ['tool'], env: { PATH: at('given') + ':' + at('bin') }, cwd: at('mcp'), from }))
      .toEqual({ ok: true, program: { path: at('bin/tool'), real: at('bin/tool'), folder: false }, path: at('bin') });
  });
});

it('the reason says only what is known, and none for a program that is not there', () => {
  expect(whyNotStarted({ ok: true, program: { path: '/bin/x', real: '/bin/x', folder: false }, path: '/bin' })).toBeNull();
  expect(whyNotStarted({ ok: false, reason: 'not_found' })).toBeNull();
  expect(whyNotStarted({ ok: false, reason: 'unreadable' })).toBe('cannot_check');
  expect(whyNotStarted({ ok: false, reason: 'lists_unreadable' })).toBe('cannot_check');
  expect(whyNotStarted({ ok: false, reason: 'writable', part: { kind: 'program', name: '' }, folder: { path: '/given' } })).toBe('agent_can_change');
  expect(whyNotStarted({ ok: false, reason: 'was_writable', part: { kind: 'program', name: '' }, folder: { path: '/given' } })).toBe('agent_could_change');
  expect(whyNotStarted({ ok: false, reason: 'was_used' })).toBe('agent_could_change');
  expect(whyNotStarted({ ok: false, reason: 'packages', name: '~/.npm' })).toBe('agent_could_change');
});

it('the settings page is told which part leads into which folder, and what could not be read', () => {
  const folder = { path: '/given' };
  const part = { kind: 'argument', name: '2' } as const;
  expect(shownReason({ ok: false, reason: 'writable', part, folder, earlier: true }))
    .toEqual({ reason: 'agent_can_change', part: 'argument', name: '2', folder: '/given', earlier: true });
  expect(shownReason({ ok: false, reason: 'writable', part, folder })).toMatchObject({ earlier: false });
  expect(shownReason({ ok: false, reason: 'was_writable', part, folder })).toEqual({ reason: 'agent_could_change', part: 'argument', name: '2', folder: '/given' });
  // What package-marks.ts puts before the path of a folder that is only known by its numbers is not shown.
  expect(shownReason({ ok: false, reason: 'was_writable', part, folder: { path: '/dev/null/given' } })).toMatchObject({ folder: '/given' });
  expect(shownReason({ ok: false, reason: 'was_used' })).toEqual({ reason: 'used_before' });
  expect(shownReason({ ok: false, reason: 'packages', name: '~/.npm' })).toEqual({ reason: 'downloads_could_change', name: '~/.npm' });
  expect(shownReason({ ok: false, reason: 'lists_unreadable' })).toEqual({ reason: 'lists_unreadable' });
  expect(shownReason({ ok: false, reason: 'unreadable' })).toEqual({ reason: 'cannot_check' });
  expect(shownReason({ ok: false, reason: 'not_found' })).toBeNull();
  // A name of any length is legal in the settings file, and must not make the whole list unreadable.
  const long = shownReason({ ok: false, reason: 'writable', part: { kind: 'variable', name: 'N'.repeat(500) }, folder: { path: '/' + 'p'.repeat(5000) } });
  expect(mcpNotStarted.safeParse(long).success).toBe(true);
});
