import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p127a_' + suffix;
const alice = 'usr_s6p127a_alice_' + suffix;
const carol = 'usr_s6p127a_carol_' + suffix;
const teamAgentId = 'agt_s6p127a_team_' + suffix;
const otherAgentId = 'agt_s6p127a_other_' + suffix;
const model = JSON.stringify({ engine: 'claude', model: '' });
const scope = JSON.stringify({ space_ids: [], channel_ids: [], tools: [] });
const capability = JSON.stringify({ summary: 'S6p-127a', skills: [], examples: [] });

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-127a fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-127a fixture', ${tenantId}, now())`
      .execute(tx);
    for (const id of [alice, carol]) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: id === alice ? 'admin' : 'member', createdAt: new Date(),
      }).execute();
    }
    for (const agent of [teamAgentId, otherAgentId]) {
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
        values (${agent}, ${tenantId}, 'personal', ${'S6p-127a ' + agent}, ${alice}, 'test', 'bridge', ${model}, ${scope},
          ${capability})`.execute(tx);
    }
  });
});

after(async () => {
  await sql`update approvals set status = 'stopped' where tenant_id = ${tenantId} and status = 'pending'`.execute(admin);
  await db.destroy();
  await admin.destroy();
});

/** A finished task that `asker` gave the team Agent. */
async function task(asker: string) {
  const id = 'tsk_s6p127a_' + randomUUID();
  const handoffId = 'hnd_s6p127a_' + randomUUID();
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoffId}, ${tenantId}, ${asker}, ${teamAgentId}, 1, '{}'::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
      request_id, origin, finished_at)
    values (${id}, ${tenantId}, ${handoffId}, ${teamAgentId}, ${asker}, 'succeeded', 'bridge', 'public',
      ${'req_' + randomUUID()}, 'person', now())`.execute(admin);
  return id;
}

const insertApproval = (taskId: string, agent: string, userId: string, asker: string) =>
  withSession(db, { tenantId, userId }, (tx) =>
    sql<{ id: string }>`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail)
      values (${'apr_' + randomUUID()}, ${tenantId}, ${taskId}, ${agent}, ${asker}, 'fixture.action', 'Fixture approval')
      returning id`.execute(tx));

void test('an approval must match its task asker and agent', async (t) => {
  const aliceTask = await task(alice);
  const carolTask = await task(carol);
  // Control: the right asker, Agent and session may insert, so each refusal below points at the policy, not the fixture.
  assert.equal((await insertApproval(aliceTask, teamAgentId, alice, alice)).rows.length, 1, 'control: own task, its Agent');
  await t.test('agent must match', async () => {
    await assert.rejects(insertApproval(aliceTask, otherAgentId, alice, alice), { code: '42501' });
  });
  await assert.rejects(insertApproval(carolTask, teamAgentId, alice, alice), { code: '42501' }, 'another asker’s hidden task is refused');
  // The same insert must fail on the asker check itself, not only because task_read hides Carol's task from Alice:
  // widen task_read to the whole workspace inside one admin transaction that is always rolled back, so no other test
  // ever sees the wider policy.
  await t.test('task asker must match even when task_read shows the task', async () => {
    const rollback = new Error('rolled back');
    await assert.rejects(admin.transaction().execute(async (tx) => {
      await sql`alter policy task_read on agent_tasks using (tenant_id = br_tenant())`.execute(tx);
      await sql`set local role brain_ripple_app`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${alice}, true)`.execute(tx);
      assert.equal((await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${carolTask}`.execute(tx)).rows.length,
        1, 'control: with task_read widened Alice sees Carol\'s task');
      await sql`savepoint asker`.execute(tx);
      await assert.rejects(sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail)
        values (${'apr_' + randomUUID()}, ${tenantId}, ${carolTask}, ${teamAgentId}, ${alice}, 'fixture.action', 'Fixture approval')`
        .execute(tx), { code: '42501' });
      await sql`rollback to savepoint asker`.execute(tx);
      throw rollback;
    }), (error) => error === rollback);
  });
  await assert.rejects(insertApproval(carolTask, teamAgentId, carol, alice), { code: '42501' }, 'session asker must match');
  assert.equal((await insertApproval(carolTask, teamAgentId, carol, carol)).rows.length, 1);
});

void test('a decision card keeps its readers when its draft becomes the label', async () => {
  // Alice owns the Agent that both asked; a card with a draft is for an asker who owns its Agent (migration 128).
  const card = async (asker: string) => {
    const taskId = await task(asker);
    const id = 'dcc_' + randomUUID();
    const options = JSON.stringify([{ id: 'revise', label: '改寫' }, { id: 'discard', label: '放棄' }]);
    await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, speech_draft,
        status, due_at)
      values (${id}, ${tenantId}, ${taskId}, ${teamAgentId}, ${asker}, '假問題', ${options}::jsonb, '假草稿', 'stopped', now())`
      .execute(admin);
    return { taskId, id };
  };
  const own = await card(alice);
  const asked = await card(carol);
  const read = async (userId: string, company = tenantId) => (await withSession(db, { tenantId: company, userId }, (tx) =>
    sql<{ id: string; speech_draft: string | null }>`select id, speech_draft from decision_cards
      where id in (${own.id}, ${asked.id})`.execute(tx))).rows;
  assert.deepEqual(await read(alice), [{ id: own.id, speech_draft: '假草稿' }]);
  assert.deepEqual(await read(carol), []);

  for (const { taskId } of [own, asked]) {
    const { rows } = await withSession(db, { tenantId, userId: alice }, (tx) =>
      sql<{ outcome: string }>`select br_remove_task_output(${taskId})->>'outcome' as outcome`.execute(tx));
    assert.deepEqual(rows, [{ outcome: 'removed' }]);
  }
  assert.deepEqual(await read(alice), [{ id: own.id, speech_draft: '已由管理員移除' }]);
  assert.deepEqual(await read(carol), [], 'an asker who does not own the Agent');
  assert.deepEqual(await read(alice, 'tnt_elsewhere_' + suffix), [], 'another company');
});
