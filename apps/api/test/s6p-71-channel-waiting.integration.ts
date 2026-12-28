import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { WebSocket } from 'ws';
import { audit } from '@brain-ripple/audit';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, claimResponse, eventsResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { channelRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import type { Message } from '@brain-ripple/contracts/chat';
import { realtimePath, serverEvent } from '@brain-ripple/contracts/realtime';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbSession } from '../src/db.ts';
import { Orchestrator, readTaskRow } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { attachRealtime, createPgRealtimeBus } from '../src/realtime.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
// A permission service that does `late.before` before it answers, while that is set (postsWhileAsking).
const late: { before?: () => Promise<void> } = {};
const authz = memoryAuthz();
const slowAuthz = new Proxy(authz, { get(target, key, receiver) {
  const value: unknown = Reflect.get(target, key, receiver);
  if (typeof value !== 'function') return value;
  return async (...args: unknown[]) => {
    await late.before?.();
    return (value as (...rest: unknown[]) => unknown).apply(target, args);
  };
} });
const sync = new AuthzSync(db, slowAuthz);
const origin = 'http://localhost:5171';

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s6p71_' + suffix;
// carol asks; gus is in the channel but may not use the Agent; eve is not in the channel; hank is removed.
const people = {
  alice: 'usr_s6p71_alice_' + suffix, carol: 'usr_s6p71_carol_' + suffix, gus: 'usr_s6p71_gus_' + suffix,
  eve: 'usr_s6p71_eve_' + suffix, hank: 'usr_s6p71_hank_' + suffix,
};
type Who = keyof typeof people;
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const who = /(?:^|;\s*)s71=([a-z]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(who && who in people ? { tenantId, userId: people[who as Who] } : null);
};
// Shared, so the test can run the Bridge sweep the server's timer runs.
const access = new AgentAccess(sync);
const orchestrator = new Orchestrator(db, audit, access, { cloudSlowSteps: 2, cloudStepMs: 20, log: () => undefined });
const app = createApp(db, resolveSession, audit, { authzSync: sync, rateLimits: relaxed(), orchestrator,
  bridgeTokenPepper: 's6p-71-' + suffix, claimWaitMs: 50 });
const bus = createPgRealtimeBus(url, () => undefined);
let server: Server;
let gateway: ReturnType<typeof attachRealtime>;
let base = '';

const send = (who: Who, method: string, path: string, body?: object) => app.request('/api' + path, {
  method, headers: { cookie: 's71=' + who, ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const call = async (who: Who, path: string, body?: object, status = body ? 201 : 200, method = body ? 'POST' : 'GET') => {
  const response = await send(who, method, path, body);
  assert.equal(response.status, status, path + ' ' + await response.clone().text());
  return response.status === 204 ? undefined : response.json() as Promise<unknown>;
};
const mention = (name: string, id: string) => '@[' + name + '](' + id + ')';
const company = [{ engine: 'claude' as const, account: 'company', models: ['sonnet'] }];
const completed = { status: 'succeeded', text: '清單整理好了。', summary: '清單整理好了。', engine: 'claude', account: 'company',
  model_used: 'sonnet' } as const;

let room = '';
let helper = { id: '', name: '公司助理' };
let personal = { id: '', name: '卡蘿助理' };
let token = '';

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-71 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-71 fixture', ${tenantId}, now())`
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
  // Public: work that read a private channel posts only where to look, and these tests read its lines and answers.
  room = channelRecord.parse(await call('alice', '/channels', { name: 'room-' + suffix, visibility: 'public',
    member_ids: [people.carol, people.gus, people.hank] })).id;
  const agent = async (who: Who, body: object) => agentDetail.parse(await call(who, '/agents', {
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] }, ...body,
  })).id;
  helper = { ...helper, id: await agent('alice', { kind: 'team', name: helper.name, home_channel_id: room, position: 'outer',
    excluded: [{ subject: 'user', user_id: people.gus }] }) };
  personal = { ...personal, id: await agent('carol', { kind: 'personal', name: personal.name }) };
  await sql`update channels set data_level = 'public' where tenant_id = ${tenantId} and id = ${room}`.execute(admin);
  token = bridgePairResult.parse(await call('carol', '/bridges', await confirmedPair((p, b) => call('carol', p, b), { device_name: 'S6p-71 筆電' }))).token;
  await offline();
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  gateway = attachRealtime(server, { db, bus, resolveSession, trustedOrigins: new Set([origin]), agents: access });
  await bus.ready();
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});

after(async () => {
  await gateway.close();
  await new Promise((resolve) => { server.close(resolve); });
  await bus.close();
  await db.destroy();
  await admin.destroy();
});

// ---- Carol's Bridge ---------------------------------------------------------------------

const bridge = (path: string, body: object) => app.request('/api/bridge' + path, {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
async function beat(running: string[] = []) {
  const response = await bridge('/heartbeat', { accounts: company, running_task_ids: running });
  assert.equal(response.status, 200, await response.clone().text());
  return heartbeatResponse.parse(await response.json());
}
/** Carol's Bridge last seen an hour ago: her new work waits, and the sweep takes back what it held. */
async function offline() {
  await sql`update bridges set last_seen_at = now() - interval '1 hour' where tenant_id = ${tenantId}`.execute(admin);
}
async function claim(taskId: string) {
  const response = await bridge('/claim', {});
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(claimResponse.parse(await response.json()).task?.task_id, taskId);
}
async function complete(taskId: string, result: object = completed) {
  const response = await bridge('/tasks/' + taskId + '/complete', result);
  assert.equal(response.status, 204, await response.clone().text());
}

// ---- Reading ------------------------------------------------------------------------------

const thread = async (who: Who, topic: string) =>
  messagePage.parse(await call(who, '/channels/' + room + '/messages?limit=100&topic=' + encodeURIComponent(topic))).items;
const summaries = async (who: Who, topic: string) => (await thread(who, topic)).filter((item) => item.kind === 'agent_summary');
const post = async (who: Who, topic: string, body: string) =>
  messageRecord.parse(await call(who, '/channels/' + room + '/messages', { topic, body }));
async function taskOf(messageId: string) {
  const found = (await sql<{ id: string }>`select t.id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id
    and h.id = t.handoff_id where t.tenant_id = ${tenantId} and h.body->'entry'->>'message_id' = ${messageId}`.execute(admin)).rows;
  assert.equal(found.length, 1, 'the post started one task');
  const [task] = found; assert.ok(task); return task;
}
async function statusRow(taskId: string) {
  const row = (await sql<{ status: string; status_message_id: string | null }>`select status, status_message_id
    from agent_tasks where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin)).rows.at(0);
  assert.ok(row, 'the task exists');
  return row;
}
/** Cancels `who`'s open work, so the next claim takes the task a test starts. */
async function cancelOpen(who: Who) {
  const open = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId} and origin_user_id = ${people[who]}
    and status not in ('succeeded', 'failed', 'cancelled', 'stopped', 'blocked_policy') order by id`.execute(admin)).rows;
  for (const { id } of open) await call(who, '/tasks/' + id + '/cancel', {}, 200);
}
/** Carol asks the company Agent in `topic`, with her Bridge offline (the work waits) unless `bridgeOnline`. */
async function ask(topic: string, what = '整理客戶清單', bridgeOnline = false) {
  if (bridgeOnline) await beat();
  else await offline();
  const asked = await post('carol', topic, mention(helper.name, helper.id) + ' ' + what);
  return (await taskOf(asked.id)).id;
}
/** The one status message of a task: the same id every time, and nothing else of its kind in the topic. */
async function line(who: Who, topic: string, taskId: string) {
  const id = (await statusRow(taskId)).status_message_id;
  assert.ok(id, 'the task keeps its status message');
  const found = (await thread(who, topic)).find((item) => item.id === id);
  assert.ok(found, 'the status message is in the topic');
  return found;
}

interface Client { frames: ServerEvent[]; close(): void }
async function listen(who: Who): Promise<Client> {
  const socket = new WebSocket('ws://' + base + realtimePath, { headers: { origin, cookie: 's71=' + who } });
  const frames: ServerEvent[] = [];
  socket.on('message', (data: Buffer) => { frames.push(serverEvent.parse(JSON.parse(data.toString('utf8')))); });
  socket.on('error', () => undefined);
  await until(() => frames.some((frame) => frame.type === 'hello'), 'hello');
  return { frames, close: () => { socket.close(); } };
}
async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('timed out waiting for ' + what);
}
const edits = (client: Client, id: string) => client.frames.flatMap((frame) =>
  frame.type === 'message.edited' && frame.message.id === id ? [frame.message] : []);

// ---- Tests --------------------------------------------------------------------------------

void test('a channel @ that waits from the start: one line, 進行中 when claimed, the result joins it while it is last', async () => {
  const topic = 'waits-' + suffix;
  const taskId = await ask(topic);
  assert.equal((await statusRow(taskId)).status, 'waiting_bridge');
  const waiting = await line('carol', topic, taskId);
  assert.deepEqual([waiting.kind, waiting.body, waiting.via_agent_id, waiting.origin, waiting.author_id],
    ['agent_summary', 'carol 交辦的工作等待中。', null, 'direct', people.carol]);
  // Nothing about the agent, title, reason or Bridge, for anyone in the channel, nor for eve outside it, as the room is public.
  assert.deepEqual((await line('gus', topic, taskId)).body, waiting.body);
  assert.deepEqual((await line('eve', topic, taskId)).body, waiting.body);
  assert.equal((await summaries('carol', topic)).length, 1);

  await beat();
  await claim(taskId);
  const running = await line('gus', topic, taskId);
  assert.deepEqual([running.id, running.body, running.edited_at], [waiting.id, 'carol 交辦的工作進行中。', null]);

  const asker = await listen('carol');
  const other = await listen('gus');
  try {
    await complete(taskId);
    // Still the topic's last message: the result is this line, nothing new is posted.
    const mine = await summaries('carol', topic);
    const theirs = await summaries('gus', topic);
    assert.deepEqual(mine.map((item) => item.id), [waiting.id]);
    assert.deepEqual(theirs.map((item) => item.id), [waiting.id]);
    assert.equal(mine[0]?.via_agent_id, helper.id);
    assert.ok(mine[0]?.body.includes('整理客戶清單') && mine[0].body.includes('清單整理好了。'), mine[0]?.body);
    assert.deepEqual([theirs[0]?.body, theirs[0]?.via_agent_id, theirs[0]?.edited_at], ['carol 交辦的工作完成。', null, null]);
    // The realtime edit is the same read: the asker gets the detail, someone who cannot use the Agent does not.
    await until(() => edits(asker, waiting.id).some((item) => item.via_agent_id === helper.id), 'the asker\'s edit ' + JSON.stringify(asker.frames.map((f) => [f.type, 'message' in f ? f.message : null])));
    await until(() => edits(other, waiting.id).some((item) => item.body === 'carol 交辦的工作完成。'), 'the member\'s edit');
    for (const item of edits(other, waiting.id)) {
      assert.equal(item.via_agent_id, null);
      for (const secret of [helper.id, helper.name, '整理客戶清單', '清單整理好了']) assert.ok(!JSON.stringify(item).includes(secret), secret);
    }
    assert.deepEqual(edits(asker, waiting.id).at(-1), mine[0]);
    assert.deepEqual(edits(other, waiting.id).at(-1), theirs[0]);
  } finally {
    asker.close();
    other.close();
  }
});

void test('others spoke since: the old line points down and the result is posted below it', async () => {
  const topic = 'spoke-' + suffix;
  const taskId = await ask(topic);
  const waiting = await line('carol', topic, taskId);
  await post('gus', topic, '我也在等這份清單。');
  await beat();
  await claim(taskId);
  await complete(taskId);
  const mine = await thread('carol', topic);
  const theirs = await thread('gus', topic);
  assert.deepEqual(mine.map((item) => item.id), theirs.map((item) => item.id));
  assert.equal(mine.length, 4);
  assert.deepEqual(mine.map((item) => item.kind), ['user', 'agent_summary', 'user', 'agent_summary']);
  assert.deepEqual([mine[1]?.id, mine[1]?.body, theirs[1]?.body], [waiting.id, 'carol 交辦的工作完成，結果見下方。',
    'carol 交辦的工作完成，結果見下方。']);
  assert.equal(mine[3]?.via_agent_id, helper.id);
  assert.ok(mine[3]?.body.includes('清單整理好了。'));
  assert.deepEqual([theirs[3]?.body, theirs[3]?.via_agent_id], ['carol 交辦的工作完成。', null]);
});

void test('a Bridge failure while others spoke since: only the line changes', async () => {
  const topic = 'failed-' + suffix;
  const taskId = await ask(topic);
  await post('gus', topic, '有進度嗎？');
  await beat();
  await claim(taskId);
  await complete(taskId, { ...completed, status: 'failed', text: '執行失敗。', summary: '' });
  const items = await thread('gus', topic);
  assert.deepEqual(items.map((item) => item.kind), ['user', 'agent_summary', 'user']);
  assert.equal(items[1]?.body, 'carol 交辦的工作失敗。');
});

void test('cancel: the line reads 已取消, nothing is posted', async () => {
  const topic = 'cancel-' + suffix;
  const taskId = await ask(topic);
  await post('gus', topic, '先不用了吧？');
  await call('carol', '/tasks/' + taskId + '/cancel', {}, 200);
  assert.equal((await statusRow(taskId)).status, 'cancelled');
  assert.equal((await line('gus', topic, taskId)).body, 'carol 交辦的工作已取消。');
  assert.equal((await summaries('gus', topic)).length, 1);
});

void test('emergency stop: the line reads 已停止', async () => {
  const topic = 'stop-' + suffix;
  const taskId = await ask(topic);
  assert.equal((await line('carol', topic, taskId)).body, 'carol 交辦的工作等待中。');
  await call('alice', '/stop', { scope: 'tenant' }, 200);
  assert.equal((await statusRow(taskId)).status, 'stopped');
  assert.equal((await line('gus', topic, taskId)).body, 'carol 交辦的工作已停止。');
  assert.equal((await summaries('gus', topic)).length, 1);
});

void test('the Bridge sweep: running work that starts to wait posts its line once; claimed again, the same line', async () => {
  const topic = 'sweep-' + suffix;
  const taskId = await ask(topic, '整理客戶清單', true);
  assert.equal((await statusRow(taskId)).status, 'queued');
  await claim(taskId);
  // Queued and running are no wait: no line.
  assert.deepEqual([(await statusRow(taskId)).status_message_id, (await summaries('gus', topic)).length], [null, 0]);
  await offline();
  await orchestrator.sweepBridges();
  assert.equal((await statusRow(taskId)).status, 'waiting_bridge');
  const waiting = await line('gus', topic, taskId);
  assert.equal(waiting.body, 'carol 交辦的工作等待中。');
  await orchestrator.sweepBridges();
  assert.deepEqual((await summaries('gus', topic)).map((item) => item.id), [waiting.id]);
  await beat();
  await claim(taskId);
  assert.deepEqual([(await line('gus', topic, taskId)).id, (await line('gus', topic, taskId)).body],
    [waiting.id, 'carol 交辦的工作進行中。']);
  await complete(taskId);
  assert.deepEqual((await summaries('gus', topic)).map((item) => [item.id, item.body]), [[waiting.id, 'carol 交辦的工作完成。']]);
});

void test('failForPermission on a heartbeat: the asker lost the Agent, the line reads 失敗', async () => {
  const topic = 'denied-' + suffix;
  const taskId = await ask(topic);
  await beat();
  await claim(taskId);
  assert.equal((await line('gus', topic, taskId)).body, 'carol 交辦的工作進行中。');
  await call('alice', '/agents/' + helper.id, { excluded: [{ subject: 'user', user_id: people.gus },
    { subject: 'user', user_id: people.carol }] }, 200, 'PATCH');
  try {
    assert.ok((await beat([taskId])).cancel_task_ids.includes(taskId));
    assert.equal((await statusRow(taskId)).status, 'failed');
    assert.equal((await line('gus', topic, taskId)).body, 'carol 交辦的工作失敗。');
    assert.equal((await summaries('gus', topic)).length, 1);
  } finally {
    await call('alice', '/agents/' + helper.id, { excluded: [{ subject: 'user', user_id: people.gus }] }, 200, 'PATCH');
  }
});

void test('failForPermission on removal: a removed member\'s waiting line reads 失敗', async () => {
  const topic = 'removed-' + suffix;
  const asked = await post('hank', topic, mention(helper.name, helper.id) + ' 幫我查進度');
  const taskId = (await taskOf(asked.id)).id;
  assert.equal((await line('gus', topic, taskId)).body, 'hank 交辦的工作等待中。');
  await call('alice', '/members/' + people.hank, undefined, 204, 'DELETE');
  assert.equal((await statusRow(taskId)).status, 'failed');
  assert.equal((await line('gus', topic, taskId)).body, 'hank 交辦的工作失敗。');
});

void test('a 幕僚 dispatch that waits: the line comes after the dispatch line; a personal Agent gets none', async () => {
  const topic = 'staff-' + suffix;
  await offline();
  const asked = staffRequestResult.parse(await call('carol', '/staff/requests', {
    body: mention(helper.name, helper.id) + ' 做週報', context: { channel_id: room, topic },
  }));
  const taskId = asked.tasks[0]?.id;
  assert.ok(taskId);
  assert.equal((await statusRow(taskId)).status, 'waiting_bridge');
  const items = await summaries('gus', topic);
  assert.deepEqual(items.map((item) => item.body), ['carol 的幕僚已分派一項工作。', 'carol 的幕僚分派的工作等待中。']);
  assert.equal(items[1]?.id, (await statusRow(taskId)).status_message_id);

  const own = 'personal-' + suffix;
  const toPersonal = staffRequestResult.parse(await call('carol', '/staff/requests', {
    body: mention(personal.name, personal.id) + ' 做週報', context: { channel_id: room, topic: own },
  }));
  const personalTask = toPersonal.tasks[0]?.id;
  assert.ok(personalTask);
  assert.deepEqual([(await statusRow(personalTask)).status, (await statusRow(personalTask)).status_message_id],
    ['waiting_bridge', null]);
  assert.ok(!(await summaries('gus', own)).some((item: Message) => item.body.includes('等待中')));
});

void test('the sweep locks two askers\' channels in one id order: no deadlock with a lock in id order', async () => {
  await offline();
  const other = channelRecord.parse(await call('alice', '/channels', { name: 'room2-' + suffix, visibility: 'private',
    member_ids: [people.carol] })).id;
  const [low, high] = [room, other].sort();
  assert.ok(low && high && people.alice < people.carol, 'the sweep takes Alice\'s tasks first');
  const askIn = async (who: Who, channelId: string) => {
    const asked = messageRecord.parse(await call(who, '/channels/' + channelId + '/messages', { topic: 'order-' + suffix,
      body: mention(helper.name, helper.id) + ' 整理' }));
    return (await taskOf(asked.id)).id;
  };
  const ids = [await askIn('alice', high), await askIn('carol', low)];
  const bridgeId = (await sql<{ id: string }>`select id from bridges where tenant_id = ${tenantId} and owner_id = ${people.carol}`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(bridgeId);
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId}, lease_until = now() + interval '30 seconds'
    where tenant_id = ${tenantId} and id = any(${ids}::text[])`.execute(admin);
  const before = await deadlocks();
  let swept!: Promise<unknown>;
  let locked!: Promise<unknown>;
  await admin.transaction().execute(async (tx) => {
    await sql`select id from channels where tenant_id = ${tenantId} and id = ${high} for no key update`.execute(tx);
    swept = orchestrator.sweepBridges();
    await lockWaiters(1);
    locked = admin.transaction().execute((other) => sql`select id from channels where tenant_id = ${tenantId}
      and id = any(${[low, high]}::text[]) order by id for no key update`.execute(other));
    await lockWaiters(2);
  });
  await Promise.all([swept, locked]);
  assert.equal(await deadlocks(), before, 'Postgres detected no deadlock');
  for (const id of ids) assert.equal((await statusRow(id)).status, 'waiting_bridge');
  await call('alice', '/tasks/' + ids[0] + '/cancel', {}, 200);
  await call('carol', '/tasks/' + ids[1] + '/cancel', {}, 200);
});

async function postsWhileAsking<T>(topic: string, work: () => Promise<T>) {
  const posts: Promise<unknown>[] = [];
  let held = 0;
  late.before = async () => {
    if (held > 0 || posts.length >= 20) return;
    const sent = post('gus', topic, '權限服務很慢的時候發文 ' + String(posts.length + 1));
    posts.push(sent);
    let timer: NodeJS.Timeout | undefined;
    const done = () => 'done';
    const first = await Promise.race([sent.then(done, done),
      new Promise<string>((resolve) => { timer = setTimeout(() => { resolve('held'); }, 20_000); })]);
    clearTimeout(timer);
    if (first === 'held') held += 1;
  };
  let result: T;
  try {
    result = await work();
  } finally {
    late.before = undefined;
  }
  await Promise.all(posts);
  assert.ok(posts.length > 0, 'the permission service was asked');
  return { result, held };
}

void test('a heartbeat waiting on a slow permission service does not hold up a post in its task\'s channel', async () => {
  const topic = 'slow-' + suffix;
  await cancelOpen('carol');
  const taskId = await ask(topic);
  await beat();
  await claim(taskId);
  const { held } = await postsWhileAsking(topic, () => beat([taskId]));
  assert.equal(held, 0, 'a post waited for the heartbeat');
  assert.equal((await statusRow(taskId)).status, 'running');
});

async function postsDuring(topic: string, taskId: string, events: object[]) {
  const { result: response, held } = await postsWhileAsking(topic, async () => await bridge('/tasks/' + taskId + '/events', { events }));
  assert.equal(response.status, 200, await response.clone().text());
  return { held, results: eventsResponse.parse(await response.json()).results };
}

void test('a handoff with a slow permission service does not hold up a post in its task\'s channel', async () => {
  const topic = 'slow-handoff-' + suffix;
  await cancelOpen('carol');
  const next = agentDetail.parse(await call('alice', '/agents', {
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' }, kind: 'team', name: '交接收件',
    home_channel_id: room, position: 'outer', scope: { space_ids: [], channel_ids: [], tools: [] },
    // Its own name and capability: the 幕僚 tests below pick an Agent by them.
    capability: { summary: '只收交接', skills: [], examples: [] },
  })).id;
  const taskId = await ask(topic, '整理後交給下一位', true);
  await claim(taskId);
  const { held, results } = await postsDuring(topic, taskId, [{
    type: 'handoff_request', to_agent_id: next, title: '交接', instructions: '接著整理', action_level: 'A1',
  }]);
  assert.equal(results.length, 1);
  assert.equal(held, 0, 'a post waited for the batch');
  await cancelOpen('carol');
});

void test('a handoff whose task\'s level rose after its permission checks is refused', async () => {
  const topic = 'moved-' + suffix;
  await cancelOpen('carol');
  const next = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and name = '交接收件'`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(next, 'the handoff test above made the next agent');
  const taskId = await ask(topic, '整理後交給下一位', true);
  await claim(taskId);
  const carol = { tenantId, userId: people.carol };
  const handOff = (rise: boolean) => withSession(db, carol, async (tx) => {
    const before = await readTaskRow(tx, carol, taskId);
    assert.ok(before);
    const request = { to_agent_id: next, title: '交接', instructions: '接著整理', action_level: before.handoff.action_level };
    const checks = await orchestrator.handoffChecks(tx, carol, before, request);
    assert.equal(checks.chain?.refusal, null, 'allowed at the level it was checked at');
    if (rise) await sql`update agent_tasks set data_level = 'confidential' where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin);
    const task = await readTaskRow(tx, carol, taskId, true);
    assert.ok(task);
    return (await orchestrator.handoffRequest(tx, carol, task, request, checks)).outcome;
  });
  // The same handoff with nothing changed in between goes through.
  assert.equal(await handOff(false), 'allowed');
  assert.equal(await handOff(true), 'denied');
  // Cancelling the task cancels the child the first handoff made.
  await call('carol', '/tasks/' + taskId + '/cancel', {}, 200);
  await cancelOpen('carol');
});

void test('an A3 card with a slow permission service does not hold up a post in its task\'s channel', async () => {
  const topic = 'slow-a3-' + suffix;
  await cancelOpen('carol');
  const taskId = await ask(topic, '需要核准的動作', true);
  await claim(taskId);
  const { held, results } = await postsDuring(topic, taskId, [{
    type: 'action_request', level: 'A3', action: 'mock.external_action', detail: '假資料：對外動作',
  }]);
  assert.equal(results.length, 1);
  assert.equal(held, 0, 'a post waited for the batch');
  await cancelOpen('carol');
});

void test('a channel @ of one\'s own 幕僚: its reply after the waiting line does not count, the result is in place', async () => {
  const topic = 'own-staff-' + suffix;
  await cancelOpen('carol');
  await offline();
  const staff = (await sql<{ id: string; name: string }>`select id, name from agents where tenant_id = ${tenantId}
    and owner_id = ${people.carol} and kind = 'staff'`.execute(admin)).rows.at(0);
  assert.ok(staff);
  // No Agent named: the 幕僚 picks 公司助理 by its card (name and summary match the request).
  const asked = await post('carol', topic, mention(staff.name, staff.id) + ' 請公司助理整理客戶清單');
  const taskId = (await sql<{ id: string }>`select t.id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id
    and h.id = t.handoff_id where t.tenant_id = ${tenantId} and t.agent_id = ${helper.id}
    and h.body->'entry'->>'message_id' = ${asked.id}`.execute(admin)).rows.at(0)?.id;
  assert.ok(taskId, 'the 幕僚 handed the work to the company Agent');
  const waiting = await line('gus', topic, taskId);
  assert.equal(waiting.body, 'carol 的幕僚分派的工作等待中。');
  const before = (await thread('gus', topic)).map((item) => item.id);
  assert.deepEqual((await thread('gus', topic)).map((item) => item.body).slice(1),
    ['carol 的幕僚已分派一項工作。', 'carol 的幕僚分派的工作等待中。', 'carol 的幕僚已回覆。']);
  await beat();
  await claim(taskId);
  await complete(taskId);
  assert.deepEqual((await thread('gus', topic)).map((item) => item.id), before, 'nothing new is posted');
  assert.equal((await line('gus', topic, taskId)).body, 'carol 的幕僚分派的工作完成。');
  assert.ok((await line('carol', topic, taskId)).body.includes('清單整理好了。'));
});

void test('a channel @ of two Agents: the second one\'s waiting line does not count, the first result is in place', async () => {
  const topic = 'two-' + suffix;
  await cancelOpen('carol');
  const other = { name: '公司助理二', id: agentDetail.parse(await call('alice', '/agents', {
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' }, kind: 'team', name: '公司助理二',
    home_channel_id: room, position: 'outer', excluded: [{ subject: 'user', user_id: people.gus }],
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理', skills: [], examples: [] },
  })).id };
  await offline();
  const asked = await post('carol', topic, mention(helper.name, helper.id) + ' ' + mention(other.name, other.id) + ' 各整理一份');
  const tasks = (await sql<{ id: string; agent_id: string }>`select t.id, t.agent_id from agent_tasks t join handoffs h
    on h.tenant_id = t.tenant_id and h.id = t.handoff_id where t.tenant_id = ${tenantId}
    and h.body->'entry'->>'message_id' = ${asked.id} order by (select seq from messages m where m.tenant_id = t.tenant_id
      and m.id = t.status_message_id)`.execute(admin)).rows;
  assert.equal(tasks.length, 2);
  const first = tasks[0] as { id: string };
  const second = tasks[1] as { id: string };
  const before = (await thread('gus', topic)).map((item) => item.id);
  assert.equal(before.length, 3, 'the post and two waiting lines');
  // Both were created in one transaction: the Bridge takes the one with the first line first.
  await sql`update agent_tasks set created_at = created_at - interval '1 second' where tenant_id = ${tenantId}
    and id = ${first.id}`.execute(admin);
  await beat();
  await claim(first.id);
  await complete(first.id);
  assert.deepEqual((await thread('gus', topic)).map((item) => item.id), before, 'nothing new is posted');
  assert.equal((await line('gus', topic, first.id)).body, 'carol 交辦的工作完成。');
  assert.ok((await line('carol', topic, first.id)).body.includes('清單整理好了。'));
  await call('carol', '/tasks/' + second.id + '/cancel', {}, 200);
});

void test('the asker\'s session cannot move the status pointer or write the line\'s text', async () => {
  const topic = 'guard-' + suffix;
  await cancelOpen('carol');
  const waitingTask = await ask(topic);
  const waiting = await line('gus', topic, waitingTask);
  const queuedTask = await ask(topic, '再整理一份', true);
  assert.equal((await statusRow(queuedTask)).status_message_id, null);
  const staffTopic = 'guard-staff-' + suffix;
  staffRequestResult.parse(await call('carol', '/staff/requests', {
    body: mention(helper.name, helper.id) + ' 做週報', context: { channel_id: room, topic: staffTopic },
  }));
  const dispatch = (await summaries('gus', staffTopic)).find((item) => item.body === 'carol 的幕僚已分派一項工作。');
  assert.ok(dispatch);
  const asCarol = <T>(work: (tx: Parameters<Parameters<typeof withSession>[2]>[0]) => Promise<T>) =>
    withSession(db, { tenantId, userId: people.carol }, work);

  await assert.rejects(asCarol((tx) => sql`update agent_tasks set status_message_id = ${dispatch.id}
    where tenant_id = ${tenantId} and id = ${waitingTask}`.execute(tx)), { code: '42501' });
  type Tx = Parameters<Parameters<typeof withSession>[2]>[0];
  const record = async (who: Who, taskId: string, messageId: string) => withSession(db, { tenantId, userId: people[who] },
    async (tx) => (await sql<{ ok: boolean }>`select br_set_task_status_message_id(${taskId}, ${messageId}) as ok`
      .execute(tx)).rows.at(0)?.ok);
  // A copy of the waiting line (FAKE row, written as admin), new id and next seq, with one thing changed: each copy
  // below fails exactly one of the definer's checks, so dropping that check turns this test red.
  const copy = async (change?: (tx: Tx) => Promise<unknown>) => admin.transaction().execute(async (tx) => {
    const id = 'msg_s6p71_' + randomUUID().replaceAll('-', '');
    await sql`create temp table copied on commit drop as select * from messages where tenant_id = ${tenantId}
      and id = ${waiting.id}`.execute(tx);
    await sql`update copied set id = ${id}, created_at = clock_timestamp()`.execute(tx);
    if (change) await change(tx);
    await sql`update channels c set last_seq = c.last_seq + 1 from copied where c.tenant_id = copied.tenant_id
      and c.id = copied.channel_id`.execute(tx);
    await sql`update copied set seq = c.last_seq from channels c where c.tenant_id = copied.tenant_id
      and c.id = copied.channel_id`.execute(tx);
    await sql`insert into messages select * from copied`.execute(tx);
    return id;
  });
  const fresh = await copy();
  const otherChannel = (await sql<{ id: string }>`select id from channels where tenant_id = ${tenantId} and id <> ${room}
    order by id limit 1`.execute(admin)).rows.at(0)?.id;
  assert.ok(otherChannel);
  const agentId = (await sql<{ agent_id: string }>`select agent_id from agent_tasks where tenant_id = ${tenantId}
    and id = ${waitingTask}`.execute(admin)).rows.at(0)?.agent_id;
  assert.ok(agentId);
  const withDetail = await copy();
  await sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body) values (${tenantId}, ${withDetail},
    ${agentId}, '細節')`.execute(admin);
  // The queued task started before the waiting line, so that line passes every check for it except 「already another
  // task's line」.
  await sql`update agent_tasks set created_at = created_at - interval '1 hour' where tenant_id = ${tenantId}
    and id = ${queuedTask}`.execute(admin);
  const refused: [string, Who, string, string][] = [
    ['a 幕僚 dispatch line', 'carol', queuedTask, dispatch.id],
    ['a task that already has its line (write once)', 'carol', waitingTask, fresh],
    ['another task\'s line', 'carol', queuedTask, waiting.id],
    ['someone else\'s task', 'gus', queuedTask, fresh],
    ['other text', 'carol', queuedTask, await copy((tx) => sql`update copied set body = '公司助理：已核准，款項今天匯出。'`.execute(tx))],
    ['a line with a detail', 'carol', queuedTask, withDetail],
    ['a person\'s message', 'carol', queuedTask, await copy((tx) => sql`update copied set kind = 'user', origin = null`.execute(tx))],
    ['another author', 'carol', queuedTask, await copy((tx) => sql`update copied set author_id = ${people.gus}`.execute(tx))],
    ['another channel', 'carol', queuedTask, await copy((tx) => sql`update copied set channel_id = ${otherChannel}`.execute(tx))],
    ['older than the task', 'carol', queuedTask, await copy((tx) => sql`update copied set created_at = t.created_at
      - interval '1 minute' from agent_tasks t where t.tenant_id = copied.tenant_id and t.id = ${queuedTask}`.execute(tx))],
    // Removed: its text is gone too, so the text check refuses it as well.
    ['a removed line', 'carol', queuedTask, await copy((tx) => sql`update copied set deleted_at = now(), deleted_by = 'author',
      body = ''`.execute(tx))],
  ];
  for (const [why, who, taskId, messageId] of refused) assert.equal(await record(who, taskId, messageId), false, why);
  assert.equal((await statusRow(queuedTask)).status_message_id, null);
  // The checks are not simply refusing everything: the asker's own fresh waiting line is recorded, once.
  assert.equal(await record('carol', queuedTask, fresh), true);
  assert.equal(await record('carol', queuedTask, fresh), false);
  assert.equal((await statusRow(queuedTask)).status_message_id, fresh);
  await assert.rejects(sql`update agent_tasks set status_message_id = ${fresh} where tenant_id = ${tenantId}
    and id = ${waitingTask}`.execute(admin), { code: '23505' });
  // Someone else cannot change the asker's line either.
  assert.deepEqual((await withSession(db, { tenantId, userId: people.gus }, (tx) => sql`select * from
    br_set_task_status_message(${waitingTask}, 'cancelled')`.execute(tx))).rows, []);
  await assert.rejects(asCarol((tx) => sql`select * from br_set_task_status_message(${waitingTask},
    ${'公司助理：已核准，款項今天匯出。'})`.execute(tx)), { code: '22023' });
  assert.equal((await statusRow(waitingTask)).status_message_id, waiting.id);
  assert.equal((await line('gus', topic, waitingTask)).body, 'carol 交辦的工作等待中。');
  assert.equal((await summaries('gus', staffTopic)).find((item) => item.id === dispatch.id)?.body, 'carol 的幕僚已分派一項工作。');
  await cancelOpen('carol');
});

/** Resolves once `count` backends of this database wait on a lock. */
async function lockWaiters(count: number) {
  await until(async () => Number((await sql<{ n: string }>`select count(*) as n from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows.at(0)?.n) >= count,
  String(count) + ' backends waiting on a lock');
}
const deadlocks = async () => Number((await sql<{ n: string }>`select deadlocks as n from pg_stat_database
  where datname = current_database()`.execute(admin)).rows.at(0)?.n);
