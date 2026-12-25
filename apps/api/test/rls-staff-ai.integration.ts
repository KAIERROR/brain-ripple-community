import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { bridgeFeature } from '@brain-ripple/contracts/bridge';
import { staffAiPerDay, staffPlanCandidatesMax } from '@brain-ripple/contracts/policy';
import { withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { clearOfTheHour } from './hour-edge.ts';
import {
  admin, agentOf, as, bridgeOf, bump, code, db, id, insertPlan, otherCompany, people, task, tenantId,
} from './s6p-134a-world.ts';
import type { Who } from './s6p-134a-world.ts';

void test('staff_plans: only the owner reads and writes a plan; no delete; who, which request and the offered agents never change', async () => {
  const planId = (await withSession(db, as('ann'), (tx) => insertPlan(tx))).rows[0]?.id;
  assert.ok(planId);
  const seen = (who: Who) => withSession(db, as(who), async (tx) =>
    (await sql`select id from staff_plans where id = ${planId}`.execute(tx)).rows.length);
  assert.equal(await seen('ann'), 1);
  assert.equal(await seen('ben'), 0, 'another person of the same company');
  assert.equal(await seen('eli'), 0, 'a person of another company');
  // Writing a plan for someone else, or into another company, is refused by the policy.
  await assert.rejects(withSession(db, as('ben'), (tx) => insertPlan(tx, { owner: 'ann' })), (error) => code(error) === '42501');
  await assert.rejects(withSession(db, as('eli'), (tx) => sql`insert into staff_plans (id, tenant_id, owner_id, request_id,
      status, input, candidate_ids, expires_at)
    values (${id('spl')}, ${tenantId}, ${people.eli}, ${id('req')}, 'planning', '{}'::jsonb, '{}'::text[], now())`.execute(tx)),
  (error) => code(error) === '42501');
  // Another person's update reaches nothing.
  const touched = await withSession(db, as('ben'), (tx) =>
    sql`update staff_plans set status = 'cancelled' where id = ${planId}`.execute(tx));
  assert.equal(touched.numAffectedRows, 0n);
  // The owner changes the plan's life, never who, which request, the fallback input or the offered agents.
  for (const change of [sql`owner_id = ${people.ben}`, sql`request_id = ${id('req')}`, sql`input = '{}'::jsonb`,
    sql`candidate_ids = '{}'::text[]`, sql`tenant_id = ${otherCompany}`]) {
    await assert.rejects(withSession(db, as('ann'), (tx) => sql`update staff_plans set ${change} where id = ${planId}`.execute(tx)),
      (error) => code(error) === '42501');
  }
  await assert.rejects(withSession(db, as('ann'), (tx) => sql`delete from staff_plans where id = ${planId}`.execute(tx)),
    (error) => code(error) === '42501');
  const changed = await withSession(db, as('ann'), (tx) =>
    sql`update staff_plans set status = 'proposed', summary = 'FAKE 一句話', expires_at = now() + interval '24 hours'
      where id = ${planId}`.execute(tx));
  assert.equal(changed.numAffectedRows, 1n);
  // At most staffPlanCandidatesMax agents offered.
  await assert.rejects(withSession(db, as('ann'), (tx) => sql`insert into staff_plans (id, tenant_id, owner_id, request_id,
      status, input, candidate_ids, expires_at)
    values (${id('spl')}, ${tenantId}, ${people.ann}, ${id('req')}, 'planning', '{}'::jsonb,
      ${Array.from({ length: staffPlanCandidatesMax + 1 }, (_, n) => 'agt_x' + String(n))}::text[], now())`.execute(tx)),
  (error) => code(error) === '23514');
});

void test("staff_plans: a plan's task is the owner's own 幕僚 plan task; a confirmed plan has its time; a reason only on fallback", async () => {
  const own = await task('ann', 'staff_plan');
  const someoneElses = await task('ben', 'staff_plan');
  const notAPlan = await task('ann', 'person');
  // The foreign key alone would take any task of the company: the policy wants the owner's own plan task.
  for (const planTaskId of [someoneElses, notAPlan]) {
    await assert.rejects(withSession(db, as('ann'), (tx) => insertPlan(tx, { planTaskId })), (error) => code(error) === '42501',
      planTaskId);
  }
  const planId = (await withSession(db, as('ann'), (tx) => insertPlan(tx, { planTaskId: own }))).rows[0]?.id;
  assert.ok(planId);
  await assert.rejects(withSession(db, as('ann'), (tx) =>
    sql`update staff_plans set plan_task_id = ${someoneElses} where id = ${planId}`.execute(tx)), (error) => code(error) === '42501');
  for (const plan of [{ status: 'confirmed' }, { status: 'fallback', reason: null }, { status: 'planning', reason: 'timeout' }]) {
    await assert.rejects(withSession(db, as('ann'), (tx) => insertPlan(tx, plan)), (error) => code(error) === '23514',
      JSON.stringify(plan));
  }
  for (const plan of [{ status: 'confirmed', decidedAt: true }, { status: 'fallback', reason: 'quota' }]) {
    await withSession(db, as('ann'), (tx) => insertPlan(tx, plan));
  }
  // A plan task runs only on a Bridge.
  await assert.rejects(task('ann', 'staff_plan', 'cloud'), (error) => code(error) === '23514');
});

void test("agent_tasks: the app writes a 'staff_plan' task only for the asker's own 幕僚, hop 1, no parent, A0", async () => {
  const staffOf = { ann: id('agt'), ben: id('agt') };
  await admin.transaction().execute(async (tx) => {
    for (const who of ['ann', 'ben'] as const) {
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${staffOf[who]}, ${tenantId}, 'staff', 'S6p-134a 幕僚', ${people[who]}, 'test', 'bridge',
          ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
          ${JSON.stringify({ summary: 'S6p-134a', skills: [], examples: [] })})
        on conflict (tenant_id, owner_id) where kind = 'staff' do nothing`.execute(tx);
    }
  });
  // A fixture may already have made a 幕僚: use the one there is.
  for (const who of ['ann', 'ben'] as const) {
    const staff = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and owner_id = ${people[who]}
      and kind = 'staff'`.execute(admin)).rows.at(0);
    assert.ok(staff, who);
    staffOf[who] = staff.id;
  }
  const parent = await task('ann', 'person');
  const write = (plan: { agent?: string; hop?: number; parent?: string | null; level?: string; origin?: string }) =>
    withSession(db, as('ann'), async (tx) => {
      const handoffId = id('hnd');
      const taskId = id('tsk');
      const agent = plan.agent ?? staffOf.ann;
      await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
        values (${handoffId}, ${tenantId}, ${people.ann}, ${agent}, ${plan.hop ?? 1}, ${plan.parent ?? null},
          ${JSON.stringify({ action_level: plan.level ?? 'A0' })}::jsonb)`.execute(tx);
      await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
          request_id, origin)
        values (${taskId}, ${tenantId}, ${handoffId}, ${agent}, ${people.ann}, 'queued', 'bridge', 'internal', ${id('req')},
          ${plan.origin ?? 'staff_plan'})`.execute(tx);
      return taskId;
    });
  const refused = { "someone else's 幕僚": { agent: staffOf.ben }, 'not a 幕僚': { agent: agentOf('ann') }, 'hop 2': { hop: 2 },
    'a parent task': { parent }, 'not A0': { level: 'A1' } };
  for (const [name, plan] of Object.entries(refused)) {
    await assert.rejects(write(plan), (error) => code(error) === '42501', name);
  }
  // The same shapes are fine for other work: only 'staff_plan' is narrowed.
  assert.ok(await write({ agent: agentOf('ann'), level: 'A1', origin: 'person' }));
  const own = await write({});
  assert.ok(own);
  // No task becomes a plan task, and a plan task's action limit stays A0.
  const person = await write({ origin: 'person' });
  await assert.rejects(withSession(db, as('ann'), (tx) =>
    sql`update agent_tasks set origin = 'staff_plan' where id = ${person}`.execute(tx)), (error) => code(error) === '42501');
  await assert.rejects(withSession(db, as('ann'), (tx) =>
    sql`update agent_tasks set action_ceiling = 'A1' where id = ${own}`.execute(tx)), (error) => code(error) === '42501');
  const kept = await withSession(db, as('ann'), (tx) =>
    sql`update agent_tasks set action_ceiling = 'A0', progress = 'ok' where id = ${own}`.execute(tx));
  assert.equal(kept.numAffectedRows, 1n);
});

const taskRow = async (taskId: string) => (await sql<{ limited_touched: boolean; agent_id: string; origin_user_id: string }>`
  select limited_touched, agent_id, origin_user_id from agent_tasks where id = ${taskId}`.execute(admin)).rows[0];

void test("agent_tasks: the app marks its asker's task as having read a limited document, and never takes the mark back", async () => {
  const run = await task('ann', 'person');
  const mark = (value: boolean) => withSession(db, as('ann'), (tx) =>
    sql`update agent_tasks set limited_touched = ${value} where id = ${run}`.execute(tx));
  assert.equal((await mark(true)).numAffectedRows, 1n);
  assert.equal((await taskRow(run)).limited_touched, true);
  assert.equal((await mark(false)).numAffectedRows, 1n, 'the update itself goes through');
  assert.equal((await taskRow(run)).limited_touched, true, 'the mark stays');
});

void test("agent_tasks: the right to write the limited mark writes no other column, such as the task's Agent or asker", async () => {
  const run = await task('ann', 'person');
  const before = await taskRow(run);
  // The column grant refuses ("permission denied for table …"); a row rule or a trigger would say something else.
  const columnRefused = (error: unknown) =>
    code(error) === '42501' && (error as Error).message.includes('permission denied for table agent_tasks');
  for (const change of [sql`agent_id = ${agentOf('ben')}`, sql`origin_user_id = ${people.ben}`]) {
    await assert.rejects(withSession(db, as('ann'), (tx) =>
      sql`update agent_tasks set limited_touched = true, ${change} where id = ${run}`.execute(tx)), columnRefused);
  }
  assert.deepEqual(await taskRow(run), before, 'nothing of the task changed');
});

const taipeiToday = async (tx: DbTransaction) =>
  (await sql<{ day: string }>`select ((now() at time zone 'Asia/Taipei')::date)::text as day`.execute(tx)).rows[0]?.day;

void test("staff_ai_usage: only today's (Taipei) count, never down, never past the daily limit; each person's own", async () => {
  await clearOfTheHour();
  assert.equal((await withSession(db, as('ann'), (tx) =>
    sql<{ limit: number }>`select br_staff_ai_per_day() as limit`.execute(tx))).rows[0]?.limit, staffAiPerDay,
  'contracts policy.ts staffAiPerDay and br_staff_ai_per_day() say the same');
  // The app cannot write another day: the row is today's whatever it sends.
  const first = await withSession(db, as('ann'), async (tx) => ({ row: (await bump(tx, 'ann')).rows[0], today: await taipeiToday(tx) }));
  assert.deepEqual(first.row, { day: first.today, count: 1 });
  assert.equal((await withSession(db, as('ann'), (tx) => bump(tx, 'ann', first.today))).rows[0]?.count, 2);
  const set = (who: Who, count: number) => withSession(db, as(who), (tx) =>
    sql`update staff_ai_usage set count = ${count} where user_id = ${people.ann}`.execute(tx));
  await assert.rejects(set('ann', 1), (error) => code(error) === '23514', 'the count never goes down');
  await assert.rejects(set('ann', staffAiPerDay + 1), (error) => code(error) === '23514', 'never past the daily limit');
  assert.equal((await set('ann', staffAiPerDay)).numAffectedRows, 1n);
  await assert.rejects(withSession(db, as('ann'), (tx) => bump(tx, 'ann', first.today)), (error) => code(error) === '23514');
  await assert.rejects(withSession(db, as('ann'), (tx) =>
    sql`update staff_ai_usage set day = '2000-01-01' where user_id = ${people.ann}`.execute(tx)), (error) => code(error) === '42501');
  // Each person's own.
  assert.equal((await set('ben', staffAiPerDay)).numAffectedRows, 0n);
  assert.equal((await withSession(db, as('ben'), (tx) =>
    sql`select 1 from staff_ai_usage where user_id = ${people.ann}`.execute(tx))).rows.length, 0);
  await assert.rejects(withSession(db, as('ben'), (tx) => sql`insert into staff_ai_usage (tenant_id, user_id, day, count)
    values (${tenantId}, ${people.ann}, current_date, 1)`.execute(tx)), (error) => code(error) === '42501');
  // A past day's row (written with the trigger off, as the admin) no longer changes.
  await admin.transaction().execute(async (tx) => {
    await sql`alter table staff_ai_usage disable trigger staff_ai_usage_cap`.execute(tx);
    await sql`insert into staff_ai_usage (tenant_id, user_id, day, count) values (${tenantId}, ${people.ben}, '2000-01-01', 3)`
      .execute(tx);
    await sql`alter table staff_ai_usage enable trigger staff_ai_usage_cap`.execute(tx);
  });
  await assert.rejects(withSession(db, as('ben'), (tx) =>
    sql`update staff_ai_usage set count = 4 where user_id = ${people.ben} and day = '2000-01-01'`.execute(tx)),
  (error) => code(error) === '23514');
  // A new day starts at 1.
  assert.equal((await withSession(db, as('ben'), (tx) => bump(tx, 'ben'))).rows[0]?.count, 1);
});

void test("bridges.features: the owner's Bridge writes only names the contract knows", async () => {
  const write = (who: Who, features: string[]) => withSession(db, as(who), (tx) =>
    sql`update bridges set features = ${features}::text[] where id = ${bridgeOf('ann')}`.execute(tx));
  assert.equal((await write('ann', [...bridgeFeature.options])).numAffectedRows, 1n);
  assert.equal((await write('ann', [])).numAffectedRows, 1n);
  assert.equal((await write('ben', [...bridgeFeature.options])).numAffectedRows, 0n, 'another person\'s Bridge');
  await assert.rejects(write('ann', ['staff_plan_v2']), (error) => code(error) === '23514');
  await assert.rejects(write('ann', Array.from({ length: 9 }, () => 'staff_plan_v1')), (error) => code(error) === '23514');
});
