import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { sql } from 'kysely';
import { z } from 'zod';
import { audit } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { workItemRecord } from '@brain-ripple/contracts/work-graph';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz, unavailableAuthz } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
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
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined });
const tenantOf = new Map<string, string>();
const resolve = (request: Request) => {
  const userId = request.headers.get('cookie') ?? '';
  const tenantId = tenantOf.get(userId);
  return Promise.resolve(tenantId ? { tenantId, userId } : null);
};
const app = createApp(db, resolve, audit, { authzSync: sync, orchestrator });
// The permission service is down: every read_<level> and use check throws AuthzUnavailable.
const down = createApp(db, resolve, audit, { authzSync: new TestAuthzSync(db, unavailableAuthz, () => undefined,
  { retry: { off: 'the service is down on purpose: every check must fail closed, nothing to retry' } }) });
let server: Server;
let downServer: Server;
let base = '';
let downBase = '';

const listen = (fetcher: typeof app) => new Promise<Server>((done) => {
  const started = serve({ fetch: fetcher.fetch, hostname: '127.0.0.1', port: 0 }, () => { done(started as Server); });
});
before(async () => {
  server = await listen(app);
  downServer = await listen(down);
  base = '127.0.0.1:' + String((server.address() as AddressInfo).port);
  downBase = '127.0.0.1:' + String((downServer.address() as AddressInfo).port);
});
after(async () => {
  await new Promise((done) => { server.close(done); });
  await new Promise((done) => { downServer.close(done); });
  await db.destroy();
  await admin.destroy();
});

const people = { alice: 'core', bob: 'inner', carol: 'inner', erin: 'outer', gus: 'guest' } as const satisfies Record<string, Tier>;
type Person = keyof typeof people;

/** A workspace of the five fake people above; alice is the first core member (the admin) and owns an item unless named. */
async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p133_' + suffix;
  const ids = Object.fromEntries(Object.keys(people).map((name) => [name, 'usr_s6p133_' + name + '_' + suffix])) as Record<Person, string>;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-133 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-133 fixture', ${tenantId}, now())`.execute(tx);
    let order = 0;
    for (const [name, tier] of Object.entries(people)) {
      order += 1;
      const id = ids[name as Person];
      tenantOf.set(id, tenantId);
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - make_interval(days => ${100 - order})
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  async function call(who: Person, path: string, body?: object, method = body ? 'POST' : 'GET', host = base) {
    const response = await fetch('http://' + host + '/api' + path, {
      method, headers: { cookie: ids[who], ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
  }
  /** A work item `owner` owns, at `level` (set by the admin connection: the app may not change data_level). */
  async function item(level: DataLevel = 'confidential', owner: Person = 'alice') {
    const created = await call('alice', '/work-items', { title: '機密標題-' + suffix, description: '', owner_id: ids[owner] });
    assert.equal(created.status, 201, created.text);
    const id = workItemRecord.parse(created.json).id;
    await sql`update work_items set data_level = ${level} where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
    return id;
  }
  const row = async (id: string) => (await sql<{
    status: string; claimed_by_user_id: string | null; claimed_agent_id: string | null; claimed_at: Date | null;
    claim_source: string | null; title: string; owner_id: string; data_level: string;
  }>`select status, claimed_by_user_id, claimed_agent_id, claimed_at, claim_source, title, owner_id, data_level
    from work_items where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  const audits = async (action: string) => (await sql<{ metadata: Record<string, unknown> | null; object_id: string | null; actor_id: string }>`
    select metadata, object_id, actor_id from audit_records where tenant_id = ${tenantId} and action = ${action} order by seq`.execute(admin)).rows;
  const claim = (who: Person, id: string, body: object = {}, host = base) => call(who, '/work-items/' + id + '/claim', body, 'POST', host);
  const release = (who: Person, id: string, host = base) => call(who, '/work-items/' + id + '/release', {}, 'POST', host);
  const listIds = async (who: Person, query = '') => {
    const listed = await call(who, '/work-items' + query);
    assert.equal(listed.status, 200, listed.text);
    return z.object({ items: workItemRecord.array() }).parse(listed.json).items.map((entry) => entry.id);
  };
  const channel = async (who: Person) => {
    const created = await call(who, '/channels', { name: '頻道-' + randomUUID().slice(0, 8), visibility: 'private', member_ids: [] });
    assert.equal(created.status, 201, created.text);
    return channelRecord.parse(created.json).id;
  };
  /** A company agent alice creates at 外圈 (holds internal and public; no promotion request). */
  const teamAgent = async (extra: object = {}) => {
    const created = await call('alice', '/agents', {
      kind: 'team', name: '公司助理-' + randomUUID().slice(0, 8), system_prompt: '你是測試 Agent。', runtime: 'bridge',
      model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '測試用', skills: [], examples: [] }, home_channel_id: await channel('alice'), position: 'outer', ...extra,
    });
    assert.equal(created.status, 201, created.text);
    return agentDetail.parse(created.json).id;
  };
  const personalAgent = async (who: Person) => {
    const created = await call(who, '/agents', {
      kind: 'personal', name: '個人助理-' + randomUUID().slice(0, 8), system_prompt: '你是測試 Agent。', runtime: 'bridge',
      model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '測試用', skills: [], examples: [] },
    });
    assert.equal(created.status, 201, created.text);
    return agentDetail.parse(created.json).id;
  };
  return { tenantId, ids, suffix, call, item, row, audits, claim, release, listIds, teamAgent, personalAgent };
}

const errorCode = (json: unknown) => (json as { error?: { code?: string } } | null)?.error?.code;
const dbNow = async () => (await sql<{ now: Date }>`select clock_timestamp() as now`.execute(admin)).rows[0].now;

void test('(1) claim stamps the claimer and the server time; the client cannot name either', async () => {
  const f = await fixture();
  const id = await f.item();
  assert.equal((await f.claim('bob', id, { claimed_by_user_id: f.ids.carol })).status, 400);
  assert.equal((await f.claim('bob', id, { claimed_at: '2000-01-01T00:00:00Z' })).status, 400);
  const startedAt = await dbNow();
  const claimed = await f.claim('bob', id);
  assert.equal(claimed.status, 200, claimed.text);
  const record = workItemRecord.parse(claimed.json);
  assert.equal(record.status, 'in_progress');
  assert.equal(record.claimed_by_user_id, f.ids.bob);
  assert.equal(record.claimed_agent_id, null);
  assert.equal(record.claim_source, 'self');
  const stored = await f.row(id);
  assert.ok(stored.claimed_at && stored.claimed_at >= startedAt && stored.claimed_at <= await dbNow());
  assert.equal(stored.claimed_by_user_id, f.ids.bob);
  // Claiming again: 409, naming why.
  const again = await f.claim('bob', id);
  assert.equal(again.status, 409);
  assert.match(again.text, /你已經領取/);
  const taken = await f.claim('carol', id);
  assert.equal(taken.status, 409);
  assert.match(taken.text, /已被別人領走/);
});

void test('(2) two people claiming at once: one 200, one 409, one claimer stored', async () => {
  const f = await fixture();
  for (let round = 0; round < 3; round += 1) {
    const id = await f.item();
    const results = await Promise.all([f.claim('bob', id), f.claim('carol', id)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const winner = results[0].status === 200 ? f.ids.bob : f.ids.carol;
    assert.equal((await f.row(id)).claimed_by_user_id, winner);
    assert.equal((await f.audits('work_item.claimed')).filter((entry) => entry.object_id === id).length, 1);
  }
});

void test('(3) the app role cannot claim around the API: the trigger stamps who and when, and refuses a re-claim', async () => {
  const f = await fixture();
  const bob = { tenantId: f.tenantId, userId: f.ids.bob };
  const open = await f.item();
  // A direct UPDATE naming someone else and an old time: the trigger writes the session's person and the server clock.
  await withSession(db, bob, (tx) => sql`update work_items set status = 'in_progress', claimed_by_user_id = ${f.ids.carol},
    claimed_at = '2000-01-01', claim_source = 'self' where id = ${open}`.execute(tx));
  const stamped = await f.row(open);
  assert.equal(stamped.claimed_by_user_id, f.ids.bob);
  assert.ok(stamped.claimed_at && stamped.claimed_at.getUTCFullYear() > 2001);
  // Claimed: any change to the claim columns (take over, re-date, swap the Agent) is refused.
  for (const change of [sql`claimed_by_user_id = ${f.ids.carol}`, sql`claimed_at = now()`, sql`claim_source = null`]) {
    await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.carol },
      (tx) => sql`update work_items set ${change} where id = ${open}`.execute(tx)), { code: '23514' });
  }
  // Releasing directly: only the claimer or the owner.
  await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.carol }, (tx) => sql`update work_items
    set status = 'open', claimed_by_user_id = null, claimed_at = null, claim_source = null where id = ${open}`.execute(tx)),
  { code: '23514' });
  // An insert born claimed is refused.
  await assert.rejects(withSession(db, bob, (tx) => sql`insert into work_items (id, tenant_id, title, description, owner_id,
    created_by, claimed_by_user_id, claimed_at, claim_source)
    values (${'wi_' + randomUUID()}, ${f.tenantId}, 'x', '', ${f.ids.alice}, ${f.ids.bob}, ${f.ids.bob}, now(), 'self')`.execute(tx)),
  { code: '23514' });
  assert.equal((await f.row(open)).claimed_by_user_id, f.ids.bob);
});

void test('(4) release: the claimer or the owner; anyone else 403; the item is open again and the claim is cleared', async () => {
  const f = await fixture();
  const agent = await f.teamAgent();
  const id = await f.item('internal');
  assert.equal((await f.release('bob', id)).status, 409, 'nothing to release');
  assert.equal((await f.claim('bob', id, { agent_id: agent })).status, 200);
  const third = await f.release('carol', id);
  assert.equal(third.status, 403);
  assert.match(third.text, /只有領取的人或負責人/);
  assert.equal((await f.row(id)).claimed_by_user_id, f.ids.bob);
  assert.equal((await f.call('bob', '/work-items/' + id + '/release', { reason: 'x' })).status, 400);
  const released = await f.release('bob', id);
  assert.equal(released.status, 200, released.text);
  assert.deepEqual(await f.row(id).then(({ status, claimed_by_user_id, claimed_agent_id, claimed_at, claim_source }) =>
    ({ status, claimed_by_user_id, claimed_agent_id, claimed_at, claim_source })),
  { status: 'open', claimed_by_user_id: null, claimed_agent_id: null, claimed_at: null, claim_source: null });
  // The owner releases someone else's claim.
  assert.equal((await f.claim('carol', id)).status, 200);
  assert.equal((await f.release('alice', id)).status, 200);
  assert.equal((await f.row(id)).status, 'open');
});

void test('(5) above my level: 404 on read and claim, and missing from the list and ?claimable=1', async () => {
  const f = await fixture();
  const secret = await f.item('confidential', 'erin');
  const shown = await withSession(db, { tenantId: f.tenantId, userId: f.ids.erin }, (tx) =>
    sql`select 1 from work_items where id = ${secret}`.execute(tx));
  assert.equal(shown.rows.length, 1);
  const internal = await f.item('internal');
  const taken = await f.item('internal');
  assert.equal((await f.claim('bob', taken)).status, 200);
  assert.equal((await f.call('erin', '/work-items/' + secret)).status, 404);
  assert.equal((await f.claim('erin', secret)).status, 404);
  assert.equal((await f.release('erin', secret)).status, 404);
  assert.equal((await f.call('erin', '/work-items/' + secret + '/status', { status: 'in_progress' }, 'PATCH')).status, 404);
  assert.equal((await f.row(secret)).status, 'open');
  assert.deepEqual((await f.listIds('erin')).sort(), [internal, taken].sort());
  assert.deepEqual(await f.listIds('erin', '?claimable=1'), [], 'outer claims nothing, see (13)');
  assert.deepEqual(await f.listIds('gus'), []);
  // inner and up see the confidential one; claimable leaves out the claimed one.
  assert.deepEqual((await f.listIds('bob', '?claimable=1')).sort(), [secret, internal].sort());
  assert.equal((await f.call('erin', '/goals?claimable=1')).status, 400);
  assert.equal((await f.call('erin', '/work-items?claimable=yes')).status, 400);
});

void test('(6) the Agent: unusable, ask only, below the item\'s level, or someone else\'s personal Agent are refused', async () => {
  const f = await fixture();
  const agent = await f.teamAgent();
  const confidential = await f.item('confidential');
  const internal = await f.item('internal');
  const publicItem = await f.item('public');
  // Below the item's level: a 外圈 company Agent cannot hold confidential work, even for core.
  const over = await f.claim('alice', confidential, { agent_id: agent });
  assert.equal(over.status, 403, over.text);
  assert.match(over.text, /職位不能處理/);
  // Someone else's personal Agent.
  const carols = await f.personalAgent('carol');
  assert.ok([403, 404].includes((await f.claim('bob', internal, { agent_id: carols })).status));
  // Excluded: not usable.
  assert.equal((await f.call('alice', '/agents/' + agent, { excluded: [{ subject: 'user', user_id: f.ids.bob }] }, 'PATCH')).status, 200);
  const excluded = await f.claim('bob', internal, { agent_id: agent });
  assert.equal(excluded.status, 403);
  assert.match(excluded.text, /不能使用這個 Agent/);
  // Ask only: a guest with 「更外圈可提問」.
  assert.equal((await f.call('alice', '/agents/' + agent, { guest_ask: true }, 'PATCH')).status, 200);
  const askOnly = await f.claim('gus', publicItem, { agent_id: agent });
  assert.equal(askOnly.status, 403, askOnly.text);
  assert.match(askOnly.text, /只能提問/);
  for (const id of [confidential, internal, publicItem]) assert.equal((await f.row(id)).status, 'open');
  assert.deepEqual(await f.audits('work_item.claimed'), []);
  // Allowed: my own personal Agent, and a company Agent that holds the level (recorded only, no task).
  const mine = await f.personalAgent('carol');
  assert.equal((await f.claim('carol', internal, { agent_id: mine })).status, 200);
  assert.equal((await f.row(internal)).claimed_agent_id, mine);
  const team = await f.claim('alice', publicItem, { agent_id: agent });
  assert.equal(team.status, 200, team.text);
  assert.equal(workItemRecord.parse(team.json).claimed_agent_id, agent);
  const tasks = await sql`select 1 from agent_tasks where tenant_id = ${f.tenantId}`.execute(admin);
  assert.deepEqual(tasks.rows, []);
});

void test('(7) permission service down: 503 and nothing changes', async () => {
  const f = await fixture();
  const id = await f.item('internal');
  const claimed = await f.item('internal');
  assert.equal((await f.claim('bob', claimed)).status, 200);
  const before = await f.row(claimed);
  const refused = await f.claim('bob', id, {}, downBase);
  assert.equal(refused.status, 503, refused.text);
  assert.equal((await f.release('bob', claimed, downBase)).status, 503);
  assert.equal((await f.call('bob', '/work-items', undefined, 'GET', downBase)).status, 503);
  assert.equal((await f.call('erin', '/work-items?claimable=1', undefined, 'GET', downBase)).status, 503, 'outer asks for claimable work');
  assert.equal((await f.call('bob', '/work-items/' + id, undefined, 'GET', downBase)).status, 503);
  assert.equal((await f.row(id)).status, 'open');
  assert.deepEqual(await f.row(claimed), before);
  assert.equal((await f.audits('work_item.released')).length, 0);
});

void test('(8) claim and release write an event and an audit record, without the title', async () => {
  const f = await fixture();
  const agent = await f.teamAgent();
  const id = await f.item('internal');
  assert.equal((await f.claim('bob', id, { agent_id: agent })).status, 200);
  assert.equal((await f.release('alice', id)).status, 200);
  const claimedAudit = await f.audits('work_item.claimed');
  const releasedAudit = await f.audits('work_item.released');
  assert.deepEqual(claimedAudit.map(({ metadata, object_id, actor_id }) => ({ metadata, object_id, actor_id })),
    [{ metadata: { from: 'open', to: 'in_progress', agent_id: agent }, object_id: id, actor_id: f.ids.bob }]);
  assert.deepEqual(releasedAudit.map(({ metadata, actor_id }) => ({ metadata, actor_id })),
    [{ metadata: { from: 'in_progress', to: 'open', agent_id: agent }, actor_id: f.ids.alice }]);
  const events = (await sql<{ payload: Record<string, unknown>; actor_id: string }>`select payload, actor_id from events
    where tenant_id = ${f.tenantId} and object_id = ${id} and type = 'status_changed' order by occurred_at`.execute(admin)).rows;
  assert.deepEqual(events.map((event) => event.payload), [
    { before: { status: 'open', claimed_by_user_id: null }, after: { status: 'in_progress', claimed_by_user_id: f.ids.bob }, claim: true },
    { before: { status: 'in_progress', claimed_by_user_id: f.ids.bob }, after: { status: 'open', claimed_by_user_id: null }, release: true },
  ]);
  const written = JSON.stringify([claimedAudit, releasedAudit, events]);
  assert.ok(!written.includes('機密標題'), 'no title in audit or events');
});

void test('(9) another workspace\'s id: 404 for claim, release and read', async () => {
  const f = await fixture();
  const other = await fixture();
  const id = await f.item('internal');
  assert.equal((await other.claim('alice', id)).status, 404);
  assert.equal((await f.claim('bob', id)).status, 200);
  assert.equal((await other.release('alice', id)).status, 404);
  assert.equal((await other.call('alice', '/work-items/' + id)).status, 404);
  assert.equal((await f.row(id)).claimed_by_user_id, f.ids.bob);
});

void test('(10) the app role may no longer UPDATE title, owner_id or data_level (083 narrowed the grant)', async () => {
  const f = await fixture();
  const id = await f.item('internal');
  const alice = { tenantId: f.tenantId, userId: f.ids.alice };
  for (const change of [sql`title = 'x'`, sql`owner_id = ${f.ids.bob}`, sql`data_level = 'public'`, sql`tenant_id = tenant_id`]) {
    await assert.rejects(withSession(db, alice, (tx) => sql`update work_items set ${change} where id = ${id}`.execute(tx)),
      { code: '42501' });
  }
  const stored = await f.row(id);
  assert.deepEqual([stored.title.startsWith('機密標題'), stored.owner_id, stored.data_level], [true, f.ids.alice, 'internal']);
});

void test('(11) the status route is unchanged on a claimed item: in_progress back to open is still 409', async () => {
  const f = await fixture();
  const id = await f.item('internal');
  assert.equal((await f.claim('bob', id)).status, 200);
  const back = await f.call('bob', '/work-items/' + id + '/status', { status: 'open' }, 'PATCH');
  assert.equal(back.status, 409);
  assert.equal(errorCode(back.json), 'CONFLICT');
  const waiting = await f.call('bob', '/work-items/' + id + '/status', { status: 'waiting' }, 'PATCH');
  assert.equal(waiting.status, 200, waiting.text);
  assert.equal(workItemRecord.parse(waiting.json).claimed_by_user_id, f.ids.bob);
  assert.equal((await f.release('bob', id)).status, 409);
});

void test('(12) outer and guest claim and release nothing, even what they read or own (403); inner still does', async () => {
  const f = await fixture();
  const refused = { error: { code: 'FORBIDDEN', message: `${defaultTierLabels.outer}和${defaultTierLabels.guest}不能改工作資料的狀態。`, retryable: false } };
  for (const [who, level] of [['erin', 'internal'], ['gus', 'public']] as const) {
    const id = await f.item(level, who);
    assert.equal((await f.call(who, '/work-items/' + id)).status, 200, who);
    const claimed = await f.claim(who, id);
    assert.equal(claimed.status, 403, claimed.text);
    assert.deepEqual(claimed.json, refused, who);
    assert.equal((await f.row(id)).status, 'open', who);
    // bob's claim works, and the owner below inner cannot undo it.
    assert.equal((await f.claim('bob', id)).status, 200, who);
    const released = await f.release(who, id);
    assert.equal(released.status, 403, released.text);
    assert.deepEqual(released.json, refused, who);
    assert.equal((await f.row(id)).claimed_by_user_id, f.ids.bob, who);
    assert.equal((await f.release('bob', id)).status, 200, who);
  }
  assert.equal((await f.audits('work_item.claimed')).length, 2);
  assert.equal((await f.audits('work_item.released')).length, 2);
});

void test('(13) ?claimable=1 is empty for outer and guest, even for open work they read or own; inner and core see it', async () => {
  const f = await fixture();
  const forOuter = await f.item('internal', 'erin');
  const forGuest = await f.item('public', 'gus');
  for (const [who, id] of [['erin', forOuter], ['gus', forGuest]] as const) {
    assert.ok((await f.listIds(who)).includes(id), who + ' reads it in the plain list');
    assert.deepEqual(await f.listIds(who, '?claimable=1'), [], who);
    assert.deepEqual(await f.listIds(who, '?claimable=1&status=open'), [], who + ' by status');
    assert.deepEqual(await f.listIds(who, '?claimable=1&owner_id=' + f.ids[who]), [], who + ' as its owner');
  }
  for (const who of ['alice', 'bob'] as const) {
    assert.deepEqual((await f.listIds(who, '?claimable=1')).sort(), [forOuter, forGuest].sort(), who);
  }
});

void test('(14) an outer or guest owner never releases someone else\'s claim: API 403, database 0 rows', async () => {
  const f = await fixture();
  const refused = { error: { code: 'FORBIDDEN', message: `${defaultTierLabels.outer}和${defaultTierLabels.guest}不能改工作資料的狀態。`, retryable: false } };
  for (const [who, level] of [['erin', 'internal'], ['gus', 'public']] as const) {
    const id = await f.item(level, who);
    assert.equal((await f.claim('bob', id)).status, 200, who);
    const released = await f.release(who, id);
    assert.deepEqual([released.status, released.json], [403, refused], who);
    // Past the API, as the app role: the row is the owner's to read, not to change.
    const direct = await withSession(db, { tenantId: f.tenantId, userId: f.ids[who] }, async (tx) => Number((await sql`update
      work_items set status = 'open', claimed_by_user_id = null, claimed_agent_id = null, claimed_at = null, claim_source = null
      where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx)).numAffectedRows));
    assert.equal(direct, 0, who + ' database');
    const kept = await f.row(id);
    assert.deepEqual([kept.status, kept.claimed_by_user_id], ['in_progress', f.ids.bob], who);
  }
  assert.deepEqual(await f.audits('work_item.released'), []);
  // Control: an inner owner releases it.
  const own = await f.item('internal', 'carol');
  assert.equal((await f.claim('bob', own)).status, 200);
  assert.equal((await f.release('carol', own)).status, 200);
});

void test('(15) outer and guest do not see their own work above their level, made or owned by them: read, list, status, claim and release', async () => {
  const f = await fixture();
  const setLevel = (id: string, level: DataLevel) =>
    sql`update work_items set data_level = ${level} where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  /** An item `who` makes for themselves (stored confidential), then moved to `level`. */
  const made = async (who: Person, level: DataLevel) => {
    const created = await f.call(who, '/work-items', { title: 'own-' + f.suffix, description: '', owner_id: f.ids[who] });
    assert.equal(created.status, 201, created.text);
    const id = workItemRecord.parse(created.json).id;
    await setLevel(id, level);
    return id;
  };
  // A guest's internal item is what a public channel's promotion makes; outer's ceiling is internal.
  const cases: [Person, string, DataLevel][] = [
    ['gus', await made('gus', 'internal'), 'public'], ['gus', await f.item('internal', 'gus'), 'public'],
    ['erin', await made('erin', 'confidential'), 'internal'], ['erin', await f.item('confidential', 'erin'), 'internal'],
  ];
  for (const [who, id, within] of cases) {
    const step = who + ' ' + (await f.row(id)).data_level;
    const shown = await withSession(db, { tenantId: f.tenantId, userId: f.ids[who] }, (tx) =>
      sql`select 1 from work_items where tenant_id = ${f.tenantId} and id = ${id}`.execute(tx));
    assert.equal(shown.rows.length, 1, step + ': the database shows the row to its maker or owner, the API does not');
    assert.equal((await f.call(who, '/work-items/' + id)).status, 404, step + ' read');
    assert.equal((await f.listIds(who)).includes(id), false, step + ' list');
    assert.equal((await f.listIds(who, '?owner_id=' + f.ids[who])).includes(id), false, step + ' list by owner');
    assert.equal((await f.call(who, '/work-items/' + id + '/status', { status: 'cancelled' }, 'PATCH')).status, 404, step + ' status');
    assert.equal((await f.claim(who, id)).status, 404, step + ' claim');
    assert.equal((await f.release(who, id)).status, 404, step + ' release');
    assert.equal((await f.row(id)).status, 'open', step);
    // Control: the same item at their level reads.
    await setLevel(id, within);
    assert.equal((await f.call(who, '/work-items/' + id)).status, 200, step + ' within');
    assert.equal((await f.listIds(who)).includes(id), true, step + ' within, list');
  }
  assert.deepEqual([await f.audits('work_item.claimed'), await f.audits('work_item.released')], [[], []]);
});

void test('(16) GET /api/me says who may claim work with the same answer as ?claimable=1: inner and core yes, outer and guest no', async () => {
  const f = await fixture();
  const id = await f.item('public', 'gus');
  for (const [who, tier] of Object.entries(people) as [Person, Tier][]) {
    const me = await f.call(who, '/me');
    assert.equal(me.status, 200, me.text);
    const claims = tier === 'core' || tier === 'inner';
    assert.equal((me.json as { permissions?: { claim_work?: boolean } }).permissions?.claim_work, claims, who);
    assert.equal((await f.listIds(who, '?claimable=1')).includes(id), claims, who + ' list');
  }
});
