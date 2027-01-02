import { lstat, lutimes, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  checkFolder, closedInsideWritable, folderFor, FolderFailure, folderLog, folderStore, isSyncedCloud, keepOldVersion, pairingMark, pruneVersions,
  realPathOf, writableFolders, type FolderChange,
} from '../src/folders.ts';

const pairing = pairingMark('fake_pairing_token');
let home = '';
let other = '';
beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-')));
  other = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-other-')));
  for (const folder of ['Projects/app/src', 'Projects/notes', '.ssh', '.config/gh', '.config/fish', '.brain-ripple/scopes',
    'Library/Keychains', 'Library/Application Support/Slack', 'Library/CloudStorage/GoogleDrive-me/工作',
    'Library/Mobile Documents/com~apple~CloudDocs/報告', 'Dropbox/團隊', 'OneDrive - Bell/共用']) {
    await mkdir(join(home, folder), { recursive: true });
  }
  await writeFile(join(home, '.ssh', 'id_ed25519'), 'FAKE-KEY');
  await writeFile(join(home, 'Projects', 'readme.txt'), 'hello');
  await symlink(join(home, '.ssh'), join(home, 'Projects', 'keys'));
  await symlink(join(home, 'Projects', 'notes'), join(home, 'notes-link'));
});
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(other, { recursive: true, force: true });
});

/** A repository named x.git with a work tree in it, and an ordinary project. No test runs git. */
async function gitFolders() {
  for (const folder of ['x.git/objects/ab', 'x.git/refs', 'x.git/hooks', 'x.git/other', 'x.git/main/src', 'app/src',
    'app/.git/objects', 'app/.git/refs', 'app/.git/hooks', 'new/.git']) await mkdir(join(home, 'Repos', folder), { recursive: true });
  for (const file of ['x.git/HEAD', 'x.git/main/.git', 'app/.git/HEAD']) await writeFile(join(home, 'Repos', file), 'A');
}

describe('checkFolder (K-4)', () => {
  const refusal = async (path: string) => (await checkFolder(path, { home })).refusal;

  it('allows an ordinary folder in the home folder and returns its real path', async () => {
    expect(await checkFolder(join(home, 'notes-link'), { home })).toEqual({ real: join(home, 'Projects', 'notes'), refusal: null, synced_cloud: false });
  });

  it('refuses the home folder, a folder that holds it, a disk root and the system folders', async () => {
    expect(await refusal(home)).toBe('home');
    expect(await refusal(join(home, '..'))).toBe('home');
    expect(await refusal('/')).toBe('disk_root');
    // Only macOS has /System; on Linux (CI) a missing folder is not_folder.
    if (process.platform === 'darwin') expect(await refusal('/System')).toBe('system');
    expect(await refusal('/etc')).toBe('system');
    expect(await refusal('/usr/bin')).toBe('system');
    expect(await refusal(other)).toBe('system'); // a temporary folder outside the home folder
  });

  it('refuses credential locations, folders that hold one, and a symlink into one', async () => {
    expect(await refusal(join(home, '.ssh'))).toBe('credentials');
    expect(await refusal(join(home, '.config'))).toBe('credentials'); // holds .config/gh
    expect(await refusal(join(home, 'Projects', 'keys'))).toBe('credentials'); // symlink to ~/.ssh
    expect(await refusal(join(home, 'Library', 'Keychains'))).toBe('credentials');
  });

  it('refuses the Anthropic profile folder and a folder inside it', async () => {
    await mkdir(join(home, '.config', 'anthropic', 'credentials'), { recursive: true });
    expect(await refusal(join(home, '.config', 'anthropic'))).toBe('credentials');
    expect(await refusal(join(home, '.config', 'anthropic', 'credentials'))).toBe('credentials');
  });

  it('refuses the real settings folder behind a linked .config that holds only the Anthropic profiles', async () => {
    // A second home folder: the shared one has .config/gh, which already closes its .config.
    const linkedHome = join(home, 'linked-home');
    const settings = join(linkedHome, 'dotfiles', 'config');
    await mkdir(join(settings, 'anthropic'), { recursive: true });
    await symlink(settings, join(linkedHome, '.config'));
    expect((await checkFolder(settings, { home: linkedHome })).refusal).toBe('credentials');
  });

  it("refuses Brain Ripple's own data and app data in ~/Library", async () => {
    expect(await refusal(join(home, '.brain-ripple', 'scopes'))).toBe('brain_ripple');
    expect(await refusal(join(home, 'Library', 'Application Support', 'Slack'))).toBe('system');
    expect(await refusal(join(home, 'Library'))).toBe('credentials'); // holds Keychains
  });

  it('allows synced cloud folders, marked as such (reminder, not a refusal)', async () => {
    for (const folder of ['Library/CloudStorage/GoogleDrive-me/工作', 'Library/Mobile Documents/com~apple~CloudDocs/報告', 'Dropbox/團隊', 'OneDrive - Bell/共用']) {
      expect(await checkFolder(join(home, folder), { home })).toMatchObject({ refusal: null, synced_cloud: true });
    }
    expect(await isSyncedCloud(join(home, 'Projects'), home)).toBe(false);
  });

  it('refuses a file, a missing path and a relative path as not a folder', async () => {
    expect(await refusal(join(home, 'Projects', 'readme.txt'))).toBe('not_folder');
    expect(await refusal(join(home, 'nothing-here'))).toBe('not_folder');
    expect(await refusal('Projects')).toBe('not_folder');
  });

  it("refuses a folder where git keeps a repository, and one inside it, but not a work tree", async () => {
    await gitFolders();
    for (const folder of ['x.git', 'x.git/hooks', 'x.git/other', 'x.git/objects/ab', 'app/.git', 'app/.git/hooks', 'new/.git']) {
      expect(await refusal(join(home, 'Repos', folder)), folder).toBe('git_data');
    }
    for (const folder of ['app', 'app/src', 'x.git/main', 'x.git/main/src', '.']) {
      expect(await refusal(join(home, 'Repos', folder)), folder).toBeNull();
    }
  });

  it("refuses another key's working folder when it is named as Brain Ripple's", async () => {
    const work = join(home, 'Projects', 'app');
    expect((await checkFolder(work, { home, brainRipple: [work] })).refusal).toBe('brain_ripple');
  });
});

describe('folderStore (K-1: one list per key)', () => {
  const now = () => new Date('2026-12-11T02:00:00+08:00');

  it('adds with the defaults, lists, updates and revokes; the file is owner-only', async () => {
    const root = join(home, '.brain-ripple', 'scopes', 'a');
    const store = folderStore({ root, home, pairing, now });
    const added = await store.add({ path: join(home, 'notes-link') });
    expect(added).toMatchObject({
      path: join(home, 'Projects', 'notes'), name: 'notes', access: 'read', max_data_level: 'public', agents: 'staff',
      synced_cloud: false, status: 'not_read', last_used: null, created_at: '2026-12-10T18:00:00.000Z',
    });
    expect(added.id).toMatch(/^fld_[A-Za-z0-9_-]{16}$/);
    expect((await stat(store.file)).mode & 0o777).toBe(0o600);
    await expect(store.add({ path: join(home, 'Projects', 'notes') })).rejects.toMatchObject({ code: 'refused', refusal: 'already_added' });
    expect(await store.update({ id: added.id, access: 'read_write' })).toMatchObject({ access: 'read_write', max_data_level: 'public' });
    expect((await store.list()).map(folder => folder.access)).toEqual(['read_write']);
    await expect(store.update({ id: 'fld_nothinghere', access: 'read' })).rejects.toMatchObject({ code: 'not_found' });
    expect(await store.revoke({ id: added.id })).toEqual({ revoked: 1 });
    expect(await store.list()).toEqual([]);
  });

  it('keeps keys apart: a folder added for one key is not in the other', async () => {
    const a = folderStore({ root: join(other, 'a'), home, pairing });
    const b = folderStore({ root: join(other, 'b'), home, pairing });
    await a.add({ path: join(home, 'Projects', 'app') });
    expect(await b.list()).toEqual([]);
    expect(await a.list()).toHaveLength(1);
  });

  it('refuses to add what checkFolder refuses, and bad input', async () => {
    const store = folderStore({ root: join(other, 'c'), home, pairing });
    await expect(store.add({ path: join(home, '.ssh') })).rejects.toMatchObject({ code: 'refused', refusal: 'credentials' });
    await expect(store.add({ path: '' })).rejects.toBeInstanceOf(FolderFailure);
    expect(await store.list()).toEqual([]);
  });

  it('what a change is about is asked first and told after the save; a refusal leaves the list as it was', async () => {
    const store = folderStore({ root: join(other, 'd'), home, pairing });
    const folder = await store.add({ path: join(home, 'Projects', 'app') });
    const told: FolderChange[] = [];
    const saved = (change: FolderChange) => { told.push(change); };
    await expect(store.revoke({ id: folder.id }, { check: () => Promise.reject(new FolderFailure('in_use')), saved })).rejects.toMatchObject({ code: 'in_use' });
    expect(await store.list()).toHaveLength(1);
    expect(told).toEqual([]);
    expect(await store.revoke({ all: true }, { saved })).toEqual({ revoked: 1 });
    expect(told).toMatchObject([{ targets: [{ id: folder.id, path: folder.path }], ids: [folder.id], all: true, saved: [], narrower: true, revoked: true }]);
    expect(await store.list()).toEqual([]);
  });

  it('a change says what it takes away: writing, the personal Agents, or nothing', async () => {
    const store = folderStore({ root: join(other, 'g'), home, pairing });
    const { id } = await store.add({ path: join(home, 'Projects', 'app'), access: 'read_write', agents: 'staff' });
    const told: FolderChange[] = [];
    const saved = (change: FolderChange) => { told.push(change); };
    await store.update({ id, access: 'read', agents: 'staff_and_personal' }, { saved });
    await store.update({ id, agents: 'staff' }, { saved });
    await store.update({ id, access: 'read_write', max_data_level: 'internal' }, { saved });
    expect(told.map(change => [change.narrower, change.read_only, change.staff_only, change.revoked]))
      .toEqual([[true, true, false, false], [true, false, true, false], [false, false, false, false]]);
  });

  it('a damaged list authorizes nothing and is not overwritten', async () => {
    const root = join(other, 'e');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'folders.json'), '{"version":1,"folders":[{"path":"/"}]}');
    const store = folderStore({ root, home, pairing });
    await expect(store.load()).rejects.toThrow();
    await expect(store.add({ path: join(home, 'Projects', 'app') })).rejects.toThrow();
    expect(await readFile(join(root, 'folders.json'), 'utf8')).toBe('{"version":1,"folders":[{"path":"/"}]}');
  });

  it('shows a folder that is gone as missing', async () => {
    const store = folderStore({ root: join(other, 'f'), home, pairing });
    await mkdir(join(home, 'Projects', 'temp'));
    await store.add({ path: join(home, 'Projects', 'temp') });
    await rm(join(home, 'Projects', 'temp'), { recursive: true });
    expect((await store.list())[0]?.status).toBe('missing');
  });
});

describe('folderFor and writableFolders', () => {
  const entry = (path: string, extra: Record<string, unknown> = {}) => ({
    id: 'fld_' + path.length.toString().padStart(4, '0'), path, name: 'x', access: 'read' as const, max_data_level: 'public' as const,
    agents: 'staff' as const, last_used: null, created_at: '2026-12-11T02:00:00.000Z', ...extra,
  });

  it('the most specific folder wins; paths outside, through .. or a symlink out are not covered', async () => {
    const projects = entry(join(home, 'Projects'), { access: 'read_write', agents: 'staff_and_personal' });
    const app = entry(join(home, 'Projects', 'app'), { agents: 'staff_and_personal' });
    const folders = [projects, app];
    expect(await folderFor(folders, join(home, 'Projects', 'app', 'src', 'new-file.ts'), 'staff')).toBe(app);
    expect(await folderFor(folders, join(home, 'Projects', 'readme.txt'), 'personal')).toBe(projects);
    expect(await folderFor(folders, join(home, 'Projects', '..', '.ssh', 'id_ed25519'), 'staff')).toBeNull();
    expect(await folderFor(folders, join(home, 'Projects', 'keys', 'id_ed25519'), 'staff')).toBeNull();
    expect(await folderFor(folders, join(home, 'Projects', 'keys', 'new-key'), 'staff')).toBeNull();
    expect(await folderFor(folders, join(home, 'Library'), 'staff')).toBeNull();
  });

  it('a 幕僚-only folder does not serve the personal agent', async () => {
    const notes = entry(join(home, 'Projects', 'notes'));
    expect(await folderFor([notes], join(home, 'Projects', 'notes', 'a.md'), 'staff')).toBe(notes);
    expect(await folderFor([notes], join(home, 'Projects', 'notes', 'a.md'), 'personal')).toBeNull();
  });

  it('a folder replaced by a symlink after it was authorized covers nothing', async () => {
    const moved = join(home, 'Projects', 'moved');
    await symlink(join(home, '.ssh'), moved);
    expect(await folderFor([entry(moved)], join(moved, 'id_ed25519'), 'staff')).toBeNull();
    expect(await writableFolders([entry(moved, { access: 'read_write' })], 'staff')).toEqual([]);
  });

  it('the closest folder decides even when this agent may not use it (never the wider one around it)', async () => {
    const projects = entry(join(home, 'Projects'), { access: 'read_write', agents: 'staff_and_personal' });
    const staffOnly = entry(join(home, 'Projects', 'app'));
    const folders = [projects, staffOnly];
    expect(await folderFor(folders, join(home, 'Projects', 'app', 'src', 'a.ts'), 'personal')).toBeNull();
    expect(await folderFor(folders, join(home, 'Projects', 'app', 'src', 'a.ts'), 'staff')).toBe(staffOnly);
    expect(await folderFor(folders, join(home, 'Projects', 'readme.txt'), 'personal')).toBe(projects);
  });

  it('closedInsideWritable: read-only and 幕僚-only folders inside a writable one, for the sandbox', async () => {
    const projects = entry(join(home, 'Projects'), { access: 'read_write', agents: 'staff_and_personal' });
    const folders = [
      projects,
      entry(join(home, 'Projects', 'app'), { access: 'read_write' }), // 幕僚 only
      entry(join(home, 'Projects', 'notes'), { agents: 'staff_and_personal' }), // read only
      entry(join(home, 'Library'), { access: 'read' }), // not inside a writable one
    ];
    expect(await closedInsideWritable(folders, 'personal')).toEqual([join(home, 'Projects', 'app'), join(home, 'Projects', 'notes')]);
    expect(await closedInsideWritable(folders, 'staff')).toEqual([join(home, 'Projects', 'notes')]);
    expect(await closedInsideWritable(folders.slice(1), 'personal')).toEqual([]);
  });

  it('realPathOf: missing parts are added back by name; a dangling symlink or a loop throws', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-real-')));
    await mkdir(join(base, 'in'));
    expect(await realPathOf(join(base, 'in', 'new', 'a.md'))).toBe(join(base, 'in', 'new', 'a.md'));
    await symlink(join(base, 'out', 'x.txt'), join(base, 'in', 'dangling'));
    await symlink(join(base, 'in', 'loop'), join(base, 'in', 'loop'));
    await expect(realPathOf(join(base, 'in', 'dangling'))).rejects.toThrow();
    await expect(realPathOf(join(base, 'in', 'dangling', 'deeper.md'))).rejects.toThrow();
    await expect(realPathOf(join(base, 'in', 'loop'))).rejects.toThrow();
    const folder = entry(join(base, 'in'), { access: 'read_write', agents: 'staff_and_personal' });
    expect(await folderFor([folder], join(base, 'in', 'dangling'), 'staff')).toBeNull();
    await rm(base, { recursive: true, force: true });
  });

  it('realPathOf: `..` after a symlink leaves the link\'s target, as the system reads it (never as text)', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-dotdot-')));
    await mkdir(join(base, 'in', 'sub'), { recursive: true });
    await mkdir(join(base, 'out', 'deep'), { recursive: true });
    await symlink(join(base, 'out', 'deep'), join(base, 'in', 'link'));
    // join() would read `..` as text, so these paths are spelled out.
    expect(await realPathOf(join(base, 'in', 'link') + '/../x.md')).toBe(join(base, 'out', 'x.md'));
    expect(await realPathOf(join(base, 'in', 'sub') + '/../x.md')).toBe(join(base, 'in', 'x.md'));
    await expect(realPathOf(join(base, 'in', 'missing') + '/../x.md')).rejects.toThrow();
    await expect(realPathOf('in/x.md')).rejects.toThrow(); // relative: the caller gives the folder it is read from
    const folder = entry(join(base, 'in'), { access: 'read_write', agents: 'staff_and_personal' });
    expect(await folderFor([folder], join(base, 'in', 'link') + '/../x.md', 'staff')).toBeNull();
    expect(await folderFor([folder], join(base, 'in', 'sub') + '/../x.md', 'staff')).toBe(folder);
    await rm(base, { recursive: true, force: true });
  });

  it('writableFolders: read-write ones this agent may use', async () => {
    const folders = [
      entry(join(home, 'Projects', 'app'), { access: 'read_write' }),
      entry(join(home, 'Projects', 'notes'), { access: 'read_write', agents: 'staff_and_personal' }),
      entry(join(home, 'Projects'), { access: 'read' }),
      entry(join(home, 'gone'), { access: 'read_write', agents: 'staff_and_personal' }),
    ];
    expect(await writableFolders(folders, 'staff')).toEqual([join(home, 'Projects', 'app'), join(home, 'Projects', 'notes')]);
    expect(await writableFolders(folders, 'personal')).toEqual([join(home, 'Projects', 'notes')]);
  });

  it("writableFolders: none that is git's own data, also when it was authorized before", async () => {
    await gitFolders();
    const folders = ['x.git', 'x.git/hooks', 'x.git/main', 'app'].map(path => entry(join(home, 'Repos', path), { access: 'read_write' }));
    expect(await writableFolders(folders, 'staff')).toEqual([join(home, 'Repos', 'x.git/main'), join(home, 'Repos', 'app')]);
  });

  it("closedInsideWritable: git's own data inside a writable folder", async () => {
    await gitFolders();
    const folders = ['.', 'x.git/hooks', 'x.git/main'].map(path => entry(join(home, 'Repos', path), { access: 'read_write' }));
    expect(await closedInsideWritable(folders, 'staff')).toEqual([join(home, 'Repos', 'x.git/hooks')]);
  });
});

describe('old versions (README decision 5)', () => {
  it('keeps the old file before a change, skips a new file, refuses outside the folder, prunes after 7 days', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-versions-')));
    const folder = { id: 'fld_v', path: join(base, '專案') };
    const versions = join(base, 'versions');
    await mkdir(join(folder.path, 'sub'), { recursive: true });
    await writeFile(join(folder.path, 'sub', 'a.md'), '舊');
    const copy = await keepOldVersion(versions, folder, join(folder.path, 'sub', 'a.md'), new Date('2026-12-01T00:00:00Z'));
    expect(copy && await readFile(copy, 'utf8')).toBe('舊');
    expect(copy?.endsWith(join('sub', 'a.md'))).toBe(true);
    expect(await keepOldVersion(versions, folder, join(folder.path, 'new.md'))).toBeNull();
    await writeFile(join(base, 'outside.md'), 'x');
    await expect(keepOldVersion(versions, folder, join(base, 'outside.md'))).rejects.toThrow();
    const stamp = (await readdir(join(versions, 'fld_v')))[0] ?? '';
    const old = new Date(Date.now() - 8 * 86_400_000);
    await utimes(join(versions, 'fld_v', stamp), old, old);
    await keepOldVersion(versions, folder, join(folder.path, 'sub', 'a.md'));
    await pruneVersions(versions);
    expect(await readdir(join(versions, 'fld_v'))).toHaveLength(1);
    await rm(base, { recursive: true, force: true });
  });
});

describe('old versions are only in real folders', () => {
  const old = new Date(Date.now() - 8 * 86_400_000);
  let base = '';
  let versions = '';
  let elsewhere = '';
  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'bridge-real-folders-')));
    versions = join(base, 'data', 'scopes', 'key', 'versions');
    await mkdir(dirname(versions), { recursive: true });
    elsewhere = join(base, 'elsewhere');
    await mkdir(join(base, 'app'));
    await writeFile(join(base, 'app', 'a.md'), 'now');
    // Where the links lead: a file, a folder with one in it, and all of it older than 7 days.
    await mkdir(join(elsewhere, 'fld_a', 'notes'), { recursive: true });
    for (const path of ['fld_a/notes/b.md', 'fld_a/a.md', 'a.md']) await writeFile(join(elsewhere, path), path);
    for (const path of await readdir(elsewhere, { recursive: true })) await utimes(join(elsewhere, path), old, old);
    await utimes(elsewhere, old, old);
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  const app = () => ({ id: 'fld_a', path: join(base, 'app') });
  /** An old version from 8 days ago of the folder `id`. */
  async function oldVersion(id: string) {
    await mkdir(join(versions, id, 'before'), { recursive: true });
    await writeFile(join(versions, id, 'before', 'a.md'), 'before');
    await utimes(join(versions, id, 'before'), old, old);
  }
  async function expectAllElsewhere() {
    expect((await readdir(elsewhere, { recursive: true })).sort()).toEqual(['a.md', 'fld_a', 'fld_a/a.md', 'fld_a/notes', 'fld_a/notes/b.md']);
    for (const path of ['fld_a/notes/b.md', 'fld_a/a.md', 'a.md']) expect(await readFile(join(elsewhere, path), 'utf8')).toBe(path);
  }

  it('cleans up nothing when the folder of all versions is not a real one', async () => {
    await symlink(elsewhere, versions);
    await pruneVersions(versions);
    await expectAllElsewhere();
    expect((await lstat(versions)).isSymbolicLink()).toBe(true);
  });

  it('cleans up the real folders and passes over the others', async () => {
    await oldVersion('fld_b');
    await symlink(join(elsewhere, 'fld_a'), join(versions, 'fld_a'));
    await pruneVersions(versions);
    await expectAllElsewhere();
    expect((await lstat(join(versions, 'fld_a'))).isSymbolicLink()).toBe(true);
    expect(await readdir(join(versions, 'fld_b'))).toEqual([]);
  });

  it('goes by the age of what is there itself, and deletes nothing else', async () => {
    await oldVersion('fld_a');
    for (const name of ['new', 'old']) await symlink(join(elsewhere, 'fld_a'), join(versions, 'fld_a', name));
    await lutimes(join(versions, 'fld_a', 'old'), old, old);
    await pruneVersions(versions);
    await expectAllElsewhere();
    expect(await readdir(join(versions, 'fld_a'))).toEqual(['new']);
  });

  it('refuses to keep a version when the folder of all versions is not a real one', async () => {
    await symlink(elsewhere, versions);
    await expect(keepOldVersion(versions, app(), join(base, 'app', 'a.md'))).rejects.toThrow('not a real folder');
    await expectAllElsewhere();
  });

  it('refuses to keep a version when the folder for its versions is not a real one', async () => {
    await mkdir(versions);
    await symlink(join(elsewhere, 'fld_a'), join(versions, 'fld_a'));
    await expect(keepOldVersion(versions, app(), join(base, 'app', 'a.md'))).rejects.toThrow('not a real folder');
    await expectAllElsewhere();
  });

  const cases = [['one', 'data/scopes'], ['two', 'data/scopes/key']] as const;
  /** Puts a link in place of a folder in `base` that has an old version in it, and gives the place of that version now. */
  async function linkInPlaceOf(path: string) {
    await oldVersion('fld_a');
    await rename(join(base, path), join(base, 'away'));
    await symlink(join(base, 'away'), join(base, path));
    return join(base, 'away', relative(join(base, path), versions), 'fld_a');
  }

  it.each(cases)('not in real folders, case %s: nothing is cleaned up', async (_, path) => {
    const kept = await linkInPlaceOf(path);
    await pruneVersions(versions);
    expect(await readdir(kept, { recursive: true })).toEqual(['before', 'before/a.md']);
  });

  it.each(cases)('not in real folders, case %s: no version is kept', async (_, path) => {
    const kept = await linkInPlaceOf(path);
    await expect(keepOldVersion(versions, app(), join(base, 'app', 'a.md'))).rejects.toThrow('not a real folder');
    expect(await readdir(kept, { recursive: true })).toEqual(['before', 'before/a.md']);
  });

  it('a link that may be there is fine: old versions are kept and cleaned up', async () => {
    const kept = await linkInPlaceOf('data');
    const copy = await keepOldVersion(versions, app(), join(base, 'app', 'a.md')).catch(() => null);
    expect(copy && await readFile(copy, 'utf8')).toBe('now');
    await pruneVersions(versions);
    expect(await readdir(kept)).toHaveLength(1);
    expect(copy && await readFile(copy, 'utf8')).toBe('now');
  });
});

describe('folder_log (design 1-4, 1-5)', () => {
  it('appends owner-only lines, reads newest first per folder, skips damaged lines, keeps the newest when long', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-log-')));
    const log = folderLog(join(base, 'key'), 3);
    const line = (n: number, folder = 'fld_aaaa') => ({
      at: `2026-12-11T03:0${String(n)}:00.000Z`, folder_id: folder, agent_name: '幕僚', task_id: 'tsk_' + String(n),
      action: 'read' as const, file: `f${String(n)}.md`, warning: null, reason: null,
    });
    expect(await log.read()).toEqual({ items: [] });
    await log.append(line(1));
    await log.append(line(2, 'fld_bbbb'));
    expect((await stat(log.file)).mode & 0o777).toBe(0o600);
    await writeFile(log.file, (await readFile(log.file, 'utf8')) + '{not json\n');
    await log.append(line(3));
    expect((await log.read()).items.map(each => each.file)).toEqual(['f3.md', 'f2.md', 'f1.md']);
    expect((await log.read({ folder_id: 'fld_aaaa', limit: 1 })).items.map(each => each.file)).toEqual(['f3.md']);
    await expect(log.read({ limit: 0 })).rejects.toBeInstanceOf(FolderFailure);
    await expect(log.append({ ...line(4), action: 'peek' } as never)).rejects.toThrow();
    const small = folderLog(join(base, 'small'), 2);
    for (let n = 1; n <= 4; n++) {
      await small.append({ ...line(n), file: 'x'.repeat(900) + String(n) });
    }
    expect((await small.read()).items.map(each => each.file.slice(-1))).toEqual(['4', '3']);
    await rm(base, { recursive: true, force: true });
  });
});
