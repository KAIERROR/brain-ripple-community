import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createAuthenticatedApp } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';

const db = openDb(process.env.DATABASE_URL ?? '');
const admin = openDb(process.env.DATABASE_ADMIN_TEST_URL ?? '');
after(async () => { await db.destroy(); await admin.destroy(); });

const webOrigin = 'http://localhost:5187';
const clientId = 'fixture.apps.googleusercontent.com';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 's6p55', alg: 'RS256', use: 'sig' };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const cookies = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
const sessionCookie = (response: Response) => response.headers.getSetCookie().find((value) => /session_token=[^;]/.test(value));

const tokens = new Map<string, string>();
let verifier = '';
beforeEach((t) => {
  (t as TestContext).mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (href !== 'https://oauth2.googleapis.com/token') throw new Error('Unexpected external request');
    const body = new URLSearchParams(input instanceof Request ? await input.text() : init?.body as string);
    verifier = body.get('code_verifier') ?? '';
    return Response.json({ id_token: tokens.get(body.get('code') ?? ''), access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 });
  });
});

function server(baseURL = 'http://localhost:4310', emails: string[] = []) {
  const app = createAuthenticatedApp(db, { baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set(emails), google: { clientId, clientSecret: 'fixture-only' }, initialTier: () => 'core' },
  audit, { authz: memoryAuthz(), notice: { gate: false } });
  const request = (path: string, init?: RequestInit) => app.request(baseURL + path, init);
  const start = (extra: object = {}) => request('/api/auth/sign-in/social', {
    method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', callbackURL: webOrigin, ...extra }),
  });
  /** A started sign-in whose identity token is ready; `claims` changes what Google says. */
  async function begin(email: string, claims: object = {}) {
    const started = await start();
    const url = new URL(((await started.json()) as { url: string }).url);
    const iat = Math.floor(Date.now() / 1000);
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({ sub: email.toLowerCase(), email, email_verified: true,
      iss: 'https://accounts.google.com', aud: clientId, name: 'Fixture', iat, exp: iat + 300, nonce: url.searchParams.get('nonce'), ...claims });
    const code = randomUUID();
    tokens.set(code, data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url'));
    return { url, code, state: url.searchParams.get('state') ?? '', cookie: cookies(started) };
  }
  const callback = (code: string, state: string, cookie: string) =>
    request('/api/auth/callback/google?' + new URLSearchParams({ code, state }).toString(), { headers: { cookie } });
  async function login(email: string, claims: object = {}) {
    const going = await begin(email, claims);
    return callback(going.code, going.state, going.cookie);
  }
  return { request, start, begin, callback, login };
}
const fresh = (label: string) => 's6p55-' + label + '-' + randomUUID() + '@example.test';

void test('a callback without the state this browser started with signs nobody in', async () => {
  const email = fresh('state');
  const app = server(undefined, [email]);
  const one = await app.begin(email);
  for (const [state, cookie] of [['wrong-state', one.cookie], ['', one.cookie], [one.state, '']] as const) {
    assert.equal(sessionCookie(await app.callback(one.code, state, cookie)), undefined, 'state ' + state + ' cookie ' + String(Boolean(cookie)));
  }
  assert.ok(sessionCookie(await app.login(email)), 'control: the proper callback signs in');
});

void test('sign-in uses PKCE with S256, and the exchange proves the same secret', async () => {
  const email = fresh('pkce');
  const app = server(undefined, [email]);
  const going = await app.begin(email);
  assert.equal(going.url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(sessionCookie(await app.callback(going.code, going.state, going.cookie)));
  assert.ok(verifier.length >= 43);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), going.url.searchParams.get('code_challenge'));
});

void test('no callback address of another site is accepted', async () => {
  const app = server();
  for (const field of ['callbackURL', 'errorCallbackURL', 'newUserCallbackURL']) {
    for (const url of ['https://evil.example/x', '//evil.example/x']) {
      assert.equal((await app.start({ [field]: url })).status, 403, field + ' ' + url);
    }
  }
});

void test('an identity token handed straight to sign-in is refused: only the redirect, which proves PKCE, signs in', async () => {
  const email = fresh('idtoken');
  const app = server(undefined, [email]);
  const going = await app.begin(email);
  const response = await app.start({ idToken: { token: tokens.get(going.code) } });
  assert.equal(response.status, 400);
  assert.equal(sessionCookie(response), undefined);
});

void test('an expired session answers 401', async () => {
  const email = fresh('expiry');
  const app = server(undefined, [email]);
  const cookie = cookies(await app.login(email));
  assert.equal((await app.request('/api/work-items', { headers: { cookie } })).status, 200);
  await sql`update "session" set "expiresAt" = now() - interval '1 minute'
    where "userId" = (select id from "user" where email = ${email})`.execute(admin);
  assert.equal((await app.request('/api/work-items', { headers: { cookie } })).status, 401);
});

void test('over HTTPS the session cookie is Secure, HttpOnly and SameSite=Lax', async () => {
  const email = fresh('https');
  const cookie = sessionCookie(await server('https://localhost:4310', [email]).login(email)) ?? '';
  assert.match(cookie, /^__Secure-better-auth\.session_token=/);
  for (const attribute of [/;\s*Secure(;|$)/i, /;\s*HttpOnly(;|$)/i, /;\s*SameSite=Lax(;|$)/i]) assert.match(cookie, attribute);
});

void test('an unverified Google email is refused; capital letters are the same person', async () => {
  const email = fresh('verified');
  const app = server(undefined, [email]);
  assert.equal(sessionCookie(await app.login(email, { email_verified: false })), undefined);
  assert.ok(sessionCookie(await app.login(email)));
  assert.ok(sessionCookie(await app.login(email.toUpperCase())));
  const rows = (await sql<{ n: string }>`select count(*) as n from "user" where lower(email) = ${email}`.execute(admin)).rows;
  assert.equal(Number(rows[0]?.n), 1);
});

void test('accepting an invitation: not from another origin, and not once it is revoked or expired', async () => {
  const core = fresh('inviter');
  const invitee = fresh('invitee');
  const app = server(undefined, [core]);
  const as = (cookie: string, path: string, method: string, body?: object, origin = webOrigin) => app.request('/api' + path, {
    method, headers: { cookie, origin, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }),
  });
  const inviter = cookies(await app.login(core));
  const invite = async () => {
    const response = await as(inviter, '/invitations', 'POST', { email: invitee });
    assert.equal(response.status, 201, await response.clone().text());
    return ((await response.json()) as { id: string }).id;
  };
  const first = await invite();
  // The invitee is signed in (with no workspace yet) before anything happens to the invitation.
  const guest = cookies(await app.login(invitee));
  assert.equal((await as(guest, '/invitations/' + first + '/accept', 'POST', undefined, 'https://evil.example')).status, 403);
  assert.equal((await as(inviter, '/invitations/' + first, 'DELETE')).status, 204);
  assert.equal((await as(guest, '/invitations/' + first + '/accept', 'POST')).status, 404, 'revoked');
  const second = await invite();
  await sql`update "invitation" set "expiresAt" = now() - interval '1 minute' where id = ${second}`.execute(admin);
  assert.equal((await as(guest, '/invitations/' + second + '/accept', 'POST')).status, 404, 'expired');
  const third = await invite();
  assert.equal((await as(guest, '/invitations/' + third + '/accept', 'POST')).status, 200, 'control: a live one works');
});

void test('another company\'s invitation is not found: not cancelled, not accepted', async () => {
  const core = fresh('own-inviter');
  const invitee = fresh('own-invitee');
  const app = server(undefined, [core]);
  const as = (cookie: string, path: string, method: string, body?: object) => app.request('/api' + path, {
    method, headers: { cookie, origin: webOrigin, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }),
  });
  const inviter = cookies(await app.login(core));
  const response = await as(inviter, '/invitations', 'POST', { email: invitee });
  assert.equal(response.status, 201, await response.clone().text());
  const id = ((await response.json()) as { id: string }).id;
  const guest = cookies(await app.login(invitee));
  // A live invitation moved to another company: the table has no row security, so only the code's company check
  // keeps it from our admin and from the person whose address it names.
  const other = 'tnt_s6p55_' + randomUUID().slice(0, 8);
  await sql`insert into tenants (id, name) values (${other}, 'S6p-55 other')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt") values (${other}, 'S6p-55 other', ${other}, now())`.execute(admin);
  const home = (await sql<{ id: string }>`select "organizationId" as id from "invitation" where id = ${id}`.execute(admin)).rows[0]?.id ?? '';
  const move = (to: string) => sql`update "invitation" set "organizationId" = ${to} where id = ${id}`.execute(admin);
  const status = async () => (await sql<{ status: string }>`select status from "invitation" where id = ${id}`.execute(admin)).rows[0]?.status;
  await move(other);
  assert.equal((await as(inviter, '/invitations/' + id, 'DELETE')).status, 404);
  assert.equal((await as(guest, '/invitations/' + id + '/accept', 'POST')).status, 404);
  assert.equal(await status(), 'pending', 'untouched');
  // Control: the same two requests work once it is ours again.
  await move(home);
  assert.equal((await as(guest, '/invitations/' + id + '/accept', 'POST')).status, 200);
  const again = await as(inviter, '/invitations', 'POST', { email: fresh('own-second') });
  assert.equal(again.status, 201, await again.clone().text());
  assert.equal((await as(inviter, '/invitations/' + ((await again.json()) as { id: string }).id, 'DELETE')).status, 204);
});
