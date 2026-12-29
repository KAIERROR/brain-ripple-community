import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetCompany, noteOldFolders, readFolderLists } from '../src/folder-lists.ts';
import type { FolderNotes } from '../src/folder-notes.ts';
import { pairingMark } from '../src/folders.ts';
import { scopePaths } from '../src/local-scope.ts';

let scopes: string;
beforeEach(() => { scopes = mkdtempSync(join(tmpdir(), 'bridge-lists-')); });
afterEach(() => { rmSync(scopes, { recursive: true, force: true }); });

const mine = pairingMark('mine');
const folder = (id: string, access = 'read_write', agents = 'staff_and_personal') => ({
  id, path: '/Users/me/' + id, name: id, access, max_data_level: 'internal', agents, last_used: null, created_at: '2026-01-01T00:00:00.000Z',
});
const rowOf = (id: string) => ({ id, path: '/Users/me/' + id });
function put(company: string, content: object | string) {
  mkdirSync(join(scopes, company));
  writeFileSync(join(scopes, company, 'folders.json'), typeof content === 'string' ? content : JSON.stringify(content));
}
const read = () => {
  const lists = readFolderLists(scopes, mine);
  return { ...lists, current: lists.current.toSorted((a, b) => a.id.localeCompare(b.id)) };
};

describe('the folder lists of this Mac', () => {
  it('have what can be written for every company, also what only the staff agents get', () => {
    put('a', { version: 2, pairing: mine, folders: [folder('fld_aaaa'), folder('fld_read', 'read')] });
    put('b', { version: 2, pairing: mine, folders: [folder('fld_bbbb', 'read_write', 'staff')] });
    expect(read()).toEqual({ current: [rowOf('fld_aaaa'), rowOf('fld_bbbb')], old: [], unreadable: false });
  });

  it('tell a list of an earlier pairing from one of an earlier version', () => {
    put('a', { version: 2, pairing: pairingMark('before'), folders: [folder('fld_aaaa'), folder('fld_read', 'read')] });
    expect(read()).toEqual({ current: [], old: [{ ...rowOf('fld_aaaa'), eachRun: false }], unreadable: false });
    rmSync(join(scopes, 'a'), { recursive: true });
    put('b', { version: 1, folders: [folder('fld_bbbb')] });
    expect(read()).toEqual({ current: [], old: [{ ...rowOf('fld_bbbb'), eachRun: true }], unreadable: false });
  });

  it('are none when there is no company, or one without a list', () => {
    mkdirSync(join(scopes, 'a'));
    writeFileSync(join(scopes, '.DS_Store'), '');
    expect(read()).toEqual({ current: [], old: [], unreadable: false });
    expect(readFolderLists(join(scopes, 'none'), mine)).toEqual({ current: [], old: [], unreadable: false });
  });

  it('cannot all be read when one is damaged, is of a later version or is a link, and the others count', () => {
    writeFileSync(join(scopes, 'elsewhere'), JSON.stringify({ version: 2, pairing: mine, folders: [folder('fld_cccc')] }));
    const samples = { damaged: () => { put('a', '{"version":2'); }, later: () => { put('a', { version: 3, pairing: mine, folders: [] }); }, link: () => {
      mkdirSync(join(scopes, 'a'));
      symlinkSync(join(scopes, 'elsewhere'), join(scopes, 'a', 'folders.json'));
    } };
    put('b', { version: 2, pairing: mine, folders: [folder('fld_bbbb')] });
    for (const [name, make] of Object.entries(samples)) {
      make();
      expect(read(), name).toEqual({ current: [rowOf('fld_bbbb')], old: [], unreadable: true });
      rmSync(join(scopes, 'a'), { recursive: true });
    }
  });

  it('cannot be read when their folder cannot', () => {
    writeFileSync(join(scopes, 'file'), '');
    expect(readFolderLists(join(scopes, 'file'), mine).unreadable).toBe(true);
  });
});

describe('the lists of an earlier pairing', () => {
  let data: string;
  beforeEach(() => {
    data = scopes;
    scopes = join(data, 'scopes');
    mkdirSync(scopes);
  });
  afterEach(() => { scopes = data; });
  const before = pairingMark('before');
  const notes = () => readdirSync(join(data, 'folder-notes'))
    .map(name => JSON.parse(readFileSync(join(data, 'folder-notes', name), 'utf8')) as { folder_id: string; path: string; numbers: unknown })
    .map(({ folder_id, path, numbers }) => ({ folder_id, path, numbers }))
    .toSorted((a, b) => a.folder_id.localeCompare(b.folder_id));

  it('are written down for every company, and nobody looks at the folders', () => {
    // This one is there: what is at the path today may be another folder than the one that was given.
    const path = join(data, 'given');
    mkdirSync(path);
    put('a', { version: 2, pairing: before, folders: [{ ...folder('fld_aaaa'), path }, folder('fld_read', 'read')] });
    put('b', { version: 1, folders: [folder('fld_bbbb')] });
    put('c', { version: 2, pairing: mine, folders: [folder('fld_cccc')] });
    noteOldFolders(mine, { dataRoot: data });
    const expected = [{ folder_id: 'fld_aaaa', path, numbers: null }, { folder_id: 'fld_bbbb', path: rowOf('fld_bbbb').path, numbers: null }];
    expect(notes()).toEqual(expected);
    noteOldFolders(mine, { dataRoot: data });
    expect(notes()).toEqual(expected);
  });

  it('are each written down on their own, and none that fails stops the Bridge', () => {
    put('a', { version: 2, pairing: before, folders: [folder('fld_aaaa')] });
    put('b', { version: 1, folders: [folder('fld_bbbb')] });
    put('c', '{ damaged');
    const old = vi.fn<FolderNotes['old']>(rows => [...rows]);
    noteOldFolders(mine, { dataRoot: data }, { old });
    expect(old.mock.calls.toSorted(([[a]], [[b]]) => (a?.id ?? '').localeCompare(b?.id ?? '')))
      .toEqual([[[expect.objectContaining(rowOf('fld_aaaa'))], false], [[expect.objectContaining(rowOf('fld_bbbb'))], true]]);
  });

  it('are also those of a company that the person leaves: written down when possible, and gone in any case', async () => {
    const roots = { dataRoot: data, workRoot: join(data, 'work'), projectsRoot: join(data, 'projects') };
    const key = 'lk_' + '4'.repeat(32);
    const { root } = scopePaths({ key }, roots);
    const give = () => {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'folders.json'), JSON.stringify({ version: 2, pairing: mine, folders: [folder('fld_left')] }));
    };
    put('stays', { version: 2, pairing: mine, folders: [] });
    give();
    await forgetCompany(key, roots);
    expect(notes()).toEqual([{ folder_id: 'fld_left', path: rowOf('fld_left').path, numbers: null }]);
    expect([existsSync(root), existsSync(join(scopes, 'stays', 'folders.json'))]).toEqual([false, true]);
    rmSync(join(data, 'folder-notes'), { recursive: true });
    writeFileSync(join(data, 'folder-notes'), 'not a folder');
    give();
    await forgetCompany(key, roots);
    expect(existsSync(root)).toBe(false);
  });
});
