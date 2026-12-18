import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { claimResponse } from '@brain-ripple/contracts/bridge';
import { taskRemovedLabel as label } from '@brain-ripple/contracts/dm';
import type { DbTransaction } from '../src/db.ts';
import { tablesWith as scan } from './removed-text.ts';
import type { startWorld } from './s6p-08-world.ts';

/** A world started with the staff assistant planning with AI: startWorld(label, { orchestration: { staffAiPlan: true } }). */
export type World = Awaited<ReturnType<typeof startWorld>>;

export interface Item { agent_id: string; instructions: string; level: string; task_id?: string }
export interface Plan { id: string; request_id: string; status: string; plan_task_id: string; summary: string | null; items: Item[] }

export const fake = (name: string) => 'FAKE-PII-' + name + '-' + randomUUID().slice(0, 8);

/** A company where kai's staff assistant plans with AI. Its Agents wait for a Bridge, so no run quotes its instructions. */
export async function planCompany(world: World) {
  const t = await world.tenant({ kai: 'core', amy: 'inner' });
  const own = async (name: string) => agentDetail.parse(await t.ok(t.call('kai', '/agents', {
    kind: 'personal', runtime: 'bridge', name, system_prompt: '你是測試 Agent。', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '活動企劃', skills: ['活動企劃'], examples: [] },
  }), 201));
  const agents = [await own('企劃助理'), await own('文案助理')];
  const bridge = await t.bridge('kai');
  const plan = async (requestId: string, from: typeof world.admin | DbTransaction = world.admin) =>
    (await sql<Plan>`select * from staff_plans where tenant_id = ${t.tenantId} and request_id = ${requestId}`.execute(from)).rows[0];
  const running: string[] = [];
  /** The staff assistant is asked, and the Bridge takes the plan task. */
  const ask = async (level?: 'A3') => {
    const beat = await bridge.send('/heartbeat', { accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }],
      running_task_ids: running, features: ['staff_plan_v1'] });
    assert.equal(beat.status, 200, beat.text);
    const asked = await t.askStaff('kai', '請安排這週的活動企劃', level ? { action_level: level } : {});
    const requestId = asked.message.request_id;
    assert.ok(requestId);
    const claimed = await bridge.send('/claim', {});
    assert.equal(claimed.status, 200, claimed.text);
    const job = claimResponse.parse(claimed.json).task;
    assert.ok(job?.staff_plan, 'the plan task was claimed');
    running.push(job.task_id);
    return { requestId, taskId: job.task_id };
  };
  /** The AI answers with a summary and one part for each Agent. */
  const answer = async ({ requestId, taskId }: Awaited<ReturnType<typeof ask>>) => {
    const words = { summary: fake('summary'), parts: [fake('first'), fake('second')] };
    const text = JSON.stringify({ summary: words.summary,
      targets: agents.map((agent, index) => ({ agentId: agent.id, instructions: words.parts[index] })) });
    const done = await bridge.send('/tasks/' + taskId + '/complete',
      { status: 'succeeded', text, summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(done.status, 204, done.text);
    running.splice(running.indexOf(taskId), 1);
    return { requestId, taskId, words, texts: [words.summary, ...words.parts] };
  };
  const planned = async (level?: 'A3') => answer(await ask(level));
  /** The work the plan sent out: all but the words an Agent wrote, and those words. */
  const sent = async (requestId: string, from: typeof world.admin | DbTransaction = world.admin) => (await sql<{ id: string; status: string;
    title: string; instructions: string }>`select t.id, t.status, h.body->'task'->>'title' as title,
      h.body->'task'->>'instructions' as instructions
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${t.tenantId} and t.request_id = ${requestId} and t.origin <> 'staff_plan' order by t.id`.execute(from)).rows;
  const remove = (taskId: string) => t.ok(t.call('kai', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' }), 200);
  const tablesWith = (text: string, from: typeof world.admin | DbTransaction = world.admin) => scan(from, t.tenantId, text);
  return { t, plan, ask, answer, planned, sent, remove, tablesWith };
}

/** The plan as it must be afterwards: the same row, with the label for the words and nothing else. */
export const cleared = (plan: Plan) => ({ ...plan, summary: label, items: plan.items.map((item) => ({ ...item, instructions: label })) });
