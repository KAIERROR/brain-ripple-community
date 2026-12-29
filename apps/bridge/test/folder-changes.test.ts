// A folder that the agent may write is written down first, the last one to ask wins, and a folder can always be taken back.
import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { folderRunner } from '../src/desktop-channel.ts';
import { noteCurrentFolders } from '../src/folder-lists.ts';
import type { FolderNotes } from '../src/folder-notes.ts';
import { folderStore, pairingMark } from '../src/folders.ts';

const pairing = pairingMark('fake_pairing_token');
let dir = '';
let home = '';
let root = '';
let count = 0;
beforeAll(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-changes-'))); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  home = join(dir, String(++count));
  root = join(home, '.brain-ripple', 'scopes', 'a');
  for (const folder of ['one', 'two']) await mkdir(join(home, folder), { recursive: true });
});

const given = vi.fn<FolderNotes['given']>();
const takenBack = vi.fn<FolderNotes['takenBack']>();
const old = vi.fn<FolderNotes['old']>();
beforeEach(() => {
  given.mockReset();
  old.mockReset().mockReturnValue([]);
  takenBack.mockReset().mockReturnValue(true);
});
/** A new object for each command, as in the Bridge. */
const store = () => folderStore({ root, home, pairing, notes: { given, takenBack, old } });
const add = (name: string, access: 'read' | 'read_write' = 'read') => store().add({ path: join(home, name), access });
const access = async () => (await store().load()).map(folder => folder.access);

describe('a folder that becomes one to write', () => {
  it('is written down in the own folder of the Bridge, with its numbers', async () => {
    const run = folderRunner(() => 'tnt_a:usr_a', pairing, { dataRoot: join(home, 'data') }, { home });
    expect(await run('folder_add', { path: join(home, 'one'), access: 'read_write' })).toMatchObject({ ok: true });
    const notes = join(home, 'data', 'folder-notes');
    // At once: what looks at the folders after the answer would write the same.
    const [name = '', ...others] = readdirSync(notes);
    const { dev, ino } = await stat(join(home, 'one'), { bigint: true });
    expect(others).toEqual([]);
    expect(JSON.parse(await readFile(join(notes, name), 'utf8'))).toMatchObject({ path: join(home, 'one'), numbers: { dev: String(dev), ino: String(ino) }, access: 'read_write' });
  });

  it('is not given when that cannot be written down', async () => {
    const { id } = await add('one');
    given.mockImplementation(() => { throw new Error('disk full'); });
    await expect(add('two', 'read_write')).rejects.toMatchObject({ code: 'not_noted' });
    await expect(store().update({ id, access: 'read_write' })).rejects.toMatchObject({ code: 'not_noted' });
    expect(await access()).toEqual(['read']);
  });

  it('is written down each time it is given, and not for another change', async () => {
    const { id } = await add('one', 'read_write');
    expect(given).toHaveBeenCalledTimes(1);
    await store().update({ id, agents: 'staff_and_personal' });
    await store().update({ id, access: 'read' });
    expect(given).toHaveBeenCalledTimes(1);
    await store().update({ id, access: 'read_write' });
    expect(given).toHaveBeenCalledTimes(2);
    expect(given.mock.lastCall?.[0]).toMatchObject({ id, path: join(home, 'one') });
  });

  it('is not given when it is gone, or a link by now', async () => {
    const { id } = await add('one');
    await rename(join(home, 'one'), join(home, 'moved'));
    await expect(store().update({ id, access: 'read_write' })).rejects.toMatchObject({ code: 'refused', refusal: 'not_folder' });
    await symlink(join(home, 'two'), join(home, 'one'));
    await expect(store().update({ id, access: 'read_write' })).rejects.toMatchObject({ code: 'refused', refusal: 'not_folder' });
    expect(await access()).toEqual(['read']);
    expect(given).not.toHaveBeenCalled();
  });
});

describe('while a folder is looked at', () => {
  it('a later change of the same folder wins', async () => {
    const { id } = await add('one');
    const refused = expect(store().update({ id, access: 'read_write', agents: 'staff_and_personal' })).rejects.toMatchObject({ code: 'refused' });
    await store().update({ id, access: 'read' });
    await refused;
    expect(await store().load()).toMatchObject([{ access: 'read', agents: 'staff' }]);
    expect(given).not.toHaveBeenCalled();
  });

  it('taking all folders back wins, also over a folder that is new', async () => {
    const { id } = await add('one');
    const giving = Promise.allSettled([store().update({ id, access: 'read_write' }), add('two'), add('two', 'read_write')]);
    await store().revoke({ all: true });
    for (const result of await giving) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'refused' } });
    expect(await store().load()).toEqual([]);
    expect(given).not.toHaveBeenCalled();
  });

  it('a change of another folder is kept', async () => {
    const [one, two] = [await add('one'), await add('two')];
    const giving = store().update({ id: one.id, access: 'read_write' });
    await store().update({ id: two.id, agents: 'staff_and_personal' });
    await giving;
    expect(await store().load()).toMatchObject([{ access: 'read_write', agents: 'staff' }, { access: 'read', agents: 'staff_and_personal' }]);
  });
});

describe('a folder that is taken back', () => {
  it('is written down before, only when it could be written', async () => {
    const [one, two] = [await add('one', 'read_write'), await add('two')];
    takenBack.mockImplementation(({ id }) => {
      expect(id).toBe(one.id);
      return true;
    });
    await store().update({ id: two.id, access: 'read' });
    expect(takenBack).not.toHaveBeenCalled();
    await store().update({ id: one.id, access: 'read' });
    expect(takenBack).toHaveBeenCalledTimes(1);
    await store().update({ id: one.id, access: 'read_write' });
    await store().revoke({ all: true });
    expect(takenBack).toHaveBeenCalledTimes(2);
  });

  it('is taken back also when that cannot be written down', async () => {
    const [one, two] = [await add('one', 'read_write'), await add('two', 'read_write')];
    takenBack.mockReturnValue(false);
    expect(await store().update({ id: one.id, access: 'read' })).toMatchObject({ access: 'read' });
    expect(await store().revoke({ id: two.id })).toEqual({ revoked: 1, stopped_task_ids: [], not_noted: true });
    expect(await access()).toEqual(['read']);
  });

  it('says that one of them was not written down, also when the last one was', async () => {
    const [one] = [await add('one', 'read_write'), await add('two', 'read_write')];
    takenBack.mockImplementation(({ id }) => id !== one.id);
    expect(await store().revoke({ all: true })).toEqual({ revoked: 2, stopped_task_ids: [], not_noted: true });
    expect(await store().load()).toEqual([]);
  });

  it('tells the App in both directions when the notes cannot be saved', async () => {
    const run = folderRunner(() => 'tnt_a:usr_a', pairing, { dataRoot: join(home, 'data') }, { home });
    const added = await run('folder_add', { path: join(home, 'one'), access: 'read_write' });
    if (!added.ok) throw new Error('add failed');
    const { id } = added.output as { id: string };
    // The command looks at the folders once more after its answer. That was asked for first, so it has ended when this one has.
    await noteCurrentFolders(pairing, { dataRoot: join(home, 'data') });
    await rm(join(home, 'data', 'folder-notes'), { recursive: true });
    await writeFile(join(home, 'data', 'folder-notes'), 'not a folder');
    expect(await run('folder_add', { path: join(home, 'two'), access: 'read_write' })).toEqual({ ok: false, error: 'not_noted' });
    expect(await run('folder_revoke', { id })).toEqual({ ok: true, output: { revoked: 1, stopped_task_ids: [], not_noted: true } });
  });

  it('can be narrowed while it is not there', async () => {
    const { id } = await add('one', 'read_write');
    await rm(join(home, 'one'), { recursive: true });
    await store().update({ id, agents: 'staff' });
    expect(await store().update({ id, access: 'read' })).toMatchObject({ access: 'read', status: 'not_read' });
  });

  it('does not wait for the threads that Node has for files', async () => {
    const { id } = await add('one', 'read_write');
    const waitsFor = (work: Promise<unknown>) => Promise.race([work, new Promise(resolve => setTimeout(resolve, 2000, 'too late'))]);
    const pipes = Array.from({ length: Number(process.env['UV_THREADPOOL_SIZE'] ?? 4) }, (_, index) => join(home, `pipe-${String(index)}`));
    execFileSync('mkfifo', pipes);
    // Each of these holds one thread until the other end is opened.
    const held = pipes.map(pipe => open(pipe, 'r'));
    try {
      expect(await waitsFor(store().saved())).toMatchObject([{ id, access: 'read_write' }]);
      expect(await waitsFor(store().update({ id, access: 'read' }))).toMatchObject({ id, access: 'read' });
      expect(await waitsFor(store().revoke({ id }))).toEqual({ revoked: 1, stopped_task_ids: [] });
    } finally {
      const ends = pipes.map(pipe => openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK));
      for (const file of await Promise.all(held)) await file.close();
      for (const end of ends) closeSync(end);
    }
  });
});

describe('a list of an earlier pairing that a change replaces', () => {
  const file = () => join(root, 'folders.json');
  /** The list as another pairing, or as a version without one, left it. */
  async function leftList(version: 1 | 2) {
    const [one] = [await add('one', 'read_write'), await add('two')];
    const { folders } = JSON.parse(await readFile(file(), 'utf8')) as { folders: object[] };
    const text = JSON.stringify({ version, ...(version === 2 && { pairing: pairingMark('before') }), folders });
    await writeFile(file(), text);
    given.mockClear();
    return { text, row: { id: one.id, path: one.path } };
  }

  it('is written down before it goes, only what could be written', async () => {
    for (const version of [1, 2] as const) {
      const { text, row } = await leftList(version);
      let atThatTime = '';
      old.mockReset().mockImplementation(() => {
        atThatTime = readFileSync(file(), 'utf8');
        return [];
      });
      await add('two');
      expect(old.mock.calls).toEqual([[[row], version === 1]]);
      expect(atThatTime).toBe(text);
      expect(await store().load()).toHaveLength(1);
      old.mockClear();
      await add('one');
      expect(old).not.toHaveBeenCalled();
      await rm(file());
    }
  });

  it('stays when it cannot be written down, and nothing is given', async () => {
    const { text, row } = await leftList(2);
    old.mockReturnValue([row]);
    for (const access of ['read', 'read_write'] as const) await expect(add('two', access)).rejects.toMatchObject({ code: 'not_noted' });
    expect(await readFile(file(), 'utf8')).toBe(text);
    expect(given).not.toHaveBeenCalled();
  });

  it('is taken back as a whole also when it cannot be written down, and that is said', async () => {
    const { row } = await leftList(1);
    old.mockReturnValue([row]);
    expect(await store().revoke({ all: true })).toEqual({ revoked: 0, stopped_task_ids: [], not_noted: true });
    expect(JSON.parse(await readFile(file(), 'utf8'))).toEqual({ version: 2, pairing, folders: [] });
    expect(await store().revoke({ all: true })).toEqual({ revoked: 0, stopped_task_ids: [] });
  });
});
