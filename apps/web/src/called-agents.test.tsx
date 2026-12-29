import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, test, vi } from 'vitest';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import type { Member, Message } from '@brain-ripple/contracts/chat';

import type { Agent, AgentsApi, AgentTask } from './agents-api.ts';
import { hiddenAgentLabel } from './agents-views.tsx';
import { calledTasks, CalledAgents } from './called-agents.tsx';
import type { CalledAgentsState } from './called-agents.tsx';
import { createMockAgents } from './mock-agents.ts';
import { createMockChat } from './mock-chat.ts';
import { openPage } from './test-page.ts';
import type { ChatState } from './use-chat.ts';

// React looks for a page when it loads, so a test that presses loads it after openPage.
beforeEach(() => { vi.resetModules(); });

const me: Member = { id: 'usr_me', name: '我', image: null };
const bob: Member = { id: 'usr_bob', name: 'Bob', image: null };
const names = new Map(Object.entries({ agt_a: '研究助理', agt_b: '寫作助理' }).map(([id, name]) => [id, { id, name } as Agent]));

const task = (over: Partial<AgentTask> = {}, handoff: Partial<AgentTask['handoff']> = {}): AgentTask => ({
  id: 'tsk_1', tenant_id: 'tnt_x', request_id: 'req_1', agent_id: 'agt_a', status: 'running',
  summary: null, result: null, error_kind: null, error_message: null, run_record_id: null,
  created_at: '2026-12-04T01:00:00.000Z', updated_at: '2026-12-04T01:00:00.000Z',
  executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
  handoff: {
    version: 1, id: 'hnd_1', tenant_id: 'tnt_x', origin_user_id: me.id, hop: 1, to_agent_id: 'agt_a',
    chain: [{ kind: 'user', id: me.id }, { kind: 'agent', id: 'agt_a' }],
    entry: { kind: 'channel', channel_id: 'chn_1', topic: '一般', message_id: 'msg_1' },
    action_level: 'A1', data_level: 'internal', parent_task_id: null, request_id: 'req_1', created_at: '2026-12-04T01:00:00.000Z',
    task: { title: '不該出現的標題', instructions: '不該出現的標題', expected_output: '' },
    context: { message_ids: ['msg_1'], source_ids: [] },
    ...handoff,
  },
  ...over,
});
const hidden = (id: string) => task({ id, agent_id: hiddenAgentId, hidden: true }, { to_agent_id: hiddenAgentId });

function agentsWith(tasks: readonly AgentTask[], api: AgentsApi = createMockAgents(me)): CalledAgentsState {
  return { agentMap: names, api, remember: vi.fn(), report: vi.fn(), tasks: new Map(tasks.map(item => [item.id, item])) };
}

/** The rows under msg_1, each as its words: the Agent, how it stands, and 停止 when it has the button. */
function rows(...tasks: AgentTask[]) {
  const html = renderToStaticMarkup(<CalledAgents agents={agentsWith(tasks)} tasks={calledTasks(tasks, me.id).get('msg_1') ?? []} />);
  return [...html.matchAll(/<li>(.*?)<\/li>/g)].map(([, row = '']) => [...row.matchAll(/>([^<]+)</g)].map(([, words]) => words));
}

test('each task state has its one word, and a task of another message or a sub-task has no row', () => {
  const states: Record<AgentTask['status'], string[]> = {
    queued: ['排隊', '停止'], waiting_bridge: ['等你的電腦上線', '停止'], waiting_quota: ['等額度', '停止'], running: ['執行中', '停止'],
    awaiting_approval: ['等你核准', '停止'], awaiting_decision: ['等你決定', '停止'], on_hold: ['等你決定', '停止'],
    succeeded: [], failed: ['失敗'], blocked_policy: ['失敗'], cancelled: ['已停止'], stopped: ['已停止'],
  };
  for (const [status, words] of Object.entries(states) as [AgentTask['status'], string[]][]) {
    // Nothing else of the task is on the row: not its title, and not why it failed.
    expect(rows(task({ status, error_message: '不該出現的錯誤' })), status).toEqual(words.length > 0 ? [['研究助理', ...words]] : []);
  }
  const channel = { kind: 'channel', channel_id: 'chn_1', topic: '一般' } as const;
  expect(rows(
    task(),
    task({ id: 'tsk_2' }, { entry: { ...channel, message_id: 'msg_2' } }),
    task({ id: 'tsk_3' }, { entry: { kind: 'agent_dm', agent_id: 'agt_a' } }),
    task({ id: 'tsk_4', agent_id: 'agt_b' }, { hop: 2, parent_task_id: 'tsk_1' }),
  )).toEqual([['研究助理', '執行中', '停止']]);
});

test('a hidden task shows the generic name, never the name seen before', () => {
  expect(rows(task())).toEqual([['研究助理', '執行中', '停止']]);
  expect(rows(hidden('tsk_1'))).toEqual([[hiddenAgentLabel, '執行中', '停止']]);
});

test('only the asker has a row and its stop button', () => {
  const askedBy = (id: string) => task({}, { chain: [{ kind: 'user', id }, { kind: 'agent', id: 'agt_a' }] });
  expect(rows(askedBy(me.id))).toEqual([['研究助理', '執行中', '停止']]);
  expect(rows(askedBy(bob.id))).toEqual([]);
});

test('two hidden Agents are two rows', () => {
  const row = [hiddenAgentLabel, '執行中', '停止'];
  expect(rows(hidden('tsk_5'), hidden('tsk_6'))).toEqual([row, row]);
});

test('a task a colleague took over says so and has no stop button', () => {
  expect(rows(task({ status: 'cancelled', taken_over_by: bob.id }))).toEqual([['研究助理', '已由同事接手']]);
});

/** The rows of one running task on a page, drawn again whenever a task is kept, as the app does. */
async function pageWithTask() {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { CalledAgents: Rows } = await import('./called-agents.tsx');
  const { ApiFailure } = await import('./api.ts');
  const root = createRoot(page.root);
  const api = createMockAgents(me);
  const agents = agentsWith([], api);
  const draw = (item: AgentTask) => { root.render(<Rows agents={{ ...agents, remember: draw }} tasks={[item]} />); };
  draw(task());
  await vi.waitFor(() => { expect(page.shown()).toContain('執行中'); });
  return { page, root, api, ApiFailure };
}

test('stopping work that has just ended reads that task again and shows how it ended, not an error', async () => {
  const { page, root, api, ApiFailure } = await pageWithTask();
  try {
    const cancel = vi.spyOn(api, 'cancelTask').mockRejectedValue(new ApiFailure(409));
    const read = vi.spyOn(api, 'task').mockResolvedValue(task({ status: 'failed' }));
    page.press('停止工作：研究助理');
    await vi.waitFor(() => { expect(cancel).toHaveBeenCalledWith('tsk_1'); });
    await vi.waitFor(() => { expect(page.root.textContent).toBe('研究助理失敗'); });
    expect(read).toHaveBeenCalledExactlyOnceWith('tsk_1');
  } finally {
    root.unmount();
  }
});

test('a stop that did not go through says so, and the button can be pressed again', async () => {
  const { page, root, api, ApiFailure } = await pageWithTask();
  try {
    const problem = new ApiFailure(500);
    const cancel = vi.spyOn(api, 'cancelTask').mockRejectedValueOnce(problem).mockResolvedValueOnce(task({ status: 'cancelled' }));
    page.press('停止工作：研究助理');
    await vi.waitFor(() => { expect(page.root.textContent).toBe('研究助理執行中停止' + problem.message); });
    page.press('停止工作：研究助理');
    await vi.waitFor(() => { expect(page.root.textContent).toBe('研究助理已停止'); });
    expect(cancel).toHaveBeenCalledTimes(2);
  } finally {
    root.unmount();
  }
});

test("a channel has the rows under one's own message, and none under what an Agent wrote", async () => {
  const page = openPage('#/');
  const { createRoot } = await import('react-dom/client');
  const { Conversation } = await import('./conversation.tsx');
  const api = createMockChat(me);
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  const written: Message = {
    id: 'msg_1', channel_id: channel.id, topic: '一般', body: '請幫忙整理', author_id: me.id, mentions: [], created_at: '2026-12-01T01:00:00.000Z',
    edited_at: null, kind: 'user', via_agent_id: null, deleted_at: null, deleted_by: null, files: [], refs: [],
  };
  const byAgent: Message = { ...written, id: 'msg_2', body: '整理好了', kind: 'agent_message' };
  vi.spyOn(api, 'messages').mockResolvedValue({ items: [written, byAgent], has_more: false });
  const chat: ChatState = {
    me: me.id, members: [me, bob], memberMap: new Map([[me.id, me], [bob.id, bob]]), channels: [channel], dms: [], listed: true,
    unread: new Map(), status: 'open', resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined,
    refresh: vi.fn(), markRead: vi.fn(() => Promise.resolve()), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  const agents = agentsWith([
    task(),
    task({ id: 'tsk_2', agent_id: 'agt_b' }, { entry: { kind: 'channel', channel_id: channel.id, topic: '一般', message_id: 'msg_2' } }),
  ]);
  const root = createRoot(page.root);
  try {
    // Archived, so that there is no message box, which needs a real browser.
    root.render(<Conversation api={api} chat={chat} kind="channel" id={channel.id} title={channel.name} onTopic={vi.fn()}
      agents={agents} closed="這個頻道已封存。" />);
    await vi.waitFor(() => { expect(page.root.textContent).toContain('整理好了'); });
    expect(page.root.textContent).toMatch(/請幫忙整理\s*研究助理執行中停止/);
    expect(page.root.textContent).not.toContain('寫作助理');
  } finally {
    root.unmount();
  }
});
