import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import type { Tier } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import type { PendingWaitOptions } from '../src/authz-sync.ts';
import { AuthzUnavailable, memoryAuthz, withFaults, withTimeout } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { lockMembership } from '../src/members.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url); // the request pool: pg's default 10 connections
const admin = openDb(adminUrl);
const syncDb = openDb(syncDatabaseUrl(process.env) ?? url, undefined, { max: 2, name: 'authz sync pool' });
const fgaUrl = process.env.OPENFGA_TEST_URL;
const fga = withFaults(fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz());
const logged: string[] = [];
const timed = withTimeout(fga, 2500);
const log = (message: string) => { logged.push(message); };
const keepPending = { off: 'this file tests the pending state itself: only its own flush may confirm' };
const sync = new TestAuthzSync(db, timed, log, { syncDb, retry: keepPending });
/** Another API process's AuthzSync on the same pools, with its own wait settings. */
const syncWith = (options: PendingWaitOptions) => new TestAuthzSync(db, timed, log, { syncDb, ...options, retry: keepPending });
class HeldSync extends TestAuthzSync {
  private hold: (() => Promise<void>) | undefined;
  holdNext() {
    let arrived: () => void = () => undefined;
    let release: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => { arrived = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.hold = () => { arrived(); return released; };
    return { reached, release };
  }
  override async awaitTenantSynced(tenantId: string) {
    await super.awaitTenantSynced(tenantId);
    const hold = this.hold;
    this.hold = undefined;
    await hold?.();
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

after(async () => {
  await db.destroy();
  await admin.destroy();
  await syncDb.destroy();
});
afterEach(() => {
  fga.writeDelayMs = 0;
  fga.failWrites = false;
});

async function fixture(tiers: Record<string, Tier>, s: TestAuthzSync = sync) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p25_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s6p25_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-25 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-25 fixture', ${tenantId}, now())`
      .execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: name === 'alice' ? 'admin' : 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  const app = createApp(db, (request) => {
    const who = request.headers.get('cookie');
    const userId = who ? ids[who] : undefined;
    return Promise.resolve(userId ? { tenantId, userId } : null);
  }, audit, { authzSync: s });
  return {
    app, tenantId, ids,
    /** A change the way members.ts makes one: the tier row, then the workspace marked pending (committed). */
    async setTier(who: string, tier: Tier) {
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${ids[who]}`.execute(admin);
      await sync.markPendingCommitted(tenantId, tenant);
    },
    flush: () => sync.flush(tenantId, [tenant]),
    async me(who: string) {
      const started = Date.now();
      const response = await app.request('/api/me', { headers: { cookie: who } });
      return { status: response.status, body: await response.json() as unknown, ms: Date.now() - started };
    },
    /** A tenant permission check as `who`, the way a request makes one (wait first, then the transaction): true /
     *  false, or 'unavailable' (503). */
    async holds(who: string, permission: 'read_confidential') {
      const session = { tenantId, userId: ids[who] };
      try {
        await s.awaitTenantSynced(tenantId);
        return await withSession(db, session, (tx) => s.check(tx, session, permission));
      } catch (error) {
        if (error instanceof AuthzUnavailable) return 'unavailable' as const;
        throw error;
      }
    },
  };
}

void test('a confirmation that takes a moment is waited for; the request answers 200', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'outer' });
  fga.writeDelayMs = 300; // well inside the 2 s wait even at load 25+
  await f.setTier('carol', 'inner');
  const flushing = f.flush();
  const asked = await f.me('bob');
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.ok(asked.ms >= 200, 'bob waited for the confirmation (' + String(asked.ms) + ' ms)');
  assert.equal(await flushing, true);
  assert.ok(logged.some((line) => /^\[authz\] waited \d+ ms for a pending sync$/.test(line)));
  assert.ok(logged.some((line) => /^\[authz\] tenant confirmed \d+ ms after it went pending$/.test(line)));
});

void test('a confirmation slower than the wait is not waited for past pendingWaitMs; the request answers 503 retryable', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'outer' }, syncWith({ pendingWaitMs: 400 }));
  fga.writeDelayMs = 1500; // slower than the 400 ms wait, faster than the 2.5 s OpenFGA timeout
  await f.setTier('carol', 'inner');
  const flushing = f.flush();
  const asked = await f.me('bob');
  assert.equal(asked.status, 503);
  assert.equal((asked.body as { error: { code: string } }).error.code, 'UNAVAILABLE');
  assert.equal((asked.body as { error: { retryable: boolean } }).error.retryable, true);
  assert.ok(asked.ms >= 350 && asked.ms < 1400, 'answered after about 400 ms (' + String(asked.ms) + ' ms)');
  assert.ok(logged.some((line) => /^\[authz\] still pending after \d+ ms; going on \(503 if checked\)$/.test(line)));
  assert.equal(await flushing, true);
  assert.equal((await f.me('bob')).status, 200, 'normal again once confirmed');
});

void test('a demotion never answers from the old, higher tier while it waits', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner' });
  assert.equal(await f.holds('bob', 'read_confidential'), true, 'control: inner reads confidential');
  // Not confirmed at all: no answer rather than the old allow.
  fga.failWrites = true;
  await f.setTier('bob', 'outer');
  assert.equal(await f.flush(), false);
  assert.equal(await f.holds('bob', 'read_confidential'), 'unavailable');
  // Confirmed within the wait: the answer is the new tier's. (Marked pending again first: the first mark may be older
  // than stalePendingMs by now under load, which answers 503 without waiting.)
  fga.failWrites = false;
  fga.writeDelayMs = 200;
  await f.setTier('bob', 'outer');
  const flushing = f.flush();
  assert.equal(await f.holds('bob', 'read_confidential'), false);
  assert.equal(await flushing, true);
  // And a promotion back takes effect only once confirmed (same wait).
  await f.setTier('bob', 'inner');
  const promoting = f.flush();
  assert.equal(await f.holds('bob', 'read_confidential'), true);
  assert.equal(await promoting, true);
});

void test('a stuck sync answers 503 at once, never fills the request pool, and confirms on its own pool', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'outer' });
  fga.failWrites = true;
  await f.setTier('carol', 'inner');
  assert.equal(await f.flush(), false);
  // Pending for longer than stalePendingMs: its flush failed and nothing has confirmed it since.
  await sql`update authz_sync set updated_at = now() - make_interval(secs => ${sync.stalePendingMs / 1000 + 1})
    where tenant_id = ${f.tenantId} and object_type = 'tenant'`.execute(admin);
  const from = logged.length;
  const answers = await Promise.all(Array.from({ length: 20 }, () => f.me('bob')));
  assert.ok(answers.every((answer) => answer.status === 503), JSON.stringify(answers.map((answer) => answer.status)));
  // None of them waited. The log says which way each request went; the elapsed time only says how busy the machine is.
  const lines = logged.slice(from);
  assert.equal(lines.filter((line) => /^\[authz\] pending for \d+ ms \(sync stuck\); not waiting$/.test(line)).length, 20,
    lines.join('\n'));
  assert.deepEqual(lines.filter((line) => /^\[authz\] (waited|still pending)/.test(line)), []);

  // The request pool full (10 connections busy for 3 s): the sync still confirms, on its own pool, before any of
  // them is free again.
  fga.failWrites = false;
  let freed = 0;
  const busy = Promise.all(Array.from({ length: 10 }, () => sql`select pg_sleep(3)`.execute(db)))
    .then(() => { freed = Date.now(); });
  await sleep(200);
  assert.equal(await f.flush(), true);
  const confirmed = Date.now();
  await busy;
  assert.ok(confirmed < freed, 'confirmed ' + String(freed - confirmed) + ' ms before the request pool was free');
  assert.equal((await f.me('bob')).status, 200, 'normal again once confirmed');
});

void test('inside a transaction (here one holding the membership lock) a pending check answers 503 without waiting', async () => {
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'outer' });
  fga.writeDelayMs = 600;
  await f.setTier('carol', 'inner');
  const session = { tenantId: f.tenantId, userId: f.ids.bob };
  // What comes first says whether the check waited; the elapsed time only says how busy the machine is. The
  // confirmation starts right before the check and comes well within the 2 s a request may wait, so a check that
  // waited would see it first.
  const order: string[] = [];
  const [locked, flushing] = await withSession(db, session, async (tx) => {
    await lockMembership(tx, f.tenantId);
    const confirming = f.flush().finally(() => { order.push('confirmed'); });
    const answer = await sync.check(tx, session, 'read_confidential').then(() => 'answered', (error: unknown) => {
      if (error instanceof AuthzUnavailable) return 'unavailable';
      throw error;
    }).finally(() => { order.push('checked'); });
    return [answer, confirming] as const;
  });
  assert.equal(order[0], 'checked', 'the check waited for the confirmation: ' + order.join(', '));
  assert.equal(locked, 'unavailable');
  // A request waits before its transaction instead, and then answers.
  assert.equal(await f.holds('bob', 'read_confidential'), true);
  assert.equal(await flushing, true);
});

for (const n of [10, 20, 30]) {
  void test('#271 M-1: ' + String(n) + ' requests on a pending workspace: 4 wait, the rest get 503 at once; the confirmation and other requests are not held up', async () => {
    const other = await fixture({ alice: 'core', bob: 'inner' }); // another workspace, nothing pending
    // The waiters here cannot give up on their own (60 s, and patience below is half of it), so whatever happens before
    // the confirmation happens while all 4 still wait, however busy the machine is.
    const s = syncWith({ pendingWaitMs: 60_000, stalePendingMs: 60_000 });
    const patience = 30_000;
    const f = await fixture({ alice: 'core', bob: 'inner', carol: 'outer' }, s);
    await f.setTier('carol', 'inner'); // pending, not pushed yet
    const from = logged.length;
    const started = Date.now();
    const settled: { status: number; ms: number }[] = [];
    const all = Promise.all(Array.from({ length: n }, () => f.me('bob').then((answer) => {
      settled.push(answer);
      return answer;
    })));
    // Everyone but the 4 waiters answers 503 without waiting.
    while (settled.length < n - s.maxWaiters && Date.now() - started < patience) await sleep(10);
    assert.equal(settled.length, n - s.maxWaiters, 'answered while the others wait: ' + JSON.stringify(settled));
    assert.ok(settled.every((answer) => answer.status === 503), JSON.stringify(settled));
    assert.equal(logged.slice(from).filter((line) => /^\[authz\] 4 requests already waiting; not waiting$/.test(line)).length,
      n - s.maxWaiters);
    // Meanwhile other requests are answered as usual: another workspace's, and a plain query on the request pool.
    assert.equal((await other.me('bob')).status, 200);
    await sql`select 1`.execute(db);
    assert.equal(settled.length, n - s.maxWaiters, 'the 4 were still waiting when the other requests answered');
    // The confirmation gets its connection while they wait.
    const flushStarted = Date.now();
    assert.equal(await f.flush(), true);
    const flushMs = Date.now() - flushStarted;
    assert.ok(flushMs < patience, 'confirmed in ' + String(flushMs) + ' ms');
    // The 4 waiters then answer 200.
    const answers = await all;
    assert.equal(answers.filter((answer) => answer.status === 200).length, s.maxWaiters, JSON.stringify(answers));
    assert.equal(answers.filter((answer) => answer.status === 503).length, n - s.maxWaiters);
  });
}

void test('the wait settings can be set per process (smaller wait, fewer waiters)', async () => {
  const s = syncWith({ pendingWaitMs: 600, maxWaiters: 1 });
  assert.equal(s.pendingWaitMs, 600);
  assert.equal(s.maxWaiters, 1);
  const f = await fixture({ alice: 'core', bob: 'inner', carol: 'outer' }, s);
  await f.setTier('carol', 'inner');
  const [first, second] = await Promise.all([f.me('bob'), sleep(50).then(() => f.me('bob'))]);
  assert.equal(first.status, 503);
  assert.ok(first.ms >= 550 && first.ms < 1500, 'gave up after about 600 ms (' + String(first.ms) + ' ms)');
  assert.equal(second.status, 503);
  assert.ok(second.ms < first.ms - 300, 'the second did not wait (' + String(second.ms) + ' ms)');
  assert.equal(await f.flush(), true);
});

void test('a member removal that lands after a write passed its wait answers that write 503 retryable, with nothing written', { timeout: 15_000 }, async (t) => {
  const held = new HeldSync(db, timed, log, { syncDb, retry: keepPending });
  const f = await fixture({ alice: 'core', bob: 'core', carol: 'inner' }, held);
  const send = (who: string, method: 'POST' | 'DELETE', path: string, body?: object) => f.app.request(path, {
    method, headers: { cookie: who, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  const made = await send('bob', 'POST', '/api/channels', { name: 's6p-98 ' + f.tenantId.slice(-8), visibility: 'public', member_ids: [] });
  assert.equal(made.status, 201);
  const channelId = (await made.json() as { id: string }).id;
  const agent = {
    kind: 'team', name: 'S6p-98 agent', system_prompt: 'fixture', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: 'fixture', skills: [], examples: [] },
    home_channel_id: channelId, position: 'outer',
  };
  const written = async () => (await sql<{ agents: number; marks: number }>`select
      (select count(*)::int from agents where tenant_id = ${f.tenantId}) as agents,
      (select count(*)::int from authz_sync where tenant_id = ${f.tenantId} and object_type = 'agent') as marks`
    .execute(admin)).rows.at(0);

  const gate = held.holdNext();
  const creating = send('bob', 'POST', '/api/agents', agent); // passes its wait while nothing is pending
  await gate.reached;
  fga.failWrites = true; // the removal's push does not land: the workspace stays pending
  assert.equal((await send('alice', 'DELETE', '/api/members/' + f.ids.carol)).status, 204);
  // OpenFGA works again (nothing retries here, so the workspace stays pending): the writer's own push would not fail.
  fga.failWrites = false;
  const asked = t.mock.method(timed, 'checkTenant');
  gate.release();
  const refused = await creating;
  assert.equal(refused.status, 503);
  const { error } = await refused.json() as { error: { code: string; retryable: boolean } };
  assert.deepEqual([error.code, error.retryable], ['UNAVAILABLE', true]);
  // Not the 2.5 s OpenFGA timeout: the pending row refuses before OpenFGA is asked at all.
  assert.equal(asked.mock.callCount(), 0);
  assert.deepEqual(await written(), { agents: 0, marks: 0 });

  // Once the removal is confirmed, the same request goes through.
  assert.equal(await f.flush(), true);
  assert.equal((await send('bob', 'POST', '/api/agents', agent)).status, 201);
  assert.equal((await written())?.agents, 1);
});
