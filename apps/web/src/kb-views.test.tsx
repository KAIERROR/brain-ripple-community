import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { parseRoute, routeHash } from './route.ts';
import type { LinkTarget } from './kb-views.tsx';
import { KnowledgePage, Markdown, SearchResults } from './kb-views.tsx';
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
  expect(html).toContain(`查不到來源的題目，會匿名給${defaultTierLabels.core}看 7 天，30 天後刪除。`);
});
