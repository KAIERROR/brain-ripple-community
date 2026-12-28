import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { startBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { bridgePairResult, claimResponse, eventsResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import { approveCheckMs, Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
// People the permission service cannot answer about right now.
const unanswered = new Set<string>();
const sync = new AuthzSync(db, new Proxy(memoryAuthz(), {
  get(target, name) {
    const value = Reflect.get(target, name) as unknown;
    if (typeof value !== 'function') return value;
    return (...args: unknown[]) => name === 'checkTenant' && unanswered.has(String(args[1]))
      ? Promise.reject(new AuthzUnavailable())
      : (value as (...input: unknown[]) => unknown).apply(target, args);
  },
}));

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p60_' + suffix;
const alice = 'usr_s6p60_alice_' + suffix;
const carol = 'usr_s6p60_carol_' + suffix;
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
// Company people who approved a card and then lose that right, one way each.
const dave = 'usr_s6p60_dave_' + suffix;
const erin = 'usr_s6p60_erin_' + suffix;
const frank = 'usr_s6p60_frank_' + suffix;
const gwen = 'usr_s6p60_gwen_' + suffix;
const henry = 'usr_s6p60_henry_' + suffix;
const iris = 'usr_s6p60_iris_' + suffix;
const inner = [carol, dave, erin, frank, gwen, henry, iris];
const sessions: Record<string, string> = { alice, carol, frank, iris };
const api = () => createApp(db, (request) => {
  const userId = sessions[request.headers.get('cookie') ?? ''];
  return Promise.resolve(userId ? { tenantId, userId } : null);
},
  audit, { authzSync: sync, rateLimits: relaxed(), bridgeTokenPepper: 'card-ends-' + suffix, claimWaitMs: 300 });
const app = api();
const company = [{ engine: 'claude' as const, account: 'company' as const, models: ['sonnet'] }];
const send = (path: string, body: object, who = 'alice') => app.request('/api' + path, {
  method: 'POST', headers: { cookie: who, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const call = async (path: string, body: object, status = 201, who = 'alice') => {
  const response = await send(path, body, who);
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<unknown>;
};
const bridge = (path: string, body: object, bearer = token, server = app) => server.request('/api/bridge' + path, {
  method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
// A task is read and run only by its asker (010): Carol's task on Alice's company Agent runs on Carol's own Bridge.
const carolBridge = { token: '', id: '' };
// Two more Macs of Alice's, for a task that moves on from the one that asked.
const secondMac = { token: '', id: '' };
const thirdMac = { token: '', id: '' };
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
    for (const id of inner) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() })
        .execute();
      await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  for (const user of [alice, ...inner]) {
    await withSession(db, { tenantId, userId: user }, (tx) => sql`select br_create_staff(${tenantId}, ${user})`.execute(tx));
  }
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  agentId = agentDetail.parse(await call('/agents', {
    kind: 'personal', name: '寄信助理', system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '寄信', skills: [], examples: [] },
  })).id;
  const room = channelRecord.parse(await call('/channels', { name: 'room-' + suffix, visibility: 'public', member_ids: inner })).id;
  teamAgentId = agentDetail.parse(await call('/agents', {
    kind: 'team', name: '公司寄信助理', home_channel_id: room, position: 'outer', system_prompt: '假資料。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '寄信', skills: [], examples: [] },
  })).id;
  const paired = bridgePairResult.parse(await call('/bridges', await confirmedPair((p, b) => call(p, b), { device_name: 'S6p-60 筆電' })));
  token = paired.token;
  bridgeId = paired.bridge.id;
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] })).status, 200);
  for (const mac of [secondMac, thirdMac]) {
    const other = bridgePairResult.parse(await call('/bridges', await confirmedPair((p, b) => call(p, b), { device_name: 'S6p-60 另一台' })));
    Object.assign(mac, { token: other.token, id: other.bridge.id });
  }
  const carolPaired = bridgePairResult.parse(await call('/bridges', await confirmedPair((p, b) => call(p, b, 201, 'carol'), { device_name: 'S6p-60 卡蘿筆電' }), 201, 'carol'));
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
const refusals = async (card: string) => (await sql<{ metadata: unknown }>`select metadata from audit_records
  where tenant_id = ${tenantId} and object_id = ${card} and action = 'approval.delivery_refused' order by seq`.execute(admin)).rows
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

async function untilWaiting(count: number, what: string) {
  const started = Date.now();
  for (;;) {
    const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity where datname = current_database()
      and wait_event_type = 'Lock' and wait_event in ('transactionid', 'tuple')`.execute(admin)).rows.at(0);
    if (Number(waiting?.n) >= count) return;
    assert.ok(Date.now() - started < 5000, what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

void test('a card that expires while its approval waits for the task lock is refused', async () => {
  const { task, card } = await waitingCard('1 second');
  let approve!: Promise<Response>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where id = ${task} for update`.execute(tx);
    approve = Promise.resolve(send('/approvals/' + card, { decision: 'approve', via: 'button' }));
    await untilWaiting(1, 'the approval waits on the task');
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
    await untilWaiting(1, 'the action waits on the task');
    await new Promise((resolve) => setTimeout(resolve, 1800));
  });
  const response = await asked;
  assert.equal(response.status, 200, await response.clone().text());
  assert.notEqual(eventsResponse.parse(await response.json()).results[0]?.outcome, 'allowed');
  assert.equal((await sql<{ consumed_at: Date | null }>`select consumed_at from approvals where id = ${card}`.execute(admin))
    .rows[0]?.consumed_at, null);
});

/** The task goes on at this Mac. */
const movesTo = (task: string, mac: { id: string } | null) => sql`update agent_tasks set status = ${mac ? 'running' : 'queued'},
  claimed_by_bridge = ${mac?.id ?? null}, lease_until = ${mac ? sql`now() + interval '30 seconds'` : null}
  where tenant_id = ${tenantId} and id = ${task}`.execute(admin);
/** A card one Mac asked for, approved by `approver` and never handed over; the task has moved to the second Mac. */
async function leftApproved(approver = alice, expires = '1 hour') {
  const { task, card } = await waitingCard(undefined,
    { who: 'alice', name: '公司寄信助理', agent: () => teamAgentId, bridge: () => ({ token, id: bridgeId }) });
  await sql`update approvals set status = 'approved', decided_by = ${approver}, decided_at = now(),
    expires_at = now() + ${expires}::interval where id = ${card}`.execute(admin);
  await movesTo(task, secondMac);
  return { task, card };
}
/** The same action again, without naming a card. */
async function asksAgain(task: string, bearer = secondMac.token, server = app) {
  const response = await bridge('/tasks/' + task + '/events', {
    events: [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄出報價（假資料）' }],
  }, bearer, server);
  assert.equal(response.status, 200, await response.clone().text());
  return eventsResponse.parse(await response.json()).results[0]?.outcome;
}
const used = async (card: string) => (await sql<{ consumed_at: Date | null }>`select consumed_at from approvals where id = ${card}`
  .execute(admin)).rows[0]?.consumed_at !== null;
const heartbeat = async (bearer: string, task: string) => {
  const response = await bridge('/heartbeat', { accounts: company, running_task_ids: [task] }, bearer);
  assert.equal(response.status, 200, await response.clone().text());
  return heartbeatResponse.parse(await response.json()).approvals.filter((item) => item.task_id === task);
};

// The ways someone stops being a person who may approve.
const lowered = async (id: string) => {
  const changed = await app.request('/api/members/' + id + '/tier', {
    method: 'PUT', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify({ tier: 'outer' }),
  });
  assert.equal(changed.status, 200, await changed.clone().text());
};
const removed = async (id: string) => {
  const gone = await app.request('/api/members/' + id, { method: 'DELETE', headers: { cookie: 'alice' } });
  assert.equal(gone.status, 204, await gone.clone().text());
};
const leaves = async (who: string) => {
  const left = await send(workspaceApiPaths.leave.replace(/^\/api/, ''), {}, who);
  assert.ok(left.ok, String(left.status) + ' ' + await left.clone().text());
};

void test('after the task moves to another Mac, an approval lets the same action through once', async () => {
  const { task, card } = await waitingCard();
  await call('/approvals/' + card, { decision: 'approve', via: 'button' }, 200);
  await movesTo(task, secondMac);
  assert.deepEqual(await heartbeat(secondMac.token, task), [], 'the answer is for the Mac that asked');
  assert.equal(await asksAgain(task), 'allowed');
  assert.equal(await used(card), true);
  assert.equal(await asksAgain(task), 'pending');
});

void test('an approval past its time does not let the action through on another Mac', async () => {
  const { task, card } = await leftApproved(alice, '-1 minutes');
  assert.equal(await asksAgain(task), 'pending');
  assert.equal(await used(card), false);
});

void test('an approval that expires while another Mac waits for the task lock is not used', async () => {
  const { task, card } = await leftApproved(alice, '1 second');
  let asked!: ReturnType<typeof asksAgain>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where id = ${task} for update`.execute(tx);
    asked = asksAgain(task);
    await untilWaiting(1, 'the action waits on the task');
    await new Promise((resolve) => setTimeout(resolve, 1800));
  });
  assert.equal(await asked, 'pending');
  assert.equal(await used(card), false);
});

void test('an approval by someone who may still approve is used on another Mac', async () => {
  const { task, card } = await leftApproved(carol);
  assert.equal(await asksAgain(task), 'allowed');
  assert.equal(await used(card), true);
});

void test('an approval is not used on another Mac once its approver is in a lower tier', async () => {
  const { task, card } = await leftApproved(dave);
  await lowered(dave);
  assert.deepEqual(await heartbeat(secondMac.token, task), []);
  assert.equal(await asksAgain(task), 'pending');
  assert.equal(await used(card), false);
});

void test('an approval is not used on another Mac once its approver was removed', async () => {
  const { task, card } = await leftApproved(erin);
  await removed(erin);
  assert.deepEqual(await heartbeat(secondMac.token, task), []);
  assert.equal(await asksAgain(task), 'pending');
  assert.equal(await used(card), false);
});

void test('an approval is not used on another Mac once its approver left the company', async () => {
  const { task, card } = await leftApproved(frank);
  await leaves('frank');
  assert.deepEqual(await heartbeat(secondMac.token, task), []);
  assert.equal(await asksAgain(task), 'pending');
  assert.equal(await used(card), false);
});

void test('two requests at once use an approval once, and a third Mac cannot use it again', async () => {
  const { task, card } = await leftApproved();
  // A second server: nothing but the database orders the two.
  const other = api();
  let asked: ReturnType<typeof asksAgain>[] = [];
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where id = ${task} for update`.execute(tx);
    asked = [asksAgain(task), asksAgain(task, secondMac.token, other)];
    await untilWaiting(2, 'both requests wait');
  });
  const outcomes = await Promise.all(asked);
  assert.equal(outcomes.filter((outcome) => outcome === 'allowed').length, 1, JSON.stringify(outcomes));
  assert.equal(await used(card), true);
  await movesTo(task, thirdMac);
  assert.equal(await asksAgain(task, thirdMac.token), 'pending');
});

void test('the Mac that asked gets its approval from a heartbeat, not by asking again', async () => {
  const { task, card } = await leftApproved();
  await movesTo(task, { id: bridgeId });
  assert.equal(await asksAgain(task, token), 'pending');
  assert.equal(await used(card), false);
});

void test('an unused approval past its time becomes expired after the task moved on, and the task goes on', async () => {
  const { task, card } = await leftApproved(alice, '-1 minutes');
  assert.deepEqual(await heartbeat(secondMac.token, task), []);
  assert.deepEqual(await state(task, card), { card: 'expired', task: 'running' });
  assert.deepEqual(await decided(card), [{ from: 'approved', to: 'expired' }]);
  await heartbeat(secondMac.token, task);
  assert.equal((await decided(card)).length, 1, 'told once');
  // The same while the task waits for a Mac: opening the approvals is enough.
  const queued = await leftApproved(alice, '-1 minutes');
  await movesTo(queued.task, null);
  await pendingIds();
  assert.deepEqual(await state(queued.task, queued.card), { card: 'expired', task: 'queued' });
});

void test('an approval still on its way to the Mac that asked is left to it', async () => {
  const { task, card } = await leftApproved(alice, '-1 minutes');
  await movesTo(task, { id: bridgeId });
  await pendingIds();
  assert.deepEqual(await state(task, card), { card: 'approved', task: 'running' });
  assert.deepEqual(await decided(card), []);
  // It is past its time: the Mac hears no, and asks again.
  assert.deepEqual(await heartbeat(token, task), [{ task_id: task, decision: 'reject', approval_id: card }]);
  assert.equal(await used(card), true);
  assert.equal(await asksAgain(task, token), 'pending');
});

void test('an approval that was used stays approved past its time after the task moved on', async () => {
  const { task, card } = await waitingCard();
  await call('/approvals/' + card, { decision: 'approve', via: 'button' }, 200);
  assert.deepEqual(await heartbeat(token, task), [{ task_id: task, decision: 'approve', approval_id: card }]);
  const records = await decided(card);
  await movesTo(task, secondMac);
  await sql`update approvals set expires_at = now() - interval '1 minute' where id = ${card}`.execute(admin);
  assert.deepEqual(await heartbeat(secondMac.token, task), []);
  await pendingIds();
  assert.deepEqual(await state(task, card), { card: 'approved', task: 'running' });
  assert.deepEqual(await decided(card), records, 'no record that it expired');
});

/** As leftApproved, with the task still at the Mac that asked. */
async function onItsWay(approver: string) {
  const { task, card } = await leftApproved(approver);
  await movesTo(task, { id: bridgeId });
  return { task, card };
}

void test('the Mac that asked hears once of an approval by someone who may still approve', async () => {
  const { task, card } = await onItsWay(carol);
  assert.deepEqual(await heartbeat(token, task), [{ task_id: task, decision: 'approve', approval_id: card }]);
  assert.equal(await used(card), true);
  assert.deepEqual(await heartbeat(token, task), []);
  assert.deepEqual(await refusals(card), []);
});

void test('a person\'s no ends the task: no answer goes out, and it is no refusal by the service', async () => {
  const { task, card } = await waitingCard();
  await call('/approvals/' + card, { decision: 'reject', via: 'button' }, 200);
  assert.equal((await state(task, card)).task, 'cancelled');
  assert.deepEqual(await heartbeat(token, task), []);
  assert.deepEqual(await refusals(card), []);
});

for (const [how, approver, loses] of [
  ['is in a lower tier', gwen, () => lowered(gwen)],
  ['was removed', henry, () => removed(henry)],
  ['left the company', iris, () => leaves('iris')],
] as const) {
  void test('the Mac that asked hears no, and asks again, once the approver ' + how, async () => {
    const { task, card } = await onItsWay(approver);
    await loses();
    assert.deepEqual(await heartbeat(token, task), [{ task_id: task, decision: 'reject', approval_id: card }]);
    assert.deepEqual(await refusals(card), [{ task_id: task }]);
    assert.equal(await used(card), true);
    assert.equal(await asksAgain(task, token), 'pending');
  });
}

void test('an approval whose approver cannot be checked waits, and goes out once the check answers', async () => {
  const { task, card } = await onItsWay(carol);
  unanswered.add(carol);
  try {
    assert.deepEqual(await heartbeat(token, task), []);
    assert.equal(await used(card), false);
  } finally {
    unanswered.delete(carol);
  }
  assert.deepEqual(await heartbeat(token, task), [{ task_id: task, decision: 'approve', approval_id: card }]);
  assert.equal(await used(card), true);
});

void test('a run that starts over at the same Mac is not given an earlier answer; another Mac may still use it', async () => {
  await call('/stop', { scope: 'mine' }, 200); // nothing else of hers is queued
  const { task, card } = await leftApproved();
  await movesTo(task, null);
  const claimed = await bridge('/claim', {});
  assert.equal(claimed.status, 200, await claimed.clone().text());
  assert.equal(claimResponse.parse(await claimed.json()).task?.task_id, task);
  assert.deepEqual(await heartbeat(token, task), []);
  assert.equal(await used(card), false);
  await movesTo(task, secondMac);
  assert.equal(await asksAgain(task), 'allowed');
});

async function until(what: string, reached: () => boolean | Promise<boolean>) {
  const started = Date.now();
  while (!await reached()) {
    assert.ok(Date.now() - started < 8000, what);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The Bridge program at one Mac: it takes the task and tries `detail`, after a few heartbeats. `done`: what it went on to do. */
async function program(t: TestContext, bearer: string, task: string, detail: string) {
  const server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: api().fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  const seen = { beats: 0, done: [] as string[] };
  const later = (count: number) => { const from = seen.beats; return until('heartbeats', () => seen.beats >= from + count); };
  const runs = startBridge({
    apiUrl: 'http://127.0.0.1:' + String((server.address() as AddressInfo).port), token: bearer, accounts: company,
    heartbeatMs: 100, log: () => undefined, onHeartbeat: () => { seen.beats += 1; },
    execute: async (job, tools) => {
      if (job.task_id === task) {
        await later(3);
        if (await tools.requestAction({ type: 'action_request', level: 'A3', action: 'mail.send', detail })) seen.done.push(detail);
      }
      return { status: 'succeeded', text: '做完了', summary: '', engine: 'claude', account: 'company', model_used: 'sonnet' };
    },
  });
  t.after(async () => {
    await runs.stop();
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  });
  return { done: seen.done, later };
}

for (const [where, mac] of [['at another Mac', secondMac], ['started over at the same Mac', null]] as const) {
  void test('the Bridge program, ' + where + ', does a different action only after its own approval', async (t) => {
    await call('/stop', { scope: 'mine' }, 200); // nothing else of hers is queued
    const { task, card } = await waitingCard();
    await call('/approvals/' + card, { decision: 'approve', via: 'button' }, 200);
    await movesTo(task, null);
    const other = '寄給另一個人（假資料）';
    const running = await program(t, mac?.token ?? token, task, other);
    const asked = async () => (await sql<{ id: string }>`select id from approvals
      where tenant_id = ${tenantId} and task_id = ${task} and id <> ${card}`.execute(admin)).rows.at(0)?.id;
    await until('it asks', async () => await asked() !== undefined);
    await running.later(3);
    assert.deepEqual(running.done, [], 'the earlier approval was for something else');
    assert.equal(await used(card), false);
    await call('/approvals/' + (await asked() ?? ''), { decision: 'approve', via: 'button' }, 200);
    await until('it goes on', () => running.done.length > 0);
    assert.deepEqual(running.done, [other]);
  });
}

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

// The database's own reading of who may approve (migration 207) is asked next to the permission service's, at every
// place a high-risk action is approved or used. Each test below changes the database only: the service still says yes.

/** Leaves `who` out of the company Agent in the database alone while `run` runs. */
async function leftOutInDatabase<T>(who: string, run: () => Promise<T>) {
  await sql`insert into agent_exclusions (tenant_id, agent_id, subject, subject_id)
    values (${tenantId}, ${teamAgentId}, 'user', ${who})`.execute(admin);
  try {
    return await run();
  } finally {
    await sql`delete from agent_exclusions where tenant_id = ${tenantId} and agent_id = ${teamAgentId}
      and subject = 'user' and subject_id = ${who}`.execute(admin);
  }
}
const aliceAsksCompany = { who: 'alice', name: '公司寄信助理', agent: () => teamAgentId, bridge: () => ({ token, id: bridgeId }) };

void test('a card is approved only when the database also says its asker may approve', async () => {
  const { task, card } = await waitingCard(undefined, aliceAsksCompany);
  await leftOutInDatabase(alice, async () => {
    const refused = await send('/approvals/' + card, { decision: 'approve', via: 'button' });
    assert.equal(refused.status, 404, await refused.clone().text());
  });
  assert.equal((await state(task, card)).card, 'pending');
  assert.deepEqual(await decided(card), []);
  await call('/approvals/' + card, { decision: 'approve', via: 'button' }, 200);
  assert.equal((await state(task, card)).card, 'approved');
});

void test('a kept draft is sent again only when the database also says its asker may approve', async () => {
  const { card } = await waitingCard(undefined, aliceAsksCompany);
  await call('/approvals/' + card, { decision: 'keep_draft', via: 'button' }, 200);
  await leftOutInDatabase(alice, async () => {
    const refused = await send('/approvals/' + card + '/resubmit', {});
    assert.equal(refused.status, 403, await refused.clone().text());
  });
  const again = await send('/approvals/' + card + '/resubmit', {});
  assert.equal(again.status, 201, await again.clone().text());
});

void test('a running A3 task is stopped at its next heartbeat once the database says its asker may not approve', async () => {
  const { task } = await waitingCard(undefined, aliceAsksCompany);
  const stopped = async () => {
    const response = await bridge('/heartbeat', { accounts: company, running_task_ids: [task] });
    assert.equal(response.status, 200, await response.clone().text());
    return heartbeatResponse.parse(await response.json()).cancel_task_ids.includes(task);
  };
  assert.equal(await stopped(), false);
  assert.equal(await leftOutInDatabase(alice, stopped), true);
  assert.equal((await sql<{ error_kind: string | null }>`select error_kind from agent_tasks where id = ${task}`.execute(admin))
    .rows[0]?.error_kind, 'permission');
});

void test('an A3 step of a task raised to A3 waits for a card only when the database also says its asker may approve', async () => {
  // Asked at A2 and raised later: the task's own level asks the database nothing, the step does.
  const raised = async () => {
    const asked = staffRequestResult.parse(await call('/staff/requests', {
      body: '@[公司寄信助理](' + teamAgentId + ') 整理報價 ' + randomUUID().slice(0, 6), action_level: 'A2',
    }));
    const task = asked.tasks[0]?.id;
    assert.ok(task, 'the mention started a task');
    await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId}, lease_until = now() + interval '30 seconds',
      action_ceiling = 'A3' where tenant_id = ${tenantId} and id = ${task}`.execute(admin);
    return task;
  };
  const step = async (task: string) => {
    const response = await bridge('/tasks/' + task + '/events', {
      events: [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄出報價（假資料）' }],
    });
    assert.equal(response.status, 200, await response.clone().text());
    return eventsResponse.parse(await response.json()).results[0]?.outcome;
  };
  const cards = async (task: string) => (await sql`select id from approvals where task_id = ${task}`.execute(admin)).rows.length;
  const usual = await raised();
  assert.equal(await step(usual), 'pending');
  assert.equal(await cards(usual), 1);
  const leftOut = await raised();
  assert.notEqual(await leftOutInDatabase(alice, () => step(leftOut)), 'pending');
  assert.equal(await cards(leftOut), 0);
});

void test('an approval by someone the database says may no longer approve is not used on another Mac', async () => {
  const { task, card } = await leftApproved(carol);
  assert.equal(await leftOutInDatabase(carol, () => asksAgain(task)), 'pending');
  assert.equal(await used(card), false);
});

void test('the Mac that asked hears no once the database says its approver may no longer approve', async () => {
  const { task, card } = await onItsWay(carol);
  assert.deepEqual(await leftOutInDatabase(carol, () => heartbeat(token, task)),
    [{ task_id: task, decision: 'reject', approval_id: card }]);
  assert.deepEqual(await refusals(card), [{ task_id: task }]);
});

// It changes the database for every connection: this relies on no other test using this database meanwhile
// (tests run one at a time, --test-concurrency=1, and each file gets its own database copy in CI).
/** Takes the app role's right to run `fn` while `run` runs: the database cannot answer. */
async function unanswerable<T>(fn: 'br_agent_may_approve' | 'br_approval_approver_may', run: () => Promise<T>) {
  await sql`revoke execute on function ${sql.raw(fn)}(text) from brain_ripple_app`.execute(admin);
  try {
    return await run();
  } finally {
    await sql`grant execute on function ${sql.raw(fn)}(text) to brain_ripple_app`.execute(admin);
  }
}

void test('when the database cannot answer who may approve, nobody may', async () => {
  const { task, card } = await waitingCard(undefined, aliceAsksCompany);
  await unanswerable('br_agent_may_approve', async () => {
    const refused = await send('/approvals/' + card, { decision: 'approve', via: 'button' });
    assert.equal(refused.status, 404, await refused.clone().text());
  });
  assert.equal((await state(task, card)).card, 'pending');
  const sent = await onItsWay(carol);
  assert.deepEqual(await unanswerable('br_approval_approver_may', () => heartbeat(token, sent.task)),
    [{ task_id: sent.task, decision: 'reject', approval_id: sent.card }]);
  await call('/approvals/' + card, { decision: 'approve', via: 'button' }, 200);
});

void test('a database slower than approveCheckMs is a no, and the request goes on with its usual time limit', async () => {
  const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync));
  const asAlice = { tenantId, userId: alice };
  const ask = () => orchestrator.run(asAlice, async (tx) => {
    const limit = async () => (await sql<{ value: string }>`select current_setting('statement_timeout') as value`.execute(tx))
      .rows[0]?.value;
    const before = await limit();
    const started = Date.now();
    const yes = await orchestrator.mayApprove(tx, asAlice, teamAgentId);
    return { yes, ms: Date.now() - started, sameLimit: before === await limit() };
  });
  const usual = await ask();
  assert.deepEqual({ yes: usual.yes, sameLimit: usual.sameLimit }, { yes: true, sameLimit: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Another connection holds a table the rule reads; the permission service still answers at once.
  const { slow, answer } = await admin.transaction().execute(async (tx) => {
    // Blocks every connection: relies on tests running one at a time (see unanswerable above).
    await sql`lock table member_tiers in access exclusive mode`.execute(tx);
    const asked = ask();
    const late = new Promise<'late'>((resolve) => { timer = setTimeout(resolve, 4 * approveCheckMs, 'late'); });
    return { slow: await Promise.race([asked, late]), answer: asked };
  });
  clearTimeout(timer);
  await answer;
  assert.notEqual(slow, 'late', 'answered while the table was still held');
  if (slow === 'late') return;
  assert.equal(slow.yes, false);
  assert.ok(slow.ms < 3 * approveCheckMs, String(slow.ms));
  assert.equal(slow.sameLimit, true);
});
