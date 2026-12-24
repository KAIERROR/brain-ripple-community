import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { driveApiPaths } from '@brain-ripple/contracts/drive';
import type { AuditInput } from '../src/audit-port.ts';
import { createAuthenticatedApp } from '../src/auth.ts';
import type { AuthConfig } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import { fixtureDriveClient } from '../src/drive.ts';

const db = openDb(process.env.DATABASE_URL ?? '');
const admin = openDb(process.env.DATABASE_ADMIN_TEST_URL ?? '');
after(async () => { await db.destroy(); await admin.destroy(); });

const baseURL = 'http://localhost:4310';
const webOrigin = 'http://localhost:5187';
const googleClient = { clientId: 'fixture.apps.googleusercontent.com', clientSecret: 'fixture-only' };
const githubClient = { clientId: 'fixture-github-client', clientSecret: 'fixture-only' };
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 's6p145', alg: 'RS256', use: 'sig' };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const cookies = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
const signedIn = (response: Response) => response.status === 302 && !response.headers.get('location')?.includes('error=')
  && response.headers.getSetCookie().some((value) => /session_token=[^;]/.test(value));

/** What the fake GitHub says about a person: the public email (null: none) and /user/emails. */
interface GitHubPerson { id: number; email: string | null; emails: { email: string; primary: boolean; verified: boolean }[] }
const githubCodes = new Map<string, GitHubPerson>();
const githubTokens = new Map<string, GitHubPerson>();
const googleCodes = new Map<string, string>();
const asked: string[] = [];

beforeEach((t) => {
  asked.length = 0;
  (t as TestContext).mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    const body = async () => new URLSearchParams(input instanceof Request ? await input.text()
      : typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '');
    const bearer = new Headers(input instanceof Request ? input.headers : init?.headers).get('authorization') ?? '';
    asked.push(href);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (href === 'https://oauth2.googleapis.com/token') {
      return Response.json({ id_token: googleCodes.get((await body()).get('code') ?? ''), access_token: 'fixture-access',
        token_type: 'Bearer', expires_in: 300 });
    }
    if (href === 'https://github.com/login/oauth/access_token') {
      const code = (await body()).get('code') ?? '';
      const person = githubCodes.get(code);
      githubCodes.delete(code);
      if (!person) return Response.json({ error: 'bad_verification_code' });
      const token = 'gho_fixture_' + randomUUID();
      githubTokens.set(token, person);
      return Response.json({ access_token: token, token_type: 'bearer', scope: 'read:user,user:email' });
    }
    const person = githubTokens.get(bearer.replace(/^Bearer /i, ''));
    if (href === 'https://api.github.com/user') {
      return person ? Response.json({ id: person.id, login: 'fixture' + String(person.id), name: 'Fixture', email: person.email,
        avatar_url: null }) : Response.json({ message: 'Bad credentials' }, { status: 401 });
    }
    if (href === 'https://api.github.com/user/emails') {
      return person ? Response.json(person.emails) : Response.json({ message: 'Bad credentials' }, { status: 401 });
    }
    throw new Error('Unexpected external request ' + href);
  });
});

function server(emails: string[] = [], providers: Pick<AuthConfig, 'google' | 'github'> = { google: googleClient, github: githubClient }) {
  const events: AuditInput[] = [];
  const app = createAuthenticatedApp(db, { baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set(emails), ...providers, initialTier: () => 'core' },
  { record: async (tx, input) => { events.push(input); await audit.record(tx, input); } },
  { authz: memoryAuthz(), notice: { gate: false }, driveClient: fixtureDriveClient([]), driveEnabled: true });
  const request = (path: string, init?: RequestInit) => app.request(baseURL + path, init);
  const start = (provider: string) => request('/api/auth/sign-in/social', {
    method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ provider, callbackURL: webOrigin }),
  });
  async function github(person: GitHubPerson) {
    const started = await start('github');
    assert.equal(started.status, 200, await started.clone().text());
    const url = new URL(((await started.json()) as { url: string }).url);
    assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
    const code = randomUUID();
    githubCodes.set(code, person);
    const query = new URLSearchParams({ code, state: url.searchParams.get('state') ?? '' });
    return request('/api/auth/callback/github?' + query.toString(), { headers: { cookie: cookies(started) } });
  }
  async function google(email: string) {
    const started = await start('google');
    const url = new URL(((await started.json()) as { url: string }).url);
    const iat = Math.floor(Date.now() / 1000);
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({ sub: 'g-' + email, email, email_verified: true,
      iss: 'https://accounts.google.com', aud: googleClient.clientId, name: 'Fixture', iat, exp: iat + 300,
      nonce: url.searchParams.get('nonce') });
    const code = randomUUID();
    googleCodes.set(code, data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url'));
    const query = new URLSearchParams({ code, state: url.searchParams.get('state') ?? '' });
    return request('/api/auth/callback/google?' + query.toString(), { headers: { cookie: cookies(started) } });
  }
  return { request, start, github, google, events };
}

const fresh = (label: string) => 's6p145-' + label + '-' + randomUUID() + '@example.test';
let nextId = Math.floor(Math.random() * 1e9);
const person = (email: string | null, emails: GitHubPerson['emails']): GitHubPerson => ({ id: (nextId += 1), email, emails });
const verified = (email: string) => person(null, [{ email, primary: true, verified: true }]);
async function accounts(email: string) {
  return (await sql<{ provider: string; access: string | null; refresh: string | null }>`select a."providerId" as provider,
    a."accessToken" as access, a."refreshToken" as refresh from account a join "user" u on u.id = a."userId"
    where lower(u.email) = ${email.toLowerCase()} order by a."providerId"`.execute(admin)).rows;
}
async function users(email: string) {
  return Number((await sql<{ n: string }>`select count(*) as n from "user" where lower(email) = ${email.toLowerCase()}`
    .execute(admin)).rows[0]?.n);
}

void test('① a verified GitHub email that may join signs in, is audited, and no GitHub token is kept', async () => {
  const email = fresh('ok');
  const app = server([email]);
  const response = await app.github(verified(email));
  assert.ok(signedIn(response), response.headers.get('location') ?? String(response.status));
  assert.deepEqual(await accounts(email), [{ provider: 'github', access: null, refresh: null }]);
  assert.deepEqual(app.events.map((event) => event.action), ['auth.login']);
  // read:user and user:email only.
  const started = await app.start('github');
  const url = new URL(((await started.json()) as { url: string }).url);
  assert.deepEqual(url.searchParams.get('scope')?.split(' ').sort(), ['read:user', 'user:email']);
  assert.ok(asked.includes('https://api.github.com/user/emails'));
});

void test('② an unverified GitHub email is refused, also when only another address of the account is verified', async () => {
  const email = fresh('unverified');
  const other = fresh('other');
  const app = server([email, other]);
  assert.equal(signedIn(await app.github(person(null, [{ email, primary: true, verified: false }]))), false);
  // The public email is the one used; GitHub has not verified it, though another address is.
  assert.equal(signedIn(await app.github(person(email, [{ email, primary: false, verified: false },
    { email: other, primary: true, verified: true }]))), false);
  // No email at all (security A-4): refused with a redirect, not a server error.
  const none = await app.github(person(null, []));
  assert.equal(none.status, 302);
  assert.equal(signedIn(none), false);
  assert.equal(await users(email), 0);
  assert.equal(await users(other), 0);
  assert.deepEqual(app.events.map((event) => event.action), ['auth.login_failed', 'auth.login_failed', 'auth.login_failed']);
  assert.ok(signedIn(await app.github(verified(email))), 'control: verified, it signs in');
});

void test('③ GitHub signs in only a member or someone with a live invitation', async () => {
  const core = fresh('core');
  const invitee = fresh('invitee');
  const app = server([core]);
  const refused = await app.github(verified(invitee));
  assert.equal(signedIn(refused), false, 'not invited');
  // Refused by the sign-in check itself (back to the sign-in page with its reason), not only later when the
  // session is made: that later check alone rolls back too, but the person gets an error page instead.
  assert.equal(refused.status, 302, await refused.clone().text());
  assert.match(refused.headers.get('location') ?? '', /error=login_not_allowed/);
  assert.equal(await users(invitee), 0);
  const inviter = cookies(await app.google(core));
  const invited = await app.request('/api/invitations', {
    method: 'POST', headers: { cookie: inviter, origin: webOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: invitee }),
  });
  assert.equal(invited.status, 201, await invited.clone().text());
  // Invited (capital letters are the same address): signed in, with no workspace until the invitation is accepted.
  assert.ok(signedIn(await app.github(verified(invitee.toUpperCase()))));
  assert.equal(await users(invitee), 1);
});

void test('④ a GitHub sign-in with the email of someone who uses Google is not joined to their account', async () => {
  const email = fresh('same');
  const app = server([email]);
  assert.ok(signedIn(await app.google(email)));
  const response = await app.github(verified(email));
  assert.equal(signedIn(response), false, response.headers.get('location') ?? '');
  assert.deepEqual((await accounts(email)).map((row) => row.provider), ['google']);
  assert.equal(await users(email), 1);
});

void test('⑤ 503 only for the provider that is not set up; any other provider is a bad request', async () => {
  const noGithub = server([], { google: googleClient });
  const refused = await noGithub.start('github');
  assert.equal(refused.status, 503);
  assert.equal(((await refused.json()) as { error: { code: string } }).error.code, 'LOGIN_PROVIDER_UNAVAILABLE');
  assert.equal((await noGithub.start('google')).status, 200, 'Google still starts');
  const noGoogle = server([], { github: githubClient });
  const old = await noGoogle.start('google');
  assert.equal(old.status, 503);
  assert.equal(((await old.json()) as { error: { code: string } }).error.code, 'GOOGLE_LOGIN_UNAVAILABLE', 'WO-6 clients keep their code');
  assert.equal((await noGoogle.start('github')).status, 200, 'GitHub alone starts');
  for (const provider of ['apple', 'email', '']) assert.equal((await noGoogle.start(provider)).status, 400, provider);
  // The callback route exists only as a route: a GitHub callback with no started sign-in signs nobody in.
  assert.equal(signedIn(await noGoogle.request('/api/auth/callback/github?code=x&state=y')), false);
});

void test('⑥ two first GitHub sign-ins of the same person at once both succeed, with one user and one account', async () => {
  const email = fresh('race');
  const app = server([email]);
  const same = verified(email);
  const [a, b] = await Promise.all([app.github(same), app.github(same)]);
  assert.ok(signedIn(a), a.headers.get('location') ?? '');
  assert.ok(signedIn(b), b.headers.get('location') ?? '');
  assert.equal(await users(email), 1);
  assert.equal((await accounts(email)).length, 1);
});

void test('⑦ 「連結 Google Drive」 is refused (409) for someone who signs in with GitHub; no Google sign-in is created', async () => {
  const viaGithub = fresh('drive-gh');
  const viaGoogle = fresh('drive-g');
  const app = server([viaGithub, viaGoogle]);
  const link = (cookie: string) => app.request(driveApiPaths.link, {
    method: 'POST', headers: { cookie, origin: webOrigin, 'content-type': 'application/json' }, body: JSON.stringify({}),
  });
  const github = await link(cookies(await app.github(verified(viaGithub))));
  assert.equal(github.status, 409, await github.clone().text());
  assert.equal(((await github.json()) as { error: { code: string } }).error.code, 'CONFLICT');
  assert.deepEqual((await accounts(viaGithub)).map((row) => row.provider), ['github']);
  const google = await link(cookies(await app.google(viaGoogle)));
  assert.equal(google.status, 200, 'control: a Google sign-in still starts the Drive consent');
});

void test('⑧ one sign-in per person: linking, unlinking and listing sign-ins are not open, also when signed in', async () => {
  const email = fresh('nolink');
  const app = server([email]);
  const cookie = cookies(await app.google(email));
  const headers = { cookie, origin: webOrigin, 'content-type': 'application/json' };
  for (const [method, path, body] of [
    ['POST', '/api/auth/link-social', { provider: 'github', callbackURL: webOrigin }],
    ['POST', '/api/auth/unlink-account', { providerId: 'google' }],
    ['GET', '/api/auth/list-accounts', undefined],
  ] as const) {
    const response = await app.request(path, { method, headers, ...(body && { body: JSON.stringify(body) }) });
    assert.equal(response.status, 404, path);
  }
  assert.deepEqual((await accounts(email)).map((row) => row.provider), ['google']);
});
