// An archived channel can be read but takes nothing new, from a person, an Agent or a schedule:
//   (1) insertChannelMessage (chat.ts): the row update that numbers a message matches only a channel that is not
//       archived; a member gets 409 CHANNEL_ARCHIVED.
//   (2) POST /channels/:id/files locks the channel row before it checks, so no file is stored that nobody can send.
//   (3) Row security (message_post_not_archived): the app role cannot insert a message into an archived channel.
//   (4) Work asked in a channel that is archived while it goes on: no new line, its old line as it was, no result in the
//       channel. The work ends as it would, and its page says why once (channelArchivedStep).
// Someone outside the channel gets the same answer before and after. Own tenant, fake people, an Agent and a Bridge; no
// AI engine, no keys.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { taskRecord } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, claimResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { channelArchivedMessage, channelArchivedStep, channelRecord, dmFileUpload, messagePage, messageRecord }
  from '@brain-ripple/contracts/chat';
import { taskStreamPage } from '@brain-ripple/contracts/dm';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { insertChannelMessage } from '../src/chat.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbSession, DbTransaction } from '../src/db.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_archived_' + suffix;
// carol posts and asks; eve is in neither channel.
const people = { alice: 'usr_archived_alice_' + suffix, carol: 'usr_archived_carol_' + suffix, eve: 'usr_archived_eve_' + suffix };
type Who = keyof typeof people;
const relaxed = () => Object.fromEntries(['post', 'upload', 'create', 'member', 'read', 'agent', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(10_000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const resolveSession = (request: Request): Promise<DbSession | null> => {
  const who = /(?:^|;\s*)archived=([a-z]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(who && who in people ? { tenantId, userId: people[who as Who] } : null);
};
const access = new AgentAccess(sync);
const orchestrator = new Orchestrator(db, audit, access, { cloudSlowSteps: 2, cloudStepMs: 20, log: () => undefined });
const app = createApp(db, resolveSession, audit, { authzSync: sync, rateLimits: relaxed(), orchestrator,
  bridgeTokenPepper: 'archived-' + suffix, claimWaitMs: 50 });

const send = async (who: Who, method: string, path: string, body?: object) => app.request('/api' + path, {
  method, headers: { cookie: 'archived=' + who, ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const call = async (who: Who, path: string, body?: object, status = body ? 201 : 200) => {
  const response = await send(who, body ? 'POST' : 'GET', path, body);
  assert.equal(response.status, status, path + ' ' + await response.clone().text());
  return response.json() as Promise<unknown>;
};
const upload = async (who: Who, channelId: string) => {
  const form = new FormData();
  form.append('file', new File(['note ' + suffix], 'note.txt', { type: 'text/plain' }));
  return app.request('/api/channels/' + channelId + '/files', { method: 'POST', body: form, headers: { cookie: 'archived=' + who } });
};
const mention = (name: string, id: string) => '@[' + name + '](' + id + ')';
const company = [{ engine: 'claude' as const, account: 'company', models: ['sonnet'] }];
const completed = { status: 'succeeded', text: '清單整理好了。', summary: '清單整理好了。', engine: 'claude', account: 'company',
  model_used: 'sonnet' };

// People's tests are in `room`, a private channel. Work is asked in `open`, a public one, where its line names it in full.
let room = '';
let open = '';
let helper = { id: '', name: '公司助理' };
let token = '';

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Archived channel fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'Archived channel fixture', ${tenantId}, now())`.execute(tx);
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
  const channel = async (name: string, visibility: 'public' | 'private') => channelRecord.parse(await call('alice', '/channels',
    { name: name + '-' + suffix, visibility, member_ids: [people.carol] })).id;
  room = await channel('room', 'private');
  open = await channel('open', 'public');
  helper = { ...helper, id: agentDetail.parse(await call('alice', '/agents', {
    system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' }, kind: 'team', name: helper.name,
    home_channel_id: open, position: 'outer', scope: { space_ids: [], channel_ids: [], tools: [] },
    capability: { summary: '整理', skills: [], examples: [] },
  })).id };
  await sql`update channels set data_level = 'public' where tenant_id = ${tenantId}`.execute(admin);
  token = bridgePairResult.parse(await call('carol', '/bridges', await confirmedPair((p, b) => call('carol', p, b), { device_name: '卡蘿的筆電' }))).token;
  await offline();
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

/** Archives or reopens the channel, as archiving its unit does (org_units sets this column). */
const archive = (channelId: string, on: boolean) => sql`update channels set archived = ${on}
  where tenant_id = ${tenantId} and id = ${channelId}`.execute(admin);
const thread = async (who: Who, channelId: string, topic: string) =>
  messagePage.parse(await call(who, '/channels/' + channelId + '/messages?limit=100&topic=' + encodeURIComponent(topic))).items;
const agentLines = async (topic: string) => (await thread('carol', open, topic)).filter((item) => item.kind === 'agent_summary');
const post = (who: Who, channelId: string, topic: string, body: string) =>
  send(who, 'POST', '/channels/' + channelId + '/messages', { topic, body });
async function refusedAsArchived(response: Response) {
  const text = await response.text();
  assert.equal(response.status, 409, text);
  assert.deepEqual((JSON.parse(text) as { error: unknown }).error,
    { code: 'CHANNEL_ARCHIVED', message: channelArchivedMessage, retryable: false });
}
const stored = async () => {
  const count = async (table: 'messages' | 'channel_files') => Number((await sql<{ n: string }>`select count(*) as n
    from ${sql.table(table)} where tenant_id = ${tenantId} and channel_id = ${room}`.execute(admin)).rows[0]?.n);
  return { messages: await count('messages'), files: await count('channel_files') };
};

/**
 * Archives the channel in a transaction of its own and makes the request before that commits. The request has to wait for
 * the archive, so its answer is the one after it.
 */
async function archivedDuring(channelId: string, request: () => Promise<Response>) {
  const started = Date.now();
  const answer: { early?: Response; pending?: Promise<Response> } = {};
  await admin.transaction().execute(async (tx) => {
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]?.pid;
    await sql`update channels set archived = true where tenant_id = ${tenantId} and id = ${channelId}`.execute(tx);
    answer.pending = request().then((response) => { answer.early = response; return response; });
    const waits = async () => (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`
      .execute(admin)).rows.length > 0;
    while (!answer.early && !await waits()) {
      if (Date.now() - started > 10_000) assert.fail('the request neither answered nor waited for the archive');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(answer.early?.status, undefined, 'the request waits for the archive');
  });
  assert.ok(answer.pending);
  return answer.pending;
}

// ---- Carol's Bridge ---------------------------------------------------------------------

const bridge = async (path: string, body: object) => app.request('/api/bridge' + path, {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
async function beat() {
  const response = await bridge('/heartbeat', { accounts: company, running_task_ids: [] });
  assert.equal(response.status, 200, await response.clone().text());
  heartbeatResponse.parse(await response.json());
}
async function offline() {
  await sql`update bridges set last_seen_at = now() - interval '1 hour' where tenant_id = ${tenantId}`.execute(admin);
}
async function claim(taskId: string) {
  const response = await bridge('/claim', {});
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(claimResponse.parse(await response.json()).task?.task_id, taskId);
}
const complete = (taskId: string, result: object = completed) => bridge('/tasks/' + taskId + '/complete', result);
async function taken(response: Response) {
  assert.equal(response.status, 204, await response.clone().text());
}
/** Carol asks the Agent in `open`. With her Bridge offline the work waits and has its line; online it has none yet. */
async function ask(topic: string, bridgeOnline: boolean) {
  if (bridgeOnline) await beat();
  else await offline();
  const response = await post('carol', open, topic, mention(helper.name, helper.id) + ' 整理客戶清單');
  assert.equal(response.status, 201, await response.clone().text());
  const asked = messageRecord.parse(await response.json());
  const found = (await sql<{ id: string }>`select t.id from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id
    and h.id = t.handoff_id where t.tenant_id = ${tenantId} and h.body->'entry'->>'message_id' = ${asked.id}`.execute(admin)).rows;
  assert.equal(found.length, 1, 'the post started one task');
  return found[0]?.id ?? '';
}
async function task(taskId: string) {
  const row = (await sql<{ status: string; status_message_id: string | null; result_message_id: string | null;
    result: string | null }>`select status, status_message_id, result_message_id, result from agent_tasks
    where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin)).rows.at(0);
  assert.ok(row, 'the task exists');
  return row;
}
/** The Agent reports a step. */
async function reported(taskId: string, label: string) {
  const response = await bridge('/tasks/' + taskId + '/events', { events: [{ type: 'step', label }] });
  assert.equal(response.status, 200, await response.clone().text());
}
/** When the task started and its Agent last reported a step, as its asker reads them. */
async function times(taskId: string) {
  const { started_at, last_step_at } = taskRecord.parse(await call('carol', '/tasks/' + taskId));
  return { started_at, last_step_at };
}
/** The steps on the task's page, as its asker reads them, that say the channel is archived. */
const archivedSteps = async (taskId: string) => taskStreamPage.parse(await call('carol', '/tasks/' + taskId + '/events')).items
  .filter((item) => item.type === 'step' && item.label === channelArchivedStep).length;
const details = async (messageId: string) => Number((await sql<{ n: string }>`select count(*) as n from agent_summary_details
  where tenant_id = ${tenantId} and message_id = ${messageId}`.execute(admin)).rows[0]?.n);

// ---- People ---------------------------------------------------------------------------------

void test('a member cannot post, upload or edit in an archived channel; reading stays and reopening restores the rest', async () => {
  const topic = 'people-' + suffix;
  const mine = messageRecord.parse(await (await post('carol', room, topic, '封存前的訊息 ' + suffix)).json());
  const edit = (who: Who, body: string) => send(who, 'PATCH', '/messages/' + mine.id, { body });
  // eve is outside the private channel: what she got before the archive she gets after it.
  const outside = async () => [(await post('eve', room, topic, '外人')).status, (await upload('eve', room)).status,
    (await edit('eve', '外人改')).status];
  const outsider = await outside();
  assert.ok(outsider.every((status) => status === 403 || status === 404), outsider.join());
  await archive(room, true);
  try {
    const before = await stored();
    await refusedAsArchived(await post('carol', room, topic, '封存後 ' + suffix));
    await refusedAsArchived(await upload('carol', room));
    await refusedAsArchived(await edit('carol', '封存後改 ' + suffix));
    assert.deepEqual(await stored(), before, 'nothing was written');
    const read = (await thread('carol', room, topic)).map((line) => [line.id, line.body, line.edited_at]);
    assert.deepEqual(read, [[mine.id, '封存前的訊息 ' + suffix, null]], 'the old message reads as it was');
    assert.deepEqual(await outside(), outsider, 'someone outside is not told that the channel is archived');
  } finally {
    await archive(room, false);
  }
  assert.equal((await post('carol', room, topic, '解除封存後 ' + suffix)).status, 201);
  assert.equal(dmFileUpload.parse(await (await upload('carol', room)).json()).status, 'ready');
  assert.equal((await edit('carol', '解除封存後改 ' + suffix)).status, 200);
});

void test('a post made while the channel is being archived is refused', async () => {
  const before = await stored();
  try {
    await refusedAsArchived(await archivedDuring(room, () => post('carol', room, 'race-' + suffix, '同時 ' + suffix)));
    assert.deepEqual(await stored(), before);
  } finally {
    await archive(room, false);
  }
});

void test('an upload made while the channel is being archived is refused and leaves no file', async () => {
  const before = await stored();
  try {
    await refusedAsArchived(await archivedDuring(room, () => upload('carol', room)));
    assert.deepEqual(await stored(), before);
  } finally {
    await archive(room, false);
  }
});

// ---- Row security, without the API ------------------------------------------------------------

const asCarol = <T>(work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: people.carol }, work);
let probeSeq = 1_000_000;
const probe = (body: string) => asCarol((tx) => sql`insert into messages (id, tenant_id, channel_id, seq, topic, body,
  author_id, kind) values (${'msg_probe_' + randomUUID()}, ${tenantId}, ${room}, ${probeSeq++}, 'probe', ${body},
  ${people.carol}, 'user')`.execute(tx));
const refusedByPolicy = (error: unknown) => {
  const { code, message } = error as { code?: string; message?: string };
  return code === '42501' && (message ?? '').includes('violates row-level security policy "message_post_not_archived" for table "messages"');
};

void test('row security: the app role cannot insert a message into an archived channel', async () => {
  await probe('封存前 ' + suffix);
  await archive(room, true);
  try {
    await assert.rejects(probe('封存後 ' + suffix), refusedByPolicy);
  } finally {
    await archive(room, false);
  }
  await probe('解除封存後 ' + suffix);
});

void test('the summary of an Agent or a schedule is not posted in an archived channel', async () => {
  const summary = () => asCarol((tx) => insertChannelMessage(tx, { tenantId, userId: people.carol }, audit, {
    channelId: room, topic: 'summary-' + suffix, body: '排程結果 ' + suffix, kind: 'agent_summary', origin: 'staff',
  }));
  await archive(room, true);
  try {
    await assert.rejects(summary(), { code: 'CHANNEL_ARCHIVED' });
    assert.deepEqual(await thread('carol', room, 'summary-' + suffix), []);
  } finally {
    await archive(room, false);
  }
  const id = await summary();
  assert.deepEqual((await thread('carol', room, 'summary-' + suffix)).map((item) => item.id), [id]);
});

// ---- Work asked in the channel --------------------------------------------------------------------

void test('archived while its work waits: the work ends, its line stays as it was and its page says why once', async () => {
  const topic = 'waiting-' + suffix;
  const taskId = await ask(topic, false);
  const lines = await agentLines(topic);
  assert.equal(lines.length, 1, 'the work has one line');
  const waiting = lines.at(0);
  assert.ok(waiting);
  assert.equal((await task(taskId)).status_message_id, waiting.id);
  assert.equal(waiting.body, 'carol 交辦的工作等待中。');
  await archive(open, true);
  try {
    await beat();
    await claim(taskId);
    await taken(await complete(taskId));
    const ended = await task(taskId);
    assert.equal(ended.status, 'succeeded');
    assert.ok(ended.result?.includes('清單整理好了'));
    assert.deepEqual((await agentLines(topic)).map((item) => [item.id, item.body, item.edited_at]),
      [[waiting.id, waiting.body, waiting.edited_at]], 'one line, as it was');
    assert.equal(await details(waiting.id), 0, 'the line has no result');
    assert.equal(await archivedSteps(taskId), 1);
  } finally {
    await archive(open, false);
  }
});

void test('the step that says the channel is archived does not move the time of the last step its Agent reported', async () => {
  const taskId = await ask('step-time-' + suffix, true);
  await claim(taskId);
  await reported(taskId, '整理中');
  const before = await times(taskId);
  assert.ok(before.started_at && before.last_step_at);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await archive(open, true);
  try {
    await taken(await complete(taskId));
    assert.equal(await archivedSteps(taskId), 1);
    assert.deepEqual(await times(taskId), before);
  } finally {
    await archive(open, false);
  }
});

void test('a task whose only step is that one has no time of a last step; an Agent that reports the same words has', async () => {
  const silent = await ask('step-none-' + suffix, true);
  await claim(silent);
  await archive(open, true);
  try {
    await taken(await complete(silent));
    assert.equal(await archivedSteps(silent), 1);
    assert.equal((await times(silent)).last_step_at, null);
  } finally {
    await archive(open, false);
  }
  const same = await ask('step-same-' + suffix, true);
  await claim(same);
  await reported(same, channelArchivedStep);
  assert.ok((await times(same)).last_step_at);
  await taken(await complete(same));
});

void test('archived before its work has a line: nothing is posted and the work ends', async () => {
  const topic = 'running-' + suffix;
  const taskId = await ask(topic, true);
  assert.equal((await task(taskId)).status_message_id, null);
  await archive(open, true);
  try {
    await claim(taskId);
    await taken(await complete(taskId));
    const ended = await task(taskId);
    assert.deepEqual([ended.status, ended.result_message_id], ['succeeded', null]);
    assert.deepEqual(await agentLines(topic), []);
    assert.equal(await archivedSteps(taskId), 1);
  } finally {
    await archive(open, false);
  }
});

void test('archived at the moment its work completes: the work ends, nothing is posted and no message is recorded', async () => {
  const topic = 'completing-' + suffix;
  const taskId = await ask(topic, true);
  await claim(taskId);
  try {
    await taken(await archivedDuring(open, () => complete(taskId)));
    const ended = await task(taskId);
    assert.deepEqual([ended.status, ended.result_message_id], ['succeeded', null]);
    assert.deepEqual(await agentLines(topic), []);
    assert.equal(await archivedSteps(taskId), 1);
  } finally {
    await archive(open, false);
  }
});

void test('once the channel is open again, work gets its line and its result there', async () => {
  await archive(open, true);
  await archive(open, false);
  const topic = 'reopened-' + suffix;
  const taskId = await ask(topic, false);
  await beat();
  await claim(taskId);
  await taken(await complete(taskId));
  const lines = await agentLines(topic);
  assert.equal(lines.length, 1, 'the work has one line');
  const line = lines.at(0);
  assert.ok(line);
  assert.notEqual(line.body, 'carol 交辦的工作等待中。');
  assert.equal(await details(line.id), 1, 'the line has the result');
  assert.equal(await archivedSteps(taskId), 0);
});

void test('archived while its work runs out of quota: the work waits, neither its line nor the notice is posted', async () => {
  const topic = 'quota-' + suffix;
  const taskId = await ask(topic, true);
  await claim(taskId);
  await archive(open, true);
  try {
    await taken(await complete(taskId, { ...completed, status: 'waiting_quota', text: '額度用完', summary: '' }));
    const waiting = await task(taskId);
    assert.deepEqual([waiting.status, waiting.status_message_id], ['waiting_quota', null]);
    assert.deepEqual(await agentLines(topic), []);
    assert.equal(await archivedSteps(taskId), 1);
    const told = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
      and owner_id = ${people.carol} and task_id = ${taskId} and body = '本機 AI 額度用完，工作等待額度。'`.execute(admin)).rows;
    assert.equal(told.length, 1, 'the asker still hears it from the 幕僚');
  } finally {
    await archive(open, false);
  }
  await offline();
});
