// Revoking a Brain Bridge is final (migrations/188-bridge-revoked-final.sql). The owner, through the API role and policy
// bridge_own, may revoke and revoke again, but a revoked_at that is set never goes to NULL or to another time, for the
// app and for the table owner. Each refusal has a control that the change the API needs still works, so a red test
// points at the trigger, not at the fixture.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { openDb, withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

/** A company with one person and one live Bridge of theirs (FAKE data). */
async function fixture() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_bridge_revoked_' + suffix;
  const owner = 'usr_bridge_revoked_' + suffix;
  const bridge = 'brg_bridge_revoked_' + suffix;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Bridge revoked fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'Bridge revoked fixture', ${tenantId}, now())`.execute(tx);
    await tx.insertInto('user').values({ id: owner, name: 'owner', email: owner + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: owner, role: 'member', createdAt: new Date() })
      .execute();
    await sql`insert into bridges (id, tenant_id, owner_id, device_name, token_hash, last_seen_at)
      values (${bridge}, ${tenantId}, ${owner}, 'test', ${createHash('sha256').update(bridge).digest('hex')}, now())`.execute(tx);
  });
  const asOwner = (statement: (tx: DbTransaction) => Promise<unknown>) => withSession(db, { tenantId, userId: owner }, statement);
  const set = (value: Date | null | 'now' | 'again') => asOwner((tx) => (value === 'now'
    ? sql`update bridges set revoked_at = now() where tenant_id = ${tenantId} and id = ${bridge}`
    : value === 'again'
      ? sql`update bridges set revoked_at = coalesce(revoked_at, now()) where tenant_id = ${tenantId} and id = ${bridge}`
      : sql`update bridges set revoked_at = ${value} where tenant_id = ${tenantId} and id = ${bridge}`).execute(tx));
  const revokedAt = async () => (await sql<{ revoked_at: Date | null }>`select revoked_at from bridges
    where tenant_id = ${tenantId} and id = ${bridge}`.execute(admin)).rows[0]?.revoked_at ?? null;
  return { tenantId, bridge, set, revokedAt, asOwner };
}

const refused = (operation: Promise<unknown>) => assert.rejects(operation, (problem: { code?: string; message?: string }) => {
  assert.equal(problem.code, '23514');
  assert.match(problem.message ?? '', /a revoked Brain Bridge stays revoked/);
  return true;
});

void test('the owner revokes their Bridge, and revoking again (the API\'s coalesce) keeps the first time', async () => {
  const f = await fixture();
  assert.equal(await f.revokedAt(), null);
  await f.set('now');
  const first = await f.revokedAt();
  assert.ok(first);
  await assert.doesNotReject(f.set('again'), 'the same value again is allowed');
  assert.deepEqual(await f.revokedAt(), first);
});

void test('a revoked Bridge cannot be set back to NULL by its owner, so its token stays dead', async () => {
  const f = await fixture();
  // Control: while the Bridge is live, its token finds it.
  const hash = createHash('sha256').update(f.bridge).digest('hex');
  const found = async () => (await sql<{ id: string }>`select id from br_bridge_by_token(${hash})`.execute(db)).rows.map((row) => row.id);
  assert.deepEqual(await found(), [f.bridge]);
  await f.set('now');
  const first = await f.revokedAt();
  await refused(f.set(null));
  assert.deepEqual(await f.revokedAt(), first);
  assert.deepEqual(await found(), []);
});

void test('the revoke time cannot be moved, earlier or later', async () => {
  const f = await fixture();
  await f.set('now');
  const first = await f.revokedAt();
  assert.ok(first);
  await refused(f.set(new Date(first.getTime() - 86_400_000)));
  await refused(f.set(new Date(first.getTime() + 86_400_000)));
  assert.deepEqual(await f.revokedAt(), first);
  // Control: the trigger does not hold the other columns of a revoked Bridge.
  await f.asOwner((tx) => sql`update bridges set last_seen_at = now() where tenant_id = ${f.tenantId} and id = ${f.bridge}`
    .execute(tx));
});

void test('the table owner (migrations, SECURITY DEFINER functions) is held to it too', async () => {
  const f = await fixture();
  await f.set('now');
  await refused(sql`update bridges set revoked_at = null where tenant_id = ${f.tenantId} and id = ${f.bridge}`.execute(admin));
  // Control: the table owner may still revoke a live Bridge.
  const live = await fixture();
  await sql`update bridges set revoked_at = now() where tenant_id = ${live.tenantId} and id = ${live.bridge}`.execute(admin);
  assert.ok(await live.revokedAt());
});
