// An MCP server that was once at a place the agent could write keeps a mark of it, wherever it is moved later.
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { userExtensions } from '../src/extensions.ts';
import { forgetCompany } from '../src/folder-lists.ts';
import { folderNotes, newRun, notesFolder } from '../src/folder-notes.ts';
import { folderStore, forgetUnpaired, pairingMark, type FolderStoreOptions } from '../src/folders.ts';
import { scopePaths } from '../src/local-scope.ts';
import { realDisk, type Disk } from '../src/path-walk.ts';
import { serverMarks, type ServerMarks } from '../src/server-marks.ts';
import { giveFolder } from './start-checks.ts';

const key = 'tnt_a:usr_me';
const mine = pairingMark('mine');
const secret = 'T3stOnly-key-of-the-server';

let home = '';
const at = (path: string) => join(home, path);
const roots = () => ({ dataRoot: at('.brain-ripple'), workRoot: at('work'), projectsRoot: at('projects') });
const root = () => scopePaths({ key }, roots()).root;
const notesDir = () => notesFolder(roots().dataRoot);
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-marks-')));
  for (const folder of ['bin', 'given/lib', 'big/part', 'tmp']) await mkdir(at(folder), { recursive: true });
  for (const program of ['bin/tool', 'given/tool']) {
    await writeFile(at(program), 'binary');
    await chmod(at(program), 0o755);
  }
  await writeFile(at('given/notes.db'), 'data');
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

// What was held back is let go after each test: the reads of the whole Bridge wait in one line for each disk.
const letGo: (() => void)[] = [];
const goOn = () => { for (const go of letGo.splice(0)) go(); };
afterEach(goOn);
const held = () => new Promise<void>(resolve => { letGo.push(resolve); });
const soon = <T>(work: Promise<T>, ms: number) =>
  Promise.race([work, new Promise<string>(resolve => { setTimeout(resolve, ms, 'no answer in time'); })]);

/** The user's settings file. Each server has a PATH of its own, so nothing depends on the computer. */
const settings = (servers: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>) =>
  writeFile(at('claude.json'), JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(servers).map(([name, { command, args, env }]) =>
    [name, { command: command ?? at('bin/tool'), args: args ?? [], env: { PATH: at('bin'), ...env } }])) }));
const files = () => [{ source: 'claude', path: at('claude.json') }];
const marksOf = (disk: Disk = realDisk, pairing: string | null = mine) =>
  serverMarks({ roots: roots(), pairing, files, user: { dir: home, user: 'me', tmp: at('tmp') }, disk });
const markFile = (name: string) => join(notesDir(), `server_${createHash('sha256').update(JSON.stringify(['claude', name])).digest('base64url')}.json`);
interface Mark { places: { part: string; name: string; target: string; extension: string; folder_id: string; numbers: { dev: string; ino: string } | null; note: string | null }[] }
/** The places in the mark of a server, or null when it has none. */
const placesOf = (name: string) => readFile(markFile(name), 'utf8').then(text => (JSON.parse(text) as Mark).places, () => null);
const noteNames = async () => (await readdir(notesDir())).filter(name => name.startsWith('note_'));

const store = (marks: FolderStoreOptions['marks'], notes: FolderStoreOptions['notes'] = folderNotes(notesDir())) =>
  folderStore({ root: root(), home, pairing: mine, notes, marks });
const extensionsWith = (marks: ServerMarks, pairing: string | null = mine) => userExtensions({
  store: { read: () => Promise.resolve(null), save: () => Promise.resolve(), remove: () => Promise.resolve() },
  pairing, person: { tenant_id: 'tnt_a', user_id: 'usr_me' }, roots: roots(), files,
  texts: () => ({ claude_md: at('.claude/CLAUDE.md'), skills: at('.claude/skills') }), marks,
});
/** A person gave the folder, and nothing was written down then. */
const give = (path = 'given') => giveFolder(root(), at(path), mine);

describe('a server that is at a place the agent can write gets its mark', () => {
  beforeEach(() => settings({ notes: { args: [at('given/notes.db')] }, other: {} }));

  it('when its settings are read for the page', async () => {
    await give();
    const marks = marksOf();
    expect(await extensionsWith(marks).run('extensions_list', {}, key)).toMatchObject({ ok: true });
    await marks.settled();
    expect(await placesOf('notes')).toHaveLength(1);
    expect(await placesOf('other')).toBeNull();
  });

  it('when a run starts', async () => {
    await give();
    const marks = marksOf();
    extensionsWith(marks).setup(key);
    await marks.settled();
    expect(await placesOf('notes')).toHaveLength(1);
  });

  it('when the folder is given, before the answer', async () => {
    const { id } = await store(marksOf()).add({ path: at('given'), access: 'read_write' });
    const { dev, ino } = await stat(at('given'), { bigint: true });
    expect(await placesOf('notes')).toEqual([{ part: 'argument', name: '1', target: 'file', extension: '.db', folder_id: id,
      numbers: { dev: String(dev), ino: String(ino) }, note: (await noteNames())[0] }]);
    expect(await placesOf('other')).toBeNull();
  });

  it('when a folder to read becomes one to write', async () => {
    const { id } = await store(marksOf()).add({ path: at('given'), access: 'read' });
    expect(await placesOf('notes')).toBeNull();
    await store(marksOf()).update({ id, access: 'read_write' });
    expect(await placesOf('notes')).toMatchObject([{ folder_id: id }]);
  });

  it('when the folder is taken back', async () => {
    await give();
    const marks = marksOf();
    expect(await store(marks).revoke({ id: 'fld_given' })).toMatchObject({ revoked: 1 });
    await marks.settled();
    expect(await placesOf('notes')).toMatchObject([{ folder_id: 'fld_given' }]);
  });

  it('when the folder becomes one to read', async () => {
    await give();
    const marks = marksOf();
    await store(marks).update({ id: 'fld_given', access: 'read' });
    await marks.settled();
    expect(await placesOf('notes')).toMatchObject([{ folder_id: 'fld_given' }]);
  });

  it('when the folder is taken back and there is no note of it', async () => {
    await give();
    const marks = marksOf();
    const without = { given: () => 'none', takenBack: () => false, old: () => [] };
    expect(await store(marks, without).revoke({ all: true })).toMatchObject({ revoked: 1, not_noted: true });
    await marks.settled();
    expect(await placesOf('notes')).toMatchObject([{ folder_id: 'fld_given', numbers: null, note: null }]);
  });

  it('when this Mac is unpaired', async () => {
    await give();
    const marks = marksOf(realDisk, null);
    expect(await forgetUnpaired(extensionsWith(marks, null), roots())).toEqual({ lists: true, keys: true });
    await marks.settled();
    expect(await placesOf('notes')).toMatchObject([{ folder_id: 'fld_given' }]);
  });

  it('when the person leaves the company', async () => {
    await give();
    const marks = marksOf();
    await extensionsWith(marks).forget(key, () => forgetCompany(key, roots()));
    await marks.settled();
    expect(await placesOf('notes')).toMatchObject([{ folder_id: 'fld_given' }]);
  });
});

describe('the mark', () => {
  it('stays when the server is moved away, and after unpairing and pairing again', async () => {
    await settings({ notes: { args: [at('given/notes.db')] } });
    await store(marksOf()).add({ path: at('given'), access: 'read_write' });
    const before = await placesOf('notes');
    expect(before).toHaveLength(1);

    await settings({ notes: { args: [at('big')] } });
    const unpaired = marksOf(realDisk, null);
    await forgetUnpaired(extensionsWith(unpaired, null), roots());
    await unpaired.settled();
    const again = pairingMark('again');
    const paired = marksOf(realDisk, again);
    await extensionsWith(paired, again).run('extensions_list', {}, key);
    await paired.settled();
    expect(await placesOf('notes')).toEqual(before);

    // A second place is added to the first.
    await store(marksOf()).add({ path: at('big/part'), access: 'read_write' });
    expect(await placesOf('notes')).toMatchObject([...before ?? [], { target: 'folder' }]);
  });

  it('says which part of the settings it was, and has no path and no value', async () => {
    await settings({
      file: { args: ['--db', at('given/notes.db'), secret], env: { KEY: secret } },
      folder: { args: [at('given')] },
      variable: { env: { KEY: secret, PYTHONPATH: at('given/lib') } },
      program: { command: at('given/tool'), args: [secret] },
    });
    await store(marksOf()).add({ path: at('given'), access: 'read_write' });
    const seen = await Promise.all(['file', 'folder', 'variable', 'program'].map(placesOf));
    expect(seen.map(places => places?.map(({ part, name, target, extension }) => [part, name, target, extension]))).toEqual([
      [['argument', '2', 'file', '.db']], [['argument', '1', 'folder', '']], [['variable', 'PYTHONPATH', 'folder', '']], [['program', '', 'file', '']],
    ]);
    for (const name of ['file', 'folder', 'variable', 'program']) {
      const text = await readFile(markFile(name), 'utf8');
      for (const never of [home, 'given', 'notes.db', secret]) expect(text).not.toContain(never);
      expect((await stat(markFile(name))).mode & 0o777).toBe(0o600);
    }
  });

  it('is also for a big folder that has the given one in it, and still says which one after two starts', async () => {
    await settings({ notes: { args: [at('big')] } });
    const { id, path } = await store(marksOf()).add({ path: at('big/part'), access: 'read_write' });
    const { dev, ino } = await stat(path, { bigint: true });
    const numbers = { dev: String(dev), ino: String(ino) };
    for (let start = 0; start < 2; start++) {
      const [old] = await noteNames();
      // Each start gives the note of the folder another name.
      expect(folderNotes(notesDir(), { run: newRun() }).current([{ id, path, numbers: { dev, ino } }])).toEqual([]);
      const [note, ...others] = await noteNames();
      expect([note === old, others]).toEqual([false, []]);
      await marksOf().refresh();
      expect(await placesOf('notes')).toEqual([{ part: 'argument', name: '1', target: 'folder', extension: '', folder_id: id, numbers, note }]);
    }
  });
});

describe('when a mark cannot be written', () => {
  beforeEach(async () => {
    await settings({ notes: { args: [at('given/notes.db')] } });
    // Nothing can be put in the place of a folder.
    await mkdir(markFile('notes'), { recursive: true });
  });

  it('the folder is not given', async () => {
    await expect(store(marksOf()).add({ path: at('given'), access: 'read_write' })).rejects.toMatchObject({ code: 'not_noted' });
    const { id } = await store(marksOf()).add({ path: at('given'), access: 'read' });
    await expect(store(marksOf()).update({ id, access: 'read_write' })).rejects.toMatchObject({ code: 'not_noted' });
    expect(await store(marksOf()).load()).toMatchObject([{ access: 'read' }]);
  });

  it('it is taken back all the same', async () => {
    await give();
    const marks = marksOf();
    expect(await store(marks).revoke({ id: 'fld_given' })).toEqual({ revoked: 1, stopped_task_ids: [] });
    expect(await store(marks).load()).toEqual([]);
    await expect(marks.refresh()).resolves.toBeUndefined();
  });
});

it('a damaged mark and a damaged note stop nothing', async () => {
  await mkdir(notesDir(), { recursive: true });
  await writeFile(markFile('notes'), '{"kind":');
  await writeFile(join(notesDir(), 'note_AAAAAAAAAAAAAAAA.json'), 'damaged');
  // Nor is there a file of settings.
  const { id } = await store(marksOf()).add({ path: at('given'), access: 'read_write' });
  expect(await readFile(markFile('notes'), 'utf8')).toBe('{"kind":');
  await settings({ notes: { args: [at('given/notes.db')] } });
  await marksOf().refresh();
  expect(await placesOf('notes')).toMatchObject([{ folder_id: id }]);
});

describe('while the settings are there and cannot be read', () => {
  beforeEach(() => writeFile(at('claude.json'), 'damaged'));
  const add = (path: string, access: 'read' | 'read_write') => store(marksOf()).add({ path: at(path), access });

  it('no folder is given to write, and nothing says that it was', async () => {
    const { id } = await add('big', 'read');
    const isRefused = async () => {
      await expect(add('given', 'read_write')).rejects.toMatchObject({ code: 'not_noted' });
      await expect(store(marksOf()).update({ id, access: 'read_write' })).rejects.toMatchObject({ code: 'not_noted' });
    };
    await isRefused();
    // Not a file, so there is nothing to read.
    await rm(at('claude.json'));
    await mkdir(at('claude.json'));
    await isRefused();
    expect(await store(marksOf()).load()).toMatchObject([{ id, access: 'read' }]);
    expect(folderNotes(notesDir()).everGiven()).toEqual([]);

    await rm(at('claude.json'), { recursive: true });
    await settings({ notes: { args: [at('given/notes.db')] } });
    const given = await add('given', 'read_write');
    expect(await placesOf('notes')).toMatchObject([{ folder_id: given.id }]);
  });

  it('a folder is taken back all the same', async () => {
    await give();
    const marks = marksOf();
    expect(await store(marks).revoke({ id: 'fld_given' })).toMatchObject({ revoked: 1 });
    await expect(marks.refresh()).resolves.toBeUndefined();
  });
});

describe('while a server is on a disk that does not answer', () => {
  const lstat = vi.fn<Disk['lstat']>(async path => {
    if (path.startsWith('/Volumes/Stuck')) await held();
    // Not every computer has this folder.
    return realDisk.lstat(path === '/Volumes' ? '/' : path);
  });
  const stuck = () => marksOf({ ...realDisk, lstat });
  beforeEach(async () => {
    lstat.mockClear();
    await settings({ away: { args: ['/Volumes/Stuck/run.js'] }, notes: { args: [at('given/notes.db')] } });
    await give();
  });
  const isLookedAt = () => vi.waitFor(() => { expect(lstat).toHaveBeenCalledWith('/Volumes/Stuck'); });

  it('taking a folder back has its answer at once, and the other servers get their marks', async () => {
    const marks = stuck();
    expect(await soon(store(marks).revoke({ id: 'fld_given' }), 1000)).toMatchObject({ revoked: 1 });
    expect(await store(marks).load()).toEqual([]);
    await isLookedAt();
    // It says what is there. With no time left for it, it can only say that something is.
    await vi.waitFor(async () => { expect(await placesOf('notes')).toMatchObject([{ target: 'file', extension: '.db' }]); }, 10_000);
  });

  it('the page has its list at once', async () => {
    const marks = stuck();
    expect(await soon(extensionsWith(marks).run('extensions_list', {}, key), 1500)).toMatchObject({ ok: true });
    await isLookedAt();
    goOn();
    await marks.settled();
  });
});

describe('while the marks are looked for', () => {
  const beforeGiving = vi.fn<ServerMarks['beforeGiving']>(async () => { await held(); return () => undefined; });
  const slow = () => store({ beforeGiving, refresh: () => Promise.resolve() });
  beforeEach(() => { beforeGiving.mockClear(); });
  const isLooking = () => vi.waitFor(() => { expect(beforeGiving).toHaveBeenCalledTimes(1); });

  it('a later change of the folder wins', async () => {
    const { id } = await slow().add({ path: at('given'), access: 'read' });
    const wider = slow().update({ id, access: 'read_write' });
    const refused = expect(wider).rejects.toMatchObject({ code: 'refused' });
    await isLooking();
    await slow().update({ id, access: 'read' });
    goOn();
    await refused;
    expect(await slow().load()).toMatchObject([{ access: 'read' }]);
  });

  it('taking all folders back wins over a new one', async () => {
    const added = slow().add({ path: at('given'), access: 'read_write' });
    const refused = expect(added).rejects.toMatchObject({ code: 'refused' });
    await isLooking();
    await slow().revoke({ all: true });
    goOn();
    await refused;
    expect(await slow().load()).toEqual([]);
  });
});
