// Copyright (c) 2026 貝爾科技有限公司
// What the app's own role reads of audit_records, and the number and hash that the next record is written after.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { openDb, withSession, withSystemTenant, type DbTransaction } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

const alice = 'usr_audit_reads_alice';
const bob = 'usr_audit_reads_bob';
const open = ['tenant_id', 'seq'];
const refused = { code: '42501', message: 'permission denied for table audit_records' };

// Only the company: actor_id has no foreign key.
async function company() {
  const tenant = 'tnt_' + randomUUID();
  await sql`insert into tenants (id, name) values (${tenant}, 'Audit reads fixture')`.execute(admin);
  return tenant;
}
const as = <T>(who: string, tenant: string, operation: (tx: DbTransaction) => Promise<T>) =>
  withSession(db, { tenantId: tenant, userId: who }, operation);
const record = (tx: DbTransaction, tenantId: string, actorId: string) =>
  audit.record(tx, { tenantId, actorId, action: 'work_item.created', objectId: 'wi_fixture', metadata: {} });
const write = (who: string, tenant: string) => as(who, tenant, (tx) => record(tx, tenant, who));
const last = async (tx: DbTransaction) => (await sql<{ seq: string; hash: string }>`select seq, hash
  from br_audit_last_record()`.execute(tx)).rows;

/** Every record of the company in order, over the admin connection. */
const stored = async (tenant: string) => (await sql<{ seq: string; actor_id: string; prev_hash: string; hash: string }>`
  select seq, actor_id, prev_hash, hash from audit_records where tenant_id = ${tenant} order by seq`.execute(admin)).rows;
const chain = (tenant: string) => withSystemTenant(admin, tenant, (tx) => verifyAudit(tx, tenant));

void test('the app reads tenant_id and seq of audit_records, and no other column', async () => {
  const tenant = await company();
  await write(alice, tenant);
  await write(alice, tenant);
  const columns = (await sql<{ name: string }>`select attname as name from pg_attribute
    where attrelid = 'audit_records'::regclass and attnum > 0 and not attisdropped order by attnum`.execute(admin)).rows
    .map((row) => row.name);
  const others = columns.filter((name) => !open.includes(name));
  assert.equal(columns.length - others.length, open.length);
  assert.ok(others.includes('hash') && others.includes('metadata'), 'the list comes from the table itself');

  assert.deepEqual((await as(alice, tenant, (tx) => sql`select tenant_id, seq from audit_records order by seq`.execute(tx))).rows,
    [{ tenant_id: tenant, seq: '1' }, { tenant_id: tenant, seq: '2' }]);
  assert.deepEqual((await as(alice, tenant, (tx) => sql`select max(seq) as newest from audit_records
    where tenant_id = ${tenant}`.execute(tx))).rows, [{ newest: '2' }]);

  await assert.rejects(as(alice, tenant, (tx) => sql`select * from audit_records`.execute(tx)), refused, 'every column');
  for (const name of others) {
    await assert.rejects(as(alice, tenant, (tx) => sql`select ${sql.ref(name)} from audit_records`.execute(tx)), refused, name);
    await assert.rejects(as(alice, tenant, (tx) => sql`select seq from audit_records
      where ${sql.ref(name)} is not null`.execute(tx)), refused, name + ' in a condition');
  }
});

void test('tenant_id and seq of audit_records are read within the company only', async () => {
  const [mine, other] = [await company(), await company()];
  await write(alice, mine);
  await write(bob, other);
  await write(bob, other);
  const seen = async (tx: DbTransaction) => (await sql`select tenant_id, seq from audit_records`.execute(tx)).rows;
  assert.deepEqual(await as(alice, mine, seen), [{ tenant_id: mine, seq: '1' }]);
  assert.deepEqual((await as(alice, mine, (tx) => sql`select tenant_id, seq from audit_records
    where tenant_id = ${other}`.execute(tx))).rows, []);
  assert.deepEqual((await as(alice, mine, (tx) => sql`select max(seq) as newest from audit_records
    where tenant_id = ${other}`.execute(tx))).rows, [{ newest: null }]);
});

void test('the app adds an audit record, and gets no hash back from the insert', async () => {
  const tenant = await company();
  const zeros = '0'.repeat(64);
  const insert = (seq: number, returning = sql``) => as(alice, tenant, (tx) => sql`insert into audit_records
    (id, tenant_id, seq, actor_id, action, metadata, recorded_at, prev_hash, hash)
    values (${'aud_' + randomUUID()}, ${tenant}, ${seq}, ${alice}, 'work_item.created', '{}'::jsonb, now(), ${zeros}, ${zeros})
    ${returning}`.execute(tx));
  await insert(1);
  await assert.rejects(insert(2, sql`returning hash`), refused);
  await assert.rejects(insert(2, sql`returning *`), refused);
  assert.deepEqual((await stored(tenant)).map((row) => row.seq), ['1']);
  // The same insert goes in when it asks for nothing back.
  await insert(2);
  assert.deepEqual((await stored(tenant)).map((row) => row.seq), ['1', '2']);
});

void test('br_audit_last_record gives the number and hash of the newest record of the company only', async () => {
  const [mine, other, empty] = [await company(), await company(), await company()];
  await write(alice, mine);
  await write(alice, mine);
  for (let n = 0; n < 3; n++) await write(bob, other);
  const newest = async (tenant: string) => (await stored(tenant)).slice(-1).map(({ seq, hash }) => ({ seq, hash }));
  const [ofMine, ofOther] = [await newest(mine), await newest(other)];
  assert.deepEqual([...ofMine, ...ofOther].map((row) => row.seq), ['2', '3']);
  assert.deepEqual(await as(alice, mine, last), ofMine);
  assert.deepEqual(await as(bob, other, last), ofOther);
  assert.deepEqual(await as(alice, empty, last), []);
  // Sweeps and the sign-in steps write with no signed-in user.
  assert.deepEqual(await withSystemTenant(db, mine, last), ofMine);
});

void test('br_audit_last_record with no company answers with one fixed sentence', async () => {
  for (const operation of [() => db.transaction().execute(last), () => withSystemTenant(db, '', last)]) {
    await assert.rejects(operation(), (error: Error & { code?: string; detail?: string; hint?: string }) => {
      assert.deepEqual([error.code, error.message, error.detail, error.hint], ['42501', 'tenant required', undefined, undefined]);
      return true;
    });
  }
});

void test('br_audit_last_record is volatile and only the app is granted it', async () => {
  const { rows } = await sql`select p.provolatile as volatility, p.prosecdef as definer,
      has_function_privilege('brain_ripple_app', p.oid, 'execute') as app, has_function_privilege('public', p.oid, 'execute') as everyone
    from pg_proc p where p.oid = 'br_audit_last_record()'::regprocedure`.execute(admin);
  assert.deepEqual(rows, [{ volatility: 'v', definer: true, app: true, everyone: false }]);
});

void test('a member writes the first records of a new company one after another, and two in one transaction', async () => {
  const tenant = await company();
  await write(alice, tenant);
  assert.deepEqual((await stored(tenant)).map(({ seq, prev_hash }) => ({ seq, prev_hash })), [{ seq: '1', prev_hash: '0'.repeat(64) }]);
  for (let n = 0; n < 3; n++) await write(alice, tenant);
  await as(alice, tenant, async (tx) => {
    await record(tx, tenant, alice);
    await record(tx, tenant, alice);
  });
  assert.deepEqual(await chain(tenant), { count: 6, firstBreak: null });
});

void test('two members write many records at the same time into one chain', async () => {
  const tenant = await company();
  await Promise.all(Array.from({ length: 20 }, (_, n) => write(n % 2 ? bob : alice, tenant)));
  assert.deepEqual(await chain(tenant), { count: 20, firstBreak: null });
  const writers = (await stored(tenant)).map((row) => row.actor_id);
  assert.deepEqual([alice, bob].map((who) => writers.filter((writer) => writer === who).length), [10, 10]);
});

void test('a member who waits for the first record of a new company writes the second after it', async () => {
  const tenant = await company();
  let written: () => void = () => undefined;
  let release: () => void = () => undefined;
  const firstWritten = new Promise<void>((resolve) => { written = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const first = as(alice, tenant, async (tx) => {
    await record(tx, tenant, alice);
    written();
    // Commits by itself after 10 seconds, whatever the other one does.
    await Promise.race([released, sleep(10_000, undefined, { ref: false })]);
  });
  await Promise.race([firstWritten, first]);
  const second = write(bob, tenant);
  let waited = false;
  for (let n = 0; n < 80 && !waited; n++) {
    waited = (await sql`select 1 as waiting from pg_locks where locktype = 'advisory' and not granted and objsubid = 1
      and database = (select oid from pg_database where datname = current_database())
      and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${'brain_ripple.audit:' + tenant}, 0)`.execute(admin))
      .rows.length > 0;
    if (!waited) await sleep(100);
  }
  release();
  await Promise.all([first, second]);
  assert.ok(waited, 'the second writer waited for the first to commit');
  assert.deepEqual(await chain(tenant), { count: 2, firstBreak: null });
  assert.deepEqual((await stored(tenant)).map((row) => row.actor_id), [alice, bob]);
});

void test('transactions of the app are read committed unless they ask for another level', async () => {
  const tenant = await company();
  const levels = async (tx: DbTransaction) => (await sql`select current_setting('default_transaction_isolation') as usual,
    current_setting('transaction_isolation') as here`.execute(tx)).rows;
  assert.deepEqual(await as(alice, tenant, levels), [{ usual: 'read committed', here: 'read committed' }]);
});
