import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import type { DmMessage } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';

import { changesPreview, PromotionCardView } from './cards/promotion-card.tsx';
import type { PreviewState } from './cards/promotion-card.tsx';
import { waitsForMe } from './cards/use-promotions.ts';
import type { PromotionRequest } from './cards/use-promotions.ts';
import { needsMeCount, PromotionAsks } from './home.tsx';
import { createMockChat } from './mock-chat.ts';
import { httpPromotions, requestGoneMessage } from './promotions-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const nothing = () => { /* rendering only */ };
const now = Date.parse('2026-12-12T04:00:00.000Z');
const request: PromotionRequest = {
  id: 'prm_1', source_kind: 'dm', channel_id: null, dm_id: 'dm_1', message_count: 2, target_kind: 'work_item', title: 'FAKE 標題',
  space_id: null, requested_by: 'usr_bob', counterpart_id: 'usr_me', status: 'pending', expires_at: '2026-12-19T04:00:00.000Z',
  decided_at: null, result_object_id: null, created_at: '2026-12-12T04:00:00.000Z',
};
const message = (id: string, extra: Partial<DmMessage> = {}): DmMessage => ({
  id, dm_id: 'dm_1', body: 'FAKE 內文 ' + id, author_id: 'usr_bob', created_at: '2026-12-12T03:00:00.000Z', edited_at: null,
  deleted_at: null, deleted_by: null, files: [], files_expired: 0, refs: [], ...extra,
});
const ready = (messages = [message('dmm_1'), message('dmm_2')], note = ''): PreviewState => ({ kind: 'ready', preview: { note, messages } });
const name = (id: string) => id === 'usr_bob' ? 'Bob' : '我';
const card = (state: PreviewState, extra: { busy?: 'accept' | 'decline'; error?: string } = {}) => renderToStaticMarkup(
  <PromotionCardView request={request} state={state} busy={extra.busy} error={extra.error ?? ''} me="usr_me" name={name} now={now}
    tierName={tier => defaultTierLabels[tier]} onAnswer={nothing} onRetry={nothing} declineRef={createRef()} />);
const answers = (html: string) => [...html.matchAll(/<button type="button"( class="primary")?( disabled="")?>([^<]+)<\/button>/g)]
  .map(found => [found[3], found[2] !== undefined]);

test('the card says who will read the copy, that an Agent may, that deleting does not take it back, and the 7 days', () => {
  const html = card(ready([message('dmm_1'), message('dmm_2', { files: [{ id: 'att_1', name: 'a.txt', mime_type: 'text/plain', size: 1 }] })], 'FAKE 補充'));
  expect(html).toContain('Bob 想把這個私訊裡的 2 則訊息升級成工作項「FAKE 標題」。');
  expect(html).toContain(`同意後，這 2 則訊息會複製成一筆工作項，資料等級是「機密」，${defaultTierLabels.core}和${defaultTierLabels.inner}看得到，不只這個私訊裡的人。`);
  expect(html).toContain('之後 Agent 處理這筆工作項時，可能會讀到這段內容。');
  expect(html).toContain('刪除原本的私訊，不會刪掉已經複製出去的內容。');
  expect(html).toContain('7 天沒回應會自動作廢。');
  for (const shown of ['FAKE 內文 dmm_1', 'FAKE 內文 dmm_2', 'FAKE 補充', '有 1 個附檔，不會複製。']) expect(html).toContain(shown);
  expect(answers(html)).toEqual([['拒絕', false], ['同意', false]]);
});

test('同意 waits until the messages are on the screen; 拒絕 never does', () => {
  const loading = card({ kind: 'loading' });
  expect(loading).toContain('正在讀取會被複製的訊息…');
  expect(loading).toContain('skeleton-row');
  expect(answers(loading)).toEqual([['拒絕', false], ['同意', true]]);
  const failed = card({ kind: 'failed', text: requestGoneMessage });
  expect(failed).toContain('這筆申請已不存在或你看不到。');
  expect(answers(failed)).toEqual([['再試一次', false], ['拒絕', false], ['同意', true]]);
  for (const html of [loading, failed]) expect(html).not.toContain('FAKE 內文');
});

test('both buttons are locked while an answer is sent; a refusal shows on the card', () => {
  expect(answers(card(ready(), { busy: 'accept' }))).toEqual([['拒絕', true], ['送出中…', true]]);
  expect(answers(card(ready(), { busy: 'decline' }))).toEqual([['送出中…', true], ['同意', true]]);
  expect(card(ready(), { error: '操作太頻繁，請稍等幾秒。' })).toContain('<p class="error" role="alert">操作太頻繁，請稍等幾秒。</p>');
});

test('a message edited or deleted after the request, or missing, is said before 同意', () => {
  const note = '有訊息在申請後被編輯或刪除';
  expect(card(ready())).not.toContain(note);
  expect(card(ready([message('dmm_1'), message('dmm_2', { edited_at: '2026-12-12T03:30:00.000Z' })]))).not.toContain(note);
  expect(card(ready([message('dmm_1'), message('dmm_2', { edited_at: '2026-12-12T04:30:00.000Z' })]))).toContain(note);
  expect(card(ready([message('dmm_1')]))).toContain(note);
  const removed = card(ready([message('dmm_1'), message('dmm_2', { body: '', deleted_at: '2026-12-12T04:30:00.000Z', deleted_by: 'author' })]));
  expect(removed).toContain('這則訊息已被刪除');
  expect(removed).toContain(note);
});

test('an edit or a deletion of a message on the card reads it again; other messages and other DMs do not', () => {
  const removed = message('dmm_1', { body: '', deleted_at: '2026-12-12T05:00:00.000Z', deleted_by: 'author' });
  const shown = ['dmm_1', 'dmm_2'];
  expect(changesPreview({ type: 'dm_message.deleted', message: removed }, 'dm_1', shown)).toBe(true);
  expect(changesPreview({ type: 'dm_message.edited', message: message('dmm_2') }, 'dm_1', shown)).toBe(true);
  // While the messages are being read, the answer on its way may still hold the old text.
  expect(changesPreview({ type: 'dm_message.deleted', message: removed }, 'dm_1', undefined)).toBe(true);
  expect(changesPreview({ type: 'dm_message.edited', message: message('dmm_9') }, 'dm_1', shown)).toBe(false);
  expect(changesPreview({ type: 'dm_message.deleted', message: removed }, 'dm_2', shown)).toBe(false);
  expect(changesPreview({ type: 'dm_message.created', message: message('dmm_1') }, 'dm_1', shown)).toBe(false);
});

test('要你處理 lists who, how many and the link only: no title, no text, no 同意', () => {
  const list = (items: PromotionRequest[], failed = false) => renderToStaticMarkup(
    <PromotionAsks requests={{ items, failed, refresh: () => Promise.resolve() }} name={name} />);
  const html = list([request]);
  expect(html).toContain('Bob 想把私訊裡的 2 則訊息升級成工作項');
  expect(html).toContain('<a href="#/dm/dm_1">看內容再決定</a>');
  for (const hidden of ['FAKE', '<button', '同意']) expect(html).not.toContain(hidden);
  expect(list([])).toBe('');
  expect(list([], true)).toContain('讀不到私訊升級的申請。');
  expect(needsMeCount({ approvals: [] }, { cards: [], kept: [] }, { items: [request] })).toBe(1);
});

test('only a DM request that waits for me counts', () => {
  expect(waitsForMe(request, 'usr_me')).toBe(true);
  expect(waitsForMe(request, 'usr_bob')).toBe(false);
  expect(waitsForMe({ ...request, status: 'expired' }, 'usr_me')).toBe(false);
  expect(waitsForMe({ ...request, dm_id: null }, 'usr_me')).toBe(false);
});

test('the client reads the note, then only the chosen messages through the DM’s own route', async () => {
  const asked: string[] = [];
  const detail: { message_ids: string[] | null } = { message_ids: ['dmm_1', 'dmm_2'] };
  vi.stubGlobal('fetch', (path: string) => {
    asked.push(path);
    return Promise.resolve(Response.json(path.startsWith('/api/promotions/') ? { ...request, note: 'FAKE 補充', ...detail }
      : { items: [message('dmm_1'), message('dmm_2')], has_more: false }));
  });
  const preview = await httpPromotions.preview('prm_1', 'dm_1');
  expect([preview.note, ...preview.messages.map(item => item.id)]).toEqual(['FAKE 補充', 'dmm_1', 'dmm_2']);
  expect(asked).toEqual(['/api/promotions/prm_1', '/api/dms/dm_1/messages?ids=dmm_1%2Cdmm_2']);
  // Answered or expired meanwhile: no ids, and the DM is not read.
  asked.length = 0;
  detail.message_ids = null;
  await expect(httpPromotions.preview('prm_1', 'dm_1')).rejects.toThrow(requestGoneMessage);
  expect(asked).toEqual(['/api/promotions/prm_1']);
});

test('the fake data has one request for me, with its messages until it is answered', async () => {
  const { promotions } = createMockChat({ id: 'usr_me', name: '我' });
  if (!promotions) throw new Error('the mock has promotions');
  const [first] = await promotions.list({ role: 'to_me', status: 'pending' });
  if (!first?.dm_id) throw new Error('the mock has a request for me');
  expect((await promotions.preview(first.id, first.dm_id)).messages).toHaveLength(first.message_count);
  await promotions.decide(first.id, 'decline');
  await expect(promotions.preview(first.id, first.dm_id)).rejects.toThrow(requestGoneMessage);
});

test('the words that will be copied show as written: no link and no title in place of a token, also next to an Agent', () => {
  const written = '看 [[kb:kbd_a#一|週報]] 和 [[drive:1AbC|預算]]，網址 https://example.test/a，交給 ';
  const html = card(ready([message('dmm_1', { body: written + '@[研究助理](agt_a)' })]));
  expect(html).toContain(written);
  expect(html).not.toMatch(/<a[\s>]/);
});

test('a person and an Agent mentioned in the words that will be copied both show by name', () => {
  const html = card(ready([message('dmm_1', { body: '請 @[小明](usr_bob) 交給 @[研究助理](agt_a) 整理' })]));
  expect(html).toContain('請 <span class="mention" data-user="usr_bob">@小明</span> 交給 '
    + '<span class="mention agent" data-agent="agt_a">@研究助理</span> 整理');
  expect(html).not.toContain('](');
});

test('a name over 80 characters or an id over 64 is not a mention and stays as written', () => {
  const shown = (name: string, id: string) => card(ready([message('dmm_1', { body: `@[${name}](${id})` })]));
  const name = '名'.repeat(80);
  for (const kind of ['usr_', 'agt_']) {
    const id = kind + 'a'.repeat(64);
    expect(shown(name, id)).toContain(`>@${name}</span>`);
    expect(shown(name + '名', id)).toContain(`@[${name}名](${id})`);
    expect(shown(name, id + 'a')).toContain(`@[${name}](${id}a)`);
  }
});
