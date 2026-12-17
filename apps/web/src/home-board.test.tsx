import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { AgentTask, TaskStatus } from '@brain-ripple/contracts/a2a';
import { dispatchCancel, dispatchCardRecord, dispatchReview } from '@brain-ripple/contracts/dispatch';
import type { DispatchCardDetail } from '@brain-ripple/contracts/dispatch';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import type { WorkItem, WorkStatus } from '@brain-ripple/contracts/work-graph';

import type { DmApi } from './agent-thread/dm-api.ts';
import type { Inbox } from './cards/use-inbox.ts';
import type { Reviews } from './dispatch-review-list.tsx';
import { ReviewList } from './dispatch-review-list.tsx';
import { handedIn, httpReviewsApi, reviewRequest } from './dispatch-reviews.ts';
import { HomeBoard, WorkCard } from './home-board.tsx';
import { requestColumn, waitingRaises, workInColumn } from './home-columns.ts';
import { createMockDispatch } from './mock-dispatch.ts';
import type { S5aApi } from './s5a-api.ts';
import type { AgentsState } from './use-agents.ts';

const me = 'usr_alice';
const time = '2026-12-17T01:00:00.000Z';
const task = (id: string, status: TaskStatus) => ({ id, status });
const work = (id: string, status: WorkStatus, extra: Partial<WorkItem> = {}) => ({
  id, title: '工作 ' + id, description: '', status, owner_id: me, due_at: null, created_at: time, updated_at: time, ...extra,
}) as WorkItem;
const raise = (id: string, taskId: string, extra: Partial<LevelRaise> = {}) => ({
  id, task_id: taskId, agent_id: 'agt_pm', origin_user_id: me, from_level: 'A1', to_level: 'A2', abilities: [], reason: '要發到頻道',
  status: 'pending', decided_at: null, created_at: time, ...extra,
}) as LevelRaise;

describe('where a thing is listed', () => {
  test('moving requests are 進行中; one that waits for me is only its card; without a card it is never dropped', () => {
    const none = new Set<string>();
    for (const status of ['queued', 'waiting_bridge', 'waiting_quota', 'running'] as const) {
      expect(requestColumn([task('a', status)], new Set(['a']))).toBe('doing');
    }
    for (const status of ['awaiting_approval', 'awaiting_decision', 'on_hold', 'blocked_policy'] as const) {
      expect(requestColumn([task('a', status)], new Set(['a']))).toBeUndefined();
      expect(requestColumn([task('a', status)], none)).toBe('waiting');
    }
  });

  test('a request stays together: one moving task keeps the whole request in 進行中', () => {
    expect(requestColumn([task('a', 'awaiting_approval'), task('b', 'running')], new Set(['a']))).toBe('doing');
    expect(requestColumn([task('a', 'awaiting_approval'), task('b', 'on_hold')], new Set(['a']))).toBe('waiting');
  });

  test('only my unfinished work items, the last changed first', () => {
    const list = [work('1', 'open'), work('2', 'in_progress', { updated_at: '2026-12-17T02:00:00.000Z' }), work('3', 'waiting'),
      work('4', 'in_review'), work('5', 'done'), work('6', 'cancelled'), work('7', 'open', { owner_id: 'usr_bob' })];
    expect(workInColumn(list, me, 'doing').map(item => item.id)).toEqual(['2', '1']);
    expect(workInColumn(list, me, 'waiting').map(item => item.id)).toEqual(['3', '4']);
  });

  test('a raised limit waits for me only while it is pending, its work is open and I am the one who asked', () => {
    const raises = new Map([['a', [raise('r1', 'a'), raise('r2', 'a', { status: 'approved' })]], ['b', [raise('r3', 'b')]],
      ['c', [raise('r4', 'c', { origin_user_id: 'usr_bob' })]]]);
    expect(waitingRaises(raises, [{ id: 'a' }, { id: 'c' }], me).map(item => item.id)).toEqual(['r1']);
  });
});

describe('要你驗收', () => {
  const submitted = async () => {
    const base = (await createMockDispatch({ id: me, name: 'Alice' }).list())[0];
    if (!base) throw new Error('the fake list is empty');
    return { ...base, id: 'dsp_1', title: '整理訪談重點', status: 'submitted', version: 3, origin_user_id: me, dispatcher: { kind: 'user', id: me },
      assignee: { kind: 'user', id: 'usr_bob' }, reviewer: { kind: 'user', id: me }, redo_count: 1, pending_transfer: null } as DispatchCardDetail;
  };

  test('the requests are what the server takes; a note is sent only when there is one', () => {
    const accept = reviewRequest({ type: 'review', accept: true, note: '' }, 3);
    expect(accept).toEqual({ action: 'review', body: { expected_version: 3, accept: true } });
    expect(dispatchReview.safeParse(accept?.body).success).toBe(true);
    const redo = reviewRequest({ type: 'review', accept: false, note: '少一欄' }, 3);
    expect(dispatchReview.parse(redo?.body)).toEqual({ expected_version: 3, accept: false, note: '少一欄' });
    const cancel = reviewRequest({ type: 'cancel', reason: '不用了' }, 3);
    expect(cancel?.action).toBe('cancel');
    expect(dispatchCancel.safeParse(cancel?.body).success).toBe(true);
    expect(reviewRequest({ type: 'accept' }, 3)).toBeUndefined();
  });

  test('what was handed in is the last submission, in full', async () => {
    const card = await submitted();
    const long = '結果'.repeat(400);
    const event = (type: string, note: string) => ({ type, note, actor: { kind: 'user', id: 'usr_bob' }, return_code: null, occurred_at: time });
    const events = [event('submitted', '第一次'), event('submitted', long)] as unknown as DispatchCardDetail['events'];
    expect(handedIn({ ...card, events })).toEqual({ summary: long, redoCount: 1 });
    expect(handedIn({ ...card, events: [], dispatcher: { kind: 'agent', id: 'agt_pm' } })).toEqual({ redoCount: 1, askedOrigin: true });
  });

  test('only cards handed in to me are read; one that is gone between the two reads does not hide the others', async () => {
    const card = await submitted();
    // The list has the record only; the parent, the handlers and the events come with the single card.
    const row = Object.fromEntries(Object.entries(card).filter(([key]) => key in dispatchCardRecord.shape));
    const rows = [row, { ...row, id: 'dsp_gone' }, { ...row, id: 'dsp_other', reviewer: { kind: 'user', id: 'usr_bob' } },
      { ...row, id: 'dsp_early', status: 'in_progress' }];
    const reads: string[] = [];
    vi.stubGlobal('fetch', vi.fn((path: string) => {
      reads.push(path);
      if (path.includes('?box=waiting')) return Promise.resolve(Response.json({ items: rows }));
      return Promise.resolve(path.endsWith('dsp_gone')
        ? Response.json({ error: { code: 'NOT_FOUND', message: '找不到', retryable: false } }, { status: 404 })
        : Response.json(card));
    }));
    try {
      expect((await httpReviewsApi(me).list()).map(item => item.id)).toEqual(['dsp_1']);
      expect(reads.sort()).toEqual(['/api/dispatch-cards/dsp_1', '/api/dispatch-cards/dsp_gone', '/api/dispatch-cards?box=waiting']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('nothing to accept shows nothing; a failed read says so', () => {
    const reviews: Reviews = { api: httpReviewsApi(me), cards: [], failed: false, reload: vi.fn(), answer: vi.fn() };
    const show = (extra: Partial<Reviews>) => renderToStaticMarkup(<ReviewList reviews={{ ...reviews, ...extra }} me={me} name={() => '成員'} />);
    expect(show({})).toBe('');
    expect(show({ failed: true })).toContain('讀不到要你驗收的工作。');
  });
});

describe('the page', () => {
  const full = (id: string, status: TaskStatus, title: string) => ({
    id, status, agent_id: 'agt_pm', request_id: 'req_' + id, created_at: time, updated_at: time, summary: null, result: null,
    handoff: { origin_user_id: me, hop: 1, parent_task_id: null, chain: [{ kind: 'user', id: me }], action_level: 'A1', data_level: 'internal',
      task: { title, instructions: '', expected_output: '' } },
  }) as unknown as AgentTask;
  const render = (count: number) => {
    const tasks = [full('t1', 'awaiting_approval', '要放寬的工作')];
    const agents = {
      agents: [], agentMap: new Map(), tasks: new Map(tasks.map(item => [item.id, item])), openTasks: tasks, approvals: [], loaded: true,
      api: {}, resync: 0,
    } as unknown as AgentsState;
    const inbox = { cards: [], kept: [], takeovers: [] } as unknown as Inbox;
    return renderToStaticMarkup(<HomeBoard agents={agents} inbox={inbox} api={{} as S5aApi} user={{ id: me, name: 'Alice' } as never} members={new Map()}
      dm={{} as DmApi} raises={[raise('r1', 't1')]} count={count} column="doing" onColumn={vi.fn()} onNavigate={vi.fn()}
      reviews={{ api: httpReviewsApi(me), cards: [], failed: false, reload: vi.fn(), answer: vi.fn() }} />).replaceAll('<!-- -->', '');
  };

  test('three columns in order, the number from outside, and the raised limit with its work, once', () => {
    const html = render(4);
    expect([...html.matchAll(/data-column="([a-z-]+)"/g)].map(match => match[1])).toEqual(['needs-me', 'doing', 'waiting']);
    expect(html).toContain('要你處理 4 件，做完就清空。');
    expect(html).toContain('要你處理<span class="count">（4）</span>');
    expect(html).toContain('aria-current="true">進行中');
    expect(html.split('要放寬的工作')).toHaveLength(2);
    expect(html).toContain('放寬卡：從 A1 放寬到 A2');
    expect(render(0)).not.toContain('做完就清空');
  });

  test('a work item has its whole description and only the changes its state allows', () => {
    const text = '說明'.repeat(300);
    const html = renderToStaticMarkup(<WorkCard item={work('1', 'open', { description: text })} busy={false} onChange={vi.fn()} />);
    expect(html).toContain('aria-label="工作項：工作 1"');
    expect(html).toContain(text);
    expect([...html.matchAll(/<option value="([a-z_]+)"/g)].map(match => match[1])).toEqual(['in_progress', 'cancelled']);
  });
});
