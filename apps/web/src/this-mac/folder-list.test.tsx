// 設定 ›「這台 Mac」›「授權資料夾」while a folder does not answer: its row is there and can be taken back.
import { desktopCommands } from '@brain-ripple/contracts/desktop';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { DesktopFailure, type DesktopApi } from './desktop-api.ts';
import { folderReader, type Folder, type FolderList } from './folder-list.ts';
import { FolderRows, noStatusText } from './folders.tsx';
import { createMockDesktop } from './mock-desktop.ts';

const folder = (name: string, status: Folder['status'] = 'not_read'): Folder => ({
  id: `fld_${name}`, name, path: `/Volumes/${name}`, access: 'read_write', max_data_level: 'public', agents: 'staff',
  synced_cloud: false, status, last_used: null, created_at: '2026-01-02T03:04:05.000Z',
});
const one = folder('one');
const two = folder('two');
const offline = new DesktopFailure('bridge_offline');

/** Keeps every question open until the test answers it. */
function askedDesktop() {
  const asked: { command: string; answer: (items: Folder[]) => Promise<void>; fail: () => Promise<void> }[] = [];
  const settled = async (settle: () => void) => { settle(); await new Promise(resolve => { setTimeout(resolve, 0); }); };
  const call = (command: string) => new Promise((resolve, reject) => {
    asked.push({ command, answer: items => settled(() => { resolve({ items }); }), fail: () => settled(() => { reject(offline); }) });
  });
  const shown: FolderList[] = [];
  const reader = folderReader({ call } as unknown as DesktopApi, list => { shown.push(list); });
  /** The nth time that the command was asked. */
  const of = (command: 'folders_saved' | 'folders_list', nth = 0) => {
    const found = asked.filter(each => each.command === command)[nth];
    if (!found) throw new Error(`${command} was not asked ${String(nth + 1)} times`);
    return found;
  };
  return { reader, shown, of };
}

test('the rows are there while no folder has answered, and get their statuses when all did', async () => {
  const { reader, shown, of } = askedDesktop();
  reader.read();
  await of('folders_saved').answer([one, two]);
  expect(shown).toEqual([{ folders: [one, two] }]);
  await of('folders_list').answer([folder('one', 'ok'), folder('two', 'unreadable')]);
  expect(shown.at(-1)).toEqual({ folders: [folder('one', 'ok'), folder('two', 'unreadable')] });
});

test('statuses that are here first are not replaced by the rows without one', async () => {
  const { reader, shown, of } = askedDesktop();
  reader.read();
  await of('folders_list').answer([folder('one', 'ok')]);
  await of('folders_saved').answer([one]);
  expect(shown).toEqual([{ folders: [folder('one', 'ok')] }]);
});

test('the statuses cannot be had: the rows stay and say so, whichever answer comes first', async () => {
  const unread = { folders: [folder('one', 'unreadable'), folder('two', 'unreadable')], noStatus: true };
  const rowsFirst = askedDesktop();
  rowsFirst.reader.read();
  await rowsFirst.of('folders_saved').answer([one, two]);
  await rowsFirst.of('folders_list').fail();
  expect(rowsFirst.shown.at(-1)).toEqual(unread);

  const failureFirst = askedDesktop();
  failureFirst.reader.read();
  await failureFirst.of('folders_list').fail();
  expect(failureFirst.shown).toEqual([]);
  await failureFirst.of('folders_saved').answer([one, two]);
  expect(failureFirst.shown).toEqual([unread]);
});

test('without a folder there is no status to miss', async () => {
  const { reader, shown, of } = askedDesktop();
  reader.read();
  await of('folders_list').fail();
  await of('folders_saved').answer([]);
  expect(shown).toEqual([{ folders: [], noStatus: false }]);
});

test('there is a problem to show only when neither answer came', async () => {
  const { reader, shown, of } = askedDesktop();
  reader.read();
  await of('folders_saved').fail();
  expect(shown).toEqual([]);
  await of('folders_list').fail();
  expect(shown).toEqual([{ problem: offline }]);
});

test('read again after a folder was taken back: the new rows come at once, and no earlier answer brings it back', async () => {
  const { reader, shown, of } = askedDesktop();
  reader.read();
  await of('folders_saved').answer([one, two]);
  reader.read();
  await of('folders_saved', 1).answer([two]);
  expect(shown.at(-1)).toEqual({ folders: [two] });
  await of('folders_list').answer([folder('one', 'ok'), folder('two', 'ok')]);
  expect(shown.at(-1)).toEqual({ folders: [two] });
});

test('a late answer with the rows of before is not shown either, nor a late failure', async () => {
  const { reader, shown, of } = askedDesktop();
  reader.read();
  reader.read();
  await of('folders_saved', 1).answer([two]);
  await of('folders_saved').answer([one, two]);
  await of('folders_list').fail();
  expect(shown).toEqual([{ folders: [two] }]);
});

test('nothing is shown any more after the page has gone', async () => {
  const { reader, shown, of } = askedDesktop();
  reader.read();
  reader.stop();
  await of('folders_saved').answer([one]);
  await of('folders_list').answer([one]);
  expect(shown).toEqual([]);
});

test('each folder says what is known of it and can be taken back, also without a status', () => {
  const names = ['still', 'never', 'fine'] as const;
  const page = renderToStaticMarkup(<FolderRows onLog={() => undefined} onRevoke={() => undefined}
    folders={[folder(names[0], 'not_read'), folder(names[1], 'unreadable'), folder(names[2], 'ok')]} />);
  const rows = page.split('<li>').slice(1);
  expect(rows).toHaveLength(3);
  for (const [at, name] of names.entries()) {
    expect(rows[at]).toContain(`<strong>${name}</strong>`);
    expect(rows[at]).toContain('<button type="button" class="danger">撤銷</button>');
  }
  expect(rows[0]).toContain('<small class="muted">還沒讀到狀態</small>');
  expect(rows[1]).toContain('<small class="error">讀不到狀態</small>');
  expect(rows[2]).not.toContain('狀態');
  expect(noStatusText).toBe('現在讀不到資料夾的狀態，不知道還有沒有工作在用。清單上的資料夾照樣可以撤銷。');
});

test('the FAKE desktop gives the same folders at once, without a status', async () => {
  const desktop = createMockDesktop();
  const { items } = await desktop.call('folders_list', {});
  expect(items.length).toBeGreaterThan(0);
  const saved = desktopCommands.folders_saved.output.parse(await desktop.call('folders_saved', {}));
  expect(saved.items).toEqual(items.map(each => ({ ...each, status: 'not_read' })));
});
