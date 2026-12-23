import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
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

const baseURL = 'http://localhost:4310';
const webOrigin = 'http://localhost:5187';
const clientId = 'fixture.apps.googleusercontent.com';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 's6p32b', alg: 'RS256', use: 'sig' };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const tokens = new Map<string, string>();

beforeEach((t) => {
  (t as TestContext).mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (href !== 'https://oauth2.googleapis.com/token') throw new Error('Unexpected external request');
    const body = new URLSearchParams(input instanceof Request ? await input.text() : init?.body as string);
    return Response.json({ id_token: tokens.get(body.get('code') ?? ''), access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 });
  });
});

/** A browser's cookies, by path: the pending cookie only goes to /api/auth/desktop, as a browser would send it. */
class Jar {
  private cookies = new Map<string, { value: string; path: string }>();
  take(response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(/;\s*/);
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      const path = attributes.find((a) => a.toLowerCase().startsWith('path='))?.slice(5) ?? '/';
      if (attributes.some((a) => /^max-age=0$/i.test(a)) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, { value, path });
    }
    return response;
  }
  for(path: string) {
    return [...this.cookies].filter(([, c]) => path.startsWith(c.path)).map(([name, c]) => name + '=' + c.value).join('; ');
  }
  set(name: string, value: string, path = '/') { this.cookies.set(name, { value, path }); }
  get(name: string) { return this.cookies.get(name)?.value; }
}

const sessionCookie = (response: Response) => response.headers.getSetCookie().find((value) => /session_token=[^;]/.test(value));
const fresh = (label: string) => 's6p32b-' + label + '-' + randomUUID() + '@example.test';
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url'), state: randomBytes(32).toString('base64url') };
};

function server(emails: string[], google = true, rateLimit?: boolean) {
  const app = createAuthenticatedApp(db, { baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set(emails), ...(google ? { google: { clientId, clientSecret: 'fixture-only' } } : {}), initialTier: () => 'core',
    ...(rateLimit === undefined ? {} : { rateLimit }) },
  audit, { authz: memoryAuthz(), notice: { gate: false } });
  /** The system browser (what /usr/bin/open opens is a navigation nobody started: Sec-Fetch-Site none). */
  const get = async (jar: Jar, pathAndQuery: string, headers: Record<string, string> = {}) => {
    const path = new URL(pathAndQuery, baseURL).pathname;
    return jar.take(await app.request(baseURL + pathAndQuery, { headers: { cookie: jar.for(path), 'sec-fetch-site': 'none', ...headers } }));
  };
  const startURL = (p: { state: string; challenge: string }, method = 'S256') =>
    '/api/auth/desktop/start?' + new URLSearchParams({ state: p.state, code_challenge: p.challenge, code_challenge_method: method }).toString();

  /** Steps 1 and 2: start in the system browser, Google says who it is, back on the confirmation page. */
  async function toConfirmation(email: string, p = pkce()) {
    const jar = new Jar();
    const started = await get(jar, startURL(p));
    assert.equal(started.status, 302, await started.clone().text());
    const google = new URL(started.headers.get('location') ?? '');
    assert.equal(google.host, 'accounts.google.com');
    const iat = Math.floor(Date.now() / 1000);
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({ sub: email.toLowerCase(), email, email_verified: true,
      iss: 'https://accounts.google.com', aud: clientId, name: 'Fixture', iat, exp: iat + 300, nonce: google.searchParams.get('nonce') });
    const code = randomUUID();
    tokens.set(code, data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url'));
    // Google sends the browser back: to our server that is a request from another site.
    const back = await get(jar, '/api/auth/callback/google?' + new URLSearchParams({ code, state: google.searchParams.get('state') ?? '' }).toString(),
      { 'sec-fetch-site': 'cross-site' });
    assert.equal(back.status, 302);
    const finish = new URL(back.headers.get('location') ?? '', baseURL);
    assert.equal(finish.pathname, '/api/auth/desktop/finish');
    const page = await get(jar, finish.pathname + finish.search);
    return { jar, p, page };
  }

  /** Step 3: the person presses 「登入桌面版」; the browser is sent to brainripple:// with a code. */
  async function toCallback(email: string, p = pkce()) {
    const going = await toConfirmation(email, p);
    assert.equal(going.page.status, 200);
    const html = await going.page.text();
    assert.ok(html.includes(email), 'the page names the account');
    const href = /href="(\/api\/auth\/desktop\/finish\?confirm=[^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
    assert.ok(href, html);
    const done = await get(going.jar, href);
    assert.equal(done.status, 302);
    const callback = new URL(done.headers.get('location') ?? '');
    return { ...going, done, callback, code: callback.searchParams.get('code') ?? '' };
  }

  const redeem = async (code: string, verifier: string, headers: Record<string, string> = {}) => await app.request(
    baseURL + '/api/auth/desktop/redeem?' + new URLSearchParams({ code, verifier }).toString(), { headers: { 'sec-fetch-site': 'none', ...headers } });
  return { app, get, startURL, toConfirmation, toCallback, redeem };
}

const sessionOf = (cookie: string | undefined) => (cookie ?? '').split(';')[0] ?? '';
const whoIs = async (app: ReturnType<typeof server>, cookie: string) =>
  await (await app.app.request(baseURL + '/api/auth/get-session', { headers: { cookie } })).json() as {
    user: { email: string }; session: { activeOrganizationId: string | null };
  } | null;
const redeemFailures = async () => Number((await sql<{ n: string }>`select count(*) as n from audit_records
  where action = 'auth.login_failed' and metadata = '{"stage":"desktop_redeem"}'::jsonb`.execute(admin)).rows[0]?.n);
const someIP = () => ['10', ...randomBytes(3)].join('.');
const codeRow = (code: string) => 'br-desktop-login:' + createHash('sha256').update(code).digest('base64url');

const desktopLogins = async (email: string) => (await sql<{ n: string }>`select count(*) as n from audit_records a join "user" u on u.id = a.actor_id
  where lower(u.email) = ${email} and a.action = 'auth.login' and a.metadata = '{"client":"desktop"}'::jsonb`.execute(admin)).rows[0]?.n;

void test('start → Google → confirm → brainripple:// with the state → redeem with the verifier signs the app in', async () => {
  const email = fresh('ok');
  const app = server([email]);
  const going = await app.toCallback(email);
  assert.equal(going.callback.protocol + '//' + going.callback.host + going.callback.pathname, 'brainripple://auth/callback');
  assert.equal(going.callback.searchParams.get('state'), going.p.state);
  assert.match(going.code, /^[\w-]{43}$/);
  for (const response of [going.page, going.done]) {
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  }
  assert.equal(going.jar.get('br_desktop_login'), undefined, 'the pending cookie is gone once the code is out');
  // Only the code's hash is stored.
  const stored = (await sql<{ n: string }>`select count(*) as n from "verification" where identifier like ${'%' + going.code + '%'} or value like ${'%' + going.code + '%'}`.execute(admin)).rows[0]?.n;
  assert.equal(Number(stored), 0);

  const redeemed = await app.redeem(going.code, going.p.verifier);
  assert.equal(redeemed.status, 303, await redeemed.clone().text());
  assert.equal(redeemed.headers.get('location'), webOrigin + '/');
  assert.equal(redeemed.headers.get('cache-control'), 'no-store');
  assert.equal(redeemed.headers.get('referrer-policy'), 'no-referrer');
  const cookie = sessionCookie(redeemed);
  assert.ok(cookie, 'the window gets the session cookie');
  assert.match(cookie, /;\s*HttpOnly(;|$)/i);
  const work = await app.app.request(baseURL + '/api/work-items', { headers: { cookie: cookie.split(';')[0] ?? '' } });
  assert.equal(work.status, 200, 'the app is signed in as that member');
  assert.equal(Number(await desktopLogins(email)), 1, 'audited as a desktop sign-in');
});

void test('a wrong verifier signs nobody in and spends the code (PKCE)', async () => {
  const email = fresh('verifier');
  const app = server([email]);
  const going = await app.toCallback(email);
  const wrong = await app.redeem(going.code, pkce().verifier);
  assert.equal(wrong.status, 400);
  assert.equal(sessionCookie(wrong), undefined);
  const right = await app.redeem(going.code, going.p.verifier);
  assert.equal(right.status, 400, 'the code was spent by the wrong try');
  assert.equal(sessionCookie(right), undefined);
  assert.equal(Number(await desktopLogins(email)), 0);
});

void test('a code works once', async () => {
  const email = fresh('reuse');
  const app = server([email]);
  const going = await app.toCallback(email);
  assert.equal((await app.redeem(going.code, going.p.verifier)).status, 303);
  const again = await app.redeem(going.code, going.p.verifier);
  assert.equal(again.status, 400);
  assert.equal(sessionCookie(again), undefined);
});

void test('an expired code signs nobody in', async () => {
  const email = fresh('expired');
  const app = server([email]);
  const going = await app.toCallback(email);
  await sql`update "verification" set "expiresAt" = now() - interval '1 second' where identifier = ${codeRow(going.code)}`.execute(admin);
  const late = await app.redeem(going.code, going.p.verifier);
  assert.equal(late.status, 400);
  assert.equal(sessionCookie(late), undefined);
});

void test('no code without the confirmation click, the pending cookie, or the right token', async () => {
  const email = fresh('confirm');
  const app = server([email]);
  const going = await app.toConfirmation(email);
  assert.equal(going.page.status, 200);
  assert.equal(going.page.headers.get('location'), null, 'the confirmation page itself sends nowhere');
  const codes = async () => Number((await sql<{ n: string }>`select count(*) as n from "verification" where identifier like 'br-desktop-login:%'
    and value like ${'%' + going.p.state + '%'}`.execute(admin)).rows[0]?.n);
  // A made-up confirmation token.
  const forged = await app.get(going.jar, '/api/auth/desktop/finish?confirm=' + randomBytes(32).toString('base64url'));
  assert.equal(forged.status, 400);
  // The real flow again, but the pending cookie altered (another challenge).
  const second = await app.toConfirmation(email);
  const pending = second.jar.get('br_desktop_login') ?? '';
  const [state, , expires, signature] = pending.split('.');
  const altered = [state, pkce().challenge, expires, signature].join('.');
  second.jar.set('br_desktop_login', altered, '/api/auth/desktop');
  // The cookie alone is rejected: no confirmation page for an altered start (delta review must-fix 1).
  assert.equal((await app.get(second.jar, '/api/auth/desktop/finish')).status, 400, 'an altered pending cookie is not read');
  second.jar.set('br_desktop_login', altered, '/api/auth/desktop'); // the 400 cleared it
  const html = await second.page.text();
  const href = /href="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&') ?? '';
  assert.equal((await app.get(second.jar, href)).status, 400, 'a changed challenge breaks the signature');
  // No pending cookie at all (signed in, but nothing started from the app).
  const bare = new Jar();
  const cookie = going.jar.for('/').split('; ').find((c) => c.includes('session_token')) ?? '';
  const [name = '', ...value] = cookie.split('=');
  bare.set(name, value.join('='));
  assert.equal((await app.get(bare, '/api/auth/desktop/finish')).status, 400);
  assert.equal(await codes(), 0, 'no code was made');
});

void test('finish offers no confirmation to an account whose email is not verified', async () => {
  const email = fresh('unverified');
  const app = server([email]);
  const going = await app.toConfirmation(email);
  assert.equal(going.page.status, 200);
  await sql`update "user" set "emailVerified" = false where lower(email) = ${email.toLowerCase()}`.execute(admin);
  const finish = await app.get(going.jar, '/api/auth/desktop/finish');
  assert.equal(finish.status, 400, 'an unverified email is not offered');
  assert.ok(!(await finish.text()).includes(email));
});

void test('a confirmation link does not work for another account signed in after it', async () => {
  const a = fresh('switch-a');
  const b = fresh('switch-b');
  const app = server([a, b]);
  const first = await app.toConfirmation(a);
  const href = /href="([^"]+)"/.exec(await first.page.text())?.[1]?.replaceAll('&amp;', '&') ?? '';
  const second = await app.toConfirmation(b);
  // B's browser, carrying A's pending sign-in and A's link: A's token is not B's.
  second.jar.set('br_desktop_login', first.jar.get('br_desktop_login') ?? '', '/api/auth/desktop');
  const switched = await app.get(second.jar, href);
  assert.equal(switched.status, 400);
  assert.equal(switched.headers.get('location'), null);
  // A's own browser still can (sanity).
  assert.equal((await app.get(first.jar, href)).status, 302);
});

void test('finish confirms only a sign-in made after the app started (not an older session)', async () => {
  const email = fresh('older');
  const app = server([email]);
  const going = await app.toCallback(email);
  // Signed in already; the app starts again and Google fails (errorCallbackURL is the finish page too).
  assert.equal((await app.get(going.jar, app.startURL(pkce()))).status, 302);
  const finish = await app.get(going.jar, '/api/auth/desktop/finish');
  assert.equal(finish.status, 400, "the browser's older session is not offered");
  assert.ok(!(await finish.text()).includes(email));
});

void test('start checks what the app sends; without Google it says so', async () => {
  const app = server([]);
  const jar = new Jar();
  const p = pkce();
  assert.equal((await app.get(jar, app.startURL(p, 'plain'))).status, 400, 'S256 only');
  assert.equal((await app.get(jar, app.startURL({ ...p, challenge: 'short' }))).status, 400);
  assert.equal((await app.get(jar, app.startURL({ ...p, state: 'x' }))).status, 400);
  assert.equal((await app.get(jar, '/api/auth/desktop/start')).status, 400);
  assert.equal((await server([], false).get(new Jar(), app.startURL(p))).status, 503);
  for (const site of ['cross-site', 'same-site', 'same-origin']) {
    assert.equal((await app.get(jar, app.startURL(p), { 'sec-fetch-site': site })).status, 400, site);
  }
  // The redeem route is not reachable through Better Auth's own routes.
  assert.equal((await app.app.request(baseURL + '/api/auth/desktop/redeem')).status, 400);
});

void test('only the app\'s own navigation redeems; a link or a page spends the code and signs nobody in', async () => {
  const email = fresh('csrf');
  const app = server([email]);
  for (const site of ['cross-site', 'same-site', 'same-origin', undefined]) {
    const going = await app.toCallback(email);
    const headers: Record<string, string> = site ? { 'sec-fetch-site': site } : {};
    const opened = await app.app.request(baseURL + '/api/auth/desktop/redeem?'
      + new URLSearchParams({ code: going.code, verifier: going.p.verifier }).toString(), { headers });
    assert.equal(opened.status, 400, String(site));
    assert.equal(sessionCookie(opened), undefined, String(site));
    assert.equal((await app.redeem(going.code, going.p.verifier)).status, 400, `${String(site)}: the code is spent`);
  }
  assert.equal(Number(await desktopLogins(email)), 0);
});

void test('a window signed in as somebody else is not switched to the code\'s person', async () => {
  const a = fresh('mine-a');
  const b = fresh('mine-b');
  const app = server([a, b]);
  const bGoing = await app.toCallback(b);
  const bCookie = sessionOf(sessionCookie(await app.redeem(bGoing.code, bGoing.p.verifier)));
  assert.ok(bCookie);
  const aGoing = await app.toCallback(a);
  const over = await app.redeem(aGoing.code, aGoing.p.verifier, { cookie: bCookie });
  assert.equal(over.status, 400);
  assert.equal(sessionCookie(over), undefined);
  assert.ok((await over.text()).includes('已經登入另一個帳號'));
  assert.equal((await whoIs(app, bCookie))?.user.email, b, 'B is still B');
  assert.equal((await app.redeem(aGoing.code, aGoing.p.verifier)).status, 400, 'and the code is spent');
  // The same person signing in again over their own session is fine.
  const again = await app.toCallback(b);
  assert.equal((await app.redeem(again.code, again.p.verifier, { cookie: bCookie })).status, 303);
});

void test('an invitee signs in to the app without a workspace and does not become a member', async () => {
  const inviter = fresh('inviter');
  const invitee = fresh('invitee');
  const app = server([inviter]);
  const signedIn = await app.toCallback(inviter);
  assert.equal((await app.redeem(signedIn.code, signedIn.p.verifier)).status, 303);
  const inviterId = (await sql<{ id: string }>`select id from "user" where lower(email) = ${inviter}`.execute(admin)).rows[0]?.id ?? '';
  assert.ok(inviterId);
  await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
    values (${'inv_' + randomUUID()}, 'tnt_belltech', ${invitee}, 'member', 'pending', now() + interval '1 day', ${inviterId}, 'outer')`.execute(admin);
  const going = await app.toCallback(invitee);
  const redeemed = await app.redeem(going.code, going.p.verifier);
  assert.equal(redeemed.status, 303, await redeemed.clone().text());
  const view = await whoIs(app, sessionOf(sessionCookie(redeemed)));
  assert.equal(view?.user.email, invitee);
  assert.equal(view.session.activeOrganizationId, null, 'no workspace until the invitation is accepted');
  const member = await sql`select 1 from "member" m join "user" u on u.id = m."userId" where lower(u.email) = ${invitee}`.execute(admin);
  assert.equal(member.rows.length, 0);
  assert.equal(Number(await desktopLogins(invitee)), 1);
});

void test('a redeem with no such code leaves no audit record', async () => {
  const app = server([]);
  const before = await redeemFailures();
  assert.equal((await app.redeem(randomBytes(32).toString('base64url'), pkce().verifier)).status, 400);
  assert.equal((await app.app.request(baseURL + '/api/auth/desktop/redeem')).status, 400);
  assert.equal(await redeemFailures(), before);
});

void test('B-1: the rate limit counts each browser by its own address, and says when it stops one', async () => {
  const app = server([], true, true);
  const [one, two] = [someIP(), someIP()];
  for (const ip of [one, two]) {
    for (let i = 0; i < 3; i++) {
      const started = await app.get(new Jar(), app.startURL(pkce()), { 'x-forwarded-for': ip });
      assert.equal(started.status, 302, `${ip} #${String(i + 1)}`);
    }
  }
  const fourth = await app.get(new Jar(), app.startURL(pkce()), { 'x-forwarded-for': one });
  assert.equal(fourth.status, 429);
  const text = await fourth.text();
  assert.ok(text.includes('登入太頻繁'), text);
  assert.ok(!text.includes('失效'));
});
