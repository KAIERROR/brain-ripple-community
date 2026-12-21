// Ending a Google Drive grant: the tokens go here and Google is asked to revoke them. CI never contacts Google.
//  1. Unlinking, removing a member and leaving the workspace each ask once, after the commit, with the refresh token.
//  2. Google refuses, breaks or never answers: the same result here, within the time limit, and no token in a log.
//  3. A rolled back change keeps the grant and asks nothing.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { symmetricEncrypt } from 'better-auth/crypto';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { driveApiPaths, driveScope } from '@brain-ripple/contracts/drive';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import type { AuditInput } from '../src/audit-port.ts';
import { createAuthenticated, makeAuth } from '../src/auth.ts';
import { memoryAuthz, withTimeout } from '../src/authz.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { driveRevokeTimeoutMs, fixtureDriveClient, googleDriveClient } from '../src/drive.ts';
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
const recordingAudit = { async record(tx: Parameters<typeof audit.record>[0], input: AuditInput) {
  if (input.action === 'drive.unlinked' && unwritable.has(input.objectId ?? input.actorId ?? '')) throw new Error('audit refused');
  await audit.record(tx, input);
  audited.push(input);
} };

// ---- Google ------------------------------------------------------------------------------

type GoogleAnswer = 'ok' | 'refuses' | 'breaks' | 'silent';
const googleAnswers = ['ok', 'refuses', 'breaks', 'silent'] as const;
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
  calls.set(id, [...calls.get(id) ?? [], call]);
  switch (answerFor.get(id)) {
    case 'refuses': return Response.json({ error: 'invalid_token', error_description: token }, { status: 400 });
    case 'breaks': throw new TypeError('no connection for ' + token);
    // Not even the abort signal ends this one.
    case 'silent': return new Promise<Response>(() => undefined);
    default: return Response.json({});
  }
};

const googleClient = googleDriveClient({ fetch: google });
const { app } = createAuthenticated(db, config, recordingAudit, {
  authzSync: sync, notice: { gate: false },
  driveClient: { ...fixtureDriveClient([]), revoke: (token, signal) => googleClient.revoke(token, signal) },
});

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

async function request(who: string, method: string, path: string) {
  const token = randomBytes(24).toString('base64url');
  await sql`insert into "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
    values (${'ses_' + randomUUID()}, ${token}, ${who}, now() + interval '1 hour', now(), now(), ${tenantId})`.execute(admin);
  const signed = token + '.' + createHmac('sha256', config.secret).update(token).digest('base64');
  return app.request(config.baseURL + path, { method, headers: {
    origin: config.webOrigin, cookie: 'better-auth.session_token=' + encodeURIComponent(signed),
  } });
}

before(async () => {
  await join(chief, 'core');
  await settle();
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

// ---- 1 and 2. Every way a grant ends, with every answer from Google ------------------------

const ways = [
  { name: 'unlinking', leaves: false, end: (id: string) => request(id, 'DELETE', driveApiPaths.link) },
  { name: 'removing a member', leaves: true, end: (id: string) => request(chief, 'DELETE', '/api/members/' + id) },
  { name: 'leaving the workspace', leaves: true, end: (id: string) => request(id, 'POST', workspaceApiPaths.leave) },
] as const;

for (const way of ways) {
  void test(way.name + ' deletes the tokens and asks Google to revoke them, whatever Google answers', async (t) => {
    const warn = t.mock.method(console, 'warn', () => undefined);
    const secrets: string[] = [];
    for (const answer of googleAnswers) {
      const { id, secrets: own } = await linked('end', answer);
      secrets.push(...own);
      await settle();
      const started = Date.now();
      const ended = await way.end(id);
      assert.equal(ended.status, 204, answer + ': ' + await ended.text());
      assert.ok(Date.now() - started < driveRevokeTimeoutMs + 5000, answer + ': a silent Google costs the time limit, no more');
      assert.deepEqual(await storedTokens(id), [null, null, null], answer);
      assert.equal(await isMember(id), !way.leaves, answer);
      assert.equal(audited.filter((entry) => entry.action === 'drive.unlinked' && (entry.objectId ?? entry.actorId) === id).length, 1, answer);
      const [call, ...more] = calls.get(id) ?? [];
      assert.ok(call, answer + ': Google was asked');
      assert.equal(more.length, 0, answer + ': once');
      assert.equal(call.href, 'https://oauth2.googleapis.com/revoke', 'no token in the address');
      assert.equal(call.method, 'POST');
      assert.deepEqual(call.fields, [['token', refreshToken(id)]], 'the refresh token, decrypted: it ends the whole grant');
      assert.deepEqual(call.left, [null, null, null], answer + ': asked after the commit');
      if (answer === 'silent') assert.equal(call.signal?.aborted, true, 'the request does not stay open');
    }
    const logged = warn.mock.calls.map((entry) => entry.arguments.join(' '));
    assert.equal(logged.filter((line) => line.startsWith('[drive] ')).length, 3, 'one line each for refuses, breaks and silent');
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

// ---- 3. Rollback ---------------------------------------------------------------------------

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
