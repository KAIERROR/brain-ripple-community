// 「幕僚今天替我做了」 on a fake DOM (agent-thread/fake-dom.ts), FAKE data: work that still runs but has a card for me to
// answer is told as mine to decide, in the number, in the words and in where a press goes; also on the real Home page.
import type { AgentTask, Approval, TaskStatus } from '@brain-ripple/contracts/a2a';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { DmApi } from './agent-thread/dm-api.ts';
import { button, installFakeDom, press } from './agent-thread/fake-dom.ts';
import type { FakeElement } from './agent-thread/fake-dom.ts';
import type { Inbox } from './cards/use-inbox.ts';
import { httpReviewsApi } from './dispatch-reviews.ts';
import type { CompanyCards } from './home-company.tsx';
import type { MemberRequests } from './member-requests.tsx';
import { createMockMemberRequests } from './mock-member-requests.ts';
import type { S5aApi } from './s5a-api.ts';
import type { AgentsState } from './use-agents.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { HomeBoard } = await import('./home-board.tsx');
const { StaffTodayView, staffToday, useStaffToday } = await import('./staff-today.tsx');

const me = 'usr_alice';
const staff = 'agt_staff';
const now = new Date(2026, 11, 10, 15, 0);
const minutes = (from: number) => new Date(now.getTime() + from * 60_000).toISOString();

const task = (id: string, status: TaskStatus = 'running', title = '整理週報'): AgentTask => ({
  id, tenant_id: 'tnt_belltech', request_id: 'req_' + id, agent_id: 'agt_pm', status, summary: null, result: null, error_kind: null,
  error_message: null, run_record_id: null, created_at: minutes(-60), updated_at: minutes(-30),
  executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
  handoff: {
    version: 1, id: 'hnd_' + id, tenant_id: 'tnt_belltech', origin_user_id: me, hop: 2, to_agent_id: 'agt_pm', action_level: 'A1',
    chain: [{ kind: 'user', id: me }, { kind: 'agent', id: staff }, { kind: 'agent', id: 'agt_pm' }], parent_task_id: null,
    data_level: 'internal', request_id: 'req_' + id, created_at: minutes(-60),
    task: { title, instructions: '假資料', expected_output: '' }, context: { message_ids: [], source_ids: [] },
  },
});
const takeover = (taskId: string, expiresAt: string): TakeoverCard => ({
  id: 'tkv_1', task_id: taskId, agent_name: '產品經理', reason: 'sign_in', site_origin: 'https://example.test', note: '假資料', state: 'waiting',
  created_at: minutes(-20), expires_at: expiresAt, resolved_at: null,
});
const raise = (taskId: string): LevelRaise => ({
  id: 'lvr_1', task_id: taskId, agent_id: 'agt_pm', origin_user_id: me, from_level: 'A1', to_level: 'A2', abilities: [], reason: '假資料',
  status: 'pending', decided_at: null, created_at: minutes(-20),
});
const approval = (taskId: string) => ({
  id: 'apr_1', task_id: taskId, agent_id: 'agt_pm', origin_user_id: me, action: '寄出週報', detail: '假資料', status: 'pending',
  decided_by: null, decided_at: null, created_at: minutes(-20), expires_at: minutes(60),
}) as unknown as Approval;

let close: () => void = () => undefined;
beforeEach(() => {
  // Only the date: React and the reads keep their real timers.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.stubGlobal('fetch', () => Promise.reject(new Error('no server here')));
});
afterEach(() => { close(); close = () => undefined; vi.unstubAllGlobals(); vi.useRealTimers(); });

/** Draws it and lets its reads answer; `again` draws something else in the same place. */
async function show(first: ReactNode) {
  const box: FakeElement = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { act(() => { root.unmount(); }); page.body.removeChild(box); };
  const again = (what: ReactNode) => act(async () => { root.render(what); await new Promise(resolve => { setTimeout(resolve, 0); }); });
  await again(first);
  return { box, again };
}

/** What the app knows, with my 幕僚 and the work it handed on today. */
function agentsWith(work: AgentTask, approvals: Approval[] = []) {
  const mine = { id: staff, kind: 'staff', owner_id: me, name: '我的幕僚', avatar: null };
  return {
    agents: [mine], agentMap: new Map([[staff, mine]]), tasks: new Map([[work.id, work]]), openTasks: [], approvals, loaded: true, resync: 0,
    readBridges: () => undefined, api: { recentTasks: () => Promise.resolve([work]), bridges: () => Promise.resolve([]) },
  } as unknown as AgentsState;
}

const nothing = () => undefined;
const reviews = { api: httpReviewsApi(me), cards: [], failed: false, reload: nothing, answer: () => Promise.resolve() };
const company: CompanyCards = {
  folders: undefined, foldersFailed: false, invitations: undefined, invitationsFailed: false, later: false, putOff: nothing, retry: nothing, needsMe: 0,
};
const memberRequests: MemberRequests = {
  failed: false, toDecide: [], waiting: [], ended: [], core: false, reload: nothing, settings: undefined, isAdmin: false, channels: [],
  api: createMockMemberRequests(),
};
const home = (agents: AgentsState, cards: { takeovers?: TakeoverCard[]; raises?: LevelRaise[] } = {}) => (
  <HomeBoard agents={agents} inbox={{ cards: [], kept: [], takeovers: cards.takeovers ?? [] } as unknown as Inbox} api={{} as S5aApi}
    user={{ id: me, name: '小艾' }} members={new Map()} dm={{} as DmApi} raises={cards.raises ?? []} reviews={reviews} company={company}
    memberRequests={memberRequests} count={0} column="waiting" onColumn={nothing} onNavigate={nothing} />
);
/** Home, with the list of today's work opened. */
async function openedHome(first: ReactNode) {
  const shown = await show(first);
  act(() => { press(button(shown.box, '幕僚今天替我做了 0 件')); });
  return { ...shown, today: () => shown.box.all(node => node.getAttribute('aria-label') === '幕僚今天替我做了')[0]?.textContent };
}

test('two running tasks with a card for me: both are counted, both rows say so, and a press goes to the cards', async () => {
  const tasks = [task('tsk_one'), task('tsk_two')];
  const onNavigate = vi.fn();
  const onNeedsMe = vi.fn();
  const { box } = await show(<StaffTodayView today={staffToday(tasks, me, staff, now, new Set(['tsk_one', 'tsk_two']))} agentName={() => '產品經理'}
    onNavigate={onNavigate} onNeedsMe={onNeedsMe} />);
  expect(box.textContent).toContain('2 件等你決定');
  expect(box.textContent.split('· 等你決定')).toHaveLength(3);
  act(() => { press(button(box, '整理週報', 0)); });
  act(() => { press(button(box, '整理週報', 1)); });
  expect(onNeedsMe).toHaveBeenCalledTimes(2);
  expect(onNavigate).not.toHaveBeenCalled();
});

test('Home: running work with a browser for me to take over waits for me', async () => {
  const { today } = await openedHome(home(agentsWith(task('tsk_one')), { takeovers: [takeover('tsk_one', minutes(30))] }));
  expect(today()).toContain('1 件等你決定');
  expect(today()).toContain('· 等你決定');
});

test('Home: running work with a raised limit for me to answer waits for me', async () => {
  const { today } = await openedHome(home(agentsWith(task('tsk_one')), { raises: [raise('tsk_one')] }));
  expect(today()).toContain('1 件等你決定');
  expect(today()).toContain('· 等你決定');
});

test('Home: work with an approval for me to answer waits for me', async () => {
  const { today } = await openedHome(home(agentsWith(task('tsk_one', 'awaiting_approval'), [approval('tsk_one')])));
  expect(today()).toContain('1 件等你決定');
  expect(today()).toContain('· 等你決定');
});

test('Home: a browser to take over whose time is up no longer waits for me', async () => {
  const { today } = await openedHome(home(agentsWith(task('tsk_one')), { takeovers: [takeover('tsk_one', minutes(-1))] }));
  expect(today()).toContain('· 進行中');
  expect(today()).not.toContain('等你決定');
});

test('Home: a card that comes while the list is open is told at once, with nothing else changed', async () => {
  const agents = agentsWith(task('tsk_one'));
  const { again, today } = await openedHome(home(agents));
  expect(today()).toContain('· 進行中');
  expect(today()).not.toContain('等你決定');
  await again(home(agents, { takeovers: [takeover('tsk_one', minutes(30))] }));
  expect(today()).toContain('1 件等你決定');
  expect(today()).toContain('· 等你決定');
});

test('work that the read says is finished stays finished, also when the live list has it running at the same time', async () => {
  const agents = {
    ...agentsWith(task('tsk_one')), api: { recentTasks: () => Promise.resolve([task('tsk_one', 'succeeded')]) },
  } as unknown as AgentsState;
  const noCard: ReadonlySet<string> = new Set();
  function Today() {
    const { today } = useStaffToday(agents, me, noCard);
    return <StaffTodayView today={today} agentName={() => '產品經理'} onNavigate={nothing} />;
  }
  const { box } = await show(<Today />);
  expect(box.textContent).toContain('· 完成');
  expect(box.textContent).not.toContain('進行中');
});
