import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { kbTree } from '@brain-ripple/contracts/kb';

import { parseRoute, routeHash } from './route.ts';
import type { LinkTarget } from './kb-views.tsx';
import { KbTreeView, KnowledgePage, Markdown, SearchResults, SyncFindings } from './kb-views.tsx';
import type { KbApi } from './kb-api.ts';

const open = () => undefined;
const render = (body: string, links: [string, LinkTarget][] = [], anchors: [string, string][] = []) =>
  renderToStaticMarkup(<Markdown body={body} links={new Map(links)} anchors={new Map(anchors)} onOpen={open} />);

test('Markdown never renders HTML from the document', () => {
  const html = render('<img src=x onerror=alert(1)> **粗體** <script>alert(1)</script>');
  expect(html).not.toContain('<img');
  expect(html).not.toContain('<script');
  expect(html).toContain('&lt;img');
  expect(html).toContain('<strong>粗體</strong>');
});

test('readable vault links open the document; unreadable and missing ones look the same (broken)', () => {
  const html = render('見 [[內部/手冊#安裝]]、[[專案/路線圖|路線圖]] 和 [[不存在]]。', [
    ['內部/手冊#安裝', { docId: 'kbd_manual', anchor: '安裝' }],
    ['專案/路線圖', null],
  ]);
  expect(html).toContain('href="#/kb-doc/kbd_manual"');
  expect(html).toContain('>內部/手冊#安裝</a>');
  // The hidden 路線圖 and the missing note render identically: no id, no hint that one of them exists.
  expect(html).toContain('<span class="kb-link broken" title="無法開啟的連結">路線圖</span>');
  expect(html).toContain('<span class="kb-link broken" title="無法開啟的連結">不存在</span>');
  expect(html).not.toContain('kbd_roadmap');
});

test('only https external links are clickable; other schemes stay text', () => {
  const html = render('[官網](https://example.com) [壞的](javascript:alert(1)) [本機](file:///etc/passwd)');
  expect(html).toContain('href="https://example.com"');
  expect(html).not.toContain('href="javascript:');
  expect(html).toContain('[壞的](javascript:alert(1))');
  expect(html).not.toContain('href="file:');
});

test('headings get the server anchors; lists and code fences render', () => {
  const html = render('# 安裝\n\n- 一\n- 二\n\n```\nnpm i\n```', [], [['安裝', '安裝']]);
  expect(html).toContain('<h2 id="kb-安裝">安裝</h2>');
  expect(html).toContain('<ul><li>一</li><li>二</li></ul>');
  expect(html).toContain('<pre><code>npm i</code></pre>');
});

test('search shows the readable total only (D5)', () => {
  const html = renderToStaticMarkup(<SearchResults query="第二季" onOpen={open} result={{ total: 0, items: [] }} />);
  expect(html).toContain('「第二季」共 0 筆');
  expect(html).toContain('找不到相符的文件。');
});

test('a document the AI does not read is marked; the others are not', () => {
  const doc = { id: 'kbd_1', source_id: 'kbs_1', space: '內部', path: '內部/報價.md', title: '報價', data_level: 'internal' as const,
    archived: false, commit: 'a'.repeat(40), updated_at: '2026-12-01T00:00:00.000Z' };
  const list = (ai_excluded?: true) => renderToStaticMarkup(<SearchResults query="報價" onOpen={open} result={{ total: 1,
    items: [{ doc: { ...doc, ...(ai_excluded && { ai_excluded }) }, snippet: '', anchor: null }] }} />);
  expect(list(true)).toContain('<span class="kb-ai-excluded">AI 不讀</span>');
  expect(list()).not.toContain('AI 不讀');
});

test('knowledge routes round-trip, with a paragraph anchor', () => {
  expect(parseRoute('#/kb')).toEqual({ view: 'kb' });
  const route = { view: 'kb-doc', id: 'kbd_1', anchor: '第二季' } as const;
  expect(parseRoute(routeHash(route))).toEqual(route);
  expect(parseRoute('#/kb-doc/kbd_1')).toEqual({ view: 'kb-doc', id: 'kbd_1' });
});

test('the knowledge page tells every member what happens to a question without a source', () => {
  const html = renderToStaticMarkup(<KnowledgePage api={{} as KbApi} onOpen={open} />);
  expect(html).toContain('查不到來源的題目，會匿名給核心圈看 7 天，30 天後刪除。');
});

test('the sources page counts what is held; a personal space names levels only, and paths are listed where they came', () => {
  const html = renderToStaticMarkup(<SyncFindings source={{ held_folders: [
    { folder: '專案', personal: false, doc_count: 2, levels: [], paths: ['專案/報價.md'] },
    { folder: '保密案', personal: false, doc_count: 1, levels: [], paths: [] },
    { folder: '小明', personal: true, doc_count: 3, levels: [{ data_level: 'confidential', doc_count: 1 }, { data_level: 'secret', doc_count: 2 }], paths: [] },
  ] }} />);
  expect(html).toContain('6 份文件高於空間的等級上限，現在沒有人能讀</summary>');
  expect(html).toContain('專案：2 份<ul><li>專案/報價.md</li></ul>');
  expect(html).toContain('保密案：1 份</li>');
  expect(html).toContain('小明：機密 1 份、極機密 2 份</li>');
  expect(html).toContain('專案的等級調高之後，要再存一次這個資料夾的空間設定才會放行');
  expect(renderToStaticMarkup(<SyncFindings source={{ held_folders: [] }} />)).toBe('');
});

test('the owner of a personal space is told how many are held and their levels, also when nothing else is left to read', () => {
  const own_held = [{ data_level: 'secret' as const, doc_count: 2 }];
  const shown = (items: object[], held?: typeof own_held) => renderToStaticMarkup(
    <KbTreeView tree={kbTree.parse({ items, ...(held ? { own_held: held } : {}) })} onOpen={() => undefined} />);
  const items = [{ source_id: 'kbs_main', space: '小明', docs: [{
    id: 'kbd_low', source_id: 'kbs_main', space: '小明', path: '小明/筆記.md', title: '筆記', data_level: 'internal', archived: false,
    commit: 'a'.repeat(40), updated_at: '2026-12-06T00:00:00Z',
  }] }];
  for (const html of [shown(items, own_held), shown([], own_held)]) {
    expect(html).toContain('有 2 份文件高於這個空間的等級上限（極機密 2 份），現在沒有人能讀，包括你自己');
  }
  expect(shown(items)).not.toContain('kb-own-held');
});
