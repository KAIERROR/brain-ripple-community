// The list of folders is there, and a folder can be taken back, while one of them is on a disk that does not answer.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { folderRunner } from '../src/desktop-channel.ts';
import { folderStore, pairingMark } from '../src/folders.ts';
import { realDisk, type Disk, type PlaceStats } from '../src/path-walk.ts';

const pairing = pairingMark('fake_pairing_token');
let dir = '';
let home = '';
let root = '';
let count = 0;
beforeAll(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-list-'))); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
beforeEach(async () => {
  home = join(dir, String(++count));
  root = join(home, 'scope');
  await mkdir(root, { recursive: true });
});

// What was held back is let go after each test: the reads of the whole Bridge wait in one line for each disk.
const letGo: (() => void)[] = [];
afterEach(() => { for (const go of letGo.splice(0)) go(); });
const held = () => new Promise<void>(resolve => { letGo.push(resolve); });
const soon = <T>(work: Promise<T>, ms: number) =>
  Promise.race([work, new Promise<string>(resolve => { setTimeout(resolve, ms, 'no answer in time'); })]);

const stats = (isFolder: boolean): PlaceStats =>
  ({ dev: 1n, ino: 1n, mode: 0o755n, isDirectory: () => isFolder, isFile: () => !isFolder, isSymbolicLink: () => false });
/** Nothing here is on the real disk. `places`: a file, an error code, or a read that stays open. All else is a folder. */
const fakeDisk = (places: Record<string, string> = {}) => {
  const lstat = vi.fn<Disk['lstat']>(async path => {
    const place = places[path];
    if (place === 'stuck') await held();
    else if (place !== undefined && place !== 'file') throw Object.assign(new Error(place), { code: place });
    return stats(place !== 'file');
  });
  return { ...realDisk, lstat };
};
const row = (path: string, id = 'fld_' + path.replaceAll('/', '_')) => ({
  id, name: 'notes', path, access: 'read', max_data_level: 'public', agents: 'staff', last_used: null, created_at: '2026-01-02T03:04:05.000Z',
});
const write = (list: object) => writeFile(join(root, 'folders.json'), JSON.stringify(list));
const saveRows = (...paths: string[]) => write({ version: 2, pairing, folders: paths.map(path => row(path)) });
const store = (disk: Disk = realDisk, mark = pairing) => folderStore({ root, home, pairing: mark, disk });

describe('the status of each folder', () => {
  it('has a time limit of its own, and meanwhile the rows are there and one can be taken back', async () => {
    const [stuck, ...others] = ['/Volumes/Stuck/work', '/Volumes/Fine/one', '/Volumes/Fine/gone', '/Volumes/Fine/two'] as const;
    await saveRows(stuck, ...others);
    const disk = fakeDisk({ '/Volumes/Stuck': 'stuck', '/Volumes/Fine/gone': 'ENOENT' });
    const listed = store(disk).list();
    await vi.waitFor(() => { expect(disk.lstat).toHaveBeenCalledWith('/Volumes/Stuck'); });

    const rows = await soon(store(disk).saved(), 1000);
    expect(rows).toMatchObject([stuck, ...others].map(path => ({ path, status: 'not_read' })));
    expect(await soon(store(disk).revoke({ id: row('/Volumes/Fine/two').id }), 1000)).toMatchObject({ revoked: 1 });

    expect(await soon(listed, 6000)).toMatchObject([
      { path: stuck, status: 'unreadable' }, { path: others[0], status: 'ok' }, { path: others[1], status: 'missing' },
    ]);
  });

  it('says what is known: no permission, not there, or that it could not be read', async () => {
    const places = { denied: 'EACCES', refused: 'EPERM', gone: 'ENOENT', paper: 'file', broken: 'EIO' };
    const at = (name: string) => `/Volumes/Fine/${name}`;
    await saveRows(...[...Object.keys(places), 'paper/inside', 'notes'].map(at));
    const list = await store(fakeDisk(Object.fromEntries(Object.entries(places).map(([name, place]) => [at(name), place])))).list();
    expect(list.map(folder => folder.status)).toEqual(['no_permission', 'no_permission', 'missing', 'missing', 'unreadable', 'missing', 'ok']);
  });

  it('comes with the folders as they are after the look, not as they were before', async () => {
    for (const name of ['one', 'two', 'three']) await mkdir(join(home, name));
    const one = await store().add({ path: join(home, 'one') });
    const two = await store().add({ path: join(home, 'two') });
    const open = held();
    const lstat = vi.fn<Disk['lstat']>(async path => { await open; return realDisk.lstat(path); });
    const listed = store({ ...realDisk, lstat }).list();
    await vi.waitFor(() => { expect(lstat).toHaveBeenCalled(); });
    await store().revoke({ id: one.id });
    await store().update({ id: two.id, agents: 'staff_and_personal' });
    const three = await store().add({ path: join(home, 'three') });
    for (const go of letGo.splice(0)) go();
    expect(await listed).toEqual([{ ...two, agents: 'staff_and_personal', status: 'ok' }, { ...three, status: 'not_read' }]);
  });
});

describe('the folders at once', () => {
  it('looks at none of them, and still says which one goes to a cloud', async () => {
    const real = join(home, 'real');
    await mkdir(real);
    await symlink(real, join(home, 'link'));
    await saveRows(join(real, 'Dropbox', 'notes'), join(real, 'notes'));
    const disk = fakeDisk();
    // The home folder is given through a link, the folders of the list always have their real path.
    expect(await folderStore({ root, home: join(home, 'link'), pairing, disk }).saved()).toEqual([
      { ...row(join(real, 'Dropbox', 'notes')), synced_cloud: true, status: 'not_read' },
      { ...row(join(real, 'notes')), synced_cloud: false, status: 'not_read' },
    ]);
    expect(disk.lstat).not.toHaveBeenCalled();
  });

  it('a folder that was added or changed is answered without a look at it', async () => {
    await mkdir(join(home, 'one'));
    const disk = fakeDisk();
    const added = await store(disk).add({ path: join(home, 'one') });
    expect(added.status).toBe('not_read');
    expect(await store(disk).update({ id: added.id, agents: 'staff_and_personal' })).toEqual({ ...added, agents: 'staff_and_personal' });
    expect(disk.lstat).not.toHaveBeenCalled();
  });

  it('are none for another pairing, and none from a list of before pairings were written down', async () => {
    const path = '/Volumes/Fine/one';
    const both = async (mark: string) => [await store(fakeDisk(), mark).saved(), await store(fakeDisk(), mark).list()];
    await saveRows(path);
    expect(await both(pairing)).toMatchObject([[{ path }], [{ path }]]);
    expect(await both(pairingMark('another_fake_token'))).toEqual([[], []]);
    await write({ version: 1, folders: [row(path)] });
    expect(await both(pairing)).toEqual([[], []]);
  });

  it('are an error when the list is damaged, not an empty list', async () => {
    await write({ version: 2, pairing, folders: [{ path: '/' }] });
    await expect(store().saved()).rejects.toThrow();
    await expect(store().list()).rejects.toThrow();
  });

  it('are given to the App only while this Mac may have folders', async () => {
    let key: string | null | undefined;
    const run = folderRunner(() => key, pairing, { dataRoot: join(home, 'data') }, { home });
    expect(await run('folders_saved', {})).toEqual({ ok: false, error: 'bridge_offline' });
    key = null;
    expect(await run('folders_saved', {})).toEqual({ ok: false, error: 'local_not_allowed' });
    key = 'lk_' + 'a'.repeat(32);
    await mkdir(join(home, 'one'));
    const added = await run('folder_add', { path: join(home, 'one') });
    if (!added.ok) throw new Error('add failed');
    expect(await run('folders_saved', {})).toEqual({ ok: true, output: { items: [added.output] } });
  });
});
