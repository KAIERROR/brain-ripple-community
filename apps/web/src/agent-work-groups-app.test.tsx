// 「它幫我做的事」 in the real App on a fake server (FAKE data): the page is given what waits for my answer, not every card
// there ever was, and an answer it cannot read is told as one.
import type { AgentTask, Approval, DecisionCard } from '@brain-ripple/contracts/a2a';
import type { LevelRaise } from '@brain-ripple/contracts/dm';
import type { TakeoverCard } from '@brain-ripple/contracts/takeover-payment';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { acceptedNoticeApi } from './join-notice.tsx';
import { createMockChat } from './mock-chat.ts';
import { createMockMembers } from './mock-members.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { createMockWorkspace } from './mock-workspace.ts';
import { createMockAgentFolders } from './nav/agent-folders-api.ts';
import { createMockSidebar } from './nav/sidebar-api.ts';
import type { S5aApi } from './s5a-api.ts';
import { openPage } from './test-page.ts';

const me = { id: 'usr_alice', name: '小艾' };
const tenant = 'tnt_belltech';
const time = '2026-12-14T01:00:00.000Z';
const agent = {
  id: 'agt_tide', tenant_id: tenant, kind: 'personal', name: '潮汐測試員', avatar: null, title: null, owner_id: me.id,
  runtime: 'bridge', model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
  capability: { summary: '假資料', skills: [], examples: [] }, home_channel_id: null, status: 'idle', template_id: null,
  created_at: time, updated_at: time, my_use: 'approve',
};
const task = (id: string, title: string, extra: Partial<AgentTask> = {}): AgentTask => ({
  id, tenant_id: tenant, request_id: 'req_' + id, agent_id: agent.id, status: 'running', summary: null, result: null, error_kind: null,
  error_message: null, run_record_id: null, created_at: time, updated_at: time,
  executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
  handoff: {
    version: 1, id: 'hnd_' + id, tenant_id: tenant, origin_user_id: me.id, hop: 1, to_agent_id: agent.id, action_level: 'A1', data_level: 'internal',
    chain: [{ kind: 'user', id: me.id }, { kind: 'agent', id: agent.id }], parent_task_id: null, request_id: 'req_' + id, created_at: time,
    task: { title, instructions: '假資料', expected_output: '' }, context: { message_ids: [], source_ids: [] },
  },
  ...extra,
});
const raise = (id: string, taskId: string, status: LevelRaise['status']): LevelRaise => ({
  id, task_id: taskId, agent_id: agent.id, origin_user_id: me.id, from_level: 'A1', to_level: 'A2', abilities: [], reason: '假資料', status,
  decided_at: status === 'pending' ? null : time, created_at: time,
});
const inAnHour = new Date(Date.now() + 3600_000).toISOString();
const approval = (id: string, taskId: string, status: Approval['status']): Approval => ({
  id, tenant_id: tenant, task_id: taskId, agent_id: agent.id, origin_user_id: me.id, action: '假動作', detail: '假資料', status,
  decided_by: null, decided_at: null, created_at: time, expires_at: inAnHour,
});
const decision = (id: string, taskId: string): DecisionCard => ({
  id, task_id: taskId, agent_id: agent.id, origin_user_id: me.id, question: '假問題',
  options: [{ id: 'one', label: '甲', detail: '' }, { id: 'two', label: '乙', detail: '' }], recommended: null, risk: '', on_timeout: 'stay',
  status: 'pending', answer: null, answered_at: null, due_at: inAnHour, created_at: time,
});
const takeover = (id: string, taskId: string): TakeoverCard => ({
  id, task_id: taskId, agent_name: agent.name, reason: 'sign_in', site_origin: 'https://example.test', note: '', state: 'waiting',
  created_at: time, expires_at: inAnHour, resolved_at: null,
});

/**
 * The server: my unfinished work (of one Agent when it is asked so), my finished work as it is sent, my raised limits and my approvals.
 * `detail`: what it answers about the Agent of the page, when the test says so.
 */
function fakeServer({ open, final = [], raises = [], approvals = [], agents = [agent], detail }: {
  open: AgentTask[]; final?: unknown[]; raises?: LevelRaise[]; approvals?: Approval[]; agents?: (typeof agent)[];
  detail?: Promise<{ id: string }>;
}) {
  const openOf = (agentId: string | null) => agentId === null ? open : open.filter(item => item.agent_id === agentId);
  const answers: Record<string, (query: URLSearchParams) => unknown> = {
    '/api/auth/get-session': () => ({ user: me, session: { activeOrganizationId: tenant } }),
    '/api/me': () => ({ user_id: me.id, tenant_id: tenant, tenant_role: 'member' }),
    '/api/agents': () => ({ items: agents }),
    ['/api/agents/' + (agents[0]?.id ?? '')]: () => detail,
    '/api/tasks': query => ({ items: query.get('state') === 'final' ? final : openOf(query.get('agent_id')) }),
    '/api/level-raises': () => ({ items: raises }),
    '/api/approvals': () => ({ items: approvals }),
    '/api/staff/messages': () => ({ items: [], has_more: false }),
  };
  vi.stubGlobal('fetch', async (path: string) => {
    const [route = '', query = ''] = path.split('?');
    const answer = await answers[route]?.(new URLSearchParams(query));
    return answer === undefined ? new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404 })
      : new Response(JSON.stringify(answer), { status: 200 });
  });
}

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens the app as main.tsx does, straight at the page of `agent` (or of the Agent `id`). `cards` are the ones that do not come from fakeServer. */
async function openAgentPage(cards: Partial<Pick<S5aApi, 'decisionCards' | 'keptApprovals' | 'takeovers'>> = {}, id = agent.id) {
  const page = openPage('#/agent/' + id);
  const { createRoot } = await import('react-dom/client');
  const { App } = await import('./app.tsx');
  const workspace = createMockWorkspace(me);
  const s5a = { ...workspace.s5a, ...cards };
  const units = createMockOrgUnits(me);
  const root = createRoot(page.root);
  close = () => { root.unmount(); };
  root.render(<App chatApi={createMockChat} s5aApi={() => s5a} membersApi={createMockMembers} noticeApi={acceptedNoticeApi}
    removalApi={null} sidebarApi={signedIn => createMockSidebar(signedIn.id)} orgUnitsApi={() => units}
    agentFoldersApi={signedIn => createMockAgentFolders(signedIn.id, () => Promise.resolve([]))} />);
  return page;
}

test('running work whose raised limit is still to be answered needs me; once it is answered it is just running', async () => {
  fakeServer({
    open: [task('tsk_ask', '等我答的工作'), task('tsk_told', '答過的工作')],
    raises: [raise('lvr_ask', 'tsk_ask', 'pending'), raise('lvr_told', 'tsk_told', 'approved')],
  });
  const page = await openAgentPage();
  await vi.waitFor(() => {
    expect(page.shown()).toMatch(/要你處理 （ 1 ）.*等我答的工作.*執行中 （ 1 ）.*答過的工作/s);
  }, 10_000);
});

test('running work needs me when it has an approval, a decision, a kept draft or a browser for me, and other running work does not', async () => {
  fakeServer({
    open: [
      task('tsk_approval', '等我核准的工作', { status: 'awaiting_approval' }), task('tsk_decision', '等我決定的工作'), task('tsk_kept', '留了草稿的工作'),
      task('tsk_takeover', '等我接手的工作'), task('tsk_none', '沒有卡的工作'), task('tsk_other', '別的 Agent 的工作', { agent_id: 'agt_other' }),
    ],
    approvals: [approval('apr_ask', 'tsk_approval', 'pending')],
  });
  const page = await openAgentPage({
    decisionCards: () => Promise.resolve([decision('dcc_ask', 'tsk_decision')]),
    keptApprovals: () => Promise.resolve([approval('apr_kept', 'tsk_kept', 'kept')]),
    takeovers: () => Promise.resolve([takeover('tko_ask', 'tsk_takeover')]),
  });
  await vi.waitFor(() => {
    expect(page.shown()).toMatch(/要你處理 （ 4 ）.*執行中 （ 1 ）.*沒有卡的工作/s);
  }, 10_000);
});

test('finished work in a state this page does not know: it says the past work cannot be read, and still lists the rest', async () => {
  fakeServer({ open: [task('tsk_open', '還在做的工作')], final: [{ ...task('tsk_new', '新狀態的工作'), status: 'a_later_state' }] });
  const page = await openAgentPage();
  await vi.waitFor(() => { expect(page.shown()).toContain('過去的工作暫時讀不到。'); }, 10_000);
  expect(page.shown()).toMatch(/執行中 （ 1 ）.*還在做的工作/s);
  expect(page.shown()).not.toContain('目前沒有。');
});

test('the page of my 幕僚 has each part once, also after it is drawn again', async () => {
  const staff = { ...agent, id: 'agt_desk', kind: 'staff', name: '幕僚' };
  let tell: (detail: { id: string }) => void = () => undefined;
  const detail = new Promise<{ id: string }>(resolve => { tell = resolve; });
  fakeServer({ open: [task('tsk_open', '還在做的工作', { agent_id: staff.id })], agents: [staff], detail });
  const page = await openAgentPage({}, staff.id);
  const times = (heading: string) => page.root.textContent.split(heading).length - 1;
  await vi.waitFor(() => { expect(page.shown()).toMatch(/和別人的 Agent 往來.*執行中 （ 1 ）.*還在做的工作/s); }, 10_000);
  // The answer about the Agent draws the page again.
  tell({ ...staff, system_prompt: '假規則', grants: null } as { id: string });
  await vi.waitFor(() => { expect(page.shown()).toContain('假規則'); }, 10_000);
  expect(times('和別人的 Agent 往來')).toBe(1);
  expect(times('它幫我做的事')).toBe(1);
});
