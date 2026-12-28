import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgePairAsked, bridgePairResult, bridgePaths, bridgeRecord } from '@brain-ripple/contracts/bridge';
import { createAuthenticatedApp } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';

// Pairing a Bridge through the browser, step by step (pair-confirm.ts): ask with the session, open the start link, the
// sign-in provider says who it is, the page names the device, one button, then POST /bridges with the secret.
// Everything else pairs through pair-confirmed.ts, which skips the browser.

const db = openDb(process.env.DATABASE_URL ?? '');
const admin = openDb(process.env.DATABASE_ADMIN_TEST_URL ?? '');
after(async () => { await db.destroy(); await admin.destroy(); });

const baseURL = 'http://localhost:4310';
const webOrigin = 'http://localhost:5187';
const clientId = 'fixture.apps.googleusercontent.com';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'pair-confirm', alg: 'RS256', use: 'sig' };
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

/** A browser's cookies, by path: the pairing cookie only goes to /api/auth/pair, as a browser would send it. */
class Jar {
  private cookies = new Map<string, { value: string; path: string; line: string }>();
  take(response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(/;\s*/);
      const at = pair.indexOf('=');
      const name = pair.slice(0, at);
      const value = pair.slice(at + 1);
      const path = attributes.find((a) => a.toLowerCase().startsWith('path='))?.slice(5) ?? '/';
      if (attributes.some((a) => /^max-age=0$/i.test(a)) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, { value, path, line });
    }
    return response;
  }
  for(path: string) {
    return [...this.cookies].filter(([, c]) => path.startsWith(c.path)).map(([name, c]) => name + '=' + c.value).join('; ');
  }
  set(name: string, value: string, path = '/') { this.cookies.set(name, { value, path, line: '' }); }
  get(name: string) { return this.cookies.get(name)?.value; }
  line(name: string) { return this.cookies.get(name)?.line; }
}

const fresh = (label: string) => 'pair-confirm-' + label + '-' + randomUUID() + '@example.test';
const hasSession = (response: Response) => response.headers.getSetCookie().some((value) => /session_token=[^;]/.test(value));
const device = (label: string) => ({ device_name: 'Mac ' + label, desktop_key: randomBytes(32).toString('base64url') });
type Device = ReturnType<typeof device>;
const errorCode = async (response: Response) => ((await response.json()) as { error?: { code?: string } }).error?.code;

const userId = async (email: string) =>
  (await sql<{ id: string }>`select id from "user" where lower(email) = ${email.toLowerCase()}`.execute(admin)).rows[0]?.id ?? '';
const sessions = async (email: string) => Number((await sql<{ n: string }>`select count(*) as n from "session" s join "user" u
  on u.id = s."userId" where lower(u.email) = ${email.toLowerCase()}`.execute(admin)).rows[0]?.n ?? 0);
const requestRow = async (id: string) => (await sql<{ signed_in: boolean; confirmed: boolean }>`select
  signed_in_at is not null as signed_in, confirmed_at is not null as confirmed from bridge_pair_requests where id = ${id}`.execute(admin)).rows[0];
const confirmedAudits = async (id: string) => Number((await sql<{ n: string }>`select count(*) as n from audit_records
  where action = 'bridge.pairing_confirmed' and object_id = ${id}`.execute(admin)).rows[0]?.n ?? 0);

function server(emails: string[]) {
  const app = createAuthenticatedApp(db, { baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set(emails), google: { clientId, clientSecret: 'fixture-only' }, initialTier: () => 'core' },
  audit, { authz: memoryAuthz(), notice: { gate: false } });

  /** A page the browser opens itself: a link in our own window, or the App's open. */
  const open = async (jar: Jar, pathAndQuery: string, headers: Record<string, string> = {}) => {
    const path = new URL(pathAndQuery, baseURL).pathname;
    return jar.take(await app.request(baseURL + pathAndQuery, {
      headers: { cookie: jar.for(path), 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'document', ...headers },
    }));
  };

  /** The sign-in provider answers for `email`, from the address `going` sent the browser to. */
  const googleAnswers = async (jar: Jar, going: Response, email: string) => {
    assert.equal(going.status, 302, await going.clone().text());
    const google = new URL(going.headers.get('location') ?? '');
    assert.equal(google.host, 'accounts.google.com');
    const iat = Math.floor(Date.now() / 1000);
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({ sub: email.toLowerCase(), email, email_verified: true,
      iss: 'https://accounts.google.com', aud: clientId, name: 'Fixture', iat, exp: iat + 300, nonce: google.searchParams.get('nonce') });
    const code = randomUUID();
    tokens.set(code, data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url'));
    return await open(jar, '/api/auth/callback/google?' + new URLSearchParams({ code, state: google.searchParams.get('state') ?? '' }).toString(),
      { 'sec-fetch-site': 'cross-site' });
  };

  /** A browser signed in the ordinary way: the web app's window. */
  async function signedIn(email: string) {
    const jar = new Jar();
    const started = jar.take(await app.request(baseURL + '/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
    }));
    const url = ((await started.json()) as { url: string }).url;
    const back = await googleAnswers(jar, new Response(null, { status: 302, headers: { location: url } }), email);
    assert.equal(back.status, 302, await back.clone().text());
    assert.ok(jar.for('/api').includes('session_token'), 'signed in');
    return jar;
  }

  /** The web app's own API call, with the window's session. */
  const api = async (jar: Jar, method: string, path: string, body?: object) => await app.request(baseURL + path, {
    method, headers: { cookie: jar.for(path), origin: webOrigin, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  async function ask(jar: Jar, pairing: Device) {
    const asked = await api(jar, 'POST', bridgePaths.confirmations, pairing);
    assert.equal(asked.status, 201, await asked.clone().text());
    return bridgePairAsked.parse(await asked.json());
  }
  const state = async (jar: Jar, id: string) =>
    ((await (await api(jar, 'GET', bridgePaths.confirmation(id))).json()) as { state: string }).state;
  const pair = async (jar: Jar, pairing: Device, confirmation: { id: string; secret: string }) =>
    await api(jar, 'POST', bridgePaths.pair, { ...pairing, confirmation: { id: confirmation.id, secret: confirmation.secret } });

  /** Start link, provider, back on the page that names the device. */
  async function toPage(jar: Jar, startPath: string, email: string) {
    const going = await open(jar, startPath);
    const back = await googleAnswers(jar, going, email);
    return { going, back };
  }
  const button = (html: string) => /href="(\/api\/auth\/pair\/finish\?confirm=[^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');

  return { app, open, googleAnswers, signedIn, api, ask, state, pair, toPage, button };
}

void test('ask → start → Google → the page names the device → button → POST /bridges pairs once, with a notice', async () => {
  const email = fresh('ok');
  const s = server([email]);
  const jar = await s.signedIn(email);
  const mac = device('ok');
  const asked = await s.ask(jar, mac);
  assert.equal(await s.state(jar, asked.id), 'waiting');
  const early = await s.pair(jar, mac, asked);
  assert.equal(early.status, 403, 'nothing pairs before the browser confirms');
  assert.equal(await errorCode(early), 'PAIRING_NOT_CONFIRMED');

  const { going, back } = await s.toPage(jar, asked.start_path, email);
  const google = new URL(going.headers.get('location') ?? '');
  assert.equal(google.searchParams.get('prompt'), 'select_account', 'the provider asks which account, even when signed in');
  const pairCookie = jar.line('br_pair') ?? '';
  assert.match(pairCookie, /Path=\/api\/auth\/pair/);
  assert.match(pairCookie, /HttpOnly/);
  assert.equal(new URL(back.headers.get('location') ?? '', baseURL).pathname, '/api/auth/pair/finish');
  assert.equal(await s.state(jar, asked.id), 'waiting', 'signing in alone confirms nothing');
  assert.deepEqual(await requestRow(asked.id), { signed_in: true, confirmed: false });

  const page = await s.open(jar, '/api/auth/pair/finish');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  const html = await page.text();
  assert.ok(html.includes(mac.device_name), 'the page names the device');
  assert.ok(html.includes(email), 'and the account');
  assert.equal(await s.state(jar, asked.id), 'waiting', 'opening the page confirms nothing');

  const href = s.button(html);
  assert.ok(href, html);
  const done = await s.open(jar, href);
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(jar.get('br_pair'), undefined, 'the pairing cookie is gone');
  assert.equal(await s.state(jar, asked.id), 'confirmed');
  assert.equal(await confirmedAudits(asked.id), 1);

  const paired = await s.pair(jar, mac, asked);
  assert.equal(paired.status, 201, await paired.clone().text());
  const result = bridgePairResult.parse(await paired.json());
  assert.equal(result.bridge.pairing_unseen, true, 'a new pairing is shown until its owner has seen it');
  assert.equal(await s.state(jar, asked.id), 'gone');
  const again = await s.pair(jar, device('again'), asked);
  assert.equal(again.status, 403, 'one confirmation pairs once');
  assert.equal(await errorCode(again), 'PAIRING_NOT_CONFIRMED');
  assert.equal(await errorCode(await s.pair(jar, mac, asked)), 'PAIRING_NOT_CONFIRMED');

  // 「知道了」: only the owner's own Bridge.
  const other = fresh('ok-other');
  const t = server([other]);
  const otherJar = await t.signedIn(other);
  assert.equal((await t.api(otherJar, 'POST', bridgePaths.seen(result.bridge.id), {})).status, 404);
  const listed = await s.api(jar, 'GET', bridgePaths.pair);
  const mine = ((await listed.json()) as { items: { id: string; pairing_unseen?: boolean }[] }).items.find((b) => b.id === result.bridge.id);
  assert.equal(mine?.pairing_unseen, true, 'another person cannot answer the notice');
  const seen = await s.api(jar, 'POST', bridgePaths.seen(result.bridge.id), {});
  assert.equal(seen.status, 200);
  assert.equal(bridgeRecord.parse(await seen.json()).pairing_unseen, false);
});

void test('POST /bridges needs the same device, desktop key and secret that were asked and confirmed', async () => {
  const email = fresh('same');
  const s = server([email]);
  const jar = await s.signedIn(email);
  const mac = device('same');
  const asked = await s.ask(jar, mac);
  await s.toPage(jar, asked.start_path, email);
  const href = s.button(await (await s.open(jar, '/api/auth/pair/finish')).text()) ?? '';
  assert.equal((await s.open(jar, href)).status, 200);
  const tries: [string, Device, { id: string; secret: string }][] = [
    ['another device name', { ...mac, device_name: 'Mac other' }, asked],
    ['another desktop key', { ...mac, desktop_key: randomBytes(32).toString('base64url') }, asked],
    ['no desktop key', { device_name: mac.device_name } as Device, asked],
    ['a wrong secret', mac, { id: asked.id, secret: randomBytes(32).toString('base64url') }],
  ];
  for (const [label, body, confirmation] of tries) {
    const refused = await s.pair(jar, body, confirmation);
    assert.equal(refused.status, 403, label);
    assert.equal(await errorCode(refused), 'PAIRING_NOT_CONFIRMED', label);
  }
  assert.equal(await s.state(jar, asked.id), 'confirmed', 'a refused try spends nothing');
  assert.equal((await s.pair(jar, mac, asked)).status, 201);
});

void test('a confirmation that has expired pairs nothing, before or after the button', async () => {
  const email = fresh('late');
  const s = server([email]);
  const jar = await s.signedIn(email);
  const mac = device('late');
  // After the button.
  const first = await s.ask(jar, mac);
  await s.toPage(jar, first.start_path, email);
  assert.equal((await s.open(jar, s.button(await (await s.open(jar, '/api/auth/pair/finish')).text()) ?? '')).status, 200);
  await sql`update bridge_pair_requests set expires_at = now() - interval '1 second' where id = ${first.id}`.execute(admin);
  assert.equal(await s.state(jar, first.id), 'gone');
  const late = await s.pair(jar, mac, first);
  assert.equal(late.status, 403);
  assert.equal(await errorCode(late), 'PAIRING_NOT_CONFIRMED');
  // Before the button: the button fails (its cookie is still within its own time), and so does the page.
  const second = await s.ask(jar, mac);
  await s.toPage(jar, second.start_path, email);
  const href = s.button(await (await s.open(jar, '/api/auth/pair/finish')).text()) ?? '';
  assert.ok(href);
  await sql`update bridge_pair_requests set expires_at = now() - interval '1 second' where id = ${second.id}`.execute(admin);
  const cookie = jar.get('br_pair') ?? '';
  const pressed = await s.open(jar, href);
  assert.equal(pressed.status, 400);
  jar.set('br_pair', cookie, '/api/auth/pair');
  assert.equal((await s.open(jar, '/api/auth/pair/finish')).status, 400);
  assert.equal(await confirmedAudits(second.id), 0);
  assert.equal((await s.pair(jar, mac, second)).status, 403);
});

void test('someone else signing in at the provider is refused, and keeps no session', async () => {
  const owner = fresh('owner');
  const otherMember = fresh('other-member');
  const stranger = fresh('stranger');
  const s = server([owner, otherMember]);
  const ownerJar = await s.signedIn(owner);
  await s.signedIn(otherMember); // a member of the same workspace, with a session of their own
  const before = await sessions(otherMember);
  const asked = await s.ask(ownerJar, device('owner'));
  for (const [label, email] of [['another member', otherMember], ['an unknown account', stranger]] as const) {
    const browser = new Jar();
    const going = await s.open(browser, asked.start_path);
    const back = await s.googleAnswers(browser, going, email);
    assert.equal(back.status, 403, label);
    assert.ok((await back.text()).includes('沒有確認'), label);
    assert.equal(hasSession(back), false, `${label}: no session cookie`);
    assert.equal(browser.for('/api').includes('session_token'), false, label);
    assert.equal((await s.open(browser, '/api/auth/pair/finish')).status, 400, label);
  }
  assert.equal(await sessions(otherMember), before, 'the other member got no new session');
  assert.equal(await sessions(stranger), 0);
  assert.equal(await userId(stranger), '', 'no account was made');
  assert.deepEqual(await requestRow(asked.id), { signed_in: false, confirmed: false });
  assert.equal(await s.state(ownerJar, asked.id), 'waiting');
});

void test('the page and the button are only for the person who asked, in a sign-in made after the start', async () => {
  const a = fresh('a');
  const b = fresh('b');
  const s = server([a, b]);
  const aJar = await s.signedIn(a);
  const aOlder = await s.signedIn(a);
  const bJar = await s.signedIn(b);
  const asked = await s.ask(aJar, device('a'));
  // B cannot read A's request.
  assert.equal(await s.state(bJar, asked.id), 'gone');
  // An older session is not a sign-in for this pairing: the start without the provider's answer.
  const older = await s.open(aJar, asked.start_path);
  assert.equal(older.status, 302);
  const notNow = await s.open(aJar, '/api/auth/pair/finish');
  assert.equal(notNow.status, 400, "the browser's older session is not offered");
  assert.ok(!(await notNow.text()).includes(a));
  // The real steps; then the link in B's browser carrying A's pairing cookie.
  await s.toPage(aJar, asked.start_path, a);
  const pairCookie = aJar.get('br_pair') ?? '';
  const href = s.button(await (await s.open(aJar, '/api/auth/pair/finish')).text()) ?? '';
  assert.ok(href);
  // Once the provider has answered: A's session from before the start, in another browser, is still not this sign-in.
  aOlder.set('br_pair', pairCookie, '/api/auth/pair');
  assert.equal((await s.open(aOlder, '/api/auth/pair/finish')).status, 400, "A's session from before the start is not offered");
  // B signs in after the start, so only the person is wrong.
  const bLater = await s.signedIn(b);
  bLater.set('br_pair', pairCookie, '/api/auth/pair');
  const bPage = await s.open(bLater, '/api/auth/pair/finish');
  assert.equal(bPage.status, 400, "B is shown no page for A's request");
  bLater.set('br_pair', pairCookie, '/api/auth/pair');
  assert.equal((await s.open(bLater, href)).status, 400, "A's button is not B's");
  assert.equal(await s.state(aJar, asked.id), 'waiting');
  // A made-up token, and an altered cookie.
  assert.equal((await s.open(aJar, '/api/auth/pair/finish?confirm=' + randomBytes(32).toString('base64url'))).status, 400);
  assert.equal(await s.state(aJar, asked.id), 'waiting');
  await s.toPage(aJar, asked.start_path, a);
  const [id = '', expires = '', mac = ''] = (aJar.get('br_pair') ?? '').split('.');
  aJar.set('br_pair', [id, String(Number(expires) + 60_000), mac].join('.'), '/api/auth/pair');
  assert.equal((await s.open(aJar, '/api/auth/pair/finish')).status, 400, 'a changed end breaks the signature');
  // A's own browser still can (sanity).
  await s.toPage(aJar, asked.start_path, a);
  const own = s.button(await (await s.open(aJar, '/api/auth/pair/finish')).text()) ?? '';
  assert.equal((await s.open(aJar, own)).status, 200);
  assert.equal(await s.state(aJar, asked.id), 'confirmed');
});

void test('the page and the button need the provider to have answered for this request', async () => {
  const email = fresh('answered');
  const s = server([email]);
  const jar = await s.signedIn(email);
  const asked = await s.ask(jar, device('answered'));
  await s.toPage(jar, asked.start_path, email);
  const href = s.button(await (await s.open(jar, '/api/auth/pair/finish')).text()) ?? '';
  assert.ok(href);
  const cookie = jar.get('br_pair') ?? '';
  // The session and the cookie stay as they are; only the provider's answer for this request is taken back.
  await sql`update bridge_pair_requests set signed_in_at = null where id = ${asked.id}`.execute(admin);
  assert.equal((await s.open(jar, '/api/auth/pair/finish')).status, 400, 'no page');
  jar.set('br_pair', cookie, '/api/auth/pair');
  assert.equal((await s.open(jar, href)).status, 400, 'and the button it had confirms nothing');
  assert.deepEqual(await requestRow(asked.id), { signed_in: false, confirmed: false });
  assert.equal(await confirmedAudits(asked.id), 0);
});

void test('start and finish answer only a page the browser opens from us; start checks what it is given', async () => {
  const email = fresh('page');
  const s = server([email]);
  const jar = await s.signedIn(email);
  const asked = await s.ask(jar, device('<b>page</b>'));
  for (const site of ['cross-site', 'same-site', '']) {
    assert.equal((await s.open(new Jar(), asked.start_path, { 'sec-fetch-site': site })).status, 400, `site ${site}`);
  }
  for (const dest of ['empty', 'iframe', '']) {
    assert.equal((await s.open(new Jar(), asked.start_path, { 'sec-fetch-dest': dest })).status, 400, `dest ${dest}`);
  }
  assert.equal((await s.open(new Jar(), asked.start_path, { 'sec-fetch-site': 'none' })).status, 302, 'the App opens it: none');
  assert.equal((await s.open(new Jar(), '/api/auth/pair/start?provider=google&request=nope')).status, 400);
  assert.equal((await s.open(new Jar(), '/api/auth/pair/start?' + new URLSearchParams({ request: asked.id, provider: 'apple' }).toString())).status, 400);
  assert.equal((await s.open(new Jar(), '/api/auth/pair/start?' + new URLSearchParams({ request: asked.id, provider: 'github' }).toString())).status, 503,
    'a provider not set up here says so');

  await s.toPage(jar, asked.start_path, email);
  // A script's fetch (not a page) gets no button, so it cannot read the token.
  const fetched = await s.open(jar, '/api/auth/pair/finish', { 'sec-fetch-dest': 'empty' });
  assert.equal(fetched.status, 400);
  assert.ok(!(await fetched.text()).includes('confirm='));
  const page = await s.open(jar, '/api/auth/pair/finish');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('&#60;b&#62;page&#60;/b&#62;'), 'the device name is escaped');
  assert.ok(!html.includes('<b>page</b>'));
  const href = s.button(html) ?? '';
  assert.equal((await s.open(jar, href, { 'sec-fetch-dest': 'empty' })).status, 400, 'nor can a script press it');
  assert.equal(await s.state(jar, asked.id), 'waiting');
});
