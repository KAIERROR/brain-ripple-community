import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s5b208_' + suffix;
const otherTenantId = 'tnt_s5b208_other_' + suffix;
const alice = 'usr_s5b208_alice_' + suffix;
const bob = 'usr_s5b208_bob_' + suffix;
const mallory = 'usr_s5b208_mallory_' + suffix;
const bridgeId = 'brg_s5b208_' + suffix;

before(async () => {
  await admin.transaction().execute(async (tx) => {
    for (const id of [tenantId, otherTenantId]) {
      await sql`insert into tenants (id, name) values (${id}, 'S5b2-08 fixture')`.execute(tx);
    }
    await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, device_capabilities)
      values (${bridgeId}, ${tenantId}, ${alice}, 'Alice laptop', ${randomBytes(32).toString('hex')},
        array['local_workspace'])`.execute(tx);
  });
});

after(async () => {
  await sql`delete from bridges where id = ${bridgeId}`.execute(admin);
  await db.destroy();
  await admin.destroy();
});

/** The rows that this person changes when they write a report on Alice's Bridge. */
const report = (tenant: string, userId: string, capability: string) =>
  withSession(db, { tenantId: tenant, userId }, async (tx) => (await sql`update bridges
    set device_capabilities = array[${capability}]::text[] where id = ${bridgeId} returning id`.execute(tx)).rows.length);
const stored = async () => (await sql<{ device_capabilities: string[] | null }>`select device_capabilities from bridges
  where id = ${bridgeId}`.execute(admin)).rows[0]?.device_capabilities;

void test('only the owner can change the device report of a Bridge', async () => {
  assert.equal(await report(tenantId, bob, 'computer_use'), 0, 'a colleague in the same company');
  assert.equal(await report(otherTenantId, mallory, 'computer_use'), 0, 'a person in another company');
  assert.equal(await report(otherTenantId, alice, 'computer_use'), 0, 'the owner, signed in to another company');
  assert.deepEqual(await stored(), ['local_workspace'], 'the report did not change');
  // Control: the owner may, so each 0 above comes from the policy and not from a missing grant or a wrong id.
  assert.equal(await report(tenantId, alice, 'browser_control'), 1, 'the owner');
  assert.deepEqual(await stored(), ['browser_control']);
});
