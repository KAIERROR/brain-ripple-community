import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import type { Tier } from '@brain-ripple/contracts/members';
import { AgentAccess } from '../src/agents.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import {
  DispatchOverdue, dispatchOverdueCron, dispatchOverdueLimit, dispatchOverdueQueue,
} from '../src/dispatch-overdue.ts';
import { notificationSentence } from '../src/notifications.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new TestAuthzSync(db, memoryAuthz(), () => undefined);
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined });
const job = new DispatchOverdue(db, orchestrator, audit, { log: () => undefined });
after(async () => {
  await db.destroy();
  await admin.destroy();
});

type Tx = Parameters<Parameters<typeof withSession>[2]>[0];
interface Owed { card_id: string; recipient_id: string; kind: string; occurrence: string }
const refused = (work: Promise<unknown>, code: string) => assert.rejects(work, { code });
const hoursAgo = (hours: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - hours * 60 * 60 * 1000);
const byKey = (rows: Owed[]) => rows.map((row) => [row.card_id, row.recipient_id, row.kind, row.occurrence].join(' ')).sort();

/** A workspace of fake people (inner unless `tiers` says otherwise), their Agents and dispatch cards. */
async function fixture(names: string[], tiers: Record<string, Tier> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b104o_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s5b104o_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-04b overdue fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'S5b1-04b overdue fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tiers[name] ?? 'inner'}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  /** A team Agent owned by `owner`. */
  const agent = async (owner: string) => {
    const channel = 'chn_' + randomUUID();
    const id = 'agt_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, 'team', ${'逾期 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, 'inner')`
      .execute(admin);
    return id;
  };
  /**
   * A card `asker` dispatched (as a person, or through `byAgent`) to a person (`to`) or an Agent (`toAgent`), due `due`
   * (an hour ago unless said); written as the table owner.
   */
  const card = async (asker: string, options: { to?: string; toAgent?: string; byAgent?: string; status?: string;
    due?: Date | null; level?: string } = {}) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    const workItem = 'wi_' + randomUUID();
    const status = options.status ?? 'pending';
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${workItem}, ${tenantId}, '逾期標題不外流', '', ${ids[asker]}, 'open', ${ids[asker]}, 'internal')`.execute(admin);
    const [dispatcherKind, dispatcherId] = options.byAgent === undefined ? ['user', ids[asker]] : ['agent', options.byAgent];
    const [assigneeKind, assigneeId] = options.toAgent ? ['agent', options.toAgent] : ['user', ids[options.to ?? '']];
    const due = options.due === undefined ? hoursAgo(1) : options.due;
    await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind,
        assignee_id, origin_user_id, data_level, reason, expected_output, status, status_before_request, handler_ids, auto,
        due_at, submitted_at, auto_accept_at, reviewer_kind, reviewer_id, accepted_at, accepted_by_kind, accepted_by_id)
      values (${id}, ${tenantId}, ${workItem}, ${dispatcherKind}, ${dispatcherId}, ${assigneeKind}, ${assigneeId},
        ${ids[asker]}, ${options.level ?? 'internal'}, '逾期原因不外流', '一份摘要', ${status},
        ${status === 'transfer_pending' ? 'pending' : null}, ${sql`array[${assigneeKind + ':' + assigneeId}]`},
        ${status === 'needs_confirm'}, ${due},
        ${status === 'submitted' ? sql`now()` : null}, ${status === 'submitted' ? sql`now() + interval '72 hours'` : null},
        ${status === 'submitted' ? dispatcherKind : null}, ${status === 'submitted' ? dispatcherId : null},
        ${status === 'done' ? sql`now()` : null}, ${status === 'done' ? 'user' : null}, ${status === 'done' ? ids[asker] : null})`
      .execute(admin);
    return { id, due };
  };
  const as = <T>(name: string, work: (tx: Tx) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
  const system = <T>(work: (tx: Tx) => Promise<T>) => withSystemTenant(db, tenantId, work);
  /** br_dispatch_overdue as the system of this company. */
  const owed = (limit: number | null = 200) => system(async (tx) => (await sql<Owed>`select card_id, recipient_id, kind,
    occurrence from br_dispatch_overdue(${limit}::integer)`.execute(tx)).rows);
  const records = async (objectId?: string) => (await sql<{ recipient_id: string; kind: string; delivery: string;
    object_id: string; occurrence: string; staff_message_id: string | null }>`select * from notifications
    where tenant_id = ${tenantId} ${objectId ? sql`and object_id = ${objectId}` : sql``}
    order by recipient_id, kind, object_id`.execute(admin)).rows;
  const messages = async (owner: string) => (await sql<{ body: string; notification_id: string | null }>`
    select body, notification_id from staff_messages where tenant_id = ${tenantId} and owner_id = ${ids[owner]}
    order by created_at, id`.execute(admin)).rows;
  const audits = async () => (await sql<{ object_id: string; metadata: { recipients: number }; actor_id: string | null }>`
    select object_id, metadata, actor_id from audit_records where tenant_id = ${tenantId} and action = 'dispatch.overdue_notified'
    order by seq`.execute(admin)).rows;
  /** Owed row for `who` about `c`. */
  const row = (c: { id: string; due: Date | null }, who: string, kind = 'dispatch.overdue'): Owed =>
    ({ card_id: c.id, recipient_id: ids[who] ?? who, kind, occurrence: c.due?.toISOString() ?? '' });
  return { tenantId, ids, agent, card, as, system, owed, records, messages, audits, row };
}

void test('29: br_dispatch_overdue refuses a session with a person, and one without a company', async () => {
  const f = await fixture(['ann', 'bob']);
  await f.card('ann', { to: 'bob' });
  await refused(f.as('ann', (tx) => sql`select * from br_dispatch_overdue(200)`.execute(tx)), '42501');
  await refused(db.transaction().execute((tx) => sql`select * from br_dispatch_overdue(200)`.execute(tx)), '42501');
  // A person set without a company is refused too (the person check comes first).
  await refused(db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${f.ids.ann}, true)`.execute(tx);
    return sql`select * from br_dispatch_overdue(200)`.execute(tx);
  }), '42501');
  // The app cannot read the cards itself as the system either: only the definer answers.
  assert.deepEqual(await f.system(async (tx) => (await sql`select id from dispatch_cards`.execute(tx)).rows), []);
});

void test('overdue: the cards of another company never show', async () => {
  const f = await fixture(['ann', 'bob']);
  const other = await fixture(['cat', 'dan']);
  const mine = await f.card('ann', { to: 'bob' });
  const theirs = await other.card('cat', { to: 'dan' });
  assert.deepEqual(byKey(await f.owed()), byKey([f.row(mine, 'ann'), f.row(mine, 'bob')]));
  assert.deepEqual(byKey(await other.owed()), byKey([other.row(theirs, 'cat'), other.row(theirs, 'dan')]));
  assert.equal(await job.overdueTenant(f.tenantId), 2);
  assert.deepEqual(await other.records(), []);
  assert.deepEqual((await f.records()).map((record) => record.object_id), [mine.id, mine.id]);
});

void test('18: submitted, closed, not yet due and undated cards never show; open overdue ones do', async () => {
  const f = await fixture(['ann', 'bob']);
  const open = [
    await f.card('ann', { to: 'bob', status: 'pending' }),
    await f.card('ann', { to: 'bob', status: 'in_progress' }),
    await f.card('ann', { to: 'bob', status: 'transfer_pending' }),
  ];
  for (const status of ['submitted', 'done', 'stopped', 'returned', 'needs_confirm']) await f.card('ann', { to: 'bob', status });
  await f.card('ann', { to: 'bob', due: new Date(Date.now() + 60 * 60 * 1000) });
  await f.card('ann', { to: 'bob', due: null });
  assert.deepEqual(byKey(await f.owed()), byKey(open.flatMap((c) => [f.row(c, 'ann'), f.row(c, 'bob')])));
});

void test('overdue: a removed member and a recipient whose tier cannot read the card are skipped', async () => {
  const f = await fixture(['ann', 'bob', 'cat', 'dan'], { dan: 'outer' });
  const left = await f.card('ann', { to: 'bob' });
  // Confidential: dan (outer, reads up to internal) is still the executor in handler_ids, but cannot read it now.
  const above = await f.card('cat', { to: 'dan', level: 'confidential' });
  await sql`delete from "member" where "organizationId" = ${f.tenantId} and "userId" = ${f.ids.bob}`.execute(admin);
  assert.deepEqual(byKey(await f.owed()), byKey([f.row(left, 'ann'), f.row(above, 'cat')]));
  assert.equal(await job.overdueTenant(f.tenantId), 2);
  assert.deepEqual((await f.records()).map((record) => record.recipient_id).sort(), [f.ids.ann, f.ids.cat].sort());
});

void test('30: a reminded deadline does not show again; a later deadline that passes shows once more', async () => {
  const f = await fixture(['ann', 'bob']);
  const first = hoursAgo(3);
  const c = await f.card('ann', { to: 'bob', due: first });
  assert.deepEqual(byKey(await f.owed()), byKey([f.row(c, 'ann'), f.row(c, 'bob')]));
  assert.equal(await job.overdueTenant(f.tenantId), 2);
  assert.deepEqual(await f.owed(), []);
  assert.equal(await job.overdueTenant(f.tenantId), 0);
  // Moved to the future: nothing owed. Moved again, now past: one more each, with the new deadline.
  await sql`update dispatch_cards set due_at = now() + interval '1 day' where tenant_id = ${f.tenantId} and id = ${c.id}`
    .execute(admin);
  assert.deepEqual(await f.owed(), []);
  const later = { id: c.id, due: hoursAgo(1) };
  await sql`update dispatch_cards set due_at = ${later.due} where tenant_id = ${f.tenantId} and id = ${c.id}`.execute(admin);
  assert.deepEqual(byKey(await f.owed()), byKey([f.row(later, 'ann'), f.row(later, 'bob')]));
  assert.equal(await job.overdueTenant(f.tenantId), 2);
  assert.equal(await job.overdueTenant(f.tenantId), 0);
  assert.deepEqual((await f.records(c.id)).map((record) => record.occurrence).sort(),
    [first.toISOString(), first.toISOString(), later.due.toISOString(), later.due.toISOString()].sort());
  assert.equal((await f.messages('bob')).length, 2);
});

void test('22: at most 200 a call (the limit is clamped to 1..200), oldest first; the job goes on next run', async () => {
  const f = await fixture(['ann']);
  const bot = await f.agent('ann');
  const worker = await f.agent('ann');
  // 201 cards an Agent dispatched to an Agent: one digest reminder each, to the asker.
  await admin.transaction().execute(async (tx) => {
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      select 'wi_' || ${f.tenantId} || '_' || i, ${f.tenantId}, '逾期', '', ${f.ids.ann}, 'open', ${f.ids.ann}, 'internal'
      from generate_series(1, 201) i`.execute(tx);
    await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind,
        assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto, due_at)
      select 'dsp_' || substr(md5(${f.tenantId} || i), 1, 12), ${f.tenantId}, 'wi_' || ${f.tenantId} || '_' || i, 'agent', ${bot},
        'agent', ${worker}, ${f.ids.ann}, 'internal', '逾期', '一份摘要', 'pending', array[${'agent:' + worker}], false,
        date_trunc('second', now()) - interval '1 hour' - i * interval '1 minute'
      from generate_series(1, 201) i`.execute(tx);
  });
  const all = await f.owed(500);
  assert.equal(all.length, 200);
  assert.ok(all.every((row) => row.recipient_id === f.ids.ann && row.kind === 'dispatch.overdue_origin'));
  const occurrences = all.map((row) => row.occurrence);
  assert.deepEqual(occurrences, [...occurrences].sort(), 'oldest due first');
  const oldest = (await sql<{ id: string }>`select id from dispatch_cards where tenant_id = ${f.tenantId}
    order by due_at, id limit 1`.execute(admin)).rows[0]?.id;
  assert.equal(all[0]?.card_id, oldest);
  assert.equal((await f.owed(0)).length, 1);
  assert.equal((await f.owed(-5)).length, 1);
  assert.equal((await f.owed(null)).length, 1);
  assert.equal((await f.owed(7)).length, 7);
  assert.equal(dispatchOverdueLimit, 200);
  assert.equal(await job.overdueTenant(f.tenantId), 200);
  assert.equal(await job.overdueTenant(f.tenantId), 1);
  assert.equal(await job.overdueTenant(f.tenantId), 0);
  assert.equal((await f.records()).length, 201);
});

void test('17, 19, 21: the job reminds once: both people of a card a person dispatched, now; for an Agent the asker in the digest, the executor now; the card is unchanged', async () => {
  const f = await fixture(['ann', 'bob']);
  const bot = await f.agent('ann');
  const worker = await f.agent('bob');
  const byPerson = await f.card('ann', { to: 'bob', status: 'in_progress' });
  const byAgent = await f.card('ann', { to: 'bob', byAgent: bot });
  const agentToAgent = await f.card('ann', { toAgent: worker, byAgent: bot, status: 'transfer_pending' });
  const before = (await sql<{ id: string; status: string; version: number; updated_at: Date }>`select id, status, version,
    updated_at from dispatch_cards where tenant_id = ${f.tenantId} order by id`.execute(admin)).rows;
  assert.equal(await job.overdueTenant(f.tenantId), 5);
  const records = await f.records();
  const shape = (recipient: string, kind: string, objectId: string, delivery: string) =>
    ({ recipient_id: f.ids[recipient], kind, object_id: objectId, delivery });
  assert.deepEqual(records.map((r) => ({ recipient_id: r.recipient_id, kind: r.kind, object_id: r.object_id, delivery: r.delivery }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [
    shape('ann', 'dispatch.overdue', byPerson.id, 'now'),
    shape('bob', 'dispatch.overdue', byPerson.id, 'now'),
    shape('ann', 'dispatch.overdue_origin', byAgent.id, 'digest'),
    shape('bob', 'dispatch.overdue', byAgent.id, 'now'),
    shape('ann', 'dispatch.overdue_origin', agentToAgent.id, 'digest'),
  ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  // A fixed sentence for each `now` reminder, pointing at its record; nothing of the card's title or reason.
  const annMessages = await f.messages('ann');
  const bobMessages = await f.messages('bob');
  assert.equal(annMessages.length, 1);
  assert.equal(bobMessages.length, 2);
  for (const message of [...annMessages, ...bobMessages]) {
    assert.equal(message.body, notificationSentence('dispatch.overdue'));
    assert.ok(message.notification_id);
  }
  assert.deepEqual((await f.audits()).map((a) => [a.object_id, a.metadata.recipients, a.actor_id]).sort(),
    [[byPerson.id, 2, null], [byAgent.id, 2, null], [agentToAgent.id, 1, null]].sort());
  // Run again: nothing new.
  assert.equal(await job.overdueTenant(f.tenantId), 0);
  assert.equal((await f.records()).length, 5);
  assert.equal((await f.messages('bob')).length, 2);
  assert.equal((await f.audits()).length, 3);
  // 21: no card was returned, moved or touched.
  assert.deepEqual((await sql`select id, status, version, updated_at from dispatch_cards where tenant_id = ${f.tenantId}
    order by id`.execute(admin)).rows, before);
});

void test('20: after a transfer the new executor is reminded once; the others not again', async () => {
  const f = await fixture(['ann', 'bob', 'cat']);
  const c = await f.card('ann', { to: 'bob' });
  assert.equal(await job.overdueTenant(f.tenantId), 2);
  await sql`update dispatch_cards set assignee_id = ${f.ids.cat}, handler_ids = array_append(handler_ids, ${'user:' + f.ids.cat}::text),
      transfer_count = transfer_count + 1 where tenant_id = ${f.tenantId} and id = ${c.id}`.execute(admin);
  assert.deepEqual(await f.owed(), [f.row(c, 'cat')]);
  assert.equal(await job.overdueTenant(f.tenantId), 1);
  assert.equal(await job.overdueTenant(f.tenantId), 0);
  assert.deepEqual((await f.records(c.id)).map((record) => record.recipient_id).sort(),
    [f.ids.ann, f.ids.bob, f.ids.cat].sort());
});

void test('overdue: the job is registered on dispatch-overdue every 5 minutes with no data', async () => {
  const calls: unknown[] = [];
  await job.start({
    work: (queue) => { calls.push(['work', queue]); return Promise.resolve(); },
    schedule: (queue, cron, data, key) => { calls.push(['schedule', queue, cron, data, key]); return Promise.resolve(); },
  });
  assert.equal(dispatchOverdueQueue, 'dispatch-overdue');
  assert.equal(dispatchOverdueCron, '*/5 * * * *');
  assert.deepEqual(calls, [['work', 'dispatch-overdue'], ['schedule', 'dispatch-overdue', '*/5 * * * *', {}, 'overdue']]);
});
