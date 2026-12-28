import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { lateChanges, memberApiPaths, tierSettings, workspaceApiPaths } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { memoryAuthz, withFaults } from '../src/authz.ts';
import { lateAfterMs } from '../src/authz-late.ts';
import type { UnfinishedOptions } from '../src/authz-late.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import { openDb } from '../src/db.ts';
import type { NotifyOnCall, OnCallNotice } from '../src/on-call.ts';
import { TestAuthzSync } from './fga-test.ts';

// Permission changes that the permission service has not taken for a long time: when they count as late, who is told, and
// that this is still answered when that service is not there. The clock is the test's own; nothing waits for real minutes.
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});
const minute = 60_000;
const retry = { off: 'the test pushes by hand, one round at a time' };
const newId = (prefix: string) => prefix + '_' + randomUUID().replaceAll('-', '').slice(0, 24);
const channel: AuthzObject = { type: 'channel', id: 'chn_1' };

/** A workspace with two core members, of whom `boss` is the admin; nothing of it waits. */
async function workspace() {
  const tenantId = newId('tnt'), boss = newId('usr'), other = newId('usr');
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'late fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'late fixture', ${tenantId}, now())`.execute(tx);
    for (const userId of [boss, other]) {
      await tx.insertInto('user').values({ id: userId, name: userId, email: userId + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId, role: 'member', createdAt: new Date() }).execute();
      // The first core member becomes the admin.
      await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${userId}`.execute(tx);
    }
  });
  const quiet = new TestAuthzSync(db, memoryAuthz(), () => undefined, { retry });
  await quiet.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.equal(await quiet.flush(tenantId, [{ type: 'tenant', id: tenantId }]), true);
  return { tenantId, boss, other };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

/** A server for these workspaces with a permission service that can refuse, and a clock that only `pass` moves. */
function server(workspaces: readonly Workspace[], syncDb?: ReturnType<typeof openDb>, alert?: (message: string) => void,
  notify?: NotifyOnCall) {
  let time = 0;
  const lines: string[] = [], alerts: string[] = [], fga = withFaults(memoryAuthz());
  const sync = new TestAuthzSync(db, fga, (message) => { lines.push(message); },
    { now: () => time, retry, alert: alert ?? ((message) => { alerts.push(message); }), ...(syncDb && { syncDb }), notify });
  const app = createApp(db, (request) => {
    const userId = request.headers.get('cookie') ?? '';
    const home = workspaces.find(({ boss, other }) => userId === boss || userId === other);
    return Promise.resolve(home ? { tenantId: home.tenantId, userId } : null);
  }, audit, { authzSync: sync });
  const get = async (path: string, userId?: string) => {
    const response = await app.request(path, { headers: userId ? { cookie: userId } : {} });
    return { status: response.status, json: await response.json() as unknown };
  };
  return { sync, fga, lines, alerts, get, pass: (ms: number) => { time += ms; } };
}

/** As if the last change of the object was made this long ago. */
const waitedFor = (tenantId: string, { type, id }: AuthzObject, ms: number) => sql`update authz_sync
  set updated_at = clock_timestamp() - make_interval(secs => ${ms / 1000}) where tenant_id = ${tenantId}
  and object_type = ${type} and object_id = ${id}`.execute(admin);
const versionOf = async (tenantId: string, { type, id }: AuthzObject) => Number((await sql<{ version: string }>`select version
  from authz_sync where tenant_id = ${tenantId} and object_type = ${type} and object_id = ${id}`.execute(admin)).rows.at(0)?.version);
const near = (since: Date | null, ago: number) => since !== null && Math.abs(Date.now() - since.getTime() - ago) < minute;

/** What on-call is told of a change that waits, of changes that could not be read, and of a rebuild that has not marked. */
const waits = (tenantId: string, minutes: number) => '[authz] alert: a permission change of ' + tenantId + ' has waited '
  + String(minutes) + ' minutes; it stays pending until the permission service takes it';
const unread = (tenantId: string, minutes: number) => '[authz] alert: the permission changes of ' + tenantId
  + ' could not be read for ' + String(minutes) + ' minutes; whether any of them waits is not known';
const unmarked = (tenantId: string, minutes: number) => '[authz] alert: ' + String(minutes) + ' minutes after the start, the rebuild of '
  + tenantId + ' has not marked its objects';

/** What the log says of a read that fails. */
const notRead = '[authz] could not read which permission changes wait';

/** Milliseconds between two rounds, and between two reads, of a retry that a test starts. */
const every = 5;
/** Until the timer of the retry has run once more: of two timers as long as each other, the one set first runs first. */
const nextTimer = () => new Promise((resolve) => setTimeout(resolve, every));
async function until(what: string, reached: () => boolean) {
  const end = Date.now() + 15_000;
  while (!reached()) {
    assert.ok(Date.now() < end, 'not reached in time: ' + what);
    await nextTimer();
  }
}

/** Moves the clock of a started retry on, a few minutes at a time, and has the changes of each tenant read every time. */
async function advance({ sync, pass }: ReturnType<typeof server>, tenantIds: readonly string[], minutes: number) {
  for (let left = minutes; left > 0; left -= 3) {
    pass(Math.min(left, 3) * minute);
    for (const tenantId of tenantIds) await until('a read of ' + tenantId, () => sync.late.unreadMs(tenantId, 0) === 0);
  }
  await nextTimer();
}

/** Until a change of the tenant was read while it waits: it counts as waiting from then on, so only then the clock moves on. */
const waitingRead = ({ sync }: ReturnType<typeof server>, tenantId: string) => until('a read of the change that waits',
  () => (sync.late.longestMs(tenantId) ?? 0) > 0);

/** Until `release`, a push of this tenant does not come back. */
function holdPushes(fga: ReturnType<typeof withFaults>, tenantId: string) {
  const inner = { ...fga };
  let release: () => void = () => undefined, isHeld = false;
  const released = new Promise<void>((resolve) => { release = resolve; });
  fga.syncFence = async (tenant, type, id) => {
    if (tenant === tenantId) {
      isHeld = true;
      await released;
    }
    return inner.syncFence(tenant, type, id);
  };
  return { release, held: () => isHeld };
}

/** Until `release`, the only connection of `own` is taken, so whoever asks for one waits. */
function takeConnection(own: ReturnType<typeof openDb>) {
  let release: () => void = () => undefined, isTaken = false;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const done = own.transaction().execute(async (tx) => {
    await sql`select 1`.execute(tx);
    isTaken = true;
    await released;
  });
  return { release, done, taken: () => isTaken };
}

/** Until the answer is called, every transaction of `own` fails at once. To close `own` is not enough: closed before its
 *  first use, it still opens connections. */
function failTransactions(own: ReturnType<typeof openDb>) {
  const transaction = own.transaction.bind(own);
  own.transaction = () => { throw new Error('the database does not answer'); };
  return () => { own.transaction = transaction; };
}

void test('a change is late after five minutes and until the permission service takes it; the log says both once', async () => {
  const { tenantId } = await workspace();
  const { sync, fga, lines, pass } = server([]);
  const look = () => sync.late.look(tenantId);
  assert.equal(sync.late.health(), 'unknown', 'before the first look');
  fga.failWrites = true;
  await sync.markPendingCommitted(tenantId, channel);
  await look();
  assert.deepEqual(sync.late.late(tenantId), { count: 0, since: null });
  assert.equal(sync.late.health(), 'ok');
  pass(lateAfterMs - minute);
  await look();
  assert.equal(sync.late.late(tenantId).count, 0, 'four minutes are not late');
  assert.deepEqual(lines, []);

  pass(minute);
  assert.equal(await sync.reconcile(tenantId), false, 'control: still refused');
  lines.length = 0;
  await look();
  await look();
  const late = sync.late.late(tenantId);
  assert.equal(late.count, 1, 'five minutes are late');
  assert.ok(near(late.since, lateAfterMs), 'since the change was made');
  assert.equal(sync.late.health(), 'late');
  assert.deepEqual(lines, ['[authz] permission changes wait for more than 5 minutes: channel 1']);

  fga.failWrites = false;
  assert.equal(await sync.reconcile(tenantId), true);
  lines.length = 0;
  await look();
  await look();
  assert.deepEqual(sync.late.late(tenantId), { count: 0, since: null }, 'taken: not late any more');
  assert.equal(sync.late.health(), 'ok');
  assert.deepEqual(lines, ['[authz] no permission change is late any more']);
});

void test('an object that keeps changing while nothing of it is taken is late all the same; once taken it starts anew', async () => {
  const { tenantId } = await workspace();
  const { sync, pass } = server([]);
  const change = async () => {
    await sync.markPendingCommitted(tenantId, channel);
    await sync.late.look(tenantId);
  };
  await change();
  for (let passed = 0; passed < lateAfterMs; passed += minute) {
    assert.equal(sync.late.late(tenantId).count, 0);
    pass(minute);
    await change();
  }
  const late = sync.late.late(tenantId);
  assert.equal(late.count, 1, 'the newest change is seconds old, the first one five minutes');
  assert.ok(near(late.since, lateAfterMs));

  assert.equal(await sync.flush(tenantId, [channel]), true);
  await change();
  assert.equal(sync.late.late(tenantId).count, 0, 'the new change has not waited long');
});

void test('a start remembers how long a change has waited, though it marks everything again', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const { sync, fga, lines } = server([]);
  await sync.markPendingCommitted(tenantId, channel);
  await waitedFor(tenantId, channel, 7 * minute);
  fga.failWrites = true;
  const age = async () => Number((await sql<{ ms: string }>`select extract(epoch from clock_timestamp() - updated_at) * 1000 as ms
    from authz_sync where tenant_id = ${tenantId} and object_type = 'channel' and object_id = ${channel.id}`.execute(admin)).rows.at(0)?.ms);
  const before = await versionOf(tenantId, channel);
  sync.start([tenantId], 60 * minute, 60 * minute);
  try {
    // The store is asked for after everything is marked.
    while (!lines.includes('[authz] store unavailable; will retry')) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    await sync.stop();
  }
  assert.ok(await versionOf(tenantId, channel) > before, 'control: the start marked it again');
  // A later change gives the row a new time: from here on only what the start read says how long it has waited.
  await sync.markPendingCommitted(tenantId, channel);
  assert.ok(await age() < minute, 'control: the row has a new time');
  await sync.late.look(tenantId);
  const late = sync.late.late(tenantId);
  assert.equal(late.count, 1, 'only the channel: the company was marked just now');
  assert.ok(near(late.since, 7 * minute));
});

void test('the time a change has waited goes on after each new start of the server', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  await server([]).sync.markPendingCommitted(tenantId, channel);
  await waitedFor(tenantId, channel, 7 * minute);
  // Two servers one after the other, each a new one that cannot make the store.
  for (let start = 1; start <= 2; start++) {
    const before = await versionOf(tenantId, channel);
    const { sync, fga, lines } = server([]);
    fga.failWrites = true;
    sync.start([tenantId], 60 * minute);
    try {
      await until('the store is asked for', () => lines.includes('[authz] store unavailable; will retry'));
    } finally {
      await sync.stop();
    }
    assert.ok(await versionOf(tenantId, channel) > before, 'control: the start marked it again');
  }
  const { sync } = server([]);
  await sync.late.look(tenantId);
  const late = sync.late.late(tenantId);
  assert.equal(late.count, 1, 'only the channel: the company was marked just now');
  assert.ok(near(late.since, 7 * minute));
});

void test('a change of the company that waited before a start is not waited for by requests after it', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const company: AuthzObject = { type: 'tenant', id: tenantId };
  await server([]).sync.markPendingCommitted(tenantId, company);
  await waitedFor(tenantId, company, 7 * minute);
  const before = await versionOf(tenantId, company);
  const { sync, fga, lines } = server([]);
  fga.failWrites = true;
  sync.start([tenantId], 60 * minute);
  try {
    await until('the store is asked for', () => lines.includes('[authz] store unavailable; will retry'));
  } finally {
    await sync.stop();
  }
  assert.ok(await versionOf(tenantId, company) > before, 'control: the start marked it again');
  await sync.awaitTenantSynced(tenantId);
  assert.equal(lines.filter((line) => /^\[authz\] pending for \d+ ms \(sync stuck\); not waiting$/.test(line)).length, 1);
});

/** Thirty days in milliseconds. */
const thirtyDays = 30 * 24 * 60 * minute;

void test('a company that has waited thirty days is confirmed by the next rebuild', async () => {
  const { tenantId } = await workspace();
  const company: AuthzObject = { type: 'tenant', id: tenantId };
  const { sync } = server([]);
  await sync.markPendingCommitted(tenantId, company);
  await waitedFor(tenantId, company, thirtyDays);
  assert.equal(await sync.rebuild(tenantId), true);
});

void test('a request after a start goes on when the company has waited thirty days', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const company: AuthzObject = { type: 'tenant', id: tenantId };
  await server([]).sync.markPendingCommitted(tenantId, company);
  await waitedFor(tenantId, company, thirtyDays);
  const { sync, fga, lines } = server([]);
  fga.failWrites = true;
  sync.start([tenantId], 60 * minute);
  try {
    await until('the store is asked for', () => lines.includes('[authz] store unavailable; will retry'));
  } finally {
    await sync.stop();
  }
  await assert.doesNotReject(sync.awaitTenantSynced(tenantId));
});

void test('a row that was confirmed before a start has not waited after it', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const company: AuthzObject = { type: 'tenant', id: tenantId };
  await server([]).sync.markPendingCommitted(tenantId, channel);
  await sql`update authz_sync set synced_version = version where tenant_id = ${tenantId}`.execute(admin);
  await waitedFor(tenantId, company, 7 * minute);
  await waitedFor(tenantId, channel, 7 * minute);
  const before = await versionOf(tenantId, channel);
  const { sync, fga, lines } = server([]);
  fga.failWrites = true;
  sync.start([tenantId], 60 * minute);
  try {
    await until('the store is asked for', () => lines.includes('[authz] store unavailable; will retry'));
  } finally {
    await sync.stop();
  }
  assert.ok(await versionOf(tenantId, channel) > before, 'control: the start marked it again');
  const reader = server([]).sync;
  await reader.late.look(tenantId);
  assert.equal(reader.late.late(tenantId).count, 0);
});

/** The permission service confirms the channel after the start has read what waits and before it marks. */
class ConfirmedMeanwhile extends TestAuthzSync {
  override async markPending(tx: Parameters<TestAuthzSync['markPending']>[0], tenantId: string, objects: readonly AuthzObject[]) {
    await sql`update authz_sync set synced_version = version, updated_at = clock_timestamp()
      where tenant_id = ${tenantId} and object_type = ${channel.type} and object_id = ${channel.id}`.execute(admin);
    await super.markPending(tx, tenantId, objects);
  }
}

void test('a change confirmed while the start marks does not get its earlier time back', async () => {
  const { tenantId } = await workspace();
  const { sync } = server([]);
  await sync.markPendingCommitted(tenantId, channel);
  await waitedFor(tenantId, channel, 7 * minute);
  const fga = withFaults(memoryAuthz());
  fga.failWrites = true;
  assert.equal(await new ConfirmedMeanwhile(db, fga, () => undefined, { retry }).rebuild(tenantId), false, 'control: nothing is pushed');
  await sync.late.look(tenantId);
  assert.equal(sync.late.late(tenantId).count, 0, 'the change marked after that confirmation has not waited long');
});

void test('the admin is told how many and since when, also when the permission service does not answer; others are not', async () => {
  const [here, there] = [await workspace(), await workspace()];
  const { sync, fga, get } = server([here, there]);
  const company = { type: 'tenant', id: here.tenantId } as const;
  await sync.markPendingCommitted(here.tenantId, company);
  await sync.markPendingCommitted(here.tenantId, channel);
  await waitedFor(here.tenantId, company, 6 * minute);
  await waitedFor(here.tenantId, channel, 9 * minute);
  await sync.markPendingCommitted(there.tenantId, channel);
  fga.down = true;
  await sync.late.look(here.tenantId);
  await sync.late.look(there.tenantId);
  assert.equal((await get(memberApiPaths.members, here.boss)).status, 503, 'control: the people list needs the permission service');
  assert.equal((await get(agentApiPaths.me, here.boss)).status, 503, 'control: so does what I may do');
  // A page opened now still learns who the admin is, and with that whom to tell.
  for (const reader of [here.boss, here.other]) {
    const settings = await get(memberApiPaths.tierSettings, reader);
    assert.equal(settings.status, 200, JSON.stringify(settings.json));
    assert.equal(tierSettings.parse(settings.json).admin_user_id, here.boss);
  }

  const told = await get(workspaceApiPaths.lateChanges, here.boss);
  assert.equal(told.status, 200, JSON.stringify(told.json));
  const { count, since } = lateChanges.parse(told.json);
  assert.equal(count, 2);
  assert.ok(since && near(new Date(since), 9 * minute), 'the one that waits the longest');
  const refused = await get(workspaceApiPaths.lateChanges, here.other);
  assert.equal(refused.status, 403, 'a core member who is not the admin');
  assert.ok(!JSON.stringify(refused.json).includes('count'));
  assert.equal((await get(workspaceApiPaths.lateChanges)).status, 401, 'nobody signed in');
  assert.deepEqual(await get(workspaceApiPaths.lateChanges, there.boss), { status: 200, json: { count: 0, since: null } },
    'another workspace: only its own');
});

void test('the operator is told that changes are late, without numbers or names, and the health check only says that the server runs', async () => {
  const { tenantId } = await workspace();
  const { sync, get } = server([]);
  const says = async (permissions: string) => {
    assert.deepEqual(await get('/health/permissions'), { status: 200, json: { permissions } });
    assert.deepEqual(await get('/health'), { status: 200, json: { status: 'ok' } }, 'nothing about permissions: ' + permissions);
  };
  await says('unknown');
  await sync.markPendingCommitted(tenantId, channel);
  await sync.late.look(tenantId);
  await says('ok');
  await waitedFor(tenantId, channel, lateAfterMs + minute);
  await sync.late.look(tenantId);
  await says('late');
  assert.equal((await get('/api/health/permissions')).status, 401, 'not among the paths a proxy hands on');
});

void test('when the database cannot be read the operator is told so, and the admin keeps the last answer', async () => {
  const { tenantId } = await workspace();
  const own = openDb(url);
  const { sync, lines } = server([], own);
  try {
    await sync.markPendingCommitted(tenantId, channel);
    await waitedFor(tenantId, channel, 6 * minute);
    await sync.late.look(tenantId);
    assert.equal(sync.late.health(), 'late', 'control');
  } finally {
    await own.destroy();
  }
  await sync.late.look(tenantId);
  assert.equal(sync.late.health(), 'unknown');
  assert.equal(sync.late.late(tenantId).count, 1);
  assert.equal(lines.at(-1), '[authz] could not read which permission changes wait');
});

void test('on-call is told of a tenant once a change of it has waited for ten minutes, also when nothing waits behind it', async () => {
  const { tenantId } = await workspace();
  const { sync, fga, alerts, pass } = server([]);
  fga.failWrites = true;
  await sync.markPendingCommitted(tenantId, channel);
  await sync.lookAt(tenantId);
  pass(9 * minute);
  assert.equal(await sync.reconcile(tenantId), false, 'control: refused');
  await sync.lookAt(tenantId);
  assert.deepEqual(alerts, [], 'nine minutes');
  pass(minute);
  await sync.lookAt(tenantId);
  assert.deepEqual(alerts, [waits(tenantId, 10)]);
});

void test('on-call is told again every sixty minutes while a change waits, and from ten minutes again after all were taken', async () => {
  const { tenantId } = await workspace();
  const { sync, alerts, pass } = server([]);
  await sync.markPendingCommitted(tenantId, channel);
  const told = [waits(tenantId, 10)];
  await sync.lookAt(tenantId);
  pass(10 * minute);
  await sync.lookAt(tenantId);
  await sync.lookAt(tenantId);
  assert.deepEqual(alerts, told, 'once');
  pass(59 * minute);
  await sync.lookAt(tenantId);
  assert.deepEqual(alerts, told, '59 minutes after the notice');
  pass(minute);
  await sync.lookAt(tenantId);
  told.push(waits(tenantId, 70));
  assert.deepEqual(alerts, told, '60 minutes after the notice');

  assert.equal(await sync.reconcile(tenantId), true);
  await sync.lookAt(tenantId);
  await sync.markPendingCommitted(tenantId, channel);
  await sync.lookAt(tenantId);
  pass(9 * minute);
  await sync.lookAt(tenantId);
  assert.deepEqual(alerts, told, 'the new change has waited nine minutes');
  pass(minute);
  await sync.lookAt(tenantId);
  assert.deepEqual(alerts, [...told, waits(tenantId, 10)], 'ten minutes: told though the last notice is not an hour old');
});

void test('a read that fails does not have on-call told again of a change that still waits', async () => {
  const { tenantId } = await workspace();
  const own = openDb(url);
  const { sync, alerts, pass } = server([], own);
  try {
    await sync.markPendingCommitted(tenantId, channel);
    await sync.lookAt(tenantId);
    pass(10 * minute);
    await sync.lookAt(tenantId);
    assert.deepEqual(alerts, [waits(tenantId, 10)], 'control: told');
    const answerAgain = failTransactions(own);
    await sync.lookAt(tenantId);
    assert.equal(sync.late.health(), 'unknown', 'control: not read');
    answerAgain();
    await sync.lookAt(tenantId);
    assert.equal(sync.late.health(), 'late', 'control: read again');
    assert.deepEqual(alerts, [waits(tenantId, 10)], 'told a moment ago');
  } finally {
    await own.destroy();
  }
});

void test('a round that throws keeps neither the next tenant from its round nor on-call from being told', { timeout: 60_000 }, async () => {
  const [{ tenantId: here }, { tenantId: there }] = [await workspace(), await workspace()];
  const home = server([]), { sync, alerts } = home;
  const reconcile = sync.reconcile.bind(sync);
  let rounds = 0;
  sync.reconcile = (tenantId) => {
    if (tenantId === here) return Promise.reject(new Error('the round of this tenant fails'));
    rounds += 1;
    return reconcile(tenantId);
  };
  sync.start([here, there], every, every);
  try {
    // The first is the one at the start.
    await until('two more rounds of the other tenant', () => rounds >= 3);
    await waitingRead(home, here);
    await advance(home, [here, there], 9);
    assert.deepEqual(alerts, []);
    await advance(home, [here, there], 1);
    await until('the notice', () => alerts.length > 0);
    assert.deepEqual(alerts, [waits(here, 10)]);
  } finally {
    await sync.stop();
  }
});

void test('on-call is told of what waits while the store cannot be made', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const home = server([]), { sync, fga, lines, alerts } = home;
  fga.failWrites = true;
  sync.start([tenantId], every, every);
  try {
    await until('the start asks for the store', () => lines.includes('[authz] store unavailable; will retry'));
    await waitingRead(home, tenantId);
    await advance(home, [tenantId], 9);
    assert.deepEqual(alerts, []);
    await advance(home, [tenantId], 1);
    await until('the notice', () => alerts.length > 0);
    assert.deepEqual(alerts, [waits(tenantId, 10)]);
  } finally {
    await sync.stop();
  }
});

void test('on-call is told of what waits while a push does not come back', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const home = server([]), { sync, fga, alerts } = home;
  const { release, held } = holdPushes(fga, tenantId);
  sync.start([tenantId], every, every);
  try {
    await until('the push', held);
    await waitingRead(home, tenantId);
    await advance(home, [tenantId], 9);
    assert.deepEqual(alerts, []);
    await advance(home, [tenantId], 1);
    await until('the notice', () => alerts.length > 0);
    assert.deepEqual(alerts, [waits(tenantId, 10)]);
  } finally {
    release();
    await sync.stop();
  }
});

void test('while a push of one tenant does not come back, on-call is told of another only when a change of it waits', { timeout: 60_000 }, async () => {
  const [{ tenantId: here }, { tenantId: there }] = [await workspace(), await workspace()];
  const home = server([]), { sync, fga, lines, alerts } = home, both = [here, there];
  sync.start(both, every, every);
  let release: () => void = () => undefined;
  try {
    await until('both are confirmed', () => lines.filter((line) => line.startsWith('[authz] tenant confirmed')).length === 2);
    const pushes = holdPushes(fga, here);
    release = pushes.release;
    await sync.markPendingCommitted(here, channel);
    await until('the push', pushes.held);
    await waitingRead(home, here);
    await advance(home, both, 10);
    await until('the notice', () => alerts.length > 0);
    await advance(home, both, 5);
    assert.deepEqual(alerts, [waits(here, 10)], 'nothing of the other one waits');
    await sync.markPendingCommitted(there, channel);
    await waitingRead(home, there);
    await advance(home, both, 10);
    await until('the other notice', () => alerts.length > 1);
    assert.deepEqual(alerts, [waits(here, 10), waits(there, 10)]);
  } finally {
    release();
    await sync.stop();
  }
});

void test('a change under way on an agent is not told of while nothing waits long, and is once the agent waited for ten minutes', async () => {
  const { tenantId } = await workspace();
  const { sync, alerts, pass } = server([]);
  const agent = { type: 'agent', id: newId('agt') } as const;
  await sync.withAgentHeld(tenantId, agent.id, async () => {
    await sync.lookAt(tenantId);
    pass(10 * minute);
    assert.equal(await sync.reconcile(tenantId), false, 'control: the round says that a change is under way');
    await sync.lookAt(tenantId);
    assert.deepEqual(alerts, [], 'nothing waits');
    await sync.markPendingCommitted(tenantId, agent);
    await sync.lookAt(tenantId);
    pass(10 * minute);
    await sync.lookAt(tenantId);
    assert.deepEqual(alerts, [waits(tenantId, 10)]);
  });
});

void test('on-call is told once the changes of a tenant could not be read for ten minutes, though no read comes back', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const own = openDb(url, undefined, { max: 1 });
  const { sync, alerts, pass } = server([], own);
  const { release, done, taken } = takeConnection(own);
  try {
    await until('the connection is taken', taken);
    sync.start([tenantId], every, every);
    pass(9 * minute);
    await nextTimer();
    await nextTimer();
    assert.deepEqual(alerts, [], 'nine minutes');
    pass(minute);
    await until('the notice', () => alerts.length > 0);
    pass(59 * minute);
    await nextTimer();
    await nextTimer();
    assert.deepEqual(alerts, [unread(tenantId, 10)], '59 minutes after the notice');
    pass(minute);
    await until('the next notice', () => alerts.length > 1);
    assert.deepEqual(alerts, [unread(tenantId, 10), unread(tenantId, 70)]);
  } finally {
    release();
    await done;
    await sync.stop();
    await own.destroy();
  }
});

void test('the on-call channel gets the totals of the workspaces with a change that waits, without the one that was taken', { timeout: 60_000 }, async () => {
  const [{ tenantId: first }, { tenantId: other }] = [await workspace(), await workspace()];
  const notices: OnCallNotice[] = [];
  // It never answers, and no look here waits for it.
  const { sync, fga, alerts, pass } = server([], undefined, undefined, (notice) => {
    notices.push({ ...notice, longestWaitMs: Math.floor(notice.longestWaitMs / minute) * minute });
    return new Promise(() => undefined);
  });
  const look = async (tenantId: string) => {
    const ended = await Promise.race([
      sync.lookAt(tenantId).then(() => 'the look ended'),
      new Promise((resolve) => setTimeout(() => { resolve('the look still waits after five seconds'); }, 5000).unref()),
    ]);
    assert.equal(ended, 'the look ended');
  };
  fga.failWrites = true;
  await sync.markPendingCommitted(first, channel);
  await look(first);
  pass(30 * minute);
  await sync.markPendingCommitted(other, channel);
  await look(other);
  assert.deepEqual(notices, [], 'control: nothing was told yet');
  pass(10 * minute);
  await look(other);
  assert.deepEqual(notices, [{ workspaces: 2, objects: 0, longestWaitMs: 40 * minute }]);
  fga.failWrites = false;
  assert.equal(await sync.reconcile(first), true, 'control: taken');
  pass(60 * minute);
  await look(first);
  assert.equal(notices.length, 1, 'a look that tells nothing');
  await look(other);
  assert.deepEqual(notices.slice(1), [{ workspaces: 1, objects: 0, longestWaitMs: 70 * minute }]);
  assert.deepEqual(alerts, [waits(other, 10), waits(other, 70)], 'control: the log names the workspace');
});

void test('the on-call channel is also told when the changes of a tenant could not be read, though no round comes back', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const own = openDb(url, undefined, { max: 1 }), notices: OnCallNotice[] = [];
  const { sync, alerts, pass } = server([], own, undefined, (notice) => { notices.push(notice); });
  const { release, done, taken } = takeConnection(own);
  try {
    await until('the connection is taken', taken);
    sync.start([tenantId], every, every);
    pass(10 * minute);
    await until('the notice in the log', () => alerts.length > 0);
    await nextTimer();
    assert.deepEqual(notices, [{ workspaces: 1, objects: 0, longestWaitMs: 10 * minute }]);
  } finally {
    release();
    await done;
    await sync.stop();
    await own.destroy();
  }
});

void test('on-call is told of the tenant whose reads fail and not of the one that is read', { timeout: 60_000 }, async () => {
  const { tenantId: here } = await workspace();
  // Postgres takes no text with this character, so every query that names this one fails at once.
  const there = newId('tnt') + '\0';
  const home = server([]), { sync, alerts, lines } = home;
  sync.start([here, there], every, every);
  try {
    // The rebuilds run one after the other, so once the second one fails nothing of the first is left to mark or to push.
    await until('the first one is confirmed', () => lines.some((line) => line.startsWith('[authz] tenant confirmed')));
    await until('the rebuild of the other one fails', () => lines.some((line) => line.startsWith('[authz] rebuild failed')));
    await advance(home, [here], 9);
    assert.ok(lines.includes(notRead), 'control: the other one is not read');
    assert.deepEqual(alerts, []);
    await advance(home, [here], 1);
    await until('the notice', () => alerts.length > 0);
    assert.deepEqual(alerts, [unread(there, 10)]);
  } finally {
    await sync.stop();
  }
});

void test('the time without a read, and what on-call was told, begin anew with every start', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const own = openDb(url);
  failTransactions(own);
  const { sync, lines, alerts, pass } = server([], own);
  sync.start([tenantId], every, every);
  try {
    pass(9 * minute);
    await nextTimer();
    await nextTimer();
    await sync.stop();
    assert.ok(lines.includes(notRead), 'control: a read fails');
    sync.start([tenantId], every, every);
    pass(9 * minute);
    await nextTimer();
    await nextTimer();
    assert.deepEqual(alerts, [], 'nine minutes after the second start');
    pass(minute);
    await until('the notice', () => alerts.length > 0);
    await sync.stop();
    sync.start([tenantId], every, every);
    pass(10 * minute);
    await until('the notice after the third start', () => alerts.length > 1);
    assert.deepEqual(alerts, [unread(tenantId, 10), unread(tenantId, 10)]);
  } finally {
    await sync.stop();
    await own.destroy();
  }
});

void test('what was read before a start does not count for the time without a read after it', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const own = openDb(url);
  const { sync, alerts, pass } = server([], own);
  sync.start([tenantId], every, every);
  try {
    await until('a read', () => sync.late.health() === 'ok');
    await sync.stop();
    pass(20 * minute);
    failTransactions(own);
    sync.start([tenantId], every, every);
    pass(9 * minute);
    await nextTimer();
    await nextTimer();
    assert.deepEqual(alerts, [], 'nine minutes after the second start');
    pass(minute);
    await until('the notice', () => alerts.length > 0);
    assert.deepEqual(alerts, [unread(tenantId, 10)]);
  } finally {
    await sync.stop();
    await own.destroy();
  }
});

void test('when on-call cannot be told of what waits, was not read or was not marked, the log says it and the next notice still comes', { timeout: 60_000 }, async () => {
  const [{ tenantId }, { tenantId: other }] = [await workspace(), await workspace()];
  const cannot = () => { throw new Error('the on-call service is down'); };
  const failed = ' (the on-call notice could not be sent)';
  const waiting = server([], undefined, cannot);
  await waiting.sync.markPendingCommitted(tenantId, channel);
  await waiting.sync.lookAt(tenantId);
  waiting.pass(10 * minute);
  await waiting.sync.lookAt(tenantId);
  assert.ok(waiting.lines.includes(waits(tenantId, 10) + failed), JSON.stringify(waiting.lines));

  const marking = server([], undefined, cannot);
  marking.sync.markPending = () => Promise.reject(new Error('the marks are refused'));
  marking.sync.start([other], every, every);
  try {
    await advance(marking, [other], 10);
    await until('the notice of the rebuild', () => marking.lines.includes(unmarked(other, 10) + failed));
    await advance(marking, [other], 60);
    await until('its next notice', () => marking.lines.includes(unmarked(other, 70) + failed));
  } finally {
    await marking.sync.stop();
  }

  const own = openDb(url);
  failTransactions(own);
  const { sync, lines, pass } = server([], own, cannot);
  sync.start([tenantId], every, every);
  try {
    pass(10 * minute);
    await until('the first notice', () => lines.includes(unread(tenantId, 10) + failed));
    assert.ok(lines.includes(notRead), 'control: a read fails');
    pass(60 * minute);
    await until('the next notice', () => lines.includes(unread(tenantId, 70) + failed));
  } finally {
    await sync.stop();
    await own.destroy();
  }
});

void test('on-call is told when the rebuild at the start has not marked the objects for ten minutes, and every sixty minutes after', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const home = server([]), { sync, lines, alerts } = home;
  sync.markPending = () => Promise.reject(new Error('the marks are refused'));
  sync.start([tenantId], every, every);
  try {
    await until('the rebuild fails', () => lines.some((line) => line.startsWith('[authz] rebuild failed')));
    await advance(home, [tenantId], 9);
    assert.deepEqual(alerts, []);
    await advance(home, [tenantId], 1);
    await until('the notice', () => alerts.length > 0);
    await advance(home, [tenantId], 59);
    assert.deepEqual(alerts, [unmarked(tenantId, 10)], '59 minutes after the notice');
    await advance(home, [tenantId], 1);
    await until('the next notice', () => alerts.length > 1);
    assert.deepEqual(alerts, [unmarked(tenantId, 10), unmarked(tenantId, 70)]);
  } finally {
    await sync.stop();
  }
});

void test('a rebuild that has marked the objects is not told of, however long the retry runs', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const home = server([]), { sync, lines, alerts } = home;
  sync.start([tenantId], every, every);
  try {
    await until('the tenant is confirmed', () => lines.some((line) => line.startsWith('[authz] tenant confirmed')));
    await until('nothing waits', () => sync.late.longestMs(tenantId) === 0);
    await advance(home, [tenantId], 12);
    assert.deepEqual(alerts, []);
  } finally {
    await sync.stop();
  }
});

void test('on-call is told of a tenant whose rebuild waits behind that of another', { timeout: 60_000 }, async () => {
  const [{ tenantId: here }, { tenantId: there }] = [await workspace(), await workspace()];
  const home = server([]), { sync, fga, alerts } = home, both = [here, there];
  const { release, held } = holdPushes(fga, here);
  sync.start(both, every, every);
  try {
    await until('the push', held);
    await waitingRead(home, here);
    await advance(home, both, 9);
    assert.deepEqual(alerts, []);
    await advance(home, both, 1);
    await until('both notices', () => alerts.length > 1);
    // The first has marked its objects, and they wait.
    assert.deepEqual(alerts.toSorted(), [waits(here, 10), unmarked(there, 10)].toSorted());
  } finally {
    release();
    await sync.stop();
  }
});

void test('while the marks of one tenant do not come back, on-call is told of its rebuild and of the one behind it', { timeout: 60_000 }, async () => {
  const [{ tenantId: here }, { tenantId: there }] = [await workspace(), await workspace()];
  const home = server([]), { sync, alerts } = home, both = [here, there];
  const mark = sync.markPending.bind(sync);
  let release: () => void = () => undefined, isHeld = false;
  const released = new Promise<void>((resolve) => { release = resolve; });
  sync.markPending = async (tx, tenantId, objects) => {
    if (tenantId === here) {
      isHeld = true;
      await released;
    }
    await mark(tx, tenantId, objects);
  };
  sync.start(both, every, every);
  try {
    await until('the marks', () => isHeld);
    await advance(home, both, 9);
    assert.deepEqual(alerts, []);
    await advance(home, both, 1);
    await until('both notices', () => alerts.length > 1);
    assert.deepEqual(alerts, [unmarked(here, 10), unmarked(there, 10)]);
  } finally {
    release();
    await sync.stop();
  }
});

void test('while the changes of a tenant cannot be read, on-call is told that and not also of its rebuild', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const own = openDb(url);
  failTransactions(own);
  const { sync, lines, alerts, pass } = server([], own);
  sync.start([tenantId], every, every);
  try {
    await until('the rebuild fails', () => lines.some((line) => line.startsWith('[authz] rebuild failed')));
    pass(10 * minute);
    await until('the notice', () => alerts.length > 0);
    await nextTimer();
    await nextTimer();
    assert.ok(lines.includes(notRead), 'control: a read fails');
    assert.deepEqual(alerts, [unread(tenantId, 10)]);
  } finally {
    await sync.stop();
    await own.destroy();
  }
});

void test('once the changes of a tenant are read again, on-call is told at once of a rebuild that has not marked its objects', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const own = openDb(url, undefined, { max: 1 });
  const { sync, alerts, pass } = server([], own);
  sync.markPending = () => Promise.reject(new Error('the marks are refused'));
  const { release, done, taken } = takeConnection(own);
  try {
    await until('the connection is taken', taken);
    sync.start([tenantId], every, every);
    pass(10 * minute);
    await until('the notice', () => alerts.length > 0);
    assert.deepEqual(alerts, [unread(tenantId, 10)]);
    release();
    await until('the notice of the rebuild', () => alerts.length > 1);
    assert.deepEqual(alerts, [unread(tenantId, 10), unmarked(tenantId, 10)]);
  } finally {
    release();
    await done;
    await sync.stop();
    await own.destroy();
  }
});

void test('the time a rebuild has for its marks begins anew with every start', { timeout: 60_000 }, async () => {
  const { tenantId } = await workspace();
  const home = server([]), { sync, lines, alerts } = home;
  sync.start([tenantId], every, every);
  try {
    await until('the tenant is confirmed', () => lines.some((line) => line.startsWith('[authz] tenant confirmed')));
    await sync.stop();
    sync.markPending = () => Promise.reject(new Error('the marks are refused'));
    home.pass(9 * minute);
    sync.start([tenantId], every, every);
    await advance(home, [tenantId], 9);
    assert.deepEqual(alerts, [], 'nine minutes after the second start');
    await advance(home, [tenantId], 1);
    await until('the notice', () => alerts.length > 0);
    assert.deepEqual(alerts, [unmarked(tenantId, 10)], 'the rebuild of the first start does not count for the second');
  } finally {
    await sync.stop();
  }
});

void test('the times before on-call is told of a tenant, and told again, are whole numbers of 1 or more', () => {
  const make = (options: UnfinishedOptions) => () => new TestAuthzSync(db, memoryAuthz(), () => undefined, { ...options, retry });
  for (const value of [0, 1.5]) {
    assert.throws(make({ alertUnfinishedAfterMs: value }), /alertUnfinishedAfterMs must be a whole number of 1 or more/, String(value));
    assert.throws(make({ repeatUnfinishedMs: value }), /repeatUnfinishedMs must be a whole number of 1 or more/, String(value));
  }
  assert.doesNotThrow(make({ alertUnfinishedAfterMs: 1, repeatUnfinishedMs: 1 }));
});
