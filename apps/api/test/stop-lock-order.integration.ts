import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p47_' + suffix;
const alice = 'usr_s6p47_alice_' + suffix;
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => Promise.resolve(request.headers.get('cookie') === 'alice' ? { tenantId, userId: alice } : null),
  audit, { authzSync: sync, rateLimits: relaxed(), bridgeTokenPepper: 'stop-lock-' + suffix });
const company = [{ engine: 'claude' as const, account: 'company', models: ['sonnet'] }];
const send = (path: string, body: object) => app.request('/api' + path, {
  method: 'POST', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const call = async (path: string, body: object, status = 201) => {
  const response = await send(path, body);
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<unknown>;
};
let token = '';
let bridgeId = '';
let agentId = '';
const beat = (running: string[]) => app.request('/api/bridge/heartbeat', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify({ accounts: company, running_task_ids: running }),
});

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-47 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-47 fixture', ${tenantId}, now())`
      .execute(tx);
    await tx.insertInto('user').values({ id: alice, name: alice, email: alice + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: alice, role: 'admin', createdAt: new Date() })
      .execute();
    await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${alice}`.execute(tx);
  });
  await withSession(db, { tenantId, userId: alice }, (tx) => sql`select br_create_staff(${tenantId}, ${alice})`.execute(tx));
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  agentId = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '本機助理', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] },
  })).id;
  const paired = bridgePairResult.parse(await call('/bridges', await confirmedPair((p, b) => call(p, b), { device_name: 'S6p-47 筆電' })));
  token = paired.token;
  bridgeId = paired.bridge.id;
  assert.equal((await beat([])).status, 200);
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

/** `count` new tasks that this Bridge has claimed and is running, in id order. */
async function runningTasks(count: number) {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const asked = staffRequestResult.parse(await call('/staff/requests', { body: '@[本機助理](' + agentId + ') 整理第 ' + String(i) + ' 份' }));
    const id = asked.tasks[0]?.id;
    assert.ok(id, 'the mention started a task');
    ids.push(id);
  }
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId},
      lease_until = now() + interval '30 seconds'
    where tenant_id = ${tenantId} and id = any(${ids}::text[])`.execute(admin);
  return ids.sort();
}

/** Resolves once `count` backends wait on a row lock. */
async function rowWaiters(count: number) {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and wait_event in ('transactionid', 'tuple')`
      .execute(admin)).rows.at(0);
    if (Number(waiting?.n) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('expected ' + String(count) + ' backends waiting on a row');
}

const deadlocks = async () => Number((await sql<{ n: string }>`select deadlocks as n from pg_stat_database
  where datname = current_database()`.execute(admin)).rows[0]?.n);

void test('stop queued on the first task, then a heartbeat for the second: both finish, no deadlock', async () => {
  const [first, second] = await runningTasks(2);
  assert.ok(first && second);
  const before = await deadlocks();
  let stop!: Promise<Response>;
  let heartbeat!: Promise<Response>;
  // Someone holds the first task (a Bridge result, a cancel). Stop queues on it first; then the heartbeat, which
  // reports the second task, comes in. Released, stop takes the first and goes on to the second: the heartbeat must
  // not be holding the second (its lease) while it waits for the first.
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${first} for update`.execute(tx);
    stop = Promise.resolve(send('/stop', { scope: 'mine' }));
    await rowWaiters(1);
    heartbeat = Promise.resolve(beat([second]));
    await rowWaiters(2);
  });
  const [stopped, beaten] = await Promise.all([stop, heartbeat]);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(beaten.status, 200, await beaten.clone().text());
  // The heartbeat waited for stop, so it tells the Bridge to drop the second task.
  assert.ok(heartbeatResponse.parse(await beaten.json()).cancel_task_ids.includes(second));
  assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
});

void test('stop, heartbeats and a cancel together, 30 times: no deadlock, every call answers', async () => {
  const before = await deadlocks();
  for (let round = 0; round < 30; round += 1) {
    const ids = await runningTasks(3);
    const reported = round % 2 === 0 ? [...ids].reverse() : ids;
    const calls = await Promise.all([
      beat(reported.slice(1)),
      send('/stop', { scope: 'mine' }),
      beat(reported),
      send('/tasks/' + ids[1] + '/cancel', {}),
    ]);
    const statuses = await Promise.all(calls.map(async (response) => String(response.status) + ' ' + (response.status >= 400 ? await response.text() : '')));
    assert.ok(statuses.every((status) => /^(200|409) /.test(status)), 'round ' + String(round) + ': ' + statuses.join(' | '));
    const open = (await sql<{ n: string }>`select count(*) as n from agent_tasks where tenant_id = ${tenantId}
      and id = any(${ids}::text[]) and status not in ('stopped', 'cancelled')`.execute(admin)).rows.at(0);
    assert.equal(Number(open?.n), 0, 'round ' + String(round) + ': every task ended');
  }
  assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
});

void test('a cancel locks a sub-task that sorts before its parent without holding the parent first', async () => {
  const [child, parent] = await runningTasks(2);
  assert.ok(child && parent);
  // The lower id becomes a sub-task of the higher one (ids are random, so this happens): the stop locks the child
  // first. A cancel that held the parent while it waited for the child closed a cycle with it.
  await sql`update handoffs h set parent_task_id = ${parent} from agent_tasks t where t.tenant_id = ${tenantId}
    and t.id = ${child} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(admin);
  let cancelled!: Promise<Response>;
  const parentWasFree = await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${child} for update`.execute(tx);
    cancelled = Promise.resolve(send('/tasks/' + parent + '/cancel', {}));
    await rowWaiters(1);
    // On its own (autocommit) from another connection: 55P03 when the cancel already holds the parent.
    try {
      await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${parent} for update nowait`.execute(admin);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === '55P03') return false;
      throw error;
    }
  });
  assert.equal(parentWasFree, true, 'the cancel waited for the sub-task without holding the parent');
  const response = await cancelled;
  assert.equal(response.status, 200, await response.clone().text());
  const statuses = (await sql<{ id: string; status: string }>`select id, status from agent_tasks where tenant_id = ${tenantId}
    and id = any(${[child, parent]}::text[]) order by id`.execute(admin)).rows.map((row) => row.status);
  assert.deepEqual(statuses, ['cancelled', 'cancelled'], 'the sub-task ended with its parent');
});

/** GET as alice (the card lists expire due cards first). */
const read = (path: string) => app.request('/api' + path, { headers: { cookie: 'alice' } });

void test('a decision card expiring while the stop runs: the task before the card, both finish', async () => {
  const [taskId] = await runningTasks(1);
  assert.ok(taskId);
  await sql`update agent_tasks set status = 'awaiting_decision' where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin);
  const cardId = 'dcc_s6p47_' + randomUUID().slice(0, 8);
  await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, due_at)
    values (${cardId}, ${tenantId}, ${taskId}, ${agentId}, ${alice}, '要用哪一版？',
      ${JSON.stringify([{ id: 'a', label: 'A 版', detail: '' }, { id: 'b', label: 'B 版', detail: '' }])}::jsonb,
      now() - interval '1 minute')`.execute(admin);
  const before = await deadlocks();
  let stop!: Promise<Response>;
  let listed!: Promise<Response>;
  // The stop queues on the task first; then the card list expires the due card. Released, the stop takes the task
  // and goes on to its card (br_stop_decision_cards): the expiry must not be holding the card while it waits.
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${taskId} for update`.execute(tx);
    stop = Promise.resolve(send('/stop', { scope: 'mine' }));
    await rowWaiters(1);
    listed = Promise.resolve(read('/decision-cards'));
    await rowWaiters(2);
  });
  const [stopped, list] = await Promise.all([stop, listed]);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(list.status, 200, await list.clone().text());
  const card = (await sql<{ status: string }>`select status from decision_cards where tenant_id = ${tenantId} and id = ${cardId}`
    .execute(admin)).rows.at(0);
  assert.equal(card?.status, 'stopped', 'the stop got there first and ended the card with its task');
  assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
});

void test('an approval card expiring in a heartbeat while the stop runs: no deadlock', async () => {
  // The lower id is the Bridge's running task; the higher one waits on an approval card that is past due.
  const [running, waiting] = await runningTasks(2);
  assert.ok(running && waiting);
  await sql`update agent_tasks set status = 'awaiting_approval', claimed_by_bridge = null where tenant_id = ${tenantId}
    and id = ${waiting}`.execute(admin);
  const approvalId = 'apr_s6p47_' + randomUUID().slice(0, 8);
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, expires_at)
    values (${approvalId}, ${tenantId}, ${waiting}, ${agentId}, ${alice}, 'mail.send', '寄給客戶（假資料）',
      now() - interval '1 minute')`.execute(admin);
  const before = await deadlocks();
  let stop!: Promise<Response>;
  let heartbeat!: Promise<Response>;
  // The stop queues on the running task (lowest id) holding nothing. The heartbeat then expires the card (locks the
  // waiting task, writes audit) and reaches the running task's lease. Released, the stop takes the running task and
  // goes on to the waiting one: the heartbeat must not be holding it, nor the audit lock, at that point.
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${running} for update`.execute(tx);
    stop = Promise.resolve(send('/stop', { scope: 'mine' }));
    await rowWaiters(1);
    heartbeat = Promise.resolve(beat([running]));
    await rowWaiters(2);
  });
  const [stopped, beaten] = await Promise.all([stop, heartbeat]);
  assert.equal(stopped.status, 200, await stopped.clone().text());
  assert.equal(beaten.status, 200, await beaten.clone().text());
  const card = (await sql<{ status: string }>`select status from approvals where tenant_id = ${tenantId} and id = ${approvalId}`
    .execute(admin)).rows.at(0);
  assert.equal(card?.status, 'expired', 'the heartbeat expired the card');
  assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
});
