import { openFgaAuthz } from '../src/authz-openfga.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import { z } from 'zod';
import { symmetricEncrypt } from 'better-auth/crypto';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { joinNoticePaths, joinNoticeRequired, joinNoticeVersion } from '@brain-ripple/contracts/auth';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { driveApiPaths, driveLinkStart, driveOffMessage, driveScope, driveStatus } from '@brain-ripple/contracts/drive';
import { invitationList } from '@brain-ripple/contracts/members';
import { createAuthenticatedApp, makeAuth } from '../src/auth.ts';
import { createFirstInvite, FirstInviteRefused } from '../src/first-invite.ts';
import { memoryAuthz } from '../src/authz.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { lockMembership } from '../src/members.ts';
import type { AuditInput } from '../src/audit-port.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const db = openDb(url);
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to count 幕僚 Agents across owners');
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});

const baseURL = 'http://localhost:4310';
const webOrigin = 'http://localhost:5187';
const clientId = 'fixture.apps.googleusercontent.com';
const allowed = randomUUID() + '@example.test';
const forbidden = randomUUID() + '@example.test';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-google', alg: 'RS256', use: 'sig' };

function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function idToken(email: string, nonce: string | null) {
  const iat = Math.floor(Date.now() / 1000);
  const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({
    sub: email, email, email_verified: true, iss: 'https://accounts.google.com', aud: clientId,
    name: 'Fixture user', iat, exp: iat + 300, nonce,
  });
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}

function cookie(response: Response) {
  return response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
}

void test('mocked Google callback, session tenant, denied email, logout and audit hooks', async (t) => {
  const tokens = new Map<string, string>();
  // Everything the server logs in this test, what each refused request answers (headers and
  // body) and the audit entries are checked at the end for the Google tokens, the OAuth code, state and PKCE
  // verifier, the server's signing secret and the cookies.
  const logged: string[] = [];
  for (const level of ['error', 'warn', 'log', 'info', 'debug'] as const) {
    const print = console[level].bind(console);
    // format() is what console itself prints: an Error's cause and extra fields, Headers, a Map. Still printed, so a
    // failing run shows the server's lines.
    t.mock.method(console, level, (...args: unknown[]) => {
      logged.push(format(...args));
      print(...args);
    });
  }
  const serverSecret = randomUUID() + randomUUID();
  const secrets = new Set<string>(['fixture-access', 'fixture-only', serverSecret]);
  // A cookie's value, and the part before its signature. An empty value is a cookie the server just cleared.
  const keepCookies = (header: string) => {
    for (const part of header.split('; ')) {
      const value = decodeURIComponent(part.slice(part.indexOf('=') + 1));
      if (value) secrets.add(value).add(value.split('.')[0]);
    }
  };
  const answered: string[] = [];
  const keepAnswer = async (response: Response) => {
    answered.push([...response.headers].map(([name, value]) => name + ': ' + value).join('\n') + '\n' + await response.clone().text());
  };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = input instanceof Request ? await input.text() : new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : typeof init?.body === 'string' ? init.body : '');
      const code = new URLSearchParams(body).get('code');
      const verifier = new URLSearchParams(body).get('code_verifier');
      assert.ok(verifier, 'the token request carries the PKCE verifier');
      secrets.add(verifier);
      const token = code ? tokens.get(code) : undefined;
      // A code Google refuses, answered the way some providers do, echoing it back.
      if (!token) return Response.json({ error: 'invalid_grant', error_description: 'Malformed auth code ' + String(code) }, { status: 400 });
      return Response.json({ id_token: token, access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 });
    }
    throw new Error('Unexpected external request');
  });
  const events: AuditInput[] = [];
  const recordedAs: (string | null)[] = [];
  const before = await withSystemTenant(admin, 'tnt_belltech', (tx) => verifyAudit(tx, 'tnt_belltech'));
  const app = createAuthenticatedApp(db, {
    baseURL, webOrigin, secret: serverSecret,
    allowedEmails: new Set([allowed]), google: { clientId, clientSecret: 'fixture-only' },
  }, { async record(tx, input) {
    recordedAs.push((await sql<{ user_id: string | null }>`select nullif(current_setting('app.user_id', true), '') as user_id`
      .execute(tx)).rows[0]?.user_id ?? null);
    await audit.record(tx, input);
    events.push(input);
  } }, { authz: memoryAuthz() });
  const request = (path: string, init?: RequestInit) => app.request(baseURL + path, init);
  const jsonHeaders = { origin: webOrigin, 'content-type': 'application/json' };

  async function login(email: string, refused = false) {
    const start = await request('/api/auth/sign-in/social', {
      method: 'POST', headers: jsonHeaders, body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
    });
    assert.equal(start.status, 200);
    const authorization = new URL(z.object({ url: z.string() }).parse(await start.json()).url);
    assert.equal(authorization.origin, 'https://accounts.google.com');
    assert.equal(authorization.searchParams.get('redirect_uri'), baseURL + '/api/auth/callback/google');
    const code = randomUUID();
    if (!refused) tokens.set(code, idToken(email, authorization.searchParams.get('nonce')));
    const state = authorization.searchParams.get('state');
    assert.ok(state);
    for (const secret of [code, state, tokens.get(code) ?? '']) if (secret) secrets.add(secret);
    keepCookies(cookie(start));
    const query = new URLSearchParams({ code, state });
    return request('/api/auth/callback/google?' + query.toString(), { headers: { cookie: cookie(start) } });
  }

  assert.equal((await request('/api/work-items')).status, 401);
  let busyMs = 0;
  const busy = await admin.transaction().execute(async (tx) => {
    await lockMembership(tx, 'tnt_belltech');
    const watchdog = new AbortController();
    const start = performance.now();
    try {
      return await Promise.race([login(allowed), delay(10_000, undefined, { signal: watchdog.signal })]);
    } finally {
      busyMs = performance.now() - start;
      watchdog.abort();
    }
  });
  assert.ok(busy, 'sign-in answers while the membership lock is still held');
  // The lock is waited for 2 seconds. The limit on the whole answer gives the same 503, but only after 4.8.
  assert.ok(busyMs < 3500, 'the wait for the membership lock has its own limit: ' + String(busyMs));
  // Kept before its body is read below: a body that was read cannot be copied.
  await keepAnswer(busy);
  assert.equal(busy.status, 503);
  assert.equal(z.object({ error: z.object({ code: z.literal('UNAVAILABLE'), retryable: z.literal(true) }) })
    .parse(await busy.json()).error.retryable, true);
  assert.ok(!busy.headers.getSetCookie().some((value) => value.startsWith('better-auth.session_token=')));
  assert.deepEqual(events.map((entry) => entry.action), []);
  const success = await login(allowed);
  assert.equal(success.status, 302);
  assert.ok(success.headers.getSetCookie().some((value) => value.startsWith('better-auth.session_token=') &&
    value.includes('HttpOnly') && value.toLowerCase().includes('samesite=lax')));
  assert.ok(!success.headers.getSetCookie().some((value) => /;\s*Secure(?:;|$)/i.test(value)));
  const authCookie = cookie(success);
  const sessionResponse = await request('/api/auth/get-session', { headers: { cookie: authCookie } });
  assert.equal(sessionResponse.status, 200);
  assert.equal(sessionResponse.headers.get('cache-control'), 'no-store');
  const publicSession = z.strictObject({
    user: z.strictObject({ id: z.string(), name: z.string(), email: z.string(), image: z.string().nullable() }),
    session: z.strictObject({ id: z.string(), activeOrganizationId: z.string(), expiresAt: z.iso.datetime() }),
  }).parse(await sessionResponse.json());
  assert.equal(publicSession.user.email, allowed);
  assert.equal(publicSession.session.activeOrganizationId, 'tnt_belltech');
  const anonymous = await request('/api/auth/get-session');
  assert.equal(anonymous.status, 200);
  assert.equal(await anonymous.json(), null);
  assert.equal((await request('/api/work-items', { headers: { cookie: authCookie } })).status, 200);
  assert.equal((await request('/api/work-items?tenant_id=tnt_other', { headers: { cookie: authCookie } })).status, 400);
  const gated = await request('/api/work-items', {
    method: 'POST', headers: { ...jsonHeaders, cookie: authCookie }, body: JSON.stringify({ title: 'Before the notice' }),
  });
  assert.equal(gated.status, 403);
  assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(await gated.json()).error.code, joinNoticeRequired);
  assert.equal((await request(joinNoticePaths.accept, {
    method: 'POST', headers: { ...jsonHeaders, cookie: authCookie }, body: JSON.stringify({ version: joinNoticeVersion }),
  })).status, 200);
  assert.equal((await request('/api/work-items', {
    method: 'POST', headers: { ...jsonHeaders, cookie: authCookie },
    body: JSON.stringify({ title: 'Fixture', description: '', owner_id: 'usr_fixture', tenant_id: 'tnt_other' }),
  })).status, 400);
  const created = await request('/api/work-items', {
    method: 'POST', headers: { ...jsonHeaders, cookie: authCookie },
    body: JSON.stringify({ title: 'Fixture', description: '', owner_id: 'usr_fixture' }),
  });
  assert.equal(created.status, 201);
  assert.equal(z.object({ tenant_id: z.string() }).parse(await created.json()).tenant_id, 'tnt_belltech');

  const denied = await login(forbidden);
  assert.equal(denied.status, 302);
  assert.ok(denied.headers.get('location')?.includes('error='));
  assert.ok(!denied.headers.getSetCookie().some((value) => value.startsWith('better-auth.session_token=')));
  const sessionToken = /better-auth\.session_token=([^;]+)/.exec(authCookie)?.[1];
  assert.ok(sessionToken, 'the session token is one of the values looked for');
  keepCookies(authCookie);
  // A callback with a code but a state that does not match: refused, and neither is echoed into a log.
  const strayCode = randomUUID();
  secrets.add(strayCode);
  const stray = await request('/api/auth/callback/google?' + new URLSearchParams({ code: strayCode, state: 'not-' + strayCode }).toString());
  assert.equal(stray.status, 302);
  assert.ok(stray.headers.get('location')?.includes('error='));
  // And one whose code Google refuses (the token endpoint echoes it).
  const refused = await login(allowed, true);
  assert.equal(refused.status, 302);
  assert.ok(refused.headers.get('location')?.includes('error='));
  for (const answer of [denied, stray, refused]) await keepAnswer(answer);

  await sql`create function gap10_keep_session() returns trigger language plpgsql as $$ begin return null; end $$`.execute(admin);
  await sql`create trigger gap10_keep_session before delete on "session" for each row execute function gap10_keep_session()`.execute(admin);
  try {
    const kept = await request('/api/auth/sign-out', {
      method: 'POST', headers: { ...jsonHeaders, cookie: authCookie }, body: '{}',
    });
    await keepAnswer(kept);
    assert.equal(kept.status, 500, answered.at(-1));
    assert.ok(!kept.headers.getSetCookie().some((value) => value.startsWith('better-auth.session_token=;')), 'the cookie is not cleared');
    assert.equal((await request('/api/work-items', { headers: { cookie: authCookie } })).status, 200, 'still signed in');
    assert.ok(!events.some((entry) => entry.action === 'auth.logout'));
  } finally {
    await sql`drop trigger gap10_keep_session on "session"`.execute(admin);
    await sql`drop function gap10_keep_session()`.execute(admin);
  }
  assert.equal((await request('/api/auth/sign-out', {
    method: 'POST', headers: { ...jsonHeaders, cookie: authCookie }, body: '{}',
  })).status, 200);
  assert.equal((await request('/api/work-items', { headers: { cookie: authCookie } })).status, 401);
  // Three refusals, each recorded once with no actor: the e-mail that may not sign in, then two callbacks
  // (a state that did not match, a code Google refused).
  assert.deepEqual(events.map((entry) => entry.action),
    ['auth.login', 'work_item.created', 'auth.login_failed', 'auth.login_failed', 'auth.login_failed', 'auth.logout']);
  assert.deepEqual(events.slice(2, 5).map((entry) => entry.actorId), [null, null, null]);
  assert.ok(events[0]?.actorId && events[5]?.actorId, 'sign-in and sign-out name a person');
  assert.deepEqual(recordedAs, events.map((entry) => entry.actorId ?? null));
  const verified = await withSystemTenant(admin, 'tnt_belltech', (tx) => verifyAudit(tx, 'tnt_belltech'));
  assert.equal(verified.firstBreak, null);
  assert.ok(verified.count >= before.count + events.length);
  assert.ok(logged.length > 0, 'the server did log during this test');
  // Every value is long enough to look for: a short one would match by accident, or be skipped without a word.
  assert.deepEqual([...secrets].filter((secret) => secret.length < 8), []);
  const scanned = [...logged, ...answered, JSON.stringify(events)];
  const leaked = [...secrets].filter((secret) => scanned.some((text) => text.includes(secret)));
  assert.deepEqual(leaked, [], 'no token, code, state, verifier, signing secret or cookie in logs, refusals or audit entries');
});

void test('HTTPS auth base URL produces secure cookies', async () => {
  const httpsBaseURL = 'https://localhost:4310';
  const app = createAuthenticatedApp(db, {
    baseURL: httpsBaseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set([allowed]), google: { clientId, clientSecret: 'fixture-only' },
  }, audit);
  const response = await app.request(httpsBaseURL + '/api/auth/sign-in/social', {
    method: 'POST',
    headers: { origin: webOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
  });
  assert.equal(response.status, 200);
  assert.ok(response.headers.getSetCookie().some((value) => value.startsWith('__Secure-better-auth.') &&
    /;\s*Secure(?:;|$)/i.test(value)));
});

void test('unknown auth paths return JSON 404 and body idToken sign-in is refused', async () => {
  const app = createAuthenticatedApp(db, {
    baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set([allowed]), google: { clientId, clientSecret: 'fixture-only' },
  }, audit);
  const errorEnvelope = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string(), retryable: z.boolean() }) });
  for (const [method, path] of [['GET', '/api/auth/unknown'], ['POST', '/api/auth/sign-in/email'], ['GET', '/api/auth/list-sessions']]) {
    const response = await app.request(baseURL + path, { method, headers: { origin: webOrigin, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    assert.equal(response.status, 404);
    assert.equal(errorEnvelope.parse(await response.json()).error.code, 'NOT_FOUND');
  }
  const response = await app.request(baseURL + '/api/auth/sign-in/social', {
    method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', idToken: { token: idToken(allowed, null) } }),
  });
  assert.equal(response.status, 400);
  assert.equal(errorEnvelope.parse(await response.json()).error.code, 'BAD_REQUEST');
  assert.deepEqual(response.headers.getSetCookie(), []);
});

void test('over the invitation limit an address gets 429 and Retry-After; its session is still looked up elsewhere', async () => {
  const app = createAuthenticatedApp(db, {
    baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set([allowed]), google: { clientId, clientSecret: 'fixture-only' },
  }, audit);
  // As Caddy passes it on. Production limits: no rateLimits option.
  const headers = { origin: webOrigin, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.80' };
  const invitations = () => app.request(baseURL + '/api/invitations', { headers });
  for (let n = 0; n < 60; n += 1) assert.equal((await invitations()).status, 401, 'request ' + String(n + 1));
  const refused = await invitations();
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '60');
  assert.equal((await app.request(baseURL + '/api/me', { headers })).status, 401, 'the session is still looked up');
  assert.equal((await invitations()).status, 429, 'and invitations stay refused');
});

void test('first sign-in creates one 幕僚 Agent; concurrent first sign-ins both succeed with one row each', async (t) => {
  const tokens = new Map<string, string>();
  let exchanges = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (href === 'https://oauth2.googleapis.com/token') {
      exchanges += 1;
      const body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '';
      const code = new URLSearchParams(body).get('code') ?? '';
      const token = tokens.get(code);
      // A consumed code is refused, like Google does.
      tokens.delete(code);
      // Widen the race window: both callbacks have exchanged their codes before either looks the user up.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return token ? Response.json({ id_token: token, access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 })
        : Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    throw new Error('Unexpected external request');
  });
  const first = randomUUID() + '@example.test';
  const racing = randomUUID() + '@example.test';
  const app = createAuthenticatedApp(db, {
    baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set([first, racing]), google: { clientId, clientSecret: 'fixture-only' },
    initialTier: (email) => email === first ? 'core' : 'inner',
  }, audit, { authz: memoryAuthz() });
  const request = (path: string, init?: RequestInit) => app.request(baseURL + path, init);
  async function login(email: string) {
    const start = await request('/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
    });
    const authorization = new URL(z.object({ url: z.string() }).parse(await start.json()).url);
    const code = randomUUID();
    tokens.set(code, idToken(email, authorization.searchParams.get('nonce')));
    const query = new URLSearchParams({ code, state: authorization.searchParams.get('state') ?? '' });
    return request('/api/auth/callback/google?' + query.toString(), { headers: { cookie: cookie(start) } });
  }
  async function counts(email: string) {
    return withSystemTenant(db, 'tnt_belltech', async (tx) => {
      const users = await tx.selectFrom('user').select('id').where('email', '=', email).execute();
      const ids = users.map((user) => user.id);
      if (ids.length === 0) return { users: 0, accounts: 0, members: 0, staff: 0, role: null };
      const accounts = (await sql<{ n: number }>`select count(*)::int as n from account where "userId" = any(${ids})`.execute(tx)).rows[0]?.n;
      const members = await tx.selectFrom('member').select('role').where('userId', 'in', ids).execute();
      const staff = await sql<{ n: number }>`select count(*)::int as n from agents where kind = 'staff' and owner_id = any(${ids})`
        .execute(admin);
      return { users: ids.length, accounts, members: members.length, staff: staff.rows[0]?.n, role: members[0]?.role ?? null };
    });
  }
  const loggedIn = (response: Response) => response.status === 302 && !response.headers.get('location')?.includes('error=')
    && response.headers.getSetCookie().some((value) => value.startsWith('better-auth.session_token='));

  assert.ok(loggedIn(await login(first)));
  assert.deepEqual(await counts(first), { users: 1, accounts: 1, members: 1, staff: 1, role: 'member' });
  assert.ok(loggedIn(await login(first)));
  assert.deepEqual(await counts(first), { users: 1, accounts: 1, members: 1, staff: 1, role: 'member' });

  const before = exchanges;
  const [a, b] = await Promise.all([login(racing), login(racing)]);
  assert.ok(loggedIn(a), a.headers.get('location') ?? '');
  assert.ok(loggedIn(b), b.headers.get('location') ?? '');
  assert.equal(exchanges - before, 2, 'each callback exchanged its own code exactly once');
  assert.deepEqual(await counts(racing), { users: 1, accounts: 1, members: 1, staff: 1, role: 'member' });
});

void test('disconnecting Google Drive asks Google to revoke that grant only; the session and signing in again still work', async (t) => {
  const email = randomUUID() + '@example.test';
  const tokens = new Map<string, string>();
  const revoked: (string | null)[] = [];
  let googleRefuses = false;
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    const fields = new URLSearchParams(typeof init?.body === 'string' || init?.body instanceof URLSearchParams ? init.body : '');
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Promise.resolve(Response.json({ keys: [jwk] }));
    if (href === 'https://oauth2.googleapis.com/token') {
      return Promise.resolve(Response.json({ id_token: tokens.get(fields.get('code') ?? ''), access_token: 'fixture-access',
        refresh_token: 'fixture-sign-in', token_type: 'Bearer', expires_in: 300 }));
    }
    if (href === 'https://oauth2.googleapis.com/revoke') {
      revoked.push(fields.get('token'));
      return Promise.resolve(Response.json({}, { status: googleRefuses ? 403 : 200 }));
    }
    return Promise.reject(new Error('Unexpected external request'));
  });
  const config = {
    baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set([email]), google: { clientId, clientSecret: 'fixture-only' },
  };
  const app = createAuthenticatedApp(db, config, audit, { authz: memoryAuthz(), notice: { gate: false } });
  const request = (path: string, init?: RequestInit) => app.request(baseURL + path, init);
  async function login() {
    const start = await request('/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
    });
    const authorization = new URL(z.object({ url: z.string() }).parse(await start.json()).url);
    const code = randomUUID();
    tokens.set(code, idToken(email, authorization.searchParams.get('nonce')));
    const query = new URLSearchParams({ code, state: authorization.searchParams.get('state') ?? '' });
    const done = await request('/api/auth/callback/google?' + query.toString(), { headers: { cookie: cookie(start) } });
    assert.equal(done.status, 302);
    assert.ok(!done.headers.get('location')?.includes('error='), done.headers.get('location') ?? '');
    return cookie(done);
  }
  const signedInAs = async (session: string) => z.object({ user: z.object({ id: z.string(), email: z.string() }) })
    .parse(await (await request('/api/auth/get-session', { headers: { cookie: session } })).json()).user;
  const disconnect = async (session: string) => (await request(driveApiPaths.link,
    { method: 'DELETE', headers: { origin: webOrigin, cookie: session } })).status;

  const session = await login();
  const { id } = await signedInAs(session);
  // Signing in keeps no Google token, so somebody who never connected Drive has nothing to revoke.
  assert.equal(await disconnect(session), 204);
  assert.deepEqual(revoked, []);

  const { secretConfig: key } = await makeAuth(db, config).$context;
  const stored = await symmetricEncrypt({ key, data: 'fixture-drive-grant' });
  await sql`update "account" set "refreshToken" = ${stored}, scope = ${'openid,email,profile,' + driveScope}
    where "userId" = ${id} and "providerId" = 'google'`.execute(admin);
  assert.equal(await disconnect(session), 204);
  assert.deepEqual(revoked, ['fixture-drive-grant']);
  assert.equal((await signedInAs(session)).email, email, 'still signed in');
  assert.equal((await signedInAs(await login())).id, id, 'the same person after signing in again');
  assert.deepEqual(revoked, ['fixture-drive-grant'], 'signing in revokes nothing');

  // Google refuses: the answer says it is not confirmed (200, not 204), and nothing else about the sign-in changes.
  await sql`update "account" set "refreshToken" = ${stored}, scope = ${'openid,email,profile,' + driveScope}
    where "userId" = ${id} and "providerId" = 'google'`.execute(admin);
  googleRefuses = true;
  t.mock.method(console, 'warn', () => undefined);
  assert.equal(await disconnect(session), 200);
  assert.equal(revoked.length, 2);
  assert.equal((await signedInAs(session)).email, email, 'still signed in');
});

/**
 * One person and three servers that share the database and the secret: Google Drive in use, not in use (no DRIVE_ENABLED),
 * and in use without a Google sign-in. Google is mocked; its answer carries a Drive grant when the consent asked for one.
 */
function driveSwitchWorld(t: TestContext) {
  const email = randomUUID() + '@example.test';
  const codes = new Map<string, { id_token: string; drive: boolean }>();
  const revoked: (string | null)[] = [];
  const events: AuditInput[] = [];
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    const fields = new URLSearchParams(typeof init?.body === 'string' || init?.body instanceof URLSearchParams ? init.body : '');
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Promise.resolve(Response.json({ keys: [jwk] }));
    if (href === 'https://oauth2.googleapis.com/token') {
      const issued = codes.get(fields.get('code') ?? '');
      return Promise.resolve(Response.json({ id_token: issued?.id_token, access_token: 'fixture-access', refresh_token: 'fixture-refresh',
        token_type: 'Bearer', expires_in: 300, ...(issued?.drive && { scope: 'openid email profile ' + driveScope }) }));
    }
    if (href === 'https://oauth2.googleapis.com/revoke') {
      revoked.push(fields.get('token'));
      return Promise.resolve(Response.json({}));
    }
    return Promise.reject(new Error('Unexpected external request'));
  });
  const withoutGoogle = { baseURL, webOrigin, secret: randomUUID() + randomUUID(), allowedEmails: new Set([email]) };
  const config = { ...withoutGoogle, google: { clientId, clientSecret: 'fixture-only' } };
  const recording = { async record(tx: Parameters<typeof audit.record>[0], input: AuditInput) {
    await audit.record(tx, input);
    events.push(input);
  } };
  const options = { authz: memoryAuthz(), notice: { gate: false } };
  const on = createAuthenticatedApp(db, config, recording, { ...options, driveEnabled: true });
  const off = createAuthenticatedApp(db, config, recording, options);
  const onWithoutGoogle = createAuthenticatedApp(db, withoutGoogle, recording, { ...options, driveEnabled: true });
  type Server = typeof on;
  const headers = { origin: webOrigin, 'content-type': 'application/json' };
  // Like a browser: an expired (empty) cookie is dropped.
  const cookies = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0] ?? '')
    .filter((pair) => !pair.endsWith('=')).join('; ');
  /** Google sends the person back, to this server, after the consent that `start` began. */
  const comeBack = (server: Server, start: Response, consent: string, session = '') => {
    const asked = new URL(consent).searchParams;
    const code = randomUUID();
    codes.set(code, { id_token: idToken(email, asked.get('nonce')), drive: asked.get('scope')?.split(' ').includes(driveScope) ?? false });
    return server.request(baseURL + '/api/auth/callback/google?' + new URLSearchParams({ code, state: asked.get('state') ?? '' }).toString(),
      { headers: { cookie: [session, cookies(start)].filter(Boolean).join('; ') } });
  };
  return {
    email, on, off, onWithoutGoogle, revoked, events, comeBack,
    async login(server: Server) {
      const start = await server.request(baseURL + '/api/auth/sign-in/social', {
        method: 'POST', headers, body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
      });
      const back = await comeBack(server, start, z.object({ url: z.string() }).parse(await start.json()).url);
      assert.equal(back.status, 302);
      assert.ok(!back.headers.get('location')?.includes('error='), back.headers.get('location') ?? '');
      return cookies(back);
    },
    person: async (server: Server, session: string) => z.object({ user: z.object({ id: z.string(), email: z.string() }) })
      .parse(await (await server.request(baseURL + '/api/auth/get-session', { headers: { cookie: session } })).json()).user,
    status: async (server: Server, session: string) => driveStatus.parse(
      await (await server.request(baseURL + driveApiPaths.status, { headers: { cookie: session } })).json()),
    startLink: (server: Server, session: string) => server.request(baseURL + driveApiPaths.link,
      { method: 'POST', headers: { ...headers, cookie: session }, body: '{}' }),
    unlink: (server: Server, session: string) => server.request(baseURL + driveApiPaths.link,
      { method: 'DELETE', headers: { origin: webOrigin, cookie: session } }),
    /** What is stored of the person's Google grant: both tokens, and whether the scope has Drive. */
    async stored() {
      const rows = (await sql<{ accessToken: string | null; refreshToken: string | null; scope: string | null }>`
        select a."accessToken", a."refreshToken", a.scope from "account" a join "user" u on u.id = a."userId"
        where lower(u.email) = ${email}`.execute(admin)).rows;
      return rows.map((row) => [row.accessToken !== null, row.refreshToken !== null, row.scope?.includes(driveScope) ?? false]);
    },
  };
}

void test('without DRIVE_ENABLED people sign in with Google as before, and nobody can start linking Google Drive', async (t) => {
  const world = driveSwitchWorld(t);
  const session = await world.login(world.off);
  assert.equal((await world.person(world.off, session)).email, world.email, 'signed in');
  assert.deepEqual(await world.status(world.off, session), { available: false, linked: false, disabled: true });
  const refused = await world.startLink(world.off, session);
  assert.equal(refused.status, 404);
  assert.deepEqual(await refused.json(), { error: { code: 'DRIVE_DISABLED', message: driveOffMessage, retryable: false } });

  // Control: the same person where Drive is in use.
  assert.deepEqual(await world.status(world.on, session), { available: true, linked: false });
  const start = await world.startLink(world.on, session);
  assert.equal(start.status, 200);
  assert.ok(new URL(driveLinkStart.parse(await start.json()).url).searchParams.get('scope')?.split(' ').includes(driveScope));
  // In use, but without a Google sign-in there is nothing to link with.
  assert.deepEqual(await world.status(world.onWithoutGoogle, session), { available: false, linked: false });
  const unset = await world.startLink(world.onWithoutGoogle, session);
  assert.equal(unset.status, 503);
  assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(await unset.json()).error.code, 'GOOGLE_LOGIN_UNAVAILABLE');
});

void test('without DRIVE_ENABLED a person who linked Google Drive earlier sees that link and can end it, at Google too', async (t) => {
  const world = driveSwitchWorld(t);
  const session = await world.login(world.on);
  const start = await world.startLink(world.on, session);
  await world.comeBack(world.on, start, driveLinkStart.parse(await start.json()).url, session);
  assert.deepEqual(await world.status(world.on, session), { available: true, linked: true });
  assert.deepEqual(await world.stored(), [[true, true, true]]);

  assert.deepEqual(await world.status(world.off, session), { available: false, linked: true, disabled: true });
  assert.equal((await world.unlink(world.off, session)).status, 204);
  assert.deepEqual(world.revoked, ['fixture-refresh'], 'Google was asked to end that grant');
  assert.deepEqual(await world.stored(), [[false, false, false]]);
  assert.deepEqual(await world.status(world.off, session), { available: false, linked: false, disabled: true });
  assert.equal((await world.person(world.off, session)).email, world.email, 'still signed in');
});

void test('a Google Drive consent that ends on a server without DRIVE_ENABLED links nothing and stores no token', async (t) => {
  const world = driveSwitchWorld(t);
  const session = await world.login(world.on);
  const linkedEvents = () => world.events.filter((entry) => entry.action === 'drive.linked').length;
  const late = await world.startLink(world.on, session);
  assert.equal((await world.comeBack(world.off, late, driveLinkStart.parse(await late.json()).url, session)).status, 302);
  assert.deepEqual(await world.stored(), [[false, false, false]]);
  assert.equal(linkedEvents(), 0);
  assert.equal((await world.person(world.off, session)).email, world.email, 'still signed in');
  assert.equal(world.events.filter((entry) => entry.action === 'auth.login_failed').length, 1);

  // Control: the same consent where Drive is in use.
  const start = await world.startLink(world.on, session);
  assert.equal((await world.comeBack(world.on, start, driveLinkStart.parse(await start.json()).url, session)).status, 302);
  assert.deepEqual(await world.stored(), [[true, true, true]]);
  assert.equal(linkedEvents(), 1);
});

void test('only a verified invitee can join; cancellation, expiry, guest channels and member revocation', async (t) => {
  const tokens = new Map<string, string>();
  const authzUrl = process.env.OPENFGA_TEST_URL;
  const authzOrigin = authzUrl && new URL(authzUrl).origin;
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Promise.resolve(Response.json({ keys: [jwk] }));
    if (href === 'https://oauth2.googleapis.com/token') {
      const body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '';
      const code = new URLSearchParams(body).get('code') ?? '';
      const token = tokens.get(code);
      tokens.delete(code);
      return Promise.resolve(token ? Response.json({ id_token: token, access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 })
        : Response.json({ error: 'invalid_grant' }, { status: 400 }));
    }
    if (authzOrigin && new URL(href).origin === authzOrigin) return localFetch(input, init);
    throw new Error('Unexpected external request');
  });
  const unique = randomUUID();
  const email = (label: string) => label + '-' + unique + '@example.test';
  const coreEmail = email('core');
  const innerEmail = email('inner');
  const outerEmail = email('outer');
  const guestEmail = email('guest');
  const expiredEmail = email('expired');
  const canceledEmail = email('canceled');
  const lateEmail = email('s6p157-late');
  const preaccepted = { preaccepted: new Set([coreEmail, innerEmail, outerEmail, guestEmail, expiredEmail, canceledEmail, lateEmail]) };
  const service = authzUrl ? openFgaAuthz({ apiUrl: authzUrl, ...fgaTestOptions }) : memoryAuthz();
  const authzSync = new TestAuthzSync(db, service);
  const config = {
    baseURL, webOrigin, secret: randomUUID() + randomUUID(), google: { clientId, clientSecret: 'fixture-only' },
  };
  const seed = createAuthenticatedApp(db, {
    ...config, allowedEmails: new Set([coreEmail, innerEmail, outerEmail]),
    initialTier: (address) => address === coreEmail ? 'core' : address === innerEmail ? 'inner' : 'outer',
  }, audit, { authzSync, notice: preaccepted });
  const app = createAuthenticatedApp(db, config, audit, { authzSync, notice: preaccepted });
  async function login(address: string, fixtures = false) {
    const request = (path: string, init?: RequestInit) => (fixtures ? seed : app).request(baseURL + path, init);
    const start = await request('/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
    });
    const authorization = new URL(z.object({ url: z.string() }).parse(await start.json()).url);
    const code = randomUUID();
    tokens.set(code, idToken(address, authorization.searchParams.get('nonce')));
    const query = new URLSearchParams({ code, state: authorization.searchParams.get('state') ?? '' });
    const response = await request('/api/auth/callback/google?' + query.toString(), { headers: { cookie: cookie(start) } });
    return response.headers.getSetCookie().some((header) => /session_token=[^;]/.test(header)) ? cookie(response) : '';
  }
  const call = (session: string, path: string, method = 'GET', body?: object) => app.request(baseURL + '/api' + path, {
    method, headers: { origin: webOrigin, cookie: session, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const core = await login(coreEmail, true);
  const inner = await login(innerEmail, true);
  const outer = await login(outerEmail, true);
  assert.ok(core && inner && outer);
  const room = await call(core, '/channels', 'POST', { name: 'wo46-' + unique, visibility: 'public', data_level: 'public' });
  assert.equal(room.status, 201);
  const roomId = z.object({ id: z.string() }).parse(await room.json()).id;
  const unitMade = await call(core, '/org-units', 'POST', { kind: 'department', name: 'wo46-unit-' + unique.slice(0, 8),
    description: '', due_on: null, data_level: 'internal', member_ids: [], agent_ids: [] });
  assert.equal(unitMade.status, 201, await unitMade.clone().text());
  const unitChannelId = z.object({ channel_id: z.string() }).parse(await unitMade.json()).channel_id;
  const unitInvitee = email('unit-invitee');
  for (const extra of [{ tier: 'guest', channel_ids: [unitChannelId] }, { tier: 'outer', channel_ids: [roomId, unitChannelId] }]) {
    const refused = await call(core, '/invitations', 'POST', { email: unitInvitee, ...extra });
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(await refused.json()).error.code, 'UNIT_CHANNEL');
  }
  assert.equal((await sql<{ n: number }>`select count(*)::int as n from "invitation" where email = ${unitInvitee}`
    .execute(admin)).rows[0]?.n, 0);
  const coreInviteeEmail = email('core-invitee');
  const coreUser = (await sql<{ id: string; tenant_id: string }>`select u.id, m."organizationId" as tenant_id from "user" u
    join "member" m on m."userId" = u.id where u.email = ${coreEmail}`.execute(admin)).rows[0];
  const adminBefore = (await sql<{ admin_user_id: string | null }>`select admin_user_id from tenant_settings
    where tenant_id = ${coreUser.tenant_id}`.execute(admin)).rows.at(0)?.admin_user_id ?? null;
  const setAdmin = (id: string | null) => sql`update tenant_settings set admin_user_id = ${id}
    where tenant_id = ${coreUser.tenant_id}`.execute(admin);
  assert.notEqual(adminBefore, coreUser.id);
  assert.equal((await call(core, '/invitations', 'POST', { email: coreInviteeEmail, tier: 'core' })).status, 403);
  await setAdmin(coreUser.id);
  const coreInvite = await call(core, '/invitations', 'POST', { email: coreInviteeEmail, tier: 'core' });
  assert.equal(coreInvite.status, 201, await coreInvite.clone().text());
  const coreInviteId = z.object({ id: z.string() }).parse(await coreInvite.json()).id;
  await setAdmin(adminBefore);
  const coreInvitee = await login(coreInviteeEmail);
  assert.ok(coreInvitee);
  assert.equal((await call(coreInvitee, '/invitations/' + coreInviteId + '/accept', 'POST')).status, 403);
  await setAdmin(coreUser.id);
  const joinedCore = await call(coreInvitee, '/invitations/' + coreInviteId + '/accept', 'POST');
  assert.equal(joinedCore.status, 200, await joinedCore.clone().text());
  assert.equal(z.object({ tier: z.string() }).parse(await (await call(coreInvitee, '/me')).json()).tier, 'core');
  await setAdmin(adminBefore);
  assert.equal(await login(guestEmail), '');
  assert.equal((await call(inner, '/invitations', 'POST', { email: guestEmail, tier: 'inner' })).status, 403);
  assert.equal((await call(outer, '/invitations', 'POST', { email: guestEmail })).status, 403);
  assert.equal((await call(core, '/invitations', 'POST', { email: guestEmail, tier: 'guest' })).status, 400);
  assert.equal((await call(inner, '/invitations', 'POST', {
    email: guestEmail, tier: 'guest', channel_ids: [roomId],
  })).status, 403);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const created = await call(core, '/invitations', 'POST', {
    email: guestEmail, tier: 'guest', expires_at: expiresAt, channel_ids: [roomId],
  });
  assert.equal(created.status, 201, await created.clone().text());
  const invitation = z.object({ id: z.string(), expires_at: z.string(), invite_url: z.string() }).parse(await created.json());
  assert.equal(invitation.expires_at, expiresAt);
  assert.equal(invitation.invite_url, webOrigin + '/invite/' + invitation.id);
  // One audit entry per invitation, and the library's own refusals keep their code and leave nothing behind.
  const inviteRecords = async () => (await sql<{ actor_id: string; metadata: unknown }>`select actor_id, metadata from audit_records
    where tenant_id = ${coreUser.tenant_id} and action = 'invitation.created' and object_id = ${invitation.id}`.execute(admin)).rows;
  assert.deepEqual(await inviteRecords(), [{ actor_id: coreUser.id, metadata: { tier: 'guest', channel_count: 1 } }]);
  for (const body of [{ email: guestEmail, tier: 'guest', channel_ids: [roomId] }, { email: outerEmail, tier: 'outer' }]) {
    const refused = await call(core, '/invitations', 'POST', body);
    assert.equal(refused.status, 400, await refused.clone().text());
    assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(await refused.json()).error.code, 'BAD_REQUEST');
  }
  assert.deepEqual((await sql<{ email: string }>`select email from "invitation" where email in (${guestEmail}, ${outerEmail})`
    .execute(admin)).rows, [{ email: guestEmail }]);
  assert.equal((await call(outer, '/invitations/' + invitation.id + '/accept', 'POST')).status, 403);
  const guest = await login(guestEmail);
  assert.ok(guest);
  assert.equal((await call(guest, '/members')).status, 401);
  const tooLarge = await call(guest, '/invitations/' + invitation.id + '/accept', 'POST', { a: 'x'.repeat(129 * 1024) });
  assert.equal(tooLarge.status, 413, await tooLarge.clone().text());
  assert.equal(tooLarge.headers.get('connection'), 'close');
  assert.equal((await call(guest, '/members')).status, 401);
  const inviter = z.object({ user_id: z.string() }).parse(await (await call(core, '/me')).json()).user_id;
  const work = await mayRunComputerUse(admin, 'tnt_belltech', inviter);
  const waits = await call(core, '/invitations', 'POST', { email: email('cu-waits') });
  assert.equal(waits.status, 400, 'an invitation while Computer Use may run');
  assert.ok((await waits.text()).includes(computerUseRunningText));
  const accepted = await call(guest, '/invitations/' + invitation.id + '/accept', 'POST');
  assert.equal(accepted.status, 200, await accepted.clone().text());
  await work.stop();
  assert.equal((await call(guest, '/invitations/' + invitation.id + '/accept', 'POST')).status, 404);
  const user = z.object({ user_id: z.string(), tier: z.literal('guest') }).parse(await (await call(guest, '/me')).json());
  assert.equal((await call(guest, '/channels/' + roomId)).status, 200);
  const otherRoom = await call(core, '/channels', 'POST', { name: 'wo46-other-' + unique });
  const otherId = z.object({ id: z.string() }).parse(await otherRoom.json()).id;
  assert.equal((await call(guest, '/channels/' + otherId)).status, 404);
  assert.equal((await call(core, '/members/' + user.user_id, 'DELETE')).status, 204);
  assert.equal((await call(guest, '/members')).status, 401);
  const departedGuest = await login(guestEmail);
  assert.ok(departedGuest, 'the grace period lets a departed guest sign in for export');
  assert.equal((await call(departedGuest, '/channels/' + roomId)).status, 401);
  assert.equal((await call(departedGuest, '/members')).status, 401);
  assert.equal(await service.checkTenant('tnt_belltech', user.user_id, 'read_public'), false);
  assert.equal(await service.canJoinPublic('tnt_belltech', user.user_id, roomId), false);

  const canceled = await call(core, '/invitations', 'POST', { email: canceledEmail });
  const canceledId = z.object({ id: z.string() }).parse(await canceled.json()).id;
  assert.equal((await call(core, '/invitations/' + canceledId, 'DELETE')).status, 204);
  assert.equal(await login(canceledEmail), '');
  const expiring = await call(inner, '/invitations', 'POST', {
    email: expiredEmail, expires_at: new Date(Date.now() + 1000).toISOString(),
  });
  assert.equal(expiring.status, 201, await expiring.clone().text());
  await new Promise((resolve) => setTimeout(resolve, 1050));
  assert.equal(await login(expiredEmail), '');

  const late = await call(inner, '/invitations', 'POST', { email: lateEmail });
  assert.equal(late.status, 201, await late.clone().text());
  const lateId = z.object({ id: z.string() }).parse(await late.json()).id;
  const innerId = (await sql<{ id: string }>`select id from "user" where email = ${innerEmail}`.execute(admin)).rows[0].id;
  const setInnerTier = (tier: string) => sql`update member_tiers set tier = ${tier}
    where tenant_id = ${coreUser.tenant_id} and user_id = ${innerId}`.execute(admin);
  const lateStatus = async () => (await sql<{ status: string }>`select status from "invitation" where id = ${lateId}`
    .execute(admin)).rows[0]?.status;
  await setInnerTier('outer');
  try {
    assert.equal(await lateStatus(), 'canceled');
    await sql`update "invitation" set status = 'pending' where id = ${lateId}`.execute(admin);
    const listed = invitationList.parse(await (await call(core, '/invitations')).json()).items;
    assert.equal(listed.find((item) => item.id === lateId)?.status, 'expired');
    const lateInvitee = await login(lateEmail);
    assert.ok(lateInvitee);
    assert.equal((await call(lateInvitee, '/invitations/' + lateId + '/accept', 'POST')).status, 403);
    assert.equal(await lateStatus(), 'pending');
  } finally {
    await setInnerTier('inner');
  }
});

async function freshInstall(t: TestContext) {
  const scratch = 'br_s6p183_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const inScratch = (value: string) => {
    const next = new URL(value);
    next.pathname = '/' + scratch;
    return next.toString();
  };
  await sql.raw('create database ' + scratch).execute(admin);
  const fresh = openDb(inScratch(url ?? ''));
  const owner = openDb(inScratch(adminUrl ?? ''));
  t.after(async () => {
    await Promise.all([fresh.destroy(), owner.destroy()]);
    await sql.raw('drop database if exists ' + scratch + ' with (force)').execute(admin);
  });
  // As on the host: the owner's connection and the public origin, nothing of the API's.
  const command = (...args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', ...args], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { PATH: process.env.PATH, DATABASE_MIGRATION_URL: inScratch(adminUrl ?? ''), WEB_ORIGIN: webOrigin }, encoding: 'utf8',
  });
  for (const step of ['migrate', 'seed']) {
    const done = command('src/db-cli.ts', step);
    assert.equal(done.status, 0, done.stderr);
  }
  const tokens = new Map<string, string>();
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Promise.resolve(Response.json({ keys: [jwk] }));
    if (href !== 'https://oauth2.googleapis.com/token') throw new Error('Unexpected external request');
    const body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '';
    return Promise.resolve(Response.json({ id_token: tokens.get(new URLSearchParams(body).get('code') ?? ''),
      access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 }));
  });
  const authzSync = new TestAuthzSync(fresh, memoryAuthz());
  t.after(() => authzSync.stopRetry());
  const app = createAuthenticatedApp(fresh, {
    baseURL, webOrigin, secret: randomUUID() + randomUUID(), google: { clientId, clientSecret: 'fixture-only' },
  }, audit, { authzSync });
  const login = async (address: string) => {
    const start = await app.request(baseURL + '/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
    });
    const authorization = new URL(z.object({ url: z.string() }).parse(await start.json()).url);
    const code = randomUUID();
    tokens.set(code, idToken(address, authorization.searchParams.get('nonce')));
    const query = new URLSearchParams({ code, state: authorization.searchParams.get('state') ?? '' });
    const response = await app.request(baseURL + '/api/auth/callback/google?' + query.toString(), { headers: { cookie: cookie(start) } });
    return response.headers.getSetCookie().some((header) => /session_token=[^;]/.test(header)) ? cookie(response) : '';
  };
  const accept = (session: string, id: string) => app.request(baseURL + '/api/invitations/' + id + '/accept', {
    method: 'POST', headers: { origin: webOrigin, cookie: session, 'content-type': 'application/json' },
  });
  // What someone with the owner's password can do by hand: a core invitation written by hand. inviterId must name a
  // "user" row (002), and a fresh install has none, so one is made as well.
  const handInvite = async (address: string) => {
    const id = 'inv_' + randomUUID();
    await sql`insert into "user" (id, name, email, "emailVerified") values ('usr_s6p183_hand', 'Bell Tech', 'hand@example.invalid', false)
      on conflict do nothing`.execute(owner);
    await sql`insert into "invitation" (id, "organizationId", email, role, tier, status, "expiresAt", "inviterId")
      values (${id}, 'tnt_belltech', ${address}, 'member', 'core', 'pending', now() + interval '1 day', 'usr_s6p183_hand')`.execute(owner);
    return id;
  };
  const count = async () => (await sql<{ members: number; admin: string | null }>`select
    (select count(*)::int from "member") as members,
    (select admin_user_id from tenant_settings where tenant_id = 'tnt_belltech') as admin`.execute(owner)).rows[0];
  const invite = (email: string, replace = false) => createFirstInvite(owner, audit, 'tnt_belltech', { email, replace });
  const audits = async () => (await sql<{ action: string; actor: string | null; object: string; metadata: unknown }>`select action,
    actor_id as actor, object_id as object, metadata from audit_records where action like 'invitation.%' order by seq`.execute(owner)).rows;
  const pending = async () => (await sql<{ id: string }>`select id from "invitation" where status = 'pending' order by id`
    .execute(owner)).rows.map((row) => row.id);
  return { fresh, owner, login, accept, handInvite, count, command, invite, audits, pending };
}
type Install = Awaited<ReturnType<typeof freshInstall>>;
type OwnerTx = Parameters<Parameters<ReturnType<Install['owner']['transaction']>['execute']>[0]>[0];

/** Runs `work` as the owner with the invitee signed in, and takes everything back. The owner passes 078's triggers, so
 *  what is refused in here is refused by 141 itself. */
async function undone<T>(install: Install, userId: string, work: (tx: OwnerTx) => Promise<T>) {
  const undo = new Error('undo');
  let result: { value: T } | undefined;
  await install.owner.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', 'tnt_belltech', true), set_config('app.user_id', ${userId}, true)`.execute(tx);
    result = { value: await work(tx) };
    throw undo;
  }).catch((error: unknown) => { if (error !== undo) throw error; });
  assert.ok(result);
  return result.value;
}
const joinRows = async (tx: OwnerTx, id: string, userId: string) => {
  await sql`update "invitation" set status = 'accepted' where id = ${id}`.execute(tx);
  await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
    values (${randomUUID()}, 'tnt_belltech', ${userId}, 'member', now())`.execute(tx);
};
const userIdOf = async (install: Install, email: string) =>
  (await sql<{ id: string }>`select id from "user" where email = ${email}`.execute(install.owner)).rows[0].id;

void test('the first person opens the command\'s link and becomes the core admin of a fresh install', async (t) => {
  const install = await freshInstall(t);
  const address = 's6p183-first-' + randomUUID() + '@example.test';
  assert.deepEqual(await install.count(), { members: 0, admin: null });
  assert.equal(await install.login(address), '', 'without an invitation nobody signs in');
  const made = install.command('src/first-invite-cli.ts', '--email', address);
  assert.equal(made.status, 0, made.stderr);
  const id = /http:\/\/localhost:5187\/invite\/(inv_[0-9a-f-]{36})\n/.exec(made.stdout)?.[1] ?? '';
  assert.ok(id, 'the link is printed: ' + made.stdout);
  const days = (await sql<{ days: number }>`select (round(extract(epoch from "expiresAt" - now()) / 3600) / 24)::int as days
    from "invitation" where id = ${id}`.execute(install.owner)).rows[0].days;
  assert.equal(days, 3);
  const session = await install.login(address);
  assert.ok(session, 'the invited address signs in');
  const joined = await install.accept(session, id);
  assert.equal(joined.status, 200, await joined.clone().text());
  assert.deepEqual(await joined.json(), { tenant_id: 'tnt_belltech', tier: 'core' });
  const userId = await userIdOf(install, address);
  assert.deepEqual(await install.count(), { members: 1, admin: userId });
  assert.deepEqual((await sql`select t.tier, t.updated_by, f.used_at is not null as used,
    (select count(*)::int from agents a where a.owner_id = t.user_id and a.kind = 'staff') as staff
    from member_tiers t join first_core_invitations f using (tenant_id)`.execute(install.owner)).rows,
  [{ tier: 'core', updated_by: null, used: true, staff: 1 }]);
  assert.deepEqual(await install.audits(), [
    { action: 'invitation.first_core_created', actor: null, object: id, metadata: { reason: 'bell_tech' } },
    { action: 'invitation.accepted', actor: userId, object: id,
      metadata: { tier: 'core', channel_count: 0, skipped_channel_count: 0, first_core: true } },
  ]);
  assert.equal((await withSystemTenant(install.owner, 'tnt_belltech', (tx) => verifyAudit(tx, 'tnt_belltech'))).firstBreak, null);
  // Closed from now on, for the command and the link.
  const again = install.command('src/first-invite-cli.ts', '--email', 'second@example.test', '--replace');
  assert.equal(again.status, 2, again.stderr);
  assert.match(again.stderr, /已經有成員或管理員/);
  assert.equal((await install.accept(session, id)).status, 404);
  assert.deepEqual(await install.pending(), []);
});

void test('a hand-written core invitation is refused by the API and by the database', async (t) => {
  const install = await freshInstall(t);
  const address = 's6p183-hand-' + randomUUID() + '@example.test';
  const id = await install.handInvite(address);
  const session = await install.login(address);
  assert.ok(session);
  assert.equal((await install.accept(session, id)).status, 403);
  // An open invitation marked for someone else does not help the hand-written one.
  await install.invite('s6p183-other-' + randomUUID() + '@example.test');
  assert.equal((await install.accept(session, id)).status, 403);
  // The database on its own, as if the API's checks were gone: 116 br_apply_invitation and 141.
  const userId = await userIdOf(install, address);
  const scope = { tenantId: 'tnt_belltech', userId };
  assert.deepEqual((await withSession(install.fresh, scope, (tx) =>
    sql`select br_is_first_core_invitation(${id}) as ok`.execute(tx))).rows, [{ ok: false }]);
  for (const [apply, refused] of [
    [sql`select channel_id from br_apply_invitation(${id})`, /core invitation from someone who is not this company's admin/],
    [sql`select br_apply_first_core_invitation(${id})`, /not this company's open first core invitation/],
  ] as const) {
    await assert.rejects(withSession(install.fresh, scope, async (tx) => {
      await sql`update "invitation" set status = 'accepted' where id = ${id}`.execute(tx);
      await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
        values (${randomUUID()}, 'tnt_belltech', ${userId}, 'member', now())`.execute(tx);
      await apply.execute(tx);
    }), refused);
  }
  assert.deepEqual(await install.count(), { members: 0, admin: null });
});

void test('the first core invitation counts only while every condition holds', async (t) => {
  const install = await freshInstall(t);
  const address = 's6p183-guard-' + randomUUID() + '@example.test';
  const { id } = await install.invite(address);
  const session = await install.login(address);
  const userId = await userIdOf(install, address);
  const other = 'usr_s6p183_other';
  await sql`insert into "user" (id, name, email, "emailVerified") values (${other}, 'Other', 'other@example.test', true)`.execute(install.owner);
  const breaks: [string, (tx: OwnerTx) => Promise<unknown>, RegExp][] = [
    ['used', (tx) => sql`update first_core_invitations set used_at = now()`.execute(tx), /not this company's open/],
    ['no marker', (tx) => sql`delete from first_core_invitations`.execute(tx), /not this company's open/],
    ['a member', (tx) => sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
      values ('mem_s6p183', 'tnt_belltech', ${other}, 'member', now())`.execute(tx), /already has a member/],
    ['an admin', (tx) => sql`insert into tenant_settings (tenant_id, admin_user_id) values ('tnt_belltech', ${other})`.execute(tx), /already has an admin/],
    ['another email', (tx) => sql`update "user" set email = 'changed@example.test' where id = ${userId}`.execute(tx), /only by its invitee/],
    ['unverified', (tx) => sql`update "user" set "emailVerified" = false where id = ${userId}`.execute(tx), /only by its invitee/],
    ['expired', (tx) => sql`update "invitation" set "expiresAt" = now() - interval '1 second' where id = ${id}`.execute(tx), /only by its invitee/],
    ['not core', (tx) => sql`update "invitation" set tier = 'inner' where id = ${id}`.execute(tx), /only by its invitee/],
    ['a channel', (tx) => sql`update "invitation" set "channelIds" = 'ch_x' where id = ${id}`.execute(tx), /only by its invitee/],
  ];
  const ask = async (tx: OwnerTx) => (await sql<{ ok: boolean }>`select br_is_first_core_invitation(${id}) as ok`.execute(tx)).rows[0].ok;
  const apply = (tx: OwnerTx) => sql`select br_apply_first_core_invitation(${id})`.execute(tx);
  // The control: with nothing broken both say yes, so each refusal below comes from that one break.
  assert.equal(await undone(install, userId, ask), true);
  assert.equal(await undone(install, userId, async (tx) => {
    await joinRows(tx, id, userId);
    await apply(tx);
    return (await sql<{ admin: string }>`select br_workspace_admin() as admin`.execute(tx)).rows[0].admin;
  }), userId);
  for (const [name, change, refused] of breaks) {
    assert.equal(await undone(install, userId, async (tx) => { await change(tx); return ask(tx); }), false, 'asked: ' + name);
    await assert.rejects(undone(install, userId, async (tx) => { await change(tx); await joinRows(tx, id, userId); await apply(tx); }),
      (error: { code?: string; message: string }) => error.code === '42501' && refused.test(error.message), 'applied: ' + name);
  }
  // Another company's session, and nobody signed in.
  assert.equal(await undone(install, userId, async (tx) => {
    await sql`select set_config('app.tenant_id', 'tnt_other', true)`.execute(tx); return ask(tx);
  }), false);
  assert.equal(await undone(install, '', ask), false);
  // Accepting, and not joining in this transaction, is not enough.
  await assert.rejects(undone(install, userId, async (tx) => {
    await sql`update "invitation" set status = 'accepted' where id = ${id}`.execute(tx); await apply(tx);
  }), /only by its invitee/);
  await assert.rejects(undone(install, userId, async (tx) => {
    await sql`alter table member_tiers disable trigger member_tiers_first_core_admin`.execute(tx);
    await joinRows(tx, id, userId);
    await apply(tx);
  }), /did not become the core admin/);
  // Through the API, with the break really there: a member, then a used marker.
  await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
    values ('mem_s6p183', 'tnt_belltech', ${other}, 'member', now())`.execute(install.owner);
  assert.equal((await install.accept(session, id)).status, 403);
  await assert.rejects(install.invite(address), /已經有成員或管理員/);
  await sql`delete from "member"`.execute(install.owner);
  await sql`delete from member_tiers`.execute(install.owner);
  await sql`update first_core_invitations set used_at = now()`.execute(install.owner);
  assert.equal((await install.accept(session, id)).status, 403);
  await assert.rejects(install.invite(address), (error) => error instanceof FirstInviteRefused && error.message.includes('已經被接受過'));
  await assert.rejects(install.invite('new@example.test', true), FirstInviteRefused);
  assert.deepEqual(await install.count(), { members: 0, admin: null });
  // Accepted and joined in an earlier transaction: neither row is this transaction's.
  await sql`update first_core_invitations set used_at = null`.execute(install.owner);
  await install.owner.transaction().execute((tx) => joinRows(tx, id, userId));
  await assert.rejects(undone(install, userId, apply), /only by its invitee/);
});

void test('the command makes one invitation, however often and by however many it is run', async (t) => {
  const install = await freshInstall(t);
  // Both at once: the second waits for the first's membership lock, and then finds its invitation.
  let both: Promise<Awaited<ReturnType<Install['invite']>>[]> | undefined;
  await install.owner.transaction().execute(async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended('tenant-membership:tnt_belltech', 0))`.execute(tx);
    both = Promise.all([install.invite('First@Example.test'), install.invite('first@example.test')]);
    both.catch(() => undefined);
    const until = Date.now() + 10_000;
    let waiting = 0;
    while (waiting < 2 && Date.now() < until) {
      waiting = (await sql<{ n: number }>`select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database
        where l.locktype = 'advisory' and not l.granted and d.datname = current_database()`.execute(tx)).rows[0].n;
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.equal(waiting, 2, 'both runs wait for the membership lock');
  });
  const [one, two] = await (both ?? []);
  assert.equal(one.id, two.id);
  assert.deepEqual([one.created, two.created].sort(), [false, true]);
  assert.deepEqual(await install.pending(), [one.id]);
  // Another address: refused, naming the one that holds it; nothing written. --replace cancels and makes the new one.
  const refused = install.command('src/first-invite-cli.ts', '--email', 'right@example.test');
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /first@example\.test，不是 right@example\.test/);
  assert.deepEqual(await install.pending(), [one.id]);
  const oldSession = await install.login('first@example.test');
  const replaced = install.command('src/first-invite-cli.ts', '--email', 'right@example.test', '--replace');
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /已取消給 first@example\.test 的邀請，換成 right@example\.test/);
  const [current, ...more] = await install.pending();
  assert.deepEqual(more, []);
  assert.notEqual(current, one.id);
  assert.equal((await install.accept(oldSession, one.id)).status, 404);
  // Past its 3 days: a new one, and the old one is canceled.
  await sql`update "invitation" set "expiresAt" = now() - interval '1 second' where id = ${current}`.execute(install.owner);
  const renewed = await install.invite('right@example.test');
  assert.equal(renewed.created, true);
  assert.deepEqual(await install.pending(), [renewed.id]);
  const bellTechs = { actor: null, metadata: { reason: 'bell_tech' } };
  assert.deepEqual(await install.audits(), [
    { action: 'invitation.first_core_created', object: one.id, ...bellTechs },
    { action: 'invitation.canceled', object: one.id, ...bellTechs },
    { action: 'invitation.first_core_created', object: current, ...bellTechs },
    { action: 'invitation.canceled', object: current, ...bellTechs },
    { action: 'invitation.first_core_created', object: renewed.id, ...bellTechs },
  ]);
  assert.equal((await withSystemTenant(install.owner, 'tnt_belltech', (tx) => verifyAudit(tx, 'tnt_belltech'))).firstBreak, null);
  // An admin without a member row closes it too. A bad or missing address never reaches the database.
  await sql`insert into tenant_settings (tenant_id, admin_user_id) values ('tnt_belltech', 'usr_system')`.execute(install.owner);
  await assert.rejects(install.invite('right@example.test'), /已經有成員或管理員/);
  for (const args of [[], ['--email', 'nobody']]) {
    const bad = install.command('src/first-invite-cli.ts', ...args);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--email <address> is required/);
  }
});

void test('the command never takes over a usr_system that is not its own', async (t) => {
  const install = await freshInstall(t);
  const system = (email: string, verified: boolean) => sql`insert into "user" (id, name, email, "emailVerified")
    values ('usr_system', 'Someone', ${email}, ${verified})`.execute(install.owner);
  const own = 'system@brain-ripple.invalid';
  const cases: [string, () => Promise<unknown>][] = [
    ['another email', () => system('someone@example.test', false)],
    ['verified', () => system(own, true)],
    ['signs in', async () => {
      await system(own, false);
      await sql`insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
        values ('acc_s6p183', 'x', 'google', 'usr_system', now(), now())`.execute(install.owner);
    }],
    ['signed in', async () => {
      await system(own, false);
      await sql`insert into "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
        values ('ses_s6p183', 'x', 'usr_system', now() + interval '1 hour', now(), now())`.execute(install.owner);
    }],
    ['a member elsewhere', async () => {
      await system(own, false);
      await sql`insert into tenants (id, name) values ('tnt_elsewhere', 'Elsewhere')`.execute(install.owner);
      await sql`insert into "organization" (id, name, slug, "createdAt") values ('tnt_elsewhere', 'Elsewhere', 'elsewhere', now())`.execute(install.owner);
      await sql`insert into "member" (id, "organizationId", "userId", role, "createdAt")
        values ('mem_elsewhere', 'tnt_elsewhere', 'usr_system', 'member', now())`.execute(install.owner);
    }],
  ];
  for (const [name, arrange] of cases) {
    await arrange();
    await assert.rejects(install.invite('first@example.test'), /不是這個指令建的系統使用者/, name);
    assert.deepEqual([await install.pending(), await install.audits()], [[], []], name + ': nothing written');
    for (const table of ['account', 'session', 'member', 'member_tiers']) await sql`delete from ${sql.table(table)}`.execute(install.owner);
    await sql`delete from "user" where id = 'usr_system'`.execute(install.owner);
  }
  assert.equal((await install.invite('first@example.test')).created, true);
  assert.equal(await install.login(own), '', 'nobody signs in as the system user');
});

void test('the 5-second cleanup leaves the open first invitation alone and still cancels the others', async (t) => {
  const install = await freshInstall(t);
  const stale = async () => (await sql<{ id: string }>`select br_stale_core_invitation_tenants() as id`.execute(install.owner)).rows.map((row) => row.id);
  const cancel = async () => (await withSystemTenant(install.fresh, 'tnt_belltech', (tx) =>
    sql<{ id: string }>`select br_cancel_stale_core_invitations() as id`.execute(tx))).rows.map((row) => row.id);
  const { id } = await install.invite('first@example.test');
  // A fresh seed has no tenant_settings row; a saved setting leaves one with no admin.
  for (const start of ['no row', 'a row without an admin']) {
    if (start !== 'no row') await sql`insert into tenant_settings (tenant_id) values ('tnt_belltech')`.execute(install.owner);
    assert.deepEqual(await stale(), [], start);
    assert.deepEqual(await cancel(), [], start);
    assert.deepEqual(await install.pending(), [id], start);
  }
  const byHand = await install.handInvite('hand@example.test');
  assert.deepEqual(await stale(), ['tnt_belltech']);
  assert.deepEqual(await cancel(), [byHand]);
  assert.deepEqual(await install.pending(), [id]);
  // No longer open (the company has an admin): canceled like any other.
  await sql`update tenant_settings set admin_user_id = 'usr_s6p183_hand'`.execute(install.owner);
  assert.deepEqual(await stale(), ['tnt_belltech']);
  assert.deepEqual(await cancel(), [id]);
});
