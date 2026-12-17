import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentApiPaths, agentLimitsMe, agentPauseList } from '@brain-ripple/contracts/a2a';
import {
  a2aAgentDailyLimit, a2aOwnerDailyLimit, a2aOwnerHourlyLimit, a2aThreadRoundTrips,
} from '@brain-ripple/contracts/policy';
import { agentPaused, countAgentMessage } from '../src/agent-limits.ts';
import { createApp } from '../src/app.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const model = JSON.stringify({ engine: 'claude', model: '' });
const scope = JSON.stringify({ space_ids: [], channel_ids: [], tools: [] });
const capability = JSON.stringify({ summary: 'Limits', skills: [], examples: [] });
const people = ['a', 'b', 'c'] as const;
type Person = typeof people[number];

// Windows written as the 119 count lock writes them, spelled out here (not imported from src/limits.ts) so a change
// of the server's day can be caught: the Asia/Taipei midnight for a day, the whole hour for an hour.
const taipeiMidnight = sql`(date_trunc('day', now() at time zone 'Asia/Taipei') at time zone 'Asia/Taipei')`;
const thisHour = sql`(date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC')`;

/**
 * One company: A core (admin), B inner, C outer. Agents: A's personal and team (home ab), B's two personal, C's
 * personal. Channels: ab (private, A owner + B), abc (private, A owner + B + C), bonly (private, B owner).
 */
async function fixture() {
  const s = randomUUID().slice(0, 8);
  const tenantId = 'tnt_wo55e_' + s;
  const ids = Object.fromEntries(people.map((p) => [p, `usr_wo55e_${p}_${s}`])) as Record<Person, string>;
  const agents = {
    a: 'agt_wo55e_a_' + s, team: 'agt_wo55e_t_' + s, b: 'agt_wo55e_b_' + s, b2: 'agt_wo55e_b2_' + s, c: 'agt_wo55e_c_' + s,
  };
  const ch = { ab: 'chn_wo55e_ab_' + s, abc: 'chn_wo55e_abc_' + s, bonly: 'chn_wo55e_b_' + s };
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Limits fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Limits fixture', ${tenantId}, now())`
      .execute(tx);
    for (const p of people) {
      await tx.insertInto('user').values({ id: ids[p], name: ids[p], email: ids[p] + '@example.test', emailVerified: true })
        .execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: ids[p], role: p === 'a' ? 'admin' : 'member', createdAt: new Date(),
      }).execute();
    }
    await sql`update member_tiers set tier = 'inner' where tenant_id = ${tenantId} and user_id = ${ids.b}`.execute(tx);
    await sql`update member_tiers set tier = 'outer' where tenant_id = ${tenantId} and user_id = ${ids.c}`.execute(tx);
    const channel = async (id: string, owner: string, members: string[]) => {
      await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
        values (${id}, ${tenantId}, ${id}, 'private', ${owner}, 'internal')`.execute(tx);
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenantId}, ${id}, ${owner}, 'owner')`.execute(tx);
      for (const m of members) {
        await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
          values (${tenantId}, ${id}, ${m}, 'member')`.execute(tx);
      }
    };
    await channel(ch.ab, ids.a, [ids.b]);
    await channel(ch.abc, ids.a, [ids.b, ids.c]);
    await channel(ch.bonly, ids.b, []);
    const agent = async (id: string, kind: string, owner: string, home: string | null) => {
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
          home_channel_id)
        values (${id}, ${tenantId}, ${kind}, ${id}, ${owner}, 'test', 'bridge', ${model}, ${scope}, ${capability},
          ${home})`.execute(tx);
    };
    await agent(agents.a, 'personal', ids.a, null);
    await agent(agents.team, 'team', ids.a, ch.ab);
    await agent(agents.b, 'personal', ids.b, null);
    await agent(agents.b2, 'personal', ids.b, null);
    await agent(agents.c, 'personal', ids.c, null);
  });
  const session = (who: Person) => ({ tenantId, userId: ids[who] });
  const as = <T>(who: Person, operation: (tx: DbTransaction) => Promise<T>) => withSession(db, session(who), operation);

  /** A task of `who` on one of their Agents, written by the admin role (finished unless a status is given). */
  async function task(who: Person, agentId: string, extra: { origin?: string; asker?: string; message?: string;
    status?: string } = {}) {
    const id = 'tsk_wo55e_' + randomUUID();
    const handoffId = 'hnd_wo55e_' + randomUUID();
    const status = extra.status ?? 'succeeded';
    const a2a = extra.origin === 'a2a';
    // The body has the hop and context a stop reads (statusChannelOf): a hop-1 task with no channel entry has no line.
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${handoffId}, ${tenantId}, ${ids[who]}, ${agentId}, 1, ${JSON.stringify({ hop: 1, context: {} })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id, origin, finished_at, a2a_asker_id, a2a_message_id, a2a_data_ceiling)
      values (${id}, ${tenantId}, ${handoffId}, ${agentId}, ${ids[who]}, ${status}, 'bridge', 'public',
        ${'req_' + randomUUID()}, ${extra.origin ?? 'person'}, ${status === 'succeeded' ? sql`now()` : null},
        ${extra.asker ?? null}, ${extra.message ?? null}, ${a2a ? 'internal' : null})`.execute(admin);
    return id;
  }

  let seq = 0;
  /** An Agent's channel message that asks for a reply (or not), written by the admin role (the definer will). */
  async function agentAsk(channelId: string, author: Person, agentId: string, taskId: string, topic = 'general',
    on: typeof admin | DbTransaction = admin, asks = true) {
    const id = 'msg_wo55e_' + randomUUID();
    seq += 1;
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id,
        task_id, expects_reply, depth)
      values (${id}, ${tenantId}, ${channelId}, ${seq}, ${topic}, 'Agent 問：假資料', ${ids[author]}, 'agent_message',
        ${agentId}, ${ids[author]}, ${taskId}, ${asks}, 1)`.execute(on);
    return id;
  }
  /** A person's message; kind 'agent_summary' is a 幕僚 summary posted under that person (not a person speaking). */
  async function personSays(channelId: string, author: Person, topic = 'general', kind: 'user' | 'agent_summary' = 'user') {
    seq += 1;
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
      values (${'msg_wo55e_' + randomUUID()}, ${tenantId}, ${channelId}, ${seq}, ${topic}, '真人說：假資料', ${ids[author]},
        ${kind})`.execute(admin);
  }
  /** A usage counter as the count lock leaves it; `daysAgo` / `hoursAgo` move the window back. */
  async function seed(kind: string, subject: string, window: 'day' | 'hour', owner: string, n: number,
    back: { days?: number; hours?: number } = {}) {
    const start = window === 'day' ? taipeiMidnight : thisHour;
    await sql`insert into agent_usage_counters (tenant_id, subject_kind, subject_id, window_kind, window_start, owner_id, count)
      values (${tenantId}, ${kind}, ${subject}, ${window},
        ${start} - make_interval(days => ${back.days ?? 0}, hours => ${back.hours ?? 0}), ${owner}, ${n})`.execute(admin);
  }
  async function counter(kind: string, subject: string, window: 'day' | 'hour') {
    const row = (await sql<{ count: number }>`select count from agent_usage_counters where tenant_id = ${tenantId}
      and subject_kind = ${kind} and subject_id = ${subject} and window_kind = ${window}
      and window_start = case ${window} when 'day' then ${taipeiMidnight} else ${thisHour} end`.execute(admin)).rows.at(0);
    return row?.count ?? 0;
  }
  async function audits(action: string) {
    return (await sql<{ actor_id: string; object_id: string; metadata: unknown }>`select actor_id, object_id, metadata
      from audit_records where tenant_id = ${tenantId} and action = ${action} order by seq`.execute(admin)).rows;
  }
  const resolve = (request: Request) => {
    const who = request.headers.get('cookie') as Person | null;
    return Promise.resolve(who && ids[who] ? session(who) : null);
  };
  const app = createApp(db, resolve, audit);
  async function call(who: Person, method: string, path: string, body?: object) {
    const response = await app.request(path, {
      method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as unknown };
  }
  /** countAgentMessage as `who`, in its own transaction (committed, refusal or not). */
  const count = (who: Person, input: { taskId: string; channelId: string; topic?: string; targets?: string[];
    asks?: boolean }) => as(who, (tx) => countAgentMessage(tx, session(who), audit, {
    taskId: input.taskId, channelId: input.channelId, topic: input.topic ?? 'general', targetAgentIds: input.targets ?? [],
    asks: input.asks ?? true,
  }));
  return { tenantId, ids, agents, ch, as, session, task, agentAsk, personSays, seed, counter, audits, call, count };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Waits (a condition, not a fixed time: up to 5 s) until a statement containing `text` waits on a lock. */
async function lockWaitOf(text: string) {
  for (let i = 0; i < 250; i++) {
    const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity where datname = current_database()
      and wait_event_type = 'Lock' and query like ${'%' + text + '%'}`.execute(admin)).rows.at(0)?.n;
    if (Number(waiting) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const ok = { ok: true };
const refused = (error_kind: string) => ({ ok: false, error_kind });

// ---- the counts ----------------------------------------------------------------------------------------------------

void test('the 16th message of one Agent in a day is refused (daily_limit), audited with ids ' +
  'only, and counts nothing', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - 1);
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab, topic: 'one' }), ok);
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab, topic: 'two' }), refused('daily_limit'));
  // The refusal committed its audit record and rolled its counts back: nothing moved.
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
  assert.equal(await f.counter('owner', f.ids.a, 'day'), 1);
  assert.equal(await f.counter('owner', f.ids.a, 'hour'), 1);
  assert.deepEqual(await f.audits('agent_message.refused'), [{ actor_id: f.ids.a, object_id: taskA,
    metadata: { channel_id: f.ch.ab, agent_id: f.agents.a, error_kind: 'daily_limit' } }]);
  // Someone else's task is not counted at all.
  await assert.rejects(f.count('b', { taskId: taskA, channelId: f.ch.ab }), { code: 'NOT_FOUND' });
});

void test('a person\'s 31st Agent message of the day is refused, whichever of their Agents speaks',
  async () => {
    const f = await fixture();
    const taskB = await f.task('b', f.agents.b);
    const taskB2 = await f.task('b', f.agents.b2);
    await f.seed('owner', f.ids.b, 'day', f.ids.b, a2aOwnerDailyLimit - 1);
    assert.deepEqual(await f.count('b', { taskId: taskB, channelId: f.ch.ab }), ok);
    assert.deepEqual(await f.count('b', { taskId: taskB2, channelId: f.ch.abc }), refused('daily_limit'));
    assert.equal(await f.counter('owner', f.ids.b, 'day'), a2aOwnerDailyLimit);
    assert.equal(await f.counter('agent', f.agents.b2, 'day'), 0);
  });

void test('the 11th Agent message in an hour is refused (hourly_limit)', async () => {
  const f = await fixture();
  const taskC = await f.task('c', f.agents.c);
  for (let i = 0; i < a2aOwnerHourlyLimit; i++) {
    assert.deepEqual(await f.count('c', { taskId: taskC, channelId: f.ch.abc, topic: `t${String(i)}` }), ok);
  }
  assert.deepEqual(await f.count('c', { taskId: taskC, channelId: f.ch.abc, topic: 'last' }), refused('hourly_limit'));
  assert.equal(await f.counter('owner', f.ids.c, 'hour'), a2aOwnerHourlyLimit);
  assert.deepEqual((await f.audits('agent_message.refused')).map((row) => row.metadata),
    [{ channel_id: f.ch.abc, agent_id: f.agents.c, error_kind: 'hourly_limit' }]);
});

void test('the 4th round trip in one thread without a person is refused (thread_limit)',
  async () => {
    const f = await fixture();
    const taskA = await f.task('a', f.agents.a);
    const taskB = await f.task('b', f.agents.b);
    await f.personSays(f.ch.ab, 'a');
    for (let i = 0; i < a2aThreadRoundTrips; i++) {
      assert.deepEqual(await f.count(i % 2 ? 'b' : 'a', { taskId: i % 2 ? taskB : taskA, channelId: f.ch.ab }), ok);
      await f.agentAsk(f.ch.ab, i % 2 ? 'b' : 'a', i % 2 ? f.agents.b : f.agents.a, i % 2 ? taskB : taskA);
    }
    assert.deepEqual(await f.count('b', { taskId: taskB, channelId: f.ch.ab }), refused('thread_limit'));
    assert.equal(await f.counter('agent', f.agents.b, 'day'), 1, 'the refused ask counted nothing');
    assert.deepEqual((await f.audits('agent_message.refused')).map((row) => row.metadata),
      [{ channel_id: f.ch.ab, agent_id: f.agents.b, error_kind: 'thread_limit' }]);
    // The last round trip can still be answered (a reply that asks nothing), and another thread is not this one.
    assert.deepEqual(await f.count('b', { taskId: taskB, channelId: f.ch.ab, asks: false }), ok);
    assert.deepEqual(await f.count('b', { taskId: taskB, channelId: f.ch.ab, topic: 'other' }), ok);
  });

void test('a person speaking in the thread resets its round trips; only that thread', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  for (let i = 0; i < a2aThreadRoundTrips; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  for (let i = 0; i < a2aThreadRoundTrips; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA, 'quiet');
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab }), refused('thread_limit'));
  // B speaks in another thread: this one is still at its limit.
  await f.personSays(f.ch.ab, 'b', 'quiet-not');
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab }), refused('thread_limit'));
  await f.personSays(f.ch.ab, 'b');
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab }), ok, 'counted again after a person');
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab, topic: 'quiet' }), refused('thread_limit'));
});

void test('only a person resets the round trips: a summary resets nothing, and an Agent message that asks nothing ' +
  'is no round trip', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  for (let i = 0; i < a2aThreadRoundTrips - 1; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  await f.personSays(f.ch.ab, 'b', 'general', 'agent_summary');
  await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA, 'general', admin, false);
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab }), ok, 'one round trip left');
  await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  await f.personSays(f.ch.ab, 'b', 'general', 'agent_summary');
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab }), refused('thread_limit'),
    'a summary after the limit does not reset it');
});

void test('someone else\'s task is NOT_FOUND by the count\'s own check, not only because task_read hides it', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  // The thread is at its limit: without the task check B's ask would be refused (thread_limit), audited on A's task.
  for (let i = 0; i < a2aThreadRoundTrips; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  // Widen task_read inside one admin transaction that is always rolled back, so no other test sees the wider policy.
  const rollback = new Error('rolled back');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await sql`alter policy task_read on agent_tasks using (tenant_id = br_tenant())`.execute(tx);
    await sql`set local role brain_ripple_app`.execute(tx);
    await sql`select set_config('app.tenant_id', ${f.tenantId}, true), set_config('app.user_id', ${f.ids.b}, true)`
      .execute(tx);
    assert.equal((await sql`select id from agent_tasks where tenant_id = ${f.tenantId} and id = ${taskA}`.execute(tx))
      .rows.length, 1, 'control: with task_read widened B sees A\'s task');
    await assert.rejects(countAgentMessage(tx, f.session('b'), audit, {
      taskId: taskA, channelId: f.ch.ab, topic: 'general', targetAgentIds: [], asks: true,
    }), { code: 'NOT_FOUND' });
    throw rollback;
  }), (error) => error === rollback);
  assert.deepEqual(await f.audits('agent_message.refused'), []);
});

void test('going round the thread limit through other threads still ends at the daily limit', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  const taskB = await f.task('b', f.agents.b);
  // The last few of the day (under the hourly limit), spread over threads so none reaches its round trips.
  const left = a2aThreadRoundTrips + 1;
  await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - left);
  const results: unknown[] = [];
  for (let i = 0; i <= left; i++) {
    const topic = `thread-${String(Math.floor(i / a2aThreadRoundTrips))}`;
    const result = await f.count('a', { taskId: taskA, channelId: f.ch.ab, topic });
    results.push(result);
    if (result.ok) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA, topic);
    // B's Agent answers in each thread: answers ask nothing and are counted for B.
    assert.deepEqual(await f.count('b', { taskId: taskB, channelId: f.ch.ab, topic, asks: false }), ok);
  }
  assert.deepEqual(results, [...Array<unknown>(left).fill(ok), refused('daily_limit')]);
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
});

void test('two messages racing for the last one of the day: exactly one passes (the count lock)', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - 1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let counted!: () => void;
  const firstCounted = new Promise<void>((resolve) => { counted = resolve; });
  // Two channels, so only the counter rows are shared.
  const first = f.as('a', async (tx) => {
    const result = await countAgentMessage(tx, f.session('a'), audit,
      { taskId: taskA, channelId: f.ch.ab, topic: 'general', targetAgentIds: [], asks: true });
    counted();
    await gate;
    return result;
  });
  await firstCounted;
  const second = f.count('a', { taskId: taskA, channelId: f.ch.abc });
  await lockWaitOf('br_count_agent_usage');
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results, [ok, refused('daily_limit')]);
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
});

void test('two asks racing for the last round trip of a thread: exactly one passes (the channel lock)', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  const taskB = await f.task('b', f.agents.b);
  for (let i = 0; i < a2aThreadRoundTrips - 1; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let asked!: () => void;
  const firstAsked = new Promise<void>((resolve) => { asked = resolve; });
  // As the dispatch will: count, then write the message, in one transaction (here the admin connection writes
  // it, with the session's settings; the API role cannot write an Agent message). Different Agents and owners, so
  // only the channel is shared.
  const first = withSession(admin, f.session('a'), async (tx) => {
    const result = await countAgentMessage(tx, f.session('a'), audit,
      { taskId: taskA, channelId: f.ch.ab, topic: 'general', targetAgentIds: [], asks: true });
    if (result.ok) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA, 'general', tx);
    asked();
    await gate;
    return result;
  });
  await firstAsked;
  const second = withSession(admin, f.session('b'), async (tx) => {
    const result = await countAgentMessage(tx, f.session('b'), audit,
      { taskId: taskB, channelId: f.ch.ab, topic: 'general', targetAgentIds: [], asks: true });
    if (result.ok) await f.agentAsk(f.ch.ab, 'b', f.agents.b, taskB, 'general', tx);
    return result;
  });
  await lockWaitOf('for no key update');
  release();
  assert.deepEqual(await Promise.all([first, second]), [ok, refused('thread_limit')]);
});

void test('the API bypassed: the count lock refuses on its own, and the API role cannot post an Agent message', async () => {
  // The database guards are the (rls-agent-messages.integration.ts: the count lock refuses the 16th, 31st and
  // 11th; message_post_not_agent). Here only that they still hold without countAgentMessage in front.
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit);
  await assert.rejects(f.as('a', (tx) => sql`select br_count_agent_usage(${taskA}, '{}'::text[])`.execute(tx)),
    (error: { code?: string; detail?: string }) => error.code === '54000' && error.detail === 'daily_limit');
  await assert.rejects(f.as('a', (tx) => sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id,
      kind, agent_id, agent_owner_id, task_id, expects_reply, depth)
    values (${'msg_wo55e_' + randomUUID()}, ${f.tenantId}, ${f.ch.ab}, 9001, 'general', '冒充 Agent', ${f.ids.a},
      'agent_message', ${f.agents.a}, ${f.ids.a}, ${taskA}, true, 1)`.execute(tx)), { code: '42501' });
});

// ---- GET /api/agent-limits/me --------------------------------------------------------------------------------------

const me = async (f: Fixture, who: Person) => {
  const response = await f.call(who, 'GET', agentApiPaths.agentLimitsMe);
  assert.equal(response.status, 200);
  const limits = agentLimitsMe.parse(response.body);
  // In id order whatever the database collation.
  return { ...limits, agents: [...limits.agents].sort(byId) };
};
const byId = (x: { agent_id: string }, y: { agent_id: string }) => (x.agent_id < y.agent_id ? -1 : 1);

void test('/me: the caller\'s own Agents and numbers only, today in Asia/Taipei', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  // A asks B's Agent: A's pair counter is A's; B's Agents have nothing of it.
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab, targets: [f.agents.b] }), ok);
  await f.seed('agent', f.agents.team, 'day', f.ids.a, 4);
  await f.seed('agent', f.agents.b, 'day', f.ids.b, 7);
  await f.seed('agent', f.agents.b, 'day', f.ids.b, 15, { days: 1 });
  await f.seed('owner', f.ids.b, 'day', f.ids.b, 9);
  await f.seed('owner', f.ids.b, 'hour', f.ids.b, 2);
  await f.seed('owner', f.ids.b, 'hour', f.ids.b, 6, { hours: 1 });
  const limit = a2aAgentDailyLimit;
  assert.deepEqual(await me(f, 'b'), {
    agents: [{ agent_id: f.agents.b, today: 7, limit }, { agent_id: f.agents.b2, today: 0, limit }].sort(byId),
    mine: { today: 9, hour: 2 }, streak_days: 1, reminder: false, my_pauses: [],
  });
  // A, the admin, still sees only A's: the team Agent A owns, not B's.
  assert.deepEqual(await me(f, 'a'), {
    agents: [{ agent_id: f.agents.a, today: 1, limit }, { agent_id: f.agents.team, today: 4, limit }].sort(byId),
    mine: { today: 1, hour: 1 }, streak_days: 0, reminder: false, my_pauses: [],
    company: { streak_days: 0, reminder: false },
  });
  assert.deepEqual(await me(f, 'c'), { agents: [{ agent_id: f.agents.c, today: 0, limit }], mine: { today: 0, hour: 0 },
    streak_days: 0, reminder: false, my_pauses: [] });
  // Read only: GET writes nothing.
  assert.equal((await f.audits('agent_message.refused')).length, 0);
});

void test('/me: 3 Asia/Taipei days in a row at a limit show the reminder; the limits do not move', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  for (const days of [0, 1, 2]) await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit, { days });
  // B: 2 days, then a gap, then 2 more (not 3 in a row).
  for (const days of [0, 1, 3, 4]) await f.seed('owner', f.ids.b, 'day', f.ids.b, a2aOwnerDailyLimit, { days });
  // C: under the limit every day; 3 days at it ending yesterday (today has not reached one yet) still count.
  for (const days of [1, 2, 3]) await f.seed('owner', f.ids.c, 'hour', f.ids.c, a2aOwnerHourlyLimit, { days });
  await f.seed('owner', f.ids.c, 'hour', f.ids.c, a2aOwnerHourlyLimit - 1);
  const a = await me(f, 'a');
  assert.equal(a.streak_days, 3);
  assert.equal(a.reminder, true);
  assert.deepEqual(a.agents.map((row) => row.limit), [a2aAgentDailyLimit, a2aAgentDailyLimit]);
  assert.deepEqual(await f.count('a', { taskId: taskA, channelId: f.ch.ab }), refused('daily_limit'),
    'the 16th is still refused after 3 days at the limit');
  const b = await me(f, 'b');
  assert.deepEqual([b.streak_days, b.reminder], [2, false]);
  const c = await me(f, 'c');
  assert.deepEqual([c.streak_days, c.reminder], [3, true]);
});

void test('/me: 3 days in a row at a limit of the company pool remind core only, not as anyone\'s own',
  async () => {
    const f = await fixture();
    for (const days of [0, 1, 2]) await f.seed('owner', '@company', 'day', '@company', a2aOwnerDailyLimit, { days });
    const a = await me(f, 'a');
    assert.deepEqual([a.streak_days, a.reminder, a.company], [0, false, { streak_days: 3, reminder: true }]);
    for (const who of ['b', 'c'] as const) assert.equal((await me(f, who)).company, undefined, who);
  });

void test('/me: the day turns at Asia/Taipei midnight, not UTC midnight', async () => {
  const f = await fixture();
  // B reached the hourly limit at Taipei 00:00 today, 23:00 yesterday and 00:00 two days ago: in Taipei days today,
  // yesterday and the day before, 3 in a row. In UTC days (16:00 and 15:00 of one day, 16:00 two days before) not.
  const back = await hoursSinceTaipeiMidnight();
  for (const hours of [back, back + 1, back + 48]) {
    await f.seed('owner', f.ids.b, 'hour', f.ids.b, a2aOwnerHourlyLimit, { hours });
  }
  const b = await me(f, 'b');
  assert.deepEqual([b.streak_days, b.reminder], [3, true]);
  // Today's count is the window that starts at Taipei midnight; yesterday's full one is yesterday's.
  await f.seed('agent', f.agents.c, 'day', f.ids.c, 5);
  await f.seed('agent', f.agents.c, 'day', f.ids.c, a2aAgentDailyLimit, { days: 1 });
  assert.deepEqual((await me(f, 'c')).agents, [{ agent_id: f.agents.c, today: 5, limit: a2aAgentDailyLimit }]);
});

/** Whole hours from Taipei midnight today to this hour (the seed of an hour window counts back from this hour). */
async function hoursSinceTaipeiMidnight() {
  const row = (await sql<{ h: number }>`select extract(epoch from (${thisHour} - ${taipeiMidnight}))::int / 3600 as h`
    .execute(admin)).rows.at(0);
  return row?.h ?? 0;
}

// ---- pauses --------------------------------------------------------------------------------------------------------

const pausesOf = async (f: Fixture) => (await sql<{ scope: string; agent_id: string | null; owner_id: string | null;
  channel_id: string | null; paused_by: string }>`select scope, agent_id, owner_id, channel_id, paused_by
  from agent_auto_pauses where tenant_id = ${f.tenantId} order by paused_at, id`.execute(admin)).rows;
const paused = (f: Fixture, agentId: string, channelId: string | null = null) =>
  f.as('a', (tx) => agentPaused(tx, agentId, channelId));
const created = (response: { status: number; body: unknown }) => {
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return (response.body as { id: string }).id;
};

void test('owner pause: one\'s own Agents (all, or one); not another person\'s; lifted by the owner only', async () => {
  const f = await fixture();
  const post = (who: Person, body: object) => f.call(who, 'POST', agentApiPaths.agentPauses, body);
  // Another person's personal Agent cannot be seen (404); a team Agent can, and is not one's own (403).
  assert.equal((await post('b', { scope: 'owner', agent_id: f.agents.a })).status, 404);
  assert.equal((await post('b', { scope: 'owner', agent_id: f.agents.team })).status, 403);
  assert.equal((await post('b', { scope: 'owner', agent_id: 'agt_wo55e_nobody' })).status, 404);
  assert.equal((await post('b', { scope: 'owner', channel_id: f.ch.ab })).status, 400);
  assert.deepEqual(await pausesOf(f), []);

  const one = created(await post('b', { scope: 'owner', agent_id: f.agents.b }));
  assert.deepEqual([await paused(f, f.agents.b), await paused(f, f.agents.b2)], [true, false]);
  const all = created(await post('b', { scope: 'owner' }));
  assert.deepEqual([await paused(f, f.agents.b2), await paused(f, f.agents.c), await paused(f, f.agents.a)],
    [true, false, false]);
  // The same pause again is the same pause.
  assert.deepEqual(await post('b', { scope: 'owner' }), { status: 200, body: { id: all } });
  assert.deepEqual(await pausesOf(f), [
    { scope: 'owner', agent_id: f.agents.b, owner_id: f.ids.b, channel_id: null, paused_by: f.ids.b },
    { scope: 'owner', agent_id: null, owner_id: f.ids.b, channel_id: null, paused_by: f.ids.b },
  ]);
  // C cannot see it (404); A, core, can see it but it is B's to lift (403).
  assert.equal((await f.call('c', 'DELETE', agentApiPaths.agentPause(all))).status, 404);
  assert.equal((await f.call('a', 'DELETE', agentApiPaths.agentPause(all))).status, 403);
  assert.equal((await f.call('b', 'DELETE', agentApiPaths.agentPause(all))).status, 204);
  assert.equal((await f.call('b', 'DELETE', agentApiPaths.agentPause(all))).status, 404);
  assert.deepEqual([await paused(f, f.agents.b), await paused(f, f.agents.b2)], [true, false]);
  assert.deepEqual((await f.audits('agent.paused')).map((row) => [row.object_id, row.metadata]), [
    [one, { pause_scope: 'owner', agent_id: f.agents.b }], [all, { pause_scope: 'owner' }],
  ]);
  assert.deepEqual((await f.audits('agent.unpaused')).map((row) => [row.actor_id, row.object_id]), [[f.ids.b, all]]);
});

void test('/me my_pauses: the caller\'s own owner pauses only, still there on the next read, lifted by their id',
  async () => {
    const f = await fixture();
    const post = (who: Person, body: object) => f.call(who, 'POST', agentApiPaths.agentPauses, body);
    const one = created(await post('b', { scope: 'owner', agent_id: f.agents.b }));
    const all = created(await post('b', { scope: 'owner' }));
    const mineOfA = created(await post('a', { scope: 'owner', agent_id: f.agents.a }));
    // Pauses of another kind that A made or that hold B's Agents: never in anyone's my_pauses.
    created(await post('a', { scope: 'channel', channel_id: f.ch.ab }));
    created(await post('a', { scope: 'channel', channel_id: f.ch.ab, agent_id: f.agents.b }));
    created(await post('a', { scope: 'tenant' }));
    const shown = async (who: Person) => ((await me(f, who)).my_pauses ?? []).map((row) => [row.id, row.agent_id]);
    assert.deepEqual(await shown('b'), [[one, f.agents.b], [all, null]]);
    assert.deepEqual(await shown('a'), [[mineOfA, f.agents.a]], 'core and the channel owner: still only their own');
    assert.deepEqual(await shown('c'), []);
    assert.deepEqual(await shown('b'), [[one, f.agents.b], [all, null]], 'the same after a reload');
    const at = (await me(f, 'b')).my_pauses?.at(0)?.paused_at ?? '';
    assert.ok(Math.abs(Date.now() - Date.parse(at)) < 10 * 60_000, at);
    // The ids are enough to resume.
    for (const [id] of await shown('b')) {
      assert.equal((await f.call('b', 'DELETE', agentApiPaths.agentPause(String(id)))).status, 204);
    }
    assert.deepEqual(await shown('b'), []);
    assert.deepEqual(await shown('a'), [[mineOfA, f.agents.a]]);
  });

void test('channel pause: the channel owner only, in that channel only; the Agent\'s owner cannot lift it', async () => {
  const f = await fixture();
  const post = (who: Person, body: object) => f.call(who, 'POST', agentApiPaths.agentPauses, body);
  // B is a member of ab, not its owner (403); C is not in ab at all (404).
  assert.equal((await post('b', { scope: 'channel', channel_id: f.ch.ab })).status, 403);
  assert.equal((await post('c', { scope: 'channel', channel_id: f.ch.ab })).status, 404);
  assert.equal((await post('a', { scope: 'channel', channel_id: 'chn_wo55e_nowhere' })).status, 404);
  assert.equal((await post('a', { scope: 'channel' })).status, 400);
  assert.deepEqual(await pausesOf(f), []);

  const whole = created(await post('a', { scope: 'channel', channel_id: f.ch.ab }));
  assert.deepEqual([await paused(f, f.agents.c, f.ch.ab), await paused(f, f.agents.c, f.ch.abc),
    await paused(f, f.agents.c)], [true, false, false]);
  const justB = created(await post('a', { scope: 'channel', channel_id: f.ch.abc, agent_id: f.agents.b }));
  assert.deepEqual([await paused(f, f.agents.b, f.ch.abc), await paused(f, f.agents.c, f.ch.abc)], [true, false]);
  // The channel owner lists one channel's pauses, oldest first; a member 403, an outsider 404.
  const list = (who: Person, channelId: string) => f.call(who, 'GET', `${agentApiPaths.agentPauses}?channel_id=${channelId}`);
  const listed = async (channelId: string) => {
    const response = await list('a', channelId);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = agentPauseList.parse(response.body);
    for (const p of body.pauses) assert.ok(!Number.isNaN(Date.parse(p.paused_at)));
    return body.pauses.map(({ id, scope, agent_id, channel_id, paused_by }) => ({ id, scope, agent_id, channel_id, paused_by }));
  };
  assert.deepEqual(await listed(f.ch.ab), [
    { id: whole, scope: 'channel', agent_id: null, channel_id: f.ch.ab, paused_by: f.ids.a }]);
  assert.deepEqual(await listed(f.ch.abc), [
    { id: justB, scope: 'channel', agent_id: f.agents.b, channel_id: f.ch.abc, paused_by: f.ids.a }]);
  assert.equal((await list('b', f.ch.abc)).status, 403);
  assert.equal((await list('c', f.ch.ab)).status, 404);
  assert.equal((await f.call('a', 'GET', agentApiPaths.agentPauses)).status, 400);
  // B owns the paused Agent and reads the pause, but only the channel owner lifts it.
  assert.equal((await f.call('b', 'DELETE', agentApiPaths.agentPause(justB))).status, 403);
  assert.equal((await f.call('b', 'DELETE', agentApiPaths.agentPause(whole))).status, 404);
  assert.equal((await f.call('a', 'DELETE', agentApiPaths.agentPause(justB))).status, 204);
  assert.equal(await paused(f, f.agents.b, f.ch.abc), false);
  assert.deepEqual(await listed(f.ch.abc), []);
  // B owns bonly and pauses there.
  created(await post('b', { scope: 'channel', channel_id: f.ch.bonly }));
  assert.equal(await paused(f, f.agents.a, f.ch.bonly), true);
});

void test('a unit\'s channel: core sees its row (081) but is not in it, so pauses and counts answer NOT_FOUND', async () => {
  const f = await fixture();
  const unit = 'unt_wo55e_' + f.tenantId.slice(-8);
  const channelId = 'chn_wo55e_unit_' + f.tenantId.slice(-8);
  // A (core) opens a department led by B, as org-unit-routes.ts writes it; A is in neither the unit nor its channel.
  await f.as('a', async (tx) => {
    await sql`insert into org_units (id, tenant_id, kind, name, created_by)
      values (${unit}, ${f.tenantId}, 'department', 'Limits unit', ${f.ids.a})`.execute(tx);
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${f.tenantId}, ${unit}, 'user', ${f.ids.b}, 'lead', ${f.ids.a})`.execute(tx);
    await sql`insert into channels (id, tenant_id, name, visibility, created_by, unit_id, data_level)
      values (${channelId}, ${f.tenantId}, 'Limits unit', 'private', ${f.ids.a}, ${unit}, 'internal')`.execute(tx);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${f.tenantId}, ${channelId}, ${f.ids.b}, 'owner')`.execute(tx);
    assert.equal((await sql`select id from channels where id = ${channelId}`.execute(tx)).rows.length, 1);
  });
  const body = { scope: 'channel', channel_id: channelId };
  assert.equal((await f.call('a', 'POST', agentApiPaths.agentPauses, body)).status, 404);
  assert.equal((await f.call('a', 'GET', `${agentApiPaths.agentPauses}?channel_id=${channelId}`)).status, 404);
  const task = await f.task('a', f.agents.a);
  await assert.rejects(f.count('a', { taskId: task, channelId }), { code: 'NOT_FOUND' });
  // B, its lead, owns the channel.
  created(await f.call('b', 'POST', agentApiPaths.agentPauses, body));
});

void test('tenant pause: core only; holds every Agent everywhere; lifted by core only', async () => {
  const f = await fixture();
  const post = (who: Person, body: object) => f.call(who, 'POST', agentApiPaths.agentPauses, body);
  assert.equal((await post('b', { scope: 'tenant' })).status, 403);
  assert.equal((await post('c', { scope: 'tenant', agent_id: f.agents.c })).status, 403);
  assert.deepEqual(await pausesOf(f), []);
  const company = created(await post('a', { scope: 'tenant' }));
  for (const agentId of [f.agents.a, f.agents.b, f.agents.c]) assert.equal(await paused(f, agentId, f.ch.abc), true);
  const onlyC = created(await post('a', { scope: 'tenant', agent_id: f.agents.c }));
  assert.equal((await post('a', { scope: 'tenant', agent_id: 'agt_wo55e_nobody' })).status, 404);
  // C reads the pause of their Agent and may not lift it; B cannot see the company one.
  assert.equal((await f.call('c', 'DELETE', agentApiPaths.agentPause(onlyC))).status, 403);
  assert.equal((await f.call('b', 'DELETE', agentApiPaths.agentPause(company))).status, 404);
  assert.equal((await f.call('a', 'DELETE', agentApiPaths.agentPause(company))).status, 204);
  assert.deepEqual([await paused(f, f.agents.b), await paused(f, f.agents.c)], [false, true]);
  assert.equal(await paused(f, 'agt_wo55e_nobody'), true, 'an Agent that cannot be found counts as paused');
});

// ---- emergency stop ------------------------------------------------------------------------------------------------

void test('/api/stop also stops a reply task (origin a2a) still waiting to run', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  const ask = await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  const reply = await f.task('b', f.agents.b, { origin: 'a2a', asker: f.ids.a, message: ask, status: 'queued' });
  // The stop sums up each asker's request through their 幕僚 (ownStaffId); every member has one outside this fixture.
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
    values (${'agt_wo55e_staff_' + randomUUID().slice(0, 8)}, ${f.tenantId}, 'staff', '幕僚（假資料）', ${f.ids.b}, 'test',
      'cloud', ${model}, ${scope}, ${capability})`.execute(admin);
  const response = await f.call('a', 'POST', agentApiPaths.stop, { scope: 'tenant' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.ok((response.body as { stopped_task_ids: string[] }).stopped_task_ids.includes(reply));
  const status = (await sql<{ status: string }>`select status from agent_tasks where tenant_id = ${f.tenantId}
    and id = ${reply}`.execute(admin)).rows.at(0)?.status;
  assert.equal(status, 'stopped');
});
