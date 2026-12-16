import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { bridgePairResult, eventsResponse } from '@brain-ripple/contracts/bridge';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p60_' + suffix;
const alice = 'usr_s6p60_alice_' + suffix;
const carol = 'usr_s6p60_carol_' + suffix;
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const sessions: Record<string, string> = { alice, carol };
const app = createApp(db, (request) => {
  const userId = sessions[request.headers.get('cookie') ?? ''];
  return Promise.resolve(userId ? { tenantId, userId } : null);
},
  audit, { authzSync: sync, rateLimits: relaxed(), bridgeTokenPepper: 'card-ends-' + suffix });
const company = [{ engine: 'claude' as const, account: 'company', models: ['sonnet'] }];
const send = (path: string, body: object, who = 'alice') => app.request('/api' + path, {
  method: 'POST', headers: { cookie: who, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const call = async (path: string, body: object, status = 201, who = 'alice') => {
  const response = await send(path, body, who);
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<unknown>;
};
const bridge = (path: string, body: object, bearer = token) => app.request('/api/bridge' + path, {
  method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
// A task is read and run only by its asker (010): Carol's task on Alice's company Agent runs on Carol's own Bridge.
const carolBridge = { token: '', id: '' };
let token = '';
let bridgeId = '';
let agentId = '';
let teamAgentId = '';

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-60 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-60 fixture', ${tenantId}, now())`
      .execute(tx);
    await tx.insertInto('user').values({ id: alice, name: alice, email: alice + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: alice, role: 'admin', createdAt: new Date() })
      .execute();
    await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${alice}`.execute(tx);
    await tx.insertInto('user').values({ id: carol, name: carol, email: carol + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: carol, role: 'member', createdAt: new Date() })
      .execute();
    await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days'
      where tenant_id = ${tenantId} and user_id = ${carol}`.execute(tx);
  });
  for (const user of [alice, carol]) {
    await withSession(db, { tenantId, userId: user }, (tx) => sql`select br_create_staff(${tenantId}, ${user})`.execute(tx));
  }
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  agentId = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '寄信助理', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '寄信', skills: [], examples: [] },
  })).id;
  const room = channelRecord.parse(await call('/channels', { name: 'room-' + suffix, visibility: 'public', member_ids: [carol] })).id;
  teamAgentId = agentDetail.parse(await call('/agents', {
    kind: 'team', name: '公司寄信助理', home_channel_id: room, position: 'outer', system_prompt: '假資料。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '寄信', skills: [], examples: [] },
  })).id;
  const paired = bridgePairResult.parse(await call('/bridges', { device_name: 'S6p-60 筆電' }));
  token = paired.token;
  bridgeId = paired.bridge.id;
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] })).status, 200);
  const carolPaired = bridgePairResult.parse(await call('/bridges', { device_name: 'S6p-60 卡蘿筆電' }, 201, 'carol'));
  carolBridge.token = carolPaired.token;
  carolBridge.id = carolPaired.bridge.id;
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] }, carolBridge.token)).status, 200);
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

/** A task this Bridge runs, whose A3 action now waits on a pending card (asked through the events route). */
async function waitingCard(expires?: string, asker = { who: 'alice', name: '寄信助理', agent: () => agentId, bridge: () => ({ token, id: bridgeId }) }) {
  const asked = staffRequestResult.parse(await call('/staff/requests', {
    body: '@[' + asker.name + '](' + asker.agent() + ') 寄報價給客戶 ' + randomUUID().slice(0, 6), action_level: 'A3',
  }, 201, asker.who));
  const task = asked.tasks[0]?.id;
  assert.ok(task, 'the mention started a task');
  const runner = asker.bridge();
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${runner.id}, lease_until = now() + interval '30 seconds'
    where tenant_id = ${tenantId} and id = ${task}`.execute(admin);
  const events = await bridge('/tasks/' + task + '/events', {
    events: [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄出報價（假資料）' }],
  }, runner.token);
  assert.equal(events.status, 200, await events.clone().text());
  assert.equal(eventsResponse.parse(await events.json()).results[0]?.outcome, 'pending');
  const card = (await sql<{ id: string }>`select id from approvals where tenant_id = ${tenantId} and task_id = ${task}`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(card);
  if (expires) await sql`update approvals set expires_at = now() + ${expires}::interval where id = ${card}`.execute(admin);
  return { task, card };
}

const state = async (task: string, card: string) => ({
  card: (await sql<{ status: string }>`select status from approvals where id = ${card}`.execute(admin)).rows[0]?.status,
  task: (await sql<{ status: string }>`select status from agent_tasks where id = ${task}`.execute(admin)).rows[0]?.status,
});
const decided = async (card: string) => (await sql<{ metadata: unknown }>`select metadata from audit_records
  where tenant_id = ${tenantId} and object_id = ${card} and action = 'approval.decided' order by seq`.execute(admin)).rows
  .map((row) => row.metadata);
const pendingIds = async () => ((await (await app.request('/api/approvals?status=pending', { headers: { cookie: 'alice' } }))
  .json()) as { items: { id: string }[] }).items.map((item) => item.id);

// Every way a task with a waiting A3 card can end. Each ends the card once, with an audit record that says why.
const endings: { name: string; end: (task: string) => Response | Promise<Response>; task: string; reason: string }[] = [
  { name: 'the Bridge reports failed (F-1)', task: 'failed', reason: 'task_ended',
    end: (task) => bridge('/tasks/' + task + '/complete', { status: 'failed', text: '寄信失敗', summary: '', engine: 'claude',
      account: 'company', model_used: 'sonnet', error_kind: 'other' }) },
  { name: 'the Bridge reports cancelled', task: 'cancelled', reason: 'task_ended',
    end: (task) => bridge('/tasks/' + task + '/complete', { status: 'cancelled', text: '', summary: '', engine: 'claude',
      account: 'company', model_used: 'sonnet' }) },
  { name: 'the Bridge reports stopped', task: 'stopped', reason: 'task_ended',
    end: (task) => bridge('/tasks/' + task + '/complete', { status: 'stopped', text: '', summary: '', engine: 'claude',
      account: 'company', model_used: 'sonnet' }) },
  { name: 'the asker cancels', task: 'cancelled', reason: 'task_ended', end: (task) => send('/tasks/' + task + '/cancel', {}) },
  { name: 'an emergency stop', task: 'stopped', reason: 'emergency_stop', end: () => send('/stop', { scope: 'mine' }) },
];

for (const ending of endings) {
  void test('S6p-60: ' + ending.name + ': the waiting A3 card is stopped, once, and the record says why', async () => {
    const { task, card } = await waitingCard();
    const response = await ending.end(task);
    assert.ok(response.status === 200 || response.status === 204, String(response.status) + ' ' + await response.clone().text());
    assert.deepEqual(await state(task, card), { card: 'stopped', task: ending.task });
    assert.deepEqual(await decided(card), [{ from: 'pending', to: 'stopped', reason: ending.reason }]);
    assert.ok(!(await pendingIds()).includes(card), 'no longer waiting for the asker');
    // A stopped card cannot be approved or kept afterwards.
    for (const decision of ['approve', 'keep_draft'] as const) {
      assert.equal((await send('/approvals/' + card, { decision, via: 'button' })).status, 409);
    }
    assert.equal((await send('/approvals/' + card + '/resubmit', {})).status, 409);
    assert.equal((await decided(card)).length, 1);
  });
}

void test('a card that expires while its approval waits for the task lock is refused', async () => {
  const { task, card } = await waitingCard('1 second');
  let approve!: Promise<Response>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where id = ${task} for update`.execute(tx);
    approve = Promise.resolve(send('/approvals/' + card, { decision: 'approve', via: 'button' }));
    const started = Date.now();
    for (;;) {
      const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and wait_event in ('transactionid', 'tuple')`.execute(admin)).rows.at(0);
      if (Number(waiting?.n) >= 1) break;
      assert.ok(Date.now() - started < 5000, 'the approval waits on the task');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 1800));
  });
  const response = await approve;
  assert.equal(response.status, 409, await response.clone().text());
  assert.notEqual((await state(task, card)).card, 'approved');
});

void test('an approved card that expires while the action waits for the task lock is not used', async () => {
  const { task, card } = await waitingCard();
  // The asker approved it; the Bridge runs again and asks for the same action with the card's id.
  await sql`update approvals set status = 'approved', decided_by = ${alice}, decided_at = now(),
    expires_at = now() + interval '1 second' where id = ${card}`.execute(admin);
  await sql`update agent_tasks set status = 'running' where id = ${task}`.execute(admin);
  let asked!: Promise<Response>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where id = ${task} for update`.execute(tx);
    asked = Promise.resolve(bridge('/tasks/' + task + '/events', {
      events: [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄出報價（假資料）', approval_id: card }],
    }));
    const started = Date.now();
    for (;;) {
      const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and wait_event in ('transactionid', 'tuple')`.execute(admin)).rows.at(0);
      if (Number(waiting?.n) >= 1) break;
      assert.ok(Date.now() - started < 5000, 'the action waits on the task');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 1800));
  });
  const response = await asked;
  assert.equal(response.status, 200, await response.clone().text());
  assert.notEqual(eventsResponse.parse(await response.json()).results[0]?.outcome, 'allowed');
  assert.equal((await sql<{ consumed_at: Date | null }>`select consumed_at from approvals where id = ${card}`.execute(admin))
    .rows[0]?.consumed_at, null);
});

const carolAsks = { who: 'carol', name: '公司寄信助理', agent: () => teamAgentId, bridge: () => carolBridge };
const companyEndings: { name: string; end: (task: string) => Response | Promise<Response>; task: string; reason: string }[] = [
  { name: 'the asker\'s Bridge reports failed', task: 'failed', reason: 'task_ended',
    end: (task) => bridge('/tasks/' + task + '/complete', { status: 'failed', text: '寄信失敗', summary: '', engine: 'claude',
      account: 'company', model_used: 'sonnet', error_kind: 'other' }, carolBridge.token) },
  { name: 'the asker cancels', task: 'cancelled', reason: 'task_ended', end: (task) => send('/tasks/' + task + '/cancel', {}, 'carol') },
  { name: 'the owner (not the asker) stops everything of hers', task: 'stopped', reason: 'emergency_stop',
    end: () => send('/stop', { scope: 'mine' }) },
];
for (const ending of companyEndings) {
  void test('company Agent, asker is not the owner: ' + ending.name + ': the card is stopped', async () => {
    const { task, card } = await waitingCard(undefined, carolAsks);
    assert.equal((await sql<{ origin_user_id: string }>`select origin_user_id from approvals where id = ${card}`.execute(admin))
      .rows[0]?.origin_user_id, carol);
    const response = await ending.end(task);
    assert.ok(response.status === 200 || response.status === 204, String(response.status) + ' ' + await response.clone().text());
    assert.deepEqual(await state(task, card), { card: 'stopped', task: ending.task });
    assert.deepEqual(await decided(card), [{ from: 'pending', to: 'stopped', reason: ending.reason }]);
    assert.equal((await send('/approvals/' + card, { decision: 'approve', via: 'button' }, 'carol')).status, 409);
  });
}
