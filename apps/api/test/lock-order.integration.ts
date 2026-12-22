import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { staffRequestResult, taskList } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, eventsResponse } from '@brain-ripple/contracts/bridge';
import { channelRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import { approvalMatch } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p34_' + suffix;
const people = { alice: 'usr_s6p34_alice_' + suffix, carol: 'usr_s6p34_carol_' + suffix, dave: 'usr_s6p34_dave_' + suffix };
type Who = keyof typeof people;
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const who = request.headers.get('cookie') as Who | null;
  return Promise.resolve(who && who in people ? { tenantId, userId: people[who] } : null);
}, audit, { authzSync: sync, rateLimits: relaxed(), bridgeTokenPepper: 'lock-order-' + suffix,
  orchestration: { cloudSlowSteps: 2, cloudStepMs: 20, log: () => undefined } });
const company = [{ engine: 'claude' as const, account: 'company', models: ['sonnet'] }];

const send = (who: Who, method: string, path: string, body?: object) => app.request('/api' + path, {
  method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const call = async (who: Who, path: string, body: object, status = 201) => {
  const response = await send(who, 'POST', path, body);
  assert.equal(response.status, status, await response.clone().text());
  return response.json() as Promise<unknown>;
};
let token = '';
let bridgeId = '';
const bridge = (path: string, body: object) => app.request('/api/bridge' + path, {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const completed = { status: 'succeeded', text: '整理好了。', summary: '整理好了。', engine: 'claude', account: 'company',
  model_used: 'sonnet' } as const;

let room = '';
let helper = '';
let teamHelper = '';
let carolHelper = '';
let cloudHelper = '';
const mention = (name: string, id: string) => '@[' + name + '](' + id + ')';

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-34 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-34 fixture', ${tenantId}, now())`
      .execute(tx);
    for (const [who, id] of Object.entries(people)) {
      await tx.insertInto('user').values({ id, name: who, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id,
        role: who === 'alice' ? 'admin' : 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${who === 'alice' ? 'core' : 'inner'}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  for (const id of Object.values(people)) {
    await withSession(db, { tenantId, userId: id }, (tx) => sql`select br_create_staff(${tenantId}, ${id})`.execute(tx));
  }
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  room = channelRecord.parse(await call('alice', '/channels', { name: 'room-' + suffix, visibility: 'public',
    member_ids: [people.carol, people.dave] })).id;
  const agent = async (who: Who, body: object) => agentDetail.parse(await call(who, '/agents', {
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] }, ...body,
  })).id;
  helper = await agent('alice', { kind: 'personal', name: '本機助理' });
  teamHelper = await agent('alice', { kind: 'team', name: '公司助理', home_channel_id: room, position: 'outer' });
  carolHelper = await agent('carol', { kind: 'personal', name: '卡蘿助理' });
  cloudHelper = await agent('alice', { kind: 'team', name: '雲端助理', runtime: 'cloud', home_channel_id: room, position: 'outer' });
  const paired = bridgePairResult.parse(await call('alice', '/bridges', await confirmedPair((p, b) => call('alice', p, b), { device_name: 'S6p-34 筆電' })));
  token = paired.token;
  bridgeId = paired.bridge.id;
  assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] })).status, 200);
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

/** A task for `agentId` asked through the 幕僚, held by the Bridge and running when `running`. */
async function task(who: Who, agentName: string, agentId: string, running = true, ask = '整理一份清單') {
  const asked = staffRequestResult.parse(await call(who, '/staff/requests', { body: mention(agentName, agentId) + ' ' + ask }));
  const id = asked.tasks[0]?.id;
  assert.ok(id, 'the mention started a task');
  if (running) await runOnBridge(id);
  return id;
}
async function runOnBridge(id: string) {
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId}, lease_until = now() + interval '30 seconds'
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
}

type AdminTx = Parameters<Parameters<ReturnType<typeof admin.transaction>['execute']>[0]>[0];
interface LockWait { pid: number; wait_event: string; query: string; blockers: number[]; behind: boolean }
/** The server process behind this transaction. */
async function backendPid(tx: AdminTx) {
  const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows.at(0)?.pid;
  assert.ok(pid);
  return pid;
}
/**
 * Every backend of this database that waits on a lock (row, card or advisory). `behind` marks those that wait because
 * of `holder`: for a lock it holds, or for a backend that is itself behind it. The second request of a replay is often
 * only indirectly behind: it waits for a row the first one locked, or for its turn after the first one, so the whole
 * chain counts.
 * Other waits are normal and say nothing about the test's own locks. A transaction that sent a NOTIFY, as every post
 * does, takes one lock for the whole server when it commits, so it can wait a moment for a test file in another database.
 */
async function lockWaits(holder: number) {
  return (await sql<LockWait>`with recursive waiting as materialized (
      select pid, wait_event, query, pg_blocking_pids(pid) as blockers from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    ), behind as (
      select pid from waiting where ${holder}::int = any(blockers)
      union
      select w.pid from waiting w join behind b on b.pid = any(w.blockers)
    )
    select pid, wait_event, query, blockers, pid in (select pid from behind) as behind from waiting order by pid`.execute(admin)).rows;
}
const describeWaits = (waits: LockWait[]) => waits.length === 0 ? 'no backend waits on a lock' : waits.map((wait) =>
  'backend ' + String(wait.pid) + (wait.behind ? ' (behind this test)' : ' (not behind this test)') + ' waits on ' + wait.wait_event
    + ' for ' + wait.blockers.join(', ') + ': ' + wait.query.replace(/\s+/g, ' ')).join('\n');

/** Resolves once `count` backends wait behind the locks of `tx`, directly or through each other. */
async function lockWaiters(tx: AdminTx, count: number) {
  const holder = await backendPid(tx);
  const started = Date.now();
  let waits: LockWait[] = [];
  while (Date.now() - started < 5000) {
    waits = await lockWaits(holder);
    if (waits.filter((wait) => wait.behind).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('expected ' + String(count) + ' backends waiting behind this transaction\n' + describeWaits(waits));
}
const deadlocks = async () => Number((await sql<{ n: string }>`select deadlocks as n from pg_stat_database
  where datname = current_database()`.execute(admin)).rows[0]?.n);

/**
 * Holds `hold` (an advisory or row lock taken in an admin transaction), starts `first` and waits until it queues,
 * starts `second` and waits until it queues too, then releases. Answers both responses.
 */
async function replay(hold: (tx: AdminTx) => Promise<unknown>,
  first: () => Response | Promise<Response>, second: () => Response | Promise<Response>) {
  const before = await deadlocks();
  let one!: Promise<Response>;
  let two!: Promise<Response>;
  await admin.transaction().execute(async (tx) => {
    await hold(tx);
    one = Promise.resolve(first());
    await lockWaiters(tx, 1);
    two = Promise.resolve(second());
    await lockWaiters(tx, 2);
  });
  const answers = await Promise.all([one, two]);
  assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
  return answers;
}
const holdAudit = (tx: AdminTx) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + tenantId}, 0))`.execute(tx);
const expectStatus = async (response: Response, status: number) => {
  assert.equal(response.status, status, await response.clone().text());
};

void test('a Bridge result posting its summary in a channel and a post in that channel: both answer', async () => {
  // A channel task of the company agent, running on Alice's Bridge. Its result goes back to the channel.
  const post = messageRecord.parse(await call('alice', '/channels/' + room + '/messages', {
    topic: 'A1', body: mention('公司助理', teamHelper) + ' 整理會議紀錄',
  }));
  const id = taskList.parse(await (await send('alice', 'GET', '/tasks')).json()).items
    .find((item) => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === post.id)?.id;
  assert.ok(id);
  await runOnBridge(id);
  // Old order: the result audited (waiting here for the audit lock) and only then took the channel row for its
  // summary; the post took the channel row and waited for the audit lock.
  const [result, posted] = await replay(holdAudit,
    () => bridge('/tasks/' + id + '/complete', completed),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: 'A1', body: '同時在頻道發文' }));
  await expectStatus(result, 204);
  await expectStatus(posted, 201);
});

void test('the 幕僚 posting a dispatch summary in a channel and a post in that channel: both answer', async () => {
  // A request from the 幕僚 page that refers to the room: the dispatch summary goes to the room.
  const [asked, posted] = await replay(holdAudit,
    () => send('alice', 'POST', '/staff/requests', {
      body: mention('本機助理', helper) + ' 依頻道內容整理', context: { message_ids: [], source_ids: [], channel_id: room },
    }),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: 'A2', body: '同時在頻道發文' }));
  await expectStatus(asked, 201);
  await expectStatus(posted, 201);
});

void test('answering a decision card and an emergency stop of its task: both answer', async () => {
  const id = await task('alice', '本機助理', helper);
  eventsResponse.parse(await (await bridge('/tasks/' + id + '/events', { events: [{
    type: 'decision_request', question: '用哪個格式？', options: [{ id: 'table', label: '表格' }, { id: 'list', label: '清單' }],
  }] })).json());
  const card = (await sql<{ id: string }>`select id from decision_cards where tenant_id = ${tenantId} and task_id = ${id}`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(card);
  // Old order: the answer locked the card (waiting here) and then its task; the stop locked the task and then the card.
  const [answered, stopped] = await replay(
    (tx) => sql`select id from decision_cards where tenant_id = ${tenantId} and id = ${card} for update`.execute(tx),
    () => send('alice', 'POST', '/decision-cards/' + card, { option_id: 'table' }),
    () => send('alice', 'POST', '/stop', { scope: 'mine' }));
  await expectStatus(answered, 200);
  await expectStatus(stopped, 200);
});

void test('a task of an agent ending and an edit of that agent: both answer', async () => {
  const id = await task('alice', '本機助理', helper);
  // Old order: the result audited (waiting here) and then refreshed the agent's status row; the edit locks the agent
  // row and then audits.
  const [result, edited] = await replay(holdAudit,
    () => bridge('/tasks/' + id + '/complete', completed),
    () => send('alice', 'PATCH', '/agents/' + helper, { name: '本機助理' }));
  await expectStatus(result, 204);
  await expectStatus(edited, 200);
});

void test('an emergency stop and an edit of an agent whose task it stops: both answer', async () => {
  await task('alice', '本機助理', helper);
  // Old order: the stop audited (waiting here) and then refreshed the agents' status rows.
  const [stopped, edited] = await replay(holdAudit,
    () => send('alice', 'POST', '/stop', { scope: 'mine' }),
    () => send('alice', 'PATCH', '/agents/' + helper, { name: '本機助理' }));
  await expectStatus(stopped, 200);
  await expectStatus(edited, 200);
});

void test('removing a member and that member cancelling their own task: both answer', async () => {
  const id = await task('carol', '卡蘿助理', carolHelper, false);
  // Old order: the removal audited member.revoked (waiting here) and then locked Carol's open tasks to end them; her
  // cancel locked the task and then waited for the audit lock.
  const [removed, cancelled] = await replay(holdAudit,
    () => send('alice', 'DELETE', '/members/' + people.carol),
    () => send('carol', 'POST', '/tasks/' + id + '/cancel', {}));
  await expectStatus(removed, 204);
  // The removal ended the task first: the cancel finds it ended (409), or Carol no longer reaches it (404).
  assert.ok([404, 409].includes(cancelled.status), await cancelled.clone().text());
});

void test('a post that @s an Agent and that Agent\'s result coming back to the channel: both answer', async () => {
  const channelTask = async (topic: string) => {
    const post = messageRecord.parse(await call('alice', '/channels/' + room + '/messages', {
      topic, body: mention('公司助理', teamHelper) + ' 整理會議紀錄',
    }));
    const id = taskList.parse(await (await send('alice', 'GET', '/tasks')).json()).items
      .find((item) => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === post.id)?.id;
    assert.ok(id);
    await runOnBridge(id);
    return id;
  };
  const again = (topic: string) => () => send('alice', 'POST', '/channels/' + room + '/messages', {
    topic, body: mention('公司助理', teamHelper) + ' 再整理一份',
  });
  const first = await channelTask('A4-1');
  const [result, posted] = await replay(holdAudit, () => bridge('/tasks/' + first + '/complete', completed), again('A4-1'));
  await expectStatus(result, 204);
  await expectStatus(posted, 201);
  const second = await channelTask('A4-2');
  const [resultFirst, postedSecond] = await replay(
    (tx) => sql`select id from channels where tenant_id = ${tenantId} and id = ${room} for update`.execute(tx),
    () => bridge('/tasks/' + second + '/complete', completed), again('A4-2'));
  await expectStatus(resultFirst, 204);
  await expectStatus(postedSecond, 201);
});

void test('a channel task starting to wait (its status line) and a post in that channel: both answer', async () => {
  const post = messageRecord.parse(await call('alice', '/channels/' + room + '/messages', {
    topic: 'C1', body: mention('公司助理', teamHelper) + ' 整理客戶清單',
  }));
  const id = taskList.parse(await (await send('alice', 'GET', '/tasks')).json()).items
    .find((item) => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === post.id)?.id;
  assert.ok(id);
  await runOnBridge(id);
  const [asked, posted] = await replay(holdAudit,
    () => bridge('/tasks/' + id + '/events', { events: [{
      type: 'decision_request', question: '用哪個格式？', options: [{ id: 'table', label: '表格' }, { id: 'list', label: '清單' }],
    }] }),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: 'C1', body: '同時在頻道發文' }));
  await expectStatus(asked, 200);
  await expectStatus(posted, 201);
  const line = (await sql<{ body: string }>`select m.body from agent_tasks t join messages m on m.tenant_id = t.tenant_id
    and m.id = t.status_message_id where t.tenant_id = ${tenantId} and t.id = ${id}`.execute(admin)).rows.at(0)?.body;
  assert.equal(line, 'alice 交辦的工作等待中。');
});

/** Alice's channel @ of the company Agent in `topic`, running on `on` (this fixture's Bridge unless given). */
async function channelTaskOn(topic: string, on = bridgeId) {
  const post = messageRecord.parse(await call('alice', '/channels/' + room + '/messages', {
    topic, body: mention('公司助理', teamHelper) + ' 整理客戶清單',
  }));
  const id = taskList.parse(await (await send('alice', 'GET', '/tasks')).json()).items
    .find((item) => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === post.id)?.id;
  assert.ok(id);
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${on}, lease_until = now() + interval '30 seconds'
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  return id;
}
const statusLine = async (id: string) => (await sql<{ body: string }>`select m.body from agent_tasks t join messages m
  on m.tenant_id = t.tenant_id and m.id = t.status_message_id where t.tenant_id = ${tenantId} and t.id = ${id}`
  .execute(admin)).rows.at(0)?.body;
/** Alice's Bridges count as offline while `work` runs (her running work then waits instead of queuing). */
async function bridgesOffline<T>(work: () => Promise<T>) {
  await sql`update bridges set last_seen_at = now() - interval '1 hour' where tenant_id = ${tenantId}`.execute(admin);
  try {
    return await work();
  } finally {
    assert.equal((await bridge('/heartbeat', { accounts: company, running_task_ids: [] })).status, 200);
  }
}

void test('revoking a Bridge (its channel work starts to wait) and a post in that channel: both answer', async () => {
  const second = bridgePairResult.parse(await call('alice', '/bridges', await confirmedPair((p, b) => call('alice', p, b), { device_name: 'S6p-71 第二台' }))).bridge.id;
  const id = await channelTaskOn('C2', second);
  const [revoked, posted] = await bridgesOffline(() => replay(holdAudit,
    () => send('alice', 'DELETE', '/bridges/' + second),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: 'C2', body: '同時在頻道發文' })));
  await expectStatus(revoked, 200);
  await expectStatus(posted, 201);
  assert.equal(await statusLine(id), 'alice 交辦的工作等待中。');
});

void test('a Bridge handoff (the new task waits) and a post in that channel: both answer', async () => {
  const next = agentDetail.parse(await call('alice', '/agents', {
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' }, kind: 'team', name: '公司助理二',
    home_channel_id: room, position: 'outer', scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '整理', skills: [], examples: [] },
  })).id;
  const id = await channelTaskOn('C3');
  const level = (await sql<{ level: 'A0' | 'A1' | 'A2' | 'A3' }>`select h.body->>'action_level' as level from agent_tasks t
    join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id where t.tenant_id = ${tenantId} and t.id = ${id}`
    .execute(admin)).rows.at(0)?.level;
  assert.ok(level);
  const [handed, posted] = await bridgesOffline(() => replay(holdAudit,
    () => bridge('/tasks/' + id + '/events', { events: [{
      type: 'handoff_request', to_agent_id: next, title: '交接', instructions: '接著整理', action_level: level,
    }] }),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: 'C3', body: '同時在頻道發文' })));
  await expectStatus(handed, 200);
  await expectStatus(posted, 201);
  const results = eventsResponse.parse(await handed.json()).results;
  assert.equal(results[0]?.outcome, 'allowed', JSON.stringify(results));
  const child = (await sql<{ id: string }>`select t.id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id
    and h.id = t.handoff_id where t.tenant_id = ${tenantId} and h.parent_task_id = ${id}`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(child);
  assert.equal(await statusLine(child), 'alice 交辦的工作等待中。');
});

void test('an A3 card (its channel work starts to wait) and a post in that channel: both answer', async () => {
  const id = await channelTaskOn('C4');
  // FAKE: this task may ask for A3 (a channel @ starts lower).
  await sql`update handoffs h set body = jsonb_set(h.body, '{action_level}', '"A3"') from agent_tasks t
    where t.tenant_id = ${tenantId} and t.id = ${id} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(admin);
  const [asked, posted] = await replay(holdAudit,
    () => bridge('/tasks/' + id + '/events', { events: [{
      type: 'action_request', level: 'A3', action: 'mock.external_action', detail: '假資料：對外動作',
    }] }),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: 'C4', body: '同時在頻道發文' }));
  await expectStatus(asked, 200);
  await expectStatus(posted, 201);
  assert.deepEqual(eventsResponse.parse(await asked.json()).results.map((result) => result.outcome), ['pending']);
  assert.equal(await statusLine(id), 'alice 交辦的工作等待中。');
});

void test('events of a task whose chain is refused, and a transaction holding that task then auditing: both answer', async () => {
  const id = await channelTaskOn('C6');
  await sql`update agents set position_tier = 'core' where tenant_id = ${tenantId} and id = ${teamHelper}`.execute(admin);
  try {
    const before = await deadlocks();
    let sent!: Promise<Response>;
    await admin.transaction().execute(async (tx) => {
      await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${id} for update`.execute(tx);
      sent = Promise.resolve(bridge('/tasks/' + id + '/events', { events: [{ type: 'step', label: '整理中' }] }));
      await lockWaiters(tx, 1);
      await holdAudit(tx);
    });
    const events = await sent;
    assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
    // The task is failed for permission, its refusal audited.
    await expectStatus(events, 403);
  } finally {
    await sql`update agents set position_tier = 'outer' where tenant_id = ${tenantId} and id = ${teamHelper}`.execute(admin);
  }
});

async function eventsWithChangeInGap(id: string, events: object[], meanwhile: () => Promise<unknown>) {
  let sent!: Promise<Response>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from bridges where tenant_id = ${tenantId} and id = ${bridgeId} for update`.execute(tx);
    sent = Promise.resolve(bridge('/tasks/' + id + '/events', { events }));
    await lockWaiters(tx, 1);
    await meanwhile();
  });
  return sent;
}
/**
 * Alice excluded from (or let back into) an Agent the way the use-list edit does it: the exclusion row, the Agent's
 * permission version + 1 (committed), then the push. Done here directly: Alice is this fixture's only core member, and
 * the edit does not let a member exclude themselves.
 */
async function excludeAlice(agentId: string, excluded: boolean) {
  await (excluded
    ? sql`insert into agent_exclusions (tenant_id, agent_id, subject, subject_id) values (${tenantId}, ${agentId}, 'user', ${people.alice})`
    : sql`delete from agent_exclusions where tenant_id = ${tenantId} and agent_id = ${agentId} and subject_id = ${people.alice}`
  ).execute(admin);
  const object = { type: 'agent', id: agentId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
}

void test('an approver excluded between the permission checks and the locks: the approved card is not used', async () => {
  const id = await channelTaskOn('C7');
  // FAKE: this task may ask for A3, and Alice approved a resubmitted card for exactly this action.
  await sql`update handoffs h set body = jsonb_set(h.body, '{action_level}', '"A3"') from agent_tasks t
    where t.tenant_id = ${tenantId} and t.id = ${id} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(admin);
  const action = 'mock.external_action';
  const detail = '假資料：寄出報價單';
  const approvalId = 'apr_s6p71b_' + randomUUID().replaceAll('-', '');
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, decided_by,
      decided_at, match_hmac)
    values (${approvalId}, ${tenantId}, ${id}, ${teamHelper}, ${people.alice}, ${action}, ${detail}, 'approved',
      ${people.alice}, now(), ${approvalMatch('lock-order-' + suffix, action, detail)})`.execute(admin);
  try {
    const response = await eventsWithChangeInGap(id, [{ type: 'action_request', level: 'A3', action, detail,
      approval_id: approvalId }], () => excludeAlice(teamHelper, true));
    await expectStatus(response, 503);
    const card = (await sql<{ consumed_at: Date | null }>`select consumed_at from approvals where tenant_id = ${tenantId}
      and id = ${approvalId}`.execute(admin)).rows.at(0);
    assert.equal(card?.consumed_at, null, 'the card was not used');
  } finally {
    await excludeAlice(teamHelper, false);
  }
});

void test('an approved card whose approver may no longer approve is not used; a new card opens', async () => {
  const id = await channelTaskOn('C9');
  await sql`update handoffs h set body = jsonb_set(h.body, '{action_level}', '"A3"') from agent_tasks t
    where t.tenant_id = ${tenantId} and t.id = ${id} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(admin);
  const action = 'mock.external_action';
  const detail = '假資料：寄出合約';
  const approvalId = 'apr_s6p71b_' + randomUUID().replaceAll('-', '');
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, decided_by,
      decided_at, match_hmac)
    values (${approvalId}, ${tenantId}, ${id}, ${teamHelper}, ${people.alice}, ${action}, ${detail}, 'approved',
      ${people.carol}, now(), ${approvalMatch('lock-order-' + suffix, action, detail)})`.execute(admin);
  const response = await bridge('/tasks/' + id + '/events', { events: [{ type: 'action_request', level: 'A3', action, detail,
    approval_id: approvalId }] });
  await expectStatus(response, 200);
  assert.deepEqual(eventsResponse.parse(await response.json()).results.map((result) => result.outcome), ['pending']);
  const card = (await sql<{ consumed_at: Date | null }>`select consumed_at from approvals where tenant_id = ${tenantId}
    and id = ${approvalId}`.execute(admin)).rows.at(0);
  assert.equal(card?.consumed_at, null, 'the old card was not used');
});

void test('an asker excluded from the next Agent between the permission checks and the locks: no handoff', async () => {
  const next = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and name = '公司助理二'`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(next, 'the handoff replay above made the next Agent');
  const id = await channelTaskOn('C8');
  const level = (await sql<{ level: string }>`select h.body->>'action_level' as level from agent_tasks t
    join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id where t.tenant_id = ${tenantId} and t.id = ${id}`
    .execute(admin)).rows.at(0)?.level;
  try {
    const response = await eventsWithChangeInGap(id, [{ type: 'handoff_request', to_agent_id: next, title: '交接',
      instructions: '接著整理', action_level: level }], () => excludeAlice(next, true));
    await expectStatus(response, 503);
    const children = (await sql<{ id: string }>`select t.id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id
      and h.id = t.handoff_id where t.tenant_id = ${tenantId} and h.parent_task_id = ${id}`.execute(admin)).rows;
    assert.deepEqual(children, [], 'no child task');
  } finally {
    await excludeAlice(next, false);
  }
});

void test('a post that @s an Agent its author cannot use does not lock that Agent\'s row', async () => {
  await admin.transaction().execute(async (tx) => {
    // Alice's personal agent, which Dave cannot use, is held for the whole post.
    await sql`select id from agents where tenant_id = ${tenantId} and id = ${helper} for update`.execute(tx);
    const holder = await backendPid(tx);
    const state = { settled: false };
    // Dave: Carol has been removed by B3.
    const posted = Promise.resolve(send('dave', 'POST', '/channels/' + room + '/messages', {
      topic: 'S-1', body: mention('本機助理', helper) + ' 看得到嗎',
    })).finally(() => { state.settled = true; });
    const started = Date.now();
    while (!state.settled) {
      const waits = await lockWaits(holder);
      assert.equal(waits.filter((wait) => wait.behind).length, 0,
        'the post waits for a row of an Agent its author cannot use\n' + describeWaits(waits));
      assert.ok(Date.now() - started < 5000, 'the post did not answer\n' + describeWaits(waits));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await expectStatus(await posted, 201);
  });
});

void test('a cloud run that breaks off mid-way fails its task instead of leaving it running', async () => {
  // The first step of this tenant's cloud run fails as a lost connection or a 503 deadlock would.
  const name = 'br_s6p34_break_' + suffix;
  await sql.raw(`create function ${name}() returns trigger language plpgsql as $$ begin
    if new.tenant_id = '${tenantId}' and new.type = 'step' then raise exception 'S6p-34 fixture: the connection broke'; end if;
    return new; end $$`).execute(admin);
  await sql.raw(`create trigger ${name} before insert on task_events for each row execute function ${name}()`).execute(admin);
  try {
    const id = await task('alice', '雲端助理', cloudHelper, false, '[慢] 整理一份清單');
    const started = Date.now();
    let row: { status: string; error_kind: string | null } | undefined;
    while (Date.now() - started < 5000) {
      row = (await sql<{ status: string; error_kind: string | null }>`select status, error_kind from agent_tasks
        where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows.at(0);
      if (row && ['succeeded', 'failed', 'cancelled', 'stopped'].includes(row.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(row, { status: 'failed', error_kind: 'other' });
  } finally {
    await sql.raw(`drop trigger ${name} on task_events`).execute(admin);
    await sql.raw(`drop function ${name}()`).execute(admin);
  }
});

/** Polls the task row as the fixture admin until `done` says so (5 s at most). */
async function taskRow(id: string, done: (row: { status: string; error_kind: string | null }) => boolean) {
  const started = Date.now();
  let row: { status: string; error_kind: string | null } | undefined;
  while (Date.now() - started < 5000) {
    row = (await sql<{ status: string; error_kind: string | null }>`select status, error_kind from agent_tasks
      where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows.at(0);
    if (row && done(row)) return row;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('task ' + id + ' stayed ' + JSON.stringify(row));
}

/**
 * the cloud run's next read of task `id` in `status`, before its transaction writes anything
 * (the runner's poll, not a request that is changing the row), fails once, as a lost connection would; every later
 * read goes through. A restrictive policy for the app role (the fixture admin is not limited) calls the function; a
 * sequence counts the reads, since a failed read's own transaction rolls back. `settled` resolves once the run's
 * safety net read the task again and its transaction ended (it holds the row lock until then).
 */
async function breakNextRead(id: string, status: string) {
  const name = 'br_s6p34_read_' + suffix;
  await sql.raw(`create sequence ${name}`).execute(admin);
  await sql.raw(`create function ${name}(p_id text, p_status text) returns boolean language plpgsql security definer
    set search_path = pg_catalog, public as $$ begin
    if p_id = '${id}' and p_status = '${status}' and txid_current_if_assigned() is null then
      if nextval('${name}') = 1 then raise exception 'S6p-34 fixture: the connection broke'; end if;
    end if;
    return true; end $$`).execute(admin);
  await sql.raw(`grant execute on function ${name}(text, text) to brain_ripple_app`).execute(admin);
  await sql.raw(`create policy ${name} on agent_tasks as restrictive for select to brain_ripple_app
    using (${name}(id, status))`).execute(admin);
  const reads = async () => {
    const row = (await sql<{ last_value: string; is_called: boolean }>`select last_value, is_called from ${sql.raw(name)}`
      .execute(admin)).rows.at(0);
    return row?.is_called ? Number(row.last_value) : 0;
  };
  return {
    async settled() {
      const started = Date.now();
      while (await reads() < 2) {
        if (Date.now() - started > 5000) assert.fail('the cloud run did not read the task again');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // The safety net locked the row when it read it; this waits for its transaction to end.
      await admin.transaction().execute((tx) =>
        sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${id} for update`.execute(tx));
    },
    async drop() {
      await sql.raw(`drop policy ${name} on agent_tasks`).execute(admin);
      await sql.raw(`drop function ${name}(text, text)`).execute(admin);
      await sql.raw(`drop sequence ${name}`).execute(admin);
    },
  };
}

/** A cloud task that opens an A3 card (the mock script's [A3]); the request allows A3. */
async function a3CloudTask() {
  const asked = staffRequestResult.parse(await call('alice', '/staff/requests', {
    body: mention('雲端助理', cloudHelper) + ' [A3] 寄出週報', action_level: 'A3',
  }));
  const id = asked.tasks[0]?.id;
  assert.ok(id, 'the mention started a task');
  return id;
}
const approvalOf = async (taskId: string) => (await sql<{ id: string; status: string }>`select id, status from approvals
  where tenant_id = ${tenantId} and task_id = ${taskId} order by created_at desc`.execute(admin)).rows.at(0);

void test('a cloud run that breaks off while its A3 card waits fails the task and stops the card', async () => {
  const id = await a3CloudTask();
  await taskRow(id, (row) => row.status === 'awaiting_approval');
  const broken = await breakNextRead(id, 'awaiting_approval');
  try {
    await broken.settled();
  } finally {
    await broken.drop();
  }
  assert.deepEqual(await taskRow(id, () => true), { status: 'failed', error_kind: 'other' });
  // The card ends with its task: nobody is left with a card that answers 409 and never expires.
  const card = await approvalOf(id);
  assert.equal(card?.status, 'stopped');
  const pending = (await (await send('alice', 'GET', '/approvals?status=pending')).json()) as { items: { id: string }[] };
  assert.equal(pending.items.some((item) => item.id === card.id), false, 'no longer waiting for the asker');
});

void test('a cloud run that breaks off right after the asker kept the draft leaves the draft kept', async () => {
  const id = await a3CloudTask();
  await taskRow(id, (row) => row.status === 'awaiting_approval');
  const card = await approvalOf(id);
  assert.ok(card);
  const broken = await breakNextRead(id, 'on_hold');
  try {
    await expectStatus(await send('alice', 'POST', '/approvals/' + card.id, { decision: 'keep_draft' }), 200);
    await broken.settled();
  } finally {
    await broken.drop();
  }
  assert.deepEqual(await taskRow(id, () => true), { status: 'on_hold', error_kind: null });
  assert.equal((await approvalOf(id))?.status, 'kept');
  // The draft is still the asker's to send again.
  await expectStatus(await send('alice', 'POST', '/approvals/' + card.id + '/resubmit', {}), 201);
});

void test('a 幕僚 plan made, then falling back, with its channel, and a post in that channel: both answer', async () => {
  const planApp = createApp(db, (request) => {
    const who = request.headers.get('cookie') as Who | null;
    return Promise.resolve(who && who in people ? { tenantId, userId: people[who] } : null);
  }, audit, { authzSync: sync, rateLimits: relaxed(), bridgeTokenPepper: 'lock-order-' + suffix,
    orchestration: { cloudSlowSteps: 2, cloudStepMs: 20, log: () => undefined, staffAiPlan: true } });
  const plan = (path: string, init: { who?: Who; token?: string; body: object }) => planApp.request('/api' + path, {
    method: 'POST', body: JSON.stringify(init.body), headers: { 'content-type': 'application/json',
      ...(init.who ? { cookie: init.who } : { authorization: 'Bearer ' + (init.token ?? '') }) },
  });
  const paired = bridgePairResult.parse(await (await plan('/bridges', { who: 'dave', body: await confirmedPair(async (p, b) => (await plan(p, { who: 'dave', body: b })).json(), { device_name: 'S6p-134b 筆電' }) })).json());
  await expectStatus(await plan('/bridge/heartbeat', { token: paired.token,
    body: { accounts: company, running_task_ids: [], features: ['staff_plan_v1'] } }), 200);
  const [asked, posted] = await replay(holdAudit,
    () => plan('/staff/requests', { who: 'dave', body: {
      body: '整理這週的活動企劃', context: { message_ids: [], source_ids: [], channel_id: room },
    } }),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: '134b', body: '同時在頻道發文' }));
  await expectStatus(asked, 201);
  await expectStatus(posted, 201);
  assert.equal(staffRequestResult.parse(await asked.json()).routing, 'planning');
  const claimed = await plan('/bridge/claim', { token: paired.token, body: {} });
  await expectStatus(claimed, 200);
  const job = (await claimed.json() as { task: { task_id: string; staff_plan?: boolean } | null }).task;
  assert.ok(job?.staff_plan);
  const [fell, again] = await replay(holdAudit,
    () => plan('/bridge/tasks/' + job.task_id + '/complete', { token: paired.token, body: { ...completed, text: '不是 JSON' } }),
    () => send('alice', 'POST', '/channels/' + room + '/messages', { topic: '134b', body: '再發一則' }));
  await expectStatus(fell, 204);
  await expectStatus(again, 201);
  assert.equal((await sql<{ fallback_reason: string }>`select fallback_reason from staff_plans where tenant_id = ${tenantId}
    and plan_task_id = ${job.task_id}`.execute(admin)).rows[0]?.fallback_reason, 'bad_format');
});
