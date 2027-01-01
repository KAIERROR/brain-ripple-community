// Copyright (c) 2026 貝爾科技有限公司
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit, snapshotDailyDigest, verifyAudit } from '@brain-ripple/audit';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';

const appUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATION_URL;
if (!appUrl || !migratorUrl) throw new Error('Set both database URLs to a migrated, seeded test database');
const appDb = openDb(appUrl);
const migrator = openDb(migratorUrl);
const admin = process.env.DATABASE_ADMIN_TEST_URL ? openDb(process.env.DATABASE_ADMIN_TEST_URL) : null;
after(async () => { await Promise.all([appDb.destroy(), migrator.destroy(), admin?.destroy()]); });

async function newTenant() {
  const tenant = 'tnt_' + randomUUID();
  await sql`insert into tenants (id, name) values (${tenant}, 'Audit fixture')`.execute(migrator);
  return tenant;
}

function write(tenantId: string, metadata?: object) {
  return withSession(appDb, { tenantId, userId: 'usr_fixture' }, (tx) => audit.record(tx, {
    tenantId, actorId: 'usr_fixture', action: 'work_item.created', objectId: 'wi_fixture', metadata,
  }));
}

/** The whole chain, read over the connection of the migrations as `src/audit-cli.ts` does. */
const verify = (tenant: string) => withSystemTenant(migrator, tenant, (tx) => verifyAudit(tx, tenant));

void test('20 concurrent audit writes produce one tenant chain with append-only permissions', async () => {
  const tenant = await newTenant();
  const other = await newTenant();
  await Promise.all([write(other), ...Array.from({ length: 20 }, () => write(tenant))]);
  assert.deepEqual(await verify(tenant), { count: 20, firstBreak: null });
  assert.deepEqual(await verify(other), { count: 1, firstBreak: null });
  await assert.rejects(withSystemTenant(appDb, other, (tx) => verifyAudit(tx, tenant)), { code: '42501' });
  for (const statement of ['UPDATE audit_records SET action = action', 'DELETE FROM audit_records', 'TRUNCATE audit_records']) {
    await assert.rejects(withSystemTenant(appDb, tenant, (tx) => sql.raw(statement).execute(tx)), { code: '42501' });
  }
  const snapshot = await withSystemTenant(migrator, tenant, (tx) => snapshotDailyDigest(tx, tenant));
  assert.equal(snapshot.firstBreak, null);
  // The app reads no daily digest; the row the snapshot wrote is there.
  await assert.rejects(withSystemTenant(appDb, tenant, (tx) =>
    sql`select cutoff from audit_daily_digests where tenant_id = ${tenant}`.execute(tx)), { code: '42501' });
  assert.equal(await withSystemTenant(migrator, tenant, async (tx) =>
    (await sql`select cutoff from audit_daily_digests where tenant_id = ${tenant}`.execute(tx)).rows.length), 1);
});

void test('the chain is verified over the connection of the migrations and refused over the connection of the app', async () => {
  const tenant = await newTenant();
  for (let index = 0; index < 3; index++) await write(tenant);
  await assert.rejects(withSystemTenant(appDb, tenant, (tx) => verifyAudit(tx, tenant)), { code: '42501' });
  assert.deepEqual(await verify(tenant), { count: 3, firstBreak: null });
  // One changed record is found, in a transaction that is taken back.
  const rollback = new Error('Rollback of the changed record');
  await assert.rejects(withSystemTenant(migrator, tenant, async (tx) => {
    const changed = (await sql<{ id: string }>`update audit_records set object_id = 'wi_changed'
      where tenant_id = ${tenant} and seq = 2 returning id`.execute(tx)).rows.at(0);
    assert.ok(changed);
    assert.deepEqual((await verifyAudit(tx, tenant)).firstBreak, { id: changed.id, expectedSequence: '2' });
    throw rollback;
  }), (error) => error === rollback);
  assert.deepEqual(await verify(tenant), { count: 3, firstBreak: null });
});

void test('credential-shaped field names and values are rejected before persisting', async () => {
  const tenant = await newTenant();
  for (const metadata of [
    { stage: 'Bearer xxx' },
    { stage: 'sk-fixture_12345678' },
    { cookie: 'fixture' },
    { nested: { api_key: 'fixture' } },
  ]) {
    await assert.rejects(write(tenant, metadata), /Credential (pattern|field) detected/);
  }
  assert.deepEqual(await verify(tenant), { count: 0, firstBreak: null });
});

void test('verification locates the first edited, deleted or reordered record', { skip: !admin }, async () => {
  if (!admin) return;
  const tenant = await newTenant();
  for (let index = 0; index < 4; index++) await write(tenant);
  const ids = (await withSystemTenant(migrator, tenant, (tx) =>
    sql<{ id: string }>`select id from audit_records where tenant_id = ${tenant} order by seq`.execute(tx))).rows;
  const operations: { mutate: (tx: DbTransaction) => Promise<unknown>; id: string }[] = [
    { mutate: (tx) => sql`update audit_records set action = 'decision.created' where tenant_id = ${tenant} and seq = 2`.execute(tx), id: ids[1].id },
    { mutate: (tx) => sql`delete from audit_records where tenant_id = ${tenant} and seq = 2`.execute(tx), id: ids[2].id },
    { mutate: async (tx) => {
      await sql`update audit_records set seq = 99 where tenant_id = ${tenant} and seq = 2`.execute(tx);
      await sql`update audit_records set seq = 2 where tenant_id = ${tenant} and seq = 3`.execute(tx);
      await sql`update audit_records set seq = 3 where tenant_id = ${tenant} and seq = 99`.execute(tx);
    }, id: ids[2].id },
  ];
  const rollback = new Error('Rollback test-only tampering');
  for (const { mutate, id } of operations) {
    await assert.rejects(withSystemTenant(admin, tenant, async (tx) => {
      await mutate(tx);
      assert.deepEqual((await verifyAudit(tx, tenant)).firstBreak, { id, expectedSequence: '2' });
      throw rollback;
    }), (error) => error === rollback);
  }
  assert.deepEqual(await verify(tenant), { count: 4, firstBreak: null });
});
