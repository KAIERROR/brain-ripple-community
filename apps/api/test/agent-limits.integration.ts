import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentApiPaths, agentLimitsMe, agentPauseList } from '@brain-ripple/contracts/a2a';
import {
  a2aAgentDailyLimit, a2aOwnerDailyLimit, a2aOwnerHourlyLimit, a2aThreadRoundTrips,
} from '@brain-ripple/contracts/policy';
import { createApp } from '../src/app.ts';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { clearOfTheHour } from './hour-edge.ts';
import { overlap } from './lock-overlap.ts';

// Each test reads the hour and day windows it sent in: never across a turn.
beforeEach(() => clearOfTheHour());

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
    await sql`update channels set agent_auto_speak = true where tenant_id = ${tenantId}`.execute(tx);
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
    status?: string; entry?: object } = {}) {
    const id = 'tsk_wo55e_' + randomUUID();
    const handoffId = 'hnd_wo55e_' + randomUUID();
    const status = extra.status ?? 'succeeded';
    const a2a = extra.origin === 'a2a';
    // The body has the hop and context a stop reads (statusChannelOf): a hop-1 task with no channel entry has no line.
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${handoffId}, ${tenantId}, ${ids[who]}, ${agentId}, 1, ${JSON.stringify({ hop: 1, context: {}, ...(extra.entry && { entry: extra.entry }) })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id, origin, finished_at, a2a_asker_id, a2a_message_id, a2a_data_ceiling)
      values (${id}, ${tenantId}, ${handoffId}, ${agentId}, ${ids[who]}, ${status}, 'bridge', 'public',
        ${'req_' + randomUUID()}, ${extra.origin ?? 'person'}, ${status === 'succeeded' ? sql`now()` : null},
        ${extra.asker ?? null}, ${extra.message ?? null}, ${a2a ? 'internal' : null})`.execute(admin);
    return id;
  }

  /** The channel's next message number, as br_post_agent_message takes it. */
  const nextSeq = async (channelId: string) => (await sql<{ last_seq: string }>`update channels set last_seq = last_seq + 1
    where tenant_id = ${tenantId} and id = ${channelId} returning last_seq`.execute(admin)).rows.at(0)?.last_seq;
  /** An Agent's channel message that asks for a reply (or not), written by the admin role. */
  async function agentAsk(channelId: string, author: Person, agentId: string, taskId: string, topic = 'general', asks = true) {
    const id = 'msg_wo55e_' + randomUUID();
    const seq = await nextSeq(channelId);
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id,
        task_id, expects_reply, depth)
      values (${id}, ${tenantId}, ${channelId}, ${seq}, ${topic}, 'Agent 問：假資料', ${ids[author]}, 'agent_message',
        ${agentId}, ${ids[author]}, ${taskId}, ${asks}, 1)`.execute(admin);
    return id;
  }
  /** A person's message; kind 'agent_summary' is a 幕僚 summary posted under that person (not a person speaking). */
  async function personSays(channelId: string, author: Person, topic = 'general', kind: 'user' | 'agent_summary' = 'user') {
    const seq = await nextSeq(channelId);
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
  /** A running channel task of `who`'s Agent in that thread: what an Agent message comes from. */
  const asking = (who: Person, agentId: string, channelId: string, topic = 'general') => task(who, agentId, { status: 'running',
    entry: { kind: 'channel', channel_id: channelId, topic, message_id: 'msg_test_entry' } });
  /**
   * The Agent message of that task, as the Bridge event posts it: 'posted', or why it was refused. `company`: the
   * company Agents the API found the asker may use.
   */
  const say = async (tx: DbTransaction, taskId: string, targets: string[] = [], expectsReply = true, company: string[] = []) =>
    (await sql<{ r: { refused?: string } }>`select br_post_agent_message(${taskId}, '問一下：假資料', ${expectsReply},
      ${sql.val(targets)}::text[], ${sql.val(company)}::text[]) as r`.execute(tx)).rows.at(0)?.r.refused ?? 'posted';
  const post = (who: Person, taskId: string, targets: string[] = [], expectsReply = true, company: string[] = []) =>
    as(who, (tx) => say(tx, taskId, targets, expectsReply, company));
  return { tenantId, ids, agents, ch, as, task, agentAsk, personSays, seed, counter, audits, call, asking, say, post };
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

// ---- the counts ----------------------------------------------------------------------------------------------------

void test('the 16th message of one Agent in a day is refused (daily_limit) and counts nothing; each message counts once', async () => {
  const f = await fixture();
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - 1);
  assert.equal(await f.post('a', taskA), 'posted');
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
  assert.equal(await f.post('a', taskA), 'daily_limit');
  // The refusal rolled its counts back: nothing moved, and the one message posted counted 1, not 2.
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
  assert.equal(await f.counter('owner', f.ids.a, 'day'), 1);
  assert.equal(await f.counter('owner', f.ids.a, 'hour'), 1);
  // Someone else's task is not counted at all.
  await assert.rejects(f.post('b', taskA), { code: '42501' });
  assert.equal(await f.counter('owner', f.ids.b, 'day'), 0);
  // A finished task of someone else is refused as not theirs, before its status is looked at.
  await assert.rejects(f.post('b', await f.task('a', f.agents.a)), { code: '42501' });
});

void test('a person\'s 31st Agent message of the day is refused, whichever of their Agents speaks',
  async () => {
    const f = await fixture();
    await f.seed('owner', f.ids.b, 'day', f.ids.b, a2aOwnerDailyLimit - 1);
    assert.equal(await f.post('b', await f.asking('b', f.agents.b, f.ch.ab)), 'posted');
    assert.equal(await f.post('b', await f.asking('b', f.agents.b2, f.ch.abc)), 'daily_limit');
    assert.equal(await f.counter('owner', f.ids.b, 'day'), a2aOwnerDailyLimit);
    assert.equal(await f.counter('agent', f.agents.b2, 'day'), 0);
  });

void test('the 11th Agent message in an hour is refused (hourly_limit)', async () => {
  const f = await fixture();
  const taskC = await f.asking('c', f.agents.c, f.ch.abc);
  for (let i = 0; i < a2aOwnerHourlyLimit; i++) assert.equal(await f.post('c', taskC), 'posted', String(i + 1));
  assert.equal(await f.post('c', taskC), 'hourly_limit');
  assert.equal(await f.counter('owner', f.ids.c, 'hour'), a2aOwnerHourlyLimit);
});

void test('the pair count of a company Agent is the company pool: its maker asking it counts too', async () => {
  const f = await fixture();
  // A made the team Agent; asking it is still a pair, A and the company, not A and A.
  assert.equal(await f.post('a', await f.asking('a', f.agents.a, f.ch.ab), [f.agents.team], true, [f.agents.team]), 'posted');
  for (const window of ['day', 'hour'] as const) {
    assert.equal(await f.counter('asker_pair', f.ids.a + '>@company', window), 1, window);
    assert.equal(await f.counter('asker_pair', f.ids.a + '>' + f.ids.a, window), 0, window);
  }
});

void test('company Agents of different makers share one pair count, apart from their makers\' own', async () => {
  const f = await fixture();
  const teamOfB = 'agt_company_b_' + randomUUID().slice(0, 8);
  await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
      home_channel_id)
    values (${teamOfB}, ${f.tenantId}, 'team', ${teamOfB}, ${f.ids.b}, 'test', 'bridge', ${model}, ${scope}, ${capability},
      ${f.ch.ab})`.execute(admin);
  const both = [f.agents.team, teamOfB];
  assert.equal(await f.post('b', await f.asking('b', f.agents.b, f.ch.ab), both, true, both), 'posted');
  for (const window of ['day', 'hour'] as const) {
    assert.equal(await f.counter('asker_pair', f.ids.b + '>@company', window), 1, window);
    assert.equal(await f.counter('asker_pair', f.ids.b + '>' + f.ids.a, window), 0, window);
  }
});

void test('the 4th round trip in one thread without a person is refused (thread_limit)',
  async () => {
    const f = await fixture();
    const taskA = await f.asking('a', f.agents.a, f.ch.ab);
    const taskB = await f.asking('b', f.agents.b, f.ch.ab);
    await f.personSays(f.ch.ab, 'a');
    for (let i = 0; i < a2aThreadRoundTrips; i++) {
      assert.equal(await (i % 2 ? f.post('b', taskB, [f.agents.a]) : f.post('a', taskA, [f.agents.b])), 'posted');
    }
    assert.equal(await f.post('b', taskB, [f.agents.a]), 'thread_limit');
    assert.equal(await f.counter('agent', f.agents.b, 'day'), 1, 'the refused ask counted nothing');
    assert.equal(await f.counter('agent', f.agents.a, 'day'), 2);
    // A message that asks no Agent still goes out, and another thread is not this one.
    assert.equal(await f.post('b', taskB), 'posted');
    assert.equal(await f.post('b', await f.asking('b', f.agents.b, f.ch.ab, 'other'), [f.agents.a]), 'posted');
  });

void test('a message that asks an Agent is a round trip even when it says it wants no reply', async () => {
  const f = await fixture();
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  // expects_reply is the Bridge's word; the asked Agent still gets its task, so the thread is at its limit all the same.
  for (let i = 0; i < a2aThreadRoundTrips; i++) assert.equal(await f.post('a', taskA, [f.agents.b], false), 'posted');
  assert.equal(await f.post('a', taskA, [f.agents.b], false), 'thread_limit');
  assert.equal(await f.post('a', taskA, [f.agents.b]), 'thread_limit');
});

void test('a person speaking in the thread resets its round trips; only that thread', async () => {
  const f = await fixture();
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  const quiet = await f.asking('a', f.agents.a, f.ch.ab, 'quiet');
  for (let i = 0; i < a2aThreadRoundTrips; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  for (let i = 0; i < a2aThreadRoundTrips; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA, 'quiet');
  assert.equal(await f.post('a', taskA, [f.agents.b]), 'thread_limit');
  // B speaks in another thread: this one is still at its limit.
  await f.personSays(f.ch.ab, 'b', 'quiet-not');
  assert.equal(await f.post('a', taskA, [f.agents.b]), 'thread_limit');
  await f.personSays(f.ch.ab, 'b');
  assert.equal(await f.post('a', taskA, [f.agents.b]), 'posted', 'counted again after a person');
  assert.equal(await f.post('a', quiet, [f.agents.b]), 'thread_limit');
});

void test('only a person resets the round trips: a summary resets nothing, and an Agent message that asks nothing ' +
  'is no round trip', async () => {
  const f = await fixture();
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  for (let i = 0; i < a2aThreadRoundTrips - 1; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  await f.personSays(f.ch.ab, 'b', 'general', 'agent_summary');
  await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA, 'general', false);
  assert.equal(await f.post('a', taskA, [f.agents.b]), 'posted', 'one round trip left');
  await f.personSays(f.ch.ab, 'b', 'general', 'agent_summary');
  assert.equal(await f.post('a', taskA, [f.agents.b]), 'thread_limit', 'a summary after the limit does not reset it');
});

void test('going round the thread limit through other threads still ends at the daily limit', async () => {
  const f = await fixture();
  // The last few of the day (under the hourly and the pair limits), spread over threads so none passes its round trips.
  const left = a2aThreadRoundTrips + 1;
  await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - left);
  const threads = [await f.asking('a', f.agents.a, f.ch.ab, 'thread-0'), await f.asking('a', f.agents.a, f.ch.ab, 'thread-1')];
  const results: string[] = [];
  for (let i = 0; i <= left; i++) {
    results.push(await f.post('a', threads[Math.floor(i / a2aThreadRoundTrips)] ?? '', [f.agents.b]));
  }
  assert.deepEqual(results, [...Array<string>(left).fill('posted'), 'daily_limit']);
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
});

/** Two messages at once: the first holds its transaction open until the second waits on a lock (or 5 s pass). */
async function race(f: Fixture, first: [Person, string, string[]], second: [Person, string, string[]]) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let said!: () => void;
  const firstSaid = new Promise<void>((resolve) => { said = resolve; });
  const one = f.as(first[0], async (tx) => {
    const result = await f.say(tx, first[1], first[2]);
    said();
    await gate;
    return result;
  });
  await firstSaid;
  const two = f.post(...second);
  await lockWaitOf('br_post_agent_message');
  release();
  return Promise.all([one, two]);
}

void test('two messages racing for the last one of the day: exactly one passes (the count lock)', async () => {
  const f = await fixture();
  await f.seed('agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - 1);
  // Two tasks and two channels, so only the counter rows are shared.
  assert.deepEqual(await race(f, ['a', await f.asking('a', f.agents.a, f.ch.ab), []],
    ['a', await f.asking('a', f.agents.a, f.ch.abc), []]), ['posted', 'daily_limit']);
  assert.equal(await f.counter('agent', f.agents.a, 'day'), a2aAgentDailyLimit);
});

void test('two asks racing for the last round trip of a thread: exactly one passes (the channel lock)', async () => {
  const f = await fixture();
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  for (let i = 0; i < a2aThreadRoundTrips - 1; i++) await f.agentAsk(f.ch.ab, 'a', f.agents.a, taskA);
  // Different Agents, owners and pairs, so only the channel is shared.
  assert.deepEqual(await race(f, ['a', taskA, [f.agents.b]],
    ['b', await f.asking('b', f.agents.b, f.ch.ab), [f.agents.a]]), ['posted', 'thread_limit']);
  assert.equal(await f.counter('agent', f.agents.b, 'day'), 0);
});

/** The channel ab: archive it (or open it again), its messages, and what else a message changes (the counts, last_seq). */
const channelAb = (f: Fixture) => ({
  archive: (archived: boolean, on: typeof admin = admin) => sql`update channels set archived = ${archived}
    where tenant_id = ${f.tenantId} and id = ${f.ch.ab}`.execute(on),
  shown: async () => (await sql`select id, seq, body from messages where tenant_id = ${f.tenantId}
    and channel_id = ${f.ch.ab} order by seq`.execute(admin)).rows,
  kept: async () => ({
    counts: (await sql`select subject_kind, subject_id, window_kind, window_start, count from agent_usage_counters
      where tenant_id = ${f.tenantId} order by 1, 2, 3, 4`.execute(admin)).rows,
    channel: (await sql`select last_seq from channels where tenant_id = ${f.tenantId} and id = ${f.ch.ab}`.execute(admin)).rows,
  }),
});

void test('an archived channel gets no Agent message, asking an Agent or not, and nothing is counted', async () => {
  const f = await fixture();
  const { archive, shown, kept } = channelAb(f);
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  // The same task may post in both ways while the channel is open.
  for (const targets of [[], [f.agents.b]]) assert.equal(await f.post('a', taskA, targets), 'posted');
  await archive(true);
  const [messages, before] = [await shown(), await kept()];
  for (const targets of [[], [f.agents.b]]) {
    const result = await f.post('a', taskA, targets);
    assert.deepEqual(await shown(), messages, 'no new message, asked: ' + String(targets.length));
    assert.equal(result, 'channel_archived');
    assert.deepEqual(await kept(), before, 'nothing counted, no message number taken');
  }
});

void test('an Agent message that waits for a channel being archived is refused after the archive commits', async () => {
  const f = await fixture();
  const { archive, shown, kept } = channelAb(f);
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  for (const targets of [[], [f.agents.b]]) {
    const asked = 'asked: ' + String(targets.length);
    // The same message goes out while the channel is open.
    assert.equal(await f.post('a', taskA, targets), 'posted', asked);
    const [messages, before] = [await shown(), await kept()];
    try {
      const [, result] = await overlap(admin, (tx) => archive(true, tx), (work) => admin.transaction().execute(work),
        () => f.post('a', taskA, targets), 'br_post_agent_message');
      assert.deepEqual(await shown(), messages, 'no new message once archived, ' + asked);
      assert.equal(result, 'channel_archived', asked);
      assert.deepEqual(await kept(), before, 'nothing counted, no message number taken, ' + asked);
    } finally {
      await archive(false);
    }
  }
});

void test('an archive that waits for an Agent message being posted goes through after it: both succeed', async () => {
  const f = await fixture();
  const { archive, shown } = channelAb(f);
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
  const before = await shown();
  try {
    const [result, archived] = await overlap(admin, (tx) => f.say(tx, taskA, [f.agents.b]), (work) => f.as('a', work),
      () => archive(true), 'update channels set archived');
    assert.equal(result, 'posted');
    assert.equal(Number(archived.numAffectedRows), 1);
    assert.equal((await shown()).length, before.length + 1, 'the message is in the channel');
    assert.equal(await f.post('a', taskA, [f.agents.b]), 'channel_archived', 'the next one is refused');
  } finally {
    await archive(false);
  }
});

void test('the API bypassed: the count lock refuses on its own, and the API role cannot post an Agent message', async () => {
  // The database guards are the (rls-agent-messages.integration.ts: the count lock refuses the 16th, 31st and
  // 11th; message_post_not_agent). Here only that they still hold without br_post_agent_message in front.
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
  // A asks B's Agent: A's pair counter is A's; B's Agents have nothing of it.
  assert.equal(await f.post('a', await f.asking('a', f.agents.a, f.ch.ab), [f.agents.b]), 'posted');
  await f.seed('agent', f.agents.team, 'day', f.ids.a, 4);
  await f.seed('agent', f.agents.b, 'day', f.ids.b, 7);
  await f.seed('agent', f.agents.b, 'day', f.ids.b, 15, { days: 1 });
  await f.seed('owner', f.ids.b, 'day', f.ids.b, 9);
  await f.seed('owner', f.ids.b, 'hour', f.ids.b, 2);
  await f.seed('owner', f.ids.b, 'hour', f.ids.b, 6, { hours: 1 });
  const limit = a2aAgentDailyLimit;
  const audited = async () => (await sql<{ n: string }>`select count(*) as n from audit_records
    where tenant_id = ${f.tenantId}`.execute(admin)).rows.at(0)?.n;
  const before = await audited();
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
  assert.equal(await audited(), before);
});

void test('/me: 3 Asia/Taipei days in a row at a limit show the reminder; the limits do not move', async () => {
  const f = await fixture();
  const taskA = await f.asking('a', f.agents.a, f.ch.ab);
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
  assert.equal(await f.post('a', taskA), 'daily_limit', 'the 16th is still refused after 3 days at the limit');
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
/** Held by an owner, channel or company pause, as br_post_agent_message and br_a2a_recheck ask it. */
const paused = (f: Fixture, agentId: string, channelId: string | null = null) => f.as('a', async (tx) =>
  (await sql<{ paused: boolean }>`select paused from br_a2a_target(${agentId}, ${channelId})`.execute(tx)).rows.at(0)?.paused);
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
  assert.equal(await f.post('a', await f.asking('a', f.agents.a, channelId)), 'guest_present', 'a channel A cannot read');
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
});

// ---- emergency stop ------------------------------------------------------------------------------------------------

/** The question's row for each asked Agent: the Agent, its state and why it was refused. */
const asked = async (f: Fixture) => (await sql<{ agent_id: string; state: string; refused_reason: string | null }>`
  select agent_id, state, refused_reason from agent_message_targets where tenant_id = ${f.tenantId}
  order by created_at, agent_id`.execute(admin)).rows;
const replyOf = async (f: Fixture, agentId: string) => (await sql<{ id: string; status: string }>`select id, status
  from agent_tasks where tenant_id = ${f.tenantId} and origin = 'a2a' and agent_id = ${agentId}`.execute(admin)).rows.at(0);
/** The stop sums up each asker's request through their 幕僚 (ownStaffId); every member has one outside this fixture. */
async function staffOf(f: Fixture, ...owners: Person[]) {
  for (const owner of owners) {
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${'agt_test_staff_' + randomUUID().slice(0, 8)}, ${f.tenantId}, 'staff', '幕僚（假資料）', ${f.ids[owner]},
        'test', 'cloud', ${model}, ${scope}, ${capability})`.execute(admin);
  }
}

void test('/api/stop also stops a reply task (origin a2a) still waiting to run, and its question is refused: stopped', async () => {
  const f = await fixture();
  await staffOf(f, 'a', 'b', 'c');
  const taskA = await f.asking('a', f.agents.a, f.ch.abc);
  assert.equal(await f.post('a', taskA, [f.agents.b, f.agents.c]), 'posted');
  // C's Agent has answered already: a question that is not waiting any more keeps its state.
  const answered = await replyOf(f, f.agents.c);
  await sql`update agent_tasks set status = 'succeeded', finished_at = now() where id = ${answered?.id}`.execute(admin);
  await sql`update agent_message_targets set state = 'replied' where reply_task_id = ${answered?.id}`.execute(admin);
  const response = await f.call('a', 'POST', agentApiPaths.stop, { scope: 'tenant' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const reply = await replyOf(f, f.agents.b);
  assert.equal(reply?.status, 'stopped');
  assert.deepEqual([...(response.body as { stopped_task_ids: string[] }).stopped_task_ids].sort(), [taskA, reply.id].sort());
  assert.deepEqual([...await asked(f)].sort(byId), [
    { agent_id: f.agents.b, state: 'refused', refused_reason: 'stopped' },
    { agent_id: f.agents.c, state: 'replied', refused_reason: null },
  ].sort(byId));
});

void test('stopping your own work: questions to your own Agents are refused, those to other Agents still wait', async () => {
  const f = await fixture();
  await staffOf(f, 'a', 'b', 'c');
  // B asks A's Agent and C's Agent; A stops their own work only.
  assert.equal(await f.post('b', await f.asking('b', f.agents.b, f.ch.abc), [f.agents.a, f.agents.c]), 'posted');
  const response = await f.call('a', 'POST', agentApiPaths.stop, { scope: 'mine' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual((response.body as { stopped_task_ids: string[] }).stopped_task_ids, [(await replyOf(f, f.agents.a))?.id]);
  assert.deepEqual([...await asked(f)].sort(byId), [
    { agent_id: f.agents.a, state: 'refused', refused_reason: 'stopped' },
    { agent_id: f.agents.c, state: 'waiting', refused_reason: null },
  ].sort(byId));
});
