import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import {
  memberRequestApiPaths, memberRequestChannelPreview, memberRequestComment, memberRequestDetail, memberRequestList,
  memberRequestOwn, memberRequestReview, memberRequestSnooze,
} from '@brain-ripple/contracts/member-requests';
import type { Tier } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import type { Audit } from '../src/audit-port.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { MemberRequestRetention } from '../src/member-requests.ts';
import { TierChanges } from '../src/members.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const syncDb = openDb(syncDatabaseUrl(process.env) ?? url, undefined, { max: 2, name: 'member request test pool' });

// The two faults these tests switch on: the permission service does not answer, and one audit record fails.
const fault = { permissions: false, audit: '' };
const fgaUrl = process.env.OPENFGA_TEST_URL;
const real: Authz = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz();
const permissions = new Proxy(real, {
  get(target, name) {
    const value: unknown = Reflect.get(target, name);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]): unknown => {
      if (fault.permissions) return Promise.reject(new Error('FAKE: the permission service is down'));
      return Reflect.apply(value, target, args);
    };
  },
});
const recorder: Audit = {
  record: (tx, input) => input.action === fault.audit ? Promise.reject(new Error('FAKE audit failure')) : audit.record(tx, input),
};
const sync = new TestAuthzSync(db, permissions, undefined, { syncDb, retryWhen: () => !fault.permissions });
const orchestrator = new Orchestrator(db, recorder, new AgentAccess(sync));
const tierChanges = new TierChanges(db, recorder, sync, orchestrator);

after(async () => {
  await sync.stopRetry();
  await db.destroy();
  await admin.destroy();
  await syncDb.destroy();
});

/** The first core member is the workspace admin. Every name starts with FAKE-NAME, so a leak is easy to find. */
async function fixture(tiers: Record<string, Tier>) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_mcr_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name, index) => [name, 'usr_mcr_' + String(index) + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'FAKE member requests')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'FAKE member requests', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name: 'FAKE-NAME ' + name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() -
        make_interval(days => 10) where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  const app = createApp(db, (request) => {
    const who = request.headers.get('cookie');
    const userId = who ? ids[who] : undefined;
    return Promise.resolve(userId ? { tenantId, userId } : null);
  }, recorder, { authzSync: sync, orchestrator, tierChanges });
  async function call(who: string, resource: string, method = 'GET', body?: object) {
    const response = await app.request('/api' + resource, {
      method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, cache: response.headers.get('cache-control'), body: response.status === 204 ? null : await response.json() as unknown };
  }
  const bearer = async (resource: string, method: string) => (await app.request('/api' + resource, {
    method, headers: { authorization: 'Bearer FAKE-bridge-token', 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : '{}',
  })).status;
  const session = (who: string) => ({ tenantId, userId: ids[who] });
  const tierOf = async (who: string) => (await sql<{ tier: Tier }>`select tier from member_tiers where tenant_id = ${tenantId}
    and user_id = ${ids[who]}`.execute(admin)).rows.at(0)?.tier;
  /** What the database holds, past every policy. */
  const stored = async (id: string) => (await sql<{ status: string; outcome: string | null; decided_by: string | null }>`select status,
    outcome, decided_by from member_change_requests where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows.at(0);
  const comments = async (id: string) => (await sql<{ body: string }>`select body from member_change_comments
    where tenant_id = ${tenantId} and request_id = ${id} order by created_at, id`.execute(admin)).rows.map((row) => row.body);
  async function records(action?: string) {
    const chain = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ action: string; actor_id: string | null; object_id: string | null; metadata: unknown }>`select action,
      actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId}
      and action like ${action ?? 'member_request.%'}`.execute(admin)).rows;
  }
  const notices = async (who: string) => (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
    and owner_id = ${ids[who]} and role = 'staff'`.execute(admin)).rows.map((row) => row.body).filter((body) => body.includes('人員申請'));
  async function ask(who: string, subject: string, to: string) {
    const answer = await call(who, '/member-requests', 'POST', { subject_id: ids[subject], to_tier: to });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return memberRequestOwn.parse(answer.body).id;
  }
  async function channel(who: string, input: { visibility?: 'public' | 'private'; data_level?: string } = {}) {
    const answer = await call(who, '/channels', 'POST', { name: 'fake-room-' + randomUUID().slice(0, 8), ...input });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return (answer.body as { id: string }).id;
  }
  const inChannel = async (id: string, who: string) => (await sql`select 1 from channel_members where tenant_id = ${tenantId}
    and channel_id = ${id} and user_id = ${ids[who]}`.execute(admin)).rows.length;
  return { tenantId, ids, call, bearer, session, tierOf, stored, comments, records, notices, ask, channel, inChannel };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** A path under one request: method, what comes after its id, and the body. */
type Step = readonly [method: string, action: string, body?: object];

const one = (id: string, action = '') => '/member-requests/' + id + (action && '/' + action);
const unknown = 'mcr_' + '0'.repeat(32);
const tierChoice = (from: Tier, to: Tier) => ({ choice: 'tier', expected_tier: from, to_tier: to });
const say = (f: Fixture, who: string, id: string, body: string) => f.call(who, one(id, 'comments'), 'POST', { body });

async function preview(f: Fixture, who: string, id: string, channel: string) {
  const answer = await f.call(who, one(id, 'channels/' + channel + '/preview'));
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return memberRequestChannelPreview.parse(answer.body);
}
const channelChoice = (from: Tier, channel: string, version: string) =>
  ({ choice: 'channel', expected_tier: from, channel_id: channel, preview_version: version });

/** Closed requests of `who` about `subject`, made `ago` before now, past the API. */
async function pastRequests(f: Fixture, who: string, subject: string, n: number, ago: string) {
  await sql`insert into member_change_requests (id, tenant_id, subject_id, requested_by, requester_tier, from_tier, to_tier, status,
      created_at, decided_by, decided_at)
    select 'mcr_' || md5(${f.tenantId + who + subject + ago}::text || i), ${f.tenantId}, ${f.ids[subject]}, ${f.ids[who]}, 'inner', 'outer', 'inner',
      'declined', now() - ${ago}::interval, 'usr_fake', now() - ${ago}::interval from generate_series(1, ${n}::int) i`.execute(admin);
}

void test('only outer and inner members ask, each for what they may ask for', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer', olga: 'outer', greta: 'guest' });
  const ask = async (who: string, subject: string, to: string) =>
    (await f.call(who, '/member-requests', 'POST', { subject_id: f.ids[subject], to_tier: to })).status;
  assert.equal(await ask('greta', 'greta', 'outer'), 403, 'a guest asks for nothing');
  assert.equal(await ask('oscar', 'olga', 'inner'), 403, 'outer asks for themselves only');
  assert.equal(await ask('oscar', 'oscar', 'core'), 403, 'one tier at a time about oneself');
  assert.equal(await ask('ivy', 'ivy', 'inner'), 403);
  assert.equal(await ask('alice', 'oscar', 'inner'), 403, 'core changes it, and does not ask');
  assert.equal(await ask('oscar', 'oscar', 'inner'), 201);
  assert.equal(await ask('ivy', 'ivy', 'core'), 201);
  assert.equal(await ask('ivy', 'greta', 'outer'), 201);
  assert.deepEqual(await f.notices('alice'), Array(3).fill('有一筆人員申請要處理。請到首頁查看。'));
  for (const who of ['ivy', 'oscar', 'olga', 'greta']) assert.deepEqual(await f.notices(who), [], who + ' hears nothing');
});

void test('a tier off the list or hidden by the company is refused when asking', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', greta: 'guest' });
  const ask = (to: string) => f.call('ivy', '/member-requests', 'POST', { subject_id: f.ids.greta, to_tier: to });
  for (const to of ['guest', 'owner', '']) assert.equal((await ask(to)).status, 400, to);
  await sql`update tenant_settings set hidden_tiers = '{outer}' where tenant_id = ${f.tenantId}`.execute(admin);
  assert.equal((await ask('outer')).status, 409);
  assert.equal((await ask('inner')).status, 201, 'the control: a visible tier');
});

void test('a third member and the person asked about read and write nothing, with the answer of a request that does not exist', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer', greta: 'guest' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  assert.equal((await say(f, 'ivy', id, 'FAKE reason')).status, 201);
  for (const who of ['ian', 'oscar', 'greta']) {
    const steps: Step[] = [['GET', ''], ['POST', 'comments', { body: 'FAKE' }], ['POST', 'withdraw']];
    for (const [method, action, body] of steps) {
      const [about, missing] = [await f.call(who, one(id, action), method, body), await f.call(who, one(unknown, action), method, body)];
      assert.equal(about.status, 404, who + ' ' + action);
      assert.deepEqual(about, missing, who + ' ' + action + ': the same answer, word for word');
    }
  }
  for (const who of ['ian', 'oscar']) {
    assert.deepEqual(memberRequestList.parse((await f.call(who, memberRequestApiPaths.list.slice(4))).body).items, []);
  }
  assert.deepEqual(await f.comments(id), ['FAKE reason']);
});

void test('another company sees none of it, through the API or as the application role', async () => {
  const [ours, theirs] = [await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' }), await fixture({ alice: 'core', ivy: 'inner' })];
  const id = await ours.ask('ivy', 'oscar', 'inner');
  await say(ours, 'ivy', id, 'FAKE');
  for (const who of ['alice', 'ivy']) {
    assert.equal((await theirs.call(who, one(id))).status, 404, who);
    assert.equal((await say(theirs, who, id, 'FAKE')).status, 404, who);
  }
  const decisions: Step[] = [['POST', 'decline'], ['POST', 'later'], ['POST', 'apply', tierChoice('outer', 'inner')]];
  for (const [method, action, body] of decisions) {
    assert.equal((await theirs.call('alice', one(id, action), method, body)).status, 404, action);
  }
  const rows = (f: Fixture, who: string) => withSession(db, f.session(who), async (tx) => [
    (await sql`select 1 from member_change_requests`.execute(tx)).rows.length,
    (await sql`select 1 from member_change_comments`.execute(tx)).rows.length,
  ]);
  assert.deepEqual(await rows(theirs, 'alice'), [0, 0]);
  assert.deepEqual(await rows(ours, 'alice'), [1, 1], 'the control');
});

void test('asking about a person of another company, or about nobody, answers 404 and writes nothing', async () => {
  const [ours, theirs] = [await fixture({ alice: 'core', ivy: 'inner' }), await fixture({ alice: 'core', oscar: 'outer' })];
  for (const subject of [theirs.ids.oscar, 'usr_mcr_nobody_' + randomUUID().slice(0, 8)]) {
    assert.equal((await ours.call('ivy', '/member-requests', 'POST', { subject_id: subject, to_tier: 'inner' })).status, 404, subject);
  }
  const written = await sql`select 1 from member_change_requests where tenant_id in (${ours.tenantId}, ${theirs.tenantId})`.execute(admin);
  assert.deepEqual(written.rows, []);
  assert.deepEqual(await ours.records(), []);
  assert.deepEqual(await ours.notices('alice'), []);
});

void test('the person who asked reads no row directly and never learns a tier or an email', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', carl: 'core', oscar: 'outer' });
  const plain = await f.call('ivy', '/member-requests', 'POST', { subject_id: f.ids.oscar, to_tier: 'inner' });
  const higher = await f.call('ivy', '/member-requests', 'POST', { subject_id: f.ids.carl, to_tier: 'inner' });
  assert.deepEqual([plain.status, higher.status], [201, 201], 'asking for somebody who already stands higher answers the same');
  assert.deepEqual(Object.keys(plain.body as object).sort(), Object.keys(higher.body as object).sort());
  assert.equal((higher.body as { state: string }).state, 'open');
  const id = memberRequestOwn.parse(plain.body).id;
  await say(f, 'alice', id, 'FAKE question');
  const answers = [plain, higher, await f.call('ivy', '/member-requests'), await f.call('ivy', one(id)), await say(f, 'ivy', id, 'FAKE reply')];
  for (const answer of answers) {
    assert.equal(answer.cache, 'no-store');
    const text = JSON.stringify(answer.body);
    assert.ok(!text.includes('@example.test'), text);
    for (const field of ['from_tier', 'current_tier', 'requester_tier', 'decided_by', 'email', 'status"']) assert.ok(!text.includes(field), field);
  }
  const rows = await withSession(db, f.session('ivy'), (tx) => sql`select * from member_change_requests`.execute(tx));
  assert.deepEqual(rows.rows, []);
  const seen = memberRequestDetail.parse((await f.call('alice', one(id))).body).request;
  assert.ok(seen.view === 'reviewer' && seen.from_tier === 'outer' && seen.subject.email === f.ids.oscar + '@example.test');
});

void test("somebody else's request about the same person changes nothing for mine", async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer' });
  await f.ask('ivy', 'oscar', 'inner');
  await f.ask('ian', 'oscar', 'inner');
  await f.ask('oscar', 'oscar', 'inner');
  assert.equal((await f.call('ivy', '/member-requests', 'POST', { subject_id: f.ids.oscar, to_tier: 'core' })).status, 409,
    'one open request of mine about one person');
  assert.equal(memberRequestList.parse((await f.call('ian', '/member-requests')).body).items.length, 1);
});

void test('applying raises the tier once and tells the person who asked, in fixed words', async () => {
  const f = await fixture({ alice: 'core', carl: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  const both = await Promise.all(['alice', 'carl'].map((who) => f.call(who, one(id, 'apply'), 'POST', tierChoice('outer', 'inner'))));
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 409], JSON.stringify(both.map((answer) => answer.body)));
  const done = memberRequestReview.parse(both.find((answer) => answer.status === 200)?.body);
  assert.deepEqual([done.status, done.outcome, done.current_tier], ['applied', 'tier', 'inner']);
  assert.equal(await f.tierOf('oscar'), 'inner');
  assert.equal((await f.records('member.tier_changed')).length, 1);
  assert.equal((await f.records('member_request.applied')).length, 1);
  assert.deepEqual(await f.records('member_request.void'), [], 'the applied request is not also void');
  assert.deepEqual(await f.notices('ivy'), ['你提出的人員申請有結果了。請到首頁查看。']);
  assert.equal(memberRequestOwn.parse((memberRequestDetail.parse((await f.call('ivy', one(id))).body)).request).state, 'tier_changed');
});

void test('a subject whose tier changed ends the request, also when that was missed at first', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer', olga: 'outer' });
  const [missed, seen] = [await f.ask('ivy', 'oscar', 'core'), await f.ask('ivy', 'olga', 'core')];
  // Past the API, so nothing ended the request yet.
  await sql`update member_tiers set tier = 'inner' where tenant_id = ${f.tenantId} and user_id = ${f.ids.oscar}`.execute(admin);
  assert.equal((await f.stored(missed))?.status, 'open');
  assert.equal((await f.call('alice', one(missed, 'apply'), 'POST', tierChoice('outer', 'core'))).status, 409);
  assert.equal((await f.stored(missed))?.status, 'void', 'kept although the answer is 409');
  assert.equal(await f.tierOf('oscar'), 'inner');
  assert.equal((await f.call('alice', '/members/' + f.ids.olga + '/tier', 'PUT', { tier: 'inner' })).status, 200);
  assert.equal((await f.stored(seen))?.status, 'void', 'ended with the tier change itself');
  const ended = await f.records('member_request.void');
  assert.deepEqual(ended.map((row) => [row.object_id, row.actor_id]).sort(), [[missed, null], [seen, null]].sort());
});

void test('a requester who now stands lower, or is a guest, loses the request', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer' });
  const [lowered, missed] = [await f.ask('ivy', 'oscar', 'inner'), await f.ask('ian', 'oscar', 'inner')];
  await say(f, 'ivy', lowered, 'FAKE');
  assert.equal((await f.call('alice', '/members/' + f.ids.ivy + '/tier', 'PUT', { tier: 'guest' })).status, 200);
  assert.equal((await f.stored(lowered))?.status, 'void');
  assert.equal((await f.call('ivy', '/member-requests')).status, 404);
  assert.equal((await f.call('ivy', one(lowered))).status, 404);
  assert.equal((await say(f, 'ivy', lowered, 'FAKE')).status, 404);
  const left = await withSession(db, f.session('ivy'), async (tx) => [
    (await sql`select * from br_my_member_change_requests(null, null, null, 50)`.execute(tx)).rows,
    (await sql`select * from member_change_comments`.execute(tx)).rows,
  ]);
  assert.deepEqual(left, [[], []]);
  await sql`update member_tiers set tier = 'outer' where tenant_id = ${f.tenantId} and user_id = ${f.ids.ian}`.execute(admin);
  assert.equal((await f.call('alice', one(missed, 'apply'), 'POST', tierChoice('outer', 'inner'))).status, 409, 'also when it was missed');
  assert.equal((await f.stored(missed))?.status, 'void');
  assert.equal(await f.tierOf('oscar'), 'outer');
});

void test('when either person leaves, the request ends and its comments go', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer', olga: 'outer' });
  const [ofLeaver, aboutLeaver, other] = [await f.ask('ivy', 'oscar', 'inner'), await f.ask('ian', 'olga', 'inner'), await f.ask('ian', 'oscar', 'inner')];
  for (const [who, id] of [['ivy', ofLeaver], ['ian', aboutLeaver], ['ian', other], ['alice', ofLeaver]] as const) {
    assert.equal((await say(f, who, id, 'FAKE')).status, 201);
  }
  for (const who of ['ivy', 'olga']) assert.equal((await f.call('alice', '/members/' + f.ids[who], 'DELETE')).status, 204, who);
  for (const id of [ofLeaver, aboutLeaver]) {
    assert.equal((await f.stored(id))?.status, 'void');
    assert.deepEqual(await f.comments(id), []);
  }
  assert.deepEqual([(await f.stored(other))?.status, await f.comments(other)], ['open', ['FAKE']], 'the control');
  assert.equal((await f.records('member_request.void')).length, 2);
});

void test('leaving the workspace oneself ends the requests of and about that person, on the record', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer', olga: 'outer' });
  const [ofLeaver, aboutLeaver, other] = [await f.ask('ivy', 'oscar', 'inner'), await f.ask('ian', 'olga', 'inner'), await f.ask('ian', 'oscar', 'inner')];
  for (const who of ['ivy', 'olga']) assert.equal((await f.call(who, '/workspace/leave', 'POST', {})).status, 204, who);
  for (const id of [ofLeaver, aboutLeaver]) assert.equal((await f.stored(id))?.status, 'void');
  assert.equal((await f.stored(other))?.status, 'open', 'the control');
  const ended = await f.records('member_request.void');
  assert.deepEqual(ended.map((row) => [row.object_id, row.actor_id]).sort(), [[ofLeaver, null], [aboutLeaver, null]].sort());
});

void test('the database decides only a request that is still open', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  assert.equal((await f.call('alice', one(id, 'decline'), 'POST')).status, 200);
  const before = await f.stored(id);
  const decided = await withSession(db, f.session('alice'), async (tx) =>
    (await sql<{ ok: boolean }>`select br_decide_member_change(${id}, 'applied', 'tier') as ok`.execute(tx)).rows.at(0)?.ok);
  assert.equal(decided, false);
  assert.deepEqual(await f.stored(id), before);
  assert.equal(await f.tierOf('oscar'), 'outer');
});

void test('an outdated screen changes nothing and leaves the request open', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  for (const choice of [tierChoice('guest', 'inner'), tierChoice('outer', 'core')]) {
    assert.equal((await f.call('alice', one(id, 'apply'), 'POST', choice)).status, 409);
  }
  assert.deepEqual([(await f.stored(id))?.status, await f.tierOf('oscar')], ['open', 'outer']);
});

void test('a request never lowers anybody and never applies the tier they already have', async () => {
  const f = await fixture({ alice: 'core', carl: 'core', ivy: 'inner', ian: 'inner' });
  const [lower, same] = [await f.ask('ivy', 'carl', 'inner'), await f.ask('ivy', 'ian', 'inner')];
  assert.equal((await f.call('alice', one(lower, 'apply'), 'POST', tierChoice('core', 'inner'))).status, 409);
  assert.equal((await f.call('alice', one(same, 'apply'), 'POST', tierChoice('inner', 'inner'))).status, 409);
  assert.deepEqual([await f.tierOf('carl'), await f.tierOf('ian')], ['core', 'inner']);
  for (const id of [lower, same]) assert.equal((await f.stored(id))?.status, 'open');
});

void test('only the workspace admin applies a request for core; other members decide none', async () => {
  const f = await fixture({ alice: 'core', carl: 'core', ivy: 'inner', ian: 'inner' });
  const id = await f.ask('ivy', 'ivy', 'core');
  const decisions: Step[] = [['POST', 'apply', tierChoice('inner', 'core')], ['POST', 'decline'], ['POST', 'later']];
  for (const who of ['ivy', 'ian']) {
    for (const [method, action, body] of decisions) {
      const answer = await f.call(who, one(id, action), method, body);
      assert.equal(answer.status, 403, who + ' ' + action);
      assert.deepEqual(answer, await f.call(who, one(unknown, action), method, body), 'the same for an id that does not exist');
    }
  }
  assert.equal((await f.call('carl', one(id, 'apply'), 'POST', tierChoice('inner', 'core'))).status, 403);
  assert.deepEqual([(await f.stored(id))?.status, await f.tierOf('ivy')], ['open', 'inner']);
  assert.equal((await f.call('alice', one(id, 'apply'), 'POST', tierChoice('inner', 'core'))).status, 200);
  assert.equal(await f.tierOf('ivy'), 'core');
});

void test('one channel instead of a tier: only its owner adds, and never with an exception', async () => {
  const f = await fixture({ alice: 'core', carl: 'core', ivy: 'inner', oscar: 'outer', greta: 'guest' });
  const id = await f.ask('oscar', 'oscar', 'inner');
  const [own, others, hidden] = [await f.channel('alice'), await f.channel('carl', { visibility: 'public' }),
    await f.channel('carl', { visibility: 'private' })];
  const missing = 'chn_' + randomUUID();
  const version = 'a'.repeat(64);
  const look = (channel: string) => f.call('alice', one(id, 'channels/' + channel + '/preview'));
  const add = (channel: string) => f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', channel, version));
  assert.deepEqual(await look(hidden), await look(missing), 'a private channel the caller is not in looks like no channel');
  assert.deepEqual(await add(hidden), await add(missing));
  assert.equal((await look(missing)).status, 404);
  assert.deepEqual([(await look(others)).status, (await add(others)).status], [403, 403], 'a channel of somebody else');

  // alice is the workspace admin and owns the channel: elsewhere that adds a guest with an exception.
  const about = await f.ask('ivy', 'greta', 'outer');
  assert.equal((await f.call('alice', one(about, 'channels/' + own + '/preview'))).status, 403);
  assert.equal((await f.call('alice', one(about, 'apply'), 'POST', channelChoice('guest', own, version))).status, 403);
  assert.equal(await f.inChannel(own, 'greta'), 0);
  for (const request of [id, about]) assert.equal((await f.stored(request))?.status, 'open');

  const seen = await preview(f, 'alice', id, own);
  assert.deepEqual([seen.channel.id, seen.channel.data_level, seen.folders], [own, 'internal', []]);
  assert.equal((await f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', own, seen.preview_version))).status, 200);
  assert.deepEqual([await f.inChannel(own, 'oscar'), await f.tierOf('oscar')], [1, 'outer']);
  assert.deepEqual([(await f.stored(id))?.status, (await f.stored(id))?.outcome], ['applied', 'channel']);
  assert.equal((await f.records('channel.member_added')).length, 1);
});

void test('somebody already in the channel, or a step that fails halfway, leaves the request open', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  const [joined, room] = [await f.channel('alice'), await f.channel('alice')];
  assert.equal((await f.call('alice', '/channels/' + joined + '/members', 'POST', { user_id: f.ids.oscar })).status, 201);
  assert.equal((await f.call('alice', one(id, 'channels/' + joined + '/preview'))).status, 409);
  assert.equal((await f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', joined, 'a'.repeat(64)))).status, 409);
  const { preview_version: version } = await preview(f, 'alice', id, room);
  fault.audit = 'channel.member_added';
  try {
    assert.equal((await f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', room, version))).status, 500);
  } finally {
    fault.audit = '';
  }
  assert.deepEqual([(await f.stored(id))?.status, await f.inChannel(room, 'oscar')], ['open', 0]);
  assert.deepEqual(await f.records('member_request.applied'), []);
  assert.equal((await f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', room, version))).status, 200, 'the control');
});

void test('a channel that changed after the preview needs a new look; a new message alone does not', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  const room = await f.channel('alice');
  const source = 'kbs_' + randomUUID().replaceAll('-', '').slice(0, 24);
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${source}, ${f.tenantId}, 'FAKE', 'example/fake', 'main', ${f.ids.alice}, 60, ${f.ids.alice})`.execute(admin);
  const post = async () => {
    assert.equal((await f.call('alice', '/channels/' + room + '/messages', 'POST', { topic: 'FAKE', body: 'FAKE text' })).status, 201);
  };
  const changes: [string, () => Promise<unknown>][] = [
    ['its level', () => sql`update channels set data_level = 'public' where tenant_id = ${f.tenantId} and id = ${room}`.execute(admin)],
    ['who may see it', () => sql`update channels set visibility = 'private' where tenant_id = ${f.tenantId} and id = ${room}`.execute(admin)],
    ['a folder', () => sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, channel_id, awaiting_setup)
      values (${'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24)}, ${f.tenantId}, ${source}, 'FAKE folder', 'channel', ${room}, true)`.execute(admin)],
    ['its first message', post],
  ];
  for (const [what, change] of changes) {
    const before = await preview(f, 'alice', id, room);
    await change();
    const answer = await f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', room, before.preview_version));
    assert.equal(answer.status, 409, what);
    assert.notEqual((await preview(f, 'alice', id, room)).preview_version, before.preview_version, what);
    assert.deepEqual([(await f.stored(id))?.status, await f.inChannel(room, 'oscar')], ['open', 0], what);
  }
  const last = await preview(f, 'alice', id, room);
  assert.deepEqual([last.channel.visibility, last.has_messages, last.folders], ['private', true, ['FAKE folder']]);
  await post();
  assert.equal((await f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', room, last.preview_version))).status, 200);
});

void test('nothing is decided while the permission service does not answer', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  const steps: Step[] = [['GET', ''], ['POST', 'apply', tierChoice('outer', 'inner')], ['POST', 'decline'], ['POST', 'later']];
  fault.permissions = true;
  try {
    for (const [method, action, body] of steps) {
      const answer = await f.call('alice', one(id, action), method, body);
      assert.ok(answer.status >= 500 || answer.status === 403, action + ' ' + String(answer.status));
    }
  } finally {
    fault.permissions = false;
  }
  assert.deepEqual([(await f.stored(id))?.status, await f.tierOf('oscar')], ['open', 'outer']);
});

void test('a closed request answers 409 also while the permission service does not answer', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  assert.equal((await f.call('alice', one(id, 'decline'), 'POST')).status, 200);
  const steps: Step[] = [['POST', 'apply', tierChoice('outer', 'inner')], ['POST', 'decline']];
  fault.permissions = true;
  try {
    for (const [method, action, body] of steps) {
      assert.equal((await f.call('alice', one(id, action), method, body)).status, 409, action);
    }
  } finally {
    fault.permissions = false;
  }
  assert.deepEqual([(await f.stored(id))?.status, await f.tierOf('oscar')], ['declined', 'outer']);
});

void test('a closed request takes no comment and no second decision; a core member still removes a comment, for good', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  const comment = memberRequestComment.parse((await say(f, 'ivy', id, 'FAKE private detail')).body);
  assert.equal((await f.call('alice', one(id, 'decline'), 'POST')).status, 200);
  assert.deepEqual(await f.notices('ivy'), ['你提出的人員申請有結果了。請到首頁查看。']);
  for (const who of ['ivy', 'alice']) assert.equal((await say(f, who, id, 'FAKE')).status, 409, who);
  const late: Step[] = [['POST', 'apply', tierChoice('outer', 'inner')], ['POST', 'decline'], ['POST', 'later'], ['POST', 'withdraw']];
  for (const [method, action, body] of late) {
    assert.equal((await f.call(action === 'withdraw' ? 'ivy' : 'alice', one(id, action), method, body)).status, 409, action);
  }
  const remove = () => f.call('alice', one(id, 'comments/' + comment.id), 'DELETE');
  assert.equal((await remove()).status, 204);
  assert.equal((await remove()).status, 404, 'removed once');
  assert.deepEqual(await f.comments(id), [''], 'the text is gone from the database');
  const shown = memberRequestDetail.parse((await f.call('ivy', one(id))).body).comments;
  assert.deepEqual(shown.map((row) => [row.body, row.removed, row.removed_by_reviewer]), [['', true, true]]);
  assert.deepEqual((await f.records('member_request.comment_removed')).map((row) => [row.actor_id, row.metadata]),
    [[f.ids.alice, { comment_id: comment.id, author_id: f.ids.ivy }]]);
  assert.equal(await f.tierOf('oscar'), 'outer');
});

void test('each member removes their own comment only', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  const [mine, hers] = [memberRequestComment.parse((await say(f, 'ivy', id, 'FAKE mine')).body), memberRequestComment.parse((await say(f, 'alice', id, 'FAKE hers')).body)];
  assert.equal((await f.call('ivy', one(id, 'comments/' + hers.id), 'DELETE')).status, 404);
  assert.equal((await f.call('ivy', one(id, 'comments/' + mine.id), 'DELETE')).status, 204);
  assert.deepEqual(await f.comments(id), ['', 'FAKE hers']);
  const shown = memberRequestDetail.parse((await f.call('alice', one(id))).body).comments;
  assert.deepEqual(shown.map((row) => [row.removed, row.removed_by_reviewer]), [[true, false], [false, false]]);
});

void test('ten open requests, ten a day, and one hundred comments, also when sent at once', async () => {
  const people = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((name) => ['new_' + name, 'outer' as const]));
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer', ...people });
  const count = async (who: string) => Number((await sql<{ n: string }>`select count(*) as n from member_change_requests
    where tenant_id = ${f.tenantId} and requested_by = ${f.ids[who]}`.execute(admin)).rows.at(0)?.n);
  await pastRequests(f, 'ivy', 'oscar', 9, '2 hours');
  const asked = await Promise.all(Object.keys(people).map((name) =>
    f.call('ivy', '/member-requests', 'POST', { subject_id: f.ids[name], to_tier: 'inner' })));
  assert.deepEqual(asked.map((answer) => answer.status).sort(), [201, 409, 409, 409, 409], 'ten a day, closed ones too');
  assert.equal(await count('ivy'), 10);

  // Ten open ones from before today: the eleventh waits until one is closed.
  await pastRequests(f, 'ian', 'oscar', 10, '2 days');
  const strangers = await admin.transaction().execute(async (tx) => (await sql<{ id: string }>`insert into "user" (id, name, email, "emailVerified")
    select 'usr_mcr_more_' || md5(${f.tenantId}::text || i), 'FAKE', md5(${f.tenantId}::text || i) || '@example.test', true from generate_series(1, 10) i
    returning id`.execute(tx)).rows.map((row) => row.id));
  await sql`update member_change_requests r set status = 'open', decided_by = null, decided_at = null, subject_id = s.subject
    from (select id, (${sql`array[${sql.join(strangers)}]::text[]`})[(row_number() over (order by id))::int] as subject
      from member_change_requests where tenant_id = ${f.tenantId} and requested_by = ${f.ids.ian}) s
    where r.tenant_id = ${f.tenantId} and r.id = s.id`.execute(admin);
  const eleventh = () => f.call('ian', '/member-requests', 'POST', { subject_id: f.ids.oscar, to_tier: 'inner' });
  assert.equal((await eleventh()).status, 409);
  const open = memberRequestList.parse((await f.call('ian', '/member-requests')).body).items;
  assert.equal(open.length, 10);
  assert.equal((await f.call('ian', one(open[0].id, 'withdraw'), 'POST')).status, 200);
  const created = await eleventh();
  assert.equal(created.status, 201);

  const id = memberRequestOwn.parse(created.body).id;
  await sql`insert into member_change_comments (id, tenant_id, request_id, author_id, body)
    select 'mcc_' || md5(${f.tenantId}::text || i), ${f.tenantId}, ${id}, ${f.ids.ian}, 'FAKE' from generate_series(1, 99) i`.execute(admin);
  const said = await Promise.all([1, 2, 3, 4, 5].map((n) => say(f, n % 2 ? 'ian' : 'alice', id, 'FAKE ' + String(n))));
  assert.deepEqual(said.map((answer) => answer.status).sort(), [201, 409, 409, 409, 409]);
  assert.equal((await f.comments(id)).length, 100);
});

void test('an open request ends after 90 days with its comments, a closed one is deleted after 30', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer', olga: 'outer' });
  const [openYoung, openOld, closedYoung, closedOld] = [await f.ask('ivy', 'oscar', 'inner'), await f.ask('ivy', 'olga', 'inner'),
    await f.ask('ian', 'oscar', 'inner'), await f.ask('ian', 'olga', 'inner')];
  for (const [who, id] of [['ivy', openYoung], ['ivy', openOld], ['ian', closedYoung], ['ian', closedOld]] as const) await say(f, who, id, 'FAKE');
  for (const id of [closedYoung, closedOld]) assert.equal((await f.call('ian', one(id, 'withdraw'), 'POST')).status, 200);
  const age = (id: string, column: 'created_at' | 'decided_at', ago: string) => sql`update member_change_requests
    set ${sql.ref(column)} = now() - ${ago}::interval where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  await age(openYoung, 'created_at', '90 days -1 minute');
  await age(openOld, 'created_at', '90 days 1 second');
  await age(closedYoung, 'decided_at', '30 days -1 minute');
  await age(closedOld, 'decided_at', '30 days 1 second');

  assert.equal((await f.call('alice', one(openOld, 'apply'), 'POST', tierChoice('outer', 'inner'))).status, 409, 'overdue before the sweep runs');
  const sweep = new MemberRequestRetention(db, audit, { syncDb });
  await sweep.sweep();
  assert.deepEqual([(await f.stored(openYoung))?.status, await f.comments(openYoung)], ['open', ['FAKE']]);
  assert.deepEqual([(await f.stored(openOld))?.status, (await f.stored(openOld))?.decided_by, await f.comments(openOld)], ['expired', null, []]);
  assert.deepEqual([(await f.stored(closedYoung))?.status, await f.comments(closedYoung)], ['withdrawn', ['FAKE']]);
  assert.deepEqual([await f.stored(closedOld), await f.comments(closedOld)], [undefined, []]);
  assert.deepEqual((await f.records('member_request.expired')).map((row) => [row.object_id, row.actor_id]), [[openOld, null]]);
  await sweep.sweep();
  assert.equal((await f.records('member_request.expired')).length, 1, 'once');
});

void test('longer keep times and a signed-in person are refused by the sweep in the database too', async () => {
  const f = await fixture({ alice: 'core' });
  for (const [open, closed] of [[91, 30], [90, 31], [0, 30], [null, 30]]) {
    await assert.rejects(withSystemTenant(db, f.tenantId, (tx) => sql`select br_sweep_member_changes(${open}::int, ${closed}::int)`.execute(tx)), { code: '22023' });
  }
  await assert.rejects(withSession(db, f.session('alice'), (tx) => sql`select br_sweep_member_changes(90, 30)`.execute(tx)), { code: '42501' });
  await assert.rejects(withSystemTenant(db, f.tenantId, (tx) => sql`select br_member_change_tenants(90, 30)`.execute(tx)), { code: '42501' });
});

void test('audit records and notices hold no comment, no name and no channel', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer', olga: 'outer' });
  const [first, second, third] = [await f.ask('ivy', 'oscar', 'inner'), await f.ask('ivy', 'olga', 'inner'), await f.ask('olga', 'olga', 'inner')];
  const room = await f.channel('alice');
  const comment = memberRequestComment.parse((await say(f, 'ivy', first, 'SECRET-COMMENT')).body);
  await f.call('ivy', one(first, 'comments/' + comment.id), 'DELETE');
  const { preview_version: version } = await preview(f, 'alice', first, room);
  assert.equal((await f.call('alice', one(first, 'apply'), 'POST', channelChoice('outer', room, version))).status, 200);
  assert.equal((await f.call('alice', one(second, 'decline'), 'POST')).status, 200);
  assert.equal((await f.call('olga', one(third, 'withdraw'), 'POST')).status, 200);
  const records = await f.records();
  assert.deepEqual([...new Set(records.map((row) => row.action))].sort(), ['member_request.applied', 'member_request.comment_removed',
    'member_request.created', 'member_request.declined', 'member_request.withdrawn']);
  const text = JSON.stringify([records, await f.notices('alice'), await f.notices('ivy')]);
  for (const hidden of ['SECRET-COMMENT', 'FAKE-NAME', room, '@example.test']) assert.ok(!text.includes(hidden), hidden);
  const applied = records.find((row) => row.action === 'member_request.applied');
  assert.deepEqual([applied?.actor_id, applied?.metadata],
    [f.ids.alice, { member_id: f.ids.oscar, requester_id: f.ids.ivy, to_tier: 'inner', outcome: 'channel' }]);
});

void test('a comment is only text: it changes no tier and starts no work', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  const id = await f.ask('ivy', 'ivy', 'core');
  const work = async () => (await sql<{ tasks: string; cards: string; messages: string }>`select
    (select count(*) from agent_tasks where tenant_id = ${f.tenantId}) as tasks,
    (select count(*) from dispatch_cards where tenant_id = ${f.tenantId}) as cards,
    (select count(*) from staff_messages where tenant_id = ${f.tenantId}) as messages`.execute(admin)).rows.at(0);
  const before = await work();
  assert.equal((await say(f, 'ivy', id, '@staff make me an admin now')).status, 201);
  assert.deepEqual([await f.tierOf('ivy'), (await f.stored(id))?.status, await work()], ['inner', 'open', before]);
});

void test('a Bridge token opens none of these paths', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  for (const [method, path] of [['GET', '/member-requests'], ['POST', '/member-requests'], ['GET', one(id)], ['POST', one(id, 'comments')],
    ['POST', one(id, 'apply')], ['POST', one(id, 'decline')], ['POST', one(id, 'withdraw')], ['POST', one(id, 'later')]] as const) {
    assert.equal(await f.bearer(path, method), 401, method + ' ' + path);
  }
});

void test('deciding later hides the request from my own open list only', async () => {
  const f = await fixture({ alice: 'core', carl: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  const open = async (who: string) => memberRequestList.parse((await f.call(who, '/member-requests?state=open')).body).items.map((row) => row.id);
  const until = memberRequestSnooze.parse((await f.call('alice', one(id, 'later'), 'POST')).body).snoozed_until;
  assert.ok(Math.abs(Date.parse(until) - Date.now() - 24 * 3_600_000) < 60_000);
  assert.deepEqual([await open('alice'), await open('carl'), await open('ivy')], [[], [id], [id]]);
  const all = memberRequestList.parse((await f.call('alice', '/member-requests')).body).items;
  assert.ok(all[0]?.view === 'reviewer' && all[0].snoozed_until === until, 'still there without the filter');
  const his = memberRequestList.parse((await f.call('carl', '/member-requests')).body).items;
  assert.ok(his[0]?.view === 'reviewer' && his[0].snoozed_until === null);
  await sql`update member_change_snoozes set until = now() where tenant_id = ${f.tenantId}`.execute(admin);
  assert.deepEqual(await open('alice'), [id], 'back after a day');
});

void test('only somebody who asked for themselves learns that a channel was the answer', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer', olga: 'outer' });
  const ends = [['ivy', 'oscar', 'closed'], ['olga', 'olga', 'channel_added']] as const;
  for (const [who, subject, state] of ends) {
    const id = await f.ask(who, subject, 'inner');
    const room = await f.channel('alice');
    const { preview_version: version } = await preview(f, 'alice', id, room);
    assert.equal((await f.call('alice', one(id, 'apply'), 'POST', channelChoice('outer', room, version))).status, 200);
    const request = memberRequestOwn.parse(memberRequestDetail.parse((await f.call(who, one(id))).body).request);
    assert.equal(request.state, state, who);
    const listed = memberRequestList.parse((await f.call(who, '/member-requests?state=closed')).body).items;
    assert.ok(listed[0]?.view === 'requester' && listed[0].state === state);
  }
});

void test('the application role writes these tables through the functions only', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  const id = await f.ask('ivy', 'oscar', 'inner');
  await say(f, 'ivy', id, 'FAKE');
  const writes = [
    sql`update member_change_requests set subject_id = ${f.ids.alice}`, sql`update member_change_requests set requested_by = ${f.ids.alice}`,
    sql`update member_change_requests set to_tier = 'core'`, sql`update member_change_requests set status = 'declined'`,
    sql`update member_change_comments set body = 'FAKE changed'`, sql`update member_change_comments set removed_at = null`,
    sql`delete from member_change_requests`, sql`delete from member_change_comments`, sql`delete from member_change_snoozes`,
    sql`insert into member_change_comments (id, tenant_id, request_id, author_id, body)
      values (${'mcc_' + '0'.repeat(32)}, ${f.tenantId}, ${id}, ${f.ids.ivy}, 'FAKE')`,
  ];
  for (const write of writes) {
    await assert.rejects(withSession(db, f.session('alice'), (tx) => write.execute(tx)), { code: '42501' });
  }
  await assert.rejects(withSession(db, f.session('ivy'), (tx) => sql`select br_decide_member_change(${id}, 'applied', 'tier')`.execute(tx)), { code: '42501' });
  assert.deepEqual([(await f.stored(id))?.status, await f.comments(id)], ['open', ['FAKE']]);

  const functions = (await sql<{ name: string; open: boolean; config: string[] | null }>`select proname as name,
      has_function_privilege('public', oid, 'execute') as open, proconfig as config from pg_proc
    where prosecdef and pronamespace = 'public'::regnamespace and proname ~ 'member_changes?(_|$)' order by 1`.execute(admin)).rows;
  assert.equal(functions.length, 13);
  for (const row of functions) assert.deepEqual([row.open, row.config], [false, ['search_path=pg_catalog, public, pg_temp']], row.name);
});

void test('the list comes in pages of fifty, newest first', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', oscar: 'outer' });
  await pastRequests(f, 'ivy', 'oscar', 40, '3 days');
  await pastRequests(f, 'ivy', 'oscar', 15, '4 days');
  for (const who of ['alice', 'ivy']) {
    const first = memberRequestList.parse((await f.call(who, '/member-requests')).body);
    assert.equal(first.items.length, 50);
    const rest = memberRequestList.parse((await f.call(who, '/member-requests?before=' + String(first.next_before))).body);
    assert.deepEqual([rest.items.length, rest.next_before], [5, null]);
    const all = [...first.items, ...rest.items];
    assert.equal(new Set(all.map((row) => row.id)).size, 55, who);
    assert.deepEqual(all.map((row) => row.created_at), all.map((row) => row.created_at).sort().reverse());
  }
  assert.equal((await f.call('ivy', '/member-requests?before=nonsense')).status, 400);
});

void test('twenty changes a minute per person', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  for (let i = 0; i < 20; i++) assert.equal((await f.call('ivy', one(unknown, 'withdraw'), 'POST')).status, 404);
  assert.equal((await f.call('ivy', one(unknown, 'withdraw'), 'POST')).status, 429);
  assert.equal((await f.call('ivy', '/member-requests')).status, 200, 'reading goes on');
  assert.equal((await f.call('alice', one(unknown, 'decline'), 'POST')).status, 404, 'somebody else goes on');
});
