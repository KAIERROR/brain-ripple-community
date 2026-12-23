import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { after, beforeEach, test } from 'node:test';
import { sql } from 'kysely';
import {
  a2aAgentDailyLimit, a2aAskerPairDailyLimit, a2aAskerPairHourlyLimit, a2aMaxDepth, a2aOwnerDailyLimit, a2aOwnerHourlyLimit,
  maxFanOut,
} from '@brain-ripple/contracts/policy';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { checkTaskA2aSpeech, gateA2aChannelMessage } from '../src/a2a-speech.ts';
import { clearOfTheHour } from './hour-edge.ts';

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
const capability = JSON.stringify({ summary: 'WO-55a', skills: [], examples: [] });
const people = ['a', 'b', 'c', 'g'] as const;
type Person = typeof people[number];
type Level = 'public' | 'internal' | 'confidential' | 'secret';

/**
 * One company: A core (the workspace admin), B inner, C outer, G guest, each with a personal Agent (B two), and a
 * company Agent of A's. Channels: ab (private, secret, A owner + B), abc (private, secret, + C), pub (public, secret,
 * A only), low (private, public, A + B), guest (private, confidential, A + G), bonly (private, B only). A second company
 * with X and an Agent, so a cross-company id has somewhere real to point.
 */
async function fixture() {
  const s = randomUUID().slice(0, 8);
  const tenantId = 'tnt_wo55a_' + s;
  const otherTenant = 'tnt_wo55ao_' + s;
  const ids = Object.fromEntries(people.map((p) => [p, `usr_wo55a_${p}_${s}`])) as Record<Person, string>;
  const x = 'usr_wo55a_x_' + s;
  const agents = {
    a: 'agt_wo55a_a_' + s, b: 'agt_wo55a_b_' + s, b2: 'agt_wo55a_b2_' + s, c: 'agt_wo55a_c_' + s, g: 'agt_wo55a_g_' + s,
    team: 'agt_wo55a_t_' + s, x: 'agt_wo55a_x_' + s,
  };
  const ch = {
    ab: 'chn_wo55a_ab_' + s, abc: 'chn_wo55a_abc_' + s, pub: 'chn_wo55a_pub_' + s, low: 'chn_wo55a_low_' + s,
    guest: 'chn_wo55a_g_' + s, bonly: 'chn_wo55a_b_' + s, x: 'chn_wo55a_x_' + s,
  };
  const tiers: Record<Person, string> = { a: 'core', b: 'inner', c: 'outer', g: 'guest' };
  await admin.transaction().execute(async (tx) => {
    for (const t of [tenantId, otherTenant]) {
      await sql`insert into tenants (id, name) values (${t}, 'WO-55a fixture')`.execute(tx);
      await sql`insert into "organization" (id, name, slug, "createdAt") values (${t}, 'WO-55a fixture', ${t}, now())`
        .execute(tx);
    }
    const join = async (tenant: string, id: string, role: 'admin' | 'member') => {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenant, userId: id, role, createdAt: new Date(),
      }).execute();
    };
    for (const p of people) await join(tenantId, ids[p], p === 'a' ? 'admin' : 'member');
    await join(otherTenant, x, 'admin');
    for (const p of ['b', 'g'] as const) {
      await sql`update member_tiers set tier = ${tiers[p]} where tenant_id = ${tenantId} and user_id = ${ids[p]}`.execute(tx);
    }
    const channel = async (tenant: string, id: string, visibility: string, level: Level, owner: string, members: string[]) => {
      await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
        values (${id}, ${tenant}, ${id}, ${visibility}, ${owner}, ${level})`.execute(tx);
      await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
        values (${tenant}, ${id}, ${owner}, 'owner')`.execute(tx);
      for (const m of members) {
        await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
          values (${tenant}, ${id}, ${m}, 'member')`.execute(tx);
      }
    };
    await channel(tenantId, ch.ab, 'private', 'secret', ids.a, [ids.b]);
    await channel(tenantId, ch.abc, 'private', 'secret', ids.a, [ids.b, ids.c]);
    await channel(tenantId, ch.pub, 'public', 'secret', ids.a, []);
    await channel(tenantId, ch.low, 'private', 'public', ids.a, [ids.b]);
    await channel(tenantId, ch.guest, 'private', 'confidential', ids.a, [ids.g]);
    await channel(tenantId, ch.bonly, 'private', 'confidential', ids.b, []);
    await channel(otherTenant, ch.x, 'private', 'internal', x, []);
    const agent = async (tenant: string, id: string, kind: string, owner: string, home: string | null) => {
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
          home_channel_id)
        values (${id}, ${tenant}, ${kind}, ${id}, ${owner}, 'test', 'bridge', ${model}, ${scope},
          ${capability}, ${home})`.execute(tx);
    };
    for (const p of people) await agent(tenantId, agents[p], 'personal', ids[p], null);
    await agent(tenantId, agents.b2, 'personal', ids.b, null);
    await agent(tenantId, agents.team, 'team', ids.a, ch.ab);
    await agent(otherTenant, agents.x, 'personal', x, null);
  });
  const as = <T>(who: Person, operation: Parameters<typeof withSession<T>>[2]) =>
    withSession(db, { tenantId, userId: ids[who] }, operation);

  /** A finished task of `who` on one of their Agents (written by the admin role), for task_id and the counters. */
  async function task(who: Person, agentId: string, extra: { origin?: string; asker?: string; message?: string;
    ceiling?: Level; level?: Level } = {}) {
    const id = 'tsk_wo55a_' + randomUUID();
    const handoffId = 'hnd_wo55a_' + randomUUID();
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${handoffId}, ${tenantId}, ${ids[who]}, ${agentId}, 1, '{}'::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        request_id, origin, finished_at, a2a_asker_id, a2a_message_id, a2a_data_ceiling)
      values (${id}, ${tenantId}, ${handoffId}, ${agentId}, ${ids[who]}, 'succeeded', 'bridge', ${extra.level ?? 'public'},
        ${'req_' + randomUUID()}, ${extra.origin ?? 'person'}, now(), ${extra.asker ?? null}, ${extra.message ?? null},
        ${extra.ceiling ?? null})`.execute(admin);
    return id;
  }

  let seq = 0;
  /** An Agent's channel message, written by the admin role (the definer of will write them). */
  async function agentMessage(channelId: string, author: Person, agentId: string, taskId: string,
    opts: { expectsReply?: boolean | null; depth?: number | null; replyTo?: string | null; ownerId?: string | null;
      kind?: string } = {}) {
    const id = 'msg_wo55a_' + randomUUID();
    seq += 1;
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, agent_id, agent_owner_id,
        task_id, expects_reply, reply_to, depth)
      values (${id}, ${tenantId}, ${channelId}, ${seq}, 'general', 'Agent 說：假資料', ${ids[author]},
        ${opts.kind ?? 'agent_message'}, ${agentId}, ${opts.ownerId === undefined ? ids[author] : opts.ownerId}, ${taskId},
        ${opts.expectsReply === undefined ? true : opts.expectsReply}, ${opts.replyTo ?? null},
        ${opts.depth === undefined ? 1 : opts.depth})`.execute(admin);
    return id;
  }
  async function personMessage(channelId: string, author: Person) {
    const id = 'msg_wo55a_' + randomUUID();
    seq += 1;
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id)
      values (${id}, ${tenantId}, ${channelId}, ${seq}, 'general', '真人說：假資料', ${ids[author]})`.execute(admin);
    return id;
  }
  async function target(messageId: string, agentId: string, ownerId = 'usr_wo55a_nobody') {
    await sql`insert into agent_message_targets (tenant_id, message_id, agent_id, owner_id)
      values (${tenantId}, ${messageId}, ${agentId}, ${ownerId})`.execute(admin);
  }
  return { tenantId, otherTenant, ids, x, agents, ch, as, task, agentMessage, personMessage, target };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

void test('only a live source message from the signed-in author establishes a human-started chain', async () => {
  const f = await fixture();
  const source = await f.personMessage(f.ch.low, 'a');
  const otherSource = await f.personMessage(f.ch.low, 'b');
  const check = (messageId: string, body = '進行中。') => f.as('a', (tx) =>
    checkTaskA2aSpeech(tx, { tenantId: f.tenantId, userId: f.ids.a }, {
      origin_user_id: f.ids.a, origin: 'person', agent_id: f.agents.a, status: 'running', data_level: 'public',
      handoff: { entry: { kind: 'channel', channel_id: f.ch.low, topic: 'general', message_id: messageId },
        context: { message_ids: [], source_ids: [] } },
    }, body));
  assert.equal((await check(source)).outcome, 'allow');
  assert.deepEqual(await check(otherSource), { outcome: 'denied', reason: 'auto_speak_off' });
  const mentions = await check(source, `@[假標籤](${f.ids.b}) @[非成員](${f.ids.c}) 進行中。`);
  assert.deepEqual(mentions, {
    outcome: 'allow', level: 'public', mentions: [f.ids.b], body: `@[${f.ids.b}](${f.ids.b}) 進行中。`,
  });
});

void test('the people an Agent mentions are posted in the server order: the same people in any order give the same text', async () => {
  const f = await fixture();
  const source = await f.personMessage(f.ch.low, 'a');
  const check = (body: string) => f.as('a', (tx) =>
    checkTaskA2aSpeech(tx, { tenantId: f.tenantId, userId: f.ids.a }, {
      origin_user_id: f.ids.a, origin: 'person', agent_id: f.agents.a, status: 'running', data_level: 'public',
      handoff: { entry: { kind: 'channel', channel_id: f.ch.low, topic: 'general', message_id: source },
        context: { message_ids: [], source_ids: [] } },
    }, body));
  const [first, second] = f.ids.a < f.ids.b ? [f.ids.a, f.ids.b] : [f.ids.b, f.ids.a];
  const forward = await check(`@[甲](${first}) @[乙](${second}) completed`);
  const backward = await check(`@[乙](${second}) @[甲](${first}) CoMpLeTeD!`);
  assert.deepEqual(forward, {
    outcome: 'allow', level: 'public', mentions: [first, second],
    body: `@[${first}](${first}) @[${second}](${second}) Completed.`,
  });
  assert.deepEqual(backward, forward);
});

// The person above is core and reads every tier; b reads only their own.
void test('an ordinary colleague\'s Agent names the people of the channel, and nobody outside it', async () => {
  const f = await fixture();
  const source = await f.personMessage(f.ch.low, 'b');
  const said = await f.as('b', (tx) => checkTaskA2aSpeech(tx, { tenantId: f.tenantId, userId: f.ids.b }, {
    origin_user_id: f.ids.b, origin: 'person', agent_id: f.agents.b, status: 'running', data_level: 'public',
    handoff: { entry: { kind: 'channel', channel_id: f.ch.low, topic: 'general', message_id: source },
      context: { message_ids: [], source_ids: [] } },
  }, `@[假標籤](${f.ids.a}) @[非成員](${f.ids.c}) 進行中。`));
  assert.deepEqual(said, {
    outcome: 'allow', level: 'public', mentions: [f.ids.a], body: `@[${f.ids.a}](${f.ids.a}) 進行中。`,
  });
});

void test('a fixed sentence with a code, an amount, a long run or another line goes on a card, not in the channel', async () => {
  const f = await fixture();
  const source = await f.personMessage(f.ch.low, 'a');
  const held: string[] = [];
  const say = (body: string) => f.as('a', (tx) => gateA2aChannelMessage(tx, { tenantId: f.tenantId, userId: f.ids.a }, {
    origin_user_id: f.ids.a, origin: 'person', agent_id: f.agents.a, status: 'running', data_level: 'public',
    handoff: { entry: { kind: 'channel', channel_id: f.ch.low, topic: 'general', message_id: source },
      context: { message_ids: [], source_ids: [] } },
  } as unknown as Parameters<typeof gateA2aChannelMessage>[2], body, {
    requestA2aSpeechReview: (_tx, _session, _task, draft) => { held.push(draft); return Promise.resolve({ outcome: 'pending' }); },
  }));
  const messages = async () => (await sql<{ id: string }>`select id from messages where tenant_id = ${f.tenantId}
    and channel_id = ${f.ch.low}`.execute(admin)).rows.length;
  const before = await messages();
  const drafts = ['code-482913 已完成', 'ab-30000usd 已完成', `a-1${'b'.repeat(367)} 已完成`, '已完成\n請看 code-482913'];
  for (const draft of drafts) assert.equal((await say(draft)).outcome, 'confirm_card', JSON.stringify(draft.slice(0, 40)));
  assert.deepEqual(held, drafts);
  assert.equal(await messages(), before);
  assert.equal((await say('已完成。')).outcome, 'allow');
});

void test('speech reads the task, channel, membership, work item and levels from the server, not the event',
  async () => {
    const f = await fixture();
    type Task = Parameters<typeof checkTaskA2aSpeech>[2];
    const speak = (who: Person, channelId: string, messageId: string, extra: Partial<Task> = {},
      context: Task['handoff']['context'] = { message_ids: [], source_ids: [] }) => f.as(who, (tx) =>
      checkTaskA2aSpeech(tx, { tenantId: f.tenantId, userId: f.ids[who] }, {
        origin_user_id: f.ids[who], origin: 'person', agent_id: f.agents[who], status: 'running', data_level: 'public',
        handoff: { entry: { kind: 'channel', channel_id: channelId, topic: 'general', message_id: messageId }, context },
        ...extra,
      }, '進行中。'));
    const denied = { outcome: 'denied', reason: 'permission' };
    const source = await f.personMessage(f.ch.low, 'a');
    assert.equal((await speak('a', f.ch.low, source)).outcome, 'allow');

    // Only the asker's own running task.
    assert.deepEqual(await speak('a', f.ch.low, source, { status: 'succeeded' }), denied);
    assert.deepEqual(await speak('a', f.ch.low, source, { origin_user_id: f.ids.b }), denied);
    // A scheduled task is never a human-started chain, even when its entry points at the asker's own message.
    assert.deepEqual(await speak('a', f.ch.low, source, { origin: 'schedule' }), { outcome: 'denied', reason: 'auto_speak_off' });
    // The task's knowledge-base and topic levels count, not only its own label (low is a public channel).
    assert.deepEqual(await speak('a', f.ch.low, source, { kb_level: 'internal' }), denied);
    assert.deepEqual(await speak('a', f.ch.low, source, { thread_level: 'internal' }), denied);
    // A work item the asker cannot read (here: none with that id) is refused, not skipped.
    assert.deepEqual(await speak('a', f.ch.low, source, {},
      { message_ids: [], source_ids: [], work_item_id: 'wi_speech_missing_' + randomUUID().slice(0, 8) }), denied);

    // pub is public: C reads it but is not a member, so C's Agent cannot speak there; A, its owner, can. Its label
    // comes down to internal first, the ceiling of a public channel, so that only membership decides.
    await sql`update channels set data_level = 'internal' where tenant_id = ${f.tenantId} and id = ${f.ch.pub}`.execute(admin);
    const pubByA = await f.personMessage(f.ch.pub, 'a');
    assert.equal((await speak('a', f.ch.pub, pubByA)).outcome, 'allow');
    const pubByC = await f.personMessage(f.ch.pub, 'c');
    assert.deepEqual(await speak('c', f.ch.pub, pubByC), denied);

    // An archived channel takes no more speech.
    await sql`update channels set archived = true where tenant_id = ${f.tenantId} and id = ${f.ch.low}`.execute(admin);
    assert.deepEqual(await speak('a', f.ch.low, source), denied);
  });

type SpeechTask = Parameters<typeof checkTaskA2aSpeech>[2];
function speaker(f: Fixture) {
  return (channelId: string, messageId: string, extra: Partial<SpeechTask> = {}, workItemId?: string, topic = 'general') =>
    f.as('a', (tx) => checkTaskA2aSpeech(tx, { tenantId: f.tenantId, userId: f.ids.a }, {
      origin_user_id: f.ids.a, origin: 'person', agent_id: f.agents.a, status: 'running', data_level: 'public',
      handoff: { entry: { kind: 'channel', channel_id: channelId, topic, message_id: messageId },
        context: { message_ids: [], source_ids: [], ...(workItemId ? { work_item_id: workItemId } : {}) } },
      ...extra,
    }, '進行中。'));
}
void test('speech: the channel level, the task label, the work item level, a pause and a guest each decide',
  async () => {
    const f = await fixture();
    const speak = speaker(f);
    // solo: private, internal, A (core) only, so its floor is internal and only the levels below decide.
    const solo = 'chn_speech_solo_' + randomUUID().slice(0, 8);
    await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
      values (${solo}, ${f.tenantId}, ${solo}, 'private', ${f.ids.a}, 'internal')`.execute(admin);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${f.tenantId}, ${solo}, ${f.ids.a}, 'owner')`.execute(admin);
    const source = await f.personMessage(solo, 'a');
    const allowed = { outcome: 'allow', level: 'internal', mentions: [], body: '進行中。' };
    // The channel's own level labels the post, though the task is public.
    assert.deepEqual(await speak(solo, source), allowed);
    // The task's own label counts: confidential is above the floor.
    assert.deepEqual(await speak(solo, source, { data_level: 'confidential' }), { outcome: 'denied', reason: 'permission' });

    const workItem = async (level: Level) => {
      const id = 'wi_speech_' + randomUUID().slice(0, 12);
      await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
        values (${id}, ${f.tenantId}, '假工作', '', ${f.ids.a}, 'open', ${f.ids.a}, ${level})`.execute(admin);
      return id;
    };
    // A work item A reads is allowed (the counterpart of the missing one above) …
    assert.deepEqual(await speak(solo, source, {}, await workItem('internal')), allowed);
    // … and its level counts: above the floor is refused, and a public one is treated as guests present.
    assert.deepEqual(await speak(solo, source, {}, await workItem('confidential')), { outcome: 'denied', reason: 'permission' });
    assert.deepEqual(await speak(solo, source, {}, await workItem('public')), { outcome: 'denied', reason: 'guest_present' });

    // A's own pause on A's Agent stops it; lifting it lets it speak again.
    const pauseId = 'aps_' + randomUUID().slice(0, 12);
    await f.as('a', (tx) => sql`insert into agent_auto_pauses (id, tenant_id, scope, agent_id, owner_id, channel_id, paused_by)
      values (${pauseId}, ${f.tenantId}, 'owner', ${f.agents.a}, ${f.ids.a}, null, ${f.ids.a})`.execute(tx));
    assert.deepEqual(await speak(solo, source), { outcome: 'denied', reason: 'agent_paused' });
    await sql`delete from agent_auto_pauses where tenant_id = ${f.tenantId} and id = ${pauseId}`.execute(admin);
    assert.deepEqual(await speak(solo, source), allowed);

    // low is public, so a guest there does not lower the floor: only the guest check refuses.
    const low = await f.personMessage(f.ch.low, 'a');
    assert.equal((await speak(f.ch.low, low)).outcome, 'allow');
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${f.tenantId}, ${f.ch.low}, ${f.ids.g}, 'member')`.execute(admin);
    assert.deepEqual(await speak(f.ch.low, low), { outcome: 'denied', reason: 'guest_present' });
  });

// The Bridge routes refuse the same first (and audit it as limited_source); the speech check asks it again by itself.
void test('a task that read what only some people may read speaks in the channel to its asker\'s own Agents only, no card',
  async () => {
    const f = await fixture();
    const source = await f.personMessage(f.ch.low, 'a');
    // A second personal Agent of A's: the asker's own, and not the one speaking.
    const own = 'agt_wo55a_a2_' + randomUUID().slice(0, 8);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${own}, ${f.tenantId}, 'personal', ${own}, ${f.ids.a}, 'test', 'bridge', ${model}, ${scope}, ${capability})`
      .execute(admin);
    const task = (limited: boolean): SpeechTask => ({
      origin_user_id: f.ids.a, origin: 'person', agent_id: f.agents.a, status: 'running', data_level: 'public',
      limited_touched: limited,
      handoff: { entry: { kind: 'channel', channel_id: f.ch.low, topic: 'general', message_id: source },
        context: { message_ids: [], source_ids: [] } },
    });
    const speak = (limited: boolean, to: string[], replyTaskId?: string) => f.as('a', (tx) =>
      checkTaskA2aSpeech(tx, { tenantId: f.tenantId, userId: f.ids.a }, task(limited), '進行中。', replyTaskId, to));
    const allowed = { outcome: 'allow', level: 'public', mentions: [], body: '進行中。' };
    const denied = { outcome: 'denied', reason: 'permission' };
    // Without the mark another person's Agent is reached as before: only the mark is in the way below.
    assert.deepEqual(await speak(false, [f.agents.b]), allowed);
    assert.deepEqual(await speak(true, [f.agents.b]), denied, 'another person\'s Agent');
    assert.deepEqual(await speak(true, [f.agents.team]), denied, 'a company Agent, though its owner is the asker');
    assert.deepEqual(await speak(true, [own, f.agents.b]), denied, 'the asker\'s own Agent does not carry the other along');
    assert.deepEqual(await speak(true, [own, own]), allowed, 'the asker\'s own Agent is reached');
    // As the routes: a message that asks no Agent reaches no other person's Agent.
    assert.deepEqual(await speak(true, []), allowed);
    // A reply always answers an Agent: one that names none is refused; one to the asker's own Agent is not.
    const reply = 'tsk_wo55a_reply_' + randomUUID();
    assert.deepEqual(await speak(true, [], reply), denied, 'a reply that names no Agent');
    assert.deepEqual(await speak(true, [own], reply), allowed);

    // Refused before the review: no confirm card offers the draft, and nothing reaches the channel.
    const held: string[] = [];
    const say = (limited: boolean, to: string[]) => f.as('a', (tx) => gateA2aChannelMessage(tx,
      { tenantId: f.tenantId, userId: f.ids.a }, task(limited) as unknown as Parameters<typeof gateA2aChannelMessage>[2],
      'code-482913 已完成', {
        requestA2aSpeechReview: (_tx, _session, _task, draft) => { held.push(draft); return Promise.resolve({ outcome: 'pending' }); },
      }, 'ask', to));
    const messages = async () => (await sql<{ id: string }>`select id from messages where tenant_id = ${f.tenantId}
      and channel_id = ${f.ch.low}`.execute(admin)).rows.length;
    const before = await messages();
    assert.deepEqual(await say(true, [f.agents.b]), denied);
    assert.deepEqual(held, [], 'no card');
    assert.equal((await say(false, [f.agents.b])).outcome, 'confirm_card', 'the same draft without the mark');
    assert.equal((await say(true, [own])).outcome, 'confirm_card', 'the same draft to the asker\'s own Agent');
    assert.equal(held.length, 2);
    assert.equal(await messages(), before);
  });

void test('a deleted, Agent-kind, other-topic or other-channel source message is not a human-started chain',
  async () => {
    const f = await fixture();
    const speak = speaker(f);
    const off = { outcome: 'denied', reason: 'auto_speak_off' };
    const source = await f.personMessage(f.ch.low, 'a');
    assert.equal((await speak(f.ch.low, source)).outcome, 'allow');
    assert.deepEqual(await speak(f.ch.low, source, {}, undefined, 'other'), off, 'another topic');
    const task = await f.task('a', f.agents.a);
    assert.deepEqual(await speak(f.ch.low, await f.agentMessage(f.ch.low, 'a', f.agents.a, task)), off, 'an Agent message');
    assert.deepEqual(await speak(f.ch.low, await f.personMessage(f.ch.ab, 'a')), off, 'a message in another channel');
    // Removed by a core member (migration 047): a tombstone with no body.
    await sql`update messages set deleted_at = now(), deleted_by = 'admin', body = ''
      where tenant_id = ${f.tenantId} and id = ${source}`.execute(admin);
    assert.deepEqual(await speak(f.ch.low, source), off, 'a deleted message');
  });

void test('speech waits for a guest joining the channel, then sees the guest', async () => {
  const f = await fixture();
  const source = await f.personMessage(f.ch.low, 'a');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let joinedOne!: () => void;
  const joined = new Promise<void>((resolve) => { joinedOne = resolve; });
  const join = admin.transaction().execute(async (tx) => {
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${f.tenantId}, ${f.ch.low}, ${f.ids.g}, 'member')`.execute(tx);
    joinedOne();
    await gate;
  });
  await joined;
  const speech = speaker(f)(f.ch.low, source);
  try {
    await lockWaitOf('order by id for no key update');
  } finally {
    release();
  }
  await join;
  assert.deepEqual(await speech, { outcome: 'denied', reason: 'guest_present' });
});

function failsWith(code: string, text: string) {
  return (error: unknown) => {
    const { code: got, message } = error as { code?: string; message?: string };
    return got === code && (message ?? '').includes(text);
  };
}
// The column or table grant refuses ("permission denied for table …"); an RLS refusal has the same code but another text.
const permissionDenied = (table: string) => failsWith('42501', 'permission denied for table ' + table);
// A RESTRICTIVE policy's WITH CHECK refusal names that policy.
const refusedBy = (policy: string, table: string) =>
  failsWith('42501', `violates row-level security policy "${policy}" for table "${table}"`);
// A permissive policy's refusal names only the table.
const rlsRefused = (table: string) => failsWith('42501', `violates row-level security policy for table "${table}"`);
const checkFails = (constraint: string) => failsWith('23514', constraint);
/** Waits (a condition, not a fixed time: up to 5 s) until a statement containing `text` waits on a lock. */
async function lockWaitOf(text: string) {
  for (let i = 0; i < 250; i++) {
    const waiting = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity where datname = current_database()
      and wait_event_type = 'Lock' and query like ${'%' + text + '%'}`.execute(admin)).rows[0]?.n;
    if (Number(waiting) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('no statement waited on a lock: ' + text);
}

// ---- messages ------------------------------------------------------------------------------------------------------

void test('the API role cannot write an Agent message itself; a person\'s message still posts', async () => {
  const f = await fixture();
  const taskId = await f.task('a', f.agents.a);
  await f.as('a', async (tx) => {
    await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id)
      values (${'msg_wo55a_' + randomUUID()}, ${f.tenantId}, ${f.ch.ab}, 1001, 'general', '真人', ${f.ids.a})`.execute(tx);
  });
  await assert.rejects(f.as('a', (tx) => sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id,
      kind, agent_id, agent_owner_id, task_id, expects_reply, depth)
    values (${'msg_wo55a_' + randomUUID()}, ${f.tenantId}, ${f.ch.ab}, 1002, 'general', '冒充 Agent', ${f.ids.a},
      'agent_message', ${f.agents.a}, ${f.ids.a}, ${taskId}, true, 1)`.execute(tx)),
  refusedBy('message_post_not_agent', 'messages'));
  // Nor a person's message dressed with an Agent's fields.
  await assert.rejects(f.as('a', (tx) => sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id,
      agent_id, agent_owner_id)
    values (${'msg_wo55a_' + randomUUID()}, ${f.tenantId}, ${f.ch.ab}, 1003, 'general', '真人', ${f.ids.a}, ${f.agents.b},
      ${f.ids.b})`.execute(tx)),
  checkFails('messages_agent_message_fields'));
  // And no Agent field is changed afterwards (no UPDATE grant on them).
  const id = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskId);
  await assert.rejects(f.as('a', (tx) => sql`update messages set expects_reply = false where tenant_id = ${f.tenantId}
    and id = ${id}`.execute(tx)), permissionDenied('messages'));
});

void test('an Agent message carries its Agent, owner, task and depth, and a person\'s message none of them', async () => {
  const f = await fixture();
  const taskId = await f.task('a', f.agents.a);
  await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskId);
  for (const missing of [{ expectsReply: null }, { depth: null }]) {
    await assert.rejects(f.agentMessage(f.ch.ab, 'a', f.agents.a, taskId, missing), checkFails('messages_agent_message_fields'));
  }
  await assert.rejects(f.agentMessage(f.ch.ab, 'a', f.agents.a, taskId, { kind: 'user' }),
    checkFails('messages_agent_message_fields'));
  // A first message has no reply_to, so depth 1 only; past the 3rd level is refused by the CHECK itself.
  await assert.rejects(f.agentMessage(f.ch.ab, 'a', f.agents.a, taskId, { depth: 2 }),
    checkFails('messages_agent_message_fields'));
  await assert.rejects(f.agentMessage(f.ch.ab, 'a', f.agents.a, taskId, { depth: a2aMaxDepth + 1 }),
    checkFails('messages_agent_depth'));
});

void test('a reply chain: depth parent + 1, the 3rd level closed, a closed message takes no reply, one reply per Agent',
  async () => {
    const f = await fixture();
    const taskA = await f.task('a', f.agents.a);
    const taskB = await f.task('b', f.agents.b);
    const ask = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA);
    // The server stamps the owner from agents.owner_id, whatever was written.
    const r1 = await f.agentMessage(f.ch.ab, 'b', f.agents.b, taskB, { replyTo: ask, depth: 2, ownerId: f.ids.a });
    const stamped = (await sql<{ agent_owner_id: string }>`select agent_owner_id from messages
      where tenant_id = ${f.tenantId} and id = ${r1}`.execute(admin)).rows[0];
    assert.equal(stamped.agent_owner_id, f.ids.b);
    // Depth is the parent's + 1: a reply claiming depth 3 at the 2nd level is refused.
    await assert.rejects(f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA, { replyTo: ask, depth: 3, expectsReply: false }),
      checkFails('reply_depth'));
    // The 3rd level must be closed.
    await assert.rejects(f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA, { replyTo: r1, depth: 3, expectsReply: true }),
      checkFails('messages_agent_last_depth_closed'));
    const r2 = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA, { replyTo: r1, depth: 3, expectsReply: false });
    // Nothing answers a closed message (W-2 reply_closed), so there is no 4th level.
    await assert.rejects(f.agentMessage(f.ch.ab, 'b', f.agents.b, taskB, { replyTo: r2, depth: 4, expectsReply: false }),
      checkFails('reply_closed'));
    const closed = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA, { expectsReply: false });
    await assert.rejects(f.agentMessage(f.ch.ab, 'b', f.agents.b, taskB, { replyTo: closed, depth: 2, expectsReply: false }),
      checkFails('reply_closed'));
    // A reply stays in the channel of the message it answers, and answers only an Agent message.
    await assert.rejects(f.agentMessage(f.ch.abc, 'b', f.agents.b, taskB, { replyTo: ask, depth: 2, expectsReply: false }),
      checkFails('reply_elsewhere'));
    const person = await f.personMessage(f.ch.ab, 'a');
    await assert.rejects(f.agentMessage(f.ch.ab, 'b', f.agents.b, taskB, { replyTo: person, depth: 2, expectsReply: false }),
      checkFails('reply_elsewhere'));
    // W-2: one reply per Agent to one message; another Agent of the same owner may still answer.
    await assert.rejects(f.agentMessage(f.ch.ab, 'b', f.agents.b, taskB, { replyTo: ask, depth: 2, expectsReply: false }),
      failsWith('23505', 'messages_agent_one_reply'));
    await f.agentMessage(f.ch.ab, 'b', f.agents.b2, taskB, { replyTo: ask, depth: 2, expectsReply: false });
  });

// ---- targets and ask groups ----------------------------------------------------------------------------------------

void test('an Agent message asks at most 5 Agents (trigger), each target\'s owner stamped from agents', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  const ask = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA);
  const five = [f.agents.b, f.agents.b2, f.agents.c, f.agents.g, f.agents.team];
  assert.equal(five.length, maxFanOut);
  for (const agentId of five) await f.target(ask, agentId);
  await assert.rejects(f.target(ask, f.agents.a), failsWith('54000', 'at most 5'));
  const owners = (await sql<{ agent_id: string; owner_id: string; state: string }>`select agent_id, owner_id, state
    from agent_message_targets where tenant_id = ${f.tenantId} and message_id = ${ask} order by agent_id`.execute(admin)).rows;
  assert.deepEqual(owners.map((row) => [row.agent_id, row.owner_id, row.state]).sort(), [
    [f.agents.b, f.ids.b, 'waiting'], [f.agents.b2, f.ids.b, 'waiting'], [f.agents.c, f.ids.c, 'waiting'],
    [f.agents.g, f.ids.g, 'waiting'], [f.agents.team, f.ids.a, 'waiting'],
  ].sort());
  // Only an Agent message has targets; a refusal names its reason.
  const person = await f.personMessage(f.ch.ab, 'a');
  await assert.rejects(f.target(person, f.agents.b), checkFails('agent message'));
  await assert.rejects(sql`update agent_message_targets set state = 'refused' where tenant_id = ${f.tenantId}
    and message_id = ${ask} and agent_id = ${f.agents.b}`.execute(admin), checkFails('agent_message_targets_refused'));
  await sql`update agent_message_targets set state = 'refused', refused_reason = 'not_accepting'
    where tenant_id = ${f.tenantId} and message_id = ${ask} and agent_id = ${f.agents.b}`.execute(admin);
});

void test('two transactions adding targets to one message at once still stop at 5', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  const ask = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA);
  for (const agentId of [f.agents.b, f.agents.b2, f.agents.c, f.agents.g]) await f.target(ask, agentId);
  // The first adds the 5th and stays open; the second must wait for it, then see 5 and be refused.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let addedOne!: () => void;
  const added = new Promise<void>((resolve) => { addedOne = resolve; });
  const first = admin.transaction().execute(async (tx) => {
    await sql`insert into agent_message_targets (tenant_id, message_id, agent_id, owner_id)
      values (${f.tenantId}, ${ask}, ${f.agents.team}, 'usr_wo55a_nobody')`.execute(tx);
    addedOne();
    await gate;
  });
  await added;
  const second = f.target(ask, f.agents.a);
  await lockWaitOf('insert into agent_message_targets');
  release();
  const [one, two] = await Promise.allSettled([first, second]);
  assert.equal(one.status, 'fulfilled');
  assert.ok(two.status === 'rejected' && failsWith('54000', 'at most 5')(two.reason), 'the 6th target is refused');
  const n = (await sql<{ n: string }>`select count(*) as n from agent_message_targets where tenant_id = ${f.tenantId}
    and message_id = ${ask}`.execute(admin)).rows[0]?.n;
  assert.equal(Number(n), 5);
});

void test('targets and ask groups: the asker and each asked Agent\'s owner read them; nobody else; the API writes none',
  async () => {
    const f = await fixture();
    const taskA = await f.task('a', f.agents.a);
    const ask = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA);
    await f.target(ask, f.agents.b);
    await f.target(ask, f.agents.c);
    const groupId = 'agg_wo55a_' + randomUUID().slice(0, 8);
    await sql`insert into agent_ask_groups (id, tenant_id, message_id, asker_task_id, expected, deadline_at)
      values (${groupId}, ${f.tenantId}, ${ask}, ${taskA}, 2, now() + interval '10 minutes')`.execute(admin);
    const read = (who: Person) => f.as(who, async (tx) => ({
      targets: (await sql<{ agent_id: string }>`select agent_id from agent_message_targets order by agent_id`.execute(tx))
        .rows.map((row) => row.agent_id),
      groups: (await sql<{ id: string }>`select id from agent_ask_groups`.execute(tx)).rows.map((row) => row.id),
    }));
    assert.deepEqual(await read('a'), { targets: [f.agents.b, f.agents.c].sort(), groups: [groupId] });
    assert.deepEqual(await read('b'), { targets: [f.agents.b], groups: [groupId] });
    assert.deepEqual(await read('c'), { targets: [f.agents.c], groups: [groupId] });
    assert.deepEqual(await read('g'), { targets: [], groups: [] });
    // Another company's session with the same people's ids sees nothing.
    const other = await withSession(db, { tenantId: f.otherTenant, userId: f.ids.a }, async (tx) =>
      (await sql`select 1 from agent_message_targets union all select 1 from agent_ask_groups`.execute(tx)).rows.length);
    assert.equal(other, 0);
    await assert.rejects(f.as('a', (tx) => sql`insert into agent_message_targets (tenant_id, message_id, agent_id, owner_id)
      values (${f.tenantId}, ${ask}, ${f.agents.g}, ${f.ids.g})`.execute(tx)), permissionDenied('agent_message_targets'));
    await assert.rejects(f.as('b', (tx) => sql`update agent_message_targets set state = 'replied'
      where tenant_id = ${f.tenantId}`.execute(tx)), permissionDenied('agent_message_targets'));
    await assert.rejects(f.as('a', (tx) => sql`update agent_ask_groups set replied = 2 where tenant_id = ${f.tenantId}`
      .execute(tx)), permissionDenied('agent_ask_groups'));
    // The merged task is set once and then never changes.
    const merged = await f.task('a', f.agents.a);
    await sql`update agent_ask_groups set merged_task_id = ${merged}, replied = 1 where tenant_id = ${f.tenantId}
      and id = ${groupId}`.execute(admin);
    const again = await f.task('a', f.agents.a);
    await assert.rejects(sql`update agent_ask_groups set merged_task_id = ${again} where tenant_id = ${f.tenantId}
      and id = ${groupId}`.execute(admin), checkFails('merged_task_id is set once'));
    await assert.rejects(sql`update agent_ask_groups set replied = 3 where tenant_id = ${f.tenantId} and id = ${groupId}`
      .execute(admin), checkFails('agent_ask_groups_replied'));
  });

// ---- settings: defaults and who writes them ------------------------------------------------------------------------

void test('defaults: a channel starts with Agent auto-speak off, an Agent starts accepting other Agents\' questions',
  async () => {
    const f = await fixture();
    const channel = (await sql<{ agent_auto_speak: boolean; agent_auto_speak_by: string | null }>`select agent_auto_speak,
      agent_auto_speak_by from channels where tenant_id = ${f.tenantId} and id = ${f.ch.ab}`.execute(admin)).rows[0];
    assert.deepEqual(channel, { agent_auto_speak: false, agent_auto_speak_by: null });
    const agent = (await sql<{ accept_agent_questions: boolean }>`select accept_agent_questions from agents
      where tenant_id = ${f.tenantId} and id = ${f.agents.b}`.execute(admin)).rows[0];
    assert.equal(agent.accept_agent_questions, true);
  });

void test('the switch on a channel is not the API role\'s to write; accept_agent_questions is the Agent owner\'s',
  async () => {
    const f = await fixture();
    // Even the channel owner (and core) cannot turn it on directly: the definer re-checks guests and audits.
    await assert.rejects(f.as('a', (tx) => sql`update channels set agent_auto_speak = true where tenant_id = ${f.tenantId}
      and id = ${f.ch.ab}`.execute(tx)), permissionDenied('channels'));
    const created = 'chn_wo55a_new_' + randomUUID().slice(0, 8);
    await assert.rejects(f.as('a', (tx) => sql`insert into channels (id, tenant_id, name, visibility, created_by,
        agent_auto_speak) values (${created}, ${f.tenantId}, ${created}, 'private', ${f.ids.a}, true)`.execute(tx)),
    refusedBy('channel_create_no_auto_speak', 'channels'));
    await f.as('a', (tx) => sql`insert into channels (id, tenant_id, name, visibility, created_by)
      values (${created}, ${f.tenantId}, ${created}, 'private', ${f.ids.a})`.execute(tx));
    // B turns their own Agent off; C cannot touch B's.
    const changed = (who: Person) => f.as(who, async (tx) => Number((await sql`update agents set accept_agent_questions = false
      where tenant_id = ${f.tenantId} and id = ${f.agents.b}`.execute(tx)).numAffectedRows));
    assert.equal(await changed('c'), 0);
    assert.equal(await changed('b'), 1);
  });

void test('a guest joining while the owner turns the switch on: the owner waits, then sees the guest', async () => {
  const f = await fixture();
  const switchOf = async () => (await sql<{ on: boolean }>`select agent_auto_speak as on from channels
    where tenant_id = ${f.tenantId} and id = ${f.ch.low}`.execute(admin)).rows[0]?.on;
  // The guest's join stays open with the switch still off; the owner's enable must wait for it, then see the guest.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let joinedOne!: () => void;
  const joined = new Promise<void>((resolve) => { joinedOne = resolve; });
  const join = admin.transaction().execute(async (tx) => {
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${f.tenantId}, ${f.ch.low}, ${f.ids.g}, 'member')`.execute(tx);
    joinedOne();
    await gate;
  });
  await joined;
  const enable = f.as('a', async (tx) => (await sql<{ outcome: string }>`select
    br_set_channel_agent_auto_speak(${f.ch.low}, true) as outcome`.execute(tx)).rows[0]?.outcome);
  try {
    await lockWaitOf('br_set_channel_agent_auto_speak');
  } finally {
    release();
  }
  await join;
  assert.equal(await enable, 'guest_present');
  assert.equal(await switchOf(), false);
});

// ---- reply tasks ---------------------------------------------------------------------------------------------------

void test('a reply task (origin a2a) carries its asker, message and ceiling, under the ceiling; the API cannot make one',
  async () => {
    const f = await fixture();
    const taskA = await f.task('a', f.agents.a);
    const ask = await f.agentMessage(f.ch.ab, 'a', f.agents.a, taskA);
    await f.task('b', f.agents.b, { origin: 'a2a', asker: f.ids.a, message: ask, ceiling: 'internal', level: 'internal' });
    await assert.rejects(f.task('b', f.agents.b, { origin: 'a2a', asker: f.ids.a, message: ask }),
      checkFails('agent_tasks_a2a_fields'));
    await assert.rejects(f.task('b', f.agents.b, { asker: f.ids.a }), checkFails('agent_tasks_a2a_fields'));
    await assert.rejects(f.task('b', f.agents.b, { origin: 'a2a', asker: f.ids.a, message: ask, ceiling: 'internal',
      level: 'confidential' }), checkFails('agent_tasks_a2a_within_ceiling'));
    // The API role: a person's task still goes in; a reply task does not.
    const insert = (origin: string, extra: { asker: string | null; message: string | null; ceiling: string | null }) =>
      f.as('b', async (tx) => {
        const handoffId = 'hnd_wo55a_' + randomUUID();
        await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
          values (${handoffId}, ${f.tenantId}, ${f.ids.b}, ${f.agents.b}, 1, '{}'::jsonb)`.execute(admin);
        await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
            request_id, origin, a2a_asker_id, a2a_message_id, a2a_data_ceiling)
          values (${'tsk_wo55a_' + randomUUID()}, ${f.tenantId}, ${handoffId}, ${f.agents.b}, ${f.ids.b}, 'cancelled', 'bridge',
            'public', ${'req_' + randomUUID()}, ${origin}, ${extra.asker}, ${extra.message}, ${extra.ceiling})`.execute(tx);
      });
    await insert('person', { asker: null, message: null, ceiling: null });
    await assert.rejects(insert('a2a', { asker: f.ids.a, message: ask, ceiling: 'public' }),
      refusedBy('task_create_not_a2a', 'agent_tasks'));
    await assert.rejects(f.as('a', (tx) => sql`update agent_tasks set a2a_data_ceiling = 'secret'
      where tenant_id = ${f.tenantId} and id = ${taskA}`.execute(tx)), permissionDenied('agent_tasks'));
    // The task's event stream takes the new event type.
    await sql`insert into task_events (tenant_id, task_id, type, payload)
      values (${f.tenantId}, ${taskA}, 'agent_message', '{}'::jsonb)`.execute(admin);
  });

// ---- br_channel_floor / br_channel_has_guest -----------------------------------------------------------------------

const floor = (f: Fixture, who: Person, channelId: string) => f.as(who, async (tx) =>
  (await sql<{ level: Level | null }>`select br_channel_floor(${channelId}) as level`.execute(tx)).rows[0]?.level);
const hasGuest = (f: Fixture, who: Person, channelId: string) => f.as(who, async (tx) =>
  (await sql<{ guest: boolean | null }>`select br_channel_has_guest(${channelId}) as guest`.execute(tx)).rows[0]?.guest);

void test('br_channel_floor: the lowest of the channel\'s level and every member\'s tier ceiling; public caps at internal',
  async () => {
    const f = await fixture();
    assert.equal(await floor(f, 'a', f.ch.ab), 'confidential', 'secret channel, core A and inner B: B\'s ceiling');
    assert.equal(await floor(f, 'b', f.ch.ab), 'confidential', 'the same for every member who asks');
    assert.equal(await floor(f, 'a', f.ch.abc), 'internal', 'outer C pulls it to internal');
    assert.equal(await floor(f, 'a', f.ch.pub), 'internal', 'public: every outer member can read it');
    assert.equal(await floor(f, 'a', f.ch.low), 'public', 'the channel\'s own level when it is lower');
    assert.equal(await floor(f, 'a', f.ch.guest), 'public', 'a guest member');
    // A member without a tier row counts as a guest.
    await sql`delete from member_tiers where tenant_id = ${f.tenantId} and user_id = ${f.ids.b}`.execute(admin);
    assert.equal(await floor(f, 'a', f.ch.low), 'public');
    assert.equal(await floor(f, 'a', f.ch.ab), 'public');
  });

void test('br_channel_floor answers only a channel the caller reads, in the caller\'s company', async () => {
  const f = await fixture();
  assert.equal(await floor(f, 'a', f.ch.bonly), null, 'B\'s private channel');
  assert.equal(await floor(f, 'c', f.ch.ab), null, 'not a member');
  assert.equal(await floor(f, 'a', f.ch.x), null, 'another company\'s channel id');
  assert.equal(await floor(f, 'a', 'chn_wo55a_missing'), null);
  const system = await withSystemTenant(db, f.tenantId, async (tx) =>
    (await sql<{ level: string | null }>`select br_channel_floor(${f.ch.ab}) as level`.execute(tx)).rows[0]?.level);
  assert.equal(system, null, 'no signed-in person');
});

void test('br_channel_has_guest: true with a guest or a tierless member, and for any channel it cannot see', async () => {
  const f = await fixture();
  assert.equal(await hasGuest(f, 'a', f.ch.ab), false);
  assert.equal(await hasGuest(f, 'a', f.ch.abc), false, 'outer is not a guest');
  assert.equal(await hasGuest(f, 'a', f.ch.guest), true);
  assert.equal(await hasGuest(f, 'g', f.ch.guest), true);
  // Fail closed: what the caller cannot see is treated as having a guest.
  assert.equal(await hasGuest(f, 'a', f.ch.bonly), true);
  assert.equal(await hasGuest(f, 'a', f.ch.x), true);
  assert.equal(await hasGuest(f, 'a', 'chn_wo55a_missing'), true);
  await sql`delete from member_tiers where tenant_id = ${f.tenantId} and user_id = ${f.ids.b}`.execute(admin);
  assert.equal(await hasGuest(f, 'a', f.ch.ab), true, 'a member without a tier');
});

// ---- br_a2a_target -------------------------------------------------------------------------------------------------

const targetOf = (f: Fixture, who: Person, agentId: string, channelId: string | null = null) => f.as(who, async (tx) =>
  (await sql<Record<string, unknown>>`select * from br_a2a_target(${agentId}, ${channelId})`.execute(tx)).rows);

void test('br_a2a_target: another owner\'s personal Agent, which agent_read hides, with only the listed fields', async () => {
  const f = await fixture();
  const visible = await f.as('a', async (tx) =>
    (await sql`select id from agents where tenant_id = ${f.tenantId} and id = ${f.agents.b}`.execute(tx)).rows.length);
  assert.equal(visible, 0, 'agent_read hides B\'s personal Agent from A');
  const rows = await targetOf(f, 'a', f.agents.b);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(),
    ['accept_agent_questions', 'channel_scope_id', 'id', 'kind', 'name', 'owner_id', 'paused'].sort());
  assert.deepEqual({ ...rows[0] }, {
    id: f.agents.b, kind: 'personal', owner_id: f.ids.b, channel_scope_id: null, accept_agent_questions: true,
    name: f.agents.b, paused: false,
  });
});

void test('br_a2a_target answers nothing for another company\'s Agent, an unknown id, or no signed-in person', async () => {
  const f = await fixture();
  assert.deepEqual(await targetOf(f, 'a', f.agents.x), []);
  assert.deepEqual(await targetOf(f, 'a', 'agt_wo55a_missing'), []);
  const system = await withSystemTenant(db, f.tenantId, async (tx) =>
    (await sql`select * from br_a2a_target(${f.agents.b}, null)`.execute(tx)).rows);
  assert.deepEqual(system, []);
  // The second company's X, asking about this company's Agent by id, gets nothing either.
  const cross = await withSession(db, { tenantId: f.otherTenant, userId: f.x }, async (tx) =>
    (await sql`select * from br_a2a_target(${f.agents.b}, null)`.execute(tx)).rows);
  assert.deepEqual(cross, []);
});

// ---- pauses --------------------------------------------------------------------------------------------------------

void test('agent_auto_pauses: each scope fills exactly its own columns', async () => {
  const f = await fixture();
  const insert = (scope: string, cols: { agent?: string; owner?: string; channel?: string }) =>
    sql`insert into agent_auto_pauses (id, tenant_id, scope, agent_id, owner_id, channel_id, paused_by)
      values (${'aps_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${scope}, ${cols.agent ?? null}, ${cols.owner ?? null},
        ${cols.channel ?? null}, ${f.ids.a})`.execute(admin);
  for (const [scope, cols] of [
    ['owner', {}], ['owner', { owner: f.ids.b, channel: f.ch.ab }],
    ['channel', {}], ['channel', { channel: f.ch.ab, owner: f.ids.b }],
    ['tenant', { owner: f.ids.b }], ['tenant', { channel: f.ch.ab }],
  ] as const) {
    await assert.rejects(insert(scope, cols), checkFails('agent_auto_pauses_scope'), `${scope} ${JSON.stringify(cols)}`);
  }
  await insert('owner', { owner: f.ids.b });
  await insert('owner', { owner: f.ids.b, agent: f.agents.b });
  await insert('channel', { channel: f.ch.ab });
  await insert('channel', { channel: f.ch.ab, agent: f.agents.b });
  await insert('tenant', {});
  await insert('tenant', { agent: f.agents.b });
  await assert.rejects(insert('tenant', {}), failsWith('23505', 'agent_auto_pauses_once'));
});

void test('pauses: the owner pauses their Agents, the channel owner a channel, core the company; br_a2a_target sees them',
  async () => {
    const f = await fixture();
    const pause = (who: Person, scope: string, cols: { agent?: string; owner?: string; channel?: string; by?: string }) =>
      f.as(who, async (tx) => {
        const id = 'aps_' + randomUUID().slice(0, 12);
        await sql`insert into agent_auto_pauses (id, tenant_id, scope, agent_id, owner_id, channel_id, paused_by)
          values (${id}, ${f.tenantId}, ${scope}, ${cols.agent ?? null}, ${cols.owner ?? null}, ${cols.channel ?? null},
            ${cols.by ?? f.ids[who]})`.execute(tx);
        return id;
      });
    const pausedFor = async (channelId: string | null = null) => (await targetOf(f, 'a', f.agents.b, channelId))[0]?.paused;
    // Not someone else's Agents, not in someone else's name, not a channel one does not own, not the company unless core.
    await assert.rejects(pause('c', 'owner', { owner: f.ids.b }), rlsRefused('agent_auto_pauses'));
    await assert.rejects(pause('c', 'owner', { owner: f.ids.c, agent: f.agents.b }), rlsRefused('agent_auto_pauses'));
    await assert.rejects(pause('b', 'owner', { owner: f.ids.b, by: f.ids.a }), rlsRefused('agent_auto_pauses'));
    await assert.rejects(pause('b', 'channel', { channel: f.ch.ab }), rlsRefused('agent_auto_pauses'));
    await assert.rejects(pause('b', 'tenant', {}), rlsRefused('agent_auto_pauses'));
    assert.equal(await pausedFor(), false);

    const own = await pause('b', 'owner', { owner: f.ids.b, agent: f.agents.b });
    assert.equal(await pausedFor(), true, 'owner scope');
    const removed = (who: Person, id: string) => f.as(who, async (tx) =>
      Number((await sql`delete from agent_auto_pauses where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx))
        .numAffectedRows));
    assert.equal(await removed('c', own), 0, 'C cannot lift B\'s pause');
    assert.equal(await removed('b', own), 1);
    assert.equal(await pausedFor(), false);

    const inChannel = await pause('a', 'channel', { channel: f.ch.ab });
    assert.equal(await pausedFor(), false, 'a channel pause only counts in that channel');
    assert.equal(await pausedFor(f.ch.ab), true, 'channel scope');
    assert.equal(await pausedFor(f.ch.abc), false);
    assert.equal(await removed('b', inChannel), 0, 'a member who does not own the channel cannot lift it');
    assert.equal(await removed('a', inChannel), 1);

    const company = await pause('a', 'tenant', {});
    assert.equal(await pausedFor(), true, 'tenant scope');
    // Who reads which pause: the person who paused, the owner concerned, the channel owner, core.
    const seen = (who: Person) => f.as(who, async (tx) =>
      (await sql<{ id: string }>`select id from agent_auto_pauses order by id`.execute(tx)).rows.map((row) => row.id));
    const mine = await pause('b', 'owner', { owner: f.ids.b });
    assert.equal(await removed('a', mine), 0, 'core cannot lift B\'s own pause');
    assert.deepEqual(await seen('b'), [mine]);
    assert.deepEqual(await seen('c'), []);
    assert.deepEqual(await seen('a'), [company, mine].sort());
    assert.equal(await removed('b', company), 0);
  });

void test('pauses: an Agent owner reads a channel or company pause on their Agent but cannot lift either', async () => {
  const f = await fixture();
  const put = (id: string, scope: string, channel: string | null) => f.as('a', (tx) => sql`insert into agent_auto_pauses
    (id, tenant_id, scope, agent_id, owner_id, channel_id, paused_by)
    values (${id}, ${f.tenantId}, ${scope}, ${f.agents.b}, null, ${channel}, ${f.ids.a})`.execute(tx));
  const inChannel = 'aps_lift_ch_' + randomUUID().slice(0, 8);
  const company = 'aps_lift_tn_' + randomUUID().slice(0, 8);
  await put(inChannel, 'channel', f.ch.ab);
  await put(company, 'tenant', null);
  const seen = await f.as('b', async (tx) => (await sql<{ id: string }>`select id from agent_auto_pauses
    where id in (${inChannel}, ${company}) order by id`.execute(tx)).rows.map((row) => row.id));
  assert.deepEqual(seen, [inChannel, company].sort());
  for (const id of [inChannel, company]) {
    const n = await f.as('b', async (tx) => Number((await sql`delete from agent_auto_pauses
      where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)).numAffectedRows));
    assert.equal(n, 0, 'B lifted ' + id);
  }
});

// ---- br_count_agent_usage ------------------------------------------------------------------------------------------

const count = (f: Fixture, who: Person, taskId: string, targets: string[] = []) => f.as(who, (tx) =>
  sql`select br_count_agent_usage(${taskId}, ${sql.val(targets)}::text[])`.execute(tx));
const countMentions = (f: Fixture, who: Person, taskId: string, mentions: number) => f.as(who, (tx) =>
  sql`select br_count_agent_mentions(${taskId}, ${mentions})`.execute(tx));
const limitHit = (detail: 'daily_limit' | 'hourly_limit') => (error: unknown) => {
  const { code, detail: got } = error as { code?: string; detail?: string };
  return code === '54000' && got === detail;
};
async function seed(f: Fixture, kind: string, subject: string, window: 'day' | 'hour', owner: string, n: number) {
  await sql`insert into agent_usage_counters (tenant_id, subject_kind, subject_id, window_kind, window_start, owner_id, count)
    values (${f.tenantId}, ${kind}, ${subject}, ${window},
      case ${window} when 'day' then date_trunc('day', now() at time zone 'Asia/Taipei') at time zone 'Asia/Taipei'
        else date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC' end, ${owner}, ${n})`.execute(admin);
}
async function counters(f: Fixture) {
  return (await sql<{ subject_kind: string; subject_id: string; window_kind: string; count: number; owner_id: string;
    taipei_midnight: boolean }>`select subject_kind, subject_id, window_kind, count, owner_id,
      (window_kind <> 'day' or (window_start at time zone 'Asia/Taipei')::time = '00:00') as taipei_midnight
    from agent_usage_counters where tenant_id = ${f.tenantId}
    order by subject_kind, subject_id, window_kind`.execute(admin)).rows;
}

void test('personal mentions share the per-Agent hourly cap even with concurrent sends', async () => {
  const f = await fixture();
  const task = await f.task('a', f.agents.a);
  const otherTask = await f.task('a', f.agents.a);
  await assert.rejects(countMentions(f, 'a', task, 1), failsWith('42501', 'not your running task'));
  await sql`update agent_tasks set status = 'running', finished_at = null where id in (${task}, ${otherTask})`.execute(admin);
  await assert.rejects(countMentions(f, 'b', task, 1), failsWith('42501', 'not your running task'));
  await countMentions(f, 'a', task, 2);
  const results = await Promise.allSettled([countMentions(f, 'a', task, 1), countMentions(f, 'a', otherTask, 1)]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  const refused = results.find(({ status }) => status === 'rejected');
  assert.ok(refused?.status === 'rejected' && limitHit('hourly_limit')(refused.reason));
  assert.deepEqual((await counters(f)).map((row) => [row.subject_kind, row.window_kind, row.count]),
    [['agent_mention', 'day', 3], ['agent_mention', 'hour', 3]]);
});

void test('personal mentions stop after ten on the Taipei day without charging a refused send', async () => {
  const f = await fixture();
  const task = await f.task('a', f.agents.a);
  await sql`update agent_tasks set status = 'running', finished_at = null where id = ${task}`.execute(admin);
  await seed(f, 'agent_mention', f.agents.a, 'day', f.ids.a, 9);
  await countMentions(f, 'a', task, 1);
  await assert.rejects(countMentions(f, 'a', task, 1), limitHit('daily_limit'));
  assert.deepEqual((await counters(f)).map((row) => [row.window_kind, row.count, row.taipei_midnight]),
    [['day', 10, true], ['hour', 1, true]]);
});

void test('the count lock: one call counts the Agent today, its owner today and this hour, the day in Asia/Taipei',
  async () => {
    const f = await fixture();
    const taskA = await f.task('a', f.agents.a);
    await count(f, 'a', taskA, [f.agents.b, f.agents.b2, f.agents.a]);
    assert.deepEqual(await counters(f), [
      { subject_kind: 'agent', subject_id: f.agents.a, window_kind: 'day', count: 1, owner_id: f.ids.a, taipei_midnight: true },
      // Asking two of B's Agents is one ask of B; asking one's own Agent is no pair.
      { subject_kind: 'asker_pair', subject_id: `${f.ids.a}>${f.ids.b}`, window_kind: 'day', count: 1, owner_id: f.ids.a,
        taipei_midnight: true },
      { subject_kind: 'asker_pair', subject_id: `${f.ids.a}>${f.ids.b}`, window_kind: 'hour', count: 1, owner_id: f.ids.a,
        taipei_midnight: true },
      { subject_kind: 'owner', subject_id: f.ids.a, window_kind: 'day', count: 1, owner_id: f.ids.a, taipei_midnight: true },
      { subject_kind: 'owner', subject_id: f.ids.a, window_kind: 'hour', count: 1, owner_id: f.ids.a, taipei_midnight: true },
    ]);
    // Only for one's own task, in one's own company, and at most 5 Agents asked at once.
    await assert.rejects(count(f, 'b', taskA), failsWith('42501', 'not your task'));
    await assert.rejects(withSession(db, { tenantId: f.otherTenant, userId: f.ids.a }, (tx) =>
      sql`select br_count_agent_usage(${taskA}, '{}'::text[])`.execute(tx)), failsWith('42501', 'not your task'));
    const six = [f.agents.b, f.agents.b2, f.agents.c, f.agents.g, f.agents.team, f.agents.a];
    await assert.rejects(count(f, 'a', taskA, six), failsWith('54000', 'at most 5'));
    // The API role reads its own counters and writes none.
    const mine = await f.as('a', async (tx) => (await sql`select 1 from agent_usage_counters`.execute(tx)).rows.length);
    assert.equal(mine, 5);
    assert.equal(await f.as('b', async (tx) => (await sql`select 1 from agent_usage_counters`.execute(tx)).rows.length), 0);
    await assert.rejects(f.as('a', (tx) => sql`update agent_usage_counters set count = 0 where tenant_id = ${f.tenantId}`
      .execute(tx)), permissionDenied('agent_usage_counters'));
  });

void test(`the count lock refuses an Agent's ${String(a2aAgentDailyLimit + 1)}th message of the day`, async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  await seed(f, 'agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - 1);
  await count(f, 'a', taskA);
  await assert.rejects(count(f, 'a', taskA), limitHit('daily_limit'));
  const agentDay = (await counters(f)).find((row) => row.subject_kind === 'agent');
  assert.equal(agentDay?.count, a2aAgentDailyLimit, 'the refused call counted nothing');
});

void test(`the count lock refuses a person's ${String(a2aOwnerDailyLimit + 1)}st Agent message of the day`, async () => {
  const f = await fixture();
  const taskB = await f.task('b', f.agents.b);
  const taskB2 = await f.task('b', f.agents.b2);
  await seed(f, 'owner', f.ids.b, 'day', f.ids.b, a2aOwnerDailyLimit - 1);
  await count(f, 'b', taskB);
  await assert.rejects(count(f, 'b', taskB2), limitHit('daily_limit'), 'another of B\'s Agents counts for B too');
});

void test(`the count lock refuses a person's ${String(a2aOwnerHourlyLimit + 1)}th Agent message in an hour`, async () => {
  const f = await fixture();
  const taskC = await f.task('c', f.agents.c);
  for (let i = 0; i < a2aOwnerHourlyLimit; i++) await count(f, 'c', taskC);
  await assert.rejects(count(f, 'c', taskC), limitHit('hourly_limit'));
});

void test(`the count lock: one asker asks one owner's Agents at most ${String(a2aAskerPairHourlyLimit)} an hour and ` +
  `${String(a2aAskerPairDailyLimit)} a day`, async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  for (let i = 0; i < a2aAskerPairHourlyLimit; i++) await count(f, 'a', taskA, [i % 2 ? f.agents.b : f.agents.b2]);
  await assert.rejects(count(f, 'a', taskA, [f.agents.b]), limitHit('hourly_limit'));
  // Another owner's Agents are still open to A, and A's own messages without a target too.
  await count(f, 'a', taskA, [f.agents.c]);
  await count(f, 'a', taskA);
  const g = await fixture();
  const taskGA = await g.task('a', g.agents.a);
  await seed(g, 'asker_pair', `${g.ids.a}>${g.ids.c}`, 'day', g.ids.a, a2aAskerPairDailyLimit - 1);
  await count(g, 'a', taskGA, [g.agents.c]);
  await assert.rejects(count(g, 'a', taskGA, [g.agents.c]), limitHit('daily_limit'));
});

void test('the count lock: company Agents share a company pool, so B filling it with one stops neither A\'s own Agent ' +
  'nor B asking A\'s personal Agent', async () => {
  const f = await fixture();
  const taskBTeam = await f.task('b', f.agents.team);
  const taskA = await f.task('a', f.agents.a);
  const taskB = await f.task('b', f.agents.b);
  await seed(f, 'owner', '@company', 'day', '@company', a2aOwnerDailyLimit - 1);
  await count(f, 'b', taskBTeam);
  await assert.rejects(count(f, 'b', taskBTeam), limitHit('daily_limit'), 'the company pool is full');
  await count(f, 'a', taskA);
  const pool = (await counters(f)).filter((row) => row.subject_kind === 'owner')
    .map(({ subject_id, window_kind, count: n, owner_id }) => ({ subject_id, window_kind, count: n, owner_id }));
  assert.deepEqual(pool, [
    { subject_id: '@company', window_kind: 'day', count: a2aOwnerDailyLimit, owner_id: '@company' },
    { subject_id: '@company', window_kind: 'hour', count: 1, owner_id: '@company' },
    { subject_id: f.ids.a, window_kind: 'day', count: 1, owner_id: f.ids.a },
    { subject_id: f.ids.a, window_kind: 'hour', count: 1, owner_id: f.ids.a },
  ].sort((x, y) => x.subject_id.localeCompare(y.subject_id) || x.window_kind.localeCompare(y.window_kind)));
  // Asked: B asking the company Agent is an ask of the company, so B may still ask A's personal Agent.
  for (let i = 0; i < a2aAskerPairHourlyLimit; i++) await count(f, 'b', taskB, [f.agents.team]);
  await assert.rejects(count(f, 'b', taskB, [f.agents.team]), limitHit('hourly_limit'));
  await count(f, 'b', taskB, [f.agents.a]);
  const pairs = (await counters(f)).filter((row) => row.subject_kind === 'asker_pair' && row.window_kind === 'hour')
    .map((row) => [row.subject_id, row.count]);
  assert.deepEqual(pairs.sort(), [[`${f.ids.b}>@company`, a2aAskerPairHourlyLimit], [`${f.ids.b}>${f.ids.a}`, 1]].sort());
  // Only core reads the pool; B reads its own counters, not the pool's.
  const read = (who: Person) => f.as(who, async (tx) => (await sql<{ subject_id: string }>`select subject_id
    from agent_usage_counters where subject_kind = 'owner' order by subject_id, window_kind`.execute(tx)).rows
    .map((row) => row.subject_id));
  assert.deepEqual(await read('a'), ['@company', '@company', f.ids.a, f.ids.a]);
  assert.deepEqual(await read('b'), [f.ids.b, f.ids.b]);
});

void test('the count lock: of two transactions racing for the last message of the day, exactly one gets it', async () => {
  const f = await fixture();
  const taskA = await f.task('a', f.agents.a);
  await seed(f, 'agent', f.agents.a, 'day', f.ids.a, a2aAgentDailyLimit - 1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let counted!: () => void;
  const firstCounted = new Promise<void>((resolve) => { counted = resolve; });
  const first = f.as('a', async (tx) => {
    await sql`select br_count_agent_usage(${taskA}, '{}'::text[])`.execute(tx);
    counted();
    await gate;
  });
  await firstCounted;
  const second = count(f, 'a', taskA);
  // The second transaction waits on the first one's counter row lock.
  await lockWaitOf('br_count_agent_usage');
  release();
  const results = await Promise.allSettled([first, second]);
  assert.equal(results[0].status, 'fulfilled');
  const lost = results[1];
  assert.equal(lost.status, 'rejected');
  assert.ok(limitHit('daily_limit')(lost.reason));
  const agentDay = (await counters(f)).find((row) => row.subject_kind === 'agent');
  assert.equal(agentDay?.count, a2aAgentDailyLimit);
});

void test('agent_limit_hits: each person reads only their own, core also the company pool\'s; the API role writes none',
  async () => {
  const f = await fixture();
  for (const p of ['a', 'b'] as const) {
    await sql`insert into agent_limit_hits (tenant_id, user_id, day, limit_kind)
      values (${f.tenantId}, ${f.ids[p]}, current_date, 'owner_daily')`.execute(admin);
  }
  await sql`insert into agent_limit_hits (tenant_id, user_id, day, limit_kind)
    values (${f.tenantId}, '@company', current_date, 'company_daily')`.execute(admin);
  const seen = (who: Person) => f.as(who, async (tx) => (await sql<{ user_id: string }>`select user_id
    from agent_limit_hits order by user_id`.execute(tx)).rows.map((row) => row.user_id));
  assert.deepEqual(await seen('a'), ['@company', f.ids.a]);
  assert.deepEqual(await seen('b'), [f.ids.b]);
  assert.deepEqual(await seen('c'), []);
  await assert.rejects(f.as('c', (tx) => sql`insert into agent_limit_hits (tenant_id, user_id, day, limit_kind)
    values (${f.tenantId}, ${f.ids.c}, current_date, 'owner_daily')`.execute(tx)), permissionDenied('agent_limit_hits'));
});

const originValues = ['person', 'schedule', 'a2a', 'staff_plan'];
const eventTypes = ['text', 'step', 'usage', 'action_request', 'handoff_request', 'engine_changed', 'text_delta',
  'level_raise_request', 'decision_request', 'agent_message', 'takeover_request', 'payment_request'];
const dispatchTypes = ['dispatch_request', 'dispatch_accept', 'dispatch_return', 'dispatch_transfer', 'dispatch_submit',
  'dispatch_redispatch', 'dispatch_review', 'dispatch_rollup_note', 'dispatch_update'];
const migrations = new URL('../migrations/', import.meta.url);
// 196 rebuilds the event types once more and adds agent_ask (its number may still change, so by name).
const typesNow = [...eventTypes, ...(readdirSync(migrations).some((name) => name.startsWith('150-')) ? dispatchTypes : []),
  ...(readdirSync(migrations).some((name) => name.endsWith('-agent-ask.sql')) ? ['agent_ask'] : [])];
const quoted = (text: string) => [...text.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]).sort();

void test('migration 119 lists every value of 088, 140 and 150, for a database where it runs after them', () => {
  const file = readFileSync(new URL('119-agent-messages.sql', migrations), 'utf8');
  const listed = (name: string) => {
    const rebuilt = [...file.matchAll(new RegExp(`ADD CONSTRAINT ${name}\\s+CHECK \\(\\w+ IN \\(([^)]*)\\)`, 'g'))];
    assert.equal(rebuilt.length, 1, name);
    return quoted(rebuilt[0][1]);
  };
  assert.deepEqual(listed('agent_tasks_origin_check'), [...originValues].sort());
  assert.deepEqual(listed('task_events_type_check'), [...eventTypes, ...dispatchTypes].sort());
});

void test('the CHECKs that 088, 119, 140 and 150 each rebuild keep every value: the last by name wins', async () => {
  const missing = async (name: string, want: string[]) => {
    const { rows } = await sql<{ def: string }>`select pg_get_constraintdef(oid) as def from pg_constraint
      where conname = ${name}`.execute(admin);
    assert.equal(rows.length, 1, name);
    const have = quoted(rows[0].def);
    return want.filter((value) => !have.includes(value));
  };
  assert.deepEqual(await missing('agent_tasks_origin_check', originValues), []);
  assert.deepEqual(await missing('task_events_type_check', typesNow), []);
});

void test('after every migration, the task event types in the tree are written; an unknown one is not', async () => {
  const f = await fixture();
  const taskId = await f.task('a', f.agents.a);
  const insert = (type: string) => sql`insert into task_events (tenant_id, task_id, type, payload)
    values (${f.tenantId}, ${taskId}, ${type}, '{}'::jsonb)`.execute(admin);
  for (const type of typesNow) await insert(type);
  await assert.rejects(insert('dispatch_unknown'), checkFails('task_events_type_check'));
});
