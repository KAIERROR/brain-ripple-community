import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant, type DbTransaction } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const syncUrl = syncDatabaseUrl(process.env);
if (!syncUrl) throw new Error('Run locally or in CI, or set DATABASE_SYNC_URL');
const server = openDb(adminUrl); // only to create and drop the scratch database

const scratch = 'br_s6p101_' + randomUUID().replaceAll('-', '').slice(0, 12);
const inScratch = (value: string) => {
  const next = new URL(value);
  next.pathname = '/' + scratch;
  return next.toString();
};
type Db = ReturnType<typeof openDb>;
let db: Db;
let admin: Db;
let syncDb: Db;
let sync: TestAuthzSync;
const log: string[] = [];

before(async () => {
  await sql.raw('create database ' + scratch).execute(server);
  const migrated = spawnSync(process.execPath, ['--experimental-strip-types', 'src/db-cli.ts', 'migrate'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, DATABASE_MIGRATION_URL: inScratch(adminUrl) },
    encoding: 'utf8',
  });
  assert.equal(migrated.status, 0, migrated.stderr);
  db = openDb(inScratch(url));
  admin = openDb(inScratch(adminUrl));
  syncDb = openDb(inScratch(syncUrl), undefined, { max: 2, name: 'test sync pool' });
  sync = new TestAuthzSync(db, memoryAuthz(), (message) => { log.push(message); }, {
    syncDb, retry: { off: 'this file tests the pending state itself: only its own flush may confirm' },
  });
});
after(async () => {
  await sync.stopRetry();
  await Promise.all([db.destroy(), admin.destroy(), syncDb.destroy()]);
  await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(server);
  await server.destroy();
});

async function world() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p101_' + suffix;
  const core = 'usr_s6p101_core_' + suffix;
  const inner = 'usr_s6p101_inner_' + suffix;
  await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-101 fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-101 fixture', ${tenantId}, now())`
    .execute(admin);
  for (const [id, role, tier] of [[core, 'admin', 'core'], [inner, 'member', 'inner']] as const) {
    await admin.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    await admin.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role, createdAt: new Date() }).execute();
    await sql`insert into member_tiers (tenant_id, user_id, tier) values (${tenantId}, ${id}, ${tier})
      on conflict (tenant_id, user_id) do update set tier = excluded.tier`.execute(admin);
  }
  const agent = 'agt_s6p101_' + suffix;
  await sql`insert into authz_sync (tenant_id, object_type, object_id, version, synced_version)
    values (${tenantId}, 'agent', ${agent}, 3, 3)`.execute(admin);
  const row = async (id = agent, type = 'agent') => (await sql<{ version: string; synced_version: string }>`
    select version, synced_version from authz_sync where tenant_id = ${tenantId} and object_type = ${type} and object_id = ${id}`
    .execute(admin)).rows[0];
  const as = (user: string) => ({ tenantId, userId: user });
  return { tenantId, core, inner, agent, row, as };
}

// What "direct change denied" means: every column of the table, as a member or in no session (the API's system
// transactions), is refused (42501) before PostgreSQL looks at a row. A change to its own value counts too.
// Each title is written out, so a patch's expect-red can name it (scripts/mutations.test.mjs looks for the words).
const updateTests = {
  version: 'S6p-101: the app role cannot UPDATE authz_sync.version (member, core, system)',
  synced_version: 'S6p-101: the app role cannot UPDATE authz_sync.synced_version (member, core, system)',
  object_id: 'S6p-101: the app role cannot UPDATE authz_sync.object_id (member, core, system)',
  object_type: 'S6p-101: the app role cannot UPDATE authz_sync.object_type (member, core, system)',
  tenant_id: 'S6p-101: the app role cannot UPDATE authz_sync.tenant_id (member, core, system)',
  updated_at: 'S6p-101: the app role cannot UPDATE authz_sync.updated_at (member, core, system)',
  agent_lock_xid: 'S6p-118: the app role cannot UPDATE the agent lock transaction',
};
for (const [column, title] of Object.entries(updateTests)) {
  void test(title, async () => {
    const w = await world();
    const query = sql`${sql.raw('update authz_sync set ' + column + ' = ' + column)} where tenant_id = ${w.tenantId}`;
    for (const user of [w.inner, w.core]) {
      await assert.rejects(withSession(db, w.as(user), (tx) => query.execute(tx)), { code: '42501' }, user);
    }
    await assert.rejects(withSystemTenant(db, w.tenantId, (tx) => query.execute(tx)), { code: '42501' }, 'system');
    assert.deepEqual(await w.row(), { version: '3', synced_version: '3' });
  });
}

void test('the app role cannot INSERT, so no row of its own choosing (a made-up synced one) and no ON CONFLICT bump', async () => {
  const w = await world();
  for (const query of [
    sql`insert into authz_sync (tenant_id, object_type, object_id, version, synced_version) values (${w.tenantId}, 'channel', 'chn_made_up', 9, 9)`,
    sql`insert into authz_sync (tenant_id, object_type, object_id) values (${w.tenantId}, 'agent', ${w.agent})
      on conflict (tenant_id, object_type, object_id) do update set version = authz_sync.version + 1`,
  ]) {
    await assert.rejects(withSession(db, w.as(w.core), (tx) => query.execute(tx)), { code: '42501' });
  }
  assert.equal(await w.row('chn_made_up', 'channel'), undefined);
  assert.deepEqual(await w.row(), { version: '3', synced_version: '3' });
});

void test('the normal flow works: any request bumps an object to pending (version + 1, never synced), a new object too', async () => {
  const w = await world();
  await withSession(db, w.as(w.inner), (tx) => sync.markPending(tx, w.tenantId, [{ type: 'agent', id: w.agent }, { type: 'channel', id: 'chn_s6p101_new' }]));
  assert.deepEqual(await w.row(), { version: '4', synced_version: '3' });
  assert.deepEqual(await w.row('chn_s6p101_new', 'channel'), { version: '1', synced_version: '0' });
  // The system transaction (no user) bumps too (markPendingCommitted: kb, agents).
  await sync.markPendingCommitted(w.tenantId, { type: 'agent', id: w.agent });
  assert.deepEqual(await w.row(), { version: '5', synced_version: '3' });
  // Only this workspace's own rows: the function writes the session's workspace and refuses an argument that names another one (next test).
  const other = await world();
  await withSession(db, other.as(other.core), (tx) => sync.markPending(tx, other.tenantId, [{ type: 'agent', id: w.agent }]));
  assert.deepEqual(await w.row(), { version: '5', synced_version: '3' });
  assert.deepEqual(await other.row(w.agent), { version: '1', synced_version: '0' });
  // No workspace in the session: refused, not a row for tenant null.
  await assert.rejects(db.transaction().execute((tx) => sql`select br_authz_mark_pending('tnt_none', 'agent', 'agt_none')`.execute(tx)), { code: '42501' });
});

void test('the core tier confirms the version its own transaction locked', async () => {
  const w = await world();
  await withSession(db, w.as(w.core), (tx) => sync.markPending(tx, w.tenantId, [{ type: 'agent', id: w.agent }])); // version 4
  const core = w.as(w.core);
  const lock = async (tx: DbTransaction, id = w.agent) =>
    (await sql<{ v: string }>`select br_authz_agent_lock(${w.tenantId}, ${id}) as v`.execute(tx)).rows[0]?.v;
  const confirm = (tx: DbTransaction, version: number, id = w.agent) =>
    sql`select br_authz_agent_confirm(${w.tenantId}, ${id}, ${version})`.execute(tx);

  await withSession(db, core, async (tx) => {
    assert.equal(await lock(tx), '4');
    await confirm(tx, 4);
  });
  assert.deepEqual(await w.row(), { version: '4', synced_version: '4' });

  // A row that is not there yet is created pending by the lock, and the version the lock gave is what the confirm stops at.
  await withSession(db, core, async (tx) => {
    assert.equal(await lock(tx, 'agt_s6p101_fresh'), '1');
    await confirm(tx, 1, 'agt_s6p101_fresh');
  });
  assert.deepEqual(await w.row('agt_s6p101_fresh'), { version: '1', synced_version: '1' });
});

void test('confirmation requires the same transaction, agent, and version as the lock', async () => {
  const w = await world();
  const core = w.as(w.core);
  const otherAgent = 'agt_s6p118_other';
  await sync.markPendingCommitted(w.tenantId, { type: 'agent', id: w.agent });
  const lock = (tx: DbTransaction, id = w.agent) => sql`select br_authz_agent_lock(${w.tenantId}, ${id})`.execute(tx);
  const confirm = (tx: DbTransaction, version = 4) => sql`select br_authz_agent_confirm(${w.tenantId}, ${w.agent}, ${version})`.execute(tx);

  await assert.rejects(withSession(db, core, (tx) => confirm(tx)), { code: '42501' });
  await withSession(db, core, (tx) => lock(tx));
  await assert.rejects(withSession(db, core, (tx) => confirm(tx)), { code: '42501' });
  await assert.rejects(withSession(db, core, async (tx) => {
    await lock(tx, otherAgent);
    await confirm(tx);
  }), { code: '42501' });
  for (const version of [3, 5]) {
    await assert.rejects(withSession(db, core, async (tx) => {
      await lock(tx);
      await confirm(tx, version);
    }), { code: '42501' });
  }
  assert.deepEqual(await w.row(), { version: '4', synced_version: '3' });
});

void test('a member cannot confirm a lock that a core member took earlier in the same transaction', async () => {
  const w = await world();
  await sync.markPendingCommitted(w.tenantId, { type: 'agent', id: w.agent }); // version 4, synced 3
  await assert.rejects(withSession(db, w.as(w.core), async (tx) => {
    await sql`select br_authz_agent_lock(${w.tenantId}, ${w.agent})`.execute(tx);
    await sql`select set_config('app.user_id', ${w.inner}, true)`.execute(tx);
    await sql`select br_authz_agent_confirm(${w.tenantId}, ${w.agent}, 4)`.execute(tx);
  }), { code: '42501' });
  assert.deepEqual(await w.row(), { version: '4', synced_version: '3' });
});

void test('below the core tier, and in no session, lock and confirm are refused: nobody else can say "synced"', async () => {
  const w = await world();
  await sync.markPendingCommitted(w.tenantId, { type: 'agent', id: w.agent }); // version 4, synced 3
  for (const query of [sql`select br_authz_agent_lock(${w.tenantId}, ${w.agent})`, sql`select br_authz_agent_confirm(${w.tenantId}, ${w.agent}, 4)`]) {
    await assert.rejects(withSession(db, w.as(w.inner), (tx) => query.execute(tx)), { code: '42501' }, 'inner member');
    await assert.rejects(withSystemTenant(db, w.tenantId, (tx) => query.execute(tx)), { code: '42501' }, 'system, no user');
  }
  // The core member of another workspace cannot confirm this workspace's row either: the tenant is the session's.
  const other = await world();
  await assert.rejects(withSession(db, other.as(other.core), (tx) => sql`select br_authz_agent_confirm(${w.tenantId}, ${w.agent}, 4)`.execute(tx)),
    { code: '42501' }, 'naming the other workspace is refused, not rewritten to the session\'s');
  await assert.rejects(withSession(db, other.as(other.core), (tx) =>
    sql`select br_authz_agent_confirm(${other.tenantId}, ${w.agent}, 4)`.execute(tx)), { code: '42501' });
  assert.deepEqual(await w.row(), { version: '4', synced_version: '3' });
  // The confirm reaches agent rows only.
  await sync.markPendingCommitted(w.tenantId, { type: 'tenant', id: w.tenantId });
  await assert.rejects(withSession(db, w.as(w.core), (tx) =>
    sql`select br_authz_agent_confirm(${w.tenantId}, ${w.tenantId}, 9)`.execute(tx)), { code: '42501' });
  assert.deepEqual(await w.row(w.tenantId, 'tenant'), { version: '1', synced_version: '0' });
});

void test('a permission change answers 503 until the sync role has pushed it; a member cannot mark it synced meanwhile', async () => {
  const w = await world();
  const tenant = { type: 'tenant', id: w.tenantId } as const;
  await sync.markPendingCommitted(w.tenantId, tenant);
  const check = () => withSession(db, w.as(w.inner), (tx) => sync.canJoinPublic(tx, w.as(w.inner), 'chn_s6p101_public'));
  await assert.rejects(check(), AuthzUnavailable);
  // The attempt a member could make before this change: say "synced" themselves.
  await assert.rejects(withSession(db, w.as(w.inner), (tx) => sql`update authz_sync set synced_version = version
    where tenant_id = ${w.tenantId}`.execute(tx)), { code: '42501' });
  await assert.rejects(check(), AuthzUnavailable);
  assert.equal(await sync.flush(w.tenantId, [tenant]), true, log.join('\n'));
  assert.deepEqual(await w.row(w.tenantId, 'tenant'), { version: '1', synced_version: '1' });
  assert.equal(await check(), false, 'no longer 503 once the sync role confirmed');
});

void test('a workspace that is not the session\'s is refused by all three functions, never rewritten to the session\'s', async () => {
  const w = await world();
  const other = await world();
  for (const query of [
    sql`select br_authz_mark_pending(${other.tenantId}, 'agent', ${w.agent})`,
    sql`select br_authz_agent_lock(${other.tenantId}, ${w.agent})`,
    sql`select br_authz_agent_confirm(${other.tenantId}, ${w.agent}, 3)`,
  ]) {
    await assert.rejects(withSession(db, w.as(w.core), (tx) => query.execute(tx)), { code: '42501' });
    await assert.rejects(withSystemTenant(db, w.tenantId, (tx) => query.execute(tx)), { code: '42501' });
  }
  // The TypeScript side passes the tenantId it was given: a caller that names another workspace is refused too.
  await assert.rejects(withSession(db, w.as(w.core), (tx) => sync.markPending(tx, other.tenantId, [{ type: 'agent', id: w.agent }])),
    { code: '42501' });
  assert.deepEqual(await w.row(), { version: '3', synced_version: '3' });
  assert.equal(await other.row(w.agent), undefined);
});

void test('the app role cannot DELETE or TRUNCATE authz_sync (a deleted row reads as synced)', async () => {
  const w = await world();
  for (const query of [sql`delete from authz_sync where tenant_id = ${w.tenantId}`, sql`truncate authz_sync`]) {
    await assert.rejects(withSession(db, w.as(w.core), (tx) => query.execute(tx)), { code: '42501' });
    await assert.rejects(withSystemTenant(db, w.tenantId, (tx) => query.execute(tx)), { code: '42501' });
  }
  assert.deepEqual(await w.row(), { version: '3', synced_version: '3' });
});

void test('the sync role still marks objects pending (the startup rebuild) and confirms them', async () => {
  const w = await world();
  await withSystemTenant(syncDb, w.tenantId, (tx) => sync.markPending(tx, w.tenantId, [{ type: 'agent', id: w.agent }]));
  assert.deepEqual(await w.row(), { version: '4', synced_version: '3' });
  await withSystemTenant(syncDb, w.tenantId, (tx) => sql`update authz_sync set synced_version = version
    where tenant_id = ${w.tenantId} and object_type = 'agent' and object_id = ${w.agent}`.execute(tx));
  assert.deepEqual(await w.row(), { version: '4', synced_version: '4' });
});
