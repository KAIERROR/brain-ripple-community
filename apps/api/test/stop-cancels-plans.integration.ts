import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import pg from 'pg';
import { withSession } from '../src/db.ts';
import { startPlanWorld } from './stop-plans-world.ts';

// An emergency stop also ends the 幕僚 plans that wait for their owner's confirmation (emergency-stop.ts). Whatever
// becomes of the plans, the stop itself is stored, and a plan asked for before it cannot be confirmed (stop-record.ts).

let w: Awaited<ReturnType<typeof startPlanWorld>>;
before(async () => { w = await startPlanWorld('stop-plans'); });
after(async () => { await w.world.close(); });

void test('an own stop cancels the open plan of the person who pressed, and nobody else\'s', async () => {
  const t = await w.company();
  const mine = await w.card(await w.planner(t, 'kai'));
  const other = await w.card(await w.planner(t, 'ben'));
  assert.equal((await w.stop(t, 'kai', 'mine')).complete, true);
  assert.equal(await w.statusOf(t, mine.planId), 'cancelled');
  assert.equal(await w.statusOf(t, other.planId), 'proposed');
  assert.deepEqual(await t.auditRows('staff_plan.cancelled'), [{ actor_id: t.ids.kai, object_id: mine.planId,
    metadata: { from: 'proposed', to: 'cancelled', reason: 'emergency_stop' } }]);
  await w.refused(t, await w.confirm(t, 'kai', mine.planId), mine.requestId);
  await t.auditChain();
});

void test('a company stop cancels the open plan of another person, who is told', async () => {
  const t = await w.company();
  const { planId, requestId } = await w.card(await w.planner(t, 'kai'));
  const { frames } = await t.connect('kai');
  assert.equal((await w.stop(t, 'ben', 'tenant')).complete, true);
  assert.equal(await w.statusOf(t, planId), 'cancelled');
  assert.deepEqual(await t.auditRows('staff_plan.cancelled'), [{ actor_id: t.ids.ben, object_id: planId,
    metadata: { from: 'proposed', to: 'cancelled', reason: 'emergency_stop' } }]);
  await t.until(() => Promise.resolve(frames.some((frame) => frame.type === 'staff_plan.updated'
    && frame.plan.id === planId && frame.plan.status === 'cancelled')), 'the owner\'s card to change');
  await w.refused(t, await w.confirm(t, 'kai', planId), requestId);
  await t.auditChain();
});

void test('a company stop leaves the plans of every other company alone', async () => {
  const [t, elsewhere] = [await w.company(), await w.company()];
  const { planId } = await w.card(await w.planner(elsewhere, 'kai'));
  assert.equal((await w.stop(t, 'ben', 'tenant')).complete, true);
  assert.equal(await w.statusOf(elsewhere, planId), 'proposed');
  assert.equal((await w.confirm(elsewhere, 'kai', planId)).status, 200);
});

void test('cancelling everyone\'s plans is refused below the core tier, by the database itself', async () => {
  const t = await w.company();
  const { planId } = await w.card(await w.planner(t, 'kai'));
  await assert.rejects(withSession(w.world.db, t.sessionOf('amy'), (tx) => sql`select * from br_cancel_proposed_plans()`.execute(tx)),
    { code: '42501' });
  for (const scope of ['mine', 'tenant']) assert.equal((await t.call('amy', '/stop', { scope })).status, 403, scope);
  assert.equal(await w.statusOf(t, planId), 'proposed');
});

void test('a stop whose plans cannot be cancelled still stops the work, and says that it is not complete', async () => {
  const t = await w.company();
  const kai = await w.planner(t, 'kai');
  const { planId } = await w.card(kai);
  const open = await w.openTasks(kai, 2);
  const mend = await w.failCancels(t, 1000);
  try {
    const answer = await w.stop(t, 'kai', 'mine');
    assert.equal(answer.complete, false);
    assert.deepEqual(answer.stopped_task_ids.sort(), open);
    for (const id of open) assert.equal((await t.taskRow(id)).status, 'stopped');
    assert.equal((await t.auditRows('agent.emergency_stop')).length, 1);
    assert.equal(await w.statusOf(t, planId), 'proposed');
  } finally {
    await mend();
  }
  // Pressed again, as the answer asks for.
  assert.equal((await w.stop(t, 'kai', 'mine')).complete, true);
  assert.equal(await w.statusOf(t, planId), 'cancelled');
});

void test('plans that could not be cancelled with the stop are cancelled right after it', async () => {
  const t = await w.company();
  const { planId } = await w.card(await w.planner(t, 'kai'));
  const mend = await w.failCancels(t, 1);
  try {
    assert.equal((await w.stop(t, 'ben', 'tenant')).complete, true);
  } finally {
    await mend();
  }
  assert.equal(await w.statusOf(t, planId), 'cancelled');
  // One stop, one record of it.
  assert.equal((await t.auditRows('agent.emergency_stop')).length, 1);
  await t.auditChain();
});

void test('a company stop refuses my confirmation even when it could not cancel my plan', async () => {
  const t = await w.company();
  const { planId, requestId } = await w.card(await w.planner(t, 'kai'));
  const mend = await w.failCancels(t, 1000);
  try {
    assert.equal((await w.stop(t, 'ben', 'tenant')).complete, false);
  } finally {
    await mend();
  }
  assert.equal(await w.statusOf(t, planId), 'proposed');
  // Which came first is told by the records' numbers: a server clock that ran behind changes nothing.
  await sql`update audit_records set recorded_at = recorded_at - interval '1 hour'
    where tenant_id = ${t.tenantId} and action = 'agent.emergency_stop'`.execute(w.admin);
  await w.refused(t, await w.confirm(t, 'kai', planId), requestId);
});

void test('my own stop refuses my confirmation even when it could not cancel my plan', async () => {
  const t = await w.company();
  const { planId, requestId } = await w.card(await w.planner(t, 'kai'));
  const mend = await w.failCancels(t, 1000);
  try {
    assert.equal((await w.stop(t, 'kai', 'mine')).complete, false);
  } finally {
    await mend();
  }
  assert.equal(await w.statusOf(t, planId), 'proposed');
  await w.refused(t, await w.confirm(t, 'kai', planId), requestId);
});

void test('someone else stopping their own work does not keep me from confirming my plan', async () => {
  const t = await w.company();
  const { planId, requestId } = await w.card(await w.planner(t, 'kai'));
  assert.equal((await w.stop(t, 'ben', 'mine')).complete, true);
  assert.equal(await w.statusOf(t, planId), 'proposed');
  const answer = await w.confirm(t, 'kai', planId);
  assert.equal(answer.status, 200, answer.text);
  assert.equal((await w.sentOf(t, requestId)).length, 1);
});

void test('a plan asked for after a stop can be confirmed', async () => {
  const t = await w.company();
  const kai = await w.planner(t, 'kai');
  await w.stop(t, 'kai', 'mine');
  await w.stop(t, 'ben', 'tenant');
  const { planId, requestId } = await w.card(kai);
  // Many records since: the plan's first one is no longer among the newest that are read in one go.
  await sql`insert into audit_records (id, tenant_id, seq, actor_id, action, object_id, metadata, recorded_at, prev_hash, hash)
    select 'aud_fill_' || n, ${t.tenantId}, (select max(seq) from audit_records where tenant_id = ${t.tenantId}) + n, ${t.ids.ben},
      'task.status_changed', 'tsk_fill', '{}'::jsonb, now(), repeat('0', 64), repeat('0', 64)
    from generate_series(1, 1100) as n`.execute(w.admin);
  const answer = await w.confirm(t, 'kai', planId);
  assert.equal(answer.status, 200, answer.text);
  assert.equal((await w.sentOf(t, requestId)).length, 1);
});

void test('a plan without a record of when it was asked for cannot be confirmed', async () => {
  const t = await w.company();
  const { planId } = await w.card(await w.planner(t, 'kai'));
  // A copy of the plan with a request and a plan task of its own, and without a record.
  const [unknown, request, task] = [planId + '_copy', 'req_stop_copy', 'tsk_stop_copy'];
  await sql`insert into agent_tasks select (jsonb_populate_record(null::agent_tasks, to_jsonb(k) || jsonb_build_object(
      'id', ${task}::text, 'request_id', ${request}::text))).*
    from agent_tasks k join staff_plans p on p.tenant_id = k.tenant_id and p.plan_task_id = k.id
    where p.tenant_id = ${t.tenantId} and p.id = ${planId}`.execute(w.admin);
  await sql`insert into staff_plans (id, tenant_id, owner_id, request_id, plan_task_id, status, input, candidate_ids, items, level, expires_at)
    select ${unknown}, tenant_id, owner_id, ${request}, ${task}, status, input, candidate_ids, items, level, expires_at
    from staff_plans where tenant_id = ${t.tenantId} and id = ${planId}`.execute(w.admin);
  const answer = await w.confirm(t, 'kai', unknown);
  assert.equal(answer.status, 409, answer.text);
  assert.deepEqual(await w.sentOf(t, request), []);
  assert.equal(await w.statusOf(t, unknown), 'proposed');
  // The plan it is a copy of has its record.
  assert.equal((await w.confirm(t, 'kai', planId)).status, 200);
});

void test('looking for a stop reads the audit records along their key, never all of them', async () => {
  const t = await w.company();
  const { planId } = await w.card(await w.planner(t, 'kai'));
  await sql`insert into audit_records (id, tenant_id, seq, actor_id, action, object_id, metadata, recorded_at, prev_hash, hash)
    select 'aud_fill_' || n, ${t.tenantId}, (select max(seq) from audit_records where tenant_id = ${t.tenantId}) + n, ${t.ids.ben},
      'task.status_changed', 'tsk_fill', '{}'::jsonb, now(), repeat('0', 64), repeat('0', 64)
    from generate_series(1, 10000) as n`.execute(w.admin);
  await sql`analyze audit_records`.execute(w.admin);
  const newest = (await sql<{ seq: string }>`select max(seq)::text as seq from audit_records
    where tenant_id = ${t.tenantId}`.execute(w.admin)).rows.at(0)?.seq;
  assert.ok(newest);
  // The queries inside the two functions, as Postgres ran them for the person who confirms (auto_explain, which only the
  // admin role may load).
  const client = new pg.Client({ connectionString: process.env.DATABASE_ADMIN_TEST_URL });
  await client.connect();
  try {
    let lines: string[] = [];
    client.on('notice', (notice) => { lines.push(notice.message ?? ''); });
    await client.query('begin');
    await client.query(`select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [t.tenantId, t.ids.kai]);
    for (const line of [`load 'auto_explain'`, 'set local auto_explain.log_min_duration = 0',
      'set local auto_explain.log_nested_statements = on', 'set local auto_explain.log_analyze = on',
      'set local client_min_messages = log']) await client.query(line);
    for (const [name, query, values] of [
      ['br_audit_stop_since_asked', 'select asked, stopped from br_audit_stop_since_asked($1)', [planId]],
      ['br_audit_stopped_after', 'select stopped from br_audit_stopped_after($1, $2)', [planId, newest]],
    ] as const) {
      lines = [];
      assert.equal((await client.query(query, [...values])).rowCount, 1, name);
      const plans = lines.filter((line) => line.includes('audit_records'));
      assert.ok(plans.length > 0, name + ' reads audit_records');
      for (const plan of plans) {
        assert.match(plan, /Index Scan.* audit_records_pkey/, name);
        assert.match(plan, /Index Cond: .*tenant_id/, name);
        assert.doesNotMatch(plan, /Seq Scan/, name);
      }
    }
    await client.query('rollback');
  } finally {
    await client.end();
  }
});
