// The token of a Bridge (migrations/200-bridge-pair-confirmation.sql, orchestration-routes.ts): it works for 30 days from
// when it was given; after 7 a heartbeat says to fetch the next one, at most once a day while none is used; the first
// use of a next token makes it the only one; a revoked Bridge, or one of a person who left, gets and uses none.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgeNotMemberError, bridgePairResult, bridgeTokenNext, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { createApp } from '../src/app.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import { confirmedPair } from './pair-confirmed.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_token_renewal_' + suffix;
const people = { alice: 'usr_token_renewal_alice_' + suffix, bob: 'usr_token_renewal_bob_' + suffix } as const;
type Person = keyof typeof people;
const app = createApp(db, (request) => {
  const who = request.headers.get('cookie') as Person | null;
  return Promise.resolve(who && who in people ? { tenantId, userId: people[who] } : null);
}, audit, { authzSync: new AuthzSync(db, memoryAuthz()), bridgeTokenPepper: 'token-renewal-' + suffix });

const call = (who: Person, path: string, body?: object, method = 'POST') => app.request('/api' + path, {
  method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
});
async function paired(who: Person) {
  const device = { device_name: 'Mac ' + randomUUID().slice(0, 8) };
  const response = await call(who, '/bridges', await confirmedPair(async (path, body) => (await call(who, path, body)).json(), device));
  assert.equal(response.status, 201, await response.clone().text());
  return bridgePairResult.parse(await response.json());
}
const bridgeCall = (token: string, path: string, body: object) => app.request('/api/bridge' + path, {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const beatOf = (token: string) => bridgeCall(token, '/heartbeat', { accounts: [], running_task_ids: [] });
/** A heartbeat that is let in; true when it says to fetch the next token. */
async function asksToRenew(token: string) {
  const response = await beatOf(token);
  assert.equal(response.status, 200, await response.clone().text());
  return heartbeatResponse.parse(await response.json()).token_renewal === true;
}
async function nextToken(token: string) {
  const response = await bridgeCall(token, '/token', {});
  assert.equal(response.status, 201, await response.clone().text());
  return bridgeTokenNext.parse(await response.json()).token;
}
const errorCode = async (response: Response) => ((await response.clone().json()) as { error?: { code?: string } }).error?.code;

/** The current token was given `days` ago. */
const issuedAgo = (bridgeId: string, days: number) => sql`update bridges set token_issued_at = now() - make_interval(hours => ${days * 24})
  where tenant_id = ${tenantId} and id = ${bridgeId}`.execute(admin);
/** Every next token waiting for this Bridge was given `hours` ago. */
const nextGivenAgo = (bridgeId: string, hours: number) => sql`update bridge_next_tokens set created_at = now() - make_interval(hours => ${hours})
  where tenant_id = ${tenantId} and bridge_id = ${bridgeId}`.execute(admin);
const waiting = async (bridgeId: string) => Number((await sql<{ n: string }>`select count(*) as n from bridge_next_tokens
  where tenant_id = ${tenantId} and bridge_id = ${bridgeId}`.execute(admin)).rows[0]?.n ?? 0);

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Token renewal fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Token renewal fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, id] of Object.entries(people)) {
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: name === 'alice' ? 'admin' : 'member',
        createdAt: new Date() }).execute();
    }
  });
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

void test('a token works for 30 days from when it was given, and then not any more', async () => {
  const { bridge, token } = await paired('alice');
  assert.equal(await asksToRenew(token), false, 'a new token');
  await issuedAgo(bridge.id, 29);
  assert.equal(await asksToRenew(token), true, 'day 29: still in, and told to fetch the next one');
  await issuedAgo(bridge.id, 31);
  const late = await beatOf(token);
  assert.equal(late.status, 401, 'day 31');
  assert.equal(await errorCode(late), 'UNAUTHORIZED');
  assert.equal((await bridgeCall(token, '/token', {})).status, 401, 'and gets no next one either');
});

void test('after 7 days a heartbeat asks for the next token, and again only a day later while that one goes unused', async () => {
  const { bridge, token } = await paired('alice');
  const unasked = await bridgeCall(token, '/token', {});
  assert.equal(unasked.status, 409, 'nothing to renew yet');
  assert.equal(await errorCode(unasked), 'CONFLICT');
  await issuedAgo(bridge.id, 6);
  assert.equal(await asksToRenew(token), false, 'day 6');
  assert.equal((await bridgeCall(token, '/token', {})).status, 409);
  await issuedAgo(bridge.id, 8);
  assert.equal(await asksToRenew(token), true, 'day 8');
  const first = await nextToken(token);
  assert.notEqual(first, token);
  assert.equal(await asksToRenew(token), false, 'one was given today');
  const twice = await bridgeCall(token, '/token', {});
  assert.equal(twice.status, 409, 'a second one the same day');
  assert.equal(await errorCode(twice), 'CONFLICT');
  assert.equal(await waiting(bridge.id), 1);
  await nextGivenAgo(bridge.id, 25);
  assert.equal(await asksToRenew(token), true, 'a day later, with the first one never used');
  await nextToken(token);
  assert.equal(await waiting(bridge.id), 2, 'both wait: the Mac may have stored either');
});

void test('the first use of a next token makes it the only one: the old token and the other next ones stop at once', async () => {
  const { bridge, token } = await paired('alice');
  await issuedAgo(bridge.id, 8);
  const first = await nextToken(token);
  await nextGivenAgo(bridge.id, 25);
  const second = await nextToken(token);
  assert.equal(await asksToRenew(token), false, 'the old one goes on until a next one is used');
  assert.equal(await asksToRenew(second), false, 'the next one is new: 30 days from when it was given');
  assert.equal(await waiting(bridge.id), 0);
  for (const [label, old] of [['the old token', token], ['the other next token', first]] as const) {
    const refused = await beatOf(old);
    assert.equal(refused.status, 401, label);
    assert.equal(await errorCode(refused), 'UNAUTHORIZED', label);
  }
  assert.equal(await asksToRenew(second), false, 'and it stays the one');
});

void test('a next token given more than 30 days ago is refused and does not replace the current one', async () => {
  const { bridge, token } = await paired('alice');
  await issuedAgo(bridge.id, 8);
  const next = await nextToken(token);
  await nextGivenAgo(bridge.id, 31 * 24);
  const stale = await beatOf(next);
  assert.equal(stale.status, 401, 'given 31 days ago');
  assert.equal(await errorCode(stale), 'UNAUTHORIZED');
  assert.equal(await waiting(bridge.id), 1, 'it still waits: nothing was made the current one');
  assert.equal((await beatOf(token)).status, 200, 'the current token still works');
  await nextGivenAgo(bridge.id, 29 * 24);
  assert.equal((await beatOf(next)).status, 200, 'given 29 days ago: it is let in and is now the current one');
  assert.equal(await waiting(bridge.id), 0);
});

void test('a revoked Bridge, or one of a person who left, gets no next token and cannot use one it has', async () => {
  const revoked = await paired('alice');
  await issuedAgo(revoked.bridge.id, 8);
  const unused = await nextToken(revoked.token);
  assert.equal((await call('alice', '/bridges/' + revoked.bridge.id, undefined, 'DELETE')).status, 200);
  for (const [label, response] of [
    ['a next token', await bridgeCall(revoked.token, '/token', {})],
    ['the waiting one', await beatOf(unused)],
    ['the old one', await beatOf(revoked.token)],
  ] as const) {
    assert.equal(response.status, 401, label);
    assert.equal(await errorCode(response), 'UNAUTHORIZED', label);
  }

  // Leaving revokes the person's Bridges and ends the membership (br_leave_workspace, br_remove_member).
  const left = await paired('bob');
  await issuedAgo(left.bridge.id, 8);
  const kept = await nextToken(left.token);
  await admin.transaction().execute(async (tx) => {
    await sql`update bridges set revoked_at = now() where tenant_id = ${tenantId} and owner_id = ${people.bob}`.execute(tx);
    await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people.bob}`.execute(tx);
  });
  for (const [label, response] of [
    ['a next token', await bridgeCall(left.token, '/token', {})],
    ['the waiting one', await beatOf(kept)],
  ] as const) {
    assert.equal(response.status, 401, label);
    assert.equal(await errorCode(response), 'BRIDGE_NOT_MEMBER', label);
    assert.ok(bridgeNotMemberError.parse(await response.json()).local_key, label + ': with the key to forget');
  }
});
