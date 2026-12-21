import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { staffPlanConfirmResult, staffPlanList, staffPlanRecord } from '@brain-ripple/contracts/a2a';
import type { StaffPlanProposal } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { claimResponse, eventsResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { paymentVerifyResponse } from '@brain-ripple/contracts/takeover-payment';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { attended } from '../src/attended.ts';
import { withSession } from '../src/db.ts';
import { Orchestrator, readTaskRow } from '../src/orchestration.ts';
import { staffPlanExpiredText } from '../src/staff-plan-dispatch.ts';
import { sweepStaffPlans } from '../src/staff-plan.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { startWorld } from './s6p-08-world.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
before(async () => {
  world = await startWorld('staff-plan', { orchestration: { staffAiPlan: true } });
});
after(async () => { await world.close(); });

type Tenant = Awaited<ReturnType<typeof world.tenant<'kai' | 'ben' | 'amy'>>>;
type Who = 'kai' | 'ben' | 'amy';
const ask = '幫我整理這週的活動企劃，交給適合的同事';
const accounts = [{ engine: 'claude', account: 'personal', models: ['sonnet'] }, { engine: 'claude', account: 'company', models: ['sonnet'] }];
const shop = 'https://shop.example.test';
const card = { summary: '活動企劃與行銷文案', skills: ['活動企劃'], examples: [] };

/** An Agent of `who` with this capability card. */
async function own(t: Tenant, who: Who, name: string, runtime: 'bridge' | 'cloud' = 'cloud') {
  return agentDetail.parse(await t.ok(t.call(who, '/agents', {
    kind: 'personal', runtime, name, system_prompt: '你是測試 Agent。', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: card,
  }), 201));
}

async function company() {
  const t = await world.tenant({ kai: 'core', ben: 'core', amy: 'inner' });
  const marketing = await t.company('kai', { position: 'outer', runtime: 'cloud', extra: { name: '行銷 Agent', capability: card } });
  const helper = await own(t, 'kai', '企劃助理');
  const mailer = await own(t, 'kai', '對外寄信 Agent', 'bridge');
  return { t, marketing, helper, mailer };
}

/** A Bridge of `who` with staff_plan_v1. */
async function planBridge(t: Tenant, who: Who) {
  const bridge = await t.bridge(who);
  const beat = async () => {
    const beaten = await bridge.send('/heartbeat', { accounts, running_task_ids: [], features: ['staff_plan_v1'] });
    assert.equal(beaten.status, 200, beaten.text);
  };
  await beat();
  return {
    beat,
    async claim() {
      const claimed = await bridge.send('/claim', {});
      assert.equal(claimed.status, 200, claimed.text);
      return claimResponse.parse(claimed.json).task;
    },
    /** The AI's answer for a plan task. */
    async propose(taskId: string, proposal: StaffPlanProposal) {
      const text = JSON.stringify(proposal);
      const done = await bridge.send('/tasks/' + taskId + '/complete',
        { status: 'succeeded', text, summary: text.slice(0, 500), engine: 'claude', account: 'personal', model_used: 'sonnet' });
      assert.equal(done.status, 204, done.text);
    },
    /** The AI's answer when it comes too late: only its status. */
    async late(taskId: string, agent: { id: string }) {
      const text = JSON.stringify({ targets: [{ agentId: agent.id, instructions: '晚到' }] });
      return (await bridge.send('/tasks/' + taskId + '/complete',
        { status: 'succeeded', text, summary: text, engine: 'claude', account: 'personal', model_used: 'sonnet' })).status;
    },
    /** One outward action of a running task; its outcome. */
    async act(taskId: string, level: 'A1' | 'A2' | 'A3' = 'A3') {
      const sent = await bridge.send('/tasks/' + taskId + '/events',
        { events: [{ type: 'action_request', level, action: 'send_email', detail: '寄給假收件人 someone@example.test' }] });
      assert.equal(sent.status, 200, sent.text);
      return (sent.json as { results: { outcome: string }[] }).results[0]?.outcome;
    },
    /** One request of a running task, with everything the server answered. */
    async say(taskId: string, event: BridgeEvent) {
      const sent = await bridge.send('/tasks/' + taskId + '/events', { events: [event] });
      assert.equal(sent.status, 200, sent.text);
      const [result] = eventsResponse.parse(sent.json).results;
      assert.ok(result);
      return result;
    },
    async verify(card: string) {
      const answer = await bridge.send('/payments/verify',
        { approval_id: card, step: 'fill_card', top_origin: shop, frame_origin: shop, total: 1000, currency: 'TWD' });
      assert.equal(answer.status, 200, answer.text);
      return paymentVerifyResponse.parse(answer.json);
    },
  };
}
type PlanBridge = Awaited<ReturnType<typeof planBridge>>;

/**
 * Asks the staff assistant and claims the plan task. The Bridge says it is there first, as a real one does all the time: 10 seconds
 * (bridgeOnlineMs) after its last word it counts as offline, and on a busy machine a test's second plan came later.
 */
async function planned(t: Tenant, who: Who, bridge: PlanBridge, extra: object = {}) {
  await bridge.beat();
  const asked = await t.askStaff(who, ask, extra);
  assert.equal(asked.routing, 'planning');
  const requestId = asked.message.request_id;
  assert.ok(requestId);
  const job = await bridge.claim();
  assert.ok(job?.staff_plan, 'the plan task was claimed');
  return { requestId, taskId: job.task_id };
}

const target = (agent: { id: string }, instructions = '整理這週活動企劃的重點') => ({ agentId: agent.id, instructions });
const planRow = async (t: Tenant, requestId: string) => {
  const row = (await sql<{ id: string; status: string; level: string | null; plan_task_id: string; fallback_reason: string | null;
    candidate_ids: string[]; hours: number }>`select id, status, level, plan_task_id, fallback_reason, candidate_ids,
      extract(epoch from expires_at - now()) / 3600 as hours
    from staff_plans where tenant_id = ${t.tenantId} and request_id = ${requestId}`.execute(world.admin)).rows.at(0);
  assert.ok(row, 'the plan row');
  return row;
};
/** The tasks the plan sent (not the plan task), oldest first, with their handoff. */
const sentOf = async (t: Tenant, requestId: string) => (await sql<{ id: string; agent_id: string; hop: number;
  parent: string | null; chain: { kind: string; id: string }[]; action_level: string; instructions: string }>`
  select t.id, t.agent_id, h.hop, h.parent_task_id as parent, h.body->'chain' as chain, h.body->>'action_level' as action_level,
    h.body->'task'->>'instructions' as instructions
  from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
  where t.tenant_id = ${t.tenantId} and t.request_id = ${requestId} and t.origin <> 'staff_plan'
  order by t.created_at, t.id`.execute(world.admin)).rows;
const staffLines = async (t: Tenant, who: Who, requestId: string) =>
  (await t.staffThread(who)).filter((item) => item.role === 'staff' && item.request_id === requestId).map((item) => item.body);
const approvals = (t: Tenant, taskId: string) =>
  t.count(sql`select count(*) as n from approvals where tenant_id = ${t.tenantId} and task_id = ${taskId}`);
const staffIdOf = async (t: Tenant, who: Who) => {
  const staff = (await t.usable(who)).find((agent) => agent.kind === 'staff');
  assert.ok(staff);
  return staff.id;
};
const plans = (t: Tenant, who: Who) => t.call(who, '/staff/plans');
const confirm = (t: Tenant, who: Who, planId: string, body: object = {}) => t.call(who, '/staff/plans/' + planId + '/confirm', body);
const cancel = (t: Tenant, who: Who, planId: string) => t.call(who, '/staff/plans/' + planId + '/cancel', {});
const planOf = async (t: Tenant, who: Who, planId: string) => staffPlanRecord.parse(await t.ok(t.call(who, '/staff/plans/' + planId), 200));
/** Makes a card: asks at `level`, the AI proposes `targets`. */
async function makeCard(t: Tenant, bridge: PlanBridge, level: 'A2' | 'A3', targets: { agentId: string; instructions: string }[]) {
  const { requestId, taskId } = await planned(t, 'kai', bridge, { action_level: level });
  await bridge.propose(taskId, { targets });
  const row = await planRow(t, requestId);
  assert.equal(row.status, 'proposed');
  return { requestId, taskId, planId: row.id };
}

void test('an A1 plan with two Agents the asker may use: two hop-2 tasks at A1, chain [asker, staff Agent, Agent], dispatched', async () => {
  const { t, marketing, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  await bridge.propose(taskId, { targets: [target(marketing, '寫活動文案'), target(helper, '排活動時程')], summary: '拆成文案和時程' });
  const staffId = await staffIdOf(t, 'kai');
  // Made in one transaction: in the plan's order (its task_ids), not by time.
  const plan = await planOf(t, 'kai', (await planRow(t, requestId)).id);
  const byId = new Map((await sentOf(t, requestId)).map((task) => [task.id, task]));
  const sent = plan.task_ids.map((id) => byId.get(id));
  assert.equal(byId.size, 2);
  assert.deepEqual(sent.map((task) => [task?.agent_id, task?.hop, task?.parent, task?.action_level, task?.instructions]),
    [[marketing.id, 2, null, 'A1', '寫活動文案'], [helper.id, 2, null, 'A1', '排活動時程']]);
  for (const task of byId.values()) {
    assert.deepEqual(task.chain, [{ kind: 'user', id: t.ids.kai }, { kind: 'agent', id: staffId }, { kind: 'agent', id: task.agent_id }]);
  }
  for (const task of sent) assert.ok(task);
  const row = await planRow(t, requestId);
  assert.deepEqual([row.status, row.level], ['dispatched', 'A1']);
  assert.equal((await t.taskRow(taskId)).status, 'succeeded');
  assert.equal(plan.summary, '拆成文案和時程');
  const lines = await staffLines(t, 'kai', requestId);
  assert.ok(lines.some((line) => line.startsWith('我照你的話拆成 2 件，交給 ')), JSON.stringify(lines));
  // The staff assistant's line about the plan carries the plan's id (for the card on screen).
  const thread = (await t.staffThread('kai')).filter((item) => item.request_id === requestId && item.role === 'staff');
  assert.ok(thread.some((item) => item.plan_id === row.id && item.body.startsWith('我照你的話拆成')));
});

void test('the level only goes lower: the AI\'s A0 lowers it; the AI\'s A3 over the server\'s A1 stays A1, no card', async () => {
  const { t, marketing } = await company();
  const bridge = await planBridge(t, 'kai');
  const low = await planned(t, 'kai', bridge);
  await bridge.propose(low.taskId, { targets: [target(marketing)], level: 'A0' });
  assert.deepEqual((await sentOf(t, low.requestId)).map((task) => task.action_level), ['A0']);
  assert.equal((await planRow(t, low.requestId)).level, 'A0');
  const high = await planned(t, 'kai', bridge);
  await bridge.propose(high.taskId, { targets: [target(marketing)], level: 'A3' });
  const row = await planRow(t, high.requestId);
  assert.deepEqual([row.status, row.level], ['dispatched', 'A1']);
  assert.deepEqual((await sentOf(t, high.requestId)).map((task) => task.action_level), ['A1']);
});

void test('not a candidate, ask-only, my use too low for the level, the staff Agent itself: dropped, counted, never named', async () => {
  const { t, marketing } = await company();
  // An inner member asks. The finance Agent sits at core: she may only ask it. The legal Agent too, but she has an assign
  // exception: she may assign it, not approve (A3).
  const finance = await t.company('kai', { position: 'core', confirmer: 'ben', extra: { name: '財務 Agent', capability: card } });
  const legal = await t.company('kai', { position: 'core', confirmer: 'ben', extra: { name: '法務 Agent', capability: card,
    grants: [{ subject: 'user', user_id: t.ids.amy, level: 'assign' }] } });
  const mine = await own(t, 'amy', '丙的助理');
  const use = new Map((await t.usable('amy')).map((agent) => [agent.id, agent.my_use]));
  assert.deepEqual([use.get(finance.id), use.get(legal.id), use.get(marketing.id), use.get(mine.id)], ['ask', 'assign', 'approve', 'approve']);
  const bridge = await planBridge(t, 'amy');
  const { requestId, taskId } = await planned(t, 'amy', bridge, { action_level: 'A3' });
  const staffId = await staffIdOf(t, 'amy');
  // The plan's candidates as if they had been offered (they could not be: the candidate list already leaves them out),
  // and her own Agent taken off the list: the server must check each again.
  await sql`update staff_plans set candidate_ids = array_remove(candidate_ids, ${mine.id}) || ${[finance.id, legal.id, staffId]}::text[]
    where tenant_id = ${t.tenantId} and request_id = ${requestId}`.execute(world.admin);
  await bridge.propose(taskId, { targets: [target(finance), target(legal), target(mine), target({ id: staffId }), target(marketing)] });
  const row = await planRow(t, requestId);
  assert.deepEqual([row.status, row.level], ['proposed', 'A3']);
  const plan = await planOf(t, 'amy', row.id);
  assert.deepEqual(plan.items.map((item) => [item.agent_id, item.level]), [[marketing.id, 'A3']]);
  const lines = (await staffLines(t, 'amy', requestId)).join('\n');
  assert.match(lines, /有 4 個對象沒派（你目前不能用）。/);
  for (const name of ['財務', '法務', '丙的助理']) assert.ok(!lines.includes(name), 'a dropped Agent is never named: ' + name);
  for (const id of [finance.id, legal.id, mine.id]) assert.ok(!lines.includes(id), 'nor its id');
  assert.deepEqual(await sentOf(t, requestId), []);
});

void test('3b: a plan from a channel request: a personal Agent, even the asker\'s own, is dropped, counted, never named', async () => {
  const { t, marketing, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  const { candidate_ids: offered } = await planRow(t, requestId);
  for (const agent of [marketing, helper]) assert.ok(offered.includes(agent.id), 'both were offered to the AI');
  // A channel @ does not ask the AI, so the row is made one from a channel here; the server must still apply the rule.
  await sql`update staff_plans set input = jsonb_set(input, '{channel}', 'true') where tenant_id = ${t.tenantId}
    and request_id = ${requestId}`.execute(world.admin);
  await bridge.propose(taskId, { targets: [target(helper), target(marketing)] });
  assert.equal((await planRow(t, requestId)).status, 'dispatched');
  assert.deepEqual((await sentOf(t, requestId)).map((task) => task.agent_id), [marketing.id]);
  const lines = (await staffLines(t, 'kai', requestId)).join('\n');
  assert.match(lines, /有 1 個對象沒派（你目前不能用）。/);
  for (const leak of ['企劃助理', helper.id]) assert.ok(!lines.includes(leak), 'a dropped Agent is never named: ' + leak);
});

void test('at most 15 tasks in a request (the plan task included): the rest are counted, not sent', async () => {
  const { t, marketing, helper } = await company();
  const extra = await own(t, 'kai', '企劃助理二');
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  // The request already has 14 tasks (the plan task and 13 ended ones, made here).
  await sql`insert into agent_tasks select (jsonb_populate_record(null::agent_tasks, to_jsonb(t) || jsonb_build_object(
      'id', 'tsk_fill_' || n || '_' || substr(md5(random()::text), 1, 8), 'status', 'cancelled', 'finished_at', now(),
      'claimed_by_bridge', null, 'lease_until', null))).*
    from agent_tasks t, generate_series(1, 13) n where t.tenant_id = ${t.tenantId} and t.id = ${taskId}`.execute(world.admin);
  await bridge.propose(taskId, { targets: [target(marketing), target(helper), target(extra)] });
  assert.deepEqual((await sentOf(t, requestId)).filter((task) => !task.id.startsWith('tsk_fill_')).map((task) => task.agent_id),
    [marketing.id]);
  assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}
    and request_id = ${requestId}`), 15);
  assert.ok((await staffLines(t, 'kai', requestId)).some((line) => line.includes('這次交辦已到上限，後面 2 個沒有分派。')));
});

void test('4b: six Agents that all fit: exactly the first five get a task, the sixth is counted, not sent', async () => {
  const { t, marketing, helper } = await company();
  const agents: { id: string }[] = [marketing, helper];
  for (const name of ['企劃助理二', '企劃助理三', '企劃助理四', '企劃助理五']) agents.push(await own(t, 'kai', name));
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  const offered = (await planRow(t, requestId)).candidate_ids;
  for (const agent of agents) assert.ok(offered.includes(agent.id), 'all six were offered to the AI');
  await bridge.propose(taskId, { targets: agents.map((agent) => target(agent)) });
  const row = await planRow(t, requestId);
  assert.deepEqual([row.status, row.fallback_reason], ['dispatched', null]);
  assert.deepEqual((await planOf(t, 'kai', row.id)).items.map((item) => item.agent_id), agents.slice(0, 5).map((agent) => agent.id));
  assert.deepEqual((await sentOf(t, requestId)).map((task) => task.agent_id).sort(), agents.slice(0, 5).map((agent) => agent.id).sort());
  const lines = (await staffLines(t, 'kai', requestId)).join('\n');
  assert.match(lines, /這次交辦已到上限，後面 1 個沒有分派。/);
  assert.ok(!lines.includes('個對象沒派'), 'the sixth is over the limit, not one the asker may not use');
});

void test('4c: the same Agent twice gets one task, with the first instructions; the repeat is not counted as left out', async () => {
  const { t, marketing, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  await bridge.propose(taskId, { targets: [target(marketing, '第一次的交辦'), target(marketing, '第二次的交辦'), target(helper, '排活動時程')] });
  const sent = (await sentOf(t, requestId)).map((task) => [task.agent_id, task.instructions]);
  assert.equal(sent.length, 2);
  assert.deepEqual(new Map(sent as [string, string][]), new Map([[marketing.id, '第一次的交辦'], [helper.id, '排活動時程']]));
  const lines = (await staffLines(t, 'kai', requestId)).join('\n');
  assert.match(lines, /我照你的話拆成 2 件/);
  assert.doesNotMatch(lines, /沒派|沒有分派/);
});

void test('the server\'s level is A3 (chosen, may approve): nothing sent; a proposed card for 24 hours', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, planId } = await makeCard(t, bridge, 'A3', [target(mailer, '寄活動邀請信給假客戶')]);
  const row = await planRow(t, requestId);
  assert.equal(row.level, 'A3');
  assert.ok(row.hours > 23.9 && row.hours <= 24, String(row.hours));
  assert.deepEqual(await sentOf(t, requestId), []);
  const plan = await planOf(t, 'kai', planId);
  assert.deepEqual(plan.items, [{ agent_id: mailer.id, instructions: '寄活動邀請信給假客戶', level: 'A3' }]);
  assert.deepEqual(plan.task_ids, []);
  // Listed as open; its message carries the plan's id.
  const open = staffPlanList.parse(await t.ok(t.call('kai', '/staff/plans?status=proposed'), 200)).items;
  assert.deepEqual(open.map((item) => item.id), [planId]);
  const said = (await t.staffThread('kai')).find((item) => item.request_id === requestId && item.plan_id === planId);
  assert.ok(said);
  assert.ok(said.body.includes('你按「確認派出」後才會派出。'), said.body);
  assert.ok(said.body.includes('每個對外動作還會再問你一次。'));
  // Nobody else sees it.
  assert.deepEqual(staffPlanList.parse(await t.ok(plans(t, 'ben'), 200)).items, []);
});

void test('6: without the card, work from the staff conversation cannot do an A3 action (denied)', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  // An A1 plan sent at once: its task's A3 action is denied, no approval card.
  const plain = await planned(t, 'kai', bridge);
  await bridge.propose(plain.taskId, { targets: [target(mailer, '寄活動邀請信')] });
  const [child] = await sentOf(t, plain.requestId);
  assert.ok(child);
  assert.equal(child.action_level, 'A1');
  assert.equal((await bridge.claim())?.task_id, child.id);
  assert.equal(await bridge.act(child.id), 'denied');
  assert.equal(await approvals(t, child.id), 0);
  // An A3 plan nobody confirmed: no task exists to do anything.
  const waiting = await makeCard(t, bridge, 'A3', [target(mailer, '寄活動邀請信')]);
  assert.deepEqual(await sentOf(t, waiting.requestId), []);
  assert.equal(await bridge.claim(), null);
});

void test('7: after the A3 card is confirmed, the task is A3; each outward action asks for its own approval', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, planId } = await makeCard(t, bridge, 'A3', [target(mailer, '寄活動邀請信')]);
  const confirmed = staffPlanConfirmResult.parse(await t.ok(confirm(t, 'kai', planId), 200));
  assert.equal(confirmed.plan.status, 'confirmed');
  assert.ok(confirmed.plan.decided_at);
  const [child] = await sentOf(t, requestId);
  assert.ok(child);
  assert.deepEqual(confirmed.tasks.map((task) => task.id), [child.id]);
  assert.deepEqual([child.agent_id, child.hop, child.action_level], [mailer.id, 2, 'A3']);
  assert.equal((await bridge.claim())?.task_id, child.id);
  assert.equal(await bridge.act(child.id), 'pending');
  assert.equal(await approvals(t, child.id), 1);
  // The first is approved; the second outward action opens a second card.
  const first = (await sql<{ id: string }>`select id from approvals where tenant_id = ${t.tenantId} and task_id = ${child.id}`
    .execute(world.admin)).rows[0]?.id ?? '';
  await t.ok(t.call('kai', '/approvals/' + first, { decision: 'approve' }), 200);
  assert.equal(await bridge.act(child.id), 'pending');
  assert.equal(await approvals(t, child.id), 2);
  assert.ok((await staffLines(t, 'kai', requestId)).some((line) => line.startsWith('已照你確認的等級 A3 派出 1 件')));
});

void test('the confirm may lower the level (A2: the A3 action is denied), never raise it (400)', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const a2 = await makeCard(t, bridge, 'A2', [target(mailer)]);
  const raised = await confirm(t, 'kai', a2.planId, { level: 'A3' });
  assert.equal(raised.status, 400, raised.text);
  assert.equal((await planRow(t, a2.requestId)).status, 'proposed');
  assert.deepEqual(await sentOf(t, a2.requestId), []);
  const a3 = await makeCard(t, bridge, 'A3', [target(mailer)]);
  const lowered = staffPlanConfirmResult.parse(await t.ok(confirm(t, 'kai', a3.planId, { level: 'A2' }), 200));
  assert.deepEqual([lowered.plan.status, lowered.plan.level], ['confirmed', 'A2']);
  const [child] = await sentOf(t, a3.requestId);
  assert.ok(child);
  assert.equal(child.action_level, 'A2');
  assert.equal((await bridge.claim())?.task_id, child.id);
  assert.equal(await bridge.act(child.id), 'denied');
  assert.equal(await approvals(t, child.id), 0);
});

void test('while Computer Use may run, a card above A1 is not confirmed; at A1, or cancelled, it does not wait', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const kept = await makeCard(t, bridge, 'A3', [target(mailer)]);
  const low = await makeCard(t, bridge, 'A2', [target(mailer)]);
  const dropped = await makeCard(t, bridge, 'A2', [target(mailer)]);
  const work = await mayRunComputerUse(world.admin, t.tenantId, t.ids.kai);
  for (const body of [{}, { level: 'A2' }]) {
    const refused = await confirm(t, 'kai', kept.planId, body);
    assert.equal(refused.status, 400, refused.text);
    assert.ok(refused.text.includes(computerUseRunningText), refused.text);
  }
  const row = await planRow(t, kept.requestId);
  assert.deepEqual([row.status, row.level], ['proposed', 'A3'], 'the card still waits');
  assert.deepEqual(await sentOf(t, kept.requestId), []);
  assert.deepEqual(await t.auditRows('staff_plan.confirmed'), []);
  await t.ok(confirm(t, 'kai', low.planId, { level: 'A1' }), 200);
  assert.deepEqual((await sentOf(t, low.requestId)).map((task) => task.action_level), ['A1']);
  await t.ok(cancel(t, 'kai', dropped.planId), 200);
  await work.stop();
  await t.ok(confirm(t, 'kai', kept.planId), 200);
  assert.deepEqual((await sentOf(t, kept.requestId)).map((task) => task.action_level), ['A3']);
});

void test('10: a card is decided once: again, cancelled or expired → 409', async () => {
  const { t, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const done = await makeCard(t, bridge, 'A2', [target(helper)]);
  await t.ok(confirm(t, 'kai', done.planId), 200);
  assert.equal((await confirm(t, 'kai', done.planId)).status, 409);
  assert.equal((await cancel(t, 'kai', done.planId)).status, 409);
  assert.equal((await sentOf(t, done.requestId)).length, 1, 'sent once');
  const dropped = await makeCard(t, bridge, 'A2', [target(helper)]);
  const cancelled = staffPlanRecord.parse((await t.ok(cancel(t, 'kai', dropped.planId), 200) as { plan: unknown }).plan);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await confirm(t, 'kai', dropped.planId)).status, 409);
  assert.deepEqual(await sentOf(t, dropped.requestId), []);
  const late = await makeCard(t, bridge, 'A2', [target(helper)]);
  await sql`update staff_plans set expires_at = now() - interval '1 second' where tenant_id = ${t.tenantId}
    and id = ${late.planId}`.execute(world.admin);
  assert.equal((await confirm(t, 'kai', late.planId)).status, 409);
  assert.equal((await cancel(t, 'kai', late.planId)).status, 409);
  assert.deepEqual(await sentOf(t, late.requestId), []);
});

void test('11: past 24 hours the sweep expires the card and the staff assistant says so; the owner hears of it live', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, planId } = await makeCard(t, bridge, 'A3', [target(mailer)]);
  const kai = await t.connect('kai');
  const ben = await t.connect('ben');
  try {
    await sweepStaffPlans(world.orchestrator);
    assert.equal((await planRow(t, requestId)).status, 'proposed', 'in time: left alone');
    await sql`update staff_plans set expires_at = now() - interval '1 second' where tenant_id = ${t.tenantId}
      and id = ${planId}`.execute(world.admin);
    assert.ok(await sweepStaffPlans(world.orchestrator) >= 1);
    assert.equal((await planRow(t, requestId)).status, 'expired');
    const lines = await staffLines(t, 'kai', requestId);
    assert.equal(lines.filter((line) => line === staffPlanExpiredText).length, 1);
    await t.until(() => Promise.resolve(kai.frames.some((frame) => frame.type === 'staff_plan.updated' && frame.plan.id === planId
      && frame.plan.status === 'expired')), 'staff_plan.updated');
    // Only the owner hears of it.
    assert.ok(!ben.frames.some((frame) => frame.type === 'staff_plan.updated'));
    // Once only.
    await sweepStaffPlans(world.orchestrator);
    assert.equal((await staffLines(t, 'kai', requestId)).filter((line) => line === staffPlanExpiredText).length, 1);
    assert.deepEqual(staffPlanList.parse(await t.ok(t.call('kai', '/staff/plans?status=proposed'), 200)).items, []);
  } finally {
    kai.close();
    ben.close();
  }
});

void test('12: audit: proposed has ids and the level only; confirmed and cancelled the level only', async () => {
  const { t, marketing, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const sent = await planned(t, 'kai', bridge);
  await bridge.propose(sent.taskId, { targets: [target(marketing, '秘密的交辦內容'), target({ id: 'agt_not_a_candidate' })],
    summary: '不該進稽核的摘要' });
  const confirmed = await makeCard(t, bridge, 'A3', [target(helper)]);
  await t.ok(confirm(t, 'kai', confirmed.planId, { level: 'A2' }), 200);
  const cancelled = await makeCard(t, bridge, 'A2', [target(helper)]);
  await t.ok(cancel(t, 'kai', cancelled.planId), 200);
  const sentPlan = await planRow(t, sent.requestId);
  const proposed = await t.auditRows('staff_plan.proposed');
  assert.deepEqual(proposed.find((row) => row.object_id === sentPlan.id)?.metadata, {
    task_id: sent.taskId, proposed_ids: [marketing.id, 'agt_not_a_candidate'], approved_ids: [marketing.id], level: 'A1', fallback: false,
  });
  assert.deepEqual(proposed.find((row) => row.object_id === confirmed.planId)?.metadata, {
    task_id: confirmed.taskId, proposed_ids: [helper.id], approved_ids: [helper.id], level: 'A3', fallback: false,
  });
  assert.deepEqual((await t.auditRows('staff_plan.confirmed')).map((row) => [row.object_id, row.actor_id, row.metadata]),
    [[confirmed.planId, t.ids.kai, { level: 'A2' }]]);
  assert.deepEqual((await t.auditRows('staff_plan.cancelled')).map((row) => [row.object_id, row.actor_id, row.metadata]),
    [[cancelled.planId, t.ids.kai, { level: 'A2' }]]);
  const all = JSON.stringify([...proposed, ...await t.auditRows('staff_plan.confirmed')]);
  for (const text of ['秘密的交辦內容', '不該進稽核的摘要', ask]) assert.ok(!all.includes(text));
  await t.auditChain();
});

const noBridgeWork = async (t: Tenant) => {
  const listed = (await sql<{ id: string }>`select br_bridge_sweep_tenants() as id`.execute(world.admin)).rows;
  assert.ok(!listed.some((row) => row.id === t.tenantId), 'no open Bridge work in the workspace');
};
const usedToday = (t: Tenant) =>
  t.count(sql`select coalesce(sum(count), 0) as n from staff_ai_usage where tenant_id = ${t.tenantId}`);
async function endedQuietly(t: Tenant, bridge: PlanBridge, agent: { id: string }, plan: { requestId: string; taskId: string },
  before: { lines: string[]; used: number }) {
  const check = async () => {
    const row = await planRow(t, plan.requestId);
    assert.deepEqual([row.status, row.fallback_reason], ['cancelled', null]);
    assert.deepEqual(await sentOf(t, plan.requestId), [], 'nothing sent');
    assert.deepEqual(await staffLines(t, 'kai', plan.requestId), before.lines, 'nothing more said');
    assert.equal(await usedToday(t), before.used, 'not counted again');
  };
  await check();
  assert.equal(await bridge.late(plan.taskId, agent), 409);
  await check();
}

async function lateBeforeRead(t: Tenant, bridge: PlanBridge, agent: { id: string }, plan: { requestId: string; taskId: string }) {
  assert.equal((await planRow(t, plan.requestId)).status, 'planning');
  assert.equal(await bridge.late(plan.taskId, agent), 409);
  assert.equal((await planRow(t, plan.requestId)).status, 'planning');
  assert.deepEqual(await sentOf(t, plan.requestId), [], 'nothing sent');
}

void test('13: the plan task is cancelled and no other Bridge work is open: the plan ends when its owner reads it', async () => {
  const { t, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const plan = await planned(t, 'kai', bridge);
  const planId = (await planRow(t, plan.requestId)).id;
  // Read while the AI is still on it: left alone.
  assert.equal((await planOf(t, 'kai', planId)).status, 'planning');
  await t.ok(t.call('kai', '/tasks/' + plan.taskId + '/cancel', {}), 200);
  const before = { lines: await staffLines(t, 'kai', plan.requestId), used: await usedToday(t) };
  await noBridgeWork(t);
  await lateBeforeRead(t, bridge, helper, plan);
  assert.equal((await planOf(t, 'kai', planId)).status, 'cancelled');
  await endedQuietly(t, bridge, helper, plan, before);
});

void test('14: after an emergency stop and a restart the plan still ends; another person\'s read does not touch it', async () => {
  const { t, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const plan = await planned(t, 'kai', bridge);
  // Another core member stops the whole company: the asker's plan task too.
  await t.ok(t.call('ben', '/stop', { scope: 'tenant' }), 200);
  assert.equal((await t.taskRow(plan.taskId)).status, 'stopped');
  const before = { lines: await staffLines(t, 'kai', plan.requestId), used: await usedToday(t) };
  await noBridgeWork(t);
  await lateBeforeRead(t, bridge, helper, plan);
  // A new server process: a new Orchestrator and app, with nothing in memory from the one that made the plan.
  const access = new AgentAccess(world.sync);
  const orchestrator = new Orchestrator(world.db, audit, access, { staffAiPlan: true, log: () => undefined });
  const readAs = async (who: Who) => {
    const app = createApp(world.db, () => Promise.resolve({ tenantId: t.tenantId, userId: t.ids[who] }), audit,
      { authzSync: world.sync, agentAccess: access, orchestrator });
    const response = await app.request('/api/staff/plans');
    assert.equal(response.status, 200);
    return staffPlanList.parse(await response.json()).items;
  };
  assert.deepEqual(await readAs('ben'), []);
  assert.equal((await planRow(t, plan.requestId)).status, 'planning', 'only its owner ends it');
  assert.deepEqual((await readAs('kai')).map((item) => item.status), ['cancelled']);
  await endedQuietly(t, bridge, helper, plan, before);
});

const fill = (field: 'password' | 'totp'): BridgeEvent => ({
  type: 'action_request', level: 'A1', action: 'anything', detail: 'fill_login field=' + field,
  computer_use: { app: { bundle_id: 'com.example.browser', name: '測試瀏覽器' }, act: 'fill', target: field + ' p1n103',
    text_preview: null, fill: { item_name: '假資料：採購帳號', field, site: shop } },
});
const payment: BridgeEvent = {
  type: 'payment_request', merchant_origin: shop, payment_origins: [shop], items: [{ name: '假資料：咖啡豆', quantity: 1 }],
  currency: 'TWD', subtotal: 900, shipping: 100, tax: 0, total: 1000, agent_note: '假資料：我在結帳頁。',
};
const takeover: BridgeEvent = { type: 'takeover_request', reason: 'sign_in', site_origin: shop, note: '假資料：要登入' };
const askOwner = { password: fill('password'), code: fill('totp'), payment, takeover };
const originOf = async (t: Tenant, id: string) => (await sql<{ origin: string; work_origin: string }>`select origin, work_origin
  from agent_tasks where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0];
const cardsOf = async (t: Tenant, id: string) => (await sql`select id from approvals where tenant_id = ${t.tenantId} and task_id = ${id}
  union all select id from takeovers where tenant_id = ${t.tenantId} and task_id = ${id}`.execute(world.admin)).rows.length;

/** The plan's one task, claimed: it looks like a task the person gave, and every request for the person is refused, no card. */
async function asksNobody(t: Tenant, bridge: PlanBridge, requestId: string) {
  const [child] = await sentOf(t, requestId);
  assert.ok(child);
  assert.equal((await bridge.claim())?.task_id, child.id);
  assert.deepEqual(await originOf(t, child.id), { origin: 'person', work_origin: 'staff' });
  for (const [name, event] of Object.entries(askOwner)) {
    const { outcome, reason } = await bridge.say(child.id, event);
    assert.deepEqual([outcome, reason], ['denied', 'unattended'], name);
  }
  assert.equal(await cardsOf(t, child.id), 0);
  return child.id;
}

/** A task the rules sent with kai's own words, because kai named the Agent; claimed. */
async function byRules(t: Tenant, bridge: PlanBridge, agent: { id: string; name: string }) {
  await bridge.beat();
  const asked = await t.askStaff('kai', '@[' + agent.name + '](' + agent.id + ') 幫我訂咖啡豆', { action_level: 'A3' });
  assert.equal(asked.routing, 'mention');
  const [sent] = asked.tasks;
  assert.ok(sent);
  assert.equal((await bridge.claim())?.task_id, sent.id);
  assert.deepEqual(await originOf(t, sent.id), { origin: 'person', work_origin: 'staff' });
  return sent.id;
}

void test('a task an AI plan sent at once never asks for a password, a code, a payment or a takeover', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  await bridge.propose(taskId, { targets: [target(mailer, '登入並付款')] });
  assert.equal((await planRow(t, requestId)).status, 'dispatched');
  await asksNobody(t, bridge, requestId);
});

void test('a task an AI plan sent after its card was confirmed never asks for them either', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, planId } = await makeCard(t, bridge, 'A3', [target(mailer, '登入並付款')]);
  await t.ok(confirm(t, 'kai', planId), 200);
  await asksNobody(t, bridge, requestId);
});

void test('a task of an AI plan is still refused after the plan\'s items are cleared', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const clear = async (requestId: string, status: string) => {
    assert.equal((await planRow(t, requestId)).status, status);
    await sql`update staff_plans set items = null where tenant_id = ${t.tenantId} and request_id = ${requestId}`.execute(world.admin);
  };
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  await bridge.propose(taskId, { targets: [target(mailer, '登入並付款')] });
  await clear(requestId, 'dispatched');
  const first = await asksNobody(t, bridge, requestId);
  await t.ok(t.call('kai', '/tasks/' + first + '/cancel', {}), 200);
  const confirmed = await makeCard(t, bridge, 'A3', [target(mailer, '登入並付款')]);
  await t.ok(confirm(t, 'kai', confirmed.planId), 200);
  await clear(confirmed.requestId, 'confirmed');
  await asksNobody(t, bridge, confirmed.requestId);
});

void test('a plan that fell back to the rules sent the person\'s own words: its task still opens a card', async () => {
  // One Agent only, so that the rules are sure whom to pick.
  const t = await world.tenant({ kai: 'core', ben: 'core', amy: 'inner' });
  const helper = await own(t, 'kai', '企劃助理', 'bridge');
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  await bridge.propose(taskId, { targets: [target({ id: 'agt_not_a_candidate' })] });
  assert.equal((await planRow(t, requestId)).status, 'fallback');
  const [sent] = await sentOf(t, requestId);
  assert.ok(sent);
  assert.deepEqual([sent.agent_id, sent.instructions], [helper.id, ask]);
  assert.equal((await bridge.claim())?.task_id, sent.id);
  assert.deepEqual(await originOf(t, sent.id), { origin: 'person', work_origin: 'staff' });
  const { outcome, reason } = await bridge.say(sent.id, takeover);
  assert.deepEqual([outcome, reason], ['pending', undefined]);
  assert.equal(await cardsOf(t, sent.id), 1);
});

void test('a task the staff rules sent with the person\'s own words still opens its payment and takeover cards', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  // Another request of the same person went through a plan: that plan is not this task's.
  const other = await planned(t, 'kai', bridge);
  await bridge.propose(other.taskId, { targets: [target(mailer)] });
  const [planTask] = await sentOf(t, other.requestId);
  assert.ok(planTask);
  await t.ok(t.call('kai', '/tasks/' + planTask.id + '/cancel', {}), 200);
  for (const [name, event] of Object.entries({ payment, takeover })) {
    const id = await byRules(t, bridge, mailer);
    const { outcome, reason } = await bridge.say(id, event);
    assert.deepEqual([outcome, reason], ['pending', undefined], name);
    assert.equal(await cardsOf(t, id), 1, name);
    await t.ok(t.call('kai', '/tasks/' + id + '/cancel', {}), 200);
  }
  // Computer Use steps are for work from a DM only, so these two are refused as before, not as unattended.
  const id = await byRules(t, bridge, mailer);
  for (const field of ['password', 'totp'] as const) {
    const { outcome, reason } = await bridge.say(id, fill(field));
    assert.deepEqual([outcome, reason], ['denied', undefined], field);
  }
});

void test('an approved payment is refused, and not used up, once the task is one of a plan\'s', async () => {
  const { t, mailer, helper } = await company();
  const bridge = await planBridge(t, 'kai');
  const { planId } = await makeCard(t, bridge, 'A2', [target(helper)]);
  const id = await byRules(t, bridge, mailer);
  const { approval_id: approval } = await bridge.say(id, payment);
  assert.ok(approval);
  await t.ok(t.call('kai', '/approvals/' + approval, { decision: 'approve' }), 200);
  const plan = (status: 'dispatched' | 'confirmed' | 'fallback') => sql`update staff_plans set status = ${status}, decided_at = now(),
    fallback_reason = ${status === 'fallback' ? 'timeout' : null},
    request_id = (select request_id from agent_tasks where tenant_id = ${t.tenantId} and id = ${id})
    where tenant_id = ${t.tenantId} and id = ${planId}`.execute(world.admin);
  for (const status of ['dispatched', 'confirmed'] as const) {
    await plan(status);
    assert.deepEqual(await bridge.verify(approval), { ok: false, reason: 'unattended' }, status);
  }
  await plan('fallback');
  assert.deepEqual(await bridge.verify(approval), { ok: true });
});

void test('the answer is the same in the session of someone who cannot see the plan', async () => {
  const { t, mailer } = await company();
  const bridge = await planBridge(t, 'kai');
  const { requestId, taskId } = await planned(t, 'kai', bridge);
  await bridge.propose(taskId, { targets: [target(mailer)] });
  const [child] = await sentOf(t, requestId);
  assert.ok(child);
  await t.ok(t.call('kai', '/tasks/' + child.id + '/cancel', {}), 200);
  const rules = await byRules(t, bridge, mailer);
  const kai = { tenantId: t.tenantId, userId: t.ids.kai };
  const rows = await withSession(world.db, kai, async (tx) => [await readTaskRow(tx, kai, child.id), await readTaskRow(tx, kai, rules)]);
  for (const who of ['kai', 'ben'] as const) {
    const session = { tenantId: t.tenantId, userId: t.ids[who] };
    const answers = await withSession(world.db, session, async (tx) => {
      const visible = (await sql`select 1 from staff_plans where request_id = ${requestId}`.execute(tx)).rows.length;
      assert.equal(visible, who === 'kai' ? 1 : 0);
      const all: boolean[] = [];
      for (const row of rows) {
        assert.ok(row);
        all.push(await attended(tx, session, row));
      }
      return all;
    });
    assert.deepEqual(answers, [false, true], who);
  }
});
