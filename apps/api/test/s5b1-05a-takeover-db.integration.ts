import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { takenOverNoticeText } from '@brain-ripple/contracts/a2a';
import { sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const server = openDb(adminUrl); // only to create and drop the scratch database

const scratch = 'br_s5b105a_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string) => {
  const next = new URL(value);
  next.pathname = '/' + scratch;
  return next.toString();
};
let db: ReturnType<typeof openDb>;
let admin: ReturnType<typeof openDb>;

before(async () => {
  await sql.raw('create database ' + scratch).execute(server);
  const migrated = spawnSync(process.execPath, ['--experimental-strip-types', 'src/db-cli.ts', 'migrate'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, DATABASE_MIGRATION_URL: inScratch(adminUrl) },
    encoding: 'utf8',
  });
  assert.equal(migrated.status, 0, migrated.stderr);
  db = openDb(inScratch(url));
  admin = openDb(inScratch(adminUrl));
  await world();
});
after(async () => {
  await Promise.all([db.destroy(), admin.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(server);
  await server.destroy();
});

// ---- The world: carol asks, bob is in the channel, eve is in the company but not the channel, dan left ------------

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s5b105a_' + suffix;
const people = {
  carol: 'usr_s5b105a_carol_' + suffix, bob: 'usr_s5b105a_bob_' + suffix, eve: 'usr_s5b105a_eve_' + suffix,
  dan: 'usr_s5b105a_dan_' + suffix,
};
type Who = keyof typeof people;
const room = 'chn_s5b105a_room_' + suffix;
const helper = 'agt_s5b105a_helper_' + suffix; // the company Agent (kind team)
const personal = 'agt_s5b105a_mine_' + suffix; // carol's personal Agent
const fresh = (prefix: string) => prefix + '_s5b105a_' + randomUUID().replaceAll('-', '').slice(0, 20);
const hour = '1 hour';

async function world() {
  await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-05a fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-05a fixture', ${tenantId}, now())`
    .execute(admin);
  for (const [who, id] of Object.entries(people)) {
    await admin.insertInto('user').values({ id, name: who, email: id + '@example.test', emailVerified: true }).execute();
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member',
      createdAt: new Date() }).execute();
  }
  await sql`insert into channels (id, tenant_id, name, visibility, created_by)
    values (${room}, ${tenantId}, ${'room-' + suffix}, 'private', ${people.carol})`.execute(admin);
  for (const who of ['carol', 'bob', 'dan'] as const) {
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${tenantId}, ${room}, ${people[who]}, ${who === 'carol' ? 'owner' : 'member'})`.execute(admin);
  }
  const agent = (id: string, kind: 'team' | 'personal', owner: string, home: string | null) => sql`insert into agents
    (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability, home_channel_id)
    values (${id}, ${tenantId}, ${kind}, ${kind === 'team' ? '公司助理' : '卡蘿助理'}, ${owner}, '假資料。', 'bridge',
      ${JSON.stringify({ engine: 'claude', model: '' })}::jsonb, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })}::jsonb,
      ${JSON.stringify({ summary: '整理', skills: [], examples: [] })}::jsonb, ${home})`.execute(admin);
  await agent(helper, 'team', people.carol, room);
  await agent(personal, 'personal', people.carol, null);
  // carol's Bridge, last seen an hour ago (offline) unless a test says otherwise.
  await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
    values (${fresh('brg')}, ${tenantId}, ${people.carol}, 'S5b1-05a 筆電', ${randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')}, now() - interval '1 hour')`
    .execute(admin);
}

const as = <T>(who: Who, work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: people[who] }, work);
/** Runs `work` as `who` and rolls the transaction back afterwards, so each case starts from the same rows. */
async function tryAs<T>(who: Who, work: (tx: DbTransaction) => Promise<T>): Promise<T> {
  const undo = new Error('roll back');
  let out: T | undefined;
  try {
    await as(who, async (tx) => { out = await work(tx); throw undo; });
  } catch (error) {
    if (error !== undo) throw error;
    return out as T;
  }
  throw new Error('the transaction was not rolled back');
}

/** A message in the room (FAKE row): the next seq, like insertChannelMessage. */
async function message(author: Who, kind: 'user' | 'agent_summary', body: string, topic = 'takeover') {
  const id = fresh('msg');
  await sql`with c as (update channels set last_seq = last_seq + 1 where tenant_id = ${tenantId} and id = ${room}
      returning last_seq)
    insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, origin)
    select ${id}, ${tenantId}, ${room}, c.last_seq, ${topic}, ${body}, ${people[author]}, ${kind},
      ${kind === 'agent_summary' ? 'direct' : null} from c`.execute(admin);
  return id;
}

interface TaskShape {
  status: string; asker?: Who; agent?: string; entry?: 'channel' | 'agent_dm'; hop?: number; parent?: string;
  errorKind?: string | null; claimedLocal?: boolean; localTouched?: boolean; line?: boolean;
}
/**
 * A task as a channel @ makes it (FAKE rows): the asker's @ message, the handoff (entry = that message), the task, and
 * its status message 「<asker> 交辦的工作等待中。」 recorded in status_message_id (written as admin, as 068 would).
 */
async function task(shape: TaskShape) {
  const asker = shape.asker ?? 'carol';
  const entryMessage = await message(asker, 'user', '@公司助理 整理客戶清單');
  const entry = shape.entry === 'agent_dm' ? { kind: 'agent_dm', agent_id: shape.agent ?? helper }
    : { kind: 'channel', channel_id: room, topic: 'takeover', message_id: entryMessage };
  const handoff = fresh('hnd');
  const id = fresh('tsk');
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body)
    values (${handoff}, ${tenantId}, ${people[asker]}, ${shape.agent ?? helper}, ${shape.hop ?? 1}, ${shape.parent ?? null},
      ${JSON.stringify({ entry, context: { channel_id: room, topic: 'takeover' } })}::jsonb)`.execute(admin);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
      request_id, error_kind, claimed_local, local_touched, created_at)
    values (${id}, ${tenantId}, ${handoff}, ${shape.agent ?? helper}, ${people[asker]}, ${shape.status}, 'bridge', 'internal',
      ${fresh('req')}, ${shape.errorKind ?? null}, ${shape.claimedLocal ?? false}, ${shape.localTouched ?? false},
      now() - interval '2 hours')`.execute(admin);
  let line: string | undefined;
  if (shape.line !== false) {
    line = await message(asker, 'agent_summary', asker + ' 交辦的工作等待中。');
    await sql`update agent_tasks set status_message_id = ${line} where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  }
  return { id, handoff, entryMessage, line: line ?? '' };
}

async function card(taskId: string, status: 'pending' | 'kept' | 'expired', ageMinutes = 0, asker: Who = 'carol') {
  const id = fresh('apr');
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, created_at)
    values (${id}, ${tenantId}, ${taskId}, ${helper}, ${people[asker]}, '寄信', '假資料', ${status},
      now() - make_interval(mins => ${ageMinutes}))`.execute(admin);
  return id;
}

interface Begin {
  outcome: string; task_id: string | null; asker_id: string | null; agent_id: string | null; channel_id: string | null;
  topic: string | null; entry_message_id: string | null; reason: string | null;
  stopped_tasks: { id: string; agent_id: string; from: string }[] | null;
  stopped_approvals: { id: string; origin_user_id: string; from: string }[] | null;
  stopped_decision_cards: { id: string; origin_user_id: string }[] | null;
  stopped_level_raises: unknown[] | null;
  stopped_takeovers: { id: string; origin_user_id: string; task_id: string }[] | null;
  stopped_lines: { message_id: string; channel_id: string }[] | null;
}
const begin = async (tx: DbTransaction, messageId: string, wait = hour): Promise<Begin | undefined> =>
  (await sql<Begin>`select * from br_takeover_begin(${messageId}, ${wait}::interval)`.execute(tx)).rows[0];
/** B's new task, created in this transaction as dispatchDirect would (entry = the same @ message). */
async function newTask(tx: DbTransaction, who: Who, entryMessage: string, agent = helper) {
  const handoff = fresh('hnd');
  const id = fresh('tsk');
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoff}, ${tenantId}, ${people[who]}, ${agent}, 1,
      ${JSON.stringify({ entry: { kind: 'channel', channel_id: room, topic: 'takeover', message_id: entryMessage } })}::jsonb)`
    .execute(tx);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
    values (${id}, ${tenantId}, ${handoff}, ${agent}, ${people[who]}, 'waiting_bridge', 'bridge', 'internal', ${fresh('req')})`
    .execute(tx);
  return id;
}
const notice = async (tx: DbTransaction, old: string) => (await sql<{ id: string | null }>`select
  br_takeover_notice(${old}) as id`.execute(tx)).rows[0]?.id ?? null;
const link = (tx: DbTransaction, oldId: string, newId: string, reason: string) =>
  sql`select br_takeover_link(${oldId}, ${newId}, ${reason})`.execute(tx);
async function row(id: string) {
  const found = (await sql<{ status: string; error_kind: string | null; taken_over_by: string | null;
    taken_over_task_id: string | null; taken_over_from_task_id: string | null; taken_over_from_user_id: string | null;
    result_message_id: string | null }>`select status, error_kind, taken_over_by, taken_over_task_id,
    taken_over_from_task_id, taken_over_from_user_id, result_message_id from agent_tasks
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  assert.ok(found, 'the task exists');
  return found;
}
const body = async (messageId: string) => (await sql<{ body: string }>`select body from messages
  where tenant_id = ${tenantId} and id = ${messageId}`.execute(admin)).rows[0]?.body;

const columns = ['result_message_id', 'taken_over_by', 'taken_over_task_id', 'taken_over_from_task_id',
  'taken_over_from_user_id'] as const;

// ---- 14: the five columns ---------------------------------------------------------------------------------------

void test('the app role cannot write the five takeover columns', async () => {
  const own = await task({ status: 'failed' });
  for (const column of columns) {
    await assert.rejects(as('carol', (tx) => sql`update agent_tasks set ${sql.ref(column)} = ${people.bob}
      where tenant_id = ${tenantId} and id = ${own.id}`.execute(tx)), { code: '42501' }, column);
  }
  assert.deepEqual(await row(own.id), { status: 'failed', error_kind: null, taken_over_by: null, taken_over_task_id: null,
    taken_over_from_task_id: null, taken_over_from_user_id: null, result_message_id: null });
});

void test('an insert carries none of the takeover columns, and each is written once', async () => {
  for (const column of columns) {
    // An insert with the column set: refused for anyone (here the admin, past every grant).
    const source = await task({ status: 'failed', line: false });
    await assert.rejects(admin.transaction().execute(async (tx) => {
      await sql`create temp table copied on commit drop as select * from agent_tasks where tenant_id = ${tenantId}
        and id = ${source.id}`.execute(tx);
      await sql`update copied set id = ${fresh('tsk')}, ${sql.ref(column)} = ${fresh('msg')}`.execute(tx);
      await sql`insert into agent_tasks select * from copied`.execute(tx);
    }), { code: '42501' }, column + ' on insert');
    // The first write goes through (the functions write it once); changing or clearing it afterwards does not.
    const target = await task({ status: 'failed', line: false });
    await sql`update agent_tasks set ${sql.ref(column)} = ${fresh('msg')} where tenant_id = ${tenantId}
      and id = ${target.id}`.execute(admin);
    await assert.rejects(sql`update agent_tasks set ${sql.ref(column)} = ${fresh('msg')} where tenant_id = ${tenantId}
      and id = ${target.id}`.execute(admin), { code: '42501' }, column + ' changed');
    await assert.rejects(sql`update agent_tasks set ${sql.ref(column)} = null where tenant_id = ${tenantId}
      and id = ${target.id}`.execute(admin), { code: '42501' }, column + ' cleared');
  }
});

// ---- 21: no stop without the checks -------------------------------------------------------------------------------

void test('the app role cannot call the shared card-ending functions', async () => {
  const stuck = await task({ status: 'cancelled', errorKind: 'rejected', line: false });
  const pending = await card(stuck.id, 'pending');
  for (const fn of ['br_stop_approval_rows', 'br_stop_decision_card_rows', 'br_stop_level_raise_rows',
    'br_stop_takeover_rows']) {
    await assert.rejects(as('bob', (tx) => sql`select * from ${sql.raw(fn)}(${[stuck.id]}::text[])`.execute(tx)),
      { code: '42501' }, fn);
  }
  assert.equal((await sql<{ status: string }>`select status from approvals where tenant_id = ${tenantId}
    and id = ${pending}`.execute(admin)).rows[0]?.status, 'pending');
});

void test('br_takeover_link links only a takeover of this transaction', async () => {
  // A positive control first: begin, a new task, link, in one transaction.
  const control = await task({ status: 'failed' });
  await tryAs('bob', async (tx) => {
    assert.equal((await begin(tx, control.line))?.outcome, 'taken_over');
    await link(tx, control.id, await newTask(tx, 'bob', control.entryMessage), 'failed');
  });
  // The old task was stopped by a takeover in an earlier transaction (and never linked): its updated_at is not now().
  const earlier = await task({ status: 'failed' });
  await sql`update agent_tasks set status = 'cancelled', error_kind = 'other', error_message = '已由同事接手。',
    updated_at = now() - interval '1 minute' where tenant_id = ${tenantId} and id = ${earlier.id}`.execute(admin);
  await assert.rejects(tryAs('bob', async (tx) => {
    await link(tx, earlier.id, await newTask(tx, 'bob', earlier.entryMessage), 'failed');
  }), { code: '42501' }, 'stopped before this transaction');
  // The new task was created before this transaction.
  const old = await task({ status: 'failed' });
  const before = await as('bob', (tx) => newTask(tx, 'bob', old.entryMessage));
  await sql`update agent_tasks set created_at = now() - interval '1 minute' where tenant_id = ${tenantId}
    and id = ${before}`.execute(admin);
  await assert.rejects(tryAs('bob', async (tx) => {
    assert.equal((await begin(tx, old.line))?.outcome, 'taken_over');
    await link(tx, old.id, before, 'failed');
  }), { code: '42501' }, 'a new task from before');
  // Another @ message.
  const other = await message('carol', 'user', '@公司助理 另一件事');
  await assert.rejects(tryAs('bob', async (tx) => {
    assert.equal((await begin(tx, old.line))?.outcome, 'taken_over');
    await link(tx, old.id, await newTask(tx, 'bob', other), 'failed');
  }), { code: '42501' }, 'another @ message');
  // Not a takeover code.
  await assert.rejects(tryAs('bob', async (tx) => {
    assert.equal((await begin(tx, old.line))?.outcome, 'taken_over');
    await link(tx, old.id, await newTask(tx, 'bob', old.entryMessage), 'because');
  }), { code: '22023' }, 'unknown reason');
  assert.equal((await row(old.id)).status, 'failed');
});

// ---- 1, 6, 7: a takeover --------------------------------------------------------------------------------------------

void test('a colleague takes over a stuck channel task: stopped, cards ended, linked, line rewritten', async () => {
  const stuck = await task({ status: 'waiting_bridge' });
  const child = await task({ status: 'running', hop: 2, parent: stuck.id, line: false });
  const lined = await task({ status: 'queued', hop: 2, parent: stuck.id });
  const local = await task({ status: 'running', hop: 2, parent: stuck.id, localTouched: true });
  const pending = await card(stuck.id, 'pending');
  const kept = await card(stuck.id, 'kept');
  const childCard = await card(child.id, 'pending');
  const raise = fresh('lvr');
  await sql`insert into level_raises (id, tenant_id, task_id, agent_id, origin_user_id, from_level, to_level, reason)
    values (${raise}, ${tenantId}, ${stuck.id}, ${helper}, ${people.carol}, 'A0', 'A1', '請求較高動作等級')`.execute(admin);
  const decision = fresh('dcc');
  await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, due_at)
    values (${decision}, ${tenantId}, ${stuck.id}, ${helper}, ${people.carol}, '選哪個？', '["甲","乙"]'::jsonb,
      now() + interval '1 day')`.execute(admin);
  // waiting 「請你接手」 cards end with their tasks, the sub-task's too; one carol answered stays answered.
  const handCard = async (taskId: string) => {
    const id = fresh('tko');
    await sql`insert into takeovers (id, tenant_id, task_id, agent_id, origin_user_id, requested_by_bridge, reason,
        site_origin, note, expires_at)
      values (${id}, ${tenantId}, ${taskId}, ${helper}, ${people.carol}, 'brg_fake', 'sign_in', 'https://fake.example',
        '假資料', now())`.execute(admin);
    return id;
  };
  const answered = await handCard(stuck.id);
  await sql`update takeovers set state = 'done' where tenant_id = ${tenantId} and id = ${answered}`.execute(admin);
  const hand = await handCard(stuck.id);
  const childHand = await handCard(child.id);
  // carol cannot put the takeover word on her own line while nobody took the task over.
  assert.deepEqual((await as('carol', (tx) => sql`select * from br_set_task_status_message(${stuck.id}, 'taken_over')`
    .execute(tx))).rows, []);

  const { started, created } = await as('bob', async (tx) => {
    const started = await begin(tx, stuck.line);
    assert.ok(started);
    const created = await newTask(tx, 'bob', stuck.entryMessage);
    await link(tx, stuck.id, created, started.reason ?? '');
    assert.equal((await sql`select * from br_set_task_status_message(${stuck.id}, 'taken_over')`.execute(tx)).rows.length, 1);
    // bob writes carol's one 幕僚 line, once; the task he did not take over gets none.
    assert.match((await notice(tx, stuck.id)) ?? '', /^stm_/);
    assert.equal(await notice(tx, stuck.id), null, 'once per task');
    assert.equal(await notice(tx, child.id), null, 'a sub-task is not the one taken over');
    return { started, created };
  });
  assert.deepEqual((await sql<{ owner_id: string; role: string; body: string; task_id: string }>`select owner_id, role,
    body, task_id from staff_messages where tenant_id = ${tenantId} and task_id = ${stuck.id}`.execute(admin)).rows,
  [{ owner_id: people.carol, role: 'staff', body: takenOverNoticeText('bob', `room-${suffix}`),
    task_id: stuck.id }]);
  assert.deepEqual({ ...started, stopped_approvals: undefined }, {
    outcome: 'taken_over', task_id: stuck.id, asker_id: people.carol, agent_id: helper, channel_id: room, topic: 'takeover',
    entry_message_id: stuck.entryMessage, reason: 'bridge_offline',
    stopped_tasks: [{ id: stuck.id, agent_id: helper, from: 'waiting_bridge' }, ...[
      { id: child.id, agent_id: helper, from: 'running' }, { id: lined.id, agent_id: helper, from: 'queued' },
      { id: local.id, agent_id: helper, from: 'running' }].sort((a, b) => (a.id < b.id ? -1 : 1))],
    stopped_approvals: undefined, stopped_decision_cards: [{ id: decision, origin_user_id: people.carol }],
    stopped_level_raises: [{ id: raise, origin_user_id: people.carol, task_id: stuck.id, from_level: 'A0', to_level: 'A1' }],
    stopped_takeovers: [{ id: hand, origin_user_id: people.carol, task_id: stuck.id },
      { id: childHand, origin_user_id: people.carol, task_id: child.id }].sort((a, b) => (a.id < b.id ? -1 : 1)),
    stopped_lines: [{ message_id: lined.line, channel_id: room }],
  });
  assert.deepEqual(new Map((await sql<{ id: string; state: string; resolved_by: string | null }>`select id, state, resolved_by
    from takeovers where tenant_id = ${tenantId} and task_id in (${stuck.id}, ${child.id})`.execute(admin)).rows
    .map((item) => [item.id, item.state + ' ' + (item.resolved_by ?? '-')])),
  new Map([[hand, `cancelled ${people.bob}`], [childHand, `cancelled ${people.bob}`], [answered, 'done -']]));
  assert.deepEqual((await sql<{ status: string; decided: boolean }>`select status, decided_at is not null as decided
    from level_raises where tenant_id = ${tenantId} and id = ${raise}`.execute(admin)).rows,
  [{ status: 'expired', decided: true }]);
  assert.equal(await body(lined.line), 'carol 交辦的工作已取消。');
  assert.equal(await body(local.line), 'carol 交辦的工作等待中。');
  assert.deepEqual(new Map(started.stopped_approvals?.map((item) => [item.id, item.from])),
    new Map([[pending, 'pending'], [kept, 'kept'], [childCard, 'pending']]));
  assert.deepEqual(await row(stuck.id), { status: 'cancelled', error_kind: 'other', taken_over_by: people.bob,
    taken_over_task_id: created, taken_over_from_task_id: null, taken_over_from_user_id: null, result_message_id: null });
  assert.equal((await row(child.id)).status, 'cancelled');
  assert.deepEqual(await row(created), { status: 'waiting_bridge', error_kind: null, taken_over_by: null,
    taken_over_task_id: null, taken_over_from_task_id: stuck.id, taken_over_from_user_id: people.carol, result_message_id: null });
  const cards = (await sql<{ status: string; decided_by: string | null }>`select status, decided_by from approvals
    where tenant_id = ${tenantId} and id in (${pending}, ${kept}, ${childCard})`.execute(admin)).rows;
  assert.deepEqual(cards, [1, 2, 3].map(() => ({ status: 'stopped', decided_by: people.bob })));
  assert.equal((await sql<{ status: string }>`select status from decision_cards where tenant_id = ${tenantId}
    and id = ${decision}`.execute(admin)).rows[0]?.status, 'stopped');
  assert.equal(await body(stuck.line), 'carol 交辦的工作已由 bob 接手。');

  // Taken over once: a second press is refused, by anyone; carol cannot change the line any more, bob only to it.
  assert.equal((await tryAs('bob', (tx) => begin(tx, stuck.line)))?.outcome, 'not_allowed');
  assert.equal((await tryAs('dan', (tx) => begin(tx, stuck.line)))?.outcome, 'not_allowed');
  assert.deepEqual((await as('carol', (tx) => sql`select * from br_set_task_status_message(${stuck.id}, 'cancelled')`
    .execute(tx))).rows, []);
  assert.deepEqual((await as('bob', (tx) => sql`select * from br_set_task_status_message(${stuck.id}, 'failed')`
    .execute(tx))).rows, []);
  assert.equal(await body(stuck.line), 'carol 交辦的工作已由 bob 接手。');
});

// ---- 23: the asker's 幕僚 line ----------------------------------------------------------------------------------------

void test('only the taker writes the asker\'s notice line, and only in the takeover transaction', async () => {
  const stuck = await task({ status: 'waiting_bridge' });
  await as('bob', async (tx) => {
    const started = await begin(tx, stuck.line);
    assert.ok(started);
    await link(tx, stuck.id, await newTask(tx, 'bob', stuck.entryMessage), started.reason ?? '');
  });
  // No line yet, so each refusal below is the check itself, not the once-per-task guard.
  assert.equal(await as('bob', (tx) => notice(tx, stuck.id)), null, 'a later transaction');
  // carol (the asker) can move updated_at to now(), but she did not take the task over.
  assert.equal(await as('carol', async (tx) => {
    await sql`update agent_tasks set updated_at = now() where tenant_id = ${tenantId} and id = ${stuck.id}`.execute(tx);
    return notice(tx, stuck.id);
  }), null, 'the asker');
  assert.equal(await as('dan', (tx) => notice(tx, stuck.id)), null, 'a third colleague');
  assert.equal(Number((await sql<{ n: string }>`select count(*) as n from staff_messages where tenant_id = ${tenantId}
    and task_id = ${stuck.id}`.execute(admin)).rows[0]?.n), 0);
});

// ---- 1, 19, 20: the four cases --------------------------------------------------------------------------------------

void test('each of the four cases can be taken over, from the status message or the result summary', async () => {
  const reasonOf = async (who: Who, messageId: string, wait = hour) => (await tryAs(who, (tx) => begin(tx, messageId, wait)))?.reason;

  const failed = await task({ status: 'failed' });
  assert.equal(await reasonOf('bob', failed.line), 'failed', 'failed, from the status message');

  // Failed straight away (no status message): the result summary carol posted, recorded once by her.
  const direct = await task({ status: 'failed', line: false });
  const summary = await message('carol', 'agent_summary', 'carol 交辦的工作失敗。');
  assert.equal((await as('carol', (tx) => sql<{ ok: boolean }>`select br_set_task_result_message_id(${direct.id},
    ${summary}) as ok`.execute(tx))).rows[0]?.ok, true);
  assert.equal(await reasonOf('bob', summary), 'failed', 'failed, from the result summary');

  const offline = await task({ status: 'waiting_bridge' });
  assert.equal(await reasonOf('bob', offline.line), 'bridge_offline');

  // dan asked, then left the workspace (his member row is gone; the task was not updated yet).
  const left = await task({ status: 'running', asker: 'dan' });
  await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people.dan}`.execute(admin);
  try {
    assert.equal(await reasonOf('bob', left.line), 'asker_left');
  } finally {
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people.dan, role: 'member',
      createdAt: new Date() }).execute();
  }

  const waiting = await task({ status: 'awaiting_approval' });
  await card(waiting.id, 'pending', 61);
  assert.equal(await reasonOf('bob', waiting.line), 'approval_wait', 'a card older than the threshold');
  assert.equal(await reasonOf('bob', waiting.line, '15 minutes'), 'approval_wait', 'the lowest threshold');

  const expired = await task({ status: 'cancelled', errorKind: 'timeout' });
  await card(expired.id, 'expired', 24 * 60);
  assert.equal(await reasonOf('bob', expired.line), 'approval_wait', 'cancelled by the card expiry');

  // The threshold is the server's setting, 15 minutes to 23 hours.
  for (const wait of ['14 minutes 59 seconds', '23 hours 1 second']) {
    await assert.rejects(tryAs('bob', (tx) => begin(tx, waiting.line, wait)), { code: '22023' }, wait);
  }
});

// ---- 2, 3, 4, 5, 19: everything else is refused ------------------------------------------------------------------

void test('everything else is refused, with one of two codes and nothing changed', async () => {
  const cases: [string, Who, () => Promise<{ id?: string; press: string }>, string][] = [
    ['no task behind the message', 'bob', async () => ({ press: await message('carol', 'agent_summary', 'carol 交辦的工作失敗。') }),
      'not_found'],
    ['an unknown id', 'bob', () => Promise.resolve({ press: 'msg_nope' }), 'not_found'],
    ...(['queued', 'running', 'waiting_quota', 'awaiting_decision', 'on_hold', 'succeeded', 'stopped', 'blocked_policy']
      .map((status) => [status, 'bob', async () => { const t = await task({ status }); return { id: t.id, press: t.line }; },
        'not_allowed'] as [string, Who, () => Promise<{ id: string; press: string }>, string])),
    ['cancelled by the asker', 'bob', async () => {
      const t = await task({ status: 'cancelled', errorKind: 'rejected' }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['cancelled as timeout without an expired card', 'bob', async () => {
      const t = await task({ status: 'cancelled', errorKind: 'timeout' }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['waiting for a Bridge seen 5 seconds ago', 'bob', async () => {
      const t = await task({ status: 'waiting_bridge' });
      await sql`update bridges set last_seen_at = now() - interval '5 seconds' where tenant_id = ${tenantId}
        and owner_id = ${people.carol}`.execute(admin);
      return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['a card that waited 59 minutes', 'bob', async () => {
      const t = await task({ status: 'awaiting_approval' }); await card(t.id, 'pending', 59); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['the asker herself', 'carol', async () => { const t = await task({ status: 'failed' }); return { id: t.id, press: t.line }; },
      'not_allowed'],
    ['someone outside the channel', 'eve', async () => {
      const t = await task({ status: 'failed' }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['a personal Agent', 'bob', async () => {
      const t = await task({ status: 'failed', agent: personal }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['a 幕僚 dispatch (hop-2 root)', 'bob', async () => {
      const t = await task({ status: 'failed', hop: 2 }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['an Agent DM task', 'bob', async () => {
      const t = await task({ status: 'failed', entry: 'agent_dm' }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['a claimed_local task', 'bob', async () => {
      const t = await task({ status: 'failed', claimedLocal: true }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['a local_touched task', 'bob', async () => {
      const t = await task({ status: 'failed', localTouched: true }); return { id: t.id, press: t.line };
    }, 'not_allowed'],
    ['a removed status message', 'bob', async () => {
      const t = await task({ status: 'failed' });
      await sql`update messages set deleted_at = now(), deleted_by = 'author', body = '' where tenant_id = ${tenantId}
        and id = ${t.line}`.execute(admin);
      return { id: t.id, press: t.line };
    }, 'not_found'],
  ];
  for (const [why, who, make, expected] of cases) {
    const { id, press } = await make();
    const before = id ? await row(id) : undefined;
    const got = await as(who, (tx) => begin(tx, press));
    assert.deepEqual(got, { outcome: expected, task_id: null, asker_id: null, agent_id: null, channel_id: null, topic: null,
      entry_message_id: null, reason: null, stopped_tasks: null, stopped_approvals: null, stopped_decision_cards: null,
      stopped_level_raises: null, stopped_takeovers: null, stopped_lines: null }, why);
    if (id) assert.deepEqual(await row(id), before, why + ': unchanged');
  }
  await sql`update bridges set last_seen_at = now() - interval '1 hour' where tenant_id = ${tenantId}`.execute(admin);
});

// ---- The result summary pointer -------------------------------------------------------------------------------------

void test('the result summary is recorded once, for the asker\'s own ended task, from her own summary in its channel', async () => {
  const record = async (who: Who, taskId: string, messageId: string) => (await as(who, (tx) =>
    sql<{ ok: boolean }>`select br_set_task_result_message_id(${taskId}, ${messageId}) as ok`.execute(tx))).rows[0]?.ok;
  const ended = await task({ status: 'failed', line: false });
  const open = await task({ status: 'running', line: false });
  const withLine = await task({ status: 'failed' });
  const summary = await message('carol', 'agent_summary', 'carol 交辦的工作失敗。');
  const refused: [string, Who, string, string][] = [
    ['someone else\'s task', 'bob', ended.id, summary],
    ['a task still open', 'carol', open.id, summary],
    ['a person\'s message', 'carol', ended.id, await message('carol', 'user', '失敗了')],
    ['another author', 'carol', ended.id, await message('bob', 'agent_summary', 'bob 交辦的工作失敗。')],
    ['another task\'s status message', 'carol', ended.id, withLine.line],
  ];
  for (const [why, who, taskId, messageId] of refused) assert.equal(await record(who, taskId, messageId), false, why);
  assert.equal((await row(ended.id)).result_message_id, null);
  assert.equal(await record('carol', ended.id, summary), true);
  assert.equal(await record('carol', ended.id, await message('carol', 'agent_summary', 'carol 交辦的工作失敗。')), false,
    'written once');
  assert.equal(await record('carol', withLine.id, summary), false, 'another task\'s result summary');
  assert.equal((await row(ended.id)).result_message_id, summary);
});
