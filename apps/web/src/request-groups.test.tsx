import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { ApiFailure } from './api.ts';
import type { Agent, AgentTask, StaffMessage } from './agents-api.ts';
import { AgentWork, RequestTasks, SummaryView, TaskCard, taskReason } from './agents-views.tsx';
import { createMockAgents } from './mock-agents.ts';
import { cancelAll, groupByRequest, parseSummary } from './request-groups.ts';
import type { AgentsState } from './use-agents.ts';
import { newerTask } from './use-agents.ts';

const time = (minute: number) => `2026-12-04T01:${String(minute).padStart(2, '0')}:00.000Z`;
function task(id: string, agentId: string, extra: { request?: string; status?: AgentTask['status']; parent?: string; minute?: number;
  asker?: string; error?: AgentTask['error_kind']; message?: string } = {}): AgentTask {
  const hop = extra.parent ? 3 : 2;
  return {
    id, tenant_id: 'tnt_x', request_id: extra.request ?? 'req_1', agent_id: agentId, status: extra.status ?? 'running',
    summary: null, result: null, error_kind: extra.error ?? null, error_message: extra.message ?? null, run_record_id: null,
    created_at: time(extra.minute ?? 0), updated_at: time(extra.minute ?? 0),
    executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
    handoff: {
      version: 1, id: 'hnd_' + id, tenant_id: 'tnt_x', origin_user_id: extra.asker ?? 'usr_alice', hop, to_agent_id: agentId,
      chain: [{ kind: 'user', id: extra.asker ?? 'usr_alice' }, { kind: 'agent', id: 'agt_staff' }, { kind: 'agent', id: agentId }],
      action_level: 'A0', data_level: 'internal', parent_task_id: extra.parent ?? null, request_id: extra.request ?? 'req_1',
      created_at: time(extra.minute ?? 0),
      task: { title: '整理驗收', instructions: '整理驗收', expected_output: '' },
      context: { message_ids: [], source_ids: [] },
    },
  };
}
const agent = (id: string, name: string, kind: Agent['kind'] = 'personal') => ({ id, name, kind, owner_id: 'usr_alice' }) as Agent;
function state(agents: Agent[], extra: Partial<AgentsState> = {}) {
  return {
    agents, agentMap: new Map(agents.map(item => [item.id, item])), tasks: new Map(), openTasks: [],
    remember: vi.fn(), report: vi.fn(), api: createMockAgents({ id: 'usr_alice', name: 'Alice' }), ...extra,
  } as unknown as AgentsState;
}
const known = [agent('agt_staff', '幕僚 Agent', 'staff'), agent('agt_a', '研究'), agent('agt_b', '設計'), agent('agt_c', '開發')];

test('tasks of one request are grouped, parents before handoffs, newest request first', () => {
  const groups = groupByRequest([
    task('t4', 'agt_a', { request: 'req_2', minute: 9 }),
    task('t3', 'agt_c', { parent: 't1', minute: 5 }),
    task('t2', 'agt_b', { minute: 2 }),
    task('t1', 'agt_a', { minute: 1 }),
  ]);
  expect(groups.map(group => group.requestId)).toEqual(['req_2', 'req_1']);
  expect(groups[1]?.tasks.map(item => item.id)).toEqual(['t1', 't2', 't3']);
});

test('「全部取消」 goes parents first and treats 409 (already ended, e.g. cancelled with its parent) as done', async () => {
  const calls: string[] = [];
  const ended = task('child', 'agt_c', { parent: 'p', status: 'cancelled' });
  const api = {
    cancelTask: vi.fn((id: string) => {
      calls.push(id);
      return id === 'child' ? Promise.reject(new ApiFailure(409)) : Promise.resolve(task(id, 'agt_a', { status: 'cancelled' }));
    }),
    task: vi.fn(() => Promise.resolve(ended)),
  };
  const remember = vi.fn();
  await cancelAll(api, [
    task('child', 'agt_c', { parent: 'p', minute: 3 }), task('done', 'agt_b', { status: 'succeeded' }),
    task('sibling', 'agt_b', { minute: 2 }), task('p', 'agt_a', { minute: 1 }),
  ], remember, Promise.resolve());
  expect(calls).toEqual(['p', 'sibling', 'child']);
  expect(remember).toHaveBeenCalledWith(ended);
  expect(remember).toHaveBeenCalledTimes(3);
});

test('「全部取消」 keeps going after another failure and reports it at the end', async () => {
  const api = {
    cancelTask: vi.fn((id: string) => id === 'a' ? Promise.reject(new ApiFailure(429)) : Promise.resolve(task(id, 'agt_b', { status: 'cancelled' }))),
    task: vi.fn(),
  };
  await expect(cancelAll(api, [task('a', 'agt_a', { minute: 1 }), task('b', 'agt_b', { minute: 2 })], vi.fn(), Promise.resolve())).rejects.toBeInstanceOf(ApiFailure);
  expect(api.cancelTask).toHaveBeenCalledTimes(2);
});

test('a request card group shows 全部取消 only to the asker and only while something is open', () => {
  const open = [task('t1', 'agt_a', { minute: 1 }), task('t2', 'agt_b', { minute: 2, status: 'succeeded' })];
  const mine = renderToStaticMarkup(<RequestTasks agents={state(known)} requestId="req_1" tasks={open} />);
  expect(mine).toContain('data-request="req_1"');
  expect(mine).toContain('同一則請求 · 2 項工作，1 項還沒結束');
  expect(mine).toContain('全部取消');
  expect(mine.match(/data-task=/g)).toHaveLength(2);
  const someoneElse = open.map(item => ({ ...item, handoff: { ...item.handoff, chain: [{ kind: 'user' as const, id: 'usr_bob' }] } }));
  const notMine = renderToStaticMarkup(<RequestTasks agents={state(known)} requestId="req_1" tasks={someoneElse} />);
  expect(notMine).not.toContain('全部取消');
  expect(notMine).not.toContain('>停止</button>');
  const finished = renderToStaticMarkup(<RequestTasks agents={state(known)} requestId="req_1"
    tasks={open.map(item => ({ ...item, status: 'succeeded' as const }))} />);
  expect(finished).toContain('都已結束');
  expect(finished).not.toContain('全部取消');
  const single = renderToStaticMarkup(<RequestTasks agents={state(known)} requestId="req_9" tasks={[task('t9', 'agt_a', { request: 'req_9' })]} />);
  expect(single).not.toContain('全部取消');
  expect(single).toContain('>停止</button>');
});

test('home 「Agent 工作」 shows one group per request', () => {
  const openTasks = [task('t3', 'agt_c', { request: 'req_2', minute: 3 }), task('t2', 'agt_b', { minute: 2 }), task('t1', 'agt_a', { minute: 1 })];
  const html = renderToStaticMarkup(<AgentWork agents={state(known, { openTasks, approvals: [] })} subscribe={() => () => undefined} />);
  expect(html.match(/data-request=/g)).toHaveLength(2);
  expect(html.indexOf('data-request="req_2"')).toBeLessThan(html.indexOf('data-request="req_1"'));
  expect(html).toContain('同一則請求 · 2 項工作');
});

const summaryMessage = (body: string, extra: Partial<StaffMessage> = {}): StaffMessage => ({
  id: 'stm_1', owner_id: 'usr_alice', role: 'staff', body, task_id: null, approval_id: null, request_id: 'req_1',
  created_at: time(9), ...extra,
});
const serverSummary = [
  '這次交辦的 3 項工作都結束了（完成 1 項）：',
  '- @[研究](agt_a)：完成。整理好 5 項。內含句點',
  '- @[設計](agt_b)：失敗。交接回到已在鏈上的 Agent',
  '- @[秘密專案](agt_hidden)：已取消',
].join('\n');

test('the 幕僚 summary is read per Agent; Agents I cannot see are counted, not named', () => {
  const summary = parseSummary(summaryMessage(serverSummary));
  expect(summary?.entries).toEqual([
    { agentId: 'agt_a', name: '研究', status: '完成', detail: '整理好 5 項。內含句點' },
    { agentId: 'agt_b', name: '設計', status: '失敗', detail: '交接回到已在鏈上的 Agent' },
    { agentId: 'agt_hidden', name: '秘密專案', status: '已取消', detail: '' },
  ]);
  if (!summary) throw new Error('expected a summary');
  const html = renderToStaticMarkup(<SummaryView agents={state(known)} summary={summary} />);
  expect(html).toContain('這次交辦的 3 項工作都結束了（完成 1 項）');
  expect(html).toContain('研究');
  expect(html).toContain('交接回到已在鏈上的 Agent');
  expect(html).toContain('另有 1 個 Agent 你目前沒有使用權限');
  expect(html).not.toContain('秘密專案');
  expect(html).not.toContain('agt_hidden');
});

test('only the request summary is treated as one; dispatch replies and other text stay plain', () => {
  expect(parseSummary(summaryMessage(serverSummary, { task_id: 'tsk_1' }))).toBeNull();
  expect(parseSummary(summaryMessage(serverSummary, { request_id: null }))).toBeNull();
  expect(parseSummary(summaryMessage(serverSummary, { role: 'user' }))).toBeNull();
  expect(parseSummary(summaryMessage('有 1 個 Agent 找不到或你沒有使用權限，沒有分派。'))).toBeNull();
  expect(parseSummary(summaryMessage('這次交辦的 2 項工作都結束了：\n隨便一行'))).toBeNull();
});

test('is_summary decides, not the text; without it (older servers) the old guess stays', () => {
  // Marked: read even if the heading wording changes one day; a marked message whose lines do not parse stays plain.
  const reworded = serverSummary.replace('這次交辦的 3 項工作都結束了', '三項工作結束');
  expect(parseSummary(summaryMessage(reworded, { is_summary: true }))?.entries).toHaveLength(3);
  expect(parseSummary(summaryMessage('三項工作結束：\n隨便一行', { is_summary: true }))).toBeNull();
  // Not marked: never a summary, even in the summary's exact shape.
  expect(parseSummary(summaryMessage(serverSummary, { is_summary: false }))).toBeNull();
  // No field: recognised by request_id, no task and the heading, as before.
  expect(parseSummary(summaryMessage(serverSummary))?.entries).toHaveLength(3);
  expect(parseSummary(summaryMessage(reworded))).toBeNull();
});

test('loop and fanout_limit read in plain Chinese and never echo the executor message', () => {
  const loop = task('t1', 'agt_a', { status: 'failed', error: 'loop', message: '交接給 agt_hidden 被拒絕。' });
  expect(taskReason(loop)).toBe('失敗：交接回到這條鏈上已經出現過的 Agent，為避免繞圈而停止');
  const fan = task('t2', 'agt_a', { status: 'failed', error: 'fanout_limit', message: '交接給 agt_hidden 被拒絕。' });
  expect(taskReason(fan)).toContain('超過一次交辦的數量上限');
  const html = renderToStaticMarkup(<TaskCard task={fan} agentName="研究" />);
  expect(html).not.toContain('agt_hidden');
  expect(taskReason(task('t3', 'agt_a', { status: 'failed', error: 'quota', message: 'Claude 額度用完' }))).toBe('失敗：Claude 額度用完');
});

test('FAKE API summary matches the server shape the UI parses', async () => {
  vi.useFakeTimers();
  const api = createMockAgents({ id: 'usr_alice', name: 'Alice' }, { stepMs: 10 });
  const listed = await api.agents();
  const targets = listed.filter(item => item.kind !== 'staff').slice(0, 2);
  const result = await api.staffRequest({ body: targets.map(item => `@[${item.name}](${item.id})`).join(' ') + ' 整理' });
  expect(result.tasks).toHaveLength(2);
  expect(await api.requestTasks(result.message.request_id ?? '')).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(200);
  const page = await api.staffMessages();
  const summaries = page.items.map(parseSummary).filter(Boolean);
  expect(summaries).toHaveLength(1);
  expect(summaries[0]?.entries.map(entry => entry.agentId)).toEqual(targets.map(item => item.id));
  vi.useRealTimers();
});

test('a late REST read never moves a task back behind a newer live update', () => {
  const running = { ...task('t1', 'agt_a', { status: 'running', minute: 1 }) };
  const done = { ...task('t1', 'agt_a', { status: 'succeeded', minute: 2 }) };
  expect(newerTask(done, running)).toBe(done);
  expect(newerTask(running, done)).toBe(done);
  expect(newerTask(undefined, running)).toBe(running);
  const sameTimeOpen = { ...running, updated_at: done.updated_at };
  expect(newerTask(done, sameTimeOpen)).toBe(done);
});
