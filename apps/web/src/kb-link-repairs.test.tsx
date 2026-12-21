import { kbApiPaths } from '@brain-ripple/contracts/kb';
import type { KbLinkRepairDoc, KbLinkRepairList, KbLinkRepairSource } from '@brain-ripple/contracts/kb';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { actThenRead, confirmedText, httpLinkRepairsApi, LinkRepairsView, queuedText, retriedText } from './kb-link-repairs.tsx';

const nothing = () => undefined;
const doc = (change: Partial<KbLinkRepairDoc> = {}): KbLinkRepairDoc => ({ id: 'kbd_1', path: '業務/週報.md', title: '週報',
  archived: false, can_retry: true, rev: 4, seen_at: '2026-12-22T01:00:00.123Z', link_failed: false, index_failed: false, repairs: [], ...change });
const target = { id: 'kbd_2', path: '公告/新名.md', title: '新名' };
const listOf = (...items: Partial<KbLinkRepairSource>[]): KbLinkRepairList =>
  ({ items: items.map(item => ({ source_id: 'kbs_1', outdated: false, docs: [], ...item })) });
const render = (list: KbLinkRepairList, note = '', error = '') => renderToStaticMarkup(<LinkRepairsView list={list}
  sources={[{ id: 'kbs_1', name: '範例筆記' }]} note={note} error={error} busy={false} onAct={nothing} onOpen={nothing} />);
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(match => match[1]);

afterEach(() => { vi.unstubAllGlobals(); });

test('with nothing to tell this person the page has no such part at all', () => {
  expect(render(listOf())).toBe('');
});

test('who may not know more is told only that some links were not updated', () => {
  const html = render(listOf({ outdated: true }));
  expect(html).toContain('有連結沒更新');
  expect(html).not.toMatch(/\d 份/);
  expect(html).not.toContain('kb-doc-row');
  expect(buttons(html)).toEqual([]);
});

test('the core reads its own number and, apart from it, the one of channels and projects it is not in', () => {
  const html = render(listOf({ counts: { link: { documents: 5, elsewhere: 2 }, index: { documents: 1, elsewhere: 0 } } }));
  expect(html).toContain('連結要處理的文件：3 份，另有 2 份在你沒加入的頻道或專案');
  expect(html).toContain('AI 引用不到的文件：1 份</p>');
});

test('each kind of repair says what a person can do, and one without a target gives no reason', () => {
  const html = render(listOf({ docs: [doc({ link_failed: true, index_failed: true, repairs: [{ status: 'retryable', target },
    { status: 'name_reused', target: { ...target, id: 'kbd_3' } }, { status: 'unconfirmed', target: { ...target, id: 'kbd_4' } },
    { status: 'manual', target: null }] })] }));
  expect(html).toContain('改名後：連結還是舊名，可以重試。');
  expect(html).toContain('改名後：舊名已經是另一份文件的名稱，需要人工修正。');
  expect(html).toContain('改名後：無法確認原本連的是哪個名稱，需要人工修正。');
  expect(html).toContain('<li>需要人工修正。</li>');
  expect(html).toContain('連結整理失敗');
  expect(html).toContain('AI 引用不到這份文件');
  expect(html).toContain('href="#/kb-doc/kbd_2"');
  expect(buttons(html)).toEqual(['重試連結', '內容沒錯，不用改', '重建搜尋資料']);
});

test('an archived document is listed with the way out and has no buttons', () => {
  const html = render(listOf({ docs: [doc({ archived: true, can_retry: false, link_failed: true })] }));
  expect(html).toContain('已封存，取消封存後才能重試。');
  expect(buttons(html)).toEqual([]);
});

test('that the text is right is not offered where trying again can still put it right', () => {
  expect(buttons(render(listOf({ docs: [doc({ repairs: [{ status: 'retryable', target }] })] })))).toEqual(['重試連結']);
  expect(buttons(render(listOf({ docs: [doc({ link_failed: true, seen_at: null })] })))).toEqual(['重試連結']);
  expect(buttons(render(listOf({ docs: [doc({ index_failed: true, seen_at: null })] })))).toEqual(['重建搜尋資料']);
});

/** Answers in turn, and remembers what was asked. */
function serving(...answers: [status: number, body: unknown][]) {
  const asked: [string, string, unknown][] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    asked.push([init.method ?? 'GET', path, typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined]);
    const [status, body] = answers.shift() ?? [500, {}];
    return Promise.resolve(Response.json(body, { status }));
  });
  return asked;
}

test('a confirmation sends back the version and the time of the row on the screen', async () => {
  const asked = serving([200, { confirmed: true }], [200, listOf()]);
  await expect(actThenRead(httpLinkRepairsApi, 'confirm', doc())).resolves
    .toEqual({ note: '「週報」：' + confirmedText, error: '', list: listOf() });
  expect(asked).toEqual([['POST', kbApiPaths.docLinksConfirm('kbd_1'), { rev: 4, seen_at: '2026-12-22T01:00:00.123Z' }],
    ['GET', kbApiPaths.linkRepairs, undefined]]);
});

test('a refusal is told in the words of the server', async () => {
  const words = '內容已變更，請重新看過再確認。';
  serving([409, { error: { code: 'CONFLICT', message: words, retryable: false } }], [200, listOf()]);
  await expect(actThenRead(httpLinkRepairsApi, 'confirm', doc())).resolves.toMatchObject({ note: '', error: '「週報」：' + words });
});

test('the list is read again after a refusal too, not worked out here', async () => {
  const next = listOf({ docs: [doc({ rev: 5 })] });
  const asked = serving([409, { error: { code: 'CONFLICT', message: '連結還在整理，請稍後再試。', retryable: false } }], [200, next]);
  await expect(actThenRead(httpLinkRepairsApi, 'links', doc())).resolves.toMatchObject({ list: next });
  expect(asked.map(([method, path]) => [method, path])).toEqual([['POST', kbApiPaths.docLinksRetry('kbd_1')], ['GET', kbApiPaths.linkRepairs]]);
});

test('only an answer that nothing is left says that the links are up to date', async () => {
  for (const status of ['done', 'behind', 'too_large', 'manual'] as const) {
    serving([200, { status, rev: 5, changed: status === 'done' }], [200, listOf()]);
    const { note } = await actThenRead(httpLinkRepairsApi, 'links', doc());
    expect(note).toBe('「週報」：' + retriedText[status]);
    expect(note.includes('都更新好了'), status).toBe(status === 'done');
  }
});

test('where a person has to look, the answer says what to do next and gives no reason', async () => {
  serving([200, { status: 'manual', rev: 4, changed: false }], [200, listOf()]);
  const { note } = await actThenRead(httpLinkRepairsApi, 'links', doc());
  expect(note).toBe('「週報」：還有連結需要人工修正。請打開文件改好內文，再按一次「重試連結」。');
});

test('an index that is back in the queue is not called done', async () => {
  serving([200, { queued: true }], [200, listOf()]);
  const { note } = await actThenRead(httpLinkRepairsApi, 'index', doc());
  expect(note).toBe('「週報」：' + queuedText);
  expect(note).toContain('已重新排入處理');
  expect(note).not.toMatch(/修好|完成|更新好/);
});

test('when the list cannot be read again, what was done is still told, with why the list is old', async () => {
  serving([200, { queued: true }], [404, {}]);
  const said = await actThenRead(httpLinkRepairsApi, 'index', doc());
  expect(said.note).toContain('已重新排入處理');
  expect(said.error).not.toBe('');
  expect(said.list).toBeUndefined();
});
