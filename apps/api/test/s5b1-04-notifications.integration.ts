import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import {
  notificationPage, notificationRules, storedNotificationKinds,
} from '@brain-ripple/contracts/notifications';
import type { NotificationKind, NotificationRule } from '@brain-ripple/contracts/notifications';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { notificationSentence, sendNotification } from '../src/notifications.ts';
import type { NotificationInput } from '../src/notifications.ts';
import { Orchestrator, readTaskRow } from '../src/orchestration.ts';
import type { TaskStatus } from '@brain-ripple/contracts/a2a';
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

/** A workspace of fake people, their Agents, dispatch cards and tasks. */
async function fixture(names: string[]) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b104_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s5b104_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-04 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-04 fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = 'inner', updated_at = now() - interval '10 days'
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  const call = async (who: string, path: string) => {
    const response = await fetch('http://' + base + '/api' + path, { headers: { cookie: ids[who] ?? '' } });
    const text = await response.text();
    const json = text ? JSON.parse(text) as { error?: { code: string } } : null;
    return { status: response.status, json, code: json?.error?.code };
  };
  /** A team Agent owned by `owner`. */
  const agent = async (owner: string) => {
    const channel = 'chn_' + randomUUID();
    const id = 'agt_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, 'team', ${'通知 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel}, 'inner')`
      .execute(admin);
    return id;
  };
  const as = <T>(name: string, work: (tx: Tx) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
  const system = <T>(work: (tx: Tx) => Promise<T>) => withSystemTenant(db, tenantId, work);
  /** A card `asker` dispatched (as a person, or through `byAgent`) to a person or an Agent; written as the table owner. */
  const card = async (asker: string, to: { user?: string; agent?: string },
    options: { status?: string; byAgent?: string; title?: string; reason?: string } = {}) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    const workItem = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${workItem}, ${tenantId}, ${options.title ?? '派工測試'}, '', ${ids[asker]}, 'open', ${ids[asker]}, 'internal')`.execute(admin);
    const [dispatcherKind, dispatcherId] = options.byAgent === undefined ? ['user', ids[asker]] : ['agent', options.byAgent];
    const [assigneeKind, assigneeId] = to.agent ? ['agent', to.agent] : ['user', ids[to.user ?? '']];
    await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
        assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
      values (${id}, ${tenantId}, ${workItem}, ${dispatcherKind}, ${dispatcherId}, ${assigneeKind}, ${assigneeId}, ${ids[asker]},
        'internal', ${options.reason ?? '請幫忙整理'}, '一份摘要', ${options.status ?? 'pending'},
        ${sql`array[${assigneeKind + ':' + assigneeId}]`}, ${options.status === 'needs_confirm'})`.execute(admin);
    return id;
  };
  /** A Bridge task `asker` gave their own Agent, in `status`. */
  const task = async (asker: string, status: TaskStatus = 'running', title = '整理報表') => {
    const agentId = await agent(asker);
    const id = 'tsk_' + randomUUID();
    const handoff = 'hnd_' + randomUUID();
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${handoff}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        task: { title, instructions: title, expected_output: '' }, context: { message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${id}, ${tenantId}, ${handoff}, ${agentId}, ${ids[asker]}, ${status}, 'bridge', 'internal', ${'req_' + randomUUID()})`
      .execute(admin);
    return id;
  };
  /** sendNotification as `who`, in its own transaction. */
  const send = (who: string, input: NotificationInput) =>
    as(who, (tx) => sendNotification(tx, { tenantId, userId: ids[who] }, orchestrator, input));
  /** br_notify as `who`, straight on the database. */
  const notify = (who: string, recipient: string, kind: string, category: string, delivery: string, objectType: string,
    objectId: string, occurrence = '', staffMessageId: string | null = null) => as(who, async (tx) => (await sql<{ id: string | null }>`
      select br_notify(${recipient}, ${kind}, ${category}, ${delivery}, ${objectType}, ${objectId}, ${occurrence}, ${staffMessageId}) as id`
      .execute(tx)).rows[0]?.id ?? null);
  const records = async (recipient: string, objectId?: string) => (await sql<{ id: string; kind: string; category: string;
    delivery: string; staff_message_id: string | null; occurrence: string }>`select * from notifications
    where tenant_id = ${tenantId} and recipient_id = ${ids[recipient] ?? recipient}
      ${objectId ? sql`and object_id = ${objectId}` : sql``} order by created_at, id`.execute(admin)).rows;
  const messages = async (owner: string) => (await sql<{ id: string; body: string; notification_id: string | null }>`
    select id, body, notification_id from staff_messages where tenant_id = ${tenantId} and owner_id = ${ids[owner]}
      and notification_id is not null order by seq`.execute(admin)).rows;
  return { tenantId, ids, call, agent, as, system, card, task, send, notify, records, messages };
}

const refused = (work: Promise<unknown>, code: string) => assert.rejects(work, { code });

void test('1: the rules table sends only done, needs_person and stuck_twice at once; info only in the digest (contracts and CHECK)', async () => {
  const routes = Object.entries(notificationRules as Record<string, NotificationRule>).flatMap(([kind, rule]) =>
    [[kind, rule.category, rule.delivery], ...(rule.secondary ? [[kind + ' secondary', rule.secondary.category, rule.secondary.delivery]] : [])]);
  for (const [kind, category, delivery] of routes) {
    if (delivery === 'now') assert.ok(['done', 'needs_person', 'stuck_twice'].includes(category), kind + ' is sent at once as ' + category);
    if (category === 'info') assert.equal(delivery, 'digest', kind + ' is info');
  }
  // The kinds a record may have are the CHECK's list, and every one of them has a fixed sentence or is digest only.
  const check = (await sql<{ def: string }>`select pg_get_constraintdef(c.oid) as def from pg_constraint c
    where c.conrelid = 'notifications'::regclass and c.contype = 'c' and pg_get_constraintdef(c.oid) like '%kind = ANY%'`
    .execute(admin)).rows[0]?.def ?? '';
  assert.deepEqual([...check.matchAll(/'([a-z_.]+)'::text/g)].map((match) => match[1]).sort(), [...storedNotificationKinds].sort());
  for (const kind of storedNotificationKinds) {
    const rule: NotificationRule = notificationRules[kind];
    if (rule.delivery === 'now') assert.ok(notificationSentence(kind).length > 0);
  }
  // The database refuses info sent at once, whoever writes it (the table owner here; the CHECK's own name).
  const f = await fixture(['ann']);
  await assert.rejects(admin.transaction().execute((tx) => sql`insert into notifications (id, tenant_id, recipient_id, kind,
      category, delivery, object_type, object_id, staff_message_id)
    values (${'ntf_' + randomUUID()}, ${f.tenantId}, ${f.ids.ann}, 'task.stuck_twice', 'info', 'now', 'task', 'tsk_fake',
      'stm_fake')`.execute(tx)), { code: '23514', constraint: 'notifications_now_not_info' });
  const taskId = await f.task('ann');
  await assert.rejects(f.notify('ann', f.ids.ann, 'task.stuck_twice', 'info', 'now', 'task', taskId, '', 'stm_' + randomUUID()),
    { code: '23514', constraint: 'notifications_now_not_info' });
});

void test('6: the same event sent twice is one record and one message', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  const input: NotificationInput = { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] };
  const first = await f.send('ann', input);
  assert.equal(first.length, 1);
  assert.deepEqual(await f.send('ann', input), [], 'the repeat writes nothing');
  assert.deepEqual(await f.notify('ann', f.ids.bob, 'dispatch.created', 'needs_person', 'digest', 'dispatch_card', id), null,
    'the unique key holds for the definer too');
  const [record] = await f.records('bob', id);
  assert.equal((await f.records('bob', id)).length, 1);
  const sent = await f.messages('bob');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].notification_id, record.id);
  assert.equal(record.staff_message_id, sent[0].id);
  // Another occurrence (a later redo) is another record.
  await f.send('ann', { ...input, kind: 'dispatch.redo', occurrence: 'dce_one' });
  await f.send('ann', { ...input, kind: 'dispatch.redo', occurrence: 'dce_two' });
  assert.equal((await f.records('bob', id)).filter((row) => row.kind === 'dispatch.redo').length, 2);
});

void test('7: br_notify refuses a recipient or a caller who is not a party of the object', async () => {
  const f = await fixture(['ann', 'bob', 'cat']);
  const id = await f.card('ann', { user: 'bob' });
  // cat is in the workspace but has nothing to do with the card.
  await refused(f.notify('ann', f.ids.cat, 'dispatch.created', 'needs_person', 'digest', 'dispatch_card', id), '42501');
  await refused(f.send('ann', { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.cat] }), '42501');
  await refused(f.notify('cat', f.ids.bob, 'dispatch.created', 'needs_person', 'digest', 'dispatch_card', id), '42501');
  await refused(f.notify('cat', f.ids.ann, 'dispatch.created', 'needs_person', 'digest', 'dispatch_card', id), '42501');
  // A task: only its asker is a party, as caller and as recipient.
  const taskId = await f.task('ann');
  await refused(f.notify('bob', f.ids.ann, 'task.stuck_twice', 'stuck_twice', 'digest', 'task', taskId), '42501');
  await refused(f.notify('ann', f.ids.bob, 'task.stuck_twice', 'stuck_twice', 'digest', 'task', taskId), '42501');
  await refused(f.notify('ann', f.ids.ann, 'mention.other_conversation', 'needs_person', 'digest', 'message', 'msg_fake'), '42501');
  // Another company's card is nobody's here.
  const other = await fixture(['dan', 'eve']);
  const theirs = await other.card('dan', { user: 'eve' });
  await refused(f.notify('ann', f.ids.ann, 'dispatch.created', 'needs_person', 'digest', 'dispatch_card', theirs), '42501');
  // Control: both parties, written.
  assert.ok(await f.notify('ann', f.ids.bob, 'dispatch.created', 'needs_person', 'digest', 'dispatch_card', id));
  assert.ok(await f.notify('bob', f.ids.ann, 'dispatch.submitted', 'needs_person', 'digest', 'dispatch_card', id));
});

void test('7: the notification party of a card is br_dispatch_party, for every kind of party (security §11)', async () => {
  const f = await fixture(['ann', 'bob', 'cat', 'dan', 'eve']);
  const annAgent = await f.agent('ann');
  const danAgent = await f.agent('dan');
  const cards = [
    await f.card('ann', { user: 'bob' }),
    await f.card('ann', { user: 'bob' }, { status: 'needs_confirm' }),
    await f.card('ann', { agent: danAgent }, { byAgent: annAgent }),
    await f.card('ann', { agent: danAgent }, { byAgent: annAgent, status: 'needs_confirm' }),
    await f.card('cat', { user: 'eve' }, { status: 'in_progress' }),
    await f.card('ann', { user: 'bob' }, { byAgent: danAgent, status: 'needs_confirm' }),
  ];
  const shapes: string[] = [];
  for (const id of cards) {
    for (const name of ['ann', 'bob', 'cat', 'dan', 'eve']) {
      const dispatchParty = await f.as(name, async (tx) => (await sql<{ party: boolean }>`select br_dispatch_party(${f.tenantId}, ${id}) as party`
        .execute(tx)).rows[0]?.party);
      const notifyParty = (await sql<{ party: boolean }>`select br_notify_party(${f.tenantId}, ${f.ids[name]}, 'dispatch_card', ${id}) as party`
        .execute(admin)).rows[0]?.party;
      assert.equal(notifyParty, dispatchParty, name + ' on ' + id);
      if (dispatchParty) shapes.push(name);
    }
  }
  assert.ok(shapes.includes('dan') && shapes.includes('eve') && shapes.includes('bob'), 'Agent owners and executors are parties');
  await sql`update member_tiers set tier = 'guest' where tenant_id = ${f.tenantId} and user_id = ${f.ids.eve}`.execute(admin);
  const eveParty = await f.as('eve', async (tx) => (await sql<{ party: boolean }>`select br_dispatch_party(${f.tenantId}, ${cards[4]}) as party`
    .execute(tx)).rows[0]?.party);
  const eveNotify = (await sql<{ party: boolean }>`select br_notify_party(${f.tenantId}, ${f.ids.eve}, 'dispatch_card', ${cards[4]}) as party`
    .execute(admin)).rows[0]?.party;
  assert.deepEqual([eveParty, eveNotify], [false, false], 'a guest is no party of an internal card');
});

void test('8: nobody reads the notifications of another person, and the app role cannot write them directly', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  await f.send('ann', { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] });
  const visible = (name: string) => f.as(name, async (tx) => (await sql<{ id: string }>`select id from notifications`.execute(tx)).rows.length);
  assert.equal(await visible('bob'), 1);
  assert.equal(await visible('ann'), 0, 'the sender does not read the recipient\'s record');
  const [record] = await f.records('bob');
  await refused(f.as('bob', (tx) => sql`insert into notifications (id, tenant_id, recipient_id, kind, category, delivery,
      object_type, object_id) values (${'ntf_' + randomUUID()}, ${f.tenantId}, ${f.ids.bob}, 'dispatch.transfer_decided', 'info',
      'digest', 'dispatch_card', ${id})`.execute(tx)), '42501');
  await refused(f.as('bob', (tx) => sql`update notifications set digested_at = now() where id = ${record.id}`.execute(tx)), '42501');
  await refused(f.as('bob', (tx) => sql`delete from notifications where id = ${record.id}`.execute(tx)), '42501');
  await refused(f.as('bob', (tx) => sql`insert into task_wait_entries (tenant_id, task_id, status, entered)
    values (${f.tenantId}, 'tsk_fake', 'waiting_bridge', 1)`.execute(tx)), '42501');
  // A 幕僚 message only points at its own owner's notification.
  await assert.rejects(f.as('ann', (tx) => sql`insert into staff_messages (id, tenant_id, owner_id, role, body, notification_id)
    values (${'stm_' + randomUUID()}, ${f.tenantId}, ${f.ids.ann}, 'staff', 'x', ${record.id})`.execute(tx)), { code: '23503' });
  // The list: own only, newest first, pages by id; another person's id or another company's is not found.
  for (let n = 0; n < 3; n += 1) {
    await f.send('ann', { kind: 'dispatch.redo', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob], occurrence: 'dce_' + String(n) });
  }
  const all = notificationPage.parse((await f.call('bob', '/notifications')).json);
  assert.equal(all.items.length, 4);
  assert.deepEqual(Object.keys(all.items[0] ?? {}).sort(), ['category', 'created_at', 'id', 'kind', 'object_id', 'object_type']);
  const first = notificationPage.parse((await f.call('bob', '/notifications?limit=2')).json);
  assert.deepEqual(first.items.map((item) => item.id), all.items.slice(0, 2).map((item) => item.id));
  const second = notificationPage.parse((await f.call('bob', '/notifications?limit=2&after=' + (first.next_after ?? ''))).json);
  assert.deepEqual(second.items.map((item) => item.id), all.items.slice(2).map((item) => item.id));
  assert.equal(second.next_after, null);
  assert.deepEqual(notificationPage.parse((await f.call('ann', '/notifications')).json).items, []);
  assert.equal((await f.call('ann', '/notifications?after=' + (record.id))).status, 404);
  const other = await fixture(['dan']);
  assert.equal((await other.call('dan', '/notifications?after=' + (record.id))).status, 404);
  assert.equal((await f.call('bob', '/notifications?limit=101')).status, 400);
  assert.equal((await f.call('bob', '/notifications?after=nope')).status, 400);
  assert.equal((await f.call('bob', '/notifications?mine=all')).status, 400);
});

void test('8: the list pages through records of the same millisecond without skipping one', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  // Three records microseconds apart in one millisecond, as a busy event writes them (the owner sets the times).
  const made: string[] = [];
  for (const micros of ['123100', '123200', '123300']) {
    const record = 'ntf_' + randomUUID();
    await sql`insert into notifications (id, tenant_id, recipient_id, kind, category, delivery, object_type, object_id, occurrence,
        created_at)
      values (${record}, ${f.tenantId}, ${f.ids.bob}, 'dispatch.transfer_decided', 'info', 'digest', 'dispatch_card', ${id},
        ${'dtr_' + micros}, ${'2026-12-12 09:00:00.' + micros + '+00'}::timestamptz)`.execute(admin);
    made.unshift(record);
  }
  const seen: string[] = [];
  let after = '';
  for (let page = 0; page < 4; page += 1) {
    const got = notificationPage.parse((await f.call('bob', '/notifications?limit=1' + (after ? '&after=' + after : ''))).json);
    seen.push(...got.items.map((item) => item.id));
    if (got.next_after === null) break;
    after = got.next_after;
  }
  assert.deepEqual(seen, made);
});

void test('9: a recipient who left the workspace gets nothing, and nothing fails', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  await sql`delete from "member" where "organizationId" = ${f.tenantId} and "userId" = ${f.ids.bob}`.execute(admin);
  assert.deepEqual(await f.send('ann', { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] }), []);
  assert.deepEqual(await f.records('bob'), []);
  assert.equal((await sql<{ n: string }>`select count(*) as n from staff_messages where tenant_id = ${f.tenantId}
    and owner_id = ${f.ids.bob}`.execute(admin)).rows[0]?.n, '0');
  // An Agent is no member either: never notified.
  const agentId = await f.agent('ann');
  const toAgent = await f.card('ann', { agent: agentId });
  assert.deepEqual(await f.send('ann', { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: toAgent, recipients: [agentId] }), []);
});

void test('10: the message is a fixed sentence: no title, reason or content; the record outlives the right to read', async () => {
  const f = await fixture(['ann', 'bob']);
  const secret = 'FAKE-' + randomUUID().slice(0, 8);
  const id = await f.card('ann', { user: 'bob' }, { title: '機密標題 ' + secret, reason: '原因 ' + secret });
  await f.send('ann', { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] });
  const taskId = await f.task('ann', 'running', '工作標題 ' + secret);
  await f.send('ann', { kind: 'task.stuck_twice', object_type: 'task', object_id: taskId, recipients: [f.ids.ann], occurrence: 'waiting_bridge' });
  const sent = [...await f.messages('bob'), ...await f.messages('ann')];
  assert.deepEqual(sent.map((message) => message.body), [notificationSentence('dispatch.created'), notificationSentence('task.stuck_twice')]);
  const stored = JSON.stringify(await sql`select * from notifications where tenant_id = ${f.tenantId}`.execute(admin));
  assert.ok(!stored.includes(secret), 'no record keeps the title or reason');
  // bob stops being a party (the table owner puts the card back to needs_confirm, past the triggers; no app write can): the card
  // is not found for him, his record and message stay as they are (the screen says 「這一項你已經看不到」, 04d).
  assert.equal((await f.call('bob', '/dispatch-cards/' + id)).status, 200);
  await admin.transaction().execute(async (tx) => {
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`update dispatch_cards set status = 'needs_confirm', auto = true where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx);
  });
  assert.equal((await f.call('bob', '/dispatch-cards/' + id)).status, 404);
  const listed = notificationPage.parse((await f.call('bob', '/notifications')).json);
  assert.deepEqual(listed.items.map((item) => item.object_id), [id]);
});

void test('11: an event transaction that fails leaves neither the notification nor its message', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  const failed = new Error('the event failed after notifying');
  await assert.rejects(f.as('ann', async (tx) => {
    await sendNotification(tx, { tenantId: f.tenantId, userId: f.ids.ann }, orchestrator,
      { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] });
    assert.equal((await sql<{ n: string }>`select count(*) as n from staff_messages where notification_id is not null`
      .execute(tx)).rows[0]?.n, '0', 'the caller does not read the recipient\'s message');
    throw failed;
  }), (error) => error === failed);
  assert.deepEqual(await f.records('bob'), []);
  assert.deepEqual(await f.messages('bob'), []);
  // A program error is refused before anything is written: unknown kind, a schedule's kind, a card kind writes nothing.
  await assert.rejects(f.send('ann', { kind: 'nope' as NotificationKind, object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] }),
    /Unknown notification kind/);
  await assert.rejects(f.send('ann', { kind: 'schedule.completed', object_type: 'task', object_id: id, recipients: [f.ids.bob] }),
    /A schedule sends/);
  assert.deepEqual(await f.send('ann', { kind: 'card.approval', object_type: 'approval', object_id: 'apr_fake', recipients: [f.ids.bob] }), []);
  assert.deepEqual(await f.records('bob'), []);
});

void test('12: the second entry into waiting_bridge or waiting_quota tells the asker once; card waits and scheduled work never', async () => {
  const f = await fixture(['ann', 'bob']);
  const session = { tenantId: f.tenantId, userId: f.ids.ann };
  const move = (taskId: string, to: TaskStatus) => withSession(db, session, async (tx) => {
    const row = await readTaskRow(tx, session, taskId, true);
    assert.ok(row);
    await orchestrator.setStatus(tx, session, row, to);
  });
  const stuck = async (taskId: string) => (await f.records('ann', taskId)).filter((row) => row.kind === 'task.stuck_twice');
  const entries = async (taskId: string) => Object.fromEntries((await sql<{ status: string; entered: number }>`select status, entered
    from task_wait_entries where tenant_id = ${f.tenantId} and task_id = ${taskId}`.execute(admin)).rows.map((row) => [row.status, row.entered]));

  const bridge = await f.task('ann');
  await move(bridge, 'waiting_bridge');
  assert.deepEqual(await stuck(bridge), [], 'the first wait is S6p-71\'s status message, no notification');
  await move(bridge, 'running');
  await move(bridge, 'waiting_quota');
  assert.deepEqual(await stuck(bridge), [], 'another wait is counted apart');
  await move(bridge, 'running');
  await move(bridge, 'waiting_bridge');
  const once = await stuck(bridge);
  assert.equal(once.length, 1, 'the second waiting_bridge tells the asker');
  assert.equal(once[0]?.category, 'stuck_twice');
  assert.equal(once[0]?.occurrence, 'waiting_bridge');
  assert.deepEqual((await f.messages('ann')).map((message) => message.body), [notificationSentence('task.stuck_twice')]);
  await move(bridge, 'running');
  await move(bridge, 'waiting_bridge');
  assert.equal((await stuck(bridge)).length, 1, 'never again after the second');
  assert.deepEqual(await entries(bridge), { waiting_bridge: 3, waiting_quota: 1 });

  // Twice awaiting_approval (two approvals in one task is normal): not counted, not sent.
  const approvals = await f.task('ann');
  for (let n = 0; n < 2; n += 1) {
    await move(approvals, 'awaiting_approval');
    await move(approvals, 'running');
  }
  assert.deepEqual(await stuck(approvals), []);
  assert.deepEqual(await entries(approvals), {});

  // A scheduled task (not a test run) is counted but not told: the schedule reports its own.
  const scheduled = await f.task('ann');
  const agentId = (await sql<{ agent_id: string }>`select agent_id from agent_tasks where tenant_id = ${f.tenantId} and id = ${scheduled}`
    .execute(admin)).rows[0]?.agent_id ?? '';
  const scheduleId = 'sch_s5b104_' + randomUUID().slice(0, 8);
  await sql`insert into schedules (id, tenant_id, owner_id, agent_id, company, title, instructions, trigger, completion,
      action_level, data_level)
    values (${scheduleId}, ${f.tenantId}, ${f.ids.ann}, ${agentId}, false, '假排程', '每天整理', '{}'::jsonb, '{}'::jsonb, 'A0', 'public')`
    .execute(admin);
  await sql`insert into schedule_runs (id, tenant_id, schedule_id, executor_id, task_id, test, status, location)
    values (${'run_s5b104_' + randomUUID().slice(0, 8)}, ${f.tenantId}, ${scheduleId}, ${f.ids.ann}, ${scheduled}, false,
      'running', 'owner_bridge')`.execute(admin);
  for (let n = 0; n < 2; n += 1) {
    await move(scheduled, 'waiting_bridge');
    await move(scheduled, 'running');
  }
  assert.deepEqual(await stuck(scheduled), []);
  assert.deepEqual(await entries(scheduled), { waiting_bridge: 2 });

  // The count is the asker's, through the definer only, for the status the task is in.
  await refused(f.as('bob', (tx) => sql`select br_task_wait_enter(${bridge}, 'waiting_bridge')`.execute(tx)), '42501');
  await refused(f.as('ann', (tx) => sql`select br_task_wait_enter(${approvals}, 'waiting_bridge')`.execute(tx)), '42501');
  await refused(f.as('ann', (tx) => sql`select br_task_wait_enter(${approvals}, 'running')`.execute(tx)), '22023');
  const readable = (name: string) => f.as(name, async (tx) => (await sql`select * from task_wait_entries`.execute(tx)).rows.length);
  assert.equal(await readable('ann'), 3);
  assert.equal(await readable('bob'), 0);

  // The Bridge sweep counts too (queued work whose asker has no Bridge online waits for one), as the asker.
  const swept = await f.task('ann', 'queued');
  await orchestrator.sweepBridges();
  await sql`update agent_tasks set status = 'queued' where tenant_id = ${f.tenantId} and id = ${swept}`.execute(admin);
  assert.deepEqual(await stuck(swept), []);
  await orchestrator.sweepBridges();
  assert.equal((await stuck(swept)).length, 1);
  assert.deepEqual(await entries(swept), { waiting_bridge: 2 });
});

void test('29: the three system definers refuse a session with a person', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  await refused(f.as('ann', (tx) => sql`select * from br_notification_due(now(), 10)`.execute(tx)), '42501');
  await refused(f.as('ann', (tx) => sql`select br_mark_digested(array['ntf_fake'])`.execute(tx)), '42501');
  await refused(f.as('ann', (tx) => sql`select br_notify_system(${f.ids.ann}, 'dispatch.overdue_origin', 'info', 'digest',
    'dispatch_card', ${id}, 'due', null)`.execute(tx)), '42501');
  // Control: as the system (a company and no person) the same calls work.
  const written = await f.system(async (tx) => (await sql<{ id: string | null }>`select br_notify_system(${f.ids.ann},
    'dispatch.overdue_origin', 'info', 'digest', 'dispatch_card', ${id}, '2026-12-11T00:00:00.000Z', null) as id`.execute(tx)).rows[0]?.id);
  assert.ok(written);
  const due = await f.system(async (tx) => (await sql<{ id: string }>`select id from br_notification_due(now() + interval '1 second', 10)`
    .execute(tx)).rows.map((row) => row.id));
  assert.deepEqual(due, [written]);
  assert.equal(await f.system(async (tx) => (await sql<{ n: number }>`select br_mark_digested(${[written]}::text[]) as n`.execute(tx)).rows[0]?.n), 1);
  assert.deepEqual(await f.system(async (tx) => (await sql`select id from br_notification_due(now() + interval '1 second', 10)`.execute(tx)).rows), []);
  // The system's own reminder to someone who is no party of the card is refused too.
  const other = await fixture(['cat']);
  await refused(other.system((tx) => sql`select br_notify_system(${other.ids.cat}, 'dispatch.overdue', 'needs_person', 'digest',
    'dispatch_card', ${id}, 'due', null)`.execute(tx)), '42501');
  const second = await f.system(async (tx) => (await sql<{ id: string | null }>`select br_notify_system(${f.ids.ann},
    'dispatch.overdue_origin', 'info', 'digest', 'dispatch_card', ${id}, '2026-12-12T00:00:00.000Z', null) as id`.execute(tx)).rows[0]?.id);
  assert.ok(second);
  assert.equal(await other.system(async (tx) => (await sql<{ n: number }>`select br_mark_digested(${[second]}::text[]) as n`
    .execute(tx)).rows[0]?.n), 0);
  assert.equal((await sql<{ digested_at: Date | null }>`select digested_at from notifications where id = ${second}`.execute(admin))
    .rows[0]?.digested_at, null);
});

void test('31: br_notify_system sends overdue reminders only', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  for (const kind of ['dispatch.created', 'dispatch.done', 'task.stuck_twice', 'dispatch.transfer_decided']) {
    await refused(f.system((tx) => sql`select br_notify_system(${f.ids.bob}, ${kind}, 'info', 'digest', 'dispatch_card', ${id},
      'due', null)`.execute(tx)), '42501');
  }
  // sendNotification as the system: the overdue reminder, at once to the executor (with its message).
  const sent = await f.system((tx) => sendNotification(tx, { tenantId: f.tenantId, userId: null }, orchestrator,
    { kind: 'dispatch.overdue', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob], occurrence: '2026-12-11T00:00:00.000Z' }));
  assert.equal(sent.length, 1);
  assert.deepEqual((await f.messages('bob')).map((message) => message.body), [notificationSentence('dispatch.overdue')]);
  await refused(f.system((tx) => sendNotification(tx, { tenantId: f.tenantId, userId: null }, orchestrator,
    { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] })), '42501');
});

void test('31: a person never sends an overdue reminder through br_notify', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  // Both are parties of the card, and the shape is the rules table's: only the kind is the system job's.
  await refused(f.notify('bob', f.ids.ann, 'dispatch.overdue_origin', 'info', 'digest', 'dispatch_card', id, 'due'), '42501');
  await refused(f.notify('ann', f.ids.bob, 'dispatch.overdue', 'needs_person', 'now', 'dispatch_card', id, 'due',
    'stm_' + randomUUID()), '42501');
  assert.deepEqual(await f.records('ann'), []);
  assert.deepEqual(await f.records('bob'), []);
});

void test('31b: br_notify sends only the kinds a person sends (allow-list)', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  // Both are parties of the card and each kind is in the table's CHECK: only the allow-list refuses them.
  for (const kind of ['dispatch.auto_accepted', 'dispatch.cap_streak']) {
    await refused(f.notify('bob', f.ids.ann, kind, 'info', 'digest', 'dispatch_card', id, 'k'), '42501');
  }
  // A kind nobody listed is refused by the function, not left to the table's CHECK (23514).
  await refused(f.notify('bob', f.ids.ann, 'dispatch.self_completed', 'info', 'digest', 'dispatch_card', id, 'k'), '42501');
  assert.deepEqual(await f.records('ann'), []);
  // A listed kind still goes through.
  assert.notEqual(await f.notify('bob', f.ids.ann, 'dispatch.submitted', 'info', 'digest', 'dispatch_card', id, 'k'), null);
});

void test('9: the overdue job skips a recipient who left the workspace and keeps the rest of its batch', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  await sql`delete from "member" where "organizationId" = ${f.tenantId} and "userId" = ${f.ids.bob}`.execute(admin);
  // One system transaction, as the overdue batch runs: the one who left gets null, the asker still gets theirs.
  const written = await f.system(async (tx) => {
    const notify = async (recipient: string, kind: string) => (await sql<{ id: string | null }>`select br_notify_system(${recipient},
      ${kind}, 'info', 'digest', 'dispatch_card', ${id}, '2026-12-11T00:00:00.000Z', null) as id`.execute(tx)).rows[0]?.id ?? null;
    return [await notify(f.ids.bob, 'dispatch.overdue'), await notify(f.ids.ann, 'dispatch.overdue_origin')];
  });
  assert.equal(written[0], null);
  assert.ok(written[1]);
  assert.deepEqual(await f.records('bob'), []);
  assert.deepEqual((await f.records('ann')).map((row) => row.id), [written[1]]);
});

void test('8: a notification never points at a message that already exists, for a person or the system', async () => {
  const f = await fixture(['ann', 'bob']);
  const id = await f.card('ann', { user: 'bob' });
  await f.send('ann', { kind: 'dispatch.created', object_type: 'dispatch_card', object_id: id, recipients: [f.ids.bob] });
  const [existing] = await f.messages('bob');
  assert.ok(existing);
  await refused(f.notify('ann', f.ids.bob, 'dispatch.done', 'done', 'now', 'dispatch_card', id, 'again', existing.id), '42501');
  await refused(f.system((tx) => sql`select br_notify_system(${f.ids.bob}, 'dispatch.overdue', 'needs_person', 'now',
    'dispatch_card', ${id}, '2026-12-11T00:00:00.000Z', ${existing.id})`.execute(tx)), '42501');
  assert.deepEqual((await f.records('bob')).map((row) => row.kind), ['dispatch.created']);
});

void test('1: the database refuses a record whose message, object or digest stamp does not fit its kind and delivery (CHECK)', async () => {
  const f = await fixture(['ann']);
  const insert = (values: { kind: string; category: string; delivery: string; objectType: string; message: string | null;
    digested: boolean }) => admin.transaction().execute((tx) => sql`insert into notifications (id, tenant_id, recipient_id, kind,
      category, delivery, object_type, object_id, staff_message_id, digested_at)
    values (${'ntf_' + randomUUID()}, ${f.tenantId}, ${f.ids.ann}, ${values.kind}, ${values.category}, ${values.delivery},
      ${values.objectType}, 'obj_fake', ${values.message}, ${values.digested ? sql`now()` : null})`.execute(tx));
  const ok = { kind: 'dispatch.done', category: 'done', delivery: 'digest', objectType: 'dispatch_card', message: null, digested: false };
  // Sent at once without a message, or in the digest with one.
  await assert.rejects(insert({ ...ok, delivery: 'now' }), { code: '23514', constraint: 'notifications_now_has_message' });
  await assert.rejects(insert({ ...ok, message: 'stm_fake' }), { code: '23514', constraint: 'notifications_now_has_message' });
  // A kind about another type of object.
  await assert.rejects(insert({ ...ok, kind: 'task.stuck_twice', category: 'stuck_twice' }), { code: '23514', constraint: 'notifications_kind_object' });
  await assert.rejects(insert({ ...ok, objectType: 'task' }), { code: '23514', constraint: 'notifications_kind_object' });
  // Marked digested while it was sent at once.
  await assert.rejects(insert({ ...ok, delivery: 'now', message: 'stm_fake', digested: true }), { code: '23514', constraint: 'notifications_digest_only' });
  // Control: the same digest row fits.
  await insert(ok);
});
