import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import { dmDeletedLabels } from '@brain-ripple/contracts/chat';

import type { Agent, AgentTask } from './agents-api.ts';
import { bridgeOfflineText, hiddenAgentLabel, RequestTasks, TaskCard } from './agents-views.tsx';
import { createMockAgents } from './mock-agents.ts';
import type { AgentsState } from './use-agents.ts';

const task = (over: Partial<AgentTask> = {}): AgentTask => ({
  id: 'tsk_1', tenant_id: 'tnt_x', request_id: 'req_1', agent_id: 'agt_a', status: 'running',
  summary: null, result: null, error_kind: null, error_message: null, run_record_id: null,
  created_at: '2026-12-04T01:00:00.000Z', updated_at: '2026-12-04T01:00:00.000Z',
  executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: 'claude-sonnet-5-5' },
  handoff: {
    version: 1, id: 'hnd_1', tenant_id: 'tnt_x', origin_user_id: 'usr_alice', hop: 2, to_agent_id: 'agt_a',
    chain: [{ kind: 'user', id: 'usr_alice' }, { kind: 'agent', id: 'agt_staff' }, { kind: 'agent', id: 'agt_a' }],
    action_level: 'A1', data_level: 'internal', parent_task_id: null, request_id: 'req_1', created_at: '2026-12-04T01:00:00.000Z',
    task: { title: '整理驗收清單', instructions: '整理驗收清單', expected_output: '' },
    context: { message_ids: [], source_ids: [] },
  },
  ...over,
});
const agent = (id: string, name: string, kind: Agent['kind'] = 'personal') => ({ id, name, kind, owner_id: 'usr_alice' }) as Agent;

/** What is on screen with every line closed, and what only shows once a line is opened. */
function split(html: string) {
  let depth = 0, inSummary = false, closed = '', opened = '';
  for (const part of html.split(/(<details[^>]*>|<\/details>|<summary[^>]*>|<\/summary>)/)) {
    if (part.startsWith('<details')) depth++;
    else if (part === '</details>') depth--;
    else if (part.startsWith('<summary')) inSummary = true;
    else if (part === '</summary>') inSummary = false;
    else if (depth === 0 || (depth === 1 && inSummary)) closed += part;
    else opened += part;
  }
  return { closed, opened };
}
const card = (over: Partial<AgentTask> = {}) => split(renderToStaticMarkup(<TaskCard task={task(over)} agentName="研究助理"
  agent={agent('agt_a', '研究助理')} onCancel={vi.fn()} />));

test('a task is one line: picture, title, Agent, state and 停止; the rest shows once it is opened', () => {
  const { closed, opened } = card({ data_level: 'confidential', result: '很長的結果' });
  for (const shown of ['data-avatar=', '整理驗收清單', '研究助理・', '>執行中</span>', '>停止</button>']) expect(closed).toContain(shown);
  for (const folded of ['來源', '實際模型', 'claude-sonnet-5-5', 'A1 · 機密', '個人 AI 帳號', '看完整結果']) {
    expect(closed).not.toContain(folded);
    expect(opened).toContain(folded);
  }
});

test('a failure, a refusal and every wait say why without opening the line', () => {
  expect(card({ status: 'failed', error_kind: 'quota', error_message: '額度用完' }).closed).toContain('失敗：額度用完');
  expect(card({ status: 'blocked_policy', error_kind: 'data_policy' }).closed).toContain('被政策擋下：資料等級不允許這個 AI 帳號處理');
  expect(card({ status: 'waiting_bridge' }).closed).toContain(bridgeOfflineText);
  expect(card({ status: 'waiting_quota' }).closed).toContain('本機 AI 額度用完，稍後會自動重試。');
  expect(card({ status: 'awaiting_approval' }).closed).toContain('等待你核准 A3 動作。');
});

test('work that may control my computer says so beside its 停止; not marked, or over, it says nothing about it', () => {
  const marked = card({ computer_use_possible: true }).closed;
  expect(marked).toContain('可以操作你的電腦');
  expect(marked).toContain('>停止</button>');
  for (const over of [{}, { computer_use_possible: false }, { computer_use_possible: true, status: 'stopped' }] as const) {
    const { closed, opened } = card(over);
    expect(closed + opened).not.toMatch(/操作你的電腦|在操作/);
  }
});

test('work that was taken over says so without opening the line, on the new task and on the old one', () => {
  expect(card({ taken_over_from_user_id: 'usr_gone' }).closed).toContain('接手自 同事');
  expect(card({ status: 'cancelled', taken_over_by: 'usr_gone' }).closed).toContain('同事 接手了你交辦的工作。');
});

test('the step of a running task (under its title, never an empty one), the summary of a finished one and text that was left out show without opening the line', () => {
  const step = card({ progress: '正在讀第 3 份' }).closed;
  expect(step).toContain('正在讀第 3 份');
  expect(step.indexOf('正在讀第 3 份')).toBeLessThan(step.indexOf('>停止</button>'));
  expect(card().closed).not.toContain('目前進度');
  const done = card({ status: 'succeeded', progress: '正在讀第 3 份', summary: '整理好 5 項', context_deleted: true, context_note: '有 2 則訊息沒有帶入' }).closed;
  for (const shown of ['整理好 5 項', dmDeletedLabels.taskContext, '有 2 則訊息沒有帶入']) expect(done).toContain(shown);
  expect(done).not.toContain('目前進度');
  expect(done).not.toContain('>停止</button>');
});

test('an Agent I cannot see: no picture, and opening the line shows no model and no result', () => {
  const hidden = task({ status: 'succeeded', hidden: true, agent_id: hiddenAgentId,
    executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null } });
  const { closed, opened } = split(renderToStaticMarkup(<TaskCard task={hidden} agentName={hiddenAgentLabel} />));
  expect(closed).toContain(hiddenAgentLabel);
  expect(closed).not.toContain('data-avatar=');
  expect(opened).toContain('<dt>實際模型</dt><dd>—</dd>');
  expect(opened).not.toContain('看完整結果');
});

test('one request: how many tasks and 全部取消 are on top, then one line per task', () => {
  const known = [agent('agt_staff', '幕僚 Agent', 'staff'), agent('agt_a', '研究助理'), agent('agt_b', '寫作助理')];
  const state = { agents: known, agentMap: new Map(known.map(item => [item.id, item])), tasks: new Map(), openTasks: [],
    remember: vi.fn(), report: vi.fn(), api: createMockAgents({ id: 'usr_alice', name: 'Alice' }) } as unknown as AgentsState;
  const html = renderToStaticMarkup(<RequestTasks agents={state} requestId="req_1"
    tasks={[task(), task({ id: 'tsk_2', agent_id: 'agt_b', status: 'succeeded' })]} />);
  const { closed } = split(html);
  expect(closed).toContain('同一則請求 · 2 項工作，1 項還沒結束');
  expect(closed).toContain('全部取消');
  expect(closed.indexOf('全部取消')).toBeLessThan(closed.indexOf('研究助理・'));
  expect(html.match(/<details class="work-row">/g)).toHaveLength(2);
  expect(closed.match(/data-avatar=/g)).toHaveLength(2);
});
