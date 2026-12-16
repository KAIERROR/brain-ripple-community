import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import { dmCutNotice, dmReply, dmReplyMax } from '@brain-ripple/contracts/dm';

import type { AgentTask } from './agents-api.ts';
import { hasFullResult, TaskCard } from './agents-views.tsx';
import { CutReply } from './agent-thread/agent-dm.tsx';

const long = '開頭（假資料）' + '長'.repeat(9000) + 'S6P75END';
const task = (over: Partial<AgentTask> = {}): AgentTask => ({
  id: 'tsk_s6p75', tenant_id: 'ten_demo', request_id: 'req_s6p75', agent_id: 'agt_writer', status: 'succeeded',
  handoff: {
    from_user_id: 'usr_me', to_agent_id: 'agt_writer', action_level: 'A1', data_level: 'internal', hop: 1,
    task: { title: '很長的答案', instructions: '給我很長的答案', expected_output: '' },
    entry: { kind: 'agent_dm', agent_id: 'agt_writer' },
  },
  executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: 'sonnet' },
  summary: '很長的答案（摘要）', result: long, error_kind: null, error_message: null, run_record_id: null,
  created_at: '2026-12-11T00:00:00.000Z', updated_at: '2026-12-11T00:00:00.000Z',
  ...over,
} as AgentTask);

test('a card whose work holds more than its summary offers 看完整結果, and converts the result only once opened', () => {
  const html = renderToStaticMarkup(<TaskCard task={task()} agentName="寫作助理" />);
  expect(html).toContain('<summary>看完整結果</summary>');
  expect(html).toContain('data-full-result="tsk_s6p75"');
  // Not converted until opened: a list of finished cards does not render every 20,000 character result.
  expect(html).not.toContain('S6P75END');
});

test('nothing longer to show, or a work the reader cannot read (hidden: no result), gives no button', () => {
  const same = renderToStaticMarkup(<TaskCard task={task({ result: '很長的答案（摘要）' })} agentName="寫作助理" />);
  expect(same).not.toContain('看完整結果');
  const hidden = renderToStaticMarkup(<TaskCard agentName="@Agent"
    task={task({ hidden: true, agent_id: hiddenAgentId, result: null, summary: null })} />);
  expect(hidden).not.toContain('看完整結果');
  expect(hidden).not.toContain('S6P75END');
  const running = renderToStaticMarkup(<TaskCard task={task({ status: 'running', result: null, summary: null })} agentName="寫作助理" />);
  expect(running).not.toContain('看完整結果');
});

test('a cut reply: 「工作」 in the notice is a button to the whole result right below; the notice is not repeated', () => {
  const body = dmReply(long);
  expect(body.length).toBeLessThanOrEqual(dmReplyMax);
  expect(body.endsWith(dmCutNotice)).toBe(true);
  expect(hasFullResult(task(), body)).toBe(true);
  const html = renderToStaticMarkup(<CutReply body={body} task={task()} />);
  expect(html).toContain('……內容過長，完整結果請看<button type="button" class="link">工作</button>。');
  expect(html.match(/內容過長/g)).toHaveLength(1);
  expect(html).toContain('<summary>看完整結果</summary>');
  // The reply itself stops before the end; the end is only in the work.
  expect(html).not.toContain('S6P75END');
});

test('a reply that fits is not cut and the work holds nothing longer to open', () => {
  expect(dmReply('短的回答')).toBe('短的回答');
  expect(hasFullResult(task({ result: '短的回答' }), '短的回答')).toBe(false);
});

test('a handoff reply over the limit only because of 「@Agent 回答：」 still offers the whole result', () => {
  // The result alone fits (7,994 characters); the prefix the server adds pushes the message over 8,000.
  const result = '交接（假資料）' + '長'.repeat(7987);
  const body = dmReply('@[寫作助理](agt_writer) 回答：\n' + result);
  expect(body.endsWith(dmCutNotice)).toBe(true);
  expect(result.length).toBeLessThan(body.length);
  expect(hasFullResult(task({ result }), null)).toBe(true);
  const html = renderToStaticMarkup(<CutReply body={body} task={task({ result })} />);
  expect(html).toContain('<button type="button" class="link">工作</button>');
  expect(html).toContain('<summary>看完整結果</summary>');
  // No result (another person's or a hidden Agent's work): still nothing to open.
  expect(hasFullResult(task({ result: null }), null)).toBe(false);
  expect(hasFullResult(task({ result: '' }), null)).toBe(false);
});
