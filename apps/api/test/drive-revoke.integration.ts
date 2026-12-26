// Ending a Google Drive grant: the tokens go here and Google is asked to revoke them. CI never contacts Google.
//  1. Unlinking, removing a member and leaving the workspace each ask, after the commit, with the refresh token.
//  2. Google refuses, breaks or never answers: the same result here, within the time limit, and no token in a log.
//     It is asked again only when it gave no usable answer, and only once.
//  3. Unless Google confirmed, that is recorded and told: to the person who unlinks, to the workspace admin after a removal.
//  4. Two unlinks at the same moment end the grant once.
//  5. A rolled back change keeps the grant and asks nothing.
//  6. A server that does not use Google Drive still ends a grant it has stored, in all three ways, whether or not
//     Google confirms it. It has nothing to search or read with.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { symmetricEncrypt } from 'better-auth/crypto';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { driveApiPaths, driveOffMessage, driveScope, googleAccessPage } from '@brain-ripple/contracts/drive';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import type { AuditInput } from '../src/audit-port.ts';
import { createAuthenticated, makeAuth } from '../src/auth.ts';
import { memoryAuthz, withTimeout } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { driveExcludedBy, driveRevokeTimeoutMs, fixtureDriveClient, googleDriveClient } from '../src/drive.ts';
import type { DriveClient } from '../src/drive.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to read stored tokens');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const chief = 'usr_drv_chief_' + run;
const boss = 'usr_drv_boss_' + run;

const openFgaUrl = process.env.OPENFGA_TEST_URL;
const fga = openFgaUrl ? openFgaAuthz({ apiUrl: openFgaUrl, ...fgaTestOptions }) : memoryAuthz();
const sync = new TestAuthzSync(db, withTimeout(fga, 2500), () => undefined);
const config = {
  baseURL: 'http://localhost:4310', webOrigin: 'http://localhost:5187', secret: randomUUID() + randomUUID(),
  google: { clientId: 'fixture.apps.googleusercontent.com', clientSecret: 'fixture-only' },
};

const audited: AuditInput[] = [];
/** People whose unlink entry cannot be written: the whole change rolls back. */
const unwritable = new Set<string>();
/** People whose unconfirmed revoke cannot be recorded. */
const unrecordable = new Set<string>();
const recordingAudit = { async record(tx: Parameters<typeof audit.record>[0], input: AuditInput) {
  if (input.action === 'drive.unlinked' && unwritable.has(input.objectId ?? input.actorId ?? '')) throw new Error('audit refused');
  if (input.action === 'drive.revoke_failed' && unrecordable.has(input.objectId ?? '')) throw new Error('audit refused');
  await audit.record(tx, input);
  audited.push(input);
} };

// ---- Google ------------------------------------------------------------------------------

/** What Google does, how often it is asked then, and whether the grant is confirmed to be over. */
const googleAnswers = {
  ok: { asked: 1, confirmed: true },
  'knows no such token': { asked: 1, confirmed: true },
  'fails once': { asked: 2, confirmed: true },
  refuses: { asked: 1, confirmed: false },
  'is overloaded': { asked: 2, confirmed: false },
  breaks: { asked: 2, confirmed: false },
  silent: { asked: 1, confirmed: false },
} as const;
type GoogleAnswer = keyof typeof googleAnswers;
const answerFor = new Map<string, GoogleAnswer>();
interface RevokeCall { href: string; method: string | undefined; fields: string[][]; signal: AbortSignal | null; left: (string | null)[] }
const calls = new Map<string, RevokeCall[]>();
const refreshToken = (id: string) => 'fixture-refresh:' + id;
const accessToken = (id: string) => 'fixture-access:' + id;

const google: typeof fetch = async (input, init) => {
  assert.ok(init?.body instanceof URLSearchParams);
  const token = init.body.get('token') ?? '';
  const id = token.replace(/^fixture-(refresh|access):/, '');
  const call: RevokeCall = {
    href: input instanceof Request ? input.url : String(input), method: init.method, fields: [...init.body.entries()],
    signal: init.signal ?? null, left: await storedTokens(id),
  };
  const earlier = calls.get(id) ?? [];
  calls.set(id, [...earlier, call]);
  switch (answerFor.get(id)) {
    case 'knows no such token': return Response.json({ error: 'invalid_token', error_description: token }, { status: 400 });
    case 'refuses': return Response.json({ error: 'invalid_request', error_description: token }, { status: 400 });
    case 'is overloaded': return new Response(token, { status: 503 });
    case 'fails once':
      if (earlier.length > 0) return Response.json({});
      throw new TypeError('no connection for ' + token);
    case 'breaks': throw new TypeError('no connection for ' + token);
    // Not even the abort signal ends this one.
    case 'silent': return new Promise<Response>(() => undefined);
    default: return Response.json({});
  }
};

const googleClient = googleDriveClient({ fetch: google });
const appOptions = {
  authzSync: sync, notice: { gate: false },
  driveClient: { ...fixtureDriveClient([]), revoke: (token: string, signal: AbortSignal) => googleClient.revoke(token, signal) },
};
const { app } = createAuthenticated(db, config, recordingAudit, { ...appOptions, driveEnabled: true });
/** The same server without DRIVE_ENABLED. */
const { app: driveOffApp } = createAuthenticated(db, config, recordingAudit, appOptions);

// ---- People ------------------------------------------------------------------------------

const settle = async () => {
  await sync.markPendingCommitted(tenantId, { type: 'tenant', id: tenantId });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
};

async function join(id: string, tier: 'core' | 'inner') {
  await withSystemTenant(db, tenantId, async (tx) => {
    await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
    await joinAsFixture(tx, tenantId, id, tier);
  });
  await withSession(db, { tenantId, userId: id }, (tx) => sql`select br_create_staff(${tenantId}, ${id})`.execute(tx));
}

/** A new inner member with a Drive grant, stored encrypted like the link callback does. */
async function linked(name: string, answer: GoogleAnswer, tokens: { refresh?: boolean } = {}) {
  const id = 'usr_drv_' + name + '_' + randomUUID().slice(0, 8);
  await join(id, 'inner');
  const { secretConfig: key } = await makeAuth(db, config).$context;
  const [access, refresh] = [await symmetricEncrypt({ key, data: accessToken(id) }), await symmetricEncrypt({ key, data: refreshToken(id) })];
  assert.ok(!access.includes('fixture') && !refresh.includes('fixture'), 'encrypted at rest');
  await sql`insert into "account" (id, "accountId", "providerId", "userId", "accessToken", "refreshToken", scope, "createdAt", "updatedAt")
    values (${'acc_' + randomUUID()}, ${'google-' + id}, 'google', ${id}, ${access}, ${tokens.refresh === false ? null : refresh},
      ${'openid,email,profile,' + driveScope}, now(), now())`.execute(admin);
  answerFor.set(id, answer);
  return { id, secrets: [accessToken(id), refreshToken(id), access, refresh] };
}

async function storedTokens(id: string) {
  const rows = (await sql<{ accessToken: string | null; refreshToken: string | null; scope: string | null }>`
    select "accessToken", "refreshToken", scope from "account" where "userId" = ${id}`.execute(admin)).rows;
  return rows.flatMap((row) => [row.accessToken, row.refreshToken, row.scope?.includes('drive') ? 'drive' : null]);
}

const isMember = async (id: string) => (await sql`select 1 from "member" where "organizationId" = ${tenantId} and "userId" = ${id}`
  .execute(admin)).rows.length > 0;

async function request(who: string, method: string, path: string, server = app) {
  const token = randomBytes(24).toString('base64url');
  await sql`insert into "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
    values (${'ses_' + randomUUID()}, ${token}, ${who}, now() + interval '1 hour', now(), now(), ${tenantId})`.execute(admin);
  const signed = token + '.' + createHmac('sha256', config.secret).update(token).digest('base64');
  return server.request(config.baseURL + path, { method, headers: {
    origin: config.webOrigin, cookie: 'better-auth.session_token=' + encodeURIComponent(signed),
  } });
}

const setAdmin = (id: string | null) => sql`update tenant_settings set admin_user_id = ${id} where tenant_id = ${tenantId}`.execute(admin);
let adminBefore: string | null = null;

/** Who was told, by the assistant, that Google did not confirm the end of this person's grant (their name is their id). */
const toldAbout = async (id: string) => (await sql<{ owner_id: string; body: string }>`select owner_id, body from staff_messages
  where tenant_id = ${tenantId} and role = 'staff'`.execute(admin)).rows
  .filter((row) => row.body.includes(id) && row.body.includes('移除 Brain Ripple 的存取權。' + googleAccessPage)).map((row) => row.owner_id);

const recordedFailures = async (id: string) => (await sql<{ actor_id: string | null; object_id: string | null }>`
  select actor_id, object_id from audit_records where tenant_id = ${tenantId} and action = 'drive.revoke_failed'
    and object_id = ${id}`.execute(admin)).rows;

before(async () => {
  await join(chief, 'core');
  await join(boss, 'core');
  await settle();
  adminBefore = (await sql<{ admin_user_id: string | null }>`select admin_user_id from tenant_settings
    where tenant_id = ${tenantId}`.execute(admin)).rows.at(0)?.admin_user_id ?? null;
  await setAdmin(boss);
});

after(async () => {
  await setAdmin(adminBefore);
  await db.destroy();
  await admin.destroy();
});

// ---- 1 and 2. Every way a grant ends, with every answer from Google ------------------------

const ways = [
  { name: 'unlinking', leaves: false, by: (id: string) => id, tells: [], end: (id: string, server = app) => request(id, 'DELETE', driveApiPaths.link, server) },
  { name: 'removing a member', leaves: true, by: () => chief, tells: [boss], end: (id: string, server = app) => request(chief, 'DELETE', '/api/members/' + id, server) },
  { name: 'leaving the workspace', leaves: true, by: (id: string) => id, tells: [], end: (id: string, server = app) => request(id, 'POST', workspaceApiPaths.leave, server) },
] as const;

for (const way of ways) {
  void test(way.name + ' deletes the tokens and asks Google to revoke them, whatever Google answers', async (t) => {
    const warn = t.mock.method(console, 'warn', () => undefined);
    const secrets: string[] = [];
    for (const [answer, expected] of Object.entries(googleAnswers) as [GoogleAnswer, typeof googleAnswers[GoogleAnswer]][]) {
      const { id, secrets: own } = await linked('end', answer);
      secrets.push(...own);
      await settle();
      const started = Date.now();
      const ended = await way.end(id);
      const said = await ended.text();
      if (expected.confirmed || way.leaves) assert.deepEqual([ended.status, said], [204, ''], answer);
      else assert.deepEqual([ended.status, JSON.parse(said) as unknown], [200, { google_confirmed: false }], answer + ': the person is told');
      assert.ok(Date.now() - started < driveRevokeTimeoutMs + 5000, answer + ': a silent Google costs the time limit, no more');
      assert.deepEqual(await storedTokens(id), [null, null, null], answer);
      assert.equal(await isMember(id), !way.leaves, answer);
      assert.equal(audited.filter((entry) => entry.action === 'drive.unlinked' && (entry.objectId ?? entry.actorId) === id).length, 1, answer);
      const asked = calls.get(id) ?? [];
      assert.equal(asked.length, expected.asked, answer + ': how often Google was asked');
      for (const call of asked) {
        assert.equal(call.href, 'https://oauth2.googleapis.com/revoke', 'no token in the address');
        assert.equal(call.method, 'POST');
        assert.deepEqual(call.fields, [['token', refreshToken(id)]], 'the refresh token, decrypted: it ends the whole grant');
        assert.deepEqual(call.left, [null, null, null], answer + ': asked after the commit');
        if (answer === 'silent') assert.equal(call.signal?.aborted, true, 'the request does not stay open');
      }
      assert.deepEqual(await recordedFailures(id), expected.confirmed ? [] : [{ actor_id: way.by(id), object_id: id }], answer);
      assert.deepEqual(await toldAbout(id), expected.confirmed ? [] : way.tells, answer + ': the workspace admin after a removal');
    }
    const logged = warn.mock.calls.map((entry) => entry.arguments.join(' '));
    assert.equal(logged.filter((line) => line.startsWith('[drive] ')).length, 4, 'one line for each answer that confirms nothing');
    for (const secret of secrets) {
      assert.ok(!logged.some((line) => line.includes(secret)), 'no token in the log');
      assert.ok(!JSON.stringify(audited).includes(secret), 'no token in the audit log');
    }
  });
}

void test('a grant with only an access token is revoked with that one; a second unlink asks nothing', async () => {
  const { id } = await linked('access', 'ok', { refresh: false });
  assert.equal((await request(id, 'DELETE', driveApiPaths.link)).status, 204);
  assert.deepEqual(calls.get(id)?.map((call) => call.fields), [[['token', accessToken(id)]]]);
  assert.equal((await request(id, 'DELETE', driveApiPaths.link)).status, 204);
  assert.equal(calls.get(id)?.length, 1);
});

void test('two unlinks at the same moment end the grant once, and nobody is told that it failed', async () => {
  const { id } = await linked('twice', 'ok');
  const both = await admin.transaction().execute(async (tx) => {
    await sql`select from "account" where "userId" = ${id} for update`.execute(tx);
    const requests = [1, 2].map(() => request(id, 'DELETE', driveApiPaths.link));
    // Both have read the grant and wait for this lock (the second one behind the first).
    const waiting = async () => (await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query like '%from "account"%for update%'`.execute(admin)).rows[0]?.n;
    for (const until = Date.now() + 10_000; await waiting() !== 2;) {
      assert.ok(Date.now() < until, 'both unlinks reach the lock');
      await delay(20);
    }
    return requests;
  });
  assert.deepEqual((await Promise.all(both)).map((answer) => answer.status), [204, 204]);
  assert.equal(calls.get(id)?.length, 1);
  assert.equal(audited.filter((entry) => entry.action === 'drive.unlinked' && entry.actorId === id).length, 1);
  assert.deepEqual(await recordedFailures(id), []);
  assert.deepEqual(await storedTokens(id), [null, null, null]);
});

for (const way of ways) {
  void test(way.name + ' still succeeds, and still tells, when the unconfirmed revoke cannot be recorded', async (t) => {
    const warn = t.mock.method(console, 'warn', () => undefined);
    const { id } = await linked('unrecorded', 'refuses');
    await settle();
    unrecordable.add(id);
    assert.equal((await way.end(id)).status, way.leaves ? 204 : 200);
    assert.deepEqual(await storedTokens(id), [null, null, null]);
    assert.deepEqual(await recordedFailures(id), []);
    assert.deepEqual(await toldAbout(id), way.tells);
    assert.ok(warn.mock.calls.some((entry) => String(entry.arguments[0]).startsWith('[drive] recording an unconfirmed revoke failed')));
  });
}

// ---- 5. Rollback ---------------------------------------------------------------------------

for (const way of ways) {
  void test(way.name + ' that rolls back keeps the grant, here and at Google', async (t) => {
    t.mock.method(console, 'error', () => undefined);
    const { id } = await linked('rollback', 'ok');
    await settle();
    const stored = await storedTokens(id);
    unwritable.add(id);
    assert.equal((await way.end(id)).status, 500);
    assert.deepEqual(await storedTokens(id), stored);
    assert.equal(await isMember(id), true);
    assert.equal(calls.get(id), undefined);
  });
}

// ---- 6. A server that does not use Google Drive ---------------------------------------------

for (const way of ways) {
  void test(way.name + ' still ends the grant, here and at Google, on a server that does not use Google Drive', async () => {
    const { id } = await linked('off', 'ok');
    await settle();
    const ended = await way.end(id, driveOffApp);
    assert.deepEqual([ended.status, await ended.text()], [204, '']);
    assert.deepEqual(await storedTokens(id), [null, null, null]);
    assert.equal(await isMember(id), !way.leaves);
    assert.deepEqual((calls.get(id) ?? []).map((call) => [call.href, call.fields]),
      [['https://oauth2.googleapis.com/revoke', [['token', refreshToken(id)]]]], 'Google was asked once, with the refresh token');
    assert.equal(audited.filter((entry) => entry.action === 'drive.unlinked' && (entry.objectId ?? entry.actorId) === id).length, 1);
    assert.deepEqual(await recordedFailures(id), []);
  });
}

for (const way of ways) {
  void test(way.name + ' on a server that does not use Google Drive deletes and records a grant that Google does not end', async (t) => {
    t.mock.method(console, 'warn', () => undefined);
    const { id } = await linked('offrefused', 'refuses');
    await settle();
    const ended = await way.end(id, driveOffApp);
    const said = await ended.text();
    if (way.leaves) assert.deepEqual([ended.status, said], [204, '']);
    else assert.deepEqual([ended.status, JSON.parse(said) as unknown], [200, { google_confirmed: false }]);
    assert.deepEqual(await storedTokens(id), [null, null, null]);
    assert.equal(calls.get(id)?.length, 1);
    assert.deepEqual(await recordedFailures(id), [{ actor_id: way.by(id), object_id: id }]);
    assert.deepEqual(await toldAbout(id), way.tells);
  });
}

void test('a server that does not use Google Drive sees a stored link and can end it, but cannot search or read', async () => {
  const { id } = await linked('offreader', 'ok');
  const asked: string[] = [];
  const driveClient: DriveClient = {
    search: (token) => { asked.push('search ' + token); return Promise.resolve([]); },
    read: (token) => { asked.push('read ' + token); return Promise.resolve(null); },
    revoke: (token) => { asked.push('revoke ' + token); return Promise.resolve(true); },
  };
  const driveOf = (driveEnabled: boolean) =>
    createAuthenticated(db, config, recordingAudit, { ...appOptions, driveClient, driveEnabled }).drive;
  const everything = driveExcludedBy([]);
  const off = driveOf(false);
  const notInUse = { status: 'unavailable', reason: 'drive_error', message: driveOffMessage };
  assert.equal(await off.linked(id), true);
  assert.deepEqual(await off.search(id, '預算', 5, everything), notInUse);
  assert.deepEqual(await off.read(id, 'file', everything), notInUse);
  assert.deepEqual(asked, [], 'Google was not asked');

  // Control: the same person where Drive is in use.
  const on = driveOf(true);
  assert.deepEqual(await on.search(id, '預算', 5, everything), { status: 'ok', items: [] });
  assert.equal((await on.read(id, 'file', everything)).status, 'unavailable');
  assert.deepEqual(asked, ['search ' + accessToken(id), 'read ' + accessToken(id)]);

  const grant = await withSession(db, { tenantId, userId: id }, (tx) => off.unlink(tx, id));
  assert.equal(await off.revoke(grant), true);
  assert.deepEqual(asked, ['search ' + accessToken(id), 'read ' + accessToken(id), 'revoke ' + refreshToken(id)]);
});
