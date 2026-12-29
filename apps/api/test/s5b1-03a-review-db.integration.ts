import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Tx = Parameters<Parameters<typeof withSession>[2]>[0];
interface Party { kind: 'user' | 'agent'; id: string }
interface CardRow {
  status: string; assignee_kind: string; assignee_id: string; version: number; submitted_at: Date | null;
  auto_accept_at: Date | null; reviewer_kind: string | null; reviewer_id: string | null; review_asked_origin_at: Date | null;
  redo_count: number; accepted_by_kind: string | null; accepted_by_id: string | null; accepted_at: Date | null;
}

/** A workspace of fake inner members. */
async function fixture(names: string[]) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b103a_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s5b103a_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-03a fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-03a fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  const tier = (name: string, to: 'outer' | 'guest') => sql`update member_tiers
    set tier = ${to}, updated_at = now() - interval '10 days'
    where tenant_id = ${tenantId} and user_id = ${ids[name]}`.execute(admin);
  /** As the app role signed in as `name`. A refused statement rejects with its Postgres error. */
  const as = <T>(name: string, work: (tx: Tx) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
  /** As the app role with the company only: the 72-hour job. */
  const system = <T>(work: (tx: Tx) => Promise<T>) => withSystemTenant(db, tenantId, work);
  /** A team Agent owned by `owner`. */
  const agent = async (owner: string) => {
    const channel = 'chn_' + randomUUID();
    const id = 'agt_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, 'team', ${'派工 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, 'inner')`
      .execute(admin);
    return id;
  };
  const item = async (owner: string, level = 'internal') => {
    const id = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${id}, ${tenantId}, '驗收測試', '', ${ids[owner]}, 'open', ${ids[owner]}, ${level})`.execute(admin);
    return id;
  };
  /** An open task of `agentId` that `asker` asked: where that Agent may dispatch for someone who is not its owner. */
  const task = async (agentId: string, asker: string, level: string) => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        task: { title: '派工測試', instructions: '派工測試', expected_output: '' }, context: { message_ids: [], source_ids: [] } })}::jsonb)`
      .execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids[asker]}, 'running', 'bridge', ${level},
        ${'req_' + id.slice(4)})`.execute(admin);
    return id;
  };
  const card = async (asker: string, to: string, options: { byAgent?: string; parent?: string; level?: string } = {}) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    const level = options.level ?? 'internal';
    const workItem = await item(asker, level);
    const [dispatcherKind, dispatcherId] = options.byAgent === undefined ? ['user', ids[asker]] : ['agent', options.byAgent];
    const [toKind, toId] = to.startsWith('agt_') ? ['agent', to] : ['user', ids[to]];
    const owned = options.byAgent === undefined || (await sql<{ owner_id: string }>`select owner_id from agents
      where tenant_id = ${tenantId} and id = ${options.byAgent}`.execute(admin)).rows[0]?.owner_id === ids[asker];
    const parentTask = owned || options.byAgent === undefined ? null : await task(options.byAgent, asker, level);
    await as(asker, (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
        assignee_kind, assignee_id, origin_user_id, parent_work_item_id, data_level, reason, expected_output, status, handler_ids, auto,
        parent_task_id)
      values (${id}, ${tenantId}, ${workItem}, ${dispatcherKind}, ${dispatcherId}, ${toKind}, ${toId}, ${ids[asker]},
        ${options.parent ?? null}, ${level}, '請幫忙整理', '一份摘要', 'pending', ${sql`array[${toKind + ':' + toId}]`}, false,
        ${parentTask})`.execute(tx));
    return id;
  };
  const row = async (id: string) =>
    (await sql<CardRow>`select * from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  const set = (who: string, id: string, columns: ReturnType<typeof sql>) =>
    as(who, (tx) => sql`update dispatch_cards set ${columns} where id = ${id}`.execute(tx));
  const event = (tx: Tx, id: string, type: string, actor: Party, note: string | null = null) =>
    sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
      values (${'dce_' + randomUUID().slice(0, 12)}, ${tenantId}, ${id}, ${type}, ${actor.kind}, ${actor.id}, ${note})`.execute(tx);
  const user = (name: string): Party => ({ kind: 'user', id: ids[name] });
  /** `who` (the executor, or the owner of an executing Agent) starts and submits with a summary. */
  const submit = async (who: string, id: string, by: Party = user(who), summary = '整理好了：三點結論') => {
    await set(who, id, sql`status = 'in_progress'`);
    await as(who, async (tx) => {
      await event(tx, id, 'submitted', by, summary);
      await sql`update dispatch_cards set status = 'submitted' where id = ${id}`.execute(tx);
    });
  };
  const accept = (who: string, id: string, by: Party = user(who)) => as(who, async (tx) => {
    await sql`update dispatch_cards set status = 'done' where id = ${id}`.execute(tx);
    await event(tx, id, 'reviewed', by);
    await sql`select br_dispatch_archive(${id})`.execute(tx);
  });
  /** The empty rollup of `parent`, as an acceptance makes it; writing its note as `who`, and what is stored. */
  const rollup = async (parent: string) => {
    await sql`insert into dispatch_rollups (id, tenant_id, parent_work_item_id)
      values (${'drl_' + randomUUID()}, ${tenantId}, ${parent})`.execute(admin);
    return {
      write: (who: string, by: Party | null, text: string | null) => as(who, (tx) => sql`update dispatch_rollups
        set note = ${text}, note_by_kind = ${by?.kind ?? null}, note_by_id = ${by?.id ?? null}
        where parent_work_item_id = ${parent}`.execute(tx)),
      stored: async () => (await sql<{ note: string | null; note_by_kind: string | null; note_by_id: string | null; version: number }>`
        select note, note_by_kind, note_by_id, version from dispatch_rollups
        where tenant_id = ${tenantId} and parent_work_item_id = ${parent}`.execute(admin)).rows[0],
    };
  };
  return { tenantId, ids, tier, as, system, agent, item, card, row, set, event, user, submit, accept, rollup };
}

const refused = (work: Promise<unknown>, code: string) => assert.rejects(work, { code });
const count = async (tx: Tx, table: string) =>
  Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)}`.execute(tx)).rows[0].n);
const autoAccept = async (tx: Tx, id: string) =>
  (await sql<{ done: boolean }>`select br_dispatch_auto_accept(${id}) as done`.execute(tx)).rows[0].done;
const due = async (tx: Tx) =>
  (await sql<{ id: string }>`select br_dispatch_auto_accept_due(200) as id`.execute(tx)).rows.map((item) => item.id);
/** As the owner: the card was submitted `minutes` ago (both times move together, as the CHECKs want). */
const submittedAgo = (tenantId: string, id: string, minutes: number) => sql`update dispatch_cards
  set submitted_at = now() - make_interval(mins => ${minutes}), auto_accept_at = now() - make_interval(mins => ${minutes}) + interval '72 hours'
  where tenant_id = ${tenantId} and id = ${id}`.execute(admin);

void test('submit names who dispatched as the reviewer, and never the executor', async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const byPerson = await f.card('asker', 'doer');
  await f.submit('doer', byPerson);
  const person = await f.row(byPerson);
  assert.deepEqual([person.status, person.reviewer_kind, person.reviewer_id], ['submitted', 'user', f.ids.asker]);
  const boss = await f.agent('owner');
  const byAgent = await f.card('asker', 'doer', { byAgent: boss });
  await f.submit('doer', byAgent);
  const reviewed = await f.row(byAgent);
  assert.deepEqual([reviewed.status, reviewed.reviewer_kind, reviewed.reviewer_id], ['submitted', 'agent', boss]);
  // The dispatching Agent sends a returned card to itself: when it submits, the asker reviews, not the Agent.
  const loop = await f.card('asker', 'doer', { byAgent: boss });
  await f.set('doer', loop, sql`status = 'returned'`);
  await f.set('owner', loop, sql`status = 'pending', assignee_kind = 'agent', assignee_id = ${boss}`);
  await f.submit('owner', loop, { kind: 'agent', id: boss });
  const self = await f.row(loop);
  assert.deepEqual([self.status, self.assignee_id, self.reviewer_kind, self.reviewer_id], ['submitted', boss, 'user', f.ids.asker]);
  const named = await f.card('asker', 'doer');
  await f.set('doer', named, sql`status = 'in_progress'`);
  await f.set('doer', named, sql`status = 'submitted', reviewer_kind = 'user', reviewer_id = ${f.ids.doer}`);
  assert.deepEqual([(await f.row(named)).reviewer_kind, (await f.row(named)).reviewer_id], ['user', f.ids.asker]);
  await refused(f.set('asker', named, sql`reviewer_id = ${f.ids.doer}`), '23514');
});

void test('only the current reviewer accepts or sends the work back', async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  await refused(f.as('doer', async (tx) => {
    await f.event(tx, id, 'redo', f.user('doer'), '我想再改一下');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${id}`.execute(tx);
  }), '42501');
  assert.equal((await f.row(id)).status, 'submitted');
  // An Agent's card handed to the asker: the Agent's owner no longer accepts it (091 alone would let them).
  const boss = await f.agent('owner');
  const asked = await f.card('asker', 'doer', { byAgent: boss });
  await f.submit('doer', asked);
  const before = await f.row(asked);
  await refused(f.set('doer', asked, sql`reviewer_kind = 'user', reviewer_id = ${f.ids.asker}`), '42501');
  await f.set('owner', asked, sql`reviewer_kind = 'user', reviewer_id = ${f.ids.asker}`);
  const handed = await f.row(asked);
  assert.deepEqual([handed.reviewer_kind, handed.reviewer_id], ['user', f.ids.asker]);
  assert.ok(handed.review_asked_origin_at !== null);
  assert.equal(handed.auto_accept_at?.getTime(), before.auto_accept_at?.getTime(), 'asking the asker keeps the 72 hours');
  await refused(f.set('asker', asked, sql`reviewer_kind = 'agent', reviewer_id = ${boss}`), '23514');
  await refused(f.set('owner', asked, sql`status = 'done'`), '42501');
  await f.accept('asker', asked);
  const done = await f.row(asked);
  assert.deepEqual([done.status, done.accepted_by_kind, done.accepted_by_id, done.reviewer_kind, done.review_asked_origin_at],
    ['done', 'user', f.ids.asker, null, null]);
});

void test('an Agent owned by the executor hands the review to the asker on submit', async () => {
  const f = await fixture(['asker', 'doer']);
  const mine = await f.agent('doer');
  const id = await f.card('asker', 'doer', { byAgent: mine });
  await f.submit('doer', id);
  const row = await f.row(id);
  assert.deepEqual([row.status, row.reviewer_kind, row.reviewer_id], ['submitted', 'user', f.ids.asker]);
  // So the executor cannot accept it as the Agent's owner; the asker can.
  await refused(f.as('doer', async (tx) => {
    await f.event(tx, id, 'reviewed', { kind: 'agent', id: mine });
    await sql`update dispatch_cards set status = 'done' where id = ${id}`.execute(tx);
  }), '42501');
  await f.accept('asker', id);
  assert.deepEqual([(await f.row(id)).status, (await f.row(id)).accepted_by_id], ['done', f.ids.asker]);
});

void test("the executor never accepts or sends back their own card as the reviewing Agent's owner", async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const boss = await f.agent('owner');
  const id = await f.card('asker', 'doer', { byAgent: boss });
  await f.submit('doer', id);
  assert.deepEqual([(await f.row(id)).reviewer_kind, (await f.row(id)).reviewer_id], ['agent', boss]);
  // The reviewing Agent changes hands to the executor while the card waits for review.
  await sql`update agents set owner_id = ${f.ids.doer} where tenant_id = ${f.tenantId} and id = ${boss}`.execute(admin);
  await refused(f.as('doer', async (tx) => {
    await f.event(tx, id, 'reviewed', { kind: 'agent', id: boss });
    await sql`update dispatch_cards set status = 'done' where id = ${id}`.execute(tx);
  }), '42501');
  await refused(f.as('doer', async (tx) => {
    await f.event(tx, id, 'redo', { kind: 'agent', id: boss }, '再改一下');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${id}`.execute(tx);
  }), '42501');
  const row = await f.row(id);
  assert.deepEqual([row.status, row.redo_count, row.accepted_by_id], ['submitted', 0, null]);
  // The asker, whom the server acts for, still accepts it.
  await f.accept('asker', id, { kind: 'agent', id: boss });
  assert.equal((await f.row(id)).status, 'done');
});

void test('sending work back needs a reason in the database too, and starts the 72 hours again', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  await refused(f.set('asker', id, sql`status = 'in_progress'`), '23514');
  // A reason of spaces, or over 1000 characters, is no reason.
  await refused(f.as('asker', (tx) => f.event(tx, id, 'redo', f.user('asker'), '   ')), '23514');
  await refused(f.as('asker', (tx) => f.event(tx, id, 'redo', f.user('asker'), 'x'.repeat(1001))), '23514');
  await refused(f.as('asker', (tx) => f.event(tx, id, 'redo', f.user('asker'))), '23514');
  // A reason written in an earlier transaction does not count for this one.
  await f.as('asker', (tx) => f.event(tx, id, 'redo', f.user('asker'), '先前寫的原因'));
  await refused(f.set('asker', id, sql`status = 'in_progress'`), '23514');
  await f.as('asker', async (tx) => {
    await f.event(tx, id, 'redo', f.user('asker'), '第二點少了數字，請補上');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${id}`.execute(tx);
  });
  const back = await f.row(id);
  assert.deepEqual([back.status, back.redo_count, back.submitted_at, back.auto_accept_at, back.reviewer_kind, back.reviewer_id],
    ['in_progress', 1, null, null, null, null]);
});

void test('the reason for sending work back is written by the reviewer, not by another party of the card', async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const worker = await f.agent('doer');
  const id = await f.card('asker', worker);
  await f.submit('doer', id, { kind: 'agent', id: worker });
  assert.deepEqual([(await f.row(id)).reviewer_kind, (await f.row(id)).reviewer_id], ['user', f.ids.asker]);
  // (Since 143 the asker cannot even write an event in the name of the doer's Agent.)
  await refused(f.as('asker', async (tx) => {
    await f.event(tx, id, 'redo', { kind: 'agent', id: worker }, '執行的 Agent 自己說要重做');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${id}`.execute(tx);
  }), '42501');
  assert.deepEqual([(await f.row(id)).status, (await f.row(id)).redo_count], ['submitted', 0]);
  const mine = await f.agent('asker');
  const own = await f.card('asker', mine);
  await f.submit('asker', own, { kind: 'agent', id: mine });
  assert.deepEqual([(await f.row(own)).reviewer_kind, (await f.row(own)).reviewer_id], ['user', f.ids.asker]);
  await refused(f.as('asker', async (tx) => {
    await f.event(tx, own, 'redo', { kind: 'agent', id: mine }, '執行的 Agent 自己說要重做');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${own}`.execute(tx);
  }), '23514');
  assert.deepEqual([(await f.row(own)).status, (await f.row(own)).redo_count], ['submitted', 0]);
  // An Agent reviews: a reason recorded as another Agent on the card does not count for it either.
  const boss = await f.agent('owner');
  const viaAgent = await f.card('asker', worker, { byAgent: boss });
  await f.submit('doer', viaAgent, { kind: 'agent', id: worker });
  assert.deepEqual([(await f.row(viaAgent)).reviewer_kind, (await f.row(viaAgent)).reviewer_id], ['agent', boss]);
  // (Since 143 the owner cannot write in the name of the doer's Agent at all; with an executing Agent of their own the event
  // is written, and still does not count.)
  await refused(f.as('owner', async (tx) => {
    await f.event(tx, viaAgent, 'redo', { kind: 'agent', id: worker }, '不是審核的 Agent 寫的');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${viaAgent}`.execute(tx);
  }), '42501');
  const helper = await f.agent('owner');
  const viaOwn = await f.card('asker', helper, { byAgent: boss });
  await f.submit('owner', viaOwn, { kind: 'agent', id: helper });
  assert.deepEqual([(await f.row(viaOwn)).reviewer_kind, (await f.row(viaOwn)).reviewer_id], ['agent', boss]);
  await refused(f.as('owner', async (tx) => {
    await f.event(tx, viaOwn, 'redo', { kind: 'agent', id: helper }, '不是審核的 Agent 寫的');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${viaOwn}`.execute(tx);
  }), '23514');
  await f.as('owner', async (tx) => {
    await f.event(tx, viaAgent, 'redo', { kind: 'agent', id: boss }, '請補上來源');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${viaAgent}`.execute(tx);
  });
  assert.deepEqual([(await f.row(viaAgent)).status, (await f.row(viaAgent)).redo_count], ['in_progress', 1]);
});

void test('redo_count only grows, by one per redo', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  await f.as('asker', async (tx) => {
    await f.event(tx, id, 'redo', f.user('asker'), '請補上來源');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${id}`.execute(tx);
  });
  await f.set('asker', id, sql`redo_count = 0`);
  await f.set('doer', id, sql`redo_count = 9`);
  assert.equal((await f.row(id)).redo_count, 1);
  await f.submit('doer', id);
  await f.as('asker', async (tx) => {
    await f.event(tx, id, 'redo', f.user('asker'), '還差一點');
    await sql`update dispatch_cards set status = 'in_progress', redo_count = 7 where id = ${id}`.execute(tx);
  });
  assert.equal((await f.row(id)).redo_count, 2);
});

void test('a card the asker gave themselves is done on submit, with no review', async () => {
  const f = await fixture(['asker', 'owner']);
  const mine = await f.agent('asker');
  const id = await f.card('asker', 'asker', { byAgent: mine });
  await f.submit('asker', id);
  const done = await f.row(id);
  assert.deepEqual([done.status, done.accepted_by_kind, done.accepted_by_id, done.submitted_at, done.reviewer_kind],
    ['done', 'self', f.ids.asker, null, null]);
  // Any Agent splitting the asker's work back to the asker makes a self card (spec §2: the asker is executor and origin).
  const theirs = await f.agent('owner');
  const other = await f.card('asker', 'asker', { byAgent: theirs });
  await f.set('asker', other, sql`status = 'in_progress'`);
  await f.as('asker', async (tx) => {
    await f.event(tx, other, 'self_completed', f.user('asker'), '自己做完了');
    await sql`update dispatch_cards set status = 'submitted' where id = ${other}`.execute(tx);
    await sql`select br_dispatch_archive(${other})`.execute(tx);
  });
  const result = (await f.as('asker', (tx) => sql<{ summary: string; accepted_by_kind: string }>`select summary, accepted_by_kind
    from dispatch_results where card_id = ${other}`.execute(tx))).rows;
  assert.deepEqual(result, [{ summary: '自己做完了', accepted_by_kind: 'self' }]);
});

void test("the app never writes 'auto', nor an event as the system", async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  await refused(f.set('asker', id, sql`status = 'done', accepted_by_kind = 'auto', accepted_by_id = null`), '42501');
  await refused(f.set('asker', id, sql`accepted_by_kind = 'auto'`), '42501');
  assert.equal((await f.row(id)).accepted_by_kind, null);
  await refused(f.as('asker', (tx) => sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'auto_accepted', 'system', 'system')`.execute(tx)), '42501');
  // Only the job's events are the system's.
  await refused(f.as('asker', (tx) => f.event(tx, id, 'auto_accepted', f.user('asker'))), '23514');
});

void test('the 72-hour job accepts only due cards, only as the system, once', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  await submittedAgo(f.tenantId, id, 72 * 60 - 1);
  assert.equal(await f.system((tx) => autoAccept(tx, id)), false);
  assert.deepEqual(await f.system(due), []);
  assert.equal((await f.row(id)).status, 'submitted');
  // A signed-in person cannot run the job.
  await refused(f.as('asker', (tx) => autoAccept(tx, id)), '42501');
  await submittedAgo(f.tenantId, id, 72 * 60 + 1);
  const version = (await f.row(id)).version;
  assert.deepEqual(await f.as('asker', due), [], 'a signed-in session lists nothing');
  await refused(f.as('asker', (tx) => autoAccept(tx, id)), '42501');
  assert.deepEqual(await f.system(due), [id]);
  assert.equal(await f.system((tx) => autoAccept(tx, id)), true);
  const done = await f.row(id);
  assert.deepEqual([done.status, done.accepted_by_kind, done.accepted_by_id, done.reviewer_kind, done.version],
    ['done', 'auto', null, null, version + 1]);
  // Running it again does nothing.
  assert.equal(await f.system((tx) => autoAccept(tx, id)), false);
  const events = (await sql<{ type: string; actor_kind: string }>`select type, actor_kind from dispatch_card_events
    where tenant_id = ${f.tenantId} and card_id = ${id} and type = 'auto_accepted'`.execute(admin)).rows;
  assert.deepEqual(events, [{ type: 'auto_accepted', actor_kind: 'system' }]);
  const result = (await sql<{ accepted_by_kind: string; accepted_by_id: string | null }>`select accepted_by_kind, accepted_by_id
    from dispatch_results where tenant_id = ${f.tenantId} and card_id = ${id}`.execute(admin)).rows;
  assert.deepEqual(result, [{ accepted_by_kind: 'auto', accepted_by_id: null }]);
});

void test('an accepted result is written once, never changed, and read only by the parties', async () => {
  const f = await fixture(['asker', 'doer', 'other']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id, f.user('doer'), '第一版');
  await f.as('asker', async (tx) => {
    await f.event(tx, id, 'redo', f.user('asker'), '請補上數字');
    await sql`update dispatch_cards set status = 'in_progress' where id = ${id}`.execute(tx);
  });
  await f.as('doer', async (tx) => {
    await f.event(tx, id, 'submitted', f.user('doer'), '第二版：補上數字');
    await sql`update dispatch_cards set status = 'submitted' where id = ${id}`.execute(tx);
  });
  await f.accept('asker', id);
  const result = (await f.as('doer', (tx) => sql<{ id: string; summary: string; accepted_by_kind: string; accepted_by_id: string }>`
    select id, summary, accepted_by_kind, accepted_by_id from dispatch_results where card_id = ${id}`.execute(tx))).rows;
  assert.equal(result.length, 1);
  assert.deepEqual([result[0].summary, result[0].accepted_by_kind, result[0].accepted_by_id], ['第二版：補上數字', 'user', f.ids.asker]);
  assert.match(result[0].id, /^dres_/);
  assert.equal(await f.as('asker', (tx) => count(tx, 'dispatch_results')), 1);
  assert.equal(await f.as('other', (tx) => count(tx, 'dispatch_results')), 0);
  assert.equal(await f.system((tx) => count(tx, 'dispatch_results')), 0, 'a session with no user reads no result');
  // Archiving again changes nothing.
  await refused(f.as('asker', (tx) => sql`select br_dispatch_archive(${id})`.execute(tx)), '23514');
  // The app has no right to change or remove it; the owner and superusers are refused by the trigger.
  await refused(f.as('asker', (tx) => sql`update dispatch_results set summary = '改過' where card_id = ${id}`.execute(tx)), '42501');
  await refused(f.as('asker', (tx) => sql`delete from dispatch_results where card_id = ${id}`.execute(tx)), '42501');
  await refused(sql`update dispatch_results set summary = '改過' where tenant_id = ${f.tenantId} and card_id = ${id}`.execute(admin), '42501');
  await refused(sql`delete from dispatch_results where tenant_id = ${f.tenantId} and card_id = ${id}`.execute(admin), '42501');
  await refused(admin.transaction().execute((tx) => sql`truncate dispatch_results`.execute(tx)), '42501');
  await refused(f.as('asker', (tx) => sql`insert into dispatch_results (id, tenant_id, card_id, work_item_id, summary, accepted_by_kind,
      accepted_by_id, accepted_at) select ${'dres_' + randomUUID().slice(0, 8)}, tenant_id, id, work_item_id, '自己寫的', 'user',
      ${f.ids.asker}, now() from dispatch_cards where id = ${id}`.execute(tx)), '42501');
  assert.equal((await sql<{ summary: string }>`select summary from dispatch_results where tenant_id = ${f.tenantId}`.execute(admin))
    .rows[0].summary, '第二版：補上數字');
});

void test('br_dispatch_archive takes only a card of this company accepted in this transaction, and is not PUBLIC', async () => {
  const f = await fixture(['asker', 'doer', 'other']);
  const b = await fixture(['stranger']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  // Not done.
  await refused(f.as('asker', (tx) => sql`select br_dispatch_archive(${id})`.execute(tx)), '23514');
  await refused(f.system((tx) => sql`select br_dispatch_archive(${id})`.execute(tx)), '23514');
  // Done in an earlier transaction (accepted without archiving): too late.
  await f.as('asker', (tx) => sql`update dispatch_cards set status = 'done' where id = ${id}`.execute(tx));
  await refused(f.as('asker', (tx) => sql`select br_dispatch_archive(${id})`.execute(tx)), '23514');
  // Not a party, or another company (signed in or as its system job): no such card.
  await refused(f.as('other', (tx) => sql`select br_dispatch_archive(${id})`.execute(tx)), '42501');
  await refused(b.as('stranger', (tx) => sql`select br_dispatch_archive(${id})`.execute(tx)), '42501');
  await refused(b.system((tx) => sql`select br_dispatch_archive(${id})`.execute(tx)), '42501');
  assert.equal((await sql<{ n: string }>`select count(*) as n from dispatch_results where tenant_id = ${f.tenantId}`.execute(admin))
    .rows[0].n, '0');
  // Every definer of 104: owner rights, a pinned search_path, never PUBLIC, executable by the app role.
  const definers = (await sql<{ name: string; definer: boolean; config: string[] | null; public_exec: boolean; app_exec: boolean }>`
    select p.proname as name, p.prosecdef as definer, p.proconfig as config,
      exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_exec,
      has_function_privilege('brain_ripple_app', p.oid, 'EXECUTE') as app_exec
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('br_dispatch_archive', 'br_dispatch_rollup_reader', 'br_dispatch_auto_accept',
      'br_dispatch_auto_accept_due') order by 1`.execute(admin)).rows;
  assert.deepEqual(definers.map((item) => [item.name, item.definer, item.public_exec, item.app_exec,
    (item.config ?? []).some((entry) => entry.startsWith('search_path='))]), [
    ['br_dispatch_archive', true, false, true, true],
    ['br_dispatch_auto_accept', true, false, true, true],
    ['br_dispatch_auto_accept_due', true, false, true, true],
    ['br_dispatch_rollup_reader', true, false, true, true],
  ]);
});

void test("a parent work item's rollup: made empty on the first acceptance, read and written only by its people", async () => {
  const f = await fixture(['lead', 'asker', 'owner', 'doer', 'other']);
  const parent = await f.item('lead');
  const boss = await f.agent('owner');
  const byPerson = await f.card('asker', 'doer', { parent });
  const byAgent = await f.card('asker', 'doer', { byAgent: boss, parent });
  const reader = (who: string) => f.as(who, async (tx) =>
    (await sql<{ ok: boolean }>`select br_dispatch_rollup_reader(${parent}) as ok`.execute(tx)).rows[0].ok);
  assert.equal(await f.as('lead', (tx) => count(tx, 'dispatch_rollups')), 0);
  await f.submit('doer', byPerson);
  await f.accept('asker', byPerson);
  const rollup = (await sql<{ id: string; note: string | null; version: number }>`select id, note, version from dispatch_rollups
    where tenant_id = ${f.tenantId} and parent_work_item_id = ${parent}`.execute(admin)).rows;
  assert.equal(rollup.length, 1);
  assert.match(rollup[0].id, /^drl_/);
  assert.equal(rollup[0].note, null);
  // Readers: the parent's owner, the asker and who dispatched (an Agent: its owner). Not the executor, not others.
  assert.deepEqual(await Promise.all(['lead', 'asker', 'owner', 'doer', 'other'].map(reader)), [true, true, true, false, false]);
  assert.deepEqual(await Promise.all(['lead', 'asker', 'owner', 'doer', 'other'].map((who) =>
    f.as(who, (tx) => count(tx, 'dispatch_rollups')))), [1, 1, 1, 0, 0]);
  assert.equal(await f.system((tx) => count(tx, 'dispatch_rollups')), 0);
  // The second acceptance keeps the one rollup.
  await f.submit('doer', byAgent);
  await f.set('owner', byAgent, sql`reviewer_kind = 'user', reviewer_id = ${f.ids.asker}`);
  await f.accept('asker', byAgent);
  assert.equal((await sql<{ n: string }>`select count(*) as n from dispatch_rollups where tenant_id = ${f.tenantId}`.execute(admin))
    .rows[0].n, '1');
  // Writers: the parent's owner and a person who dispatched, as themselves; an Agent dispatcher through its owner.
  const note = (who: string, by: Party, text: string | null) => f.as(who, (tx) => sql`update dispatch_rollups
    set note = ${text}, note_by_kind = ${by.kind}, note_by_id = ${by.id} where parent_work_item_id = ${parent}`.execute(tx));
  await note('lead', f.user('lead'), '兩份都收齊了');
  await note('asker', f.user('asker'), '補一句');
  await note('owner', { kind: 'agent', id: boss }, 'Agent 的整理');
  await refused(note('lead', f.user('asker'), '冒名'), '42501');
  await refused(note('owner', f.user('owner'), '主人不是派工者本人'), '42501');
  for (const outsider of ['doer', 'other']) {
    assert.equal(Number((await note(outsider, f.user(outsider), '不該寫入')).numAffectedRows), 0, outsider);
  }
  const written = (await sql<{ note: string; note_by_kind: string; version: number }>`select note, note_by_kind, version
    from dispatch_rollups where tenant_id = ${f.tenantId}`.execute(admin)).rows[0];
  assert.deepEqual([written.note, written.note_by_kind, written.version], ['Agent 的整理', 'agent', 4]);
  await refused(note('lead', f.user('lead'), 'x'.repeat(4001)), '23514');
});

void test('a person writes a rollup note only while inner or core, as the owner of the parent work or as a dispatcher under it', async () => {
  const f = await fixture(['lead', 'owen', 'gwen', 'olga', 'gus', 'doer']);
  // Each keeps reading the rollup in the lower tier: outer reads internal work, guest reads public work.
  for (const [who, tier, level, role] of [['owen', 'outer', 'internal', 'owner'], ['gwen', 'guest', 'public', 'owner'],
    ['olga', 'outer', 'internal', 'dispatcher'], ['gus', 'guest', 'public', 'dispatcher']] as const) {
    const says = `${tier} ${role}`;
    const parent = await f.item(role === 'owner' ? who : 'lead', level);
    if (role === 'dispatcher') await f.card(who, 'doer', { parent, level });
    const { write, stored } = await f.rollup(parent);
    assert.equal(Number((await write(who, f.user(who), '進度')).numAffectedRows), 1, says + ': while inner');
    const before = await stored();
    assert.deepEqual(before, { note: '進度', note_by_kind: 'user', note_by_id: f.ids[who], version: 2 }, says);
    await f.tier(who, tier);
    await assert.rejects(write(who, f.user(who), '改寫'), { code: '42501' }, says + ': a new note');
    await assert.rejects(write(who, f.user(who), null), { code: '42501' }, says + ': clearing it');
    assert.deepEqual(await stored(), before, says + ': the note and its version are as they were');
  }
});

void test('an Agent writes a rollup note only for an inner or core person: its asker or its owner', async () => {
  const f = await fixture(['lead', 'owen', 'gwen', 'olga', 'gus', 'doer']);
  for (const [who, tier, level, role] of [['owen', 'outer', 'internal', 'asker'], ['gwen', 'guest', 'public', 'asker'],
    ['olga', 'outer', 'internal', 'owner'], ['gus', 'guest', 'public', 'owner']] as const) {
    const says = `${tier} ${role}`;
    const parent = await f.item('lead', level);
    const byAgent = await f.agent(role === 'owner' ? who : 'lead');
    await f.card(role === 'asker' ? who : 'lead', 'doer', { byAgent, parent, level });
    const { write, stored } = await f.rollup(parent);
    const by: Party = { kind: 'agent', id: byAgent };
    assert.equal(Number((await write(who, by, '進度')).numAffectedRows), 1, says + ': while inner');
    const before = await stored();
    assert.deepEqual(before, { note: '進度', note_by_kind: 'agent', note_by_id: byAgent, version: 2 }, says);
    await f.tier(who, tier);
    await assert.rejects(write(who, by, '改寫'), { code: '42501' }, says + ': a new note');
    await assert.rejects(write(who, by, null), { code: '42501' }, says + ': clearing it');
    assert.deepEqual(await stored(), before, says + ': the note and its version are as they were');
  }
});

void test('a person without a tier changes no rollup note', async () => {
  const f = await fixture(['lead']);
  const { write, stored } = await f.rollup(await f.item('lead', 'public'));
  await write('lead', f.user('lead'), '進度');
  const before = await stored();
  await sql`delete from member_tiers where tenant_id = ${f.tenantId} and user_id = ${f.ids.lead}`.execute(admin);
  // The policy shows them no rollup, so the statement finds no row.
  assert.equal(Number((await write('lead', f.user('lead'), '改寫')).numAffectedRows), 0);
  assert.deepEqual(await stored(), before);
});

void test('a write by the app role that leaves a rollup note without a named writer is refused, also when it clears the note', async () => {
  const f = await fixture(['lead']);
  const { write, stored } = await f.rollup(await f.item('lead'));
  await write('lead', f.user('lead'), '進度');
  const before = await stored();
  await assert.rejects(write('lead', null, null), { code: '42501' }, 'clearing it');
  await assert.rejects(write('lead', null, '改寫'), { code: '42501' }, 'a new note');
  assert.deepEqual(await stored(), before);
  assert.equal(Number((await write('lead', f.user('lead'), null)).numAffectedRows), 1, 'the writer named: cleared');
});

void test('another company reads no result or rollup and its job touches none of our cards', async () => {
  const a = await fixture(['lead', 'asker', 'doer']);
  const b = await fixture(['stranger']);
  const parent = await a.item('lead');
  const id = await a.card('asker', 'doer', { parent });
  await a.submit('doer', id);
  const waiting = await a.card('asker', 'doer');
  await a.submit('doer', waiting);
  await submittedAgo(a.tenantId, waiting, 80 * 60);
  await a.accept('asker', id);
  assert.equal(await b.as('stranger', (tx) => count(tx, 'dispatch_results')), 0);
  assert.equal(await b.as('stranger', (tx) => count(tx, 'dispatch_rollups')), 0);
  assert.equal(await b.as('stranger', async (tx) =>
    (await sql<{ ok: boolean }>`select br_dispatch_rollup_reader(${parent}) as ok`.execute(tx)).rows[0].ok), false);
  assert.deepEqual(await b.system(due), []);
  assert.equal(await b.system((tx) => autoAccept(tx, waiting)), false);
  assert.equal((await a.row(waiting)).status, 'submitted');
  const changed = await b.as('stranger', (tx) => sql`update dispatch_rollups set note = '跨公司', note_by_kind = 'user',
    note_by_id = ${b.ids.stranger} where parent_work_item_id = ${parent}`.execute(tx));
  assert.equal(Number(changed.numAffectedRows), 0);
  assert.deepEqual(await a.system(due), [waiting]);
});

void test('the app cannot move submitted_at or auto_accept_at of a waiting card', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  const before = await f.row(id);
  await f.set('doer', id, sql`submitted_at = now() - interval '80 hours', auto_accept_at = now() - interval '8 hours'`);
  const after = await f.row(id);
  assert.equal(after.auto_accept_at?.getTime(), before.auto_accept_at?.getTime());
  assert.equal(await f.system((tx) => autoAccept(tx, id)), false);
});

void test('accepted_at and accepted_by_id of a done card stay as stored', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  await f.submit('doer', id);
  await f.as('asker', (tx) => sql`update dispatch_cards set status = 'done' where id = ${id}`.execute(tx)); // no archive
  const stored = await f.row(id);
  await f.set('asker', id, sql`accepted_at = clock_timestamp(), accepted_by_id = ${f.ids.doer}`);
  const done = await f.row(id);
  assert.deepEqual([done.accepted_by_id, done.accepted_at?.getTime()], [f.ids.asker, stored.accepted_at?.getTime()]);
  // With accepted_at refreshed in the same transaction, a late archive would pass the archive's time check.
  await refused(f.as('asker', async (tx) => {
    await sql`update dispatch_cards set accepted_at = clock_timestamp() where id = ${id}`.execute(tx);
    await sql`select br_dispatch_archive(${id})`.execute(tx);
  }), '23514');
});

void test('only the executor completes a card to oneself', async () => {
  const f = await fixture(['asker', 'owner']);
  const theirs = await f.agent('owner');
  const id = await f.card('asker', 'asker', { byAgent: theirs });
  await f.set('asker', id, sql`status = 'in_progress'`);
  await refused(f.set('owner', id, sql`status = 'submitted'`), '42501');
  assert.equal((await f.row(id)).status, 'in_progress');
});

void test("a rollup reader below the parent work item's level reads nothing", async () => {
  const f = await fixture(['lead', 'asker', 'doer']);
  const parent = await f.item('lead');
  await sql`update work_items set data_level = 'confidential' where tenant_id = ${f.tenantId} and id = ${parent}`.execute(admin);
  await sql`update member_tiers set tier = 'outer' where tenant_id = ${f.tenantId} and user_id = ${f.ids.lead}`.execute(admin);
  const id = await f.card('asker', 'doer', { parent });
  await f.submit('doer', id);
  await f.accept('asker', id);
  assert.equal(await f.as('lead', async (tx) =>
    (await sql<{ ok: boolean }>`select br_dispatch_rollup_reader(${parent}) as ok`.execute(tx)).rows[0].ok), false);
  assert.equal(await f.as('lead', (tx) => count(tx, 'dispatch_rollups')), 0);
});
