import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit, auditSystemActions } from '@brain-ripple/audit';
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

const suffix = randomUUID().slice(0, 8);
const a = 'tnt_s6p127ba_' + suffix;
const b = 'tnt_s6p127bb_' + suffix;
const alice = 'usr_s6p127b_alice_' + suffix;
const bob = 'usr_s6p127b_bob_' + suffix;
const zed = 'usr_s6p127b_zed_' + suffix;

// Only the companies: actor_id has no foreign key, and the rule compares it with app.user_id, not with members.
async function companies() {
  await admin.transaction().execute(async (tx) => {
    for (const tenant of [a, b]) await sql`insert into tenants (id, name) values (${tenant}, 'S6p-127b fixture')`.execute(tx);
  });
}
const ready = companies();

const as = <T>(who: string, tenant: string, operation: (tx: DbTransaction) => Promise<T>) =>
  withSession(db, { tenantId: tenant, userId: who }, operation);
const record = (tx: DbTransaction, tenantId: string, actorId: string | null, action: string) =>
  audit.record(tx, { tenantId, actorId, action, objectId: 'obj_s6p127b_' + randomUUID().slice(0, 8) });
const refused = /row-level security/;
const actors = async (tenant: string) => (await sql<{ actor_id: string | null; action: string }>`select actor_id, action
  from audit_records where tenant_id = ${tenant} order by seq`.execute(admin)).rows.map((row) => [row.action, row.actor_id]);

void test('inside a session an audit record names that person: another person is refused, the person goes in', async () => {
  await ready;
  await assert.rejects(as(alice, a, (tx) => record(tx, a, bob, 'channel.created')), refused);
  await as(alice, a, (tx) => record(tx, a, alice, 'channel.created'));
  assert.deepEqual((await actors(a)).filter(([action]) => action === 'channel.created'), [['channel.created', alice]]);
});

void test('inside a session no actor only for system actions: decision_card.decided with no actor is refused', async () => {
  await ready;
  // Actions a person writes: decision_card.decided is the asker's answer (a timeout is decision_card.timed_out).
  for (const action of ['decision_card.decided', 'auth.login', 'member.tier_change_confirmed', 'agent.position_change_confirmed']) {
    await assert.rejects(as(alice, a, (tx) => record(tx, a, null, action)), refused, action);
  }
  for (const action of auditSystemActions) await as(alice, a, (tx) => record(tx, a, null, action));
  const written = (await actors(a)).filter(([, actor]) => actor === null).map(([action]) => action);
  assert.deepEqual(written.sort(), [...auditSystemActions].sort());
});

void test('with no signed-in user (sweeps, the sign-in steps) the record names nobody', async () => {
  await ready;
  await assert.rejects(withSystemTenant(db, b, (tx) => record(tx, b, zed, 'auth.login')), refused);
  await withSystemTenant(db, b, (tx) => record(tx, b, null, 'attachment.purged'));
  await withSystemTenant(db, b, (tx) => record(tx, b, null, 'auth.login_failed'));
  // The sign-in steps set the person first (auth.ts recordAs), as this does.
  await withSystemTenant(db, b, async (tx) => {
    await sql`select set_config('app.user_id', ${zed}, true)`.execute(tx);
    await record(tx, b, zed, 'auth.login');
  });
  assert.deepEqual(await actors(b), [['attachment.purged', null], ['auth.login_failed', null], ['auth.login', zed]]);
});

void test('the system list in the database is auditSystemActions, and reads stay within the company', async () => {
  await ready;
  const listed = (await sql<{ actions: string[] }>`select br_audit_system_actions() as actions`.execute(admin)).rows
    .flatMap((row) => row.actions);
  assert.deepEqual(listed.sort(), [...auditSystemActions].sort(),
    'br_audit_system_actions() (its latest migration) and auditSystemActions (packages/audit) must list the same actions');
  await as(alice, a, (tx) => record(tx, a, alice, 'space.created'));
  const seen = async (who: string, tenant: string) => (await as(who, tenant, (tx) => sql<{ tenant_id: string }>`
    select tenant_id from audit_records`.execute(tx))).rows.map((row) => row.tenant_id);
  assert.ok((await seen(alice, a)).length > 0 && (await seen(alice, a)).every((tenant) => tenant === a));
  assert.ok((await seen(zed, b)).every((tenant) => tenant === b));
  // An audit record is never changed or removed by the app.
  await assert.rejects(as(alice, a, (tx) => sql`update audit_records set actor_id = null where tenant_id = ${a}`.execute(tx)),
    /permission denied/);
  await assert.rejects(as(alice, a, (tx) => sql`delete from audit_records where tenant_id = ${a}`.execute(tx)), /permission denied/);
});
