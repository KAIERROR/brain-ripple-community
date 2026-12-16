import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { dispatchCardRecord } from '@brain-ripple/contracts/dispatch';
import type { Tier } from '@brain-ripple/contracts/members';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { DispatchAutoAccept } from '../src/dispatch-auto-accept.ts';
import { NotificationDigest, notificationDigestLimit } from '../src/notification-digest.ts';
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
const tenantOf = new Map<string, string>();
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, orchestrator, bridgeTokenPepper: 'test-pepper-' + randomUUID() });
let server: Server;
let base = '';
before(async () => {
  server = await new Promise<Server>((resolve) => {
    const started = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () => { resolve(started as Server); });
  });
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
});
after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await db.destroy();
  await admin.destroy();
});

type Tx = Parameters<Parameters<typeof withSession>[2]>[0];
const record = (json: unknown) => dispatchCardRecord.parse(json);

/** A workspace of fake people (inner unless `tiers` says otherwise), their Agents and dispatch cards. */
async function fixture(names: string[], tiers: Record<string, Tier> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b104b_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s5b104b_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-04b fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-04b fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tiers[name] ?? 'inner'}, updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  const flush = async (object: { type: 'tenant' | 'agent'; id: string }) => {
    await sync.markPendingCommitted(tenantId, object);
    assert.equal(await sync.flush(tenantId, [object]), true);
  };
  await flush({ type: 'tenant', id: tenantId });
  /** `who` calls the API; the answer's JSON, or null. */
  const call = async (who: string, path: string, body?: object) => {
    const response = await fetch('http://' + base + '/api' + path, {
      method: body ? 'POST' : 'GET', headers: { cookie: ids[who] ?? '', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) as { error?: { code: string } } : null;
    return { status: response.status, json, code: json?.error?.code };
  };
  /** A team Agent owned by `owner`, its use list in the permission service. */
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
    await flush({ type: 'agent', id });
    return id;
  };
  /** An open project unit led by `lead` with these Agents in it (the rules' 「同一單位」). */
  const unit = async (lead: string, agents: string[]) => {
    const id = 'ou_' + randomUUID().slice(0, 12);
    await sql`insert into org_units (id, tenant_id, kind, name, created_by)
      values (${id}, ${tenantId}, 'project', ${'通知單位 ' + id.slice(3, 9)}, ${ids[lead]})`.execute(admin);
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${tenantId}, ${id}, 'user', ${ids[lead]}, 'lead', ${ids[lead]})`.execute(admin);
    for (const agentId of agents) {
      await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
        values (${tenantId}, ${id}, 'agent', ${agentId}, 'member', ${ids[lead]})`.execute(admin);
    }
  };
  const as = <T>(name: string, work: (tx: Tx) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
  /** A card `asker` dispatched (as a person, or through `byAgent`) to a person; written as the table owner. */
  const card = async (asker: string, to: string, options: { status?: string; byAgent?: string; byPerson?: string; reason?: string } = {}) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    const workItem = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${workItem}, ${tenantId}, '派工標題不外流', '', ${ids[asker]}, 'open', ${ids[asker]}, 'internal')`.execute(admin);
    const [dispatcherKind, dispatcherId] = options.byAgent === undefined ? ['user', ids[options.byPerson ?? asker]] : ['agent', options.byAgent];
    await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
        assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
      values (${id}, ${tenantId}, ${workItem}, ${dispatcherKind}, ${dispatcherId}, 'user', ${ids[to]}, ${ids[asker]},
        'internal', ${options.reason ?? '請幫忙整理'}, '一份摘要', ${options.status ?? 'pending'},
        ${sql`array[${'user:' + ids[to]}]`}, ${options.status === 'needs_confirm'})`.execute(admin);
    return id;
  };
  const version = async (id: string) => (await sql<{ version: number }>`select version from dispatch_cards
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0].version;
  /** `who` acts on card `id` through its route, at its current version; the answer. */
  const act = async (who: string, id: string, action: string, body: object = {}) =>
    call(who, '/dispatch-cards/' + id + action, { expected_version: await version(id), ...body });
  /** Every record about card `id` (or all of the workspace's), as [recipient name, kind, delivery]. */
  const records = async (id?: string) => {
    const names = new Map(Object.entries(ids).map(([name, userId]) => [userId, name]));
    return (await sql<{ recipient_id: string; kind: string; delivery: string }>`select recipient_id, kind, delivery
      from notifications where tenant_id = ${tenantId} ${id ? sql`and object_id = ${id}` : sql``}
      order by kind, recipient_id`.execute(admin)).rows
      .map((row) => [names.get(row.recipient_id) ?? row.recipient_id, row.kind, row.delivery]);
  };
  /** The 幕僚 messages `owner` got from notifications at once (body), and from the digest. */
  const messages = async (owner: string) => (await sql<{ body: string }>`select body from staff_messages
    where tenant_id = ${tenantId} and owner_id = ${ids[owner]} and notification_id is not null order by seq`.execute(admin)).rows
    .map((row) => row.body);
  const digests = async (owner: string) => (await sql<{ body: string }>`select body from staff_messages
    where tenant_id = ${tenantId} and owner_id = ${ids[owner]} and notification_id is null and body like '今天的通知摘要%'
    order by seq`.execute(admin)).rows.map((row) => row.body);
  return { tenantId, ids, call, agent, unit, as, card, act, records, messages, digests, flush };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Moves `name` to `tier` in the database and in the permission service. */
async function demote(f: Fixture, name: string, tier: Tier) {
  await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids[name]}`.execute(admin);
  await f.flush({ type: 'tenant', id: f.tenantId });
}

/** Digest records of `who` as the system wrote them (created a minute ago, so a run started now picks them up). */
async function age(f: Fixture) {
  await sql`update notifications set created_at = created_at - interval '1 minute' where tenant_id = ${f.tenantId}`.execute(admin);
}

void test('2: a return tells the person dispatcher, or the asker above a dispatching Agent; an Agent gets nothing', async () => {
  const f = await fixture(['asker', 'doer', 'owner']);
  const byPerson = await f.card('asker', 'doer');
  assert.equal((await f.act('doer', byPerson, '/return', { return_code: 'other', reason: '資料不夠' })).status, 200);
  assert.deepEqual(await f.records(byPerson), [['asker', 'dispatch.returned', 'now']]);
  assert.deepEqual(await f.messages('asker'), [notificationSentence('dispatch.returned')]);
  // The dispatching Agent is no recipient: the asker it works for is, never the Agent's owner as such.
  const bot = await f.agent('owner');
  const byAgent = await f.card('asker', 'doer', { byAgent: bot });
  assert.equal((await f.act('doer', byAgent, '/return', { return_code: 'other', reason: '資料不夠' })).status, 200);
  assert.deepEqual(await f.records(byAgent), [['asker', 'dispatch.returned', 'now']]);
  assert.deepEqual(await f.messages('owner'), []);
  assert.deepEqual(await f.messages('doer'), [], 'the person who acted is not told about it');
});

void test('2: each person route tells the next person to act, at once', async () => {
  const f = await fixture(['asker', 'doer', 'next', 'third']);
  // Confirmed after a cap: the executor has a card to answer.
  const capped = await f.card('asker', 'doer', { status: 'needs_confirm' });
  assert.equal((await f.act('asker', capped, '/confirm')).status, 200);
  assert.deepEqual(await f.records(capped), [['doer', 'dispatch.created', 'now']]);
  // Accepting tells nobody; submitting tells the person dispatcher.
  const id = await f.card('asker', 'doer');
  assert.equal((await f.act('doer', id, '/accept')).status, 200);
  assert.deepEqual(await f.records(id), []);
  assert.equal((await f.act('doer', id, '/submit', { summary: '做好了' })).status, 200);
  assert.deepEqual(await f.records(id), [['asker', 'dispatch.submitted', 'now']]);
  // A transfer request asks the person dispatcher; a rejection reaches the requester in the digest only.
  const moving = await f.card('asker', 'doer');
  const asked = record((await f.act('doer', moving, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' })).json);
  assert.deepEqual(await f.records(moving), [['asker', 'dispatch.transfer_requested', 'now']]);
  assert.equal((await f.act('asker', moving, '/transfer-requests/' + (asked.pending_transfer?.id ?? '') + '/decide',
    { approve: false })).status, 200);
  assert.deepEqual(await f.records(moving), [['doer', 'dispatch.transfer_decided', 'digest'],
    ['asker', 'dispatch.transfer_requested', 'now']].sort((a, b) => a[1].localeCompare(b[1])));
  // Returned, then sent again: the new executor has a card to answer, as on creation.
  const back = await f.card('asker', 'doer');
  assert.equal((await f.act('doer', back, '/return', { return_code: 'other', reason: '沒空' })).status, 200);
  assert.equal((await f.act('asker', back, '/redispatch', { to: { kind: 'user', id: f.ids.third } })).status, 200);
  assert.deepEqual(await f.records(back), [['third', 'dispatch.created', 'now'], ['asker', 'dispatch.returned', 'now']]);
  assert.deepEqual(await f.messages('third'), [notificationSentence('dispatch.created')]);
});

void test('3: an approved transfer tells the new executor at once; the original executor and the person above in the digest', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  // A person dispatcher approves: they acted, so they are not told; the requester (original executor) gets a digest line.
  const id = await f.card('asker', 'doer');
  const asked = record((await f.act('doer', id, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' })).json);
  const approved = await f.act('asker', id, '/transfer-requests/' + (asked.pending_transfer?.id ?? '') + '/decide', { approve: true });
  assert.equal(approved.status, 200);
  assert.deepEqual((await f.records(id)).filter((row) => row[1] === 'dispatch.transfer_approved'),
    [['doer', 'dispatch.transfer_approved', 'digest'], ['next', 'dispatch.transfer_approved', 'now']]
      .sort((a, b) => f.ids[a[0]].localeCompare(f.ids[b[0]])));
  assert.deepEqual(await f.messages('next'), [notificationSentence('dispatch.transfer_approved')]);
  assert.deepEqual(await f.messages('doer'), [], 'a digest line is no message now');

  // A dispatching Agent's rules approve (same unit, an Agent target the asker may assign): nobody is asked to decide;
  // the asker above and the original executor see it in the digest; the Agent target gets nothing.
  const boss = await f.agent('asker');
  const near = await f.agent('asker');
  await f.unit('asker', [boss, near]);
  const ruled = await f.card('asker', 'doer', { byAgent: boss });
  const moved = record((await f.act('doer', ruled, '/transfer-requests', { to: { kind: 'agent', id: near }, reason: '交給 Agent' })).json);
  assert.deepEqual([moved.status, moved.assignee.id], ['pending', near]);
  assert.deepEqual(await f.records(ruled), [['asker', 'dispatch.transfer_approved', 'digest'],
    ['doer', 'dispatch.transfer_approved', 'digest']].sort((a, b) => f.ids[a[0]].localeCompare(f.ids[b[0]])));
  assert.deepEqual(await f.messages('asker'), [notificationSentence('dispatch.transfer_requested')], 'only the first card asked');

  // The rules not certain (a person target): the asker decides (B6) at once; the requester waits in the digest.
  const asking = await f.card('asker', 'doer', { byAgent: boss });
  await f.act('doer', asking, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' });
  assert.deepEqual(await f.records(asking), [['asker', 'dispatch.transfer_asked_origin', 'now'],
    ['doer', 'dispatch.transfer_asked_origin', 'digest']].sort((a, b) => f.ids[a[0]].localeCompare(f.ids[b[0]])));
  assert.equal((await f.messages('asker')).at(-1), notificationSentence('dispatch.transfer_asked_origin'));
});

void test('5: a stop tells the executor, never the stop reason', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer', { reason: '停止原因不外流' });
  assert.equal((await f.act('asker', id, '/cancel', { reason: '停止原因不外流' })).status, 200);
  assert.deepEqual(await f.records(id), [['doer', 'dispatch.stopped', 'now']]);
  const [message] = await f.messages('doer');
  assert.equal(message, notificationSentence('dispatch.stopped'));
  assert.ok(!message.includes('停止原因') && !message.includes('派工標題'));
  // A capped card stopped before its asker confirmed it: the executor never had it, so nobody hears of it.
  const capped = await f.card('asker', 'doer', { status: 'needs_confirm' });
  assert.equal((await f.act('asker', capped, '/cancel', { reason: '不用了' })).status, 200);
  assert.deepEqual(await f.records(capped), []);
  assert.equal((await f.messages('doer')).length, 1, 'only the first stop');
});

void test('13: the second 「退回修改」 of one card tells the executor and the dispatcher that it is stuck; the others only the executor', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  assert.equal((await f.act('doer', id, '/accept')).status, 200);
  const sendBack = async () => {
    assert.equal((await f.act('doer', id, '/submit', { summary: '摘要不外流' })).status, 200);
    const before = await f.records(id);
    const back = await f.act('asker', id, '/review', { accept: false, note: '理由不外流' });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    const left = [...before.map(String)];
    return (await f.records(id)).filter((row) => {
      const at = left.indexOf(String(row));
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
  };
  assert.deepEqual(await sendBack(), [['doer', 'dispatch.redo', 'now']]);
  // The dispatcher pressed the button, and is told all the same: stuck twice is theirs to look at.
  assert.deepEqual(await sendBack(), [['asker', 'dispatch.redo_twice', 'now'], ['doer', 'dispatch.redo_twice', 'now']]);
  assert.deepEqual(await sendBack(), [['doer', 'dispatch.redo', 'now']]);
  // Another card starts its own count.
  const other = await f.card('asker', 'doer');
  assert.equal((await f.act('doer', other, '/accept')).status, 200);
  assert.equal((await f.act('doer', other, '/submit', { summary: '好了' })).status, 200);
  assert.equal((await f.act('asker', other, '/review', { accept: false, note: '再改' })).status, 200);
  assert.deepEqual((await f.records(other)).filter(([, kind]) => kind.startsWith('dispatch.redo')), [['doer', 'dispatch.redo', 'now']]);
  for (const body of [...await f.messages('asker'), ...await f.messages('doer')]) assert.ok(!body.includes('不外流'), body);
});

void test('4: a person accepts: the executor hears it is done, the one who accepted does not; a card to oneself tells nobody', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  assert.equal((await f.act('doer', id, '/accept')).status, 200);
  assert.equal((await f.act('doer', id, '/submit', { summary: '好了' })).status, 200);
  assert.equal((await f.act('asker', id, '/review', { accept: true })).status, 200);
  assert.deepEqual(await f.records(id), [['doer', 'dispatch.done', 'now'], ['asker', 'dispatch.submitted', 'now']]);
  const own = await f.card('asker', 'asker');
  assert.equal((await f.act('asker', own, '/accept')).status, 200);
  const finished = await f.act('asker', own, '/submit', { summary: '自己做完' });
  assert.equal(record(finished.json).status, 'done');
  assert.deepEqual(await f.records(own), []);
});

void test('2: the executor\'s own Agent dispatched: the asker has to accept, so the asker hears of the submission', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer', { byAgent: await f.agent('doer') });
  assert.equal((await f.act('doer', id, '/accept')).status, 200);
  const submitted = record((await f.act('doer', id, '/submit', { summary: '好了' })).json);
  assert.deepEqual(submitted.reviewer, { kind: 'user', id: f.ids.asker });
  assert.deepEqual(await f.records(id), [['asker', 'dispatch.submitted', 'now']]);
});

void test('4: accepted by the 72-hour job: both sides at once, with the acceptance or not at all; once', async () => {
  const f = await fixture(['asker', 'doer', 'boss', 'low']);
  const job = new DispatchAutoAccept(db, orchestrator, audit, { log: () => undefined });
  const due = async (asker: string, doer: string, options: Parameters<typeof f.card>[2] = {}) => {
    const id = await f.card(asker, doer, options);
    assert.equal((await f.act(doer, id, '/accept')).status, 200);
    assert.equal((await f.act(doer, id, '/submit', { summary: '沒人驗收的摘要' })).status, 200);
    await sql`update dispatch_cards set submitted_at = now() - interval '73 hours', auto_accept_at = now() - interval '1 hour'
      where id = ${id}`.execute(admin);
    return id;
  };
  const accepted = async (id: string) => (await f.records(id)).filter(([, kind]) => kind === 'dispatch.auto_accepted');
  const id = await due('asker', 'doer');
  // One notification cannot be written: the card stays submitted and is tried again on the next run.
  const failing = new DispatchAutoAccept(db, { staffSay: () => Promise.reject(new Error('no message')) }, audit, { log: () => undefined });
  assert.deepEqual(await failing.acceptTenant(f.tenantId), { accepted: 0, failed: 1 });
  assert.deepEqual(await accepted(id), []);
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 1, failed: 0 });
  assert.deepEqual(await accepted(id), [['asker', 'dispatch.auto_accepted', 'now'], ['doer', 'dispatch.auto_accepted', 'now']]);
  assert.deepEqual((await f.messages('doer')).at(-1), notificationSentence('dispatch.auto_accepted'));
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 0, failed: 0 });
  assert.equal((await accepted(id)).length, 2);
  // An Agent dispatched: the asker it works for, not its owner.
  const byAgent = await due('asker', 'doer', { byAgent: await f.agent('boss') });
  // Someone who no longer reads the card's level is not told; the card is accepted all the same.
  const lowered = await due('asker', 'low');
  await demote(f, 'low', 'guest');
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 2, failed: 0 });
  assert.deepEqual(await accepted(byAgent), [['asker', 'dispatch.auto_accepted', 'now'], ['doer', 'dispatch.auto_accepted', 'now']]);
  assert.deepEqual(await accepted(lowered), [['asker', 'dispatch.auto_accepted', 'now']]);
});

void test('4: only the system names the people of an automatic acceptance, and only for a card the job accepted in its company', async () => {
  const [f, other] = [await fixture(['asker', 'doer']), await fixture(['stranger'])];
  const id = await f.card('asker', 'doer');
  const people = (tx: Tx, card: string) => sql<{ id: string }>`select br_dispatch_auto_accepted_people(${card}) as id`.execute(tx);
  const notify = (tx: Tx) => sql`select br_notify_system(${f.ids.doer}, 'dispatch.auto_accepted', 'done', 'digest',
    'dispatch_card', ${id}, '', null)`.execute(tx);
  const refused = (work: Promise<unknown>) => assert.rejects(work, (error: { code?: string }) => error.code === '42501');
  // Still open, then accepted by a person: nobody is named and the system cannot say so.
  for (const step of ['open', 'by a person']) {
    if (step !== 'open') {
      assert.equal((await f.act('doer', id, '/accept')).status, 200);
      assert.equal((await f.act('doer', id, '/submit', { summary: '好了' })).status, 200);
      assert.equal((await f.act('asker', id, '/review', { accept: true })).status, 200);
    }
    assert.deepEqual((await withSystemTenant(db, f.tenantId, (tx) => people(tx, id))).rows, [], step);
    await refused(withSystemTenant(db, f.tenantId, notify));
  }
  await sql`update dispatch_cards set accepted_by_kind = 'auto', accepted_by_id = null where id = ${id}`.execute(admin);
  assert.deepEqual((await withSystemTenant(db, f.tenantId, (tx) => people(tx, id))).rows.map((row) => row.id), [f.ids.asker, f.ids.doer]);
  assert.deepEqual((await withSystemTenant(db, other.tenantId, (tx) => people(tx, id))).rows, []);
  await refused(withSystemTenant(db, other.tenantId, notify));
  await refused(f.as('asker', (tx) => people(tx, id)));
  await refused(db.transaction().execute((tx) => people(tx, id)));
});

void test('2: a recipient moved below the card\'s level is skipped; the action still goes through', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  // The card is internal; a guest dispatcher no longer reads it, so is no party to tell.
  await demote(f, 'asker', 'guest');
  const returned = await f.act('doer', id, '/return', { return_code: 'other', reason: '資料不夠' });
  assert.equal(returned.status, 200);
  assert.equal(record(returned.json).status, 'returned');
  assert.deepEqual(await f.records(id), []);
  const events = (await sql<{ type: string }>`select type from dispatch_card_events where card_id = ${id}`.execute(admin)).rows;
  assert.deepEqual(events.map((event) => event.type), ['returned']);
});

void test('2: a reclaim tells the person who dispatched, never the asker who reclaimed, nor the executor', async () => {
  const f = await fixture(['asker', 'boss', 'doer']);
  const own = await f.card('asker', 'doer');
  const other = await f.card('asker', 'doer', { byPerson: 'boss' });
  await demote(f, 'doer', 'guest');
  assert.equal((await f.act('asker', own, '/reclaim')).status, 200);
  assert.deepEqual(await f.records(own), []);
  assert.equal((await f.act('asker', other, '/reclaim')).status, 200);
  assert.deepEqual(await f.records(other), [['boss', 'dispatch.returned', 'now']]);
  assert.deepEqual(await f.messages('asker'), []);
  assert.deepEqual(await f.messages('doer'), []);
});

void test('14: the digest at 09:00 is one message per person with the right counts; none without records; sent once', async () => {
  const f = await fixture(['asker', 'doer', 'next', 'idle']);
  for (const reject of [true, true, false]) {
    const id = await f.card('asker', 'doer');
    const asked = record((await f.act('doer', id, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' })).json);
    await f.act('asker', id, '/transfer-requests/' + (asked.pending_transfer?.id ?? '') + '/decide', { approve: !reject });
  }
  // doer: two rejections and one approval of their requests, all digest only.
  let clock = new Date(Date.now() - 60 * 60 * 1000);
  const job = new NotificationDigest(db, orchestrator, { log: () => undefined, now: () => clock });
  // A run that started before the records were written leaves them for the next one.
  assert.deepEqual(await job.digestTenant(f.tenantId, clock), { people: 0, records: 0 });
  await age(f);
  clock = new Date();
  assert.deepEqual(await job.digestTenant(f.tenantId, clock), { people: 1, records: 3 });
  const [digest, ...more] = await f.digests('doer');
  assert.deepEqual(more, []);
  assert.match(digest, /你申請的轉交有結果了：2 則/);
  assert.match(digest, /派工卡已轉交給別人：1 則/);
  assert.match(digest, /我在等/);
  assert.ok(!digest.includes('派工標題') && !digest.includes('還有'));
  for (const name of ['asker', 'next', 'idle']) assert.deepEqual(await f.digests(name), [], name);
  const sent = (await sql<{ n: string }>`select count(*) as n from notifications where tenant_id = ${f.tenantId}
    and delivery = 'digest' and digested_at is null`.execute(admin)).rows[0].n;
  assert.equal(sent, '0');
  // The next day: nothing new, nothing sent again.
  clock = new Date(Date.now() + 24 * 60 * 60 * 1000);
  assert.deepEqual(await job.digestTenant(f.tenantId, clock), { people: 0, records: 0 });
  assert.equal((await f.digests('doer')).length, 1);
});

void test('14: more than 1,000 records: the rest wait for the next digest, which the message says', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer');
  await sql`insert into notifications (id, tenant_id, recipient_id, kind, category, delivery, object_type, object_id, occurrence,
      created_at)
    select 'ntf_' || gen_random_uuid(), ${f.tenantId}, ${f.ids.doer}, 'dispatch.transfer_decided', 'info', 'digest', 'dispatch_card',
      ${id}, 'n' || g, now() - interval '1 hour' from generate_series(1, ${notificationDigestLimit + 5}) g`.execute(admin);
  const job = new NotificationDigest(db, orchestrator, { log: () => undefined });
  assert.deepEqual(await job.digestTenant(f.tenantId, new Date()), { people: 1, records: notificationDigestLimit });
  assert.match((await f.digests('doer'))[0], /還有 5 筆/);
  assert.deepEqual(await job.digestTenant(f.tenantId, new Date()), { people: 1, records: 5 });
  assert.doesNotMatch((await f.digests('doer'))[1], /還有/);
});

void test('14: someone who left the workspace gets no digest; their records are marked all the same', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer');
  const asked = record((await f.act('doer', id, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' })).json);
  await f.act('asker', id, '/transfer-requests/' + (asked.pending_transfer?.id ?? '') + '/decide', { approve: false });
  await sql`delete from "member" where "organizationId" = ${f.tenantId} and "userId" = ${f.ids.doer}`.execute(admin);
  const job = new NotificationDigest(db, orchestrator, { log: () => undefined });
  assert.deepEqual(await job.digestTenant(f.tenantId, new Date()), { people: 0, records: 1 });
  const left = (await sql<{ n: string }>`select count(*) as n from staff_messages where tenant_id = ${f.tenantId}
    and owner_id = ${f.ids.doer}`.execute(admin)).rows[0].n;
  assert.equal(left, '0');
});

void test('15: two workspaces\' digests never mix', async () => {
  const a = await fixture(['asker', 'doer', 'next']);
  const b = await fixture(['asker', 'doer', 'next']);
  for (const [f, times] of [[a, 1], [b, 2]] as const) {
    for (let i = 0; i < times; i += 1) {
      const id = await f.card('asker', 'doer');
      const asked = record((await f.act('doer', id, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' })).json);
      await f.act('asker', id, '/transfer-requests/' + (asked.pending_transfer?.id ?? '') + '/decide', { approve: false });
    }
    await age(f);
  }
  // The same person works in both: b's records about them are b's, never in a's digest (and the reverse).
  const both = a.ids.doer;
  await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
    values (${randomUUID()}, ${b.tenantId}, ${both}, 'member', now())`.execute(admin);
  await sql`insert into notifications (id, tenant_id, recipient_id, kind, category, delivery, object_type, object_id, occurrence,
      created_at)
    select 'ntf_' || gen_random_uuid(), ${b.tenantId}, ${both}, 'dispatch.transfer_approved', 'info', 'digest', 'dispatch_card',
      'dsp_fake', 'n' || g, now() - interval '1 hour' from generate_series(1, 4) g`.execute(admin);
  const job = new NotificationDigest(db, orchestrator, { log: () => undefined });
  assert.deepEqual(await job.digestTenant(a.tenantId, new Date()), { people: 1, records: 1 });
  assert.equal((await a.digests('doer'))[0], '今天的通知摘要：\n・你申請的轉交有結果了：1 則\n到「我在等」查看。');
  assert.deepEqual(await b.digests('doer'), [], 'the other workspace waits for its own run');
  assert.deepEqual(await job.digestTenant(b.tenantId, new Date()), { people: 2, records: 6 });
  assert.match((await b.digests('doer'))[0], /你申請的轉交有結果了：2 則/);
  const inB = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${b.tenantId} and owner_id = ${both}`
    .execute(admin)).rows.map((row) => row.body);
  assert.deepEqual(inB, ['今天的通知摘要：\n・派工卡已轉交給別人：4 則\n到「我在等」查看。']);
  assert.equal((await a.digests('doer')).length, 1);
});

void test('15: the scheduled run goes over every workspace as the system, one transaction each', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer');
  const asked = record((await f.act('doer', id, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' })).json);
  await f.act('asker', id, '/transfer-requests/' + (asked.pending_transfer?.id ?? '') + '/decide', { approve: false });
  await age(f);
  const queues: [string, string][] = [];
  let handler: (() => Promise<unknown>) | undefined;
  const job = new NotificationDigest(db, orchestrator, { log: () => undefined });
  await job.start({
    work: (queue, run) => { handler = run; return Promise.resolve(); },
    schedule: (queue, cron) => { queues.push([queue, cron]); return Promise.resolve(); },
  });
  assert.deepEqual(queues, [['notification-digest', '0 9 * * *']]);
  await handler?.();
  assert.equal((await f.digests('doer')).length, 1);
});

void test('16: two digest runs at the same time send each record once (SKIP LOCKED)', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  for (let i = 0; i < 2; i += 1) {
    const id = await f.card('asker', 'doer');
    const asked = record((await f.act('doer', id, '/transfer-requests', { to: { kind: 'user', id: f.ids.next }, reason: '不熟' })).json);
    await f.act('asker', id, '/transfer-requests/' + (asked.pending_transfer?.id ?? '') + '/decide', { approve: false });
  }
  await age(f);
  const job = new NotificationDigest(db, orchestrator, { log: () => undefined });
  // A run holding the records: a second run meanwhile finds nothing to send.
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let locked: () => void = () => undefined;
  const holding = new Promise<void>((resolve) => { locked = resolve; });
  const first = withSystemTenant(db, f.tenantId, async (tx) => {
    const rows = (await sql`select id from br_notification_due(${new Date()}, 1000)`.execute(tx)).rows;
    assert.equal(rows.length, 2);
    locked();
    await held;
    throw new Error('rolled back on purpose');
  }).catch((error: unknown) => error);
  await holding;
  assert.deepEqual(await job.digestTenant(f.tenantId, new Date()), { people: 0, records: 0 });
  release();
  assert.match(String(await first), /rolled back on purpose/);
  // Two runs started together: one sends, the other finds the records taken or sent.
  const results = await Promise.all([job.digestTenant(f.tenantId, new Date()), job.digestTenant(f.tenantId, new Date())]);
  assert.equal(results.reduce((sum, result) => sum + result.records, 0), 2);
  const digests = await f.digests('doer');
  assert.equal(digests.length, 1);
  assert.match(digests[0], /你申請的轉交有結果了：2 則/);
});

void test('32: two people acting at the same time, telling the same person: both notifications, no deadlock', async () => {
  const f = await fixture(['asker', 'doer', 'helper']);
  // Two people on one card take turns on its row (readCard locks it): the second sees the first's change. The order
  // that could deadlock is across rows: two events writing to the same person's notifications and messages, then the
  // workspace's audit record, while the digest locks that person's records. Rounds make a lost race likely to show.
  const job = new NotificationDigest(db, orchestrator, { log: () => undefined });
  for (let round = 0; round < 3; round += 1) {
    const cards = await Promise.all([f.card('asker', 'doer'), f.card('asker', 'helper')]);
    await Promise.all([f.act('doer', cards[0], '/accept'), f.act('helper', cards[1], '/accept')]);
    const [one, two] = await Promise.all([
      f.act('doer', cards[0], '/submit', { summary: '好了' }),
      f.act('helper', cards[1], '/submit', { summary: '好了' }),
      job.digestTenant(f.tenantId, new Date()),
    ]);
    assert.deepEqual([one.status, two.status], [200, 200]);
    for (const id of cards) assert.deepEqual(await f.records(id), [['asker', 'dispatch.submitted', 'now']]);
  }
  assert.equal((await f.messages('asker')).length, 6);
});
