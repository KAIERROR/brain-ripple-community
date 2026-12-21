import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { AgentTask, Approval, DecisionCard, TaskStatus } from '@brain-ripple/contracts/a2a';
import { dispatchCancel, dispatchCardRecord, dispatchReview } from '@brain-ripple/contracts/dispatch';
import type { DispatchCardDetail } from '@brain-ripple/contracts/dispatch';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import { memberRequestOwn, memberRequestReview } from '@brain-ripple/contracts/member-requests';
import { invitationRecord } from '@brain-ripple/contracts/members';
import type { WorkItem, WorkStatus } from '@brain-ripple/contracts/work-graph';

import type { DmApi } from './agent-thread/dm-api.ts';
import type { Inbox } from './cards/use-inbox.ts';
import type { Reviews } from './dispatch-review-list.tsx';
import { ReviewList } from './dispatch-review-list.tsx';
import { handedIn, httpReviewsApi, reviewRequest } from './dispatch-reviews.ts';
import { HomeBoard, WorkCard } from './home-board.tsx';
import type { CompanyCards } from './home-company.tsx';
import { requestColumn, tasksWithCard, waitingRaises, workInColumn } from './home-columns.ts';
import type { MemberRequests } from './member-requests.tsx';
import { createMockDispatch } from './mock-dispatch.ts';
import { createMockMemberRequests } from './mock-member-requests.ts';
import type { S5aApi } from './s5a-api.ts';
import type { AgentsState } from './use-agents.ts';

const me = 'usr_alice';
const time = '2026-12-17T01:00:00.000Z';
const task = (id: string, status: TaskStatus) => ({ id, status });
const work = (id: string, status: WorkStatus, extra: Partial<WorkItem> = {}) => ({
  id, title: '工作 ' + id, description: '', status, owner_id: me, due_at: null, created_at: time, updated_at: time, ...extra,
}) as WorkItem;
const decision = (id: string, taskId: string, status: DecisionCard['status']): DecisionCard => ({
  id, task_id: taskId, agent_id: 'agt_pm', origin_user_id: me, question: '要用哪一版？', options: [{ id: 'a', label: '第一版', detail: '' },
    { id: 'b', label: '第二版', detail: '' }], recommended: null, risk: '', on_timeout: 'stay', status,
  answer: status === 'answered' ? { option_id: 'a', note: '' } : null, answered_at: status === 'answered' ? time : null, due_at: time, created_at: time,
});
const raise = (id: string, taskId: string, extra: Partial<LevelRaise> = {}): LevelRaise => ({
  id, task_id: taskId, agent_id: 'agt_pm', origin_user_id: me, from_level: 'A1', to_level: 'A2', abilities: [], reason: '要發到頻道',
  status: 'pending', decided_at: null, created_at: time, ...extra,
});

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

  test('a decision card keeps its work out of the other columns only while it waits for an answer', () => {
    const cards = [decision('dcc_1', 'a', 'pending'), decision('dcc_2', 'b', 'answered'), decision('dcc_3', 'c', 'expired'),
      decision('dcc_4', 'd', 'stopped')];
    const shown = tasksWithCard({ approvals: [{ task_id: 'e' }], kept: [{ task_id: 'f' }], cards, raises: [{ task_id: 'g' }] });
    expect([...shown].sort()).toEqual(['a', 'e', 'f', 'g']);
    // Answered, its work waits on something else again: listed there, not dropped.
    expect(requestColumn([task('b', 'on_hold')], shown)).toBe('waiting');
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
  const noMemberRequests: MemberRequests = {
    failed: false, toDecide: [], waiting: [], ended: [], core: false, reload: vi.fn(), settings: undefined, isAdmin: false, channels: [],
    api: createMockMemberRequests(),
  };
  const full = (id: string, status: TaskStatus, title: string) => ({
    id, status, agent_id: 'agt_pm', request_id: 'req_' + id, created_at: time, updated_at: time, summary: null, result: null,
    executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
    handoff: { origin_user_id: me, hop: 1, parent_task_id: null, chain: [{ kind: 'user', id: me }], action_level: 'A1', data_level: 'internal',
      task: { title, instructions: '', expected_output: '' } },
  }) as unknown as AgentTask;
  const render = (count: number, extra: {
    tasks?: AgentTask[]; approvals?: Approval[]; cards?: DecisionCard[]; column?: 'needs-me' | 'doing' | 'waiting'; company?: Partial<CompanyCards>;
    memberRequests?: Partial<MemberRequests>;
  } = {}) => {
    const company: CompanyCards = {
      folders: undefined, foldersFailed: false, invitations: undefined, invitationsFailed: false, later: false,
      putOff: vi.fn(), retry: vi.fn(), needsMe: 0, ...extra.company,
    };
    const tasks = extra.tasks ?? [full('t1', 'awaiting_approval', '要放寬的工作')];
    const agents = {
      agents: [], agentMap: new Map(), tasks: new Map(tasks.map(item => [item.id, item])), openTasks: tasks, approvals: extra.approvals ?? [], loaded: true,
      api: {}, resync: 0,
    } as unknown as AgentsState;
    const inbox = { cards: extra.cards ?? [], kept: [], takeovers: [] } as unknown as Inbox;
    return renderToStaticMarkup(<HomeBoard agents={agents} inbox={inbox} api={{} as S5aApi} user={{ id: me, name: 'Alice' }} members={new Map()}
      dm={{} as DmApi} raises={extra.tasks ? [] : [raise('r1', 't1')]} count={count} column={extra.column ?? 'doing'} onColumn={vi.fn()} onNavigate={vi.fn()}
      reviews={{ api: httpReviewsApi(me), cards: [], failed: false, reload: vi.fn(), answer: vi.fn() }} company={company}
      memberRequests={{ ...noMemberRequests, ...extra.memberRequests }} />).replaceAll('<!-- -->', '');
  };

  test('three columns in order, the number from outside, and the raised limit with its work, once', () => {
    const html = render(4);
    expect([...html.matchAll(/data-column="([a-z-]+)"/g)].map(match => match[1])).toEqual(['needs-me', 'doing', 'waiting']);
    expect(html).toContain('要你處理 4 件，做完就清空。');
    expect(html).toContain('要你處理<span class="count">（4）</span>');
    expect(html).toContain('aria-current="true">進行中');
    expect(html.split('<bdi>要放寬的工作</bdi>')).toHaveLength(2);
    expect(html).toContain('放寬卡：從 A1 放寬到 A2');
    expect(render(0)).not.toContain('做完就清空');
  });

  test('work that may control my computer is said above the columns, with its 停止, whichever one a phone shows', () => {
    const marked = { ...full('t2', 'running', '填報名表'), computer_use_possible: true };
    for (const column of ['needs-me', 'doing'] as const) {
      const html = render(0, { tasks: [marked, full('t3', 'running', '整理會議')], column });
      const strip = html.slice(html.indexOf('<section class="computer-strip"'), html.indexOf('<nav class="tabs board-tabs"'));
      expect(strip).toContain('Agent 可以操作你的電腦');
      expect(strip).toContain('<bdi>填報名表</bdi>');
      expect(strip).toContain('aria-label="停止工作：填報名表"');
      expect(strip).not.toContain('整理會議');
    }
    // Nothing is marked: no strip, and no words that no work can.
    const none = render(0, { tasks: [full('t3', 'running', '整理會議')] });
    expect(none).not.toContain('computer-strip');
    expect(none).not.toMatch(/操作你的電腦|在操作/);
  });

  test('work that waits for my approval is only its card and can be stopped there; the same for a raised limit', () => {
    const approval = {
      id: 'apr_1', task_id: 't4', agent_id: 'agt_pm', origin_user_id: me, action: '寄出週報', detail: '寄給客戶', status: 'pending',
      decided_by: null, decided_at: null, created_at: time, expires_at: new Date(Date.now() + 3600_000).toISOString(),
    } as unknown as Approval;
    const waiting = { tasks: [full('t4', 'awaiting_approval', '寄週報')], column: 'needs-me' as const };
    const html = render(1, { ...waiting, approvals: [approval] });
    expect(html).not.toContain('aria-label="工作：寄週報"');
    expect(html.split('aria-label="停止工作：寄週報"')).toHaveLength(2);
    // An Agent I can no longer see: that card has its own 取消工作, not a second button.
    const hidden = render(1, { ...waiting, approvals: [{ ...approval, hidden: true }] });
    expect(hidden).not.toContain('停止工作：寄週報');
    expect(hidden).toContain('取消工作');
    expect(render(1)).toContain('aria-label="停止工作：要放寬的工作"');
  });

  test('once its decision card is answered, the work that runs again is counted under 進行中, not said to be missing', () => {
    const html = render(0, { tasks: [full('t5', 'running', '整理訪談')], cards: [decision('dcc_5', 't5', 'answered')] });
    expect(html).toContain('進行中<span class="count">（1）</span>');
    expect(html).toContain('>進行中 1</button>');
    expect(html).not.toContain('目前沒有進行中的工作。');
    expect(html).toContain('aria-label="工作：整理訪談"');
    // While the card waits for me, the same work is only the card and is not counted again.
    const asked = render(1, { tasks: [full('t5', 'awaiting_decision', '整理訪談')], cards: [decision('dcc_5', 't5', 'pending')] });
    expect(asked).not.toContain('aria-label="工作：整理訪談"');
    expect(asked).not.toContain('進行中<span class="count">');
  });

  test("the company's cards: new folders under 要你處理, my invitations counted under 等待中; a failed read is not 「nothing」", () => {
    vi.stubGlobal('window', { location: { origin: 'http://localhost' } });
    const invitations = [invitationRecord.parse({ id: 'inv_1', tenant_id: 'tnt_belltech', email: 'new@example.test', tier: 'outer',
      channel_ids: [], status: 'pending', inviter_id: me, expires_at: '2026-12-24T12:00:00Z', created_at: time })];
    const company = { folders: [{ key: 'kbs_1/薪資表', name: '薪資表' }], invitations, needsMe: 1 };
    const html = render(1, { tasks: [], column: 'needs-me', company });
    expect(html).toContain('aria-label="公司：新資料夾"');
    expect(html).toContain('等待中<span class="count">（1）</span>');
    expect(html).toContain('aria-label="還沒加入：new@example.test"');
    expect(html).not.toContain('目前沒有在等的工作。');
    const failed = render(0, { tasks: [], column: 'needs-me', company: { foldersFailed: true, invitationsFailed: true } });
    expect(failed).toContain('讀不到等設定的資料夾。');
    expect(failed).toContain('讀不到你發出的邀請。');
    expect(failed).not.toContain('目前沒有要你處理的事。');
    expect(render(0, { tasks: [], column: 'needs-me' })).toContain('目前沒有要你處理的事。');
    expect(failed).not.toContain('目前沒有在等的工作。');
    vi.unstubAllGlobals();
  });

  test('requests to change a tier: the ones to decide under 要你處理, my own counted under 等待中; a failed read is not 「nothing」', () => {
    const subject = { id: 'usr_carol', name: 'Carol' };
    const toDecide = [memberRequestReview.parse({
      view: 'reviewer', id: 'mcr_' + 'a'.repeat(32), subject: { ...subject, email: 'carol@example.test' },
      requester: { ...subject, email: 'carol@example.test' }, from_tier: 'outer', current_tier: 'outer', to_tier: 'inner', status: 'open',
      outcome: null, created_at: time, decided_at: null, decided_by: null, snoozed_until: null, comments_visible_to_requester: true,
    })];
    const waiting = [memberRequestOwn.parse({ view: 'requester', id: 'mcr_' + 'b'.repeat(32), subject, to_tier: 'inner', state: 'open',
      created_at: time, decided_at: null })];
    const deciding = render(1, { tasks: [], column: 'needs-me', memberRequests: { core: true, toDecide } });
    expect(deciding).toContain('aria-label="公司：Carol想改成主管"');
    expect(deciding).not.toContain('目前沒有要你處理的事。');
    const asked = render(0, { tasks: [], column: 'waiting', memberRequests: { waiting } });
    expect(asked).toContain('等待中<span class="count">（1）</span>');
    expect(asked).toContain('aria-label="你的申請：Carol想改成主管"');
    expect(asked).not.toContain('目前沒有在等的工作。');
    const unread = render(0, { tasks: [], column: 'needs-me', memberRequests: { core: true, failed: true } });
    expect(unread).toContain('讀不到改身分的申請。');
    expect(unread).not.toContain('目前沒有要你處理的事。');
    const unreadOwn = render(0, { tasks: [], column: 'waiting', memberRequests: { failed: true } });
    expect(unreadOwn).toContain('讀不到你提出的申請。');
    expect(unreadOwn).not.toContain('目前沒有在等的工作。');
  });

  test('a work item has its whole description and only the changes its state allows', () => {
    const text = '說明'.repeat(300);
    const html = renderToStaticMarkup(<WorkCard item={work('1', 'open', { description: text })} busy={false} onChange={vi.fn()} />);
    expect(html).toContain('aria-label="工作項：工作 1"');
    expect(html).toContain(text);
    expect([...html.matchAll(/<option value="([a-z_]+)"/g)].map(match => match[1])).toEqual(['in_progress', 'cancelled']);
  });
});
