import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { takeoverResult, taskRecord } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, claimResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { channelRecord, messagePage, messageRecord, messageRemovalRecord } from '@brain-ripple/contracts/chat';
import { memoryOrigins } from '@brain-ripple/contracts/memory';
import type { WorkOrigin } from '@brain-ripple/contracts/memory';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { notificationSentence } from '../src/notifications.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { takeoverApprovalWaitSetting } from '../src/server-options.ts';
import { summaryOnCard } from '../src/takeover-lines.ts';
import { contextNoteText } from '../src/task-levels.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s5b105_' + suffix;
// carol asks; bob and dave take over; gus is in the channel but may not use the Agent; eve is not in the channel;
// olive is in the channel at the outer tier (cannot read 機密, test 9). alice is the one core member (removes, test 22).
const people = {
  alice: 'usr_s5b105_alice_' + suffix, carol: 'usr_s5b105_carol_' + suffix, bob: 'usr_s5b105_bob_' + suffix,
  dave: 'usr_s5b105_dave_' + suffix, gus: 'usr_s5b105_gus_' + suffix, eve: 'usr_s5b105_eve_' + suffix,
  olive: 'usr_s5b105_olive_' + suffix,
};
const tierOf = (who: string) => who === 'alice' ? 'core' : who === 'olive' ? 'outer' : 'inner';
type Who = keyof typeof people;
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const who = /(?:^|;\s*)s5b105=([a-z]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(who && who in people ? { tenantId, userId: people[who as Who] } : null);
};
const access = new AgentAccess(sync);
const orchestrator = new Orchestrator(db, audit, access, { cloudSlowSteps: 2, cloudStepMs: 20, log: () => undefined });
const app = createApp(db, resolveSession, audit, { authzSync: sync, rateLimits: relaxed(), orchestrator,
  bridgeTokenPepper: 's5b1-05-' + suffix, claimWaitMs: 50 });

const send = (who: Who, method: string, path: string, body?: object) => app.request('/api' + path, {
  method, headers: { cookie: 's5b105=' + who, ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const call = async (who: Who, path: string, body?: object, status = body ? 201 : 200, method = body ? 'POST' : 'GET') => {
  const response = await send(who, method, path, body);
  assert.equal(response.status, status, path + ' ' + await response.clone().text());
  return response.status === 204 ? undefined : response.json() as Promise<unknown>;
};
const mention = (name: string, id: string) => '@[' + name + '](' + id + ')';
const company = [{ engine: 'claude' as const, account: 'company', models: ['sonnet'] }];
const secret = '只給卡蘿看的客戶清單-' + suffix;
const result = '卡蘿的結果-' + suffix;

let room = '';
let helper = { id: '', name: '公司助理' };
let token = '';
let daveToken = '';

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-05 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-05 fixture', ${tenantId}, now())`
      .execute(tx);
    for (const [who, id] of Object.entries(people)) {
      await tx.insertInto('user').values({ id, name: who, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id,
        role: who === 'alice' ? 'admin' : 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tierOf(who)}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  for (const id of Object.values(people)) {
    await withSession(db, { tenantId, userId: id }, (tx) => sql`select br_create_staff(${tenantId}, ${id})`.execute(tx));
  }
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  room = channelRecord.parse(await call('alice', '/channels', { name: 'room-' + suffix, visibility: 'private',
    member_ids: [people.carol, people.bob, people.dave, people.gus, people.olive] })).id;
  helper = { ...helper, id: agentDetail.parse(await call('alice', '/agents', {
    kind: 'team', name: helper.name, home_channel_id: room, position: 'outer',
    excluded: [{ subject: 'user', user_id: people.gus }],
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] },
  })).id };
  await sql`update channels set data_level = 'public' where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
  token = bridgePairResult.parse(await call('carol', '/bridges', await confirmedPair((p, b) => call('carol', p, b), { device_name: 'S5b1-05 卡蘿的筆電' }))).token;
  // B's own Bridge, offline: B's new task waits on B's computer, never on A's.
  await call('bob', '/bridges', await confirmedPair((p, b) => call('bob', p, b), { device_name: 'S5b1-05 鮑伯的筆電' }));
  daveToken = bridgePairResult.parse(await call('dave', '/bridges', await confirmedPair((p, b) => call('dave', p, b), { device_name: 'S5b1-05 戴夫的筆電' }))).token;
  await call('olive', '/bridges', await confirmedPair((p, b) => call('olive', p, b), { device_name: 'S5b1-05 奧莉的筆電' }));
  await offline();
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

// ---- Carol's Bridge -----------------------------------------------------------------------

const bridge = (path: string, body: object, as = token) => app.request('/api/bridge' + path, {
  method: 'POST', headers: { authorization: 'Bearer ' + as, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
async function beat(running: string[] = [], as = token) {
  const response = await bridge('/heartbeat', { accounts: company, running_task_ids: running }, as);
  assert.equal(response.status, 200, await response.clone().text());
  return heartbeatResponse.parse(await response.json());
}
/** Every Bridge last seen an hour ago. */
async function offline() {
  await sql`update bridges set last_seen_at = now() - interval '1 hour' where tenant_id = ${tenantId}`.execute(admin);
}
async function claim(taskId: string, as = token) {
  const response = await bridge('/claim', {}, as);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(claimResponse.parse(await response.json()).task?.task_id, taskId);
}

// ---- Reading and asking -------------------------------------------------------------------

const post = async (who: Who, topic: string, body: string) =>
  messageRecord.parse(await call(who, '/channels/' + room + '/messages', { topic, body }));
const thread = async (who: Who, topic: string) =>
  messagePage.parse(await call(who, '/channels/' + room + '/messages?limit=100&topic=' + encodeURIComponent(topic))).items;
interface Row {
  status: string; origin_user_id: string; agent_id: string; entry: string | null; status_message_id: string | null;
  result_message_id: string | null; taken_over_by: string | null; taken_over_task_id: string | null;
  taken_over_from_task_id: string | null; taken_over_from_user_id: string | null;
}
async function row(taskId: string) {
  const found = (await sql<Row>`select t.status, t.origin_user_id, t.agent_id, h.body->'entry'->>'message_id' as entry,
    t.status_message_id, t.result_message_id, t.taken_over_by, t.taken_over_task_id, t.taken_over_from_task_id,
    t.taken_over_from_user_id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${tenantId} and t.id = ${taskId}`.execute(admin)).rows.at(0);
  assert.ok(found, 'the task exists');
  return found;
}
/** Carol asks the company Agent in `topic`, her Bridge offline (the work waits) unless `bridgeOnline`. */
async function ask(topic: string, bridgeOnline = false) {
  if (bridgeOnline) await beat();
  else await offline();
  const asked = await post('carol', topic, mention(helper.name, helper.id) + ' ' + secret);
  const found = (await sql<{ id: string }>`select t.id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id
    and h.id = t.handoff_id where t.tenant_id = ${tenantId} and h.body->'entry'->>'message_id' = ${asked.id}`.execute(admin)).rows;
  assert.equal(found.length, 1, 'the post started one task');
  return { task: found[0]?.id ?? '', entry: asked.id };
}
/**
 * `run` while the room is public. Work asked in a private channel is marked: it dispatches nothing and its channel line
 * only says where to look. Tests of what is dispatched or posted ask while the room is public; the room is private again after.
 */
async function inPublic<T>(run: () => Promise<T>) {
  const set = async (visibility: 'public' | 'private') => {
    await sql`update channels set visibility = ${visibility} where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
    await sync.markPendingCommitted(tenantId, { type: 'channel', id: room });
    assert.equal(await sync.flush(tenantId, [{ type: 'channel', id: room }]), true);
  };
  await set('public');
  try {
    return await run();
  } finally {
    await set('private');
  }
}
/** As `ask`, while the room is public: the work carries no mark, so it may dispatch. */
const askOpen = (topic: string) => inPublic(() => ask(topic));
const press = (who: Who, messageId: string) =>
  send(who, 'POST', '/channels/' + room + '/messages/' + messageId + '/take-over', {});
async function takeOver(who: Who, messageId: string) {
  const response = await press(who, messageId);
  assert.equal(response.status, 201, await response.clone().text());
  return takeoverResult.parse(await response.json()).task;
}
async function refused(who: Who, messageId: string) {
  const response = await press(who, messageId);
  assert.equal(response.status, 409, await response.clone().text());
  return response.json() as Promise<unknown>;
}
async function audits(action: string, objectId: string) {
  return (await sql<{ actor_id: string | null; metadata: unknown; record: unknown }>`select actor_id, metadata,
    to_jsonb(a) as record from audit_records a where tenant_id = ${tenantId} and action = ${action}
    and object_id = ${objectId} order by seq`.execute(admin)).rows;
}
async function pendingCard(taskId: string, ageMinutes: number) {
  const id = 'apr_' + randomUUID();
  await sql`update agent_tasks set status = 'awaiting_approval' where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin);
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, created_at)
    values (${id}, ${tenantId}, ${taskId}, ${helper.id}, ${people.carol}, '寄信', ${secret}, 'pending',
      now() - make_interval(mins => ${ageMinutes}))`.execute(admin);
  return id;
}
const lineOf = async (taskId: string) => {
  const id = (await row(taskId)).status_message_id;
  assert.ok(id, 'the task has its status message');
  return id;
};

// ---- Tests --------------------------------------------------------------------------------

void test('1, 7, 8, 12, 13: B takes over A\'s task waiting on her offline computer from its status message', async () => {
  const topic = 'offline-' + suffix;
  const { task: old, entry } = await ask(topic);
  assert.equal((await row(old)).status, 'waiting_bridge');
  const line = await lineOf(old);
  await post('dave', topic, '補充：只要台北的客戶。');
  // A's waiting 「請你接手」 card of that task.
  const hand = 'tko_' + randomUUID();
  await sql`insert into takeovers (id, tenant_id, task_id, agent_id, origin_user_id, requested_by_bridge, reason, site_origin,
      note, expires_at)
    values (${hand}, ${tenantId}, ${old}, ${helper.id}, ${people.carol}, 'brg_fake', 'sign_in', 'https://fake.example',
      ${secret}, now() + interval '10 minutes')`.execute(admin);

  const created = await takeOver('bob', line);
  assert.equal(created.handoff.action_level, 'A0');
  assert.equal((await sql<{ level: string | null }>`select h.body->>'action_level' as level from agent_tasks t
    join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id where t.tenant_id = ${tenantId}
    and t.id = ${created.id}`.execute(admin)).rows[0]?.level, 'A0');
  // B's own new task: same Agent, same @ message, B the asker, waiting on B's own (offline) Bridge.
  const mine = await row(created.id);
  assert.deepEqual([mine.origin_user_id, mine.agent_id, mine.entry, mine.taken_over_from_task_id,
    mine.taken_over_from_user_id], [people.bob, helper.id, entry, old, people.carol]);
  assert.equal(mine.status, 'waiting_bridge');
  const origins = (await sql<{ id: string; origin: WorkOrigin }>`select id, work_origin as origin from agent_tasks
    where tenant_id = ${tenantId} and id in (${old}, ${created.id})`.execute(admin)).rows;
  const originOf = (id: string) => origins.find((item) => item.id === id)?.origin;
  assert.equal(originOf(old), 'channel');
  assert.equal(originOf(created.id), 'a2a');
  assert.ok(!memoryOrigins.includes('a2a'), 'the origin a takeover gets has no memory');
  // A's task stopped and linked.
  const theirs = await row(old);
  assert.deepEqual([theirs.status, theirs.taken_over_by, theirs.taken_over_task_id], ['cancelled', people.bob, created.id]);
  assert.deepEqual([created.taken_over_from_user_id, created.taken_over_by], [people.carol, null]);
  const own = await send('bob', 'GET', '/tasks/' + created.id);
  assert.equal(own.status, 200);
  assert.equal((taskRecord.parse(await own.json())).taken_over_from_user_id, people.carol);
  const hers = await send('carol', 'GET', '/tasks/' + old);
  assert.equal(hers.status, 200);
  assert.deepEqual(((r) => [r.taken_over_by, r.taken_over_from_user_id])(taskRecord.parse(await hers.json())),
    [people.bob, null]);
  // T-1: nothing of A's task in B's answer, and B cannot read A's task (8).
  const answer = JSON.stringify(created);
  assert.ok(!answer.includes(old), 'B\'s answer names A\'s task');
  const read = await send('bob', 'GET', '/tasks/' + old);
  assert.equal(read.status, 404);
  assert.ok(!(await read.text()).includes(secret));
  // The old line's new word, the same for everyone in the channel.
  for (const who of ['carol', 'gus'] as const) {
    assert.equal((await thread(who, topic)).find((item) => item.id === line)?.body, 'carol 交辦的工作已由 bob 接手。');
  }
  // 12: the audit carries only the new task and the reason, nothing of the work.
  const records = await audits('task.taken_over', old);
  assert.equal(records.length, 1);
  const [record] = records;
  assert.ok(record);
  assert.deepEqual([record.actor_id, record.metadata], [people.bob, { to_task_id: created.id, reason: 'bridge_offline' }]);
  for (const word of [secret, 'room-' + suffix, '台北']) assert.ok(!JSON.stringify(record.record).includes(word), word);
  assert.ok((await audits('task.status_changed', old)).some((item) => item.actor_id === people.bob));
  // The hand-over card ended with the task: one record by B, without the card's note.
  assert.equal((await sql<{ state: string }>`select state from takeovers where tenant_id = ${tenantId}
    and id = ${hand}`.execute(admin)).rows[0]?.state, 'cancelled');
  const ended = await audits('takeover.decided', hand);
  assert.deepEqual(ended.map((item) => [item.actor_id, item.metadata]),
    [[people.bob, { task_id: old, outcome: 'cancelled', reason: 'task_ended' }]]);
  assert.ok(!JSON.stringify(ended).includes(secret));
  // 13: one line in A's 幕僚 DM, about this task, naming B and the channel.
  // Besides the receipt line every channel @ already writes there (chat.ts), once.
  const lines = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
    and owner_id = ${people.carol} and task_id = ${old}`.execute(admin)).rows.map((item) => item.body);
  const received = '已收到一項頻道 Agent 工作。';
  assert.equal(lines.filter((body) => body === received).length, 1, JSON.stringify(lines));
  assert.deepEqual(lines.filter((body) => body !== received), ['bob 接手了你在 #room-' + suffix + ' 交辦的工作。原工作已停止，待核准和待決定的卡已作廢。']);
  // 7: A's Bridge comes back still holding the old task and is told to stop it.
  assert.ok((await beat([old])).cancel_task_ids.includes(old));
  await offline();
  // Pressing the same line again: the task is over (taken over), refused.
  await refused('dave', line);
});

void test('1, 20: a task that failed without waiting is taken over from its result summary', async () => {
  const topic = 'failed-' + suffix;
  const { task: old, entry } = await ask(topic, true);
  await claim(old);
  const response = await bridge('/tasks/' + old + '/complete', { status: 'failed', text: result, summary: '',
    engine: 'claude', account: 'company', model_used: 'sonnet' });
  assert.equal(response.status, 204, await response.clone().text());
  await offline();
  const ended = await row(old);
  assert.equal(ended.status, 'failed');
  assert.equal(ended.status_message_id, null, 'it never waited, so it has no status message');
  assert.ok(ended.result_message_id, 'the result summary is recorded on the task');

  const created = await takeOver('bob', ended.result_message_id);
  assert.deepEqual([(await row(created.id)).entry, (await row(old)).taken_over_task_id], [entry, created.id]);
  assert.deepEqual((await audits('task.taken_over', old)).map((item) => item.metadata), [{ to_task_id: created.id,
    reason: 'failed' }]);
  assert.ok(!JSON.stringify(created).includes(result));
});

void test('a failed task whose output was removed is not taken over: refused and recorded, and the task stays as it was', async () => {
  const { task: old } = await ask('removed-' + suffix, true);
  await claim(old);
  const response = await bridge('/tasks/' + old + '/complete', { status: 'failed', text: result, summary: '',
    engine: 'claude', account: 'company', model_used: 'sonnet' });
  assert.equal(response.status, 204, await response.clone().text());
  await offline();
  const { result_message_id: line } = await row(old);
  assert.ok(line);
  await call('alice', '/tasks/' + old + '/output-removal', { reason: 'personal_data' }, 200);
  const before = await row(old);

  await refused('bob', line);
  assert.deepEqual((await audits('task.takeover_refused', line)).map((item) => [item.actor_id, item.metadata]),
    [[people.bob, { reason: 'not_allowed' }]]);
  assert.deepEqual(await audits('task.taken_over', old), []);
  assert.deepEqual(await row(old), before);
  assert.deepEqual([before.status, before.taken_over_by, before.taken_over_task_id], ['failed', null, null]);
});

// `workOrigin` 'a2a' only keeps the memory out; `origin` stays 'person'. A rule that keeps an Agent-to-Agent answer off the
// channel must not also hold back this one: people in the thread wait for it.
// In a public room: in a private one, the work taken over is marked and its line says only where to look.
void test('1: the answer of a taken-over task is posted in the thread the question was asked in', () => inPublic(async () => {
  const topic = 'answered-' + suffix;
  const { task: old } = await ask(topic);
  const created = await takeOver('dave', await lineOf(old));
  await beat([], daveToken);
  await claim(created.id, daveToken);
  const answer = '接手後的答案-' + suffix;
  const response = await bridge('/tasks/' + created.id + '/complete', { status: 'succeeded', text: answer, summary: answer,
    engine: 'claude', account: 'company', model_used: 'sonnet' }, daveToken);
  assert.equal(response.status, 204, await response.clone().text());
  await offline();
  assert.equal((await row(created.id)).status, 'succeeded');
  const carrying = (await thread('dave', topic)).filter((item) => JSON.stringify(item).includes(answer));
  assert.equal(carrying.length, 1, 'one message of the thread carries the answer');
}));

void test('1, 2, 6: an approval card waiting over the hour: taken over, cards stopped with B as actor, A\'s approve is refused',
  async () => {
    const topic = 'approval-' + suffix;
    const young = await ask(topic + '-young');
    await pendingCard(young.task, 59);
    await refused('bob', await lineOf(young.task));
    assert.equal((await row(young.task)).status, 'awaiting_approval', 'a refusal changes nothing');

    const { task: old } = await ask(topic);
    const card = await pendingCard(old, 61);
    const created = await takeOver('bob', await lineOf(old));
    assert.equal((await row(old)).status, 'cancelled');
    assert.equal((await sql<{ status: string }>`select status from approvals where id = ${card}`.execute(admin)).rows[0]?.status,
      'stopped');
    const decided = await audits('approval.decided', card);
    assert.equal(decided.length, 1);
    assert.equal(decided[0]?.actor_id, people.bob);
    assert.deepEqual((await audits('task.taken_over', old)).map((item) => item.metadata), [{ to_task_id: created.id,
      reason: 'approval_wait' }]);
    // A approves too late: the card is over.
    assert.equal((await send('carol', 'POST', '/approvals/' + card, { decision: 'approve' })).status, 409);
  });

void test('2, 4, 23: every refusal is the same 409, recorded even though the takeover rolled back', async () => {
  const topic = 'refuse-' + suffix;
  const { task: waiting } = await ask(topic);
  const line = await lineOf(waiting);
  // The same answer for: A herself, someone outside the channel, a message that is no task, a running task.
  const self = await refused('carol', line);
  const outsider = await refused('eve', line);
  const plain = await post('dave', topic, '這則不是工作。');
  const nothing = await refused('bob', plain.id);
  const unknown = await refused('bob', 'msg_' + randomUUID());
  for (const other of [outsider, nothing, unknown]) assert.deepEqual(other, self);
  assert.equal((await row(waiting)).status, 'waiting_bridge');
  assert.equal((await row(waiting)).taken_over_by, null);
  // 23: each refusal kept its record, with only one of the two codes (which one is the definer's, 05a's tests).
  for (const [who, id] of [['carol', line], ['eve', line], ['bob', plain.id]] as const) {
    const records = (await audits('task.takeover_refused', id)).filter((item) => item.actor_id === people[who]);
    assert.equal(records.length, 1, who);
    const metadata = records[0]?.metadata as { reason?: unknown } | undefined;
    assert.deepEqual(Object.keys(metadata ?? {}), ['reason'], who);
    assert.ok(metadata?.reason === 'not_found' || metadata?.reason === 'not_allowed', who);
  }
  // A running task (her Bridge came back and took it) is not stuck.
  await beat();
  await claim(waiting);
  await refused('bob', line);
  assert.equal((await row(waiting)).status, 'running');
  await offline();
  // gus is in the channel but may not use the Agent: refused the same way, and A's task goes on.
  const { task: other } = await ask(topic + '-gus');
  assert.deepEqual(await refused('gus', await lineOf(other)), self);
  assert.equal((await row(other)).status, 'waiting_bridge');
});

void test('2: the message pressed through another channel\'s path: the same 409, and A\'s task is left as it was', async () => {
  const { task: old } = await ask('other-path-' + suffix);
  const line = await lineOf(old);
  // Bob is in this channel too, so only takeover.ts's own comparison of the two channels can refuse.
  const other = channelRecord.parse(await call('alice', '/channels', { name: 'other-' + suffix, visibility: 'private',
    member_ids: [people.bob] })).id;
  const response = await send('bob', 'POST', '/channels/' + other + '/messages/' + line + '/take-over', {});
  assert.equal(response.status, 409, await response.clone().text());
  const after = await row(old);
  assert.deepEqual([after.status, after.taken_over_by, after.taken_over_task_id], ['waiting_bridge', null, null]);
  assert.deepEqual((await audits('task.takeover_refused', line)).map((item) => [item.actor_id, item.metadata]),
    [[people.bob, { reason: 'not_found' }]]);
  // The same press on the task's own channel goes through: nothing else was in the way.
  await takeOver('bob', line);
});

void test('in an archived channel nobody takes over: A\'s task goes on, its line stays, and the refusal is recorded once', async () => {
  const { task: old } = await ask('archived-' + suffix);
  const line = await lineOf(old);
  const archive = (on: boolean) => sql`update channels set archived = ${on} where tenant_id = ${tenantId}
    and id = ${room}`.execute(admin);
  const lineNow = async () => (await sql<{ body: string; edited_at: Date | null }>`select body, edited_at from messages
    where tenant_id = ${tenantId} and id = ${line}`.execute(admin)).rows;
  const tasks = async () => (await sql<{ n: number }>`select count(*)::int as n from agent_tasks
    where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.n;
  // Eve is not in the private channel.
  const outside = await refused('eve', line);
  const [was, count] = [await lineNow(), await tasks()];
  await archive(true);
  try {
    assert.deepEqual(await refused('bob', line), outside, 'the answer of every refusal');
    const after = await row(old);
    assert.deepEqual([after.status, after.taken_over_by, after.taken_over_task_id], ['waiting_bridge', null, null]);
    assert.equal(await tasks(), count, 'no new task');
    assert.deepEqual(await lineNow(), was, 'A\'s line is as it was');
    assert.deepEqual((await audits('task.takeover_refused', line)).filter((item) => item.actor_id === people.bob)
      .map((item) => item.metadata), [{ reason: 'not_allowed' }]);
    assert.deepEqual(await refused('eve', line), outside, 'someone outside gets the answer she got before');
  } finally {
    await archive(false);
  }
  // Open again, the same press goes through: nothing else was in the way.
  await takeOver('bob', line);
});

void test('鎖順序：a takeover cancelled for a deadlock is tried once more; a second one answers 503',
  async () => {
    const once = await lineOf((await ask('retry-once-' + suffix)).task);
    const { task: old } = await ask('retry-twice-' + suffix);
    const twice = await lineOf(old);
    const name = 's5b105_fault_' + suffix;
    await sql.raw(`create sequence ${name}_seq; create table ${name} (remaining int not null);
      insert into ${name} values (1);
      create function ${name}() returns trigger language plpgsql security definer as $f$ begin
        if new.tenant_id = '${tenantId}' and nextval('${name}_seq') <= (select remaining from ${name}) then
          raise exception 'injected deadlock' using errcode = '40P01';
        end if;
        return new; end $f$;
      create trigger ${name} before update of taken_over_by on agent_tasks for each row execute function ${name}();`)
      .execute(admin);
    try {
      const created = await takeOver('bob', once);
      assert.equal((await sql<{ n: number }>`select count(*)::int as n from agent_tasks where tenant_id = ${tenantId}
        and origin_user_id = ${people.bob} and taken_over_from_task_id is not null and id = ${created.id}`
        .execute(admin)).rows[0]?.n, 1, 'one linked task after the second try');

      const tasks = async () => (await sql<{ n: number }>`select count(*)::int as n from agent_tasks
        where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.n;
      const count = await tasks();
      await sql.raw(`select setval('${name}_seq', 1); update ${name} set remaining = 1000`).execute(admin);
      const response = await press('bob', twice);
      assert.equal(response.status, 503, await response.clone().text());
      // Nothing half done, and a deadlock is no refusal: no new task, no record.
      const after = await row(old);
      assert.deepEqual([after.status, after.taken_over_by, await tasks()], ['waiting_bridge', null, count]);
      assert.deepEqual(await audits('task.takeover_refused', twice), []);
    } finally {
      await sql.raw(`drop trigger ${name} on agent_tasks; drop function ${name}(); drop table ${name};
        drop sequence ${name}_seq`).execute(admin);
    }
  });

void test('§5 step 4: A\'s @ message removed before anyone takes over: refused, and A\'s task is left as it was', async () => {
  const { task: old, entry } = await ask('gone-' + suffix);
  const line = await lineOf(old);
  await sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin'
    where tenant_id = ${tenantId} and id = ${entry}`.execute(admin);
  await refused('bob', line);
  const after = await row(old);
  assert.deepEqual([after.status, after.taken_over_by, after.taken_over_task_id], ['waiting_bridge', null, null]);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from agent_tasks where tenant_id = ${tenantId}
    and taken_over_from_task_id = ${old}`.execute(admin)).rows[0]?.n, 0, 'no new task for B');
  assert.equal((await audits('task.takeover_refused', line)).filter((item) => item.actor_id === people.bob).length, 1);
});

void test('10: two colleagues press at once: one new task, the other is refused', async () => {
  const { task: old } = await ask('race-' + suffix);
  const line = await lineOf(old);
  const [bob, dave] = await Promise.all([press('bob', line), press('dave', line)]);
  assert.deepEqual([bob.status, dave.status].sort(), [201, 409]);
  const linked = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId}
    and taken_over_from_task_id = ${old}`.execute(admin)).rows;
  assert.equal(linked.length, 1);
  assert.equal((await audits('task.taken_over', old)).length, 1);
  const winner = bob.status === 201 ? 'bob' : 'dave';
  const notices = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
    and owner_id = ${people.carol} and task_id = ${old}`.execute(admin)).rows.map((item) => item.body);
  assert.deepEqual(notices.filter((body) => body !== '已收到一項頻道 Agent 工作。'),
    [`${winner} 接手了你在 #room-${suffix} 交辦的工作。原工作已停止，待核准和待決定的卡已作廢。`]);
});

void test('9: the thread is worked out again for B: B\'s tier cannot read 機密, so only the @ message goes, and the card says why',
  async () => {
    const topic = 'thread-' + suffix;
    await sql`update channels set data_level = 'confidential' where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
    try {
      for (const name of [topic, topic + '-control']) await post('dave', name, '機密的前情-' + suffix);
      // Control: an inner colleague reads 機密; the thread stays out only because this Agent (outer) cannot read it.
      const control = await ask(topic + '-control');
      const inner = await takeOver('dave', await lineOf(control.task));
      assert.equal(inner.context_note, contextNoteText.agent_level);
      // olive (outer) cannot read 機密 herself: B's own reason, not A's or the Agent's.
      const { task: old, entry } = await ask(topic);
      const outer = await takeOver('olive', await lineOf(old));
      assert.deepEqual(outer.handoff.context.message_ids, []);
      assert.equal(outer.context_note, contextNoteText.asker_level);
      assert.deepEqual([(await row(outer.id)).entry, (await row(outer.id)).origin_user_id], [entry, people.olive]);
      assert.notEqual(outer.status, 'blocked_policy', 'the work is not refused');
    } finally {
      await sql`update channels set data_level = 'public' where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
    }
  });

void test('11: A approves while B takes over: one of them wins, and never both', async () => {
  const { task: old } = await ask('approve-race-' + suffix);
  const card = await pendingCard(old, 61);
  const line = await lineOf(old);
  // Her computer is back before the race: offline, B may still take the approved task over (the next test).
  await beat();
  const [approved, taken] = await Promise.all([
    send('carol', 'POST', '/approvals/' + card, { decision: 'approve' }), press('bob', line),
  ]);
  const won = [approved.status < 300, taken.status === 201];
  assert.deepEqual(won.filter(Boolean).length, 1, `approve ${String(approved.status)}, take-over ${String(taken.status)}`);
  assert.equal((approved.status < 300 ? taken : approved).status, 409, 'the loser gets 409, not an error');
  const after = await row(old);
  const cardStatus = (await sql<{ status: string }>`select status from approvals where id = ${card}`.execute(admin)).rows[0]?.status;
  const takenOver = await audits('task.taken_over', old);
  if (won[0]) {
    // A won: the card is approved, the task goes on as A's, nothing is linked.
    assert.equal(cardStatus, 'approved');
    assert.notEqual(after.status, 'cancelled');
    assert.deepEqual([after.taken_over_by, after.taken_over_task_id, takenOver.length], [null, null, 0]);
  } else {
    // B won: the card is stopped (not approved), A's task is over and linked to B's.
    assert.equal(cardStatus, 'stopped');
    assert.deepEqual([after.status, after.taken_over_by, takenOver.length], ['cancelled', people.bob, 1]);
    assert.equal((await audits('approval.decided', card)).length, 1, 'one decision on the card');
  }
});

void test('11: approved while A\'s computer is off and no one has the task: B may still take it over, with nothing approved', async () => {
  const { task: old } = await ask('approved-offline-' + suffix);
  const card = await pendingCard(old, 61);
  const line = await lineOf(old);
  const approved = await send('carol', 'POST', '/approvals/' + card, { decision: 'approve' });
  assert.equal(approved.status, 200, await approved.clone().text());
  assert.equal((await row(old)).status, 'waiting_bridge', 'it waits for her computer');
  const taken = await takeOver('bob', line);
  const after = await row(old);
  assert.deepEqual([after.status, after.taken_over_by, after.taken_over_task_id], ['cancelled', people.bob, taken.id]);
  // Her approval stays on her own ended task: B's task has no card of its own, so the step is asked for again.
  const cards = (await sql<{ task_id: string; status: string }>`select task_id, status from approvals
    where tenant_id = ${tenantId} and (id = ${card} or task_id = ${taken.id})`.execute(admin)).rows;
  assert.deepEqual(cards, [{ task_id: old, status: 'approved' }]);
});

void test('22: A\'s @ message removed after the takeover: B\'s new task is found and cleared with A\'s', async () => {
  const { task: old, entry } = await ask('removed-' + suffix);
  const created = await takeOver('bob', await lineOf(old));
  assert.equal((await row(created.id)).entry, entry, 'B\'s new task points at A\'s @ message');
  // alice is the one core member: the removal is at once (sole_core, 047／051).
  const removed = await send('alice', 'POST', '/messages/' + entry + '/removal', { reason: 'credential' });
  assert.equal(removed.status, 201, await removed.clone().text());
  assert.equal(messageRemovalRecord.parse(await removed.json()).status, 'removed');
  const handoffs = (await sql<{ id: string; title: string; instructions: string }>`select t.id,
    h.body->'task'->>'title' as title, h.body->'task'->>'instructions' as instructions
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${tenantId} and t.id in (${old}, ${created.id}) order by t.id`.execute(admin)).rows;
  assert.equal(handoffs.length, 2);
  for (const item of handoffs) {
    assert.deepEqual([item.title, item.instructions], ['已由管理員移除', '已由管理員移除'], item.id);
  }
  const [record] = (await sql<{ metadata: { task_count?: unknown } }>`select metadata from audit_records
    where tenant_id = ${tenantId} and action = 'message.removed' order by seq desc limit 1`.execute(admin)).rows;
  assert.ok(record, 'the removal is audited');
  assert.equal(record.metadata.task_count, 2, 'both the old and the new task are counted');
});

void test('15: the wait is set when the server starts, from 15 minutes to 23 hours', () => {
  assert.equal(takeoverApprovalWaitSetting(undefined), 3_600_000);
  assert.equal(takeoverApprovalWaitSetting(String(15 * 60_000)), 15 * 60_000);
  assert.equal(takeoverApprovalWaitSetting(String(23 * 3_600_000)), 23 * 3_600_000);
  for (const bad of [String(14 * 60_000), String(23 * 3_600_000 + 1), '1h', '-1']) {
    assert.throws(() => takeoverApprovalWaitSetting(bad), /15 minutes to 23 hours/, bad);
  }
  assert.throws(() => new Orchestrator(db, audit, access, { takeoverApprovalWaitMs: 14 * 60_000, log: () => undefined }));
});

void test('15: a server started with a 15-minute wait takes over a card of 16 minutes, not one of 14:59', async () => {
  const quick = createApp(db, resolveSession, audit, { authzSync: sync, rateLimits: relaxed(), claimWaitMs: 50,
    bridgeTokenPepper: 's5b1-05-' + suffix, orchestrator: new Orchestrator(db, audit, access, { cloudSlowSteps: 2,
      cloudStepMs: 20, log: () => undefined, takeoverApprovalWaitMs: 15 * 60_000 }) });
  const pressQuick = (messageId: string) => quick.request('/api/channels/' + room + '/messages/' + messageId + '/take-over', {
    method: 'POST', headers: { cookie: 's5b105=bob', 'content-type': 'application/json' }, body: '{}' });
  const short = await ask('quick-short-' + suffix);
  const card = await pendingCard(short.task, 15);
  await sql`update approvals set created_at = now() - interval '14 minutes 59 seconds' where id = ${card}`.execute(admin);
  assert.equal((await pressQuick(await lineOf(short.task))).status, 409);
  const long = await ask('quick-long-' + suffix);
  await pendingCard(long.task, 16);
  const response = await pressQuick(await lineOf(long.task));
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal((await row(long.task)).taken_over_by, people.bob);
});

/** Resolves once `count` backends of this database wait on a lock (as lock-order.integration.ts). */
async function lockWaiters(count: number) {
  const started = Date.now();
  while (Date.now() - started < 5000) {
    const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows.at(0);
    if (Number(waiting?.n) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('expected ' + String(count) + ' backends waiting on a lock');
}
const deadlocks = async () => Number((await sql<{ n: string }>`select deadlocks as n from pg_stat_database
  where datname = current_database()`.execute(admin)).rows[0]?.n);

void test('鎖順序: a Bridge result locking the task, then its channel, while B takes the task over: no 40P01',
  async () => {
    const { task: old } = await ask('lock-order-' + suffix);
    const line = await lineOf(old);
    const before = await deadlocks();
    let pressed!: Promise<Response>;
    await admin.transaction().execute(async (tx) => {
      await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${old} for update`.execute(tx);
      pressed = Promise.resolve(press('bob', line));
      await lockWaiters(1);
      await sql`select id from channels where tenant_id = ${tenantId} and id = ${room} for no key update`.execute(tx);
    });
    const response = await pressed;
    assert.equal(response.status, 201, await response.clone().text());
    assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
    assert.equal((await row(old)).taken_over_by, people.bob);
  });

/** The realtime notices of this tenant (as chat.integration.ts openListener). */
async function openListener() {
  const pg = await import('pg');
  const client = new pg.default.Client({ connectionString: url });
  await client.connect();
  const notices: Record<string, unknown>[] = [];
  client.on('notification', (message) => {
    if (message.channel === 'br_realtime' && message.payload) notices.push(JSON.parse(message.payload) as Record<string, unknown>);
  });
  await client.query('listen br_realtime');
  return {
    async drain(match: (notice: Record<string, unknown>) => boolean) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return notices.filter((notice) => notice.tenant_id === tenantId && match(notice));
    },
    close: () => client.end(),
  };
}

void test('must-fix ③: a sub-task on another Agent ends with A\'s task: its Agent is idle again, its line reads 已取消',
  async () => {
    const topic = 'below-' + suffix;
    const { task: old } = await ask(topic);
    const line = await lineOf(old);
    // A second company Agent working on a sub-task of A's task (FAKE rows as a handoff makes them), with its own line.
    const second = agentDetail.parse(await call('alice', '/agents', {
      kind: 'team', name: '助理二', home_channel_id: room, position: 'outer',
      system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
      scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] },
    })).id;
    const handoff = 'hnd_s5b105_' + randomUUID().replaceAll('-', '').slice(0, 20);
    const sub = 'tsk_s5b105_' + randomUUID().replaceAll('-', '').slice(0, 20);
    const subLine = 'msg_s5b105_' + randomUUID().replaceAll('-', '').slice(0, 20);
    await admin.transaction().execute(async (tx) => {
      await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
        select ${handoff}, h.tenant_id, h.origin_user_id, ${second}, 2, t.id,
          h.body || jsonb_build_object('hop', 2, 'to_agent_id', ${second}::text, 'parent_task_id', t.id)
        from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
        where t.tenant_id = ${tenantId} and t.id = ${old}`.execute(tx);
      await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
          request_id)
        select ${sub}, tenant_id, ${handoff}, ${second}, origin_user_id, 'running', 'bridge', data_level, request_id
        from agent_tasks where tenant_id = ${tenantId} and id = ${old}`.execute(tx);
      await sql`with c as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room}
          returning last_seq)
        insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, origin)
        select ${subLine}, ${tenantId}, ${room}, c.last_seq, ${topic}, 'carol 交辦的工作進行中。', ${people.carol},
          'agent_summary', 'direct' from c`.execute(tx);
      await sql`update agent_tasks set status_message_id = ${subLine} where tenant_id = ${tenantId} and id = ${sub}`
        .execute(tx);
      await sql`update agents set status = 'busy' where tenant_id = ${tenantId} and id = ${second}`.execute(tx);
    });

    const listener = await openListener();
    try {
      await takeOver('bob', line);
      assert.equal((await row(sub)).status, 'cancelled');
      // The second Agent has no open work left: idle, and A hears it.
      assert.equal((await sql<{ status: string }>`select status from agents where tenant_id = ${tenantId}
        and id = ${second}`.execute(admin)).rows[0]?.status, 'idle');
      // The sub-task's line, the same for everyone in the channel, and an edit notice for it.
      for (const who of ['carol', 'gus'] as const) {
        assert.equal((await thread(who, topic)).find((item) => item.id === subLine)?.body, 'carol 交辦的工作已取消。');
      }
      const notices = await listener.drain((notice) => (notice.kind === 'message.edited' && notice.message_id === subLine)
        || (notice.kind === 'agent.status' && notice.conversation_id === second));
      assert.deepEqual(notices.map((notice) => [notice.kind, notice.user_id ?? null]).sort(),
        [['agent.status', people.carol], ['message.edited', null]]);
    } finally {
      await listener.close();
    }
  });

void test('13: A left the workspace while her task ran: B takes it over, and nothing is written to A\'s 幕僚 DM', async () => {
  const { task: old } = await ask('left-' + suffix);
  const line = await lineOf(old);
  // Running on her computer (set directly: earlier tests leave carol other waiting tasks, so a claim may take another).
  await sql`update agent_tasks set status = 'running' where tenant_id = ${tenantId} and id = ${old}`.execute(admin);
  // Last in the file: carol's member row is gone for the press, as in 05a's asker_left case.
  await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people.carol}`.execute(admin);
  try {
    const created = await takeOver('bob', line);
    assert.deepEqual((await audits('task.taken_over', old)).map((item) => item.metadata),
      [{ to_task_id: created.id, reason: 'asker_left' }]);
    const lines = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
      and owner_id = ${people.carol} and task_id = ${old}`.execute(admin)).rows.map((item) => item.body);
    assert.deepEqual(lines, ['已收到一項頻道 Agent 工作。']);
  } finally {
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people.carol,
      role: 'member', createdAt: new Date() }).execute();
  }
});

/** A FAKE running sub-task of `old` whose id sorts before `old`'s (task ids are random: about half do). */
async function subTaskBefore(old: string) {
  const tail = randomUUID().replaceAll('-', '').slice(0, 20);
  const handoff = 'hnd_s5b105_' + tail;
  const sub = 'tsk_0000s5b105_' + tail;
  assert.ok(sub < old, 'the sub-task sorts before its parent');
  await admin.transaction().execute(async (tx) => {
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
      select ${handoff}, h.tenant_id, h.origin_user_id, h.to_agent_id, 2, t.id,
        h.body || jsonb_build_object('hop', 2, 'parent_task_id', t.id)
      from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
      where t.tenant_id = ${tenantId} and t.id = ${old}`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id)
      select ${sub}, tenant_id, ${handoff}, agent_id, origin_user_id, 'running', 'bridge', data_level, request_id
      from agent_tasks where tenant_id = ${tenantId} and id = ${old}`.execute(tx);
  });
  return sub;
}

void test('taking over cancels a sub-task without editing a status line by another author', async () => {
  const topic = 'status-line-author-' + suffix;
  const { task: old } = await ask(topic);
  const sub = await subTaskBefore(old);
  const otherLine = 'msg_s5b105_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const body = 'dave 的狀態訊息。';
  await admin.transaction().execute(async (tx) => {
    await sql`with c as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room}
        returning last_seq)
      insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, origin)
      select ${otherLine}, ${tenantId}, ${room}, c.last_seq, ${topic}, ${body}, ${people.dave}, 'agent_summary', 'direct'
      from c`.execute(tx);
    // Seed an inconsistent reference with the fixture role to check that cancellation preserves the other author's line.
    await sql`update agent_tasks set status_message_id = ${otherLine} where tenant_id = ${tenantId} and id = ${sub}`
      .execute(tx);
  });

  await takeOver('bob', await lineOf(old));
  assert.equal((await row(sub)).status, 'cancelled');
  assert.equal((await thread('carol', topic)).find((item) => item.id === otherLine)?.body, body);
});


/** Text only the card and its parties hold: never in an audit record. */
const cardText = '只有派工雙方看得到的私訊內容-' + suffix;

/** `taskId` runs on carol's Bridge and dispatches work to `to`, a person or an Agent, through the Bridge route; the card's id. */
async function dispatchFrom(taskId: string, to: Who | { kind: 'agent'; id: string }) {
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = (select id from bridges
      where tenant_id = ${tenantId} and owner_id = ${people.carol}) where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin);
  // The cards sent so far are a day old: the cap is three automatic ones an hour. Their guard keeps created_at.
  await admin.transaction().execute(async (tx) => {
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`update dispatch_cards set created_at = created_at - interval '1 day' where tenant_id = ${tenantId}`.execute(tx);
  });
  const response = await bridge('/tasks/' + taskId + '/events', { events: [{ type: 'dispatch_request',
    to: typeof to === 'string' ? { kind: 'user', id: people[to] } : to, title: cardText, reason: cardText, expected_output: cardText }] });
  assert.equal(response.status, 200, await response.clone().text());
  const [sent] = (await response.json() as { results: { outcome: string; card_id?: string }[] }).results;
  assert.equal(sent.outcome, 'created', JSON.stringify(sent));
  assert.ok(sent.card_id);
  assert.equal(await cardStatus(sent.card_id), 'pending');
  return sent.card_id;
}
async function cardStatus(id: string) {
  return (await sql<{ status: string }>`select status from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`
    .execute(admin)).rows[0]?.status;
}
/** The card stopped with its task: one history row, and one audit record by B that says only which status it left. */
async function assertStoppedByBob(id: string) {
  assert.equal(await cardStatus(id), 'stopped');
  assert.equal((await sql`select id from dispatch_card_events where tenant_id = ${tenantId} and card_id = ${id}
    and type = 'stopped'`.execute(admin)).rows.length, 1);
  const records = await audits('dispatch.stopped', id);
  assert.deepEqual(records.map((item) => [item.actor_id, item.metadata]), [[people.bob, { status: 'pending', upstream: true }]]);
}
/** Who was told that the card stopped, each time, with the staff message they got. */
async function toldStopped(id: string) {
  const rows = (await sql<{ recipient_id: string; body: string | null }>`select n.recipient_id, s.body from notifications n
      left join staff_messages s on s.tenant_id = n.tenant_id and s.owner_id = n.recipient_id and s.notification_id = n.id
    where n.tenant_id = ${tenantId} and n.object_id = ${id} and n.kind = 'dispatch.stopped'`.execute(admin)).rows;
  return rows.map((item) => [Object.entries(people).find(([, userId]) => userId === item.recipient_id)?.[0], item.body]);
}

void test('an approval waiting over the hour, taken over: the card A\'s task dispatched stops, with an audit record',
  async () => {
    const { task: old } = await askOpen('dispatched-approval-' + suffix);
    const card = await dispatchFrom(old, 'dave');
    await pendingCard(old, 61);
    await takeOver('bob', await lineOf(old));
    assert.equal((await row(old)).status, 'cancelled');
    await assertStoppedByBob(card);
  });

void test('A left the workspace, taken over: the card her task dispatched stops too', async () => {
  const { task: old } = await askOpen('dispatched-left-' + suffix);
  const card = await dispatchFrom(old, 'dave');
  const line = await lineOf(old);
  await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people.carol}`.execute(admin);
  try {
    await takeOver('bob', line);
    assert.deepEqual((await audits('task.taken_over', old)).map((item) => (item.metadata as { reason: string }).reason), ['asker_left']);
    await assertStoppedByBob(card);
    assert.deepEqual(await toldStopped(card), [['dave', notificationSentence('dispatch.stopped')]]);
  } finally {
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people.carol,
      role: 'member', createdAt: new Date() }).execute();
  }
});

void test('taken over: each person doing a card that stopped is told once, A too, but not B who took the work over', async () => {
  const { task: old } = await askOpen('dispatched-told-' + suffix);
  const [daves, own, bobs] = [await dispatchFrom(old, 'dave'), await dispatchFrom(old, 'carol'), await dispatchFrom(old, 'bob')];
  await pendingCard(old, 61);
  await takeOver('bob', await lineOf(old));
  for (const card of [daves, own, bobs]) await assertStoppedByBob(card);
  const sentence = notificationSentence('dispatch.stopped');
  assert.deepEqual(await toldStopped(daves), [['dave', sentence]]);
  assert.deepEqual(await toldStopped(own), [['carol', sentence]]);
  assert.deepEqual(await toldStopped(bobs), []);
});

void test('a card a sub-task dispatched stops with A\'s task', async () => {
  const { task: old } = await askOpen('dispatched-below-' + suffix);
  const sub = await subTaskBefore(old);
  const [above, below] = [await dispatchFrom(old, 'dave'), await dispatchFrom(sub, 'dave')];
  await pendingCard(old, 61);
  await takeOver('bob', await lineOf(old));
  assert.equal((await row(sub)).status, 'cancelled');
  await assertStoppedByBob(above);
  await assertStoppedByBob(below);
});

void test('a task that had failed, taken over: its open card stops', async () => {
  const { task: old } = await askOpen('dispatched-failed-' + suffix);
  const card = await dispatchFrom(old, 'dave');
  await sql`update agent_tasks set status = 'failed', finished_at = now() where tenant_id = ${tenantId} and id = ${old}`.execute(admin);
  await takeOver('bob', await lineOf(old));
  await assertStoppedByBob(card);
});

void test('self card: an approval waiting over the hour, taken over: the card A gave herself stops', async () => {
  const { task: old } = await askOpen('self-approval-' + suffix);
  const card = await dispatchFrom(old, 'carol');
  await pendingCard(old, 61);
  await takeOver('bob', await lineOf(old));
  assert.equal((await row(old)).status, 'cancelled');
  await assertStoppedByBob(card);
});

void test('self card: a task that had failed, taken over: the card A gave herself stops', async () => {
  const { task: old } = await askOpen('self-failed-' + suffix);
  const card = await dispatchFrom(old, 'carol');
  await sql`update agent_tasks set status = 'failed', finished_at = now() where tenant_id = ${tenantId} and id = ${old}`.execute(admin);
  await takeOver('bob', await lineOf(old));
  await assertStoppedByBob(card);
});

void test('self card: A left the workspace, taken over: the card A gave herself stops', async () => {
  const { task: old } = await askOpen('self-left-' + suffix);
  const card = await dispatchFrom(old, 'carol');
  const line = await lineOf(old);
  await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people.carol}`.execute(admin);
  try {
    await takeOver('bob', line);
    await assertStoppedByBob(card);
    assert.deepEqual(await toldStopped(card), [], 'nobody there to tell');
  } finally {
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people.carol,
      role: 'member', createdAt: new Date() }).execute();
  }
});

/** A's task sends a card to another Agent, whose own task for it is open; both ids. */
async function dispatchToAgent(old: string) {
  const worker = agentDetail.parse(await call('alice', '/agents', {
    kind: 'team', name: '接卡助理 ' + randomUUID().slice(0, 8), home_channel_id: room, position: 'outer',
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] },
  })).id;
  const card = await dispatchFrom(old, { kind: 'agent', id: worker });
  const tasks = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId}
    and dispatch_card_id = ${card}`.execute(admin)).rows;
  assert.equal(tasks.length, 1, 'the card opened one task');
  const work = tasks[0]?.id ?? '';
  const opened = await row(work);
  assert.deepEqual([opened.agent_id, opened.origin_user_id], [worker, people.carol]);
  assert.ok(['queued', 'waiting_bridge'].includes(opened.status), opened.status);
  return { card, work };
}

// Nothing here runs the sweep: what is stopped, the take-over itself stopped.
void test('a card given to an Agent: its task stops with the take-over, not at the next sweep', async () => {
  const { task: old } = await askOpen('dispatched-agent-' + suffix);
  const { card, work } = await dispatchToAgent(old);
  await pendingCard(old, 61);
  const taken = await takeOver('bob', await lineOf(old));
  await assertStoppedByBob(card);
  assert.equal((await row(work)).status, 'cancelled');
  assert.equal((await row(taken.id)).status, 'waiting_bridge', 'the new task goes on');
});

void test('a card given to an Agent: its task stops too when A left the workspace', async () => {
  const { task: old } = await askOpen('dispatched-agent-left-' + suffix);
  const { card, work } = await dispatchToAgent(old);
  const line = await lineOf(old);
  await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people.carol}`.execute(admin);
  try {
    await takeOver('bob', line);
    await assertStoppedByBob(card);
    assert.equal((await row(work)).status, 'cancelled');
  } finally {
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people.carol,
      role: 'member', createdAt: new Date() }).execute();
  }
});

void test('a finished card, and one of another task, stay as they are when A\'s task is taken over', async () => {
  const [{ task: old }, { task: another }] = [await askOpen('dispatched-done-' + suffix), await askOpen('dispatched-other-' + suffix)];
  const done = await dispatchFrom(old, 'carol');
  for (const [step, body] of [['accept', {}], ['submit', { summary: '好了' }]] as const) {
    const version = (await sql<{ version: number }>`select version from dispatch_cards where tenant_id = ${tenantId}
      and id = ${done}`.execute(admin)).rows[0]?.version;
    await call('carol', '/dispatch-cards/' + done + '/' + step, { expected_version: version, ...body }, 200);
  }
  assert.equal(await cardStatus(done), 'done', 'work sent to its own asker is accepted on submit');
  const other = await dispatchFrom(another, 'dave');
  await pendingCard(old, 61);
  await takeOver('bob', await lineOf(old));
  assert.deepEqual([await cardStatus(done), await cardStatus(other)], ['done', 'pending']);
  for (const id of [done, other]) assert.deepEqual(await audits('dispatch.stopped', id), []);
});

void test('no audit record of the takeover carries the card\'s text or A\'s message', async () => {
  const { task: old } = await askOpen('dispatched-audit-' + suffix);
  const card = await dispatchFrom(old, 'dave');
  await pendingCard(old, 61);
  const from = (await sql<{ seq: string }>`select coalesce(max(seq), 0)::text as seq from audit_records
    where tenant_id = ${tenantId}`.execute(admin)).rows[0]?.seq;
  await takeOver('bob', await lineOf(old));
  const written = (await sql<{ action: string; record: string }>`select action, to_jsonb(a)::text as record from audit_records a
    where tenant_id = ${tenantId} and seq > ${from}::bigint order by seq`.execute(admin)).rows;
  assert.ok(written.some((item) => item.action === 'dispatch.stopped' && item.record.includes(card)));
  for (const item of written) {
    for (const text of [cardText, secret]) assert.ok(!item.record.includes(text), item.action + ' carries no text');
  }
});

async function raceWithSubTaskFirst(name: string, other: (old: string) => Promise<Response>, otherStatus: number) {
  const { task: old } = await ask(name + '-' + suffix);
  const line = await lineOf(old);
  const sub = await subTaskBefore(old);
  const before = await deadlocks();
  let pressed!: Promise<Response>;
  let second!: Promise<Response>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from agent_tasks where tenant_id = ${tenantId} and id = ${old} for update`.execute(tx);
    pressed = Promise.resolve(press('bob', line));
    await lockWaiters(1);
    second = other(old);
    await lockWaiters(2);
  });
  const [taken, stopped] = await Promise.all([pressed, second]);
  assert.equal(taken.status, 201, await taken.clone().text());
  assert.equal(stopped.status, otherStatus, await stopped.clone().text());
  assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
  assert.equal((await row(old)).taken_over_by, people.bob);
  assert.equal((await row(sub)).status, 'cancelled');
}

void test('鎖順序：a sub-task id before its task, A cancels while B takes over: no 40P01',
  () => raceWithSubTaskFirst('sub-first-cancel',
    (old) => Promise.resolve(send('carol', 'POST', '/tasks/' + old + '/cancel', {})), 409));

const readers = ['bob', 'gus', 'carol'] as const;
const summaryFor = async (who: Who, topic: string) => {
  const found = (await thread(who, topic)).filter((item) => item.kind === 'agent_summary');
  assert.equal(found.length, 1, who + ' reads one line about the work');
  assert.ok(found[0]);
  return found[0];
};
async function offers(topic: string, expected: true | undefined, what: string) {
  for (const who of readers) {
    const line = await summaryFor(who, topic);
    assert.equal(line.offers_takeover, expected, what + ' for ' + who + ': ' + line.body);
    if (expected === undefined) assert.ok(!('offers_takeover' in line), what + ': no field at all');
  }
}
/** Carol's Bridge claims the oldest task first, so nothing an earlier test left open may wait in front. */
async function nothingOpen() {
  const stopped = await send('alice', 'POST', '/stop', { scope: 'tenant' });
  assert.equal(stopped.status, 200, await stopped.clone().text());
}
async function finish(taskId: string, status: 'failed' | 'cancelled' | 'succeeded') {
  await claim(taskId);
  const response = await bridge('/tasks/' + taskId + '/complete', { status, text: result, summary: '',
    engine: 'claude', account: 'company', model_used: 'sonnet' });
  assert.equal(response.status, 204, await response.clone().text());
  await offline();
}

// In a public room: in a private one, the work is marked and its line says only where to look.
void test('the server marks waiting, failed and cancelled lines for every reader alike, and no other line', () => inPublic(async () => {
  await nothingOpen();
  const name = (what: string) => 'offers-' + what + '-' + suffix;
  const direct = await ask(name('direct'), true);
  await finish(direct.task, 'failed');
  await offers(name('direct'), true, '失敗 without waiting');
  const detail = (await summaryFor('bob', name('direct'))).body;
  assert.ok(detail.startsWith(mention(helper.name, helper.id) + ' 失敗：'), 'bob reads the detail: ' + detail);
  assert.equal((await summaryFor('gus', name('direct'))).body, 'carol 交辦的工作失敗。');

  const done = await ask(name('done'), true);
  await finish(done.task, 'succeeded');
  await offers(name('done'), undefined, '完成');

  const waiting = await ask(name('waiting'));
  await offers(name('waiting'), true, '等待中');

  const cancelled = await ask(name('cancelled'));
  await call('carol', '/tasks/' + cancelled.task + '/cancel', {}, 200);
  assert.equal((await summaryFor('gus', name('cancelled'))).body, 'carol 交辦的工作已取消。');
  await offers(name('cancelled'), true, '已取消');

  await nothingOpen();
  assert.equal((await summaryFor('gus', name('waiting'))).body, 'carol 交辦的工作已停止。');
  await offers(name('waiting'), undefined, '已停止');

  const removed = await send('alice', 'POST', '/messages/' + (await lineOf(cancelled.task)) + '/removal', { reason: 'credential' });
  assert.equal(removed.status, 201, await removed.clone().text());
  for (const who of readers) {
    assert.deepEqual((await thread(who, name('cancelled'))).filter((item) => item.offers_takeover), [], 'removed, for ' + who);
  }
  assert.equal((await row(waiting.task)).status, 'stopped');
}));

// In a public room: in a private one, the work is marked and its line says only where to look.
void test('waited, failed, then taken over: everyone reads 已由 … 接手, and nobody is offered it again', () => inPublic(async () => {
  await nothingOpen();
  const topic = 'offers-taken-' + suffix;
  const { task: old } = await ask(topic);
  await beat();
  await finish(old, 'failed');
  await offers(topic, true, '失敗 after waiting');
  // Nobody took it over yet: who may use the Agent still reads how it failed.
  assert.ok((await summaryFor('bob', topic)).body.startsWith(mention(helper.name, helper.id) + ' 失敗：'));
  assert.equal((await summaryFor('gus', topic)).body, 'carol 交辦的工作失敗。');

  await takeOver('bob', await lineOf(old));
  for (const who of readers) {
    const line = (await thread(who, topic)).find((item) => item.author_id === people.carol && item.kind === 'agent_summary');
    assert.equal(line?.body, 'carol 交辦的工作已由 bob 接手。', who);
    assert.equal(line.offers_takeover, undefined, who);
  }
}));

void test('work asked in a private channel that failed or was cancelled is offered too, and the work taken over is marked', async () => {
  const marked = async (taskId: string) => (await sql<{ marked: boolean }>`select limited_touched as marked from agent_tasks
    where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin)).rows.at(0)?.marked;
  for (const [status, words] of [['failed', '失敗'], ['cancelled', '已取消']] as const) {
    await nothingOpen();
    const topic = 'offers-private-' + status + '-' + suffix;
    const { task: old } = await ask(topic, true);
    assert.equal(await marked(old), true);
    await finish(old, status);
    for (const who of readers) {
      assert.equal((await summaryFor(who, topic)).body, 'carol 交辦的工作' + words + '。' + summaryOnCard, who);
    }
    await offers(topic, true, words + ' in a private channel');
    const line = (await summaryFor('bob', topic)).id;
    if (status === 'failed') {
      const created = await takeOver('bob', line);
      assert.deepEqual([(await row(old)).taken_over_task_id, await marked(created.id)], [created.id, true]);
    } else {
      // Every cancelled line offers it, whatever the reason; only work whose card expired is taken over, so this press is not.
      await refused('bob', line);
      const after = await row(old);
      assert.deepEqual([after.status, after.taken_over_by, after.taken_over_task_id], ['cancelled', null, null]);
      assert.deepEqual((await audits('task.takeover_refused', line)).map((item) => [item.actor_id, item.metadata]),
        [[people.bob, { reason: 'not_allowed' }]]);
    }
  }
});

// Last in the file: the emergency stop ends every open task of this company.
void test('鎖順序：a sub-task id before its task, emergency stop while B takes over: no 40P01',
  () => raceWithSubTaskFirst('sub-first-stop', () => Promise.resolve(send('alice', 'POST', '/stop', { scope: 'tenant' })),
    200));
