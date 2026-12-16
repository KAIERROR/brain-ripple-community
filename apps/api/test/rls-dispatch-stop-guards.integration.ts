import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Level = 'internal' | 'confidential';

/** A company with `asker` and `doer` (inner) and a team Agent the doer owns: the doer's way to count as who dispatched. */
async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b102h_' + suffix;
  const ids = { asker: 'usr_s5b102h_asker_' + suffix, doer: 'usr_s5b102h_doer_' + suffix };
  const agentId = 'agt_s5b102h_' + suffix;
  const channelId = 'chn_s5b102h_' + suffix;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-02h fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'S5b1-02h fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, id] of Object.entries(ids)) {
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() })
        .execute();
    }
    await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days' where tenant_id = ${tenantId}`.execute(tx);
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channelId}, ${tenantId}, ${'agent-home-' + suffix}, '', 'private', ${ids.doer})`.execute(tx);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${agentId}, ${tenantId}, 'team', ${'派工 ' + suffix}, ${ids.doer}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channelId}, 'inner')`.execute(tx);
  });
  type Name = keyof typeof ids;
  /** A card the asker asked for through the doer's Agent, under an open task of it; the doer executes. */
  const card = async (status: 'pending' | 'needs_confirm' = 'pending', level: Level = 'internal') => {
    const key = randomUUID().slice(0, 12);
    const [id, workItem, task, handoff] = ['dsp_' + key, 'wi_' + key, 'tsk_' + key, 'hnd_' + key];
    await admin.transaction().execute(async (tx) => {
      await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
        values (${workItem}, ${tenantId}, '派工測試', '', ${ids.asker}, 'open', ${ids.asker}, ${level})`.execute(tx);
      await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
        values (${handoff}, ${tenantId}, ${ids.asker}, ${agentId}, 1, ${JSON.stringify({
          task: { title: '派工測試', instructions: '派工測試', expected_output: '' }, context: { message_ids: [], source_ids: [] } })}::jsonb)`
        .execute(tx);
      await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
        values (${task}, ${tenantId}, ${handoff}, ${agentId}, ${ids.asker}, 'running', 'bridge', 'internal', ${'req_' + key})`.execute(tx);
    });
    await withSession(db, { tenantId, userId: ids.asker }, (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id,
        dispatcher_kind, dispatcher_id, assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status,
        handler_ids, auto, parent_task_id)
      values (${id}, ${tenantId}, ${workItem}, 'agent', ${agentId}, 'user', ${ids.doer}, ${ids.asker}, ${level}, '請幫忙整理', '一份摘要',
        ${status}, ${sql`array[${'user:' + ids.doer}]`}, ${status === 'needs_confirm'}, ${task})`.execute(tx));
    return id;
  };
  /** `who` moves the card in one transaction, through each status in turn; how many rows the last write changed. */
  const move = (who: Name, id: string, ...statuses: string[]) => withSession(db, { tenantId, userId: ids[who] }, async (tx) => {
    let rows = 0;
    for (const status of statuses) {
      rows = Number((await sql`update dispatch_cards set status = ${status} where tenant_id = ${tenantId} and id = ${id}`.execute(tx))
        .numAffectedRows ?? 0n);
    }
    return rows;
  });
  const statusOf = async (id: string) => (await sql<{ status: string }>`select status from dispatch_cards
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0]?.status;
  return { tenantId, ids, card, move, statusOf };
}

const refused = (work: Promise<unknown>) => assert.rejects(work, { code: '42501' });

void test('the executor stops their own card in no open state, the asker stops it in each', async () => {
  const f = await fixture();
  // How the doer gets the card to each state (nothing: as it was dispatched).
  const paths: Record<string, string[]> = { needs_confirm: [], pending: [], in_progress: ['in_progress'],
    submitted: ['in_progress', 'submitted'], returned: ['returned'], transfer_pending: ['transfer_pending'] };
  for (const [state, path] of Object.entries(paths)) {
    const id = await f.card(state === 'needs_confirm' ? 'needs_confirm' : 'pending');
    for (const status of path) assert.equal(await f.move('doer', id, status), 1, state);
    assert.equal(await f.statusOf(id), state);
    // A card waiting for the asker's confirmation is hidden from its executor (091, 114): no row to change.
    if (state === 'needs_confirm') assert.equal(await f.move('doer', id, 'stopped'), 0);
    else await assert.rejects(f.move('doer', id, 'stopped'), { code: '42501', message: /the executor never stops their own card/ }, state);
    assert.equal(await f.statusOf(id), state);
    assert.equal(await f.move('asker', id, 'stopped'), 1, state);
    assert.equal(await f.statusOf(id), 'stopped');
  }
});

void test('moving the card on first in the same transaction does not let its executor stop it', async () => {
  const f = await fixture();
  const id = await f.card();
  for (const first of ['in_progress', 'returned', 'transfer_pending']) {
    await refused(f.move('doer', id, first, 'stopped'));
    assert.equal(await f.statusOf(id), 'pending', first);
  }
});

void test('a person of another company changes no card here, under either company', async () => {
  const f = await fixture();
  const other = await fixture();
  const id = await f.card();
  for (const tenantId of [f.tenantId, other.tenantId]) {
    const result = await withSession(db, { tenantId, userId: other.ids.asker }, (tx) =>
      sql`update dispatch_cards set status = 'stopped' where id = ${id}`.execute(tx));
    assert.equal(Number(result.numAffectedRows ?? 0n), 0, tenantId);
  }
  assert.equal(await f.statusOf(id), 'pending');
  assert.equal(await f.move('asker', id, 'stopped'), 1);
});

void test('an asker lowered below the level of the card no longer stops it', async () => {
  const f = await fixture();
  const id = await f.card('pending', 'confidential');
  const tier = (value: string) => sql`update member_tiers set tier = ${value}, updated_at = now() - interval '10 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.asker}`.execute(admin);
  await tier('outer');
  assert.equal(await f.move('asker', id, 'stopped'), 0);
  assert.equal(await f.statusOf(id), 'pending');
  await tier('inner');
  assert.equal(await f.move('asker', id, 'stopped'), 1);
});
