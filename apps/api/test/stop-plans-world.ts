import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { claimResponse } from '@brain-ripple/contracts/bridge';
import { stopResult } from '@brain-ripple/contracts/a2a';
import type { DbTransaction } from '../src/db.ts';
import { staffPlanCancelledText } from '../src/staff-plan-dispatch.ts';
import { startWorld } from './s6p-08-world.ts';

export type Who = 'kai' | 'ben' | 'amy';

/** Companies whose people have an open plan card, and ways to hold or break the statements of an emergency stop. Fake data only. */
export async function startPlanWorld(label: string) {
  /** What the server logs about a stop, oldest first. */
  const stopLog: string[] = [];
  /** When it last logged one of them, as performance.now(). */
  const stopLogged = { at: 0 };
  const world = await startWorld(label, { orchestration: { staffAiPlan: true, log: (line) => {
    if (!line.startsWith('[stop] ')) return;
    stopLogged.at = performance.now();
    stopLog.push(line);
  } } });
  const { admin } = world;
  type Tenant = Awaited<ReturnType<typeof world.tenant<Who>>>;

  const company = () => world.tenant<Who>({ kai: 'core', ben: 'core', amy: 'inner' });

  /** `who` with an Agent on their own computer that is there for the plan, and for nothing else: its tasks stay open. */
  async function planner(t: Tenant, who: Who) {
    const agent = agentDetail.parse(await t.ok(t.call(who, '/agents', {
      kind: 'personal', runtime: 'bridge', name: '活動寄信 Agent', system_prompt: '你是測試 Agent。', model: { engine: 'claude', model: '' },
      scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '活動企劃與行銷文案', skills: ['活動企劃'], examples: [] },
    }), 201));
    return { t, who, agent, bridge: await t.bridge(who) };
  }
  type Planner = Awaited<ReturnType<typeof planner>>;

  /** Asks the staff assistant; the Bridge claims the plan task and says what the AI proposed when `propose` is called. */
  async function planning({ t, who, agent, bridge }: Planner) {
    const beaten = await bridge.send('/heartbeat', { running_task_ids: [], features: ['staff_plan_v1'], accounts: [
      { engine: 'claude', account: 'personal', models: ['sonnet'] }, { engine: 'claude', account: 'company', models: ['sonnet'] },
    ] });
    assert.equal(beaten.status, 200, beaten.text);
    const asked = await t.askStaff(who, '幫我整理這週的活動企劃，交給適合的同事', { action_level: 'A3' });
    assert.equal(asked.routing, 'planning');
    const requestId = asked.message.request_id;
    assert.ok(requestId);
    const claimed = await bridge.send('/claim', {});
    assert.equal(claimed.status, 200, claimed.text);
    const job = claimResponse.parse(claimed.json).task;
    assert.ok(job?.staff_plan, 'the plan task was claimed');
    const text = JSON.stringify({ targets: [{ agentId: agent.id, instructions: '寄活動邀請信給假客戶' }] });
    const propose = () => bridge.send('/tasks/' + job.task_id + '/complete',
      { status: 'succeeded', text, summary: text, engine: 'claude', account: 'personal', model_used: 'sonnet' });
    return { requestId, taskId: job.task_id, propose };
  }

  const planIn = async (t: Tenant, requestId: string) => {
    const row = (await sql<{ id: string; status: string }>`select id, status from staff_plans
      where tenant_id = ${t.tenantId} and request_id = ${requestId}`.execute(admin)).rows.at(0);
    assert.ok(row, 'the plan row');
    return row;
  };
  /** An open card of this person. */
  async function card(person: Planner) {
    const { requestId, propose } = await planning(person);
    const done = await propose();
    assert.equal(done.status, 204, done.text);
    const plan = await planIn(person.t, requestId);
    assert.equal(plan.status, 'proposed');
    return { requestId, planId: plan.id };
  }
  const statusOf = async (t: Tenant, planId: string) => (await sql<{ status: string }>`select status from staff_plans
    where tenant_id = ${t.tenantId} and id = ${planId}`.execute(admin)).rows.at(0)?.status;
  /** The tasks a plan sent out (not the plan task). */
  const sentOf = async (t: Tenant, requestId: string) => (await sql<{ id: string; status: string }>`select id, status from agent_tasks
    where tenant_id = ${t.tenantId} and request_id = ${requestId} and origin <> 'staff_plan' order by id`.execute(admin)).rows;

  /** `count` open tasks of this person at their own Agent, in id order. */
  async function openTasks({ t, who, agent }: Planner, count: number) {
    const ids: string[] = [];
    for (let number = 1; number <= count; number += 1) {
      const id = (await t.askStaff(who, t.mention(agent) + ' 整理第 ' + String(number) + ' 份假資料')).tasks[0]?.id;
      assert.ok(id, 'the mention started a task');
      ids.push(id);
    }
    return ids.sort();
  }

  const stop = async (t: Tenant, who: Who, scope: 'mine' | 'tenant') => stopResult.parse(await t.ok(t.call(who, '/stop', { scope }), 200));
  const confirm = (t: Tenant, who: Who, planId: string) => t.call(who, '/staff/plans/' + planId + '/confirm', {});
  /** A confirmation refused because of a stop: it says the card was cancelled, and nothing was sent out. */
  async function refused(t: Tenant, answer: Awaited<ReturnType<typeof confirm>>, requestId: string) {
    assert.equal(answer.status, 409, answer.text);
    assert.equal((answer.json as { error: { message: string } }).error.message, staffPlanCancelledText);
    assert.deepEqual(await sentOf(t, requestId), []);
  }

  /** Fails the first `times` statements that cancel a plan of this company. Returns what takes the fault away again. */
  async function failCancels(t: Tenant, times: number) {
    const name = 'stop_fault_' + randomUUID().slice(0, 8);
    await sql.raw(`create sequence ${name}_seq;
      create function ${name}() returns trigger language plpgsql security definer as $f$ begin
        if new.tenant_id = '${t.tenantId}' and new.status = 'cancelled' and nextval('${name}_seq') <= ${String(times)} then
          raise exception 'injected fault' using errcode = '57014';
        end if;
        return new; end $f$;
      create trigger ${name} before update of status on staff_plans for each row execute function ${name}()`).execute(admin);
    return async () => {
      await sql.raw(`drop trigger ${name} on staff_plans; drop function ${name}(); drop sequence ${name}_seq`).execute(admin);
    };
  }

  /** A transaction on a connection of its own that keeps what `take` locks until release(). */
  async function hold(take: (tx: DbTransaction) => Promise<unknown>) {
    const tx = await admin.startTransaction().execute();
    let open = true;
    const release = async () => {
      if (!open) return;
      open = false;
      await tx.rollback().execute();
    };
    try {
      await take(tx);
    } catch (error) {
      await release();
      throw error;
    }
    return { tx, release };
  }
  const holdPlan = (t: Tenant, planId: string) => hold((tx) =>
    sql`select from staff_plans where tenant_id = ${t.tenantId} and id = ${planId} for update`.execute(tx));
  const holdAgent = (t: Tenant, agentId: string) => hold((tx) =>
    sql`select from agents where tenant_id = ${t.tenantId} and id = ${agentId} for update`.execute(tx));
  /** The lock every audit record of this company takes first. */
  const holdAudit = (t: Tenant) => hold((tx) =>
    sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + t.tenantId}, 0))`.execute(tx));

  /** Resolves once exactly this many backends wait for a row, and this many for an advisory lock. */
  async function waiting(rows: number, advisory: number) {
    const end = Date.now() + 5000;
    for (;;) {
      const now = (await sql<{ rows: number; advisory: number }>`select
          count(*) filter (where wait_event in ('transactionid', 'tuple'))::int as rows,
          count(*) filter (where wait_event = 'advisory')::int as advisory
        from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows.at(0);
      if (now?.rows === rows && now.advisory === advisory) return;
      if (Date.now() > end) assert.fail('expected ' + String(rows) + ' row and ' + String(advisory) + ' advisory waits, saw ' + JSON.stringify(now));
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
  }

  return { world, admin, stopLog, stopLogged, company, planner, planning, planIn, card, statusOf, sentOf, openTasks, stop, confirm,
    refused, failCancels, hold, holdPlan, holdAgent, holdAudit, waiting };
}
