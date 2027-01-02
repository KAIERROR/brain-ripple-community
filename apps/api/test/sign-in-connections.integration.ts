import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createAuthenticatedApp } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { serverDbTimeouts, serverPoolOptions } from '../src/db-timeouts.ts';
import { openDb, withSystemTenant } from '../src/db.ts';
import { challengeOf, desktopLoginPaths, issueCode } from '../src/desktop-login.ts';
import { lockMembership } from '../src/members.ts';
import { openSignInDb, signInApplication, signInLimits } from '../src/sign-in-db.ts';

const url = process.env.DATABASE_URL ?? '';
const mainApplication = 'br-main-' + randomUUID().slice(0, 8);
// Two connections: a sign-in that waits on the main pool would show at once.
const db = openDb(url, undefined, { max: 2, applicationName: mainApplication, ...serverPoolOptions(process.env).request });
const signInDb = openSignInDb(url);
const admin = openDb(process.env.DATABASE_ADMIN_TEST_URL ?? '');
after(async () => { await db.destroy(); await signInDb.destroy(); await admin.destroy(); });

const tenant = 'tnt_belltech';
const baseURL = 'http://localhost:4310';
const webOrigin = 'http://localhost:5187';
const clientId = 'fixture.apps.googleusercontent.com';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'sign-in-connections', alg: 'RS256', use: 'sig' };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const cookies = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
const fresh = (label: string) => 'sign-in-' + label + '-' + randomUUID() + '@example.test';

const tokens = new Map<string, string>();
/** What Google's token endpoint waits for, by code. */
const held = new Map<string, Promise<void>>();
const exchanged: string[] = [];
beforeEach((t) => {
  (t as TestContext).mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    if (href !== 'https://oauth2.googleapis.com/token') throw new Error('Unexpected external request');
    const code = new URLSearchParams(input instanceof Request ? await input.text() : init?.body as string).get('code') ?? '';
    exchanged.push(code);
    await held.get(code);
    return Response.json({ id_token: tokens.get(code), access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 });
  });
});

function server(emails: string[]) {
  const app = createAuthenticatedApp(db, { baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    allowedEmails: new Set(emails), google: { clientId, clientSecret: 'fixture-only' }, initialTier: () => 'inner' },
  audit, { authz: memoryAuthz(), notice: { gate: false }, signInDb });
  const request = (path: string, init?: RequestInit) => app.request(baseURL + path, init);
  /** A sign-in that has come back from Google: `send` is the callback, and can be sent again. */
  async function begin(email: string) {
    const started = await request('/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
    });
    const google = new URL(((await started.json()) as { url: string }).url);
    const iat = Math.floor(Date.now() / 1000);
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({ sub: email, email, email_verified: true,
      iss: 'https://accounts.google.com', aud: clientId, name: 'Fixture', iat, exp: iat + 300, nonce: google.searchParams.get('nonce') });
    const code = randomUUID();
    tokens.set(code, data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url'));
    const query = new URLSearchParams({ code, state: google.searchParams.get('state') ?? '' }).toString();
    const send = () => timed(() => request('/api/auth/callback/google?' + query, { headers: { cookie: cookies(started) } }));
    return { code, send };
  }
  return { request, begin };
}

type SignIn = Awaited<ReturnType<ReturnType<typeof server>['begin']>>;

async function timed(send: () => Response | Promise<Response>) {
  const start = performance.now();
  const response = await send();
  return { response, ms: performance.now() - start };
}
type Answer = Awaited<ReturnType<typeof timed>>;

const sessionCookie = (response: Response) => response.headers.getSetCookie().find((value) => /session_token=[^;]/.test(value));
function assertSignedIn({ response, ms }: Answer, who: string) {
  assert.equal(response.status, 302, who);
  assert.ok(sessionCookie(response), who);
  assert.ok(ms < 5000, who + ' took ' + String(ms));
}
async function assertTryAgain({ response, ms }: Answer, who: string) {
  assert.equal(response.status, 503, who);
  assert.deepEqual(await response.json(), { error: { code: 'UNAVAILABLE', message: '服務暫時無法使用，請稍後再試。', retryable: true } });
  assert.deepEqual(response.headers.getSetCookie(), [], who + ' gets no cookie');
  assert.ok(ms < 5000, who + ' took ' + String(ms));
}

const sessionsOf = async (emails: string[]) => Number((await sql<{ n: string }>`select count(*) as n from "session" s
  join "user" u on u.id = s."userId" where lower(u.email) = any(${emails})`.execute(admin)).rows[0]?.n);

/** Who waits for the membership lock now, by the name of their connection. */
const waiting = async () => (await sql<{ application: string }>`select a.application_name as application
  from pg_locks l join pg_stat_activity a on a.pid = l.pid
  where l.locktype = 'advisory' and l.objsubid = 1 and not l.granted and a.datname = current_database()
    and ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended(${'tenant-membership:' + tenant}, 0)`.execute(admin))
  .rows.map((row) => row.application);

async function until(check: () => Promise<boolean>, what: string, ms = 5000) {
  const end = performance.now() + ms;
  while (!await check()) {
    assert.ok(performance.now() < end, what);
    await delay(20);
  }
}

/** Runs `work` while another connection holds the membership lock, as a long import does. */
function whileLocked<T>(work: () => Promise<T>) {
  return admin.transaction().execute(async (tx) => {
    await lockMembership(tx, tenant);
    return work();
  });
}

/** Takes every sign-in connection at once: only possible when none was lost and nobody is left in the queue. */
async function takeAll(work: () => Promise<void> = () => Promise.resolve()) {
  let taken = 0;
  let done: Promise<void> | undefined;
  await Promise.all(Array.from({ length: signInLimits.connections }, () => withSystemTenant(signInDb, tenant, async () => {
    taken += 1;
    await until(() => Promise.resolve(taken === signInLimits.connections), 'all sign-in connections are free', 2000);
    done ??= work();
    await done;
  })));
}

// The first connection to a database that was copied a moment ago can take longer than a sign-in waits for one, and the
// tests below are not about that connection: it is made here. Each try has the same limit as a sign-in. Only a try that
// ran out of time is followed by another one, and none begins after 28 seconds. More than one try is printed at the end.
let firstConnectionTries = 0;
let firstConnectionMs = 0;
before(async () => {
  const started = performance.now();
  try {
    await until(async () => {
      firstConnectionTries += 1;
      try {
        await sql`select 1`.execute(signInDb);
        return true;
      } catch (error) {
        if (error instanceof Error && error.message === 'Connection terminated due to connection timeout') return false;
        throw error;
      }
    }, 'no sign-in connection within 30 seconds', 27_800);
  } finally {
    firstConnectionMs = Math.round(performance.now() - started);
  }
});
after(() => {
  if (firstConnectionTries > 1) console.log('first sign-in connection: ' + String(firstConnectionTries) + ' tries, ' + String(firstConnectionMs) + ' ms');
});

void test('the sign-in connections differ from the main pool only in their number, their name and how long one waits for them', async () => {
  const settings = (pool: typeof db) => withSystemTenant(pool, tenant, async (tx) => ({
    role: (await sql`select current_user as role, session_user as login`.execute(tx)).rows,
    // Every setting of the session: the timeouts, and whether row security applies.
    all: (await sql<{ name: string; setting: string }>`select name, setting from pg_settings
      where name <> 'application_name' order by name`.execute(tx)).rows,
  }));
  const signIn = await settings(signInDb);
  assert.deepEqual(signIn, await settings(db));
  // Named on its own: a limit missing on both would still be equal.
  assert.deepEqual(signIn.all.filter((row) => row.name === 'statement_timeout'),
    [{ name: 'statement_timeout', setting: String(serverDbTimeouts(process.env).statementTimeoutMs) }]);
  const name = await withSystemTenant(signInDb, tenant, (tx) =>
    sql<{ name: string }>`select current_setting('application_name') as name`.execute(tx));
  assert.equal(name.rows[0]?.name, signInApplication);
  assert.notEqual(signInApplication, mainApplication);
});

void test('while something holds the membership lock, 12 sign-ins and more wait on their own connections and the rest of the API goes on', async () => {
  const member = fresh('member');
  const people = Array.from({ length: 14 }, (_, n) => fresh('waits' + String(n)));
  const app = server([member, ...people]);
  const signedIn = await (await app.begin(member)).send();
  assertSignedIn(signedIn, member);
  const cookie = cookies(signedIn.response);
  const callbacks: SignIn[] = [];
  for (const email of people) callbacks.push(await app.begin(email));

  const answers = await whileLocked(async () => {
    const sent = Promise.all(callbacks.map((each) => each.send()));
    await until(async () => (await waiting()).length === signInLimits.connections, 'every sign-in connection waits for the lock');
    // Nobody is waiting on a main connection, and a read there does not wait for anybody.
    assert.deepEqual(new Set(await waiting()), new Set([signInApplication]));
    for (let n = 0; n < 5; n += 1) {
      const read = await timed(() => app.request('/api/work-items', { headers: { cookie } }));
      assert.equal(read.response.status, 200);
      assert.ok(read.ms < 1000, 'a read took ' + String(read.ms));
    }
    assert.deepEqual((await waiting()).filter((name) => name !== signInApplication), []);
    return sent;
  });
  for (const [n, answer] of answers.entries()) await assertTryAgain(answer, 'sign-in ' + String(n + 1));
  assert.equal(await sessionsOf(people), 0, 'no session was made for a 503');

  // Everybody can sign in once the lock is free, and every connection is back.
  await takeAll();
  for (const email of people) assertSignedIn(await (await app.begin(email)).send(), email);
});

void test('12 sign-ins during a short wait all succeed, in two rounds', async () => {
  const people = Array.from({ length: 12 }, (_, n) => fresh('short' + String(n)));
  const app = server(people);
  const callbacks: SignIn[] = [];
  for (const email of people) callbacks.push(await app.begin(email));
  const { sent } = await whileLocked(async () => {
    const going = Promise.all(callbacks.map((each) => each.send()));
    await until(async () => (await waiting()).length === signInLimits.connections, 'the first round waits');
    // In an object: a promise returned as it is would be awaited here, with the lock still held.
    return { sent: going };
  });
  for (const [n, answer] of (await sent).entries()) assertSignedIn(answer, people[n]);
  assert.equal(await sessionsOf(people), 12);
});

void test('with every sign-in connection taken a sign-in answers 503 in time, uses no other, and the same callback works later', async () => {
  const email = fresh('full');
  const app = server([email]);
  const going = await app.begin(email);
  await takeAll(async () => {
    const answer = await going.send();
    // The limit on the whole answer gives the same 503, but only after 4.8 seconds.
    assert.ok(answer.ms < 3500, 'the wait for a connection has its own limit: ' + String(answer.ms));
    await assertTryAgain(answer, email);
    assert.ok(answer.ms > signInLimits.connectionWaitMs - 100, 'it did wait for a connection: ' + String(answer.ms));
  });
  assert.ok(!exchanged.includes(going.code), 'nothing of the sign-in ran, on any connection');
  // The one that gave up is out of the queue: all of them can be taken again, and it made no session.
  await takeAll();
  assert.equal(await sessionsOf([email]), 0);
  assertSignedIn(await going.send(), email);
});

void test('a sign-in that Google keeps waiting answers 503 within 5 seconds and makes no session when Google answers after all', async () => {
  const email = fresh('late');
  const app = server([email]);
  const going = await app.begin(email);
  let answerNow: () => void = () => undefined;
  held.set(going.code, new Promise((resolve) => { answerNow = resolve; }));
  // Google answers by itself in the end: a sign-in without a limit then fails here on its time, and does not hang.
  const answersLate = setTimeout(() => { answerNow(); }, 8000);
  try {
    const answer = await going.send();
    await assertTryAgain(answer, email);
    assert.ok(answer.ms > signInLimits.answerMs - 100, String(answer.ms));
    assert.ok(exchanged.includes(going.code), 'it was waiting for Google');
  } finally {
    clearTimeout(answersLate);
    answerNow();
  }
  // Once all connections are free the late work is over.
  await takeAll();
  assert.equal(await sessionsOf([email]), 0);
  assertSignedIn(await (await app.begin(email)).send(), email);
});

void test('the desktop app\'s sign-in waits on the same connections, and gets 503 without a cookie', async () => {
  const email = fresh('desktop');
  const app = server([email]);
  assertSignedIn(await (await app.begin(email)).send(), email);
  const user = (await sql<{ id: string }>`select id from "user" where email = ${email}`.execute(admin)).rows[0]?.id ?? '';
  const verifier = randomBytes(32).toString('base64url');
  const redeem = async () => {
    const code = await withSystemTenant(db, tenant, (tx) => issueCode(tx,
      { state: randomBytes(32).toString('base64url'), challenge: challengeOf(verifier), expires: Date.now() + 60_000 }, user));
    return timed(() => app.request(desktopLoginPaths.redeem + '?' + new URLSearchParams({ code, verifier }).toString(),
      { headers: { 'sec-fetch-site': 'none' } }));
  };
  const before = await sessionsOf([email]);
  await whileLocked(async () => {
    const sent = redeem();
    await until(async () => (await waiting()).length === 1, 'the desktop sign-in waits for the lock');
    assert.deepEqual(await waiting(), [signInApplication]);
    await assertTryAgain(await sent, email);
  });
  assert.equal(await sessionsOf([email]), before);
  const { response } = await redeem();
  assert.equal(response.status, 303);
  assert.ok(sessionCookie(response), 'control: it signs in once the lock is free');
});
