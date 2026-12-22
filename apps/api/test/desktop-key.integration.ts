import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgePairResult, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s5d01b_' + suffix;
const alice = 'usr_s5d01b_alice_' + suffix;
const app = createApp(db, (request) => Promise.resolve(request.headers.get('cookie') === 'alice' ? { tenantId, userId: alice } : null),
  audit, { authzSync: new AuthzSync(db, memoryAuthz()), bridgeTokenPepper: 'desktop-key-' + suffix });
const newKey = () => randomBytes(32).toString('base64url');

const post = (path: string, body: object) => app.request('/api' + path, {
  method: 'POST', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify(body),
});
/** A key that is not one is refused when the pairing is asked for, before anything is confirmed. */
const pair = async (body: { desktop_key?: string }, status = 201) => {
  const device = { device_name: 'Mac', ...body };
  const response = status === 201
    ? await post('/bridges', await confirmedPair(async (path, asked) => (await post(path, asked)).json(), device))
    : await post('/bridges/confirmations', device);
  assert.equal(response.status, status, await response.clone().text());
  return response;
};
const beat = async (token: string, extra: object = {}) => {
  const response = await app.request('/api/bridge/heartbeat', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ accounts: [], running_task_ids: [], ...extra }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return heartbeatResponse.parse(await response.json());
};
const mismatches = async (bridgeId: string) => (await sql<{ n: number }>`select count(*)::int as n from audit_records
  where tenant_id = ${tenantId} and action = 'bridge.desktop_key_mismatch' and object_id = ${bridgeId}`.execute(admin)).rows[0]?.n;

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5d-01b fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5d-01b fixture', ${tenantId}, now())`.execute(tx);
    await tx.insertInto('user').values({ id: alice, name: alice, email: alice + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: alice, role: 'admin', createdAt: new Date() }).execute();
  });
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

void test('each pairing gets its own key back on heartbeat; one without the desktop app gets null', async () => {
  const keys = [newKey(), newKey()];
  for (const key of keys) {
    const { token } = bridgePairResult.parse(await (await pair({ desktop_key: key })).json());
    assert.equal((await beat(token)).desktop_public_key, key);
  }
  const { token } = bridgePairResult.parse(await (await pair({})).json());
  assert.equal((await beat(token)).desktop_public_key, null);
  await pair({ desktop_key: 'short' }, 400);
});

void test('the API role cannot change a registered key, not even for the owner', async () => {
  const key = newKey();
  const { bridge, token } = bridgePairResult.parse(await (await pair({ desktop_key: key })).json());
  await assert.rejects(withSession(db, { tenantId, userId: alice }, (tx) =>
    sql`update bridges set desktop_key = ${newKey()} where id = ${bridge.id}`.execute(tx)), { code: '42501' });
  assert.equal((await beat(token)).desktop_public_key, key);
});

void test('a key mismatch is audited when it starts, and again only after it was resolved', async () => {
  const { bridge, token } = bridgePairResult.parse(await (await pair({ desktop_key: newKey() })).json());
  await beat(token);
  assert.equal(await mismatches(bridge.id), 0);
  await beat(token, { desktop_key_mismatch: true });
  await beat(token, { desktop_key_mismatch: true });
  assert.equal(await mismatches(bridge.id), 1);
  await beat(token);
  await beat(token, { desktop_key_mismatch: true });
  assert.equal(await mismatches(bridge.id), 2);
});

void test('the Computer Use switch follows the last heartbeat; absent is off', async () => {
  const { bridge, token } = bridgePairResult.parse(await (await pair({ desktop_key: newKey() })).json());
  const on = async () => (await sql<{ computer_use_enabled: boolean }>`select computer_use_enabled from bridges
    where tenant_id = ${tenantId} and id = ${bridge.id}`.execute(admin)).rows[0]?.computer_use_enabled;
  assert.equal(await on(), false);
  await beat(token, { computer_use_enabled: true });
  assert.equal(await on(), true);
  await beat(token);
  assert.equal(await on(), false);
});
