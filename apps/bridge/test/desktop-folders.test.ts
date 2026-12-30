import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopError } from '@brain-ripple/contracts/desktop';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { folderCommand, type FolderCommandDeps } from '../src/desktop-folders.ts';
import { FolderUse } from '../src/folder-use.ts';
import { folderLog, folderStore, pairingMark } from '../src/folders.ts';

const pairing = pairingMark('fake_pairing_token');
let home = '';
let deps: FolderCommandDeps;
beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'bridge-s5d02-cmd-')));
  for (const folder of ['Projects/app', 'Projects/notes', '.ssh', 'Library/Mobile Documents/com~apple~CloudDocs/報告']) {
    await mkdir(join(home, folder), { recursive: true });
  }
  await writeFile(join(home, 'Projects', 'readme.txt'), 'hello');
  const root = join(home, '.brain-ripple', 'scopes', 'k1');
  deps = {
    store: folderStore({ root, home, pairing, now: () => new Date('2026-12-11T03:00:00+08:00') }),
    log: folderLog(root),
    places: { home },
  };
});
afterAll(async () => { await rm(home, { recursive: true, force: true }); });

describe('folderCommand', () => {
  it('checks a picked folder with the same rules as add, and says when it is already on the list', async () => {
    const notes = join(home, 'Projects', 'notes');
    expect(await folderCommand('folder_check', { path: notes }, deps))
      .toEqual({ ok: true, output: { picked: { path: notes, synced_cloud: false, refusal: null } } });
    expect(await folderCommand('folder_check', { path: home }, deps))
      .toMatchObject({ ok: true, output: { picked: { refusal: 'home' } } });
    expect(await folderCommand('folder_check', { path: join(home, '.ssh') }, deps))
      .toMatchObject({ ok: true, output: { picked: { refusal: 'credentials' } } });
    expect(await folderCommand('folder_check', { path: join(home, 'Projects', 'readme.txt') }, deps))
      .toMatchObject({ ok: true, output: { picked: { refusal: 'not_folder' } } });
    expect(await folderCommand('folder_check', { path: join(home, 'Library/Mobile Documents/com~apple~CloudDocs/報告') }, deps))
      .toMatchObject({ ok: true, output: { picked: { synced_cloud: true, refusal: null } } });

    const added = await folderCommand('folder_add', { path: notes }, deps);
    expect(added).toMatchObject({ ok: true, output: { path: notes, access: 'read', max_data_level: 'public', agents: 'staff' } });
    expect(await folderCommand('folder_check', { path: notes }, deps))
      .toMatchObject({ ok: true, output: { picked: { refusal: 'already_added' } } });
    expect(await folderCommand('folders_list', {}, deps)).toMatchObject({ ok: true, output: { items: [{ path: notes }] } });
  });

  it('folder_add checks again: a folder swapped for a link after folder_check passed is refused', async () => {
    const picked = join(home, 'Projects', 'swapped');
    await mkdir(picked);
    expect(await folderCommand('folder_check', { path: picked }, deps))
      .toMatchObject({ ok: true, output: { picked: { refusal: null } } });
    await rm(picked, { recursive: true });
    await symlink(join(home, '.ssh'), picked);
    expect(await folderCommand('folder_add', { path: picked }, deps)).toEqual({ ok: false, error: 'refused' });
    const paths = (await deps.store.load()).map(folder => folder.path);
    expect(paths).not.toContain(join(home, '.ssh'));
    expect(paths).not.toContain(picked);
    await rm(picked);
  });

  it('answers refusals and bad input with contract codes only', async () => {
    const codes = [
      await folderCommand('folder_add', { path: home }, deps),
      await folderCommand('folder_add', { path: join(home, 'Projects', 'app'), access: 'everything' }, deps),
      await folderCommand('folder_add', { path: join(home, 'Projects', 'app'), extra: 1 }, deps),
      await folderCommand('folder_update', { id: 'fld_nothinghere', access: 'read' }, deps),
      await folderCommand('folder_revoke', { id: 'fld_nothinghere', all: true }, deps),
      await folderCommand('folder_log', { limit: 0 }, deps),
      await folderCommand('folder_delete_everything', {}, deps),
    ];
    expect(codes).toEqual([
      { ok: false, error: 'refused' }, { ok: false, error: 'invalid' }, { ok: false, error: 'invalid' },
      { ok: false, error: 'not_found' }, { ok: false, error: 'invalid' }, { ok: false, error: 'invalid' }, { ok: false, error: 'invalid' },
    ]);
    for (const each of codes) if (!each.ok) expect(desktopError.options).toContain(each.error);
  });

  it('revoking a folder a task uses needs confirm, and names the tasks to stop', async () => {
    const app = join(home, 'Projects', 'app');
    const added = await folderCommand('folder_add', { path: app, access: 'read_write' }, deps);
    if (!added.ok) throw new Error('add failed');
    const id = (added.output as { id: string }).id;
    const use: FolderUse = new FolderUse({ stopTasks: () => { task.run?.returned(); } });
    const task = await use.start({ taskId: 'tsk_running', agent: 'staff', key: 'k1' }, deps.store.load);
    const inUse = { ...deps, use, key: 'k1' };
    expect(await folderCommand('folder_revoke', { id }, inUse)).toEqual({ ok: false, error: 'in_use' });
    expect(await folderCommand('folder_revoke', { id, confirm: true }, inUse))
      .toEqual({ ok: true, output: { revoked: 1, stopped_task_ids: ['tsk_running'] } });
    expect((await folderCommand('folders_list', {}, deps) as { output: { items: { path: string }[] } }).output.items.map(each => each.path))
      .not.toContain(app);
  });

  it('reads the log newest first, file names only', async () => {
    const list = await folderCommand('folders_list', {}, deps) as { output: { items: { id: string }[] } };
    const folderId = list.output.items[0]?.id ?? '';
    expect(folderId).not.toBe('');
    for (const [file, at] of [['a.md', '2026-12-11T03:01:00+08:00'], ['b.md', '2026-12-11T03:02:00+08:00']] as const) {
      await deps.log.append({ at, folder_id: folderId, agent_name: '幕僚', task_id: 'tsk_1', action: 'read', file, warning: null, reason: null });
    }
    expect(await folderCommand('folder_log', { folder_id: folderId, limit: 1 }, deps))
      .toMatchObject({ ok: true, output: { items: [{ file: 'b.md', action: 'read' }] } });
  });

  it('a list file the Bridge cannot read answers no_permission', async () => {
    if (process.getuid?.() === 0) return; // root reads anything
    const root = join(home, '.brain-ripple', 'scopes', 'locked');
    const locked = { ...deps, store: folderStore({ root, home, pairing }) };
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'folders.json'), '{"version":1,"folders":[]}');
    await chmod(join(root, 'folders.json'), 0o000);
    try {
      expect(await folderCommand('folders_list', {}, locked)).toEqual({ ok: false, error: 'no_permission' });
    } finally {
      await chmod(join(root, 'folders.json'), 0o600);
    }
  });
});
