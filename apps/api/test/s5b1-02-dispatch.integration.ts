import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { dispatchCardDetail, dispatchCardRecord, dispatchTransitions } from '@brain-ripple/contracts/dispatch';
import type { DispatchCardRecord } from '@brain-ripple/contracts/dispatch';
import type { Tier } from '@brain-ripple/contracts/members';
import { dispatchAutoCaps, maxDispatchTransfers } from '@brain-ripple/contracts/policy';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession } from '../src/db.ts';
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

/** A workspace of fake people (inner unless `tiers` says otherwise) and one open work item per call to item(). */
async function fixture(names: string[], tiers: Record<string, Tier> = {}) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s5b102_' + suffix;
  const ids = Object.fromEntries(names.map((name) => [name, 'usr_s5b102_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5b1-02 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5b1-02 fixture', ${tenantId}, now())`.execute(tx);
    for (const name of names) {
      const id = ids[name];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tiers[name] ?? 'inner'}, updated_at = now() - interval '10 days'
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
  /** An Agent owned by `owner` (only to stand as a dispatcher): a team Agent, or one of the owner's alone. */
  const agent = async (owner: string, kind: 'team' | 'personal' = 'team') => {
    const channel = kind === 'team' ? 'chn_' + randomUUID() : null;
    const id = 'agt_' + randomUUID();
    if (channel) await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
      values (${channel}, ${tenantId}, ${'agent-home-' + id.slice(4, 12)}, '', 'private', ${ids[owner]})`.execute(admin);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
        home_channel_id, position_tier)
      values (${id}, ${tenantId}, ${kind}, ${'派工 ' + id.slice(4, 12)}, ${ids[owner]}, 'test', 'bridge', '{"engine":"claude","model":""}',
        '{"space_ids":[],"channel_ids":[],"tools":[]}', '{"summary":"test","skills":[],"examples":[]}', ${channel},
        ${kind === 'team' ? 'inner' : null})`
      .execute(admin);
    return id;
  };
  const key = (name: string) => 'user:' + ids[name];
  /** As the app role signed in as `name`. A refused statement rejects with its Postgres error. */
  const as = <T>(name: string, work: (tx: Tx) => Promise<T>) => withSession(db, { tenantId, userId: ids[name] }, work);
  const item = async (owner: string, level = 'internal') => {
    const id = 'wi_' + randomUUID();
    await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
      values (${id}, ${tenantId}, '派工測試', '', ${ids[owner]}, 'open', ${ids[owner]}, ${level})`.execute(admin);
    return id;
  };
  /** A task of Agent `agentId` that `asker` asked (as the owner, a fixture), `running` unless said. */
  const task = async (agentId: string, asker: string, status = 'running') => {
    const id = 'tsk_' + randomUUID().slice(0, 12);
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_' + id.slice(4)}, ${tenantId}, ${ids[asker]}, ${agentId}, 1, ${JSON.stringify({
        task: { title: '派工測試', instructions: '派工測試', expected_output: '' }, context: { message_ids: [], source_ids: [] } })}::jsonb)`
      .execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${id}, ${tenantId}, ${'hnd_' + id.slice(4)}, ${agentId}, ${ids[asker]}, ${status}, 'bridge', 'internal',
        ${'req_' + id.slice(4)})`.execute(admin);
    return id;
  };
  const card = async (asker: string, to: string, options: { auto?: boolean; status?: string; level?: string; itemLevel?: string;
    byAgent?: string; toAgent?: string; parentTask?: string | null } = {}) => {
    const id = 'dsp_' + randomUUID().slice(0, 12);
    const workItem = await item(asker, options.itemLevel);
    const [dispatcherKind, dispatcherId] = options.byAgent === undefined ? ['user', ids[asker]] : ['agent', options.byAgent];
    // toAgent: the executor is that Agent (`to` is then ignored).
    const [assigneeKind, assigneeId] = options.toAgent === undefined ? ['user', ids[to]] : ['agent', options.toAgent];
    let parentTask = options.parentTask ?? null;
    if (options.parentTask === undefined && options.byAgent !== undefined) {
      const owner = (await sql<{ owner_id: string }>`select owner_id from agents where tenant_id = ${tenantId}
        and id = ${options.byAgent}`.execute(admin)).rows[0]?.owner_id;
      if (owner !== ids[asker]) parentTask = await task(options.byAgent, asker);
    }
    await as(asker, (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
        assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto, parent_task_id)
      values (${id}, ${tenantId}, ${workItem}, ${dispatcherKind}, ${dispatcherId}, ${assigneeKind}, ${assigneeId}, ${ids[asker]},
        ${options.level ?? 'internal'}, '請幫忙整理', '一份摘要', ${options.status ?? 'pending'},
        ${sql`array[${assigneeKind + ':' + assigneeId}]`}, ${options.auto ?? false}, ${parentTask})`.execute(tx));
    return id;
  };
  const row = async (id: string) => (await sql<{ status: string; assignee_id: string; transfer_count: number; handler_ids: string[];
    returned_by: string[]; status_before_request: string | null; auto: boolean; version: number; submitted_at: Date | null;
    auto_accept_at: Date | null }>`select * from dispatch_cards where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  const set = (who: string, id: string, columns: ReturnType<typeof sql>) =>
    as(who, (tx) => sql`update dispatch_cards set ${columns} where id = ${id}`.execute(tx));
  /** The executor asks to transfer to `to`, the dispatcher approves: card back to pending with the new executor. */
  const transfer = async (dispatcher: string, from: string, to: string, id: string) => {
    const current = await row(id);
    await set(from, id, sql`status = 'transfer_pending'`);
    const request = 'dtr_' + randomUUID().slice(0, 12);
    await as(from, (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
      values (${request}, ${tenantId}, ${id}, 'user', ${ids[from]}, 'user', ${ids[to]}, '我不熟這塊')`.execute(tx));
    await as(dispatcher, async (tx) => {
      await sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'user' where id = ${request}`.execute(tx);
      await sql`update dispatch_cards set status = 'pending', assignee_id = ${ids[to]}, transfer_count = ${current.transfer_count + 1}
        where id = ${id}`.execute(tx);
    });
    return request;
  };
  return { tenantId, ids, key, as, item, task, card, row, set, transfer, call, agent };
}

const refused = (work: Promise<unknown>, code: string) => assert.rejects(work, { code });
const count = async (tx: Tx, table: string) =>
  Number((await sql<{ n: string }>`select count(*) as n from ${sql.table(table)}`.execute(tx)).rows[0].n);
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** Moves `name` to `tier` in the database and in OpenFGA (the tenant's tuples pushed again). */
async function demote(f: Fixture, name: string, tier: Tier) {
  await sql`update member_tiers set tier = ${tier}, updated_at = now() - interval '10 days'
    where tenant_id = ${f.tenantId} and user_id = ${f.ids[name]}`.execute(admin);
  const object = { type: 'tenant', id: f.tenantId } as const;
  await sync.markPendingCommitted(f.tenantId, object);
  assert.equal(await sync.flush(f.tenantId, [object]), true);
}
/** A team Agent owned by `owner` (position inner unless said) whose use list is in OpenFGA. */
async function teamAgent(f: Fixture, owner: string, position: Tier = 'inner') {
  const id = await f.agent(owner);
  await sql`update agents set position_tier = ${position} where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  const object = { type: 'agent', id } as const;
  await sync.markPendingCommitted(f.tenantId, object);
  assert.equal(await sync.flush(f.tenantId, [object]), true);
  return id;
}
/** An open project unit led by `lead` with these Agents in it. */
async function unit(f: Fixture, lead: string, agents: string[]) {
  const id = 'ou_' + randomUUID().slice(0, 12);
  await sql`insert into org_units (id, tenant_id, kind, name, created_by)
    values (${id}, ${f.tenantId}, 'project', ${'派工單位 ' + id.slice(3, 9)}, ${f.ids[lead]})`.execute(admin);
  await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
    values (${f.tenantId}, ${id}, 'user', ${f.ids[lead]}, 'lead', ${f.ids[lead]})`.execute(admin);
  for (const agentId of agents) {
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${f.tenantId}, ${id}, 'agent', ${agentId}, 'member', ${f.ids[lead]})`.execute(admin);
  }
}

void test("the trigger state machine and caps are the contracts' lists", async () => {
  const source = (name: string) => sql<{ def: string }>`select pg_get_functiondef(p.oid) as def from pg_proc p
    where p.proname = ${name}`.execute(admin).then((result) => result.rows[0].def);
  const guard = await source('br_dispatch_card_guard');
  const fromSql: Record<string, string[]> = {};
  for (const match of guard.matchAll(/WHEN '(\w+)' THEN ARRAY\[([^\]]*)\]/g)) {
    fromSql[match[1]] = [...match[2].matchAll(/'(\w+)'/g)].map((m) => m[1]);
  }
  const expected = Object.fromEntries(Object.entries(dispatchTransitions).filter(([, to]) => to.length > 0)
    .map(([from, to]) => [from, [...to]]));
  assert.deepEqual(fromSql, expected, 'br_dispatch_card_guard and dispatchTransitions differ');
  const caps = await source('br_dispatch_cap_hit');
  assert.match(caps, new RegExp(`\\(SELECT count\\(\\*\\) FROM sent\\) >= ${String(dispatchAutoCaps.perDay)} THEN 'day'`));
  assert.match(caps, new RegExp(`>= ${String(dispatchAutoCaps.perHour)} THEN 'hour'`));
  assert.match(caps, new RegExp(`>= ${String(dispatchAutoCaps.perAssigneePerDay)} THEN 'assignee'`));
  assert.equal(maxDispatchTransfers, 3);
  assert.match(await source('br_dispatch_transfer_guard'), /transfer_count >= 3/);
});

void test('only the parties read a card, its transfers and its events; a transfer candidate only after approval', async () => {
  const f = await fixture(['asker', 'doer', 'next', 'other']);
  const id = await f.card('asker', 'doer');
  await f.as('doer', (tx) => sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'accepted', 'user', ${f.ids.doer})`.execute(tx));
  await f.set('doer', id, sql`status = 'transfer_pending'`);
  await f.as('doer', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${'dtr_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'user', ${f.ids.doer}, 'user', ${f.ids.next}, '轉給熟的人')`.execute(tx));
  for (const party of ['asker', 'doer']) {
    assert.deepEqual(await f.as(party, async (tx) => [await count(tx, 'dispatch_cards'), await count(tx, 'dispatch_transfer_requests'),
      await count(tx, 'dispatch_card_events')]), [1, 1, 1], party);
  }
  for (const outsider of ['next', 'other']) {
    assert.deepEqual(await f.as(outsider, async (tx) => [await count(tx, 'dispatch_cards'), await count(tx, 'dispatch_transfer_requests'),
      await count(tx, 'dispatch_card_events')]), [0, 0, 0], outsider);
    // Not a party: an update finds nothing to change.
    const changed = await f.as(outsider, (tx) => sql`update dispatch_cards set status = 'stopped' where id = ${id}`.execute(tx));
    assert.equal(Number(changed.numAffectedRows), 0, outsider);
  }
  await f.as('asker', async (tx) => {
    await sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'user' where card_id = ${id}`.execute(tx);
    await sql`update dispatch_cards set status = 'pending', assignee_id = ${f.ids.next}, transfer_count = 1 where id = ${id}`.execute(tx);
  });
  assert.equal(await f.as('next', (tx) => count(tx, 'dispatch_cards')), 1);
  assert.equal(await f.as('other', (tx) => count(tx, 'dispatch_cards')), 0);
});

void test('another company neither reads a card nor puts its people on one', async () => {
  const a = await fixture(['asker', 'doer']);
  const b = await fixture(['stranger']);
  const id = await a.card('asker', 'doer');
  assert.equal(await b.as('stranger', (tx) => count(tx, 'dispatch_cards')), 0);
  const changed = await b.as('stranger', (tx) => sql`update dispatch_cards set status = 'stopped' where id = ${id}`.execute(tx));
  assert.equal(Number(changed.numAffectedRows), 0);
  // A card in company A naming company B's person.
  const workItem = await a.item('asker');
  await refused(a.as('asker', (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
      assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${'dsp_' + randomUUID().slice(0, 12)}, ${a.tenantId}, ${workItem}, 'user', ${a.ids.asker}, 'user', ${b.ids.stranger},
      ${a.ids.asker}, 'internal', '跨公司', '不該成立', 'pending', ${sql`array[${'user:' + b.ids.stranger}]`}, false)`.execute(tx)), '23503');
  // A transfer to company B's person.
  await a.set('doer', id, sql`status = 'transfer_pending'`);
  await refused(a.as('doer', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${'dtr_' + randomUUID().slice(0, 12)}, ${a.tenantId}, ${id}, 'user', ${a.ids.doer}, 'user', ${b.ids.stranger}, '跨公司')`.execute(tx)), '23503');
  // A card someone else asked for.
  await refused(a.as('doer', (tx) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id,
      assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${'dsp_' + randomUUID().slice(0, 12)}, ${a.tenantId}, ${workItem}, 'user', ${a.ids.doer}, 'user', ${a.ids.asker},
      ${a.ids.asker}, 'internal', '冒名', '不該成立', 'pending', ${sql`array[${a.key('asker')}]`}, false)`.execute(tx)), '42501');
});

void test('at most 3 transfers, and the 4th request is refused', async () => {
  const f = await fixture(['asker', 'p1', 'p2', 'p3', 'p4', 'p5']);
  const id = await f.card('asker', 'p1');
  await f.transfer('asker', 'p1', 'p2', id);
  await f.transfer('asker', 'p2', 'p3', id);
  await f.transfer('asker', 'p3', 'p4', id);
  assert.equal((await f.row(id)).transfer_count, 3);
  await f.set('p4', id, sql`status = 'transfer_pending'`);
  await refused(f.as('p4', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${'dtr_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'user', ${f.ids.p4}, 'user', ${f.ids.p5}, '第四次')`.execute(tx)), '23514');
  // The count only moves with an approved transfer.
  const other = await f.card('asker', 'p1');
  await refused(f.set('asker', other, sql`transfer_count = 1`), '23514');
});

void test('a transfer needs a request approved by who dispatched; only who asked withdraws it', async () => {
  const f = await fixture(['asker', 'doer', 'next', 'friend']);
  const id = await f.card('asker', 'doer');
  await f.set('doer', id, sql`status = 'transfer_pending'`);
  // The executor moving the card without an approved request.
  await refused(f.set('doer', id, sql`status = 'pending', assignee_id = ${f.ids.next}, transfer_count = 1`), '23514');
  // Asking in someone else's name.
  await refused(f.as('asker', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${'dtr_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'user', ${f.ids.doer}, 'user', ${f.ids.next}, '代申請')`.execute(tx)), '42501');
  const request = 'dtr_' + randomUUID().slice(0, 12);
  await f.as('doer', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${request}, ${f.tenantId}, ${id}, 'user', ${f.ids.doer}, 'user', ${f.ids.next}, '轉給熟的人')`.execute(tx));
  // The executor approving their own request, as a person or as "the rules".
  await refused(f.as('doer', (tx) => sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'user'
    where id = ${request}`.execute(tx)), '42501');
  await refused(f.as('doer', (tx) => sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'agent_rule'
    where id = ${request}`.execute(tx)), '42501');
  // The dispatcher withdrawing it for the executor.
  await refused(f.as('asker', (tx) => sql`update dispatch_transfer_requests set status = 'withdrawn' where id = ${request}`.execute(tx)), '42501');
  // Approved for `next`, the card does not go to `friend`.
  await refused(f.as('asker', async (tx) => {
    await sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'user' where id = ${request}`.execute(tx);
    await sql`update dispatch_cards set status = 'pending', assignee_id = ${f.ids.friend}, transfer_count = 1 where id = ${id}`.execute(tx);
  }), '23514');
  await f.as('doer', (tx) => sql`update dispatch_transfer_requests set status = 'withdrawn' where id = ${request}`.execute(tx));
  await f.set('doer', id, sql`status = 'pending'`);
  // A returned card is sent again only by who dispatched it.
  await f.set('doer', id, sql`status = 'returned'`);
  await refused(f.set('doer', id, sql`status = 'pending', assignee_id = ${f.ids.next}`), '42501');
  await f.set('asker', id, sql`status = 'pending', assignee_id = ${f.ids.next}`);
});

void test("a rule approval is only for an Agent target, for the asker or the Agent's owner, never by who asked", async () => {
  const f = await fixture(['asker', 'owner', 'prev', 'doer', 'next']);
  const boss = await f.agent('owner');
  const bot = await f.agent('asker');
  await unit(f, 'owner', [boss, bot]);
  const ask = async (who: string, id: string, to: { kind: 'user' | 'agent'; id: string }) => {
    await f.set(who, id, sql`status = 'transfer_pending'`);
    const request = 'dtr_' + randomUUID().slice(0, 12);
    await f.as(who, (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
      values (${request}, ${f.tenantId}, ${id}, 'user', ${f.ids[who]}, ${to.kind}, ${to.id}, '交給別人')`.execute(tx));
    return request;
  };
  const byRule = (who: string, request: string, id: string, to: string, transfers: number) => f.as(who, async (tx) => {
    await sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'agent_rule' where id = ${request}`.execute(tx);
    await sql`update dispatch_cards set status = 'pending', assignee_kind = ${to.startsWith('agt_') ? 'agent' : 'user'},
      assignee_id = ${to}, transfer_count = ${transfers} where id = ${id}`.execute(tx);
  });
  // P4: the executor of an Agent-dispatched card approves its own transfer to a person "by the rules".
  const p4 = await f.card('asker', 'doer', { byAgent: boss });
  const toPerson = await ask('doer', p4, { kind: 'user', id: f.ids.next });
  await refused(byRule('doer', toPerson, p4, f.ids.next, 1), '42501');
  assert.equal((await f.row(p4)).assignee_id, f.ids.doer, 'nothing moved');
  // A person target is never the rules' to approve, not even written by the asker.
  await refused(byRule('asker', toPerson, p4, f.ids.next, 1), '42501');
  // An earlier executor (still a party) is neither the asker nor the dispatching Agent's owner.
  const handed = await f.card('asker', 'prev', { byAgent: boss });
  await f.transfer('asker', 'prev', 'doer', handed);
  const toBot = await ask('doer', handed, { kind: 'agent', id: bot });
  await refused(byRule('prev', toBot, handed, bot, 2), '42501');
  // The dispatching Agent's owner, executing the card, approves their own request.
  const own = await f.card('asker', 'owner', { byAgent: boss });
  const ownRequest = await ask('owner', own, { kind: 'agent', id: bot });
  await refused(byRule('owner', ownRequest, own, bot, 1), '42501');
  // Written for the asker, to an Agent, the rules' approval moves the card.
  await byRule('asker', toBot, handed, bot, 2);
  assert.deepEqual([(await f.row(handed)).assignee_id, (await f.row(handed)).status], [bot, 'pending']);
});

void test('only the asker or who dispatched stops or accepts a card, never the executor', async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const id = await f.card('asker', 'doer');
  await refused(f.set('doer', id, sql`status = 'stopped'`), '42501');
  await f.set('doer', id, sql`status = 'in_progress'`);
  await f.set('doer', id, sql`status = 'submitted'`);
  await refused(f.set('doer', id, sql`status = 'done'`), '42501');
  await f.set('asker', id, sql`status = 'done'`);
  assert.equal((await f.row(id)).status, 'done');
  // An Agent that dispatched: its owner stops the card; the executor still cannot.
  const boss = await f.agent('owner');
  const byAgent = await f.card('asker', 'doer', { byAgent: boss });
  await refused(f.set('doer', byAgent, sql`status = 'stopped'`), '42501');
  await f.set('owner', byAgent, sql`status = 'stopped'`);
  assert.equal((await f.row(byAgent)).status, 'stopped');
  // Someone who handled it before (no longer the executor, so the mover guard does not apply): only this rule stops it.
  const moved = await f.card('asker', 'doer');
  await f.transfer('asker', 'doer', 'owner', moved);
  await refused(f.set('doer', moved, sql`status = 'stopped'`), '42501');
  assert.equal((await f.row(moved)).status, 'pending');
});

void test("nobody gets a card back once they handled it, and handler_ids is the trigger's", async () => {
  const f = await fixture(['asker', 'p1', 'p2', 'p3']);
  const id = await f.card('asker', 'p1');
  await f.transfer('asker', 'p1', 'p2', id);
  assert.deepEqual((await f.row(id)).handler_ids, [f.key('p1'), f.key('p2')]);
  await f.set('p2', id, sql`status = 'transfer_pending'`);
  await refused(f.set('asker', id, sql`status = 'pending', assignee_id = ${f.ids.p1}, transfer_count = 2`), '23514');
  // Through a request.
  await refused(f.as('p2', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${'dtr_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'user', ${f.ids.p2}, 'user', ${f.ids.p1}, '還給你')`.execute(tx)), '23514');
  // A party writing someone into handler_ids (to let them read the card) changes nothing.
  await f.set('p2', id, sql`status = 'pending'`);
  await f.set('p2', id, sql`status = 'in_progress', handler_ids = ${sql`array[${f.key('p1')}, ${f.key('p2')}, ${f.key('p3')}]`}`);
  assert.deepEqual((await f.row(id)).handler_ids, [f.key('p1'), f.key('p2')]);
  assert.equal(await f.as('p3', (tx) => count(tx, 'dispatch_cards')), 0);
  // A returned card goes to someone new, not back to who returned it.
  await f.set('p2', id, sql`status = 'returned'`);
  assert.deepEqual((await f.row(id)).returned_by, [f.key('p2')]);
  await refused(f.set('asker', id, sql`status = 'pending', assignee_id = ${f.ids.p2}`), '23514');
  await refused(f.set('asker', id, sql`status = 'pending', assignee_id = ${f.ids.p1}`), '23514');
  await f.set('asker', id, sql`status = 'pending', assignee_id = ${f.ids.p3}`);
  const after = await f.row(id);
  assert.equal(after.transfer_count, 1, 'a new dispatch is not a transfer');
  assert.equal(after.assignee_id, f.ids.p3);
});

void test('the state machine, withdrawal and submission time', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer');
  await refused(f.set('doer', id, sql`status = 'done'`), '23514');
  await refused(f.set('doer', id, sql`status = 'submitted'`), '23514');
  await f.set('doer', id, sql`status = 'transfer_pending'`);
  assert.equal((await f.row(id)).status_before_request, 'pending');
  // A request that is not approved goes back where it came from, not elsewhere.
  await refused(f.set('doer', id, sql`status = 'in_progress'`), '23514');
  await f.set('doer', id, sql`status = 'pending'`);
  assert.equal((await f.row(id)).status_before_request, null);
  await f.set('doer', id, sql`status = 'in_progress'`);
  const before = (await f.row(id)).version;
  await f.set('doer', id, sql`status = 'submitted', submitted_at = '2000-01-01T00:00:00Z', auto_accept_at = '2000-01-04T00:00:00Z'`);
  const submitted = await f.row(id);
  assert.equal(submitted.version, before + 1);
  assert.ok(submitted.submitted_at && Date.now() - submitted.submitted_at.getTime() < 60_000, 'the server clock, not the app\'s');
  assert.equal(submitted.auto_accept_at?.getTime(), submitted.submitted_at.getTime() + 72 * 3_600_000);
  await f.set('asker', id, sql`status = 'stopped'`);
  await refused(f.set('asker', id, sql`status = 'pending'`), '23514');
  // Nobody dispatches to themselves; a person dispatches only as themselves.
  await refused(f.card('asker', 'asker'), '23514');
});

/** As the owner (the guard lets it through): `n` automatic cards from `asker`, sent at the start of today in Taipei; their ids. */
async function sentEarlierToday(f: Awaited<ReturnType<typeof fixture>>, asker: string, to: string[], n: number) {
  const ids = Array.from({ length: n }, () => 'dsp_' + randomUUID().slice(0, 12));
  for (const [index, id] of ids.entries()) {
    const target = to[index % to.length];
    await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
        origin_user_id, data_level, reason, expected_output, status, handler_ids, auto, created_at)
      values (${id}, ${f.tenantId}, ${await f.item(asker)}, 'user', ${f.ids[asker]}, 'user',
        ${f.ids[target]}, ${f.ids[asker]}, 'internal', '早上派的', '一份摘要', 'pending', ${sql`array[${f.key(target)}]`}, true,
        date_trunc('day', now() at time zone 'Asia/Taipei') at time zone 'Asia/Taipei')`.execute(admin);
  }
  return ids;
}
/** A promise the test opens by hand. */
function gate() {
  let open: (value?: unknown) => void = () => undefined;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open: () => { open(); } };
}
const firstTaipeiHour = () => new Date(Date.now() + 8 * 3_600_000).getUTCHours() === 0;
/** Waits, if need be, for the next hour of the database's clock, so that a test of the caps starts with 30 seconds or more of its
 * hour left. Taipei's hours and days turn with these. */
async function awayFromHourTurn() {
  const left = Number((await sql<{ s: string }>`select 3600 - extract(epoch from clock_timestamp())::numeric % 3600 as s`
    .execute(admin)).rows[0].s);
  if (left < 30) await new Promise((resolve) => setTimeout(resolve, (left + 1) * 1000));
}

void test("automatic dispatch stops at the hour cap in the database too; confirmation is the asker's", async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  for (const to of ['a1', 'a2', 'a3']) await f.card('asker', to, { auto: true });
  // A 4th automatic card this hour, the API's own count bypassed.
  await assert.rejects(f.card('asker', 'a4', { auto: true }), /over the hour cap/);
  // Waiting for confirmation is allowed and not counted.
  const waiting = await f.card('asker', 'a4', { auto: true, status: 'needs_confirm' });
  // Confirmed means a person's dispatch: still automatic is refused, and the executor cannot confirm for the asker.
  await refused(f.set('asker', waiting, sql`status = 'pending'`), '23514');
  // Not sent yet: the executor does not see it, so cannot confirm it either.
  assert.equal(await f.as('a4', (tx) => count(tx, 'dispatch_cards')), 0);
  const notSeen = await f.as('a4', (tx) => sql`update dispatch_cards set status = 'pending', auto = false where id = ${waiting}`.execute(tx));
  assert.equal(Number(notSeen.numAffectedRows), 0);
  await f.set('asker', waiting, sql`status = 'pending', auto = false`);
  const confirmed = await f.row(waiting);
  assert.deepEqual([confirmed.status, confirmed.auto], ['pending', false]);
  // A person's own dispatch is never capped, and nothing else flips auto.
  await f.card('asker', 'a4');
  await refused(f.set('a4', waiting, sql`auto = true`), '23514');
  // Someone else's cap is not readable.
  const denied = await f.as('a1', (tx) => sql<{ hit: string }>`select br_dispatch_cap_hit(${f.tenantId}, ${f.ids.asker}, 'user',
    ${f.ids.a1}) as hit`.execute(tx));
  assert.equal(denied.rows[0].hit, 'denied');
});

void test('the day cap and the per-executor cap count the whole Taipei day', async () => {
  await awayFromHourTurn();
  const f = await fixture(['busy', 'tired', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  await sentEarlierToday(f, 'busy', ['a1', 'a2', 'a3', 'a4', 'a5'], 10);
  await assert.rejects(f.card('busy', 'a6', { auto: true }), /over the day cap/);
  await sentEarlierToday(f, 'tired', ['a1'], 3);
  // In the first Taipei hour of the day the earlier cards are also this hour's.
  await assert.rejects(f.card('tired', 'a1', { auto: true }), firstTaipeiHour() ? /over the hour cap/ : /over the assignee cap/);
  if (!firstTaipeiHour()) await f.card('tired', 'a2', { auto: true });
});

/** With one slot of the hour left: `asker` dispatches to a3 and to a4 at once, and only one of them goes out. */
async function lastSlotOnce(f: Awaited<ReturnType<typeof fixture>>) {
  const held = gate();
  const insertedNow = gate();
  const workItems = [await f.item('asker'), await f.item('asker')];
  const insertCard = (tx: Tx, to: string) => sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind,
      dispatcher_id, assignee_kind, assignee_id, origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${'dsp_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${workItems.shift() ?? ''}, 'user', ${f.ids.asker}, 'user',
      ${f.ids[to]}, ${f.ids.asker}, 'internal', '同時派', '一份摘要', 'pending', ${sql`array[${f.key(to)}]`}, true)`.execute(tx);
  const first = f.as('asker', async (tx) => {
    await insertCard(tx, 'a3');
    insertedNow.open();
    await held.promise;
  });
  await insertedNow.promise;
  let secondDone = false;
  const second = f.as('asker', (tx) => insertCard(tx, 'a4')).finally(() => { secondDone = true; });
  // The first transaction is released even when the check fails, so a broken cap ends red instead of hanging.
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(secondDone, false, 'the second dispatch waits for the first');
  } finally {
    held.open();
    await first;
    await second.catch(() => undefined);
  }
  await assert.rejects(second, /over the hour cap/);
}

void test('two automatic dispatches at once cannot both take the last slot', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await f.card('asker', 'a1', { auto: true });
  await f.card('asker', 'a2', { auto: true });
  await lastSlotOnce(f);
});

// ---- A card that was never released takes no slot ----
type Company = Awaited<ReturnType<typeof fixture>>;
/** As `who` (the app role): a record of `type` on a card of theirs. */
const recordOn = (f: Company, who: string, id: string, type: string) => f.as(who, (tx) => sql`insert into dispatch_card_events
    (id, tenant_id, card_id, type, actor_kind, actor_id)
  values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, ${type}, 'user', ${f.ids[who]})`.execute(tx));
/** An automatic card that goes out at once, with the record the server writes for it. */
const sentCard = async (f: Company, asker: string, to: string) => {
  const id = await f.card(asker, to, { auto: true });
  await recordOn(f, asker, id, 'created');
  return id;
};
/** An automatic card that waits for its asker, with the record the server writes for it. */
const waitingCard = async (f: Company, asker: string, to: string) => {
  const id = await f.card(asker, to, { auto: true, status: 'needs_confirm' });
  await recordOn(f, asker, id, 'needs_confirm');
  return id;
};
/** The cap a new automatic card from `asker` to `to` would be over now, or null. */
const capFor = async (f: Company, asker: string, to: string) => (await f.as(asker, (tx) => sql<{ hit: string | null }>`select
  br_dispatch_cap_hit(${f.tenantId}, ${f.ids[asker]}, 'user', ${f.ids[to]}) as hit`.execute(tx))).rows[0].hit;
/** `asker` cancels the card. */
const cancelCard = async (f: Company, asker: string, id: string) => {
  const answer = await f.call(asker, '/dispatch-cards/' + id + '/cancel', { expected_version: (await f.row(id)).version, reason: '不用了' });
  assert.equal(answer.status, 200, answer.code);
  assert.equal((await f.row(id)).status, 'stopped');
};
/** `asker` (core) presses the emergency stop for their own work, which stops the card that waits for them. */
const pressStop = async (f: Company, asker: string, id: string) => {
  const answer = await f.call(asker, '/stop', { scope: 'mine' });
  assert.equal(answer.status, 200, answer.code);
  assert.equal((await f.row(id)).status, 'stopped');
};

/** One card short of each cap, a card that waited and was then ended by `end` leaves that last slot free. */
async function endedWhileWaiting(end: typeof cancelCard) {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'busy', 'tired', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'], { asker: 'core', busy: 'core', tired: 'core' });
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  await end(f, 'asker', await waitingCard(f, 'asker', 'a3'));
  assert.equal(await capFor(f, 'asker', 'a4'), null, 'two of three this hour');
  await sentCard(f, 'asker', 'a4');
  await assert.rejects(f.card('asker', 'a5', { auto: true }), /over the hour cap/);

  // In the first Taipei hour of the day the earlier cards are also this hour's.
  await sentEarlierToday(f, 'busy', ['a1', 'a2', 'a3', 'a4', 'a5'], 9);
  await end(f, 'busy', await waitingCard(f, 'busy', 'a6'));
  assert.equal(await capFor(f, 'busy', 'a6'), firstTaipeiHour() ? 'hour' : null, 'nine of ten today');
  await sentEarlierToday(f, 'busy', ['a6'], 1);
  assert.equal(await capFor(f, 'busy', 'a6'), 'day');

  await sentEarlierToday(f, 'tired', ['a1'], 2);
  await end(f, 'tired', await waitingCard(f, 'tired', 'a1'));
  assert.equal(await capFor(f, 'tired', 'a1'), null, 'two of three for this executor');
  await sentEarlierToday(f, 'tired', ['a1'], 1);
  assert.equal(await capFor(f, 'tired', 'a1'), firstTaipeiHour() ? 'hour' : 'assignee');
}

void test('a card cancelled before it was released takes no slot of the hour, day or executor cap', () => endedWhileWaiting(cancelCard));

void test('a card stopped before it was released takes no slot of the hour, day or executor cap', () => endedWhileWaiting(pressStop));

void test('an automatic card sent without waiting keeps its slot of the hour, day and executor cap after it is cancelled', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'busy', 'tired', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  await cancelCard(f, 'asker', await sentCard(f, 'asker', 'a3'));
  assert.equal(await capFor(f, 'asker', 'a4'), 'hour');
  await assert.rejects(f.card('asker', 'a3', { auto: true }), /over the hour cap/);

  const [today] = await sentEarlierToday(f, 'busy', ['a1', 'a2', 'a3', 'a4', 'a5'], 10);
  await recordOn(f, 'busy', today, 'created');
  await cancelCard(f, 'busy', today);
  assert.equal(await capFor(f, 'busy', 'a6'), 'day');

  const [theirs] = await sentEarlierToday(f, 'tired', ['a1'], 3);
  await recordOn(f, 'tired', theirs, 'created');
  await cancelCard(f, 'tired', theirs);
  assert.equal(await capFor(f, 'tired', 'a1'), firstTaipeiHour() ? 'hour' : 'assignee');
});

void test('a stopped automatic card that was sent without waiting keeps its slot whatever is recorded on it later', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  const id = await sentCard(f, 'asker', 'a3');
  await waitingCard(f, 'asker', 'a4');
  await cancelCard(f, 'asker', id);
  await recordOn(f, 'asker', id, 'needs_confirm');
  assert.equal(await capFor(f, 'asker', 'a4'), 'hour');
});

void test('a stopped card with no record that it waited keeps its slot, also next to cards that have one', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  await waitingCard(f, 'asker', 'a4');
  await cancelCard(f, 'asker', await f.card('asker', 'a3', { auto: true }));
  assert.equal(await capFor(f, 'asker', 'a4'), 'hour');
});

void test('an automatic pending card keeps its slot whatever is recorded on it', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  await recordOn(f, 'asker', await f.card('asker', 'a3', { auto: true }), 'needs_confirm');
  assert.equal(await capFor(f, 'asker', 'a4'), 'hour');
});

void test('a card its asker confirmed takes no slot, also after it is cancelled', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  const id = await waitingCard(f, 'asker', 'a3');
  const confirmed = await f.call('asker', '/dispatch-cards/' + id + '/confirm', { expected_version: (await f.row(id)).version });
  assert.equal(confirmed.status, 200, confirmed.code);
  assert.equal(await capFor(f, 'asker', 'a4'), null);
  await cancelCard(f, 'asker', id);
  assert.equal(await capFor(f, 'asker', 'a4'), null);
});

/** As the owner: a card with the same id in another company, with a record of `type` on it. */
async function sameIdElsewhere(id: string, type: string) {
  const other = await fixture(['asker', 'a1']);
  await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
      origin_user_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${id}, ${other.tenantId}, ${await other.item('asker')}, 'user', ${other.ids.asker}, 'user', ${other.ids.a1},
      ${other.ids.asker}, 'internal', '別家公司的卡', '一份摘要', 'pending', ${sql`array[${other.key('a1')}]`}, true)`.execute(admin);
  await recordOn(other, 'asker', id, type);
}

void test('a card that was never released stays free when another company sent a card with the same id', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  const id = await waitingCard(f, 'asker', 'a3');
  await cancelCard(f, 'asker', id);
  await sameIdElsewhere(id, 'created');
  assert.equal(await capFor(f, 'asker', 'a4'), null);
});

void test('a stopped card keeps its slot when another company has a waiting card with the same id', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  const id = await f.card('asker', 'a3', { auto: true });
  await cancelCard(f, 'asker', id);
  await sameIdElsewhere(id, 'needs_confirm');
  assert.equal(await capFor(f, 'asker', 'a4'), 'hour');
});

void test('two automatic dispatches at once cannot both take the slot next to a card that was never released', async () => {
  await awayFromHourTurn();
  const f = await fixture(['asker', 'a1', 'a2', 'a3', 'a4']);
  await sentCard(f, 'asker', 'a1');
  await sentCard(f, 'asker', 'a2');
  await cancelCard(f, 'asker', await waitingCard(f, 'asker', 'a3'));
  assert.equal(await capFor(f, 'asker', 'a4'), null, 'one slot is left');
  await lastSlotOnce(f);
});

// ---- 02b: the person routes ------------------------------------------------------------------------------------------------
const record = (json: unknown) => dispatchCardRecord.parse(json);

void test('the boxes, the detail and 404 for everyone else', async () => {
  const f = await fixture(['asker', 'doer', 'other']);
  const owner = await f.agent('asker');
  const sent = await f.card('asker', 'doer');
  const byAgent = await f.card('asker', 'doer', { byAgent: owner });
  const capped = await f.card('asker', 'doer', { byAgent: owner, auto: true, status: 'needs_confirm' });
  const ids = (json: unknown) => (json as { items: DispatchCardRecord[] }).items.map((item) => item.id).sort();
  assert.deepEqual(ids((await f.call('doer', '/dispatch-cards?box=mine')).json), [sent, byAgent].sort(), "a card not sent yet is not the executor's");
  assert.deepEqual(ids((await f.call('asker', '/dispatch-cards?box=sent')).json), [sent, byAgent, capped].sort());
  assert.deepEqual(ids((await f.call('asker', '/dispatch-cards?box=waiting')).json), [byAgent, capped].sort());
  assert.deepEqual(ids((await f.call('other', '/dispatch-cards?box=mine')).json), []);
  assert.equal((await f.call('doer', '/dispatch-cards?box=everything')).status, 400);
  const detail = dispatchCardDetail.parse((await f.call('doer', '/dispatch-cards/' + sent)).json);
  assert.deepEqual(detail.handlers, [{ kind: 'user', id: f.ids.doer }]);
  assert.deepEqual(detail.parent, { hidden: false, work_item_id: null, task_id: null });
  assert.equal(detail.overdue, false);
  for (const [who, id] of [['other', sent], ['doer', capped], ['other', 'dsp_nothing'], ['other', 'not-a-card']] as const) {
    assert.equal((await f.call(who, '/dispatch-cards/' + id)).status, 404, who + ' ' + id);
    assert.equal((await f.call(who, '/dispatch-cards/' + id + '/accept', { expected_version: 1 })).status, 404, who + ' ' + id);
  }
  // Overdue only while the executor still owes the work.
  await sql`update dispatch_cards set due_at = now() - interval '1 hour' where id = ${sent}`.execute(admin);
  assert.equal(dispatchCardDetail.parse((await f.call('asker', '/dispatch-cards/' + sent)).json).overdue, true);
});

void test('accept, return with a reason, and only who dispatched sends it again, not back to who returned it', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer');
  assert.equal((await f.call('asker', '/dispatch-cards/' + id + '/accept', { expected_version: 1 })).code, 'FORBIDDEN');
  const accepted = record((await f.call('doer', '/dispatch-cards/' + id + '/accept', { expected_version: 1 })).json);
  assert.equal(accepted.status, 'in_progress');
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/accept', { expected_version: 1 })).code, 'CARD_CHANGED');
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/accept', { expected_version: accepted.version })).code, 'NOT_ALLOWED_NOW');
  for (const reason of [undefined, '', '   ']) {
    const answer = await f.call('doer', '/dispatch-cards/' + id + '/return',
      { expected_version: accepted.version, return_code: 'no_time', ...(reason !== undefined && { reason }) });
    assert.deepEqual([answer.status, answer.code], [422, 'REASON_REQUIRED']);
  }
  const returned = record((await f.call('doer', '/dispatch-cards/' + id + '/return',
    { expected_version: accepted.version, return_code: 'no_time', reason: '這週排不出來' })).json);
  assert.equal(returned.status, 'returned');
  const detail = dispatchCardDetail.parse((await f.call('asker', '/dispatch-cards/' + id)).json);
  assert.deepEqual(detail.events.map((event) => [event.type, event.return_code, event.note]),
    [['accepted', null, null], ['returned', 'no_time', '這週排不出來']]);
  // Every step is in the audit log too (spec §6), with the status it left and the return code; never the reason's text.
  const audited = (await sql<{ action: string; metadata: unknown }>`select action, metadata from audit_records
    where tenant_id = ${f.tenantId} and object_id = ${id} order by seq`.execute(admin)).rows;
  assert.deepEqual(audited, [{ action: 'dispatch.accepted', metadata: { status: 'pending' } },
    { action: 'dispatch.returned', metadata: { status: 'in_progress', return_code: 'no_time' } }]);
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/redispatch',
    { expected_version: returned.version, to: { kind: 'user', id: f.ids.next } })).code, 'FORBIDDEN');
  assert.equal((await f.call('asker', '/dispatch-cards/' + id + '/redispatch',
    { expected_version: returned.version, to: { kind: 'user', id: f.ids.doer } })).code, 'RETURNED_BY_TARGET');
  const again = record((await f.call('asker', '/dispatch-cards/' + id + '/redispatch',
    { expected_version: returned.version, to: { kind: 'user', id: f.ids.next } })).json);
  assert.deepEqual([again.status, again.assignee.id, again.transfer_count], ['pending', f.ids.next, 0]);
  assert.equal((await f.call('asker', '/dispatch-cards/' + id + '/review',
    { expected_version: again.version, accept: true })).code, 'NOT_SUBMITTED');
});

void test('two people acting at once: the later one gets CARD_CHANGED', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer');
  const answers = await Promise.all([
    f.call('doer', '/dispatch-cards/' + id + '/accept', { expected_version: 1 }),
    f.call('doer', '/dispatch-cards/' + id + '/return', { expected_version: 1, return_code: 'unclear', reason: '看不懂' }),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
  assert.equal(answers.find((answer) => answer.status === 409)?.code, 'CARD_CHANGED');
});

void test('transfer: one request at a time, withdraw or reject puts it back, approve hands it on, at most 3', async () => {
  const f = await fixture(['asker', 'p1', 'p2', 'p3', 'p4', 'p5', 'guest'], { guest: 'guest' });
  const id = await f.card('asker', 'p1', { level: 'confidential' });
  const path = '/dispatch-cards/' + id;
  const accepted = record((await f.call('p1', path + '/accept', { expected_version: 1 })).json);
  const ask = (who: string, to: string, version: number) =>
    f.call(who, path + '/transfer-requests', { expected_version: version, to: { kind: 'user', id: f.ids[to] }, reason: '轉給熟的人' });
  assert.equal((await ask('asker', 'p2', accepted.version)).code, 'FORBIDDEN');
  assert.equal((await ask('p1', 'guest', accepted.version)).code, 'TARGET_CANNOT_READ');
  assert.equal((await ask('p1', 'p1', accepted.version)).code, 'HANDLED_BEFORE');
  const asked = record((await ask('p1', 'p2', accepted.version)).json);
  assert.equal(asked.status, 'transfer_pending');
  const request = asked.pending_transfer?.id ?? '';
  assert.equal((await ask('p1', 'p3', asked.version)).code, 'TRANSFER_PENDING');
  assert.equal((await f.call('p2', path)).status, 404, 'a candidate reads nothing before approval');
  assert.equal((await f.call('asker', path + '/transfer-requests/' + request + '/withdraw', { expected_version: asked.version })).code, 'FORBIDDEN');
  assert.equal((await f.call('p1', path + '/transfer-requests/' + request + '/decide', { expected_version: asked.version, approve: true })).code, 'FORBIDDEN');
  const withdrawn = record((await f.call('p1', path + '/transfer-requests/' + request + '/withdraw', { expected_version: asked.version })).json);
  assert.deepEqual([withdrawn.status, withdrawn.pending_transfer], ['in_progress', null]);
  const second = record((await ask('p1', 'p2', withdrawn.version)).json);
  const secondId = second.pending_transfer?.id ?? '';
  const rejected = record((await f.call('asker', path + '/transfer-requests/' + secondId + '/decide',
    { expected_version: second.version, approve: false, note: '先做完' })).json);
  assert.deepEqual([rejected.status, rejected.transfer_count], ['in_progress', 0], 'a rejected request does not count');
  let current = rejected;
  for (const [from, to] of [['p1', 'p2'], ['p2', 'p3'], ['p3', 'p4']] as const) {
    const pending = record((await ask(from, to, current.version)).json);
    current = record((await f.call('asker', path + '/transfer-requests/' + (pending.pending_transfer?.id ?? '') + '/decide',
      { expected_version: pending.version, approve: true })).json);
    assert.deepEqual([current.status, current.assignee.id], ['pending', f.ids[to]]);
    assert.equal((await f.call(to, path)).status, 200, to + ' reads it once approved');
  }
  assert.equal(current.transfer_count, maxDispatchTransfers);
  assert.equal((await ask('p4', 'p5', current.version)).code, 'TRANSFER_CAP');
  assert.equal((await ask('p4', 'p1', current.version)).code, 'TRANSFER_CAP');
  const detail = dispatchCardDetail.parse((await f.call('p1', path)).json);
  assert.deepEqual(detail.handlers.map((handler) => handler.id), ['p1', 'p2', 'p3', 'p4'].map((name) => f.ids[name]));
});

void test("the target must read the work item's level too, not only the card's (a party is not the item's 本人)", async () => {
  const f = await fixture(['asker', 'p1', 'p2', 'outer'], { outer: 'outer' });
  // The card says internal, its work item is confidential: an outer-circle person reads internal, not confidential.
  const id = await f.card('asker', 'p1', { level: 'internal', itemLevel: 'confidential' });
  const path = '/dispatch-cards/' + id;
  const accepted = record((await f.call('p1', path + '/accept', { expected_version: 1 })).json);
  const ask = (to: string, version: number) =>
    f.call('p1', path + '/transfer-requests', { expected_version: version, to: { kind: 'user', id: f.ids[to] }, reason: '轉給熟的人' });
  assert.equal((await ask('outer', accepted.version)).code, 'TARGET_CANNOT_READ');
  assert.equal((await f.row(id)).assignee_id, f.ids.p1, 'nothing moved');
  // Sent back and dispatched again: the same rule on a new dispatch.
  const returned = record((await f.call('p1', path + '/return',
    { expected_version: accepted.version, return_code: 'no_time', reason: '這週排不出時間' })).json);
  assert.equal((await f.call('asker', path + '/redispatch',
    { expected_version: returned.version, to: { kind: 'user', id: f.ids.outer } })).code, 'TARGET_CANNOT_READ');
  const again = record((await f.call('asker', path + '/redispatch',
    { expected_version: returned.version, to: { kind: 'user', id: f.ids.p2 } })).json);
  assert.equal(again.assignee.id, f.ids.p2, 'an inner-circle person reads confidential');
});

void test("an Agent dispatcher's transfer to a person goes to the asker; submit stamps 72 hours", async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'next']);
  const byAgent = await f.agent('owner');
  const id = await f.card('asker', 'doer', { byAgent });
  const path = '/dispatch-cards/' + id;
  const asked = record((await f.call('doer', path + '/transfer-requests',
    { expected_version: 1, to: { kind: 'user', id: f.ids.next }, reason: '轉給熟的人' })).json);
  assert.equal(asked.status, 'transfer_pending', 'a person target is never approved by the rules');
  const request = asked.pending_transfer?.id ?? '';
  assert.equal((await f.call('owner', path + '/transfer-requests/' + request + '/decide', { expected_version: asked.version, approve: true })).code, 'FORBIDDEN');
  const approved = record((await f.call('asker', path + '/transfer-requests/' + request + '/decide',
    { expected_version: asked.version, approve: true })).json);
  assert.equal(approved.assignee.id, f.ids.next);
  const transfers = dispatchCardDetail.parse((await f.call('asker', path)).json).transfers;
  assert.deepEqual(transfers.map((transfer) => [transfer.status, transfer.decided_by_kind]), [['approved', 'user']]);
  const working = record((await f.call('next', path + '/accept', { expected_version: approved.version })).json);
  await sql`update dispatch_cards set due_at = now() - interval '1 hour' where id = ${id}`.execute(admin);
  const submitted = record((await f.call('next', path + '/submit', { expected_version: working.version, summary: '整理好了' })).json);
  assert.equal(submitted.status, 'submitted');
  assert.equal(new Date(submitted.auto_accept_at ?? 0).getTime() - new Date(submitted.submitted_at ?? 0).getTime(), 72 * 3_600_000);
  assert.equal(submitted.overdue, false, 'past due once submitted is not overdue');
});

void test("a capped dispatch is the asker's to confirm, and then it is theirs, not automatic", async () => {
  const f = await fixture(['asker', 'doer']);
  const byAgent = await f.agent('asker');
  const id = await f.card('asker', 'doer', { byAgent, auto: true, status: 'needs_confirm' });
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/confirm', { expected_version: 1 })).status, 404);
  const confirmed = record((await f.call('asker', '/dispatch-cards/' + id + '/confirm', { expected_version: 1 })).json);
  assert.deepEqual([confirmed.status, confirmed.auto], ['pending', false]);
  assert.equal((await f.call('doer', '/dispatch-cards/' + id)).status, 200);
});

void test('a party moved below the level neither reads nor acts on the card, in the API or the database', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer', { level: 'confidential', itemLevel: 'confidential' });
  await f.as('doer', (tx) => sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'accepted', 'user', ${f.ids.doer})`.execute(tx));
  assert.equal((await f.call('doer', '/dispatch-cards/' + id)).status, 200, 'an inner executor reads it');
  await demote(f, 'doer', 'outer');
  assert.equal((await f.call('doer', '/dispatch-cards/' + id)).status, 404);
  const mine = (await f.call('doer', '/dispatch-cards?box=mine')).json as { items: { id: string }[] };
  assert.deepEqual(mine.items.map((item) => item.id), []);
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/accept', { expected_version: 1 })).status, 404);
  // The database alone: no card, no events, and an update finds nothing.
  assert.deepEqual(await f.as('doer', async (tx) => [await count(tx, 'dispatch_cards'), await count(tx, 'dispatch_card_events')]), [0, 0]);
  assert.equal((await f.set('doer', id, sql`status = 'in_progress'`)).numAffectedRows, 0n);
  assert.equal((await f.row(id)).status, 'pending');
  // The asker still reads it.
  assert.equal((await f.call('asker', '/dispatch-cards/' + id)).status, 200);
  assert.equal(await f.as('asker', (tx) => count(tx, 'dispatch_card_events')), 1);
});

void test("the owner of a dispatching Agent reads only cards their own tier reads", async () => {
  const f = await fixture(['asker', 'owner', 'doer'], { owner: 'outer' });
  const boss = await f.agent('owner');
  const secret = await f.card('asker', 'doer', { byAgent: boss, level: 'confidential', itemLevel: 'confidential' });
  const open = await f.card('asker', 'doer', { byAgent: boss });
  assert.equal((await f.call('owner', '/dispatch-cards/' + secret)).status, 404);
  assert.equal((await f.call('owner', '/dispatch-cards/' + open)).status, 200, 'an internal card the owner reads as a party');
  const sent = (await f.call('owner', '/dispatch-cards?box=sent')).json as { items: { id: string }[] };
  assert.deepEqual(sent.items.map((item) => item.id), [open]);
  assert.deepEqual(await f.as('owner', async (tx) => (await sql<{ id: string }>`select id from dispatch_cards`.execute(tx)).rows
    .map((row) => row.id)), [open]);
  assert.equal((await f.call('asker', '/dispatch-cards/' + secret)).status, 200);
});

void test('the API asks the permission service too: a card above what it says reads as missing', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer', { level: 'confidential', itemLevel: 'confidential' });
  await sync.withRetryPaused(async () => {
    await demote(f, 'doer', 'outer');
    await sql`update member_tiers set tier = 'inner' where tenant_id = ${f.tenantId} and user_id = ${f.ids.doer}`.execute(admin);
    assert.equal(await f.as('doer', (tx) => count(tx, 'dispatch_cards')), 1, 'the database alone would let it through');
    assert.equal((await f.call('doer', '/dispatch-cards/' + id)).status, 404);
    const mine = (await f.call('doer', '/dispatch-cards?box=mine')).json as { items: { id: string }[] };
    assert.deepEqual(mine.items.map((item) => item.id), []);
    assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/accept', { expected_version: 1 })).status, 404);
    assert.equal((await f.row(id)).status, 'pending');
  });
});

void test("an Agent target: the asker's assign and the Agent's level, and the three rules decide", async () => {
  const f = await fixture(['asker', 'doer', 'lead', 'other']);
  const boss = await teamAgent(f, 'asker');
  const near = await teamAgent(f, 'asker');
  const far = await teamAgent(f, 'asker');
  // Positioned core: an inner asker may only ask it, not assign it work.
  const theirs = await teamAgent(f, 'other', 'core');
  // Led by someone who is neither the asker nor the executor: whether the unit is shared does not depend on who asks.
  await unit(f, 'lead', [boss, near]);
  const ask = (id: string, to: string, version = 1) => f.call('doer', '/dispatch-cards/' + id + '/transfer-requests',
    { expected_version: version, to: { kind: 'agent', id: to }, reason: '交給 Agent' });
  // All three hold: the server approves for the dispatching Agent.
  const same = await f.card('asker', 'doer', { byAgent: boss });
  const moved = await ask(same, near);
  assert.equal(moved.status, 201);
  assert.deepEqual([record(moved.json).status, record(moved.json).assignee.id], ['pending', near]);
  const detail = dispatchCardDetail.parse((await f.call('asker', '/dispatch-cards/' + same)).json);
  assert.deepEqual(detail.transfers.map((transfer) => [transfer.status, transfer.decided_by_kind]), [['approved', 'agent_rule']]);
  assert.deepEqual(detail.events.map((event) => [event.type, event.actor.kind, 'id' in event.actor ? event.actor.id : null]),
    [['transfer_requested', 'user', f.ids.doer], ['transfer_approved', 'agent', boss]]);
  const audited = (await sql<{ action: string; actor_id: string; metadata: unknown }>`select action, actor_id, metadata
    from audit_records where tenant_id = ${f.tenantId} and object_id = ${same} order by seq`.execute(admin)).rows;
  assert.deepEqual(audited.at(-1), { action: 'dispatch.transfer_decided', actor_id: f.ids.asker,
    metadata: { status: 'transfer_pending', approved: true, by_rule: true } });
  // Not the same unit: not certain, so the asker decides.
  const apart = await f.card('asker', 'doer', { byAgent: boss });
  const waiting = record((await ask(apart, far)).json);
  assert.deepEqual([waiting.status, waiting.assignee.id], ['transfer_pending', f.ids.doer]);
  const decided = record((await f.call('asker', '/dispatch-cards/' + apart + '/transfer-requests/' + (waiting.pending_transfer?.id ?? '')
    + '/decide', { expected_version: waiting.version, approve: true })).json);
  assert.equal(decided.assignee.id, far);
  // An Agent the asker may not assign work to: refused before anything moves.
  const personal = await f.card('asker', 'doer');
  assert.equal((await ask(personal, theirs)).code, 'TARGET_CANNOT_READ');
  assert.equal((await f.row(personal)).status, 'pending');
});

void test("an Agent target must hold the card's level", async () => {
  const f = await fixture(['asker', 'doer'], { asker: 'core', doer: 'core' });
  const boss = await teamAgent(f, 'asker');
  const bot = await teamAgent(f, 'asker');
  await unit(f, 'asker', [boss, bot]);
  // The Agent's position is inner: it holds confidential, not secret, whatever the rules say about the unit.
  for (const [level, itemLevel] of [['secret', 'internal'], ['internal', 'secret']]) {
    const id = await f.card('asker', 'doer', { byAgent: boss, level, itemLevel });
    const refusedAnswer = await f.call('doer', '/dispatch-cards/' + id + '/transfer-requests',
      { expected_version: 1, to: { kind: 'agent', id: bot }, reason: '交給 Agent' });
    assert.equal(refusedAnswer.code, 'TARGET_CANNOT_READ', level + '/' + itemLevel);
    assert.equal((await f.row(id)).assignee_id, f.ids.doer);
  }
  const ok = await f.card('asker', 'doer', { byAgent: boss, level: 'confidential', itemLevel: 'confidential' });
  assert.equal(record((await f.call('doer', '/dispatch-cards/' + ok + '/transfer-requests',
    { expected_version: 1, to: { kind: 'agent', id: bot }, reason: '交給 Agent' })).json).assignee.id, bot);
});

void test('another company gets 404 on every dispatch route', async () => {
  const a = await fixture(['asker', 'doer']);
  const b = await fixture(['stranger']);
  const id = await a.card('asker', 'doer');
  const path = '/dispatch-cards/' + id;
  for (const [suffix, body] of [['', undefined], ['/accept', { expected_version: 1 }], ['/submit', { expected_version: 1, summary: 'x' }],
    ['/return', { expected_version: 1, return_code: 'other', reason: 'x' }], ['/confirm', { expected_version: 1 }],
    ['/transfer-requests', { expected_version: 1, to: { kind: 'user', id: b.ids.stranger }, reason: 'x' }],
    ['/redispatch', { expected_version: 1, to: { kind: 'user', id: b.ids.stranger } }],
    ['/reclaim', { expected_version: 1 }], ['/cancel', { expected_version: 1, reason: 'x' }]] as const) {
    assert.equal((await b.call('stranger', path + suffix, body)).status, 404, suffix);
  }
  // Inside company A, a target from company B cannot take the card (and the answer does not say why).
  assert.equal((await a.call('doer', path + '/transfer-requests',
    { expected_version: 1, to: { kind: 'user', id: b.ids.stranger }, reason: 'x' })).code, 'TARGET_CANNOT_READ');
});


void test('the database recomputes a rule approval: same unit and a level the target Agent holds', async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'lead']);
  const boss = await f.agent('owner');
  const near = await f.agent('owner');
  const far = await f.agent('owner');
  const low = await f.agent('owner');
  await sql`update agents set position_tier = 'outer' where tenant_id = ${f.tenantId} and id = ${low}`.execute(admin);
  await unit(f, 'lead', [boss, near, low]);
  const ask = async (id: string, to: string) => {
    await f.set('doer', id, sql`status = 'transfer_pending'`);
    const request = 'dtr_' + randomUUID().slice(0, 12);
    await f.as('doer', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
      values (${request}, ${f.tenantId}, ${id}, 'user', ${f.ids.doer}, 'agent', ${to}, '交給 Agent')`.execute(tx));
    return request;
  };
  const decide = (who: string, by: 'agent_rule' | 'user', request: string, id: string, to: string) => f.as(who, async (tx) => {
    await sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = ${by} where id = ${request}`.execute(tx);
    await sql`update dispatch_cards set status = 'pending', assignee_kind = 'agent', assignee_id = ${to}, transfer_count = 1
      where id = ${id}`.execute(tx);
  });
  // Straight on the database, the API skipped: a target outside the dispatching Agent's unit is not the rules' to approve,
  // written for the asker or by the dispatching Agent's owner (the Bridge, from 02c).
  const apart = await f.card('asker', 'doer', { byAgent: boss });
  const toFar = await ask(apart, far);
  await refused(decide('asker', 'agent_rule', toFar, apart, far), '42501');
  await refused(decide('owner', 'agent_rule', toFar, apart, far), '42501');
  assert.equal((await f.row(apart)).assignee_id, f.ids.doer, 'nothing moved');
  // Not certain means the asker decides, as a person.
  await decide('asker', 'user', toFar, apart, far);
  assert.equal((await f.row(apart)).assignee_id, far);
  // In the unit, but positioned outer: neither a confidential card nor a confidential work item is within its reach.
  for (const [level, itemLevel] of [['confidential', 'internal'], ['internal', 'confidential']]) {
    const id = await f.card('asker', 'doer', { byAgent: boss, level, itemLevel });
    await refused(decide('owner', 'agent_rule', await ask(id, low), id, low), '42501');
    assert.equal((await f.row(id)).assignee_id, f.ids.doer, level + '/' + itemLevel);
  }
  // In the unit and holding the level: the rules approve, and the card moves.
  const ok = await f.card('asker', 'doer', { byAgent: boss, level: 'confidential', itemLevel: 'confidential' });
  await decide('owner', 'agent_rule', await ask(ok, near), ok, near);
  assert.deepEqual([(await f.row(ok)).assignee_id, (await f.row(ok)).status], [near, 'pending']);
});

void test('only the executor or the owner of the executing Agent moves the work on', async () => {
  const f = await fixture(['asker', 'owner', 'p1', 'p2', 'keeper']);
  const boss = await f.agent('owner');
  const handed = await f.card('asker', 'p1', { byAgent: boss });
  await f.transfer('asker', 'p1', 'p2', handed);
  await f.set('p2', handed, sql`status = 'in_progress'`);
  // (1) An earlier handler is still a party, but no longer the executor.
  await refused(f.set('p1', handed, sql`status = 'submitted'`), '42501');
  await refused(f.set('p1', handed, sql`status = 'returned'`), '42501');
  // (2) Nor the dispatching Agent's owner, nor the asker.
  await refused(f.set('owner', handed, sql`status = 'submitted'`), '42501');
  await refused(f.set('owner', handed, sql`status = 'returned'`), '42501');
  await refused(f.set('owner', handed, sql`status = 'transfer_pending'`), '42501');
  await refused(f.set('asker', handed, sql`status = 'submitted'`), '42501');
  assert.equal((await f.row(handed)).status, 'in_progress', 'nothing moved');
  // (3) The executor submits. Sending the work back is for the asker or who dispatched, never the executor.
  await f.set('p2', handed, sql`status = 'submitted'`);
  await refused(f.set('p2', handed, sql`status = 'in_progress'`), '42501');
  const review = (kind: string, id: string) => sql`update dispatch_cards set reviewer_kind = ${kind}, reviewer_id = ${id}
    where tenant_id = ${f.tenantId} and id = ${handed}`.execute(admin);
  await review('user', f.ids.p1);
  await refused(f.as('p1', async (tx) => {
    await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
      values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${handed}, 'redo', 'user', ${f.ids.p1}, '我來退回')`.execute(tx);
    await sql`update dispatch_cards set status = 'in_progress' where id = ${handed}`.execute(tx);
  }), '42501');
  await review('agent', boss);
  await f.as('owner', async (tx) => {
    await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
      values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${handed}, 'redo', 'user', ${f.ids.owner}, '請補上來源')`.execute(tx);
    await sql`update dispatch_cards set status = 'in_progress' where id = ${handed}`.execute(tx);
  });
  await f.set('p2', handed, sql`status = 'returned'`);
  assert.equal((await f.row(handed)).status, 'returned');
  // (4) An Agent executor: its owner moves the work on for it (the Bridge), nobody else.
  const bot = await f.agent('keeper');
  const forBot = await f.card('asker', '', { toAgent: bot });
  await refused(f.set('asker', forBot, sql`status = 'in_progress'`), '42501');
  await f.set('keeper', forBot, sql`status = 'in_progress'`);
  await f.set('keeper', forBot, sql`status = 'submitted'`);
  assert.equal((await f.row(forBot)).status, 'submitted');
});

void test('a card leaves a transfer only once its request is withdrawn or decided', async () => {
  const f = await fixture(['asker', 'owner', 'p0', 'p1', 'p2']);
  const boss = await f.agent('owner');
  const id = await f.card('asker', 'p0', { byAgent: boss });
  await f.transfer('asker', 'p0', 'p1', id);
  await f.set('p1', id, sql`status = 'transfer_pending'`);
  const request = 'dtr_' + randomUUID().slice(0, 12);
  await f.as('p1', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${request}, ${f.tenantId}, ${id}, 'user', ${f.ids.p1}, 'user', ${f.ids.p2}, '轉給熟的人')`.execute(tx));
  // Straight on the database: no party puts the card back while its request is pending (the API could never close it
  // then): not the executor, an earlier handler, the dispatching Agent's owner or the asker.
  for (const who of ['p1', 'p0', 'owner', 'asker']) {
    await refused(f.set(who, id, sql`status = 'pending'`), '42501');
  }
  assert.equal((await f.row(id)).status, 'transfer_pending', 'nothing moved');
  // Withdrawn first, as the API does, the card goes back.
  await f.as('p1', async (tx) => {
    await sql`update dispatch_transfer_requests set status = 'withdrawn' where id = ${request}`.execute(tx);
    await sql`update dispatch_cards set status = 'pending' where id = ${id}`.execute(tx);
  });
  assert.deepEqual([(await f.row(id)).status, (await f.row(id)).assignee_id], ['pending', f.ids.p1]);
});

void test('stopping a card withdraws its pending transfer in the same transaction', async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'next']);
  const boss = await f.agent('owner');
  for (const [who, byAgent] of [['asker', undefined], ['asker', boss], ['owner', boss]] as const) {
    const id = await f.card('asker', 'doer', { byAgent });
    const response = await f.call('doer', '/dispatch-cards/' + id + '/transfer-requests', {
      expected_version: 1, to: { kind: 'user', id: f.ids.next }, reason: '請下一位接手',
    });
    assert.equal(response.status, 201);
    const requestId = record(response.json).pending_transfer?.id;
    assert.ok(requestId);

    await f.as(who, async (tx) => {
      const changed = await sql`update dispatch_cards set status = 'stopped' where id = ${id}`.execute(tx);
      assert.equal(changed.numAffectedRows, 1n, who);
      const row = (await sql<{ status: string; decided_at: Date | null; decided_by_kind: string | null;
        decided_by_id: string | null }>`select status, decided_at, decided_by_kind, decided_by_id
        from dispatch_transfer_requests where id = ${requestId}`.execute(tx)).rows[0];
      assert.equal(row.status, 'withdrawn', who);
      assert.ok(row.decided_at instanceof Date, who);
      assert.equal(row.decided_by_kind, null, who);
      assert.equal(row.decided_by_id, null, who);
    });
  }
});

void test('a card with a pending transfer request can still be stopped (and the request is withdrawn)', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer');
  await f.set('doer', id, sql`status = 'in_progress'`);
  const asked = record((await f.call('doer', '/dispatch-cards/' + id + '/transfer-requests', {
    expected_version: (await f.row(id)).version, to: { kind: 'user', id: f.ids.next }, reason: '請下一位接手',
  })).json);
  const requestId = asked.pending_transfer?.id ?? '';
  assert.ok(requestId);
  assert.equal((await f.row(id)).status, 'transfer_pending');

  await f.set('asker', id, sql`status = 'stopped'`);
  assert.equal((await f.row(id)).status, 'stopped');
  const detail = dispatchCardDetail.parse((await f.call('doer', '/dispatch-cards/' + id)).json);
  assert.equal(detail.pending_transfer, null);
  assert.deepEqual(detail.transfers.map((t) => [t.id, t.status]), [[requestId, 'withdrawn']]);
  // Closed: the requester cannot withdraw it again, the asker cannot decide it, in the API or straight on the database.
  const version = (await f.row(id)).version;
  const path = '/dispatch-cards/' + id + '/transfer-requests/' + requestId;
  assert.equal((await f.call('doer', path + '/withdraw', { expected_version: version })).code, 'NOT_ALLOWED_NOW');
  assert.equal((await f.call('asker', path + '/decide', { expected_version: version, approve: true })).code, 'NOT_ALLOWED_NOW');
  await refused(f.as('asker', (tx) => sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'user'
    where id = ${requestId}`.execute(tx)), '42501');
  assert.deepEqual([(await f.row(id)).status, (await f.row(id)).assignee_id], ['stopped', f.ids.doer]);
});

void test('a transfer cannot be decided outside transfer_pending', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer');
  const requestId = 'dtr_' + randomUUID();
  // Existing data can contain a pending request before the card moves to transfer_pending.
  await sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${requestId}, ${f.tenantId}, ${id}, 'user', ${f.ids.doer}, 'user', ${f.ids.next}, '轉派')`.execute(admin);
  for (const status of ['approved', 'rejected']) {
    await refused(f.as('asker', (tx) => sql`update dispatch_transfer_requests set status = ${status}, decided_by_kind = 'user'
      where id = ${requestId}`.execute(tx)), '42501');
  }
  await f.set('asker', id, sql`status = 'stopped'`);
  for (const status of ['approved', 'rejected']) {
    await refused(f.as('asker', (tx) => sql`update dispatch_transfer_requests set status = ${status}, decided_by_kind = 'user'
      where id = ${requestId}`.execute(tx)), '42501');
  }
});

void test('a transfer request cannot be filed on a stopped or done card', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const file = (card: string) => f.as('doer', (tx) => sql`insert into dispatch_transfer_requests
    (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${'dtr_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${card}, 'user', ${f.ids.doer}, 'user', ${f.ids.next}, '轉派')`
    .execute(tx));
  // The same insert on an open card goes through, so the refusals below come from the card's state.
  await file(await f.card('asker', 'doer'));

  const stopped = await f.card('asker', 'doer');
  await f.set('asker', stopped, sql`status = 'stopped'`);
  const done = await f.card('asker', 'doer');
  await f.set('doer', done, sql`status = 'in_progress'`);
  await f.set('doer', done, sql`status = 'submitted'`);
  await f.set('asker', done, sql`status = 'done'`);
  for (const card of [stopped, done]) {
    await refused(file(card), '42501');
    assert.equal(await f.as('asker', async (tx) => (await sql<{ n: string }>`select count(*)::text as n
      from dispatch_transfer_requests where card_id = ${card}`.execute(tx)).rows[0].n), '0', card);
  }
});

void test("stopping one card leaves other cards' pending transfers pending", async () => {
  const f = await fixture(['asker', 'doer', 'other', 'next']);
  const ask = async (doer: 'doer' | 'other') => {
    const card = await f.card('asker', doer);
    const response = await f.call(doer, '/dispatch-cards/' + card + '/transfer-requests', {
      expected_version: 1, to: { kind: 'user', id: f.ids.next }, reason: '請下一位接手',
    });
    assert.equal(response.status, 201);
    const request = record(response.json).pending_transfer?.id;
    assert.ok(request);
    return { card, request };
  };
  const a = await ask('doer');
  const b = await ask('other');
  const c = await ask('doer');

  await f.set('asker', a.card, sql`status = 'stopped'`);
  const statuses = async () => Object.fromEntries((await sql<{ id: string; status: string }>`select id, status
    from dispatch_transfer_requests where id in (${a.request}, ${b.request}, ${c.request})`.execute(admin)).rows
    .map((r) => [r.id, r.status]));
  assert.deepEqual(await statuses(), { [a.request]: 'withdrawn', [b.request]: 'pending', [c.request]: 'pending' });
  assert.equal((await f.row(b.card)).status, 'transfer_pending');
  assert.equal((await f.row(c.card)).status, 'transfer_pending');
});

void test('the owner of a dispatching Agent reads a capped card only once the asker confirms it', async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const boss = await f.agent('owner');
  const id = await f.card('asker', 'doer', { byAgent: boss, auto: true, status: 'needs_confirm' });
  const seen = (who: string) => f.as(who, (tx) => count(tx, 'dispatch_cards'));
  assert.equal(await seen('owner'), 0, 'not sent yet: the asker alone reads it');
  assert.equal(await seen('asker'), 1);
  const changed = await f.as('owner', (tx) => sql`update dispatch_cards set status = 'stopped' where id = ${id}`.execute(tx));
  assert.equal(Number(changed.numAffectedRows), 0);
  await f.set('asker', id, sql`status = 'pending', auto = false`);
  assert.equal(await seen('owner'), 1, 'confirmed: the owner reads it as a party');
});

void test('an Agent dispatches only for its owner or inside an open task of that Agent the writer asked', async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'other']);
  const boss = await f.agent('owner');
  const elsewhere = await f.agent('owner');
  // MM-1: someone else's Agent dispatches inside a task the asker opened; the asker writes the card (the Bridge, from 02c).
  const open = await f.task(boss, 'asker', 'awaiting_approval');
  const id = await f.card('asker', 'doer', { byAgent: boss, parentTask: open });
  assert.equal((await f.row(id)).status, 'pending');
  // (a) Not the owner and no task: an Agent of the company impersonated.
  await refused(f.card('asker', 'doer', { byAgent: boss, parentTask: null }), '42501');
  // (b) An open task the asker asked, but of another Agent.
  await refused(f.card('asker', 'doer', { byAgent: boss, parentTask: await f.task(elsewhere, 'asker') }), '42501');
  // (c) A task of that Agent the asker asked, already finished.
  await refused(f.card('asker', 'doer', { byAgent: boss, parentTask: await f.task(boss, 'asker', 'succeeded') }), '42501');
  // (d) An open task of that Agent someone else asked.
  await refused(f.card('asker', 'doer', { byAgent: boss, parentTask: await f.task(boss, 'other') }), '42501');
  // The owner needs no task.
  await f.card('owner', 'doer', { byAgent: boss, parentTask: null });
});

void test('an Agent dispatches inside a task awaiting a decision, not one on hold or waiting for quota', async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const boss = await f.agent('owner');
  // The Bridge still holds a task waiting for its asker's answer: a dispatch then is valid.
  const id = await f.card('asker', 'doer', { byAgent: boss, parentTask: await f.task(boss, 'asker', 'awaiting_decision') });
  assert.equal((await f.row(id)).status, 'pending');
  // on_hold: this round already ended; waiting_quota: the Agent is not running. A dispatch written then is stale or forged.
  for (const status of ['on_hold', 'waiting_quota']) {
    await refused(f.card('asker', 'doer', { byAgent: boss, parentTask: await f.task(boss, 'asker', status) }), '42501');
  }
});

void test('a card hangs only under a task the same person asked', async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'other']);
  const bot = await f.agent('owner');
  const mine = await f.agent('asker');
  // (e) Someone else's task: its upstream stop is not the asker's to borrow, whoever dispatches.
  const theirs = await f.task(bot, 'other');
  await refused(f.card('asker', 'doer', { parentTask: theirs }), '42501');
  await refused(f.card('asker', 'doer', { byAgent: mine, parentTask: await f.task(mine, 'other') }), '42501');
  // Under the asker's own task, a person's card and their own Agent's card are fine.
  await f.card('asker', 'doer', { parentTask: await f.task(bot, 'asker') });
  await f.card('asker', 'doer', { byAgent: mine, parentTask: await f.task(mine, 'asker') });
});


/** The asker's view of the card (its `reclaimable` flag) and the audit trail of it. */
const view = async (f: Fixture, who: string, id: string) => dispatchCardDetail.parse((await f.call(who, '/dispatch-cards/' + id)).json);
const audited = async (f: Fixture, id: string) => (await sql<{ action: string; actor_id: string; metadata: unknown }>`select action,
  actor_id, metadata from audit_records where tenant_id = ${f.tenantId} and object_id = ${id} order by seq`.execute(admin)).rows;
/** `from` asks to hand the card to `to`; the request stays pending. */
const askTransfer = async (f: Fixture, from: string, to: string, id: string) => {
  await f.set(from, id, sql`status = 'transfer_pending'`);
  const request = 'dtr_' + randomUUID().slice(0, 12);
  await f.as(from, (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind, to_id, reason)
    values (${request}, ${f.tenantId}, ${id}, 'user', ${f.ids[from]}, 'user', ${f.ids[to]}, '我不熟這塊')`.execute(tx));
  return request;
};
const requestStatus = async (f: Fixture, request: string) => (await sql<{ status: string; decided_at: Date | null }>`select status,
  decided_at from dispatch_transfer_requests where tenant_id = ${f.tenantId} and id = ${request}`.execute(admin)).rows[0];

void test('the asker reclaims a card whose executor was moved below its level, then sends it to someone new', async () => {
  const f = await fixture(['asker', 'doer', 'next']);
  const id = await f.card('asker', 'doer', { level: 'confidential', itemLevel: 'confidential' });
  await f.set('doer', id, sql`status = 'in_progress'`);
  const path = '/dispatch-cards/' + id;
  assert.equal((await view(f, 'asker', id)).reclaimable, false, 'the executor still reads it');
  assert.equal((await view(f, 'doer', id)).reclaimable, false, 'never for the executor');
  await demote(f, 'doer', 'outer');
  const before = await view(f, 'asker', id);
  assert.equal(before.reclaimable, true);
  assert.equal((await f.call('asker', path + '/reclaim', { expected_version: before.version - 1 })).code, 'CARD_CHANGED');
  const reclaimed = record((await f.call('asker', path + '/reclaim', { expected_version: before.version })).json);
  assert.equal(reclaimed.status, 'returned');
  assert.equal(reclaimed.reclaimable, false);
  assert.deepEqual((await f.row(id)).returned_by, ['user:' + f.ids.doer]);
  const detail = dispatchCardDetail.parse((await f.call('asker', path)).json);
  assert.deepEqual(detail.events.map((e) => [e.type, 'id' in e.actor && e.actor.id, e.return_code]).at(-1), ['returned', f.ids.asker, 'no_access']);
  assert.deepEqual((await audited(f, id)).at(-1), { action: 'dispatch.returned', actor_id: f.ids.asker,
    metadata: { status: 'in_progress', return_code: 'no_access', reclaimed: true, transfer_withdrawn: false } });
  // The executor who can no longer read it does not see it come or go.
  assert.equal((await f.call('doer', path)).status, 404);
  assert.deepEqual(((await f.call('doer', '/dispatch-cards?box=mine')).json as { items: unknown[] }).items, []);
  // Who dispatched sends it on with the existing redispatch; never back to who could not read it.
  assert.equal((await f.call('asker', path + '/redispatch', { expected_version: reclaimed.version,
    to: { kind: 'user', id: f.ids.doer } })).code, 'RETURNED_BY_TARGET');
  const sent = record((await f.call('asker', path + '/redispatch', { expected_version: reclaimed.version,
    to: { kind: 'user', id: f.ids.next } })).json);
  assert.deepEqual([sent.status, sent.assignee.id], ['pending', f.ids.next]);
  // Once returned it is no longer the asker's to reclaim.
  assert.equal((await f.call('asker', path + '/reclaim', { expected_version: sent.version })).code, 'NOT_ALLOWED_NOW');
});

void test('no reclaim while the executor still reads the card: 409, in the API and the database', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer', { level: 'confidential', itemLevel: 'confidential' });
  const path = '/dispatch-cards/' + id;
  assert.equal((await f.call('asker', path + '/reclaim', { expected_version: 1 })).code, 'NOT_ALLOWED_NOW');
  await refused(f.set('asker', id, sql`status = 'returned'`), '42501');
  // Only the work item above the executor is enough: the card's own level alone does not decide.
  const item = await f.card('asker', 'doer', { level: 'internal', itemLevel: 'confidential' });
  await demote(f, 'doer', 'outer');
  assert.equal((await view(f, 'asker', item)).reclaimable, true);
  assert.equal((await f.row(id)).status, 'pending');
});

void test('only the asker reclaims: another party gets 403 and the database refuses it', async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const boss = await f.agent('owner');
  const id = await f.card('asker', 'doer', { byAgent: boss, level: 'confidential', itemLevel: 'confidential' });
  await demote(f, 'doer', 'outer');
  assert.equal((await view(f, 'owner', id)).reclaimable, false, 'the Agent owner reads the card but is not its asker');
  assert.equal((await f.call('owner', '/dispatch-cards/' + id + '/reclaim', { expected_version: 1 })).code, 'FORBIDDEN');
  await refused(f.set('owner', id, sql`status = 'returned'`), '42501');
  assert.equal(await f.as('owner', async (tx) => (await sql<{ ok: boolean }>`select br_dispatch_reclaimable(${f.tenantId}, ${id})
    as ok`.execute(tx)).rows[0].ok), false);
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/reclaim', { expected_version: 1 })).status, 404);
  assert.equal((await f.row(id)).status, 'pending');
  // The asker, straight on the database, may: the same rule as the API.
  await f.set('asker', id, sql`status = 'returned'`);
  assert.equal((await f.row(id)).status, 'returned');
});

void test('reclaiming a card waiting on a transfer withdraws the request with it', async () => {
  const f = await fixture(['asker', 'doer', 'other']);
  const id = await f.card('asker', 'doer', { level: 'confidential', itemLevel: 'confidential' });
  // Asked while in progress: the card goes back to in progress, then to returned, in one step.
  await f.set('doer', id, sql`status = 'in_progress'`);
  const request = await askTransfer(f, 'doer', 'other', id);
  await demote(f, 'doer', 'outer');
  const reclaimed = record((await f.call('asker', '/dispatch-cards/' + id + '/reclaim',
    { expected_version: (await f.row(id)).version })).json);
  assert.equal(reclaimed.status, 'returned');
  assert.equal(reclaimed.pending_transfer, null);
  const closed = await requestStatus(f, request);
  assert.equal(closed.status, 'withdrawn');
  assert.ok(closed.decided_at);
  assert.deepEqual(((await audited(f, id)).at(-1) as { metadata: unknown }).metadata,
    { status: 'transfer_pending', return_code: 'no_access', reclaimed: true, transfer_withdrawn: true });
  assert.deepEqual((await audited(f, id)).at(-2), { action: 'dispatch.transfer_withdrawn', actor_id: f.ids.asker,
    metadata: { status: 'transfer_pending' } });
  assert.deepEqual(dispatchCardDetail.parse((await f.call('asker', '/dispatch-cards/' + id)).json).events.slice(-2)
    .map((e) => [e.type, 'id' in e.actor && e.actor.id]), [['transfer_withdrawn', f.ids.asker], ['returned', f.ids.asker]]);
  // The withdraw step alone does nothing for anyone else, or on a card not waiting on a transfer.
  assert.equal(await f.as('other', async (tx) => (await sql<{ ok: boolean }>`select br_dispatch_reclaim_withdraw(${f.tenantId}, ${id})
    as ok`.execute(tx)).rows[0].ok), false);
});

void test("an Agent executor moved below the card's level is reclaimable too", async () => {
  const f = await fixture(['asker', 'doer']);
  const worker = await teamAgent(f, 'asker');
  const id = await f.card('asker', 'doer', { toAgent: worker, level: 'confidential', itemLevel: 'confidential' });
  assert.equal((await view(f, 'asker', id)).reclaimable, false);
  await sql`update agents set position_tier = 'outer' where tenant_id = ${f.tenantId} and id = ${worker}`.execute(admin);
  assert.equal((await view(f, 'asker', id)).reclaimable, true);
  assert.equal(record((await f.call('asker', '/dispatch-cards/' + id + '/reclaim', { expected_version: 1 })).json).status, 'returned');
});

void test('the withdraw step acts only for the asker of a card that is reclaimable now', async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'other']);
  const boss = await f.agent('owner');
  const id = await f.card('asker', 'doer', { byAgent: boss, level: 'confidential', itemLevel: 'confidential' });
  const request = await askTransfer(f, 'doer', 'other', id);
  const withdraw = (who: string) => f.as(who, async (tx) => (await sql<{ ok: boolean }>`select br_dispatch_reclaim_withdraw(
    ${f.tenantId}, ${id}) as ok`.execute(tx)).rows[0].ok);
  // The asker, while the executor still reads the card: nothing.
  assert.equal(await withdraw('asker'), false);
  assert.equal((await requestStatus(f, request)).status, 'pending');
  await demote(f, 'doer', 'outer');
  // Another party of the card (the dispatching Agent's owner), once it is reclaimable: still nothing.
  assert.equal(await withdraw('owner'), false);
  assert.equal((await requestStatus(f, request)).status, 'pending');
  // The asker, once it is reclaimable: withdrawn.
  assert.equal(await withdraw('asker'), true);
  assert.equal((await requestStatus(f, request)).status, 'withdrawn');
});

void test('a reclaimable card moves for the asker only to returned, never on with the work', async () => {
  const f = await fixture(['asker', 'doer']);
  const id = await f.card('asker', 'doer', { level: 'confidential', itemLevel: 'confidential' });
  await demote(f, 'doer', 'outer');
  assert.equal((await view(f, 'asker', id)).reclaimable, true);
  await refused(f.set('asker', id, sql`status = 'in_progress'`), '42501');
  assert.equal((await f.row(id)).status, 'pending');
  await sql`update dispatch_cards set status = 'in_progress' where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  await refused(f.set('asker', id, sql`status = 'submitted'`), '42501');
  assert.equal((await f.row(id)).status, 'in_progress');
});

void test('an Agent executor reads at its own level: a personal Agent or 幕僚 its owner\'s, a company Agent without a position or a deleted one nothing', async () => {
  const f = await fixture(['asker', 'doer']);
  const worker = await teamAgent(f, 'asker');
  const id = await f.card('asker', 'doer', { toAgent: worker, level: 'confidential', itemLevel: 'confidential' });
  const agentIs = (columns: ReturnType<typeof sql>) =>
    sql`update agents set ${columns} where tenant_id = ${f.tenantId} and id = ${worker}`.execute(admin);
  const reclaimable = async () => (await view(f, 'asker', id)).reclaimable;
  // Only a company Agent has a home channel or a channel scope (migrations 007, 030): drop them while it is personal or 幕僚.
  const home = (await sql<{ home_channel_id: string }>`select home_channel_id from agents
    where tenant_id = ${f.tenantId} and id = ${worker}`.execute(admin)).rows[0].home_channel_id;
  for (const kind of ['personal', 'staff']) {
    await agentIs(sql`kind = ${kind}, position_tier = null, home_channel_id = null, channel_scope_id = null, owner_id = ${f.ids.doer}`);
    assert.equal(await reclaimable(), false, kind + ': its owner reads the card');
    await demote(f, 'doer', 'outer');
    assert.equal(await reclaimable(), true, kind + ': its owner no longer reads the card');
    await demote(f, 'doer', 'inner');
  }
  await agentIs(sql`kind = 'team', position_tier = null, home_channel_id = ${home}, owner_id = ${f.ids.asker}`);
  assert.equal(await reclaimable(), true, 'a company Agent without a position reads nothing');
  await agentIs(sql`position_tier = 'inner'`);
  assert.equal(await reclaimable(), false);
  await sql`delete from agents where tenant_id = ${f.tenantId} and id = ${worker}`.execute(admin);
  assert.equal(await reclaimable(), true, 'a deleted Agent reads nothing');
});

void test('取消這一項: the asker or who dispatched stops a card with a reason, never its executor', async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'stranger']);
  const id = await f.card('asker', 'doer');
  const path = '/dispatch-cards/' + id;
  for (const body of [{ expected_version: 1 }, { expected_version: 1, reason: ' ' }, { expected_version: 1, reason: 'x'.repeat(501) }]) {
    assert.equal((await f.call('asker', path + '/cancel', body)).status, 400);
  }
  assert.equal((await f.call('doer', path + '/cancel', { expected_version: 1, reason: '不做了' })).code, 'FORBIDDEN');
  assert.equal((await f.call('stranger', path + '/cancel', { expected_version: 1, reason: '不做了' })).status, 404);
  const stopped = record((await f.call('asker', path + '/cancel', { expected_version: 1, reason: '需求取消了' })).json);
  assert.equal(stopped.status, 'stopped');
  const detail = dispatchCardDetail.parse((await f.call('asker', path)).json);
  assert.deepEqual(detail.events.map((e) => [e.type, 'id' in e.actor && e.actor.id, e.note]).at(-1), ['stopped', f.ids.asker, '需求取消了']);
  assert.deepEqual((await audited(f, id)).at(-1), { action: 'dispatch.stopped', actor_id: f.ids.asker, metadata: { status: 'pending' } });
  assert.equal((await f.call('asker', path + '/cancel', { expected_version: stopped.version, reason: '再一次' })).code, 'NOT_ALLOWED_NOW');

  // The owner of the dispatching Agent stops its card; a pending transfer request is withdrawn with it (migration 114).
  const boss = await f.agent('owner');
  const byAgent = await f.card('asker', 'doer', { byAgent: boss });
  const request = await askTransfer(f, 'doer', 'stranger', byAgent);
  const ended = record((await f.call('owner', '/dispatch-cards/' + byAgent + '/cancel',
    { expected_version: (await f.row(byAgent)).version, reason: '改由別人處理' })).json);
  assert.equal(ended.status, 'stopped');
  assert.equal((await requestStatus(f, request)).status, 'withdrawn');
});

void test("an executor who owns the dispatching Agent still cannot stop their own card in the API", async () => {
  const f = await fixture(['asker', 'doer']);
  const bot = await f.agent('doer');
  const id = await f.card('asker', 'doer', { byAgent: bot });
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/cancel', { expected_version: 1, reason: '我不想做' })).code, 'FORBIDDEN');
  assert.equal((await f.row(id)).status, 'pending');
  // The API asks before anything else (migration 138 refuses it again): on a card that has ended, still 403, not 409.
  await f.set('asker', id, sql`status = 'stopped'`);
  assert.equal((await f.call('doer', '/dispatch-cards/' + id + '/cancel',
    { expected_version: (await f.row(id)).version, reason: '我不想做' })).code, 'FORBIDDEN');
});


void test('stopping a card writes an audit record for the transfer request it withdrew, by who stopped it', async () => {
  const f = await fixture(['asker', 'doer', 'other']);
  const id = await f.card('asker', 'doer');
  const request = await askTransfer(f, 'doer', 'other', id);
  const stopped = record((await f.call('asker', '/dispatch-cards/' + id + '/cancel',
    { expected_version: (await f.row(id)).version, reason: '需求取消了' })).json);
  assert.equal(stopped.status, 'stopped');
  assert.equal((await requestStatus(f, request)).status, 'withdrawn');
  assert.deepEqual((await audited(f, id)).slice(-2), [
    { action: 'dispatch.stopped', actor_id: f.ids.asker, metadata: { status: 'transfer_pending' } },
    { action: 'dispatch.transfer_withdrawn', actor_id: f.ids.asker, metadata: { status: 'transfer_pending', stopped: true } },
  ]);
});

void test('a decision that does not hold the card fails at once while the card is being stopped: no deadlock, nothing approved on a stopped card', async () => {
  const f = await fixture(['asker', 'doer', 'other']);
  const id = await f.card('asker', 'doer');
  const request = await askTransfer(f, 'doer', 'other', id);
  const held = gate();
  const lockedNow = gate();
  // Who stops holds the card first (as the API's cancel does: lock, then the status change withdraws the request).
  const stop = f.as('asker', async (tx) => {
    await sql`select id from dispatch_cards where tenant_id = ${f.tenantId} and id = ${id} for no key update`.execute(tx);
    lockedNow.open();
    await held.promise;
    await sql`update dispatch_cards set status = 'stopped' where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx);
  });
  await lockedNow.promise;
  // A direct decision locks the request row first; it must not then wait for the card the stop holds.
  let decided: unknown;
  const decide = f.as('asker', (tx) => sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = 'user'
    where tenant_id = ${f.tenantId} and id = ${request}`.execute(tx)).then(() => 'approved', (error: unknown) => error);
  // The stop is released even when the check fails, so a waiting decision ends red instead of hanging.
  try {
    decided = await Promise.race([decide, new Promise((resolve) => { setTimeout(() => { resolve('still waiting'); }, 2000); })]);
  } finally {
    held.open();
    await stop.catch(() => undefined);
    await decide;
  }
  assert.equal((decided as { code?: string }).code, '55P03', 'the decision fails at once (lock not available)');
  await stop;
  assert.equal((await f.row(id)).status, 'stopped');
  assert.equal((await requestStatus(f, request)).status, 'withdrawn');

  // Through the API both take the card first: a decision sent while the card is being stopped waits, then finds it stopped.
  const next = await f.card('asker', 'doer');
  const asked = await askTransfer(f, 'doer', 'other', next);
  const version = (await f.row(next)).version;
  const holding = gate();
  const stopping = gate();
  const stopNext = f.as('asker', async (tx) => {
    await sql`update dispatch_cards set status = 'stopped' where tenant_id = ${f.tenantId} and id = ${next}`.execute(tx);
    stopping.open();
    await holding.promise;
  });
  await stopping.promise;
  const answer = f.call('asker', '/dispatch-cards/' + next + '/transfer-requests/' + asked + '/decide',
    { expected_version: version, approve: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  holding.open();
  await stopNext;
  assert.equal((await answer).status, 409);
  assert.equal((await f.row(next)).status, 'stopped');
  assert.equal((await requestStatus(f, asked)).status, 'withdrawn');
});

void test('the executor cannot stop their own card in the database, also as the owner of the dispatching Agent', async () => {
  const f = await fixture(['asker', 'doer', 'owner']);
  const own = await f.agent('doer');
  const id = await f.card('asker', 'doer', { byAgent: own });
  await refused(f.set('doer', id, sql`status = 'stopped'`), '42501');
  assert.equal((await f.row(id)).status, 'pending');
  const waiting = await f.card('asker', 'doer', { byAgent: own });
  await f.set('doer', waiting, sql`status = 'transfer_pending'`);
  await refused(f.set('doer', waiting, sql`status = 'stopped'`), '42501');
  assert.equal((await f.row(waiting)).status, 'transfer_pending');
  await f.set('asker', waiting, sql`status = 'stopped'`);
  assert.equal((await f.row(waiting)).status, 'stopped');
  // The owner of the dispatching Agent who is not the executor still stops it, and so does the asker.
  const boss = await f.agent('owner');
  const other = await f.card('asker', 'doer', { byAgent: boss });
  await f.set('owner', other, sql`status = 'stopped'`);
  assert.equal((await f.row(other)).status, 'stopped');
  await f.set('asker', id, sql`status = 'stopped'`);
  assert.equal((await f.row(id)).status, 'stopped');
});

// ---- 02j: a card the asker gave themselves (104's to_self) is stopped by its executor (migration 154) -------------------

const stopEvents = async (f: Fixture, id: string) => (await sql<{ actor_id: string; note: string | null }>`select actor_id, note
  from dispatch_card_events where tenant_id = ${f.tenantId} and card_id = ${id} and type = 'stopped'`.execute(admin)).rows;
/**
 * A card `asker` asked that `dispatcher`, a person who is not the asker, dispatched back to the asker: not a card the asker
 * gave themselves. The app always writes the dispatching person as the asker (091 dispatch_card_create), so only the
 * system writes such a card; here the table owner moves an ordinary card there.
 */
const dispatchedBack = async (f: Fixture, asker: string, dispatcher: string) => {
  const id = await f.card(asker, dispatcher);
  await sql`update dispatch_cards set dispatcher_id = ${f.ids[dispatcher]}, assignee_id = ${f.ids[asker]},
    handler_ids = ${sql`array[${f.key(asker)}]`} where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  return id;
};

void test('the executor stops a card the asker gave themselves through the API, with its reason and audit as any stop', async () => {
  const f = await fixture(['asker', 'owner', 'other']);
  // Their own Agent split the work back to the asker.
  const mine = await f.agent('asker');
  const own = await f.card('asker', 'asker', { byAgent: mine });
  const stopped = record((await f.call('asker', '/dispatch-cards/' + own + '/cancel', { expected_version: 1, reason: '不做了' })).json);
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(await stopEvents(f, own), [{ actor_id: f.ids.asker, note: '不做了' }]);
  assert.deepEqual((await audited(f, own)).slice(-1), [{ action: 'dispatch.stopped', actor_id: f.ids.asker, metadata: { status: 'pending' } }]);
  // Someone else's Agent splitting the asker's work back to the asker makes a self card too (spec §2), here in progress.
  const theirs = await f.agent('owner');
  const split = await f.card('asker', 'asker', { byAgent: theirs });
  await f.set('asker', split, sql`status = 'in_progress'`);
  const ended = record((await f.call('asker', '/dispatch-cards/' + split + '/cancel',
    { expected_version: (await f.row(split)).version, reason: '改用別的方法' })).json);
  assert.equal(ended.status, 'stopped');
  const handedBack = await f.card('asker', 'other', { byAgent: theirs });
  // When an Agent dispatched, the asker decides the transfer (091, spec §1 B7), not the Agent's owner.
  await f.transfer('asker', 'other', 'asker', handedBack);
  assert.equal((await f.row(handedBack)).assignee_id, f.ids.asker);
  const dropped = record((await f.call('asker', '/dispatch-cards/' + handedBack + '/cancel',
    { expected_version: (await f.row(handedBack)).version, reason: '我自己收掉' })).json);
  assert.equal(dropped.status, 'stopped');
  assert.deepEqual(await stopEvents(f, handedBack), [{ actor_id: f.ids.asker, note: '我自己收掉' }]);
  // A card transferred to its asker (who dispatched it as a person), its own transfer to someone else waiting: the
  // request is withdrawn and that is audited as in 02h.
  const back = await f.card('asker', 'owner');
  await f.transfer('asker', 'owner', 'asker', back);
  const request = await askTransfer(f, 'asker', 'other', back);
  const withdrawn = record((await f.call('asker', '/dispatch-cards/' + back + '/cancel',
    { expected_version: (await f.row(back)).version, reason: '自己收掉' })).json);
  assert.equal(withdrawn.status, 'stopped');
  assert.equal((await requestStatus(f, request)).status, 'withdrawn');
  assert.deepEqual((await audited(f, back)).slice(-2), [
    { action: 'dispatch.stopped', actor_id: f.ids.asker, metadata: { status: 'transfer_pending' } },
    { action: 'dispatch.transfer_withdrawn', actor_id: f.ids.asker, metadata: { status: 'transfer_pending', stopped: true } },
  ]);
  // A card that has ended: 409, nothing written.
  const again = await f.call('asker', '/dispatch-cards/' + own + '/cancel', { expected_version: stopped.version, reason: '再取消' });
  assert.equal(again.code, 'NOT_ALLOWED_NOW');
  assert.equal((await stopEvents(f, own)).length, 1);
});

void test('other executors still cannot stop their card through the API: dispatched back to the asker by someone else, or by an Agent they own', async () => {
  const f = await fixture(['asker', 'boss', 'doer']);
  const back = await dispatchedBack(f, 'asker', 'boss');
  assert.equal((await f.call('asker', '/dispatch-cards/' + back + '/cancel', { expected_version: 1, reason: '我不想做' })).code, 'FORBIDDEN');
  assert.equal((await f.row(back)).status, 'pending');
  const bot = await f.agent('doer');
  const owned = await f.card('asker', 'doer', { byAgent: bot });
  assert.equal((await f.call('doer', '/dispatch-cards/' + owned + '/cancel', { expected_version: 1, reason: '我不想做' })).code, 'FORBIDDEN');
  assert.equal((await f.row(owned)).status, 'pending');
  // Who dispatched it still stops it; then the executor asks again and is still refused before the 409 (the API decides
  // who first, so this is the API's own check, not the database's).
  const stopped = record((await f.call('boss', '/dispatch-cards/' + back + '/cancel', { expected_version: 1, reason: '不用了' })).json);
  assert.equal(stopped.status, 'stopped');
  assert.equal((await f.call('asker', '/dispatch-cards/' + back + '/cancel',
    { expected_version: stopped.version, reason: '我不想做' })).code, 'FORBIDDEN');
});

void test('in the database the executor stops a card the asker gave themselves, and no other card of theirs (migration 154)', async () => {
  const f = await fixture(['asker', 'owner', 'boss']);
  const mine = await f.agent('asker');
  const own = await f.card('asker', 'asker', { byAgent: mine });
  await f.set('asker', own, sql`status = 'stopped'`);
  assert.equal((await f.row(own)).status, 'stopped');
  const theirs = await f.agent('owner');
  const split = await f.card('asker', 'asker', { byAgent: theirs });
  await f.set('asker', split, sql`status = 'in_progress'`);
  await f.set('asker', split, sql`status = 'stopped'`);
  assert.equal((await f.row(split)).status, 'stopped');
  const moved = await f.card('asker', 'owner');
  await f.transfer('asker', 'owner', 'asker', moved);
  await f.set('asker', moved, sql`status = 'stopped'`);
  assert.equal((await f.row(moved)).status, 'stopped');
  // Not a self card: a person other than the asker dispatched it to the asker. Still 42501, as 02h.
  const back = await dispatchedBack(f, 'asker', 'boss');
  await refused(f.set('asker', back, sql`status = 'stopped'`), '42501');
  assert.equal((await f.row(back)).status, 'pending');
  await f.set('boss', back, sql`status = 'stopped'`);
  assert.equal((await f.row(back)).status, 'stopped');
});

void test("in the database an Agent's event is written only by its owner, or for a rule approval of this transaction (migration 143)", async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'keeper', 'lead']);
  const boss = await f.agent('owner');
  const spare = await f.agent('owner');
  const near = await f.agent('owner');
  await unit(f, 'lead', [boss, near]);
  const event = (tx: Tx, id: string, type: string, actor: string) => sql`insert into dispatch_card_events (id, tenant_id,
      card_id, type, actor_kind, actor_id)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, ${type}, 'agent', ${actor})`.execute(tx);
  const write = (who: string, id: string, type: string, actor: string) => f.as(who, (tx) => event(tx, id, type, actor));
  const events = async (id: string) => (await sql<{ type: string; actor_id: string }>`select type, actor_id
    from dispatch_card_events where tenant_id = ${f.tenantId} and card_id = ${id} order by occurred_at`.execute(admin)).rows
    .map((row) => [row.type, row.actor_id]);
  // (1) The asker and the executor are parties of a card someone else's Agent dispatched: never in that Agent's name.
  const id = await f.card('asker', 'doer', { byAgent: boss });
  await refused(write('asker', id, 'accepted', boss), '42501');
  await refused(write('doer', id, 'accepted', boss), '42501');
  // The owner's own Agent that never touched the card, then the one that dispatched it.
  await refused(write('owner', id, 'accepted', spare), '42501');
  await write('owner', id, 'accepted', boss);
  assert.deepEqual(await events(id), [['accepted', boss]]);
  // An Agent executor: its owner writes for it, the asker never.
  const bot = await f.agent('keeper');
  const forBot = await f.card('asker', '', { toAgent: bot });
  await refused(write('asker', forBot, 'accepted', bot), '42501');
  await write('keeper', forBot, 'accepted', bot);
  assert.deepEqual(await events(forBot), [['accepted', bot]]);
  // (2) transfer_approved for the dispatching Agent, by the asker who does not own it: only next to a rule approval of
  // this card in the same transaction.
  const ask = async (cardId: string) => {
    await f.set('doer', cardId, sql`status = 'transfer_pending'`);
    const request = 'dtr_' + randomUUID().slice(0, 12);
    await f.as('doer', (tx) => sql`insert into dispatch_transfer_requests (id, tenant_id, card_id, from_kind, from_id, to_kind,
        to_id, reason)
      values (${request}, ${f.tenantId}, ${cardId}, 'user', ${f.ids.doer}, 'agent', ${near}, '交給 Agent')`.execute(tx));
    return request;
  };
  const decide = async (tx: Tx, by: 'agent_rule' | 'user', request: string, cardId: string) => {
    await sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = ${by} where id = ${request}`.execute(tx);
    await sql`update dispatch_cards set status = 'pending', assignee_kind = 'agent', assignee_id = ${near}, transfer_count = 1
      where id = ${cardId}`.execute(tx);
  };
  // No approval at all.
  await refused(write('asker', id, 'transfer_approved', boss), '42501');
  // The asker approved as a person in the same transaction: not the rules'.
  const byPerson = await f.card('asker', 'doer', { byAgent: boss });
  const personal = await ask(byPerson);
  await refused(f.as('asker', async (tx) => {
    await decide(tx, 'user', personal, byPerson);
    await event(tx, byPerson, 'transfer_approved', boss);
  }), '42501');
  assert.equal((await f.row(byPerson)).status, 'transfer_pending', 'the whole transaction rolled back');
  // The rules approved, but in an earlier transaction.
  const earlier = await f.card('asker', 'doer', { byAgent: boss });
  const older = await ask(earlier);
  await f.as('asker', (tx) => decide(tx, 'agent_rule', older, earlier));
  await refused(write('asker', earlier, 'transfer_approved', boss), '42501');
  // The rules approved in this transaction: another type, or another Agent, is still refused.
  const same = await f.card('asker', 'doer', { byAgent: boss });
  const now = await ask(same);
  await refused(f.as('asker', async (tx) => {
    await decide(tx, 'agent_rule', now, same);
    await event(tx, same, 'accepted', boss);
  }), '42501');
  await refused(f.as('asker', async (tx) => {
    await decide(tx, 'agent_rule', now, same);
    await event(tx, same, 'transfer_approved', near);
  }), '42501');
  // A rule approval of another card of the same Agent, in this transaction, is not one for this card.
  const elsewhere = await f.card('asker', 'doer', { byAgent: boss });
  const otherRequest = await ask(elsewhere);
  await refused(f.as('asker', async (tx) => {
    await decide(tx, 'agent_rule', otherRequest, elsewhere);
    await event(tx, same, 'transfer_approved', boss);
  }), '42501');
  const turnedDown = await f.card('asker', 'doer', { byAgent: boss });
  const turnedDownRequest = await ask(turnedDown);
  await refused(f.as('asker', async (tx) => {
    await sql`update dispatch_transfer_requests set status = 'rejected', decided_by_kind = 'agent_rule'
      where id = ${turnedDownRequest}`.execute(tx);
    await event(tx, turnedDown, 'transfer_approved', boss);
  }), '42501');
  // The rules approved in this transaction, for the dispatching Agent: written.
  await f.as('asker', async (tx) => {
    await decide(tx, 'agent_rule', now, same);
    await event(tx, same, 'transfer_approved', boss);
  });
  assert.deepEqual([(await f.row(same)).assignee_id, await events(same)], [near, [['transfer_approved', boss]]]);
  const inSavepoint = async (release: boolean) => {
    const card = await f.card('asker', 'doer', { byAgent: boss });
    const request = await ask(card);
    await f.as('asker', async (tx) => {
      await sql`savepoint dispatch_event`.execute(tx);
      await decide(tx, 'agent_rule', request, card);
      if (release) await sql`release savepoint dispatch_event`.execute(tx);
      await event(tx, card, 'transfer_approved', boss);
    });
    assert.deepEqual(await events(card), [['transfer_approved', boss]], release ? 'released' : 'inside the savepoint');
  };
  await inSavepoint(false);
  await inSavepoint(true);
  // An approval in a savepoint rolled back is no approval.
  const undone = await f.card('asker', 'doer', { byAgent: boss });
  const undoneRequest = await ask(undone);
  await refused(f.as('asker', async (tx) => {
    await sql`savepoint dispatch_event`.execute(tx);
    await decide(tx, 'agent_rule', undoneRequest, undone);
    await sql`rollback to savepoint dispatch_event`.execute(tx);
    await event(tx, undone, 'transfer_approved', boss);
  }), '42501');
  // The rules approved in another transaction that began and committed after this one (its xid above ours): not ours.
  const late = await f.card('asker', 'doer', { byAgent: boss });
  const lateRequest = await ask(late);
  await refused(f.as('asker', async (tx) => {
    await sql`select pg_current_xact_id()`.execute(tx);
    await f.as('asker', (other) => decide(other, 'agent_rule', lateRequest, late));
    await event(tx, late, 'transfer_approved', boss);
  }), '42501');
  assert.deepEqual([(await f.row(late)).status, await events(late)], ['pending', []], 'the other transaction committed alone');
  /** A card someone else's Agent (boss) dispatched, submitted by the doer: boss reviews it (104). */
  const toReview = async () => {
    const card = await f.card('asker', 'doer', { byAgent: boss });
    await f.set('doer', card, sql`status = 'in_progress'`);
    await f.as('doer', async (tx) => {
      await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
        values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${card}, 'submitted', 'user', ${f.ids.doer}, '整理好了')`
        .execute(tx);
      await sql`update dispatch_cards set status = 'submitted' where id = ${card}`.execute(tx);
    });
    return card;
  };
  const review = await toReview();
  await refused(write('doer', review, 'reviewed', boss), '42501');
  await refused(write('doer', review, 'redo', boss), '42501');
  await refused(write('asker', review, 'accepted', boss), '42501');
  // Nor in the name of an Agent that does not review it.
  await refused(write('asker', review, 'redo', spare), '42501');
  await refused(write('asker', review, 'reviewed', boss), '42501');
  await refused(write('asker', review, 'review_asked_origin', boss), '42501');
  assert.equal((await f.row(review)).status, 'submitted');
  await refused(f.as('asker', async (tx) => {
    await sql`update dispatch_cards set status = 'done' where id = ${review}`.execute(tx);
    await event(tx, review, 'reviewed', spare);
  }), '42501');
  assert.equal((await f.row(review)).status, 'submitted', 'the whole transaction rolled back');
  // The route's order: the card moves, then its event. Accepted for the Agent, then reviewed in its name.
  await f.as('asker', async (tx) => {
    await sql`update dispatch_cards set status = 'done' where id = ${review}`.execute(tx);
    await event(tx, review, 'reviewed', boss);
  });
  assert.equal((await f.row(review)).status, 'done');
  assert.deepEqual((await events(review)).slice(1), [['reviewed', boss]]);
  // Accepted in an earlier transaction: no second review in its name.
  await refused(write('asker', review, 'reviewed', boss), '42501');
  // The Agent hands the review to the asker, then its ask is written; and sending back: the redo first (104 looks for it).
  const handed = await toReview();
  const sendBack = await toReview();
  await refused(f.as('asker', async (tx) => {
    await sql`update dispatch_cards set reviewer_kind = 'user', reviewer_id = ${f.ids.asker} where id = ${handed}`.execute(tx);
    await event(tx, handed, 'review_asked_origin', spare);
  }), '42501');
  await f.as('asker', async (tx) => {
    await sql`update dispatch_cards set reviewer_kind = 'user', reviewer_id = ${f.ids.asker} where id = ${handed}`.execute(tx);
    await event(tx, handed, 'review_asked_origin', boss);
  });
  assert.deepEqual((await events(handed)).slice(1), [['review_asked_origin', boss]]);
  // Asked in an earlier transaction: no second ask in its name; and the Agent no longer reviews, so no redo either.
  await refused(write('asker', handed, 'review_asked_origin', boss), '42501');
  await refused(write('asker', handed, 'redo', boss), '42501');
  await f.as('asker', async (tx) => {
    await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
      values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${sendBack}, 'redo', 'agent', ${boss}, '再補一點')`.execute(tx);
    await sql`update dispatch_cards set status = 'in_progress' where id = ${sendBack}`.execute(tx);
  });
  assert.deepEqual([(await f.row(sendBack)).status, (await events(sendBack)).slice(1)], ['in_progress', [['redo', boss]]]);
});

void test("the asker writes a dispatching Agent's own events only during the running task that dispatched the card (migration 143)", async () => {
  const f = await fixture(['asker', 'owner', 'doer']);
  const boss = await f.agent('owner');
  const spare = await f.agent('owner');
  const write = (who: string, id: string, type: string, actor: string) => f.as(who, (tx) => sql`insert into
      dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, ${type}, 'agent', ${actor})`.execute(tx));
  const types = async (id: string) => (await sql<{ type: string }>`select type from dispatch_card_events
    where tenant_id = ${f.tenantId} and card_id = ${id} order by occurred_at`.execute(admin)).rows.map((row) => row.type);
  const work = await f.task(boss, 'asker');
  const id = await f.card('asker', 'doer', { byAgent: boss, parentTask: work });
  for (const type of ['created', 'needs_confirm', 'redispatched']) await write('asker', id, type, boss);
  assert.deepEqual(await types(id), ['created', 'needs_confirm', 'redispatched']);
  // Only those: the executor's events, and the reviews (their own case), are not the Bridge's dispatching.
  for (const type of ['accepted', 'returned', 'submitted', 'transfer_requested', 'self_completed', 'reviewed']) {
    await refused(write('asker', id, type, boss), '42501');
  }
  // Only the asker of the task and the card, and only in the name of the Agent of that task that dispatched it.
  await refused(write('doer', id, 'redispatched', boss), '42501');
  await refused(write('asker', id, 'redispatched', spare), '42501');
  const other = await f.agent('owner');
  const borrowed = await f.card('asker', 'doer', { byAgent: other });
  await sql`update dispatch_cards set parent_task_id = ${work} where tenant_id = ${f.tenantId} and id = ${borrowed}`
    .execute(admin);
  await refused(write('asker', borrowed, 'redispatched', boss), '42501');
  // Nor on a card someone else asked for that hangs under the same task, also not as its executor: the task's asker has to
  // be the card's asker. (The task side of that rule is also kept by RLS: only a task's asker reads it, migration 010.)
  const theirs = await f.card('doer', 'asker', { byAgent: boss });
  await sql`update dispatch_cards set parent_task_id = ${work} where tenant_id = ${f.tenantId} and id = ${theirs}`
    .execute(admin);
  await refused(write('asker', theirs, 'redispatched', boss), '42501');
  const b = await fixture(['asker', 'owner', 'doer']);
  const foreign = await b.agent('owner');
  await refused(write('asker', id, 'redispatched', foreign), '42501');
  const foreignCard = await b.card('asker', 'doer', { byAgent: foreign, parentTask: await b.task(foreign, 'asker') });
  await refused(f.as('asker', (tx) => sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${b.tenantId}, ${foreignCard}, 'redispatched', 'agent', ${foreign})`
    .execute(tx)), '42501');
  // Only for a card that task dispatched: the Agent running another task for the asker is not enough.
  const loose = await f.card('asker', 'doer', { byAgent: boss, parentTask: await f.task(boss, 'asker') });
  await sql`update dispatch_cards set parent_task_id = null where tenant_id = ${f.tenantId} and id = ${loose}`.execute(admin);
  await refused(write('asker', loose, 'redispatched', boss), '42501');
  // Once that task ends, nothing more in the Agent's name.
  await sql`update agent_tasks set status = 'succeeded' where tenant_id = ${f.tenantId} and id = ${work}`.execute(admin);
  await refused(write('asker', id, 'redispatched', boss), '42501');
  assert.deepEqual(await types(id), ['created', 'needs_confirm', 'redispatched']);
});

void test("the rules still approve a transfer through the API when someone else's Agent dispatched the card", async () => {
  const f = await fixture(['asker', 'owner', 'doer', 'lead']);
  // The dispatching Agent is the owner's, splitting the asker's work inside a task the asker asked; the target is the asker's.
  const boss = await teamAgent(f, 'owner');
  const near = await teamAgent(f, 'asker');
  await unit(f, 'lead', [boss, near]);
  const id = await f.card('asker', 'doer', { byAgent: boss });
  const moved = await f.call('doer', '/dispatch-cards/' + id + '/transfer-requests',
    { expected_version: 1, to: { kind: 'agent', id: near }, reason: '交給 Agent' });
  assert.equal(moved.status, 201);
  assert.deepEqual([record(moved.json).status, record(moved.json).assignee.id], ['pending', near]);
  const detail = dispatchCardDetail.parse((await f.call('asker', '/dispatch-cards/' + id)).json);
  assert.deepEqual(detail.transfers.map((transfer) => [transfer.status, transfer.decided_by_kind]), [['approved', 'agent_rule']]);
  assert.deepEqual(detail.events.map((event) => [event.type, event.actor.kind, 'id' in event.actor ? event.actor.id : null]),
    [['transfer_requested', 'user', f.ids.doer], ['transfer_approved', 'agent', boss]]);
});

void test('only the asker learns that a card holds results from their local files, and how many', async () => {
  const f = await fixture(['asker', 'lead', 'doer']);
  const id = await f.card('asker', 'doer');
  const plain = await f.card('asker', 'doer');
  // A colleague dispatched it for the asker; two results came from runs on the asker's local files or notes.
  await sql`update dispatch_cards set dispatcher_id = ${f.ids.lead} where tenant_id = ${f.tenantId} and id in (${id}, ${plain})`
    .execute(admin);
  const event = (type: string, marks: ReturnType<typeof sql>) => sql`insert into dispatch_card_events (id, tenant_id, card_id, type,
      actor_kind, actor_id, from_local, from_local_notes)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, ${type}, 'user', ${f.ids.doer}, ${marks})`.execute(admin);
  await event('accepted', sql`false, false`);
  await event('submitted', sql`true, false`);
  await event('submitted', sql`false, true`);

  const asker = dispatchCardDetail.parse((await f.call('asker', '/dispatch-cards/' + id)).json);
  assert.deepEqual([asker.has_local_content, asker.local_content_count], [true, 2]);
  const none = dispatchCardDetail.parse((await f.call('asker', '/dispatch-cards/' + plain)).json);
  assert.deepEqual([none.has_local_content, none.local_content_count], [false, 0]);
  // The dispatcher and the executor read the same card without either field, on the card and in their lists.
  for (const [who, box] of [['lead', 'sent'], ['doer', 'mine']] as const) {
    const detail = await f.call(who, '/dispatch-cards/' + id);
    assert.equal(detail.status, 200);
    assert.equal(dispatchCardDetail.parse(detail.json).id, id);
    assert.equal('has_local_content' in (detail.json as object), false, who);
    assert.equal('local_content_count' in (detail.json as object), false, who);
    const listed = (await f.call(who, '/dispatch-cards?box=' + box)).json as { items: object[] };
    const row = listed.items.find((item) => 'id' in item && item.id === id);
    assert.ok(row, who);
    assert.equal('has_local_content' in row, false, who);
    assert.equal('local_content_count' in row, false, who);
  }
});

void test("the asker's local content goes back to a colleague who dispatched the card only after the asker says yes", async () => {
  const f = await fixture(['asker', 'lead', 'doer']);
  const mine = await f.agent('asker', 'personal');
  const mark = (id: string, marks: ReturnType<typeof sql>) => sql`insert into dispatch_card_events (id, tenant_id, card_id, type,
      actor_kind, actor_id, from_local, from_local_notes)
    values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${id}, 'accepted', 'user', ${f.ids.doer}, ${marks})`.execute(admin);
  const card = async (by: { byAgent?: string; lead?: boolean } = {}) => {
    const id = await f.card('asker', 'doer', { ...(by.byAgent && { byAgent: by.byAgent }), level: 'confidential', itemLevel: 'confidential' });
    if (by.lead) await sql`update dispatch_cards set dispatcher_id = ${f.ids.lead} where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
    return id;
  };
  const local = await card({ lead: true });
  const notes = await card({ lead: true });
  const plain = await card({ lead: true });
  const own = await card();
  const agents = await card({ byAgent: mine });
  for (const id of [local, own, agents]) await mark(id, sql`true, false`);
  await mark(notes, sql`false, true`);
  await demote(f, 'doer', 'outer');
  const reclaim = async (who: string, id: string, more: object = {}) => {
    const answer = await f.call(who, '/dispatch-cards/' + id + '/reclaim', { expected_version: (await f.row(id)).version, ...more });
    return [answer.status, answer.code, (await f.row(id)).status];
  };

  for (const id of [local, notes]) {
    // The colleague who dispatched it cannot take it back, whatever they send.
    assert.deepEqual(await reclaim('lead', id), [403, 'FORBIDDEN', 'pending']);
    assert.deepEqual(await reclaim('lead', id, { share_local_content: true }), [403, 'FORBIDDEN', 'pending']);
    // The asker is asked first: nothing changes, on the card or in its history.
    const before = (await view(f, 'asker', id)).events.length;
    assert.deepEqual(await reclaim('asker', id), [409, 'LOCAL_CONTENT_CONFIRM', 'pending']);
    assert.deepEqual(await reclaim('asker', id, { share_local_content: false }), [400, 'BAD_REQUEST', 'pending']);
    assert.equal((await view(f, 'asker', id)).events.length, before);
    assert.deepEqual(await reclaim('asker', id, { share_local_content: true }), [200, undefined, 'returned']);
  }
  // No local content, or no one else who gets it back: no question.
  for (const id of [plain, own, agents]) assert.deepEqual(await reclaim('asker', id), [200, undefined, 'returned']);
});

void test("the asker's local content goes back to a team Agent that dispatched the card only after the asker says yes", async () => {
  const f = await fixture(['asker', 'lead', 'doer']);
  // A colleague's team Agent, and one the asker owns: others use a team Agent too, so neither is the asker's alone.
  const pairs = [];
  for (const owner of ['lead', 'asker']) {
    const byAgent = await f.agent(owner);
    const card = () => f.card('asker', 'doer', { byAgent, level: 'confidential', itemLevel: 'confidential' });
    pairs.push({ owner, local: await card(), plain: await card() });
  }
  for (const { local } of pairs) {
    await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, from_local, from_local_notes)
      values (${'dce_' + randomUUID().slice(0, 12)}, ${f.tenantId}, ${local}, 'accepted', 'user', ${f.ids.doer}, true, false)`
      .execute(admin);
  }
  await demote(f, 'doer', 'outer');
  const reclaim = async (id: string, more: object = {}) => {
    const answer = await f.call('asker', '/dispatch-cards/' + id + '/reclaim', { expected_version: (await f.row(id)).version, ...more });
    return [answer.status, answer.code, (await f.row(id)).status];
  };
  for (const { owner, local, plain } of pairs) {
    const before = await f.row(local);
    const events = (await view(f, 'asker', local)).events.length;
    assert.deepEqual(await reclaim(local), [409, 'LOCAL_CONTENT_CONFIRM', 'pending'], owner);
    assert.deepEqual(await f.row(local), before, owner);
    assert.equal((await view(f, 'asker', local)).events.length, events, owner);
    assert.deepEqual(await reclaim(local, { share_local_content: true }), [200, undefined, 'returned'], owner);
    // Without local content there is nothing to ask.
    assert.deepEqual(await reclaim(plain), [200, undefined, 'returned'], owner);
  }
});
