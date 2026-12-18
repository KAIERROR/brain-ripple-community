import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { kbTree } from '@brain-ripple/contracts/kb';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { awaitingSetupText, KbTreeView, SyncFindings } from './kb-views.tsx';

const doc = (id: string, space: string, level: 'public' | 'internal' | 'confidential' | 'secret') => ({
  id, source_id: 'kbs_main', space, path: space + '/' + id + '.md', title: '文件 ' + id, data_level: level, archived: false,
  commit: 'a'.repeat(40), updated_at: '2026-12-06T00:00:00Z',
});

test('a new folder says it waits for its setting and hides the 極機密 starting level; set folders show levels', () => {
  const tree = kbTree.parse({ items: [
    { source_id: 'kbs_main', space: '新專案', awaiting_setup: true, docs: [doc('kbd_new', '新專案', 'secret')] },
    { source_id: 'kbs_main', space: '內部', awaiting_setup: false, docs: [doc('kbd_set', '內部', 'secret')] },
    { source_id: 'kbs_main', space: '手冊', docs: [doc('kbd_old', '手冊', 'internal')] },
  ] });
  const html = renderToStaticMarkup(<KbTreeView tree={tree} onOpen={() => undefined} />);
  const section = (name: string) => html.slice(html.indexOf(`aria-label="空間：${name}"`)).split('</section>')[0] ?? '';
  expect(section('新專案')).toContain(awaitingSetupText());
  expect(section('新專案')).not.toContain('極機密');
  expect(section('內部')).toContain('極機密');
  expect(section('內部')).not.toContain(awaitingSetupText());
  expect(section('手冊')).not.toContain(awaitingSetupText());
});

test('the standing lists stay after a quiet sync; the last sync adds only how many new folders it saw', () => {
  expect(renderToStaticMarkup(<SyncFindings source={{}} />)).toBe('');
  // A sync with no changes: the run says nothing, the source's standing lists are still there.
  const html = renderToStaticMarkup(<SyncFindings source={{
    awaiting_setup_folders: ['新專案', ''],
    unresolved_shares: [{ doc_id: 'kbd_1', path: '內部/報價.md', names: ['王小明', 'Bob'] }],
  }} run={{ new_folders: [] }} />);
  expect(html).toContain(`2 個資料夾等${defaultTierLabels.core}設定：新專案、共用`);
  expect(html).toContain('1 份文件有分享名稱對不到（沒有分享給這些名稱）</summary>');
  expect(html).toContain('內部/報價.md：王小明、Bob');
  expect(html).not.toContain('最近一次同步');
  expect(html).not.toContain('只列前');
  // The last sync's count stays.
  expect(renderToStaticMarkup(<SyncFindings source={{}} run={{ new_folders: ['a', 'b'] }} />))
    .toContain('最近一次同步：發現 2 個新資料夾');
});

test('empty or missing lists are not shown', () => {
  expect(renderToStaticMarkup(<SyncFindings source={{ awaiting_setup_folders: [], unresolved_shares: [] }} run={{}} />)).toBe('');
  const onlyShares = renderToStaticMarkup(<SyncFindings source={{ unresolved_shares: [{ doc_id: 'kbd_1', path: 'a.md', names: ['x'] }] }} />);
  expect(onlyShares).not.toContain(`個資料夾等${defaultTierLabels.core}設定`);
});

test('a full list (200) says only the first 200 are listed', () => {
  const folders = Array.from({ length: 200 }, (_, index) => 'f' + String(index));
  const shares = folders.map((path, index) => ({ doc_id: 'kbd_' + String(index), path: path + '.md', names: ['x'] }));
  const html = renderToStaticMarkup(<SyncFindings source={{ awaiting_setup_folders: folders, unresolved_shares: shares }}
    run={{ new_folders: folders }} />);
  // The run keeps only the first 200 new folders (apps/api kb.ts), so 200 may mean more.
  expect(html).toContain('最近一次同步：發現 200 個新資料夾（只列前 200 筆，可能還有更多）');
  expect(html).toContain(`200 個資料夾等${defaultTierLabels.core}設定（只列前 200 筆，可能還有更多）：`);
  expect(html).toContain('200 份文件有分享名稱對不到（沒有分享給這些名稱）（只列前 200 筆，可能還有更多）');
  const short = renderToStaticMarkup(<SyncFindings source={{ awaiting_setup_folders: folders.slice(0, 199) }}
    run={{ new_folders: folders.slice(0, 199) }} />);
  expect(short).not.toContain('只列前');
});
