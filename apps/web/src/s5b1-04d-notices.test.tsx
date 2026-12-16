import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { notificationRules, storedNotificationKinds } from '@brain-ripple/contracts/notifications';
import type { NotificationKind, NotificationRecord, NotificationRule } from '@brain-ripple/contracts/notifications';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import { agentToken } from './agent-mentions.ts';
import { ApiFailure } from './api.ts';
import { httpAgentsApi } from './agents-api.ts';
import { createMockAgents } from './mock-agents.ts';
import { DigestView, noticeRoute, noticeSentence, NoticeView } from './notices.tsx';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** A kind newer than this page is not in the type, so `kind` is any string here. */
const ref = (kind: string, category: NotificationRecord['category'], objectType: NotificationRecord['object_type'], id = 'obj_secret_title'): NotificationRecord => ({
  id: 'ntf_1', kind: kind as NotificationKind, category, object_type: objectType, object_id: id, created_at: '2026-12-11T01:00:00.000Z',
});

test('a notice is a fixed sentence: never the object id, title or reason', () => {
  expect(noticeSentence(ref('dispatch.submitted', 'needs_person', 'dispatch_card'))).toBe('有一張派工卡要你驗收。');
  expect(noticeSentence(ref('dispatch.created', 'needs_person', 'dispatch_card'))).toBe('有一張派工卡要你回應。');
  expect(noticeSentence(ref('dispatch.done', 'done', 'dispatch_card'))).toBe('你參與的一張派工卡已完成。');
  // Stopped is category `done` too, but it is not finished.
  expect(noticeSentence(ref('dispatch.stopped', 'done', 'dispatch_card'))).toBe('你參與的一張派工卡已停止。');
  expect(noticeSentence(ref('task.stuck_twice', 'stuck_twice', 'task'))).toBe('有一件工作同一步卡住兩次了，請看一下。');
  expect(noticeSentence(ref('dispatch.redo_twice', 'stuck_twice', 'dispatch_card'))).toBe('有一件工作同一步卡住兩次了，請看一下。');
  expect(noticeSentence(ref('task.taken_over', 'done', 'task'))).toBe('你交辦的一件工作已由別人接手。');
  expect(noticeSentence(ref('mention.other_conversation', 'needs_person', 'message'))).toBe('有人在另一個對話提到你。');
  // One event, two readers: the new executor must answer, the previous one only learns of it.
  expect(noticeSentence(ref('dispatch.transfer_approved', 'needs_person', 'dispatch_card'))).toBe('有一張派工卡轉交給你，要你回應。');
  expect(noticeSentence(ref('dispatch.transfer_approved', 'info', 'dispatch_card'))).toBe('你參與的一張派工卡轉交給別人了。');
  // A kind newer than this page.
  expect(noticeSentence(ref('dispatch.new_kind', 'needs_person', 'dispatch_card'))).toBe('有一件事要你處理。');
  expect(noticeSentence(ref('dispatch.new_kind', 'info', 'dispatch_card'))).toBe('有一項新動態。');
  const html = renderToStaticMarkup(<NoticeView notice={ref('dispatch.submitted', 'needs_person', 'dispatch_card')} onOpen={vi.fn()} />);
  expect(html).not.toContain('obj_secret_title');
  expect(html).toContain('需要你決定');
  expect(html).toContain('打開');
});

test('「打開」 goes to the object\'s own page, which checks permission again', () => {
  expect(noticeRoute(ref('dispatch.created', 'needs_person', 'dispatch_card'))).toEqual({ view: 'home' });
  expect(noticeRoute(ref('x', 'needs_person', 'decision', 'dec_1'))).toEqual({ view: 'decision', id: 'dec_1' });
  // Never the 幕僚 conversation: the notice is in it, so the button would do nothing.
  expect(noticeRoute(ref('task.stuck_twice', 'stuck_twice', 'task'))).toEqual({ view: 'home' });
  expect(noticeRoute(ref('x', 'needs_person', 'level_raise'))).toEqual({ view: 'home' });
  expect(noticeRoute(ref('mention.other_conversation', 'needs_person', 'message'))).toBeNull();
  // Nothing to open: the sentence stays, no button.
  expect(renderToStaticMarkup(<NoticeView notice={ref('mention.other_conversation', 'needs_person', 'message')} onOpen={vi.fn()} />))
    .not.toContain('打開');
  // The record is gone or no longer mine: one plain line, nothing to open.
  const gone = renderToStaticMarkup(<NoticeView notice={null} onOpen={vi.fn()} />);
  expect(gone).toContain('這一項你已經看不到。');
  expect(gone).not.toContain('打開');
});

test('the daily digest counts per kind, adds up kinds it does not know, and says how many wait for tomorrow', () => {
  const counts = [
    { kind: 'dispatch.transfer_decided', count: 3 }, { kind: 'dispatch.overdue_origin', count: 1 },
    { kind: 'dispatch.new_kind' as NotificationKind, count: 2 }, { kind: 'task.new_kind' as NotificationKind, count: 4 },
  ] satisfies { kind: NotificationKind; count: number }[];
  const html = renderToStaticMarkup(<DigestView digest={{ counts, more: 2 }} onOpen={vi.fn()} read={vi.fn()} />);
  expect(html).toContain('aria-label="每日摘要"');
  expect(html).toContain('<strong>轉交申請有結果</strong>：3 筆');
  expect(html).toContain('<strong>派工卡逾期</strong>：1 筆');
  expect(html).toContain('<strong>其他動態</strong>：6 筆');
  expect(html).toContain('還有 2 筆，明天的摘要再列。');
  expect(html).toContain('看全部');
  const empty = renderToStaticMarkup(<DigestView digest={{ counts: [], more: 0 }} onOpen={vi.fn()} />);
  expect(empty).toContain('昨天沒有新的動態。');
  expect(empty).not.toContain('還有');
  // No list to read (an older client API): no button that does nothing.
  expect(empty).not.toContain('看全部');
});

test('every kind the server stores has its own words: a sentence when sent at once, a digest name when it waits', () => {
  for (const kind of storedNotificationKinds) {
    const rule: NotificationRule = notificationRules[kind];
    for (const { category, delivery } of [rule, ...(rule.secondary ? [rule.secondary] : [])]) {
      if (delivery === 'digest') {
        expect(renderToStaticMarkup(<DigestView digest={{ counts: [{ kind, count: 1 }], more: 0 }} onOpen={vi.fn()} />), kind).not.toContain('其他動態');
      }
      // 「同一步卡住兩次」 is the category's own sentence.
      if (category !== 'stuck_twice') expect(noticeSentence({ kind, category }), kind).not.toBe(noticeSentence({ kind: 'x', category }));
    }
  }
});

test('the real API: the record and the digest come through with the message, and the list asks for the next page', async () => {
  const record = { id: 'ntf_1', kind: 'dispatch.submitted', category: 'needs_person', object_type: 'dispatch_card', object_id: 'dsp_1', created_at: '2026-12-11T01:00:00.000Z' };
  const digest = { counts: [{ kind: 'dispatch.overdue_origin', count: 2 }], more: 0 };
  const message = {
    owner_id: 'usr_alice', role: 'staff', body: '有一張派工卡要你驗收。', task_id: null, approval_id: null, created_at: '2026-12-11T01:00:00.000Z',
  };
  const fetch = vi.fn((url: string) => Promise.resolve(new Response(JSON.stringify(url.startsWith('/api/notifications')
    ? { items: [record], next_after: null }
    : { items: [
      { ...message, id: 'stm_1', notification_id: 'ntf_1', notification: record, digest: null },
      { ...message, id: 'stm_2', notification_id: null, notification: null, digest },
    ], has_more: false }), { status: 200, headers: { 'content-type': 'application/json' } })));
  vi.stubGlobal('fetch', fetch);
  const { items } = await httpAgentsApi.staffMessages();
  expect(items.map(item => [item.notification, item.digest])).toEqual([[record, null], [null, digest]]);
  expect(await httpAgentsApi.notifications?.()).toEqual({ items: [record], next_after: null });
  await httpAgentsApi.notifications?.('ntf_1');
  expect(fetch.mock.calls.map(([url]) => url).slice(1)).toEqual(['/api/notifications', '/api/notifications?after=ntf_1']);
});

test('FAKE notices: only with the option; a message whose record is gone says so, the list pages without repeats', async () => {
  const plain = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 0 });
  expect((await plain.staffMessages()).items.some(message => message.notification_id ?? message.digest)).toBe(false);
  expect(await plain.notifications?.()).toEqual({ items: [], next_after: null });
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 0, notices: true });
  const messages = (await api.staffMessages()).items;
  const pointed = messages.filter(message => message.notification_id);
  expect(pointed.filter(message => !message.notification).map(message => message.notification_id)).toEqual(['ntf_demo_gone']);
  expect(messages.find(message => message.digest)?.digest?.more).toBe(2);
  const first = await api.notifications?.();
  expect(first?.items).toHaveLength(5);
  const second = await api.notifications?.(first?.next_after ?? undefined);
  expect(second?.next_after).toBeNull();
  const rows = [...first?.items ?? [], ...second?.items ?? []];
  expect(new Set(rows.map(row => row.id)).size).toBe(6);
  // Records carry kind and object only: no title, body or reason to leak.
  for (const row of rows) expect(Object.keys(row).sort()).toEqual(['category', 'created_at', 'id', 'kind', 'object_id', 'object_type']);
});

test('the 提升上限 card on 幕僚 work: sent on the DM stream, decided once, then the work finishes', async () => {
  vi.useFakeTimers();
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 10 });
  const dm = api.dm;
  if (!dm) throw new Error('mock dm missing');
  const events: ServerEvent[] = [];
  const stop = dm.listen(event => { events.push(event); });
  const team = (await api.agents()).find(item => item.name === '產品經理');
  if (!team) throw new Error('fake team agent missing');
  const sent = await api.staffRequest({ body: `${agentToken(team)} [放寬] 發到產品頻道`, action_level: 'A1' });
  await vi.advanceTimersByTimeAsync(100);
  const requested = events.find(event => event.type === 'task.level_raise_requested');
  if (requested?.type !== 'task.level_raise_requested') throw new Error('no raise card');
  expect(requested.task_id).toBe(sent.task?.id);
  expect(requested.level_raise).toMatchObject({ from_level: 'A1', to_level: 'A2', origin_user_id: 'usr_alice', status: 'pending' });
  // A screen opened later (reload, reconnect) got no event: it reads the same card from the list.
  expect((await dm.levelRaises()).map(raise => [raise.id, raise.status])).toEqual([[requested.level_raise.id, 'pending']]);
  // The task waits for the asker; it does not finish on its own.
  expect((await api.task(sent.task?.id ?? '')).status).toBe('running');
  const decided = await dm.decideLevelRaise(requested.level_raise.id, 'approve');
  expect(decided.status).toBe('approved');
  await expect(dm.decideLevelRaise(requested.level_raise.id, 'reject')).rejects.toBeInstanceOf(ApiFailure);
  await vi.advanceTimersByTimeAsync(100);
  expect(events.some(event => event.type === 'task.level_raise_decided' && event.level_raise.status === 'approved')).toBe(true);
  expect((await api.task(sent.task?.id ?? '')).status).toBe('succeeded');
  stop();
});
