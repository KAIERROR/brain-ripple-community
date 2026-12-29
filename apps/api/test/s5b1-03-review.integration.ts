import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { dispatchCardDetail, dispatchCardRecord, dispatchResult, dispatchRollup } from '@brain-ripple/contracts/dispatch';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession } from '../src/db.ts';
import {
  DispatchAutoAccept, dispatchAutoAcceptCron, dispatchAutoAcceptLimit, dispatchAutoAcceptQueue,
} from '../src/dispatch-auto-accept.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz(),
  () => undefined);
const tenantOf = new Map<string, string>();
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
}, audit, { authzSync: sync, bridgeTokenPepper: 'test-pepper-' + randomUUID() });
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined });
const job = new DispatchAutoAccept(db, orchestrator, audit, { log: () => undefined });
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
const detail = (json: unknown) => dispatchCardDetail.parse(json);

/** A workspace of fake inner members. */
async function fixture(names: string[]) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b103b_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s5b103b_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-03b fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-03b fixture', ${tenantId}, now())`.execute(tx);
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
  /** `who` calls the API; the answer's JSON, or null. */
  const call = async (who: string, path: string, body?: object, method = body ? 'POST' : 'GET') => {
    const response = await fetch('http://' + base + '/api' + path, {
      method, headers: { cookie: ids[who] ?? '', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) as { error?: { code: string } } : null;
    return { status: response.status, json, code: json?.error?.code };
  };
  const as = <T>(name: string, work: (tx: Tx) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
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
      values (${id}, ${tenantId}, ${'派工測試 ' + id.slice(3, 9)}, '', ${ids[owner]}, 'open', ${ids[owner]}, ${level})`.execute(admin);
    return id;
  };
  /** An open task of `agentId` that `asker` asked: where that Agent may dispatch for someone who is not its owner. */
  const task = async (agentId: string, asker: string) => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        task: { title: '派工測試', instructions: '派工測試', expected_output: '' }, context: { message_ids: [], source_ids: [] } })}::jsonb)`
      .execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids[asker]}, 'running', 'bridge', 'internal',
        ${'req_' + id.slice(4)})`.execute(admin);
    return id;
  };
  const card = async (asker: string, to: string, options: { byAgent?: string; parent?: string; level?: string;
    held?: boolean } = {}) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    const level = options.level ?? 'internal';
    const workItem = await item(asker, level);
    const [dispatcherKind, dispatcherId] = options.byAgent === undefined ? ['user', ids[asker]] : ['agent', options.byAgent];
    const [toKind, toId] = to.startsWith('agt_') ? ['agent', to] : ['user', ids[to]];
    const owned = options.byAgent === undefined || (await sql<{ owner_id: string }>`select owner_id from agents
      where tenant_id = ${tenantId} and id = ${options.byAgent}`.execute(admin)).rows[0]?.owner_id === ids[asker];
    const parentTask = owned || options.byAgent === undefined ? null : await task(options.byAgent, asker);
    await as(asker, (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
        assignee_kind, assignee_id, origin_user_id, parent_work_item_id, data_level, reason, expected_output, status, handler_ids, auto,
        parent_task_id)
      values (${id}, ${tenantId}, ${workItem}, ${dispatcherKind}, ${dispatcherId}, ${toKind}, ${toId}, ${ids[asker]},
        ${options.parent ?? null}, ${level}, '請幫忙整理', '一份摘要', ${options.held ? 'needs_confirm' : 'pending'},
        ${sql`array[${toKind + ':' + toId}]`}, ${options.held ?? false}, ${parentTask})`.execute(tx));
    // Held at a cap: its Agent's event says so, as the Bridge writes it with the card.
    if (options.held) await as(asker, (tx) => sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id)
      values (${'dce_' + randomUUID().slice(0, 12)}, ${tenantId}, ${id}, 'needs_confirm', ${dispatcherKind}, ${dispatcherId})`.execute(tx));
    return id;
  };
  /** The executor takes the card and hands in `summary`: the card as the API answers it. */
  const deliver = async (who: string, id: string, summary = '整理好了') => {
    const accepted = await call(who, '/dispatch-cards/' + id + '/accept', { expected_version: 1 });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    return submit(who, id, record(accepted.json).version, summary);
  };
  const submit = async (who: string, id: string, version: number, summary: string) => {
    const submitted = await call(who, '/dispatch-cards/' + id + '/submit', { expected_version: version, summary });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
    return record(submitted.json);
  };
  const results = async (id: string) => (await sql<{ summary: string; accepted_by_kind: string; accepted_by_id: string | null;
    space_id: string | null }>`select summary, accepted_by_kind, accepted_by_id, space_id from dispatch_results
    where tenant_id = ${tenantId} and card_id = ${id}`.execute(admin)).rows;
  const refusals = async (id: string) => (await sql<{ refused: string }>`select metadata->>'refused' as refused
    from audit_records where tenant_id = ${tenantId} and object_id = ${id} and action = 'dispatch.reviewed'
      and metadata ? 'refused' order by seq`.execute(admin)).rows.map((row) => row.refused);
  /** The card was handed in `minutes` ago (as the table owner: the app cannot move these). */
  const handedIn = (id: string, minutes: number) => sql`update dispatch_cards
    set submitted_at = now() - make_interval(mins => ${minutes}),
      auto_accept_at = now() - make_interval(mins => ${minutes}) + interval '72 hours'
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  const actions = async (id: string) => (await sql<{ action: string; actor_id: string | null }>`select action, actor_id
    from audit_records where tenant_id = ${tenantId} and object_id = ${id} order by seq`.execute(admin)).rows;
  return { tenantId, ids, as, call, agent, item, card, deliver, submit, results, refusals, handedIn, actions };
}

void test('(1) a person dispatches, a person executes: submitted waits for the dispatcher, accept archives', async () => {
  const f = await fixture(['boss', 'doer', 'peer']);
  const id = await f.card('boss', 'doer');
  const submitted = await f.deliver('doer', id, '第一版摘要');
  assert.equal(submitted.status, 'submitted');
  assert.deepEqual(submitted.reviewer, { kind: 'user', id: f.ids.boss });
  assert.ok(submitted.auto_accept_at !== null && submitted.submitted_at !== null);
  assert.equal(Date.parse(submitted.auto_accept_at) - Date.parse(submitted.submitted_at), 72 * 3_600_000);
  // Nothing to read before acceptance.
  assert.equal((await f.call('boss', '/dispatch-cards/' + id + '/result')).status, 404);

  const accepted = await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: submitted.version, accept: true });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const done = record(accepted.json);
  assert.deepEqual([done.status, done.accepted_by_kind, done.reviewer, done.redo_count], ['done', 'user', null, 0]);
  assert.ok(done.accepted_at !== null);
  const rows = await f.results(id);
  const space = (await sql<{ space_id: string | null }>`select w.space_id from work_items w join dispatch_cards c
    on c.tenant_id = w.tenant_id and c.work_item_id = w.id where c.tenant_id = ${f.tenantId} and c.id = ${id}`.execute(admin)).rows[0];
  assert.deepEqual(rows, [{ summary: '第一版摘要', accepted_by_kind: 'user', accepted_by_id: f.ids.boss, space_id: space.space_id }]);
  for (const who of ['boss', 'doer']) {
    const result = await f.call(who, '/dispatch-cards/' + id + '/result');
    assert.equal(result.status, 200, who);
    assert.equal(dispatchResult.parse(result.json).summary, '第一版摘要');
  }
  assert.equal((await f.call('peer', '/dispatch-cards/' + id + '/result')).status, 404);
  const audited = (await sql<{ action: string }>`select action from audit_records where tenant_id = ${f.tenantId}
    and object_id = ${id} and action in ('dispatch.reviewed', 'dispatch.archived') order by seq`.execute(admin)).rows;
  assert.deepEqual(audited.map((row) => row.action), ['dispatch.reviewed', 'dispatch.archived']);
});

void test('(2) 退回修改 needs a reason, clears the review, and the next 72 hours start from the new submission', async () => {
  const f = await fixture(['boss', 'doer']);
  const id = await f.card('boss', 'doer');
  const first = await f.deliver('doer', id, '第一版');
  for (const body of [{ accept: false }, { accept: false, note: '   ' }]) {
    const refused = await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: first.version, ...body });
    assert.deepEqual([refused.status, refused.code], [422, 'REASON_REQUIRED']);
  }
  const back = await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: first.version, accept: false,
    note: '數字要對到第三季' });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  const redo = record(back.json);
  assert.deepEqual([redo.status, redo.redo_count, redo.submitted_at, redo.auto_accept_at, redo.reviewer],
    ['in_progress', 1, null, null, null]);
  const detail = await f.call('doer', '/dispatch-cards/' + id);
  const events = (detail.json as { events: { type: string; note: string | null }[] }).events;
  assert.deepEqual(events.filter((event) => event.type === 'redo').map((event) => event.note), ['數字要對到第三季']);

  const second = await f.submit('doer', id, redo.version, '第二版');
  assert.ok(second.submitted_at !== null && first.submitted_at !== null && second.auto_accept_at !== null);
  assert.ok(Date.parse(second.submitted_at) > Date.parse(first.submitted_at));
  assert.equal(Date.parse(second.auto_accept_at) - Date.parse(second.submitted_at), 72 * 3_600_000);
  assert.equal((await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: second.version, accept: true })).status, 200);
  // The result keeps the last submission's summary.
  assert.deepEqual((await f.results(id)).map((row) => row.summary), ['第二版']);
  assert.deepEqual(await f.refusals(id), ['reason_required', 'reason_required']);
});

void test('(2) refused reviews count against the rate limit, so they cannot fill the audit log', async () => {
  const f = await fixture(['boss', 'doer']);
  const id = await f.card('boss', 'doer');
  const first = await f.deliver('doer', id);
  // One card of theirs and one made-up id, both with no reason written: 20 a minute in all, each audited once.
  const madeUp = 'dsp_' + randomUUID().slice(0, 12);
  const noReason = (card: string) => f.call('boss', '/dispatch-cards/' + card + '/review',
    { expected_version: first.version, accept: false });
  for (let index = 0; index < 10; index++) {
    assert.deepEqual([(await noReason(id)).code, (await noReason(madeUp)).code], ['REASON_REQUIRED', 'NOT_FOUND']);
  }
  for (const card of [id, madeUp, id]) {
    const limited = await noReason(card);
    assert.deepEqual([limited.status, limited.code], [429, 'RATE_LIMITED']);
  }
  assert.deepEqual([(await f.refusals(id)).length, (await f.refusals(madeUp)).length], [10, 10]);
});

void test('(3) only the current reviewer reviews: 403 for the executor, 404 for anyone else, 409s, all audited', async () => {
  const f = await fixture(['boss', 'doer', 'peer']);
  const other = await fixture(['stranger']);
  const id = await f.card('boss', 'doer');
  const accepted = record((await f.call('doer', '/dispatch-cards/' + id + '/accept', { expected_version: 1 })).json);
  // Not waiting for review yet.
  const early = await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: accepted.version, accept: true });
  assert.deepEqual([early.status, early.code], [409, 'NOT_SUBMITTED']);
  const submitted = await f.submit('doer', id, accepted.version, '好了');
  const review = (who: string, version = submitted.version, call = f.call) =>
    call(who, '/dispatch-cards/' + id + '/review', { expected_version: version, accept: true });
  assert.deepEqual([(await review('doer')).status, (await review('doer')).code], [403, 'FORBIDDEN']);
  assert.equal((await review('peer')).status, 404);
  assert.equal((await review('stranger', submitted.version, other.call)).status, 404);
  assert.deepEqual([(await review('boss', submitted.version - 1)).code], ['CARD_CHANGED']);
  assert.equal((await f.call('doer', '/dispatch-cards/' + id)).json !== null, true);
  assert.equal((await review('boss')).status, 200);
  assert.deepEqual(await f.refusals(id), ['not_submitted', 'not_reviewer', 'not_reviewer', 'not_found', 'card_changed']);
  // The stranger's attempt is in their own company's log, with no read of the card.
  const theirs = (await sql<{ refused: string }>`select metadata->>'refused' as refused from audit_records
    where tenant_id = ${other.tenantId} and object_id = ${id}`.execute(admin)).rows.map((row) => row.refused);
  assert.deepEqual(theirs, ['not_found']);
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from dispatch_results where tenant_id = ${f.tenantId}
    and card_id = ${id}`.execute(admin)).rows[0].n, 1);
});

void test('(6) a card the asker gave themselves is done on submit, archived, with no review step', async () => {
  const f = await fixture(['asker']);
  const mine = await f.agent('asker');
  const id = await f.card('asker', 'asker', { byAgent: mine });
  const done = await f.deliver('asker', id, '自己做完了');
  assert.deepEqual([done.status, done.accepted_by_kind, done.reviewer, done.submitted_at], ['done', 'self', null, null]);
  const detail = await f.call('asker', '/dispatch-cards/' + id);
  const types = (detail.json as { events: { type: string }[] }).events.map((event) => event.type);
  assert.ok(types.includes('self_completed') && !types.includes('submitted'), types.join(','));
  assert.deepEqual(await f.results(id), [{ summary: '自己做完了', accepted_by_kind: 'self', accepted_by_id: f.ids.asker,
    space_id: null }]);
  assert.equal((await f.call('asker', '/dispatch-cards/' + id + '/review', { expected_version: done.version, accept: true })).code,
    'NOT_SUBMITTED');
});

void test('(8) an Agent executes for a person: the card waiting for review is in the person\'s 我在等的', async () => {
  const f = await fixture(['boss', 'owner']);
  const worker = await f.agent('owner');
  const id = await f.card('boss', worker);
  // The Agent executes through the Bridge (02c); here its owner writes the same steps as the app role, summary first.
  await f.as('owner', async (tx) => {
    await sql`update dispatch_cards set status = 'in_progress' where id = ${id}`.execute(tx);
    await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
      values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'submitted', 'agent', ${worker}, 'Agent 的成果')`.execute(tx);
    await sql`update dispatch_cards set status = 'submitted' where id = ${id}`.execute(tx);
  });
  const waiting = await f.call('boss', '/dispatch-cards?box=waiting');
  const items = (waiting.json as { items: unknown[] }).items.map(record);
  assert.deepEqual(items.map((item) => [item.id, item.status, item.reviewer?.id]), [[id, 'submitted', f.ids.boss]]);
  assert.deepEqual((await f.call('owner', '/dispatch-cards?box=waiting')).json, { items: [] });
  assert.equal((await f.call('owner', '/dispatch-cards/' + id + '/review', { expected_version: items[0].version, accept: true })).code,
    'FORBIDDEN');
  const done = await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: items[0].version, accept: true });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.deepEqual((await f.results(id)).map((row) => row.summary), ['Agent 的成果']);
  assert.deepEqual((await f.call('boss', '/dispatch-cards?box=waiting')).json, { items: [] });
});

void test('(9) the reviewer is never the executor: a dispatching Agent the executor owns hands the review to the asker', async () => {
  const f = await fixture(['asker', 'doer']);
  const doers = await f.agent('doer');
  const id = await f.card('asker', 'doer', { byAgent: doers });
  const submitted = await f.deliver('doer', id);
  assert.deepEqual(submitted.reviewer, { kind: 'user', id: f.ids.asker });
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/review', { expected_version: submitted.version, accept: true })).code,
    'FORBIDDEN');
  assert.equal((await f.call('asker', '/dispatch-cards/' + id + '/review', { expected_version: submitted.version, accept: true })).status,
    200);
});

void test('(10) a result is its card\'s parties\' alone and never changes', async () => {
  const f = await fixture(['boss', 'doer', 'peer']);
  const id = await f.card('boss', 'doer');
  const submitted = await f.deliver('doer', id);
  await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: submitted.version, accept: true });
  const asPeer = await withSession(db, { tenantId: f.tenantId, userId: f.ids.peer }, (tx) =>
    sql<{ n: number }>`select count(*)::int as n from dispatch_results where card_id = ${id}`.execute(tx));
  assert.equal(asPeer.rows[0].n, 0);
  await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.boss }, (tx) =>
    sql`update dispatch_results set summary = '改掉' where card_id = ${id}`.execute(tx)), { code: '42501' });
  assert.deepEqual((await f.results(id)).map((row) => row.summary), ['整理好了']);
});

void test('(11) the rollup: an empty one on the first acceptance, links resolved per reader, the note for its writers', async () => {
  const f = await fixture(['boss', 'doer', 'peer', 'third', 'asker2', 'outsider']);
  const parent = await f.item('boss');
  assert.equal((await f.call('boss', '/work-items/' + parent + '/rollup')).status, 404);
  const mineCard = await f.card('boss', 'doer', { parent });
  const theirs = await f.card('peer', 'third', { parent });
  const viaAgent = await f.card('asker2', 'third', { parent, byAgent: await f.agent('asker2') });
  const submitted = await f.deliver('doer', mineCard);
  assert.equal((await f.call('boss', '/dispatch-cards/' + mineCard + '/review', { expected_version: submitted.version, accept: true }))
    .status, 200);

  const read = await f.call('boss', '/work-items/' + parent + '/rollup');
  assert.equal(read.status, 200, JSON.stringify(read.json));
  const rollup = dispatchRollup.parse(read.json);
  assert.deepEqual([rollup.note, rollup.note_by, rollup.can_edit, rollup.version], [null, null, true, 1]);
  assert.equal(rollup.links.length, 3);
  const [first, second, third] = rollup.links;
  assert.ok(first.visible && first.card_id === mineCard && first.status === 'done' && first.accepted_at !== null);
  // The other dispatchers' cards: boss is no party of them, so no id and no title.
  assert.deepEqual([second, third], [{ visible: false }, { visible: false }]);
  assert.ok(!JSON.stringify(rollup).includes(theirs) && !JSON.stringify(rollup).includes(viaAgent));
  // The other dispatcher reads their own card and not boss's.
  const peers = dispatchRollup.parse((await f.call('peer', '/work-items/' + parent + '/rollup')).json);
  assert.deepEqual(peers.links.map((link) => link.visible), [false, true, false]);
  assert.equal(peers.can_edit, true);
  // Reads (its Agent dispatched a child card) but writes only through the Bridge: no edit button, and 403 below.
  const askerView = dispatchRollup.parse((await f.call('asker2', '/work-items/' + parent + '/rollup')).json);
  assert.deepEqual([askerView.can_edit, askerView.links.map((link) => link.visible)], [false, [false, false, true]]);
  // Not a reader (the executor of a child card, someone unrelated): 404, also for the note.
  for (const who of ['doer', 'outsider']) {
    assert.equal((await f.call(who, '/work-items/' + parent + '/rollup')).status, 404, who);
    assert.equal((await f.call(who, '/work-items/' + parent + '/rollup/note', { expected_version: 1, note: '偷寫' }, 'PUT')).status,
      404, who);
  }

  // Straight on the database as the app role: the child-card definer (migration 136) answers a rollup reader only, and
  // in its own company only; the ids it gives never reach a reader who is no party (the links above).
  const childIds = (who: string) => f.as(who, async (tx) =>
    (await sql<{ card_id: string }>`select card_id from br_dispatch_rollup_cards(${parent})`.execute(tx)).rows.map((row) => row.card_id));
  assert.deepEqual(await childIds('boss'), [mineCard, theirs, viaAgent]);
  assert.deepEqual(await childIds('doer'), []);
  assert.deepEqual(await childIds('outsider'), []);
  const elsewhere = await fixture(['stranger']);
  assert.deepEqual(await elsewhere.as('stranger', async (tx) =>
    (await sql`select card_id from br_dispatch_rollup_cards(${parent})`.execute(tx)).rows), []);

  const noted = await f.call('boss', '/work-items/' + parent + '/rollup/note', { expected_version: 1, note: '三份都齊了再交' }, 'PUT');
  assert.equal(noted.status, 200, JSON.stringify(noted.json));
  const after = dispatchRollup.parse(noted.json);
  assert.deepEqual([after.note, after.note_by, after.version], ['三份都齊了再交', { kind: 'user', id: f.ids.boss }, 2]);
  assert.equal((await f.call('boss', '/work-items/' + parent + '/rollup/note', { expected_version: 1, note: '舊版' }, 'PUT')).code,
    'CARD_CHANGED');
  // A person who dispatched a child card writes it too; the asker of a card an Agent dispatched reads but does not write.
  assert.equal((await f.call('peer', '/work-items/' + parent + '/rollup/note', { expected_version: 2, note: '我這份週五交' }, 'PUT'))
    .status, 200);
  const askers = await f.call('asker2', '/work-items/' + parent + '/rollup/note', { expected_version: 3, note: '我也想寫' }, 'PUT');
  assert.deepEqual([askers.status, askers.code], [403, 'FORBIDDEN']);
  const cleared = await f.call('boss', '/work-items/' + parent + '/rollup/note', { expected_version: 3, note: null }, 'PUT');
  assert.equal(dispatchRollup.parse(cleared.json).note, null);
  const noteAudit = (await sql<{ n: number }>`select count(*)::int as n from audit_records where tenant_id = ${f.tenantId}
    and action = 'dispatch.rollup_noted'`.execute(admin)).rows[0].n;
  assert.equal(noteAudit, 3);
});

void test('(12) a dispatcher moved below the level: the rollup hides the card, and its result and review are gone', async () => {
  const f = await fixture(['boss', 'doer']);
  const parent = await f.item('boss');
  const kept = await f.card('boss', 'doer', { parent });
  const hidden = await f.card('boss', 'doer', { parent, level: 'confidential' });
  const waiting = await f.card('boss', 'doer', { parent, level: 'confidential' });
  for (const id of [kept, hidden]) {
    const submitted = await f.deliver('doer', id, '成果 ' + id);
    assert.equal((await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: submitted.version, accept: true }))
      .status, 200);
  }
  const pending = await f.deliver('doer', waiting);
  const links = async () => dispatchRollup.parse((await f.call('boss', '/work-items/' + parent + '/rollup')).json).links;
  assert.deepEqual((await links()).map((link) => link.visible), [true, true, true], 'an inner dispatcher reads confidential');
  assert.equal((await f.call('boss', '/dispatch-cards/' + hidden + '/result')).status, 200);

  // Boss moves to the outer circle, which reads internal and not confidential.
  await sql`update member_tiers set tier = 'outer', updated_at = now() - interval '10 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids.boss}`.execute(admin);
  const object = { type: 'tenant', id: f.tenantId } as const;
  await sync.markPendingCommitted(f.tenantId, object);
  assert.equal(await sync.flush(f.tenantId, [object]), true);

  const [first, second, third] = await links();
  assert.ok(first.visible && first.card_id === kept);
  assert.deepEqual([second, third], [{ visible: false }, { visible: false }]);
  assert.equal((await f.call('boss', '/dispatch-cards/' + kept + '/result')).status, 200);
  assert.equal((await f.call('boss', '/dispatch-cards/' + hidden + '/result')).status, 404);
  assert.equal((await f.call('boss', '/dispatch-cards/' + waiting + '/review', { expected_version: pending.version, accept: true }))
    .status, 404);
  assert.deepEqual(await f.results(waiting), []);
});

void test('only inner and core are offered the rollup note and write it; an outer or guest reader still reads it', async () => {
  const f = await fixture(['boss', 'owen', 'gwen', 'olga', 'doer']);
  const roles = [['owen', 'outer', 'internal', 'owner'], ['gwen', 'guest', 'public', 'owner'],
    ['olga', 'outer', 'internal', 'dispatcher']] as const;
  const noted = async () => (await sql<{ n: number }>`select count(*)::int as n from audit_records where tenant_id = ${f.tenantId}
    and action = 'dispatch.rollup_noted'`.execute(admin)).rows[0].n;
  for (const [index, [who, tier, level, role]] of roles.entries()) {
    const says = `${tier} ${role}`;
    const parent = await f.item(role === 'owner' ? who : 'boss', level);
    if (role === 'dispatcher') await f.card(who, 'doer', { parent, level });
    await sql`insert into dispatch_rollups (id, tenant_id, parent_work_item_id)
      values (${'drl_' + randomUUID()}, ${f.tenantId}, ${parent})`.execute(admin);
    const path = '/work-items/' + parent + '/rollup';
    const read = async () => {
      const answer = await f.call(who, path);
      assert.equal(answer.status, 200, says + ': ' + JSON.stringify(answer.json));
      const { can_edit, note, note_by, version } = dispatchRollup.parse(answer.json);
      return { can_edit, note, note_by, version };
    };
    // While inner: offered, and written.
    assert.deepEqual(await read(), { can_edit: true, note: null, note_by: null, version: 1 }, says);
    const first = await f.call(who, path + '/note', { expected_version: 1, note: '進度' }, 'PUT');
    assert.equal(first.status, 200, says + ': ' + JSON.stringify(first.json));
    assert.equal(await noted(), index + 1, says);

    await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
      where tenant_id = ${f.tenantId} and user_id = ${f.ids[who]}`.execute(admin);
    const object = { type: 'tenant', id: f.tenantId } as const;
    await sync.markPendingCommitted(f.tenantId, object);
    assert.equal(await sync.flush(f.tenantId, [object]), true);

    const now = { can_edit: false, note: '進度', note_by: { kind: 'user', id: f.ids[who] }, version: 2 };
    assert.equal((await read()).can_edit, false, says + ': not offered');
    assert.deepEqual(await read(), now, says + ': still read');
    for (const note of ['改寫', null]) {
      const answer = await f.call(who, path + '/note', { expected_version: 2, note }, 'PUT');
      assert.deepEqual([answer.status, answer.code], [403, 'FORBIDDEN'], says);
    }
    assert.deepEqual(await read(), now, says + ': the note and its version are as they were');
    assert.equal(await noted(), index + 1, says + ': no audit record');
  }
});

void test('the rollup links a card stopped before its asker confirmed it for that asker, not for its executor or the Agent owner', async () => {
  const f = await fixture(['boss', 'doer', 'asker2', 'lead']);
  const parent = await f.item('boss');
  const accepted = await f.card('boss', 'doer', { parent });
  const submitted = await f.deliver('doer', accepted);
  assert.equal((await f.call('boss', '/dispatch-cards/' + accepted + '/review', { expected_version: submitted.version, accept: true }))
    .status, 200);
  // asker2's task runs on lead's Agent, which gives boss two cards: one goes out, one is held. boss owns the parent too.
  const byAgent = await f.agent('lead');
  const sent = await f.card('asker2', 'boss', { parent, byAgent });
  const held = await f.card('asker2', 'boss', { parent, byAgent, held: true });
  const read = async (who: string) => {
    const answer = await f.call(who, '/work-items/' + parent + '/rollup');
    assert.equal(answer.status, 200, who + ': ' + JSON.stringify(answer.json));
    return dispatchRollup.parse(answer.json).links.map((link) => link.visible && [link.card_id, link.status]);
  };
  const done = [accepted, 'done'];
  assert.deepEqual(await read('asker2'), [false, [sent, 'pending'], false], 'the asker, while it waits');
  assert.deepEqual(await read('boss'), [done, [sent, 'pending'], false], 'the executor, while it waits');
  assert.deepEqual(await read('lead'), [false, [sent, 'pending'], false], 'the Agent owner, while it waits');

  for (const id of [sent, held]) {
    const stopped = await f.call('asker2', '/dispatch-cards/' + id + '/cancel', { expected_version: 1, reason: '不用了' });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  }
  assert.deepEqual(await read('asker2'), [false, [sent, 'stopped'], [held, 'stopped']], 'the asker, after the stop');
  assert.deepEqual(await read('boss'), [done, [sent, 'stopped'], false], 'the executor, after the stop');
  assert.deepEqual(await read('lead'), [false, [sent, 'stopped'], false], 'the Agent owner, after the stop');
});

void test('(13) no card, no review: a made-up card id is 404, and a DM to an Agent has no review path', async () => {
  const f = await fixture(['boss']);
  const made = 'dsp_' + randomUUID().slice(0, 12);
  assert.equal((await f.call('boss', '/dispatch-cards/' + made + '/review', { expected_version: 1, accept: true })).status, 404);
  assert.equal((await f.call('boss', '/dispatch-cards/' + made + '/result')).status, 404);
  assert.equal((await f.call('boss', '/work-items/' + await f.item('boss') + '/rollup')).status, 404);
});

const threeDays = 72 * 60;
/** Until `count` sessions wait for a lock on this database. */
const waitForLocks = async (count: number) => {
  for (let tries = 0; tries < 200; tries += 1) {
    const { waiting } = (await sql<{ waiting: number }>`select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`.execute(admin)).rows[0];
    if (waiting >= count) return;
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  throw new Error('nobody is waiting for the card');
};

void test('(4) nobody reviewed: at 71:59 the card still waits, at 72:00 the job accepts and archives it, once', async () => {
  const f = await fixture(['boss', 'doer']);
  const id = await f.card('boss', 'doer');
  const submitted = await f.deliver('doer', id, '沒人驗收的摘要');
  await f.handedIn(id, threeDays - 1);
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 0, failed: 0 });
  assert.equal(detail((await f.call('boss', '/dispatch-cards/' + id)).json).status, 'submitted');
  await f.handedIn(id, threeDays);
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 1, failed: 0 });
  const done = detail((await f.call('boss', '/dispatch-cards/' + id)).json);
  assert.deepEqual([done.status, done.accepted_by_kind, done.reviewer, done.version], ['done', 'auto', null, submitted.version + 1]);
  assert.deepEqual(done.events.filter((item) => item.type === 'auto_accepted').map((item) => item.actor), [{ kind: 'system' }]);
  const archived = [{ summary: '沒人驗收的摘要', accepted_by_kind: 'auto', accepted_by_id: null, space_id: null }];
  assert.deepEqual(await f.results(id), archived);
  const written = [{ action: 'dispatch.auto_accepted', actor_id: null }, { action: 'dispatch.archived', actor_id: null }];
  assert.deepEqual((await f.actions(id)).slice(-2), written);
  // A second run finds nothing, and neither does a repeat of the same card.
  const before = await f.actions(id);
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 0, failed: 0 });
  assert.equal(await job.acceptCard(f.tenantId, id), false);
  assert.deepEqual(await f.results(id), archived);
  assert.deepEqual(await f.actions(id), before);
});

void test('(4) one card that fails stays as it was and is tried again; the others are accepted', async () => {
  const f = await fixture(['boss', 'doer']);
  const [bad, good] = [await f.card('boss', 'doer'), await f.card('boss', 'doer')];
  for (const id of [bad, good]) {
    await f.deliver('doer', id);
    await f.handedIn(id, threeDays + 60);
  }
  const logged: string[] = [];
  // The audit record of `bad` cannot be written: no acceptance without it.
  const failing = new DispatchAutoAccept(db, orchestrator, { ...audit, record: (tx, entry) => entry.objectId === bad
    ? Promise.reject(new Error('no audit for ' + bad)) : audit.record(tx, entry) }, { log: (message) => { logged.push(message); } });
  assert.deepEqual(await failing.acceptTenant(f.tenantId), { accepted: 1, failed: 1 });
  assert.equal(detail((await f.call('boss', '/dispatch-cards/' + bad)).json).status, 'submitted');
  assert.deepEqual(await f.results(bad), []);
  assert.equal((await f.results(good)).length, 1);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].includes(bad) && !logged[0].includes(f.tenantId), 'the log names no card and no company');
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 1, failed: 0 });
  assert.equal((await f.results(bad)).length, 1);
});

void test('(5) the person and the job at the same moment: one accepts, the other finds it changed, one result', async () => {
  const f = await fixture(['boss', 'doer']);
  for (let round = 0; round < 6; round += 1) {
    const id = await f.card('boss', 'doer');
    const { version } = await f.deliver('doer', id);
    await f.handedIn(id, threeDays);
    // Both wait for the same row before either can decide.
    const { review, auto } = await admin.transaction().execute(async (tx) => {
      await sql`select id from dispatch_cards where tenant_id = ${f.tenantId} and id = ${id} for update`.execute(tx);
      const started = [() => f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: version, accept: true }),
        () => job.acceptCard(f.tenantId, id)] as const;
      const first = round % 2;
      const run = { review: undefined as ReturnType<typeof started[0]> | undefined, auto: undefined as Promise<boolean> | undefined };
      if (first === 0) run.review = started[0](); else run.auto = started[1]();
      await waitForLocks(1);
      run.review ??= started[0]();
      run.auto ??= started[1]();
      await waitForLocks(2);
      return { review: run.review, auto: run.auto };
    });
    const [answer, accepted] = await Promise.all([review, auto]);
    if (accepted) assert.deepEqual([answer.status, answer.code], [409, 'CARD_CHANGED']);
    else assert.equal(answer.status, 200, JSON.stringify(answer.json));
    const rows = await f.results(id);
    assert.deepEqual(rows.map((row) => row.accepted_by_kind), [accepted ? 'auto' : 'user']);
  }
});

void test('(12) the job stays inside one company', async () => {
  const [ours, theirs] = [await fixture(['boss', 'doer']), await fixture(['boss', 'doer'])];
  const id = await theirs.card('boss', 'doer');
  await theirs.deliver('doer', id);
  await theirs.handedIn(id, threeDays);
  assert.deepEqual(await job.acceptTenant(ours.tenantId), { accepted: 0, failed: 0 });
  assert.equal(await job.acceptCard(ours.tenantId, id), false);
  assert.equal(detail((await theirs.call('boss', '/dispatch-cards/' + id)).json).status, 'submitted');
  // A run goes through every company.
  const own = await ours.card('boss', 'doer');
  await ours.deliver('doer', own);
  await ours.handedIn(own, threeDays);
  assert.ok((await job.acceptAll()).accepted >= 2);
  assert.deepEqual([(await ours.results(own)).length, (await theirs.results(id)).length], [1, 1]);
});

void test('a card waiting for review: only who dispatched stops it, that clears its 72 hours, and it is never accepted after', async () => {
  const f = await fixture(['boss', 'doer', 'peer']);
  const id = await f.card('boss', 'doer');
  const submitted = await f.deliver('doer', id, '要交的摘要');
  await f.handedIn(id, threeDays - 5);
  const at = (who: string, path: string, body: object) => f.call(who, '/dispatch-cards/' + id + path, body)
    .then((answer) => [answer.status, answer.code ?? null]);
  const v = submitted.version;
  assert.deepEqual(await at('boss', '/reclaim', { expected_version: v }), [409, 'NOT_ALLOWED_NOW']);
  assert.deepEqual(await at('doer', '/reclaim', { expected_version: v }), [403, 'FORBIDDEN']);
  assert.deepEqual(await at('doer', '/return', { expected_version: v, return_code: 'other', reason: '其實做不了' }), [409, 'NOT_ALLOWED_NOW']);
  // Not a card the doer gave themselves (02j): the executor never stops it.
  assert.deepEqual(await at('doer', '/cancel', { expected_version: v, reason: '我不做了' }), [403, 'FORBIDDEN']);
  assert.deepEqual(await at('peer', '/cancel', { expected_version: v, reason: '路人' }), [404, 'NOT_FOUND']);
  assert.deepEqual(await at('boss', '/redispatch', { expected_version: v, to: { kind: 'user', id: f.ids.peer } }), [409, 'NOT_ALLOWED_NOW']);
  assert.deepEqual(await at('doer', '/accept', { expected_version: v }), [409, 'NOT_ALLOWED_NOW']);
  assert.deepEqual(await at('doer', '/submit', { expected_version: v, summary: '第二次' }), [409, 'NOT_ALLOWED_NOW']);
  assert.equal(detail((await f.call('boss', '/dispatch-cards/' + id)).json).status, 'submitted');

  const stopped = record((await f.call('boss', '/dispatch-cards/' + id + '/cancel', { expected_version: v, reason: '需求取消了' })).json);
  const after = detail((await f.call('boss', '/dispatch-cards/' + id)).json);
  // Migration 154: stopping a submitted card clears its submission time and 72-hour deadline, together.
  assert.deepEqual([stopped.status, after.status, after.reviewer, after.submitted_at, after.auto_accept_at],
    ['stopped', 'stopped', null, null, null]);
  assert.deepEqual(await at('boss', '/review', { expected_version: after.version, accept: true }), [409, 'NOT_SUBMITTED']);
  assert.deepEqual(await at('boss', '/review', { expected_version: after.version, accept: false, note: '請補' }), [409, 'NOT_SUBMITTED']);
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 0, failed: 0 });
  // A card stopped before migration 154 kept its deadline (nothing is backfilled): the job still never accepts it.
  await f.handedIn(id, threeDays + 5);
  assert.deepEqual(await job.acceptTenant(f.tenantId), { accepted: 0, failed: 0 });
  assert.equal(await job.acceptCard(f.tenantId, id), false);
  assert.equal(detail((await f.call('boss', '/dispatch-cards/' + id)).json).status, 'stopped');
  assert.deepEqual(await f.results(id), []);
});

void test('an accepted card stays as it is: nobody stops, takes back, returns, sends on, reviews or hands it in again', async () => {
  const f = await fixture(['boss', 'doer']);
  const id = await f.card('boss', 'doer');
  const submitted = await f.deliver('doer', id, '最終版');
  const accepted = await f.call('boss', '/dispatch-cards/' + id + '/review', { expected_version: submitted.version, accept: true });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
  const done = detail((await f.call('boss', '/dispatch-cards/' + id)).json);
  const answers: [string, number, string | null][] = [];
  for (const [who, path, body] of [
    ['boss', '/cancel', { expected_version: done.version, reason: '來不及' }],
    ['boss', '/reclaim', { expected_version: done.version }],
    ['doer', '/return', { expected_version: done.version, return_code: 'other', reason: '其實做不了' }],
    ['boss', '/redispatch', { expected_version: done.version, to: { kind: 'user', id: f.ids.doer } }],
    ['boss', '/review', { expected_version: done.version, accept: false, note: '再改' }],
    ['doer', '/submit', { expected_version: done.version, summary: '改寫成果' }],
  ] as [string, string, object][]) {
    const answer = await f.call(who, '/dispatch-cards/' + id + path, body);
    answers.push([path, answer.status, answer.code ?? null]);
  }
  assert.deepEqual(answers, [['/cancel', 409, 'NOT_ALLOWED_NOW'], ['/reclaim', 409, 'NOT_ALLOWED_NOW'],
    ['/return', 409, 'NOT_ALLOWED_NOW'], ['/redispatch', 409, 'NOT_ALLOWED_NOW'], ['/review', 409, 'NOT_SUBMITTED'],
    ['/submit', 409, 'NOT_ALLOWED_NOW']]);
  const after = detail((await f.call('boss', '/dispatch-cards/' + id)).json);
  assert.deepEqual([after.status, after.version], ['done', done.version]);
  assert.deepEqual((await f.results(id)).map((row) => row.summary), ['最終版']);
});

void test('the job is registered every 5 minutes with no data, and a failure ends the run as failed', async () => {
  const calls: unknown[][] = [];
  let run: (() => Promise<unknown>) | undefined;
  const failing = new DispatchAutoAccept(db, orchestrator, audit, { log: () => undefined });
  failing.acceptAll = () => Promise.resolve({ accepted: 3, failed: 1 });
  await failing.start({
    work: (queue, handler) => { calls.push(['work', queue]); run = handler; return Promise.resolve(); },
    schedule: (queue, cron, data, key) => { calls.push(['schedule', queue, cron, data, key]); return Promise.resolve(); },
  });
  assert.deepEqual([dispatchAutoAcceptQueue, dispatchAutoAcceptCron, dispatchAutoAcceptLimit], ['dispatch-auto-accept', '*/5 * * * *', 200]);
  assert.deepEqual(calls, [['work', 'dispatch-auto-accept'], ['schedule', 'dispatch-auto-accept', '*/5 * * * *', {}, 'auto-accept']]);
  await assert.rejects(async () => { await run?.(); }, /failed 1 time/);
});
