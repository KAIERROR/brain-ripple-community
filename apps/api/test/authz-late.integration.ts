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
import type { AuthzObject } from '../src/authz-sync.ts';
import { openDb } from '../src/db.ts';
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
function server(workspaces: readonly Workspace[], syncDb?: ReturnType<typeof openDb>) {
  let time = 0;
  const lines: string[] = [], fga = withFaults(memoryAuthz());
  const sync = new TestAuthzSync(db, fga, (message) => { lines.push(message); }, { now: () => time, retry, ...(syncDb && { syncDb }) });
  const app = createApp(db, (request) => {
    const userId = request.headers.get('cookie') ?? '';
    const home = workspaces.find(({ boss, other }) => userId === boss || userId === other);
    return Promise.resolve(home ? { tenantId: home.tenantId, userId } : null);
  }, audit, { authzSync: sync });
  const get = async (path: string, userId?: string) => {
    const response = await app.request(path, { headers: userId ? { cookie: userId } : {} });
    return { status: response.status, json: await response.json() as unknown };
  };
  return { sync, fga, lines, get, pass: (ms: number) => { time += ms; } };
}

/** As if the last change of the object was made this long ago. */
const waitedFor = (tenantId: string, { type, id }: AuthzObject, ms: number) => sql`update authz_sync
  set updated_at = clock_timestamp() - make_interval(secs => ${ms / 1000}) where tenant_id = ${tenantId}
  and object_type = ${type} and object_id = ${id}`.execute(admin);
const near = (since: Date | null, ago: number) => since !== null && Math.abs(Date.now() - since.getTime() - ago) < minute;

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
  sync.start([tenantId], 60 * minute);
  try {
    // The store is asked for after everything is marked.
    while (!lines.includes('[authz] store unavailable; will retry')) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    await sync.stop();
  }
  assert.ok(await age() < minute, 'control: the start marked it again');
  await sync.late.look(tenantId);
  const late = sync.late.late(tenantId);
  assert.equal(late.count, 1, 'only the channel: the company was marked just now');
  assert.ok(near(late.since, 7 * minute));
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
