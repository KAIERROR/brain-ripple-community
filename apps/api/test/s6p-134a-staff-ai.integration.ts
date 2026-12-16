import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sql } from 'kysely';
import { withSession, withSystemTenant } from '../src/db.ts';
import { admin, agentOf, as, bridgeOf, bump, code, db, id, insertPlan, people, task, tenantId } from './s6p-134a-world.ts';
import type { Who } from './s6p-134a-world.ts';

void test('agent_tasks.origin: after every migration a task of each origin (person, schedule, a2a, staff_plan) is written', async () => {
  for (const origin of ['person', 'schedule', 'a2a', 'staff_plan'] as const) assert.ok(await task('ann', origin), origin);
  await assert.rejects(task('ann', 'nobody' as 'person'), (error) => code(error) === '23514');
  // A new database ends with 119's list. One that has 119 already gets 088's last: run 088's own lines over the four
  // tasks above (and take them back), or a value missing there would pass here.
  const file = readFileSync(new URL('../migrations/088-staff-ai.sql', import.meta.url), 'utf8');
  const rebuild = file.match(/^ALTER TABLE agent_tasks (DROP|ADD) CONSTRAINT agent_tasks_origin_check\b[^;]*;/gm) ?? [];
  assert.equal(rebuild.length, 2);
  const takenBack = new Error('taken back');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    for (const line of rebuild) await sql.raw(line).execute(tx);
    throw takenBack;
  }), (error) => error === takenBack);
});

void test('the Bridge sweep never puts a 幕僚 plan task back in the queue', async () => {
  const plan = await task('ann', 'staff_plan');
  const work = await task('ann', 'person');
  const swept = await withSystemTenant(db, tenantId, async (tx) =>
    (await sql<{ task_id: string; to_status: string }>`select task_id, to_status from br_sweep_bridge_tasks(60)`.execute(tx)).rows);
  // The ordinary task of the offline Bridge waits for a Bridge; the plan task stays for sweepStaffPlans (rules fallback).
  assert.deepEqual(swept.filter((row) => [plan, work].includes(row.task_id)), [{ task_id: work, to_status: 'waiting_bridge' }]);
  const status = (await sql<{ status: string; claimed_by_bridge: string | null }>`select status, claimed_by_bridge from agent_tasks
    where tenant_id = ${tenantId} and id = ${plan}`.execute(admin)).rows[0];
  assert.deepEqual(status, { status: 'running', claimed_by_bridge: bridgeOf('ann') });
});

void test("leaving or removal deletes the person's 幕僚 plans and AI counts, nobody else's", async () => {
  await withSession(db, as('gone'), async (tx) => {
    await insertPlan(tx, { owner: 'gone' });
    await bump(tx, 'gone');
  });
  await withSession(db, as('ann'), async (tx) => {
    await insertPlan(tx);
    await bump(tx, 'ann');
  });
  // 147 is 081's, 089's and this ticket's version of one function: each one's rows must go on a fresh database.
  for (const who of ['gone', 'ann'] as const) {
    const unit = id('unit');
    await sql`insert into org_units (id, tenant_id, kind, name, created_by)
      values (${unit}, ${tenantId}, 'department', ${unit}, ${people[who]})`.execute(admin);
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${tenantId}, ${unit}, 'user', ${people[who]}, 'member', ${people[who]})`.execute(admin);
    await withSession(db, as(who), (tx) => sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, written_by,
      data_level) values (${id('mem')}, ${tenantId}, ${agentOf(who)}, ${people[who]}, 'note', 'owner', 'internal')`.execute(tx));
  }
  const left = async (who: Who) => (await sql<{ plans: number; usage: number; notes: number; units: number }>`select
    (select count(*)::int from agent_memories where tenant_id = ${tenantId} and owner_id = ${people[who]}) as notes,
    (select count(*)::int from org_unit_members where tenant_id = ${tenantId} and member_id = ${people[who]}) as units,
    (select count(*)::int from staff_plans where tenant_id = ${tenantId} and owner_id = ${people[who]}) as plans,
    (select count(*)::int from staff_ai_usage where tenant_id = ${tenantId} and user_id = ${people[who]}) as usage`
    .execute(admin)).rows[0] ?? { plans: -1, usage: -1, notes: -1, units: -1 };
  assert.deepEqual(await left('gone'), { plans: 1, usage: 1, notes: 1, units: 1 });
  await admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
    await sql`select * from br_remove_member_rows(${people.gone})`.execute(tx);
  });
  assert.deepEqual(await left('gone'), { plans: 0, usage: 0, notes: 0, units: 0 });
  const ann = await left('ann');
  assert.ok(ann.plans >= 1 && ann.usage === 1 && ann.notes === 1 && ann.units === 1, JSON.stringify(ann));
});
