import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createAuthenticatedApp } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import { SessionRetention, sessionRetentionCron, sessionRetentionQueue } from '../src/session-retention.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to arrange sessions and hold a row lock');
// The sweep runs as the app role, as in production; fixtures and locks go through the admin connection.
const db = openDb(url);
const admin = openDb(adminUrl);

const suffix = randomUUID().slice(0, 8);
const users: string[] = [];
after(async () => {
  // Sessions go with their user (on delete cascade); only this file's users.
  if (users.length) await sql`delete from "user" where id = any(${users}::text[])`.execute(admin);
  await db.destroy();
  await admin.destroy();
});

const quiet = () => undefined;
const fakeIp = () => '203.0.113.' + String(1 + randomInt(250));
const fakeBrowser = 'FakeBrowser/9.' + suffix;

async function person() {
  const id = 'usr_sessret_' + suffix + '_' + String(users.length);
  users.push(id);
  await sql`insert into "user" (id, name, email, "emailVerified")
    values (${id}, ${'Session ' + id}, ${id + '@example.test'}, true)`.execute(admin);
  return id;
}

/** A session of `userId` that expires at now() + `expires` (a Postgres interval, negative for the past). */
async function session(userId: string, expires: string, ip = fakeIp()) {
  const id = 'ses_' + randomUUID();
  const token = randomBytes(24).toString('base64url');
  await sql`insert into "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "ipAddress", "userAgent")
    values (${id}, ${token}, ${userId}, now() + ${expires}::interval, now() - interval '8 days', now() - interval '8 days',
      ${ip}, ${fakeBrowser})`.execute(admin);
  return { id, token, ip };
}

/** Which of these sessions are still there, in the order given. */
async function alive(ids: string[]) {
  const rows = (await sql<{ id: string }>`select id from "session" where id = any(${ids}::text[])`.execute(admin)).rows;
  const left = new Set(rows.map((row) => row.id));
  return ids.filter((id) => left.has(id));
}

void test('sessions expired over an hour ago are deleted; sessions expired less than an hour ago and valid ones stay', async () => {
  const user = await person();
  const old = await session(user, '-2 hours');
  const longGone = await session(user, '-40 days');
  const recent = await session(user, '-30 minutes');
  const valid = await session(user, '7 days');
  const { deleted } = await new SessionRetention(db, { log: quiet }).sweep();
  assert.ok(deleted >= 2, 'both old sessions are counted');
  assert.deepEqual(await alive([old.id, longGone.id, recent.id, valid.id]), [recent.id, valid.id]);
});

void test('a session that stays still signs its user in after the sweep', async () => {
  const user = await person();
  const valid = await session(user, '7 days');
  await session(user, '-3 hours');
  await new SessionRetention(db, { log: quiet }).sweep();
  const secret = randomUUID() + randomUUID();
  const app = createAuthenticatedApp(db, { baseURL: 'http://localhost:4310', webOrigin: 'http://localhost:5187', secret }, audit,
    { authz: memoryAuthz() });
  const signed = valid.token + '.' + createHmac('sha256', secret).update(valid.token).digest('base64');
  const response = await app.request('/api/auth/get-session', { headers: { cookie: 'better-auth.session_token=' + encodeURIComponent(signed) } });
  assert.equal(response.status, 200);
  const body = await response.json() as { user: { id: string }; session: { id: string } } | null;
  assert.ok(body);
  assert.equal(body.user.id, user);
  assert.equal(body.session.id, valid.id);
});

void test('a second sweep deletes nothing', async () => {
  const user = await person();
  const old = await session(user, '-5 hours');
  const valid = await session(user, '1 day');
  const retention = new SessionRetention(db, { log: quiet });
  assert.ok((await retention.sweep()).deleted >= 1);
  assert.deepEqual(await retention.sweep(), { deleted: 0 });
  assert.deepEqual(await alive([old.id, valid.id]), [valid.id]);
});

void test('more expired sessions than one batch are all deleted in one run', async () => {
  const user = await person();
  const expired: string[] = [];
  for (let n = 0; n < 5; n += 1) expired.push((await session(user, '-3 hours')).id);
  const valid = await session(user, '2 days');
  const { deleted } = await new SessionRetention(db, { log: quiet, batchSize: 2 }).sweep();
  assert.ok(deleted >= 5, 'all five are counted, not ' + String(deleted));
  assert.deepEqual(await alive([...expired, valid.id]), [valid.id]);
});

/** Waits until some connection waits for a lock that the backend `pid` holds. Polls, so the order is fixed by the lock. */
async function waitUntilBlockedBy(pid: number) {
  for (let tries = 0; tries < 500; tries += 1) {
    const blocked = (await sql<{ blocked: boolean }>`select exists (select from pg_locks l
      where not l.granted and ${pid}::int = any(pg_blocking_pids(l.pid))) as blocked`.execute(admin)).rows[0]?.blocked;
    if (blocked) return;
    await delay(20);
  }
  throw new Error('the sweep never waited for the renewal');
}

void test('a session renewed after the sweep picked it stays', async () => {
  const user = await person();
  const renewed = await session(user, '-2 hours');
  let sweep: Promise<{ deleted: number }> | undefined;
  // The renewal holds its row lock until the sweep, which saw the row as expired, waits for it; then it commits.
  await admin.transaction().execute(async (tx) => {
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0]?.pid ?? 0;
    await sql`update "session" set "expiresAt" = now() + interval '7 days', "updatedAt" = now() where id = ${renewed.id}`.execute(tx);
    sweep = new SessionRetention(db, { log: quiet }).sweep();
    sweep.catch(quiet);
    await waitUntilBlockedBy(pid);
  });
  await sweep;
  assert.deepEqual(await alive([renewed.id]), [renewed.id]);
  const left = (await sql<{ later: boolean }>`select "expiresAt" > now() as later from "session" where id = ${renewed.id}`
    .execute(admin)).rows[0];
  assert.equal(left.later, true);
});

void test('the sweep logs only the count, never the IP address, browser, user or session', async () => {
  const user = await person();
  const ip = '198.51.100.' + String(1 + randomInt(250));
  const gone = await session(user, '-6 hours', ip);
  const logs: string[] = [];
  const { deleted } = await new SessionRetention(db, { log: (message) => { logs.push(message); } }).sweep();
  assert.deepEqual(await alive([gone.id]), []);
  assert.deepEqual(logs, ['[sessions] removed ' + String(deleted) + ' expired sessions']);
  for (const hidden of [ip, fakeBrowser, user, gone.id, gone.token]) {
    assert.ok(!logs.join('\n').includes(hidden), 'the log does not carry ' + hidden);
  }
});

void test('start registers a daily job, and the job fails when the sweep fails, naming the error code only', async () => {
  assert.equal(sessionRetentionQueue, 'session-retention');
  assert.match(sessionRetentionCron, /^\d{1,2} \d{1,2} \* \* \*$/, 'once a day');
  const register = async (retention: SessionRetention) => {
    const registered: string[] = [];
    let handler: (() => Promise<unknown>) | undefined;
    await retention.start({
      work(queue, run) { registered.push('work ' + queue); handler = run; return Promise.resolve(); },
      schedule(queue, cron, _data, key) { registered.push('schedule ' + queue + ' ' + cron + ' ' + key); return Promise.resolve(); },
    });
    assert.deepEqual(registered, ['work session-retention', 'schedule session-retention ' + sessionRetentionCron + ' sweep']);
    assert.ok(handler);
    return handler;
  };

  const user = await person();
  const old = await session(user, '-2 hours');
  await (await register(new SessionRetention(db, { log: quiet })))();
  assert.deepEqual(await alive([old.id]), []);

  // A refused query whose message carries an IP address and a browser: only its code may come out.
  const refusal = Object.assign(new Error('permission denied near 203.0.113.9 ' + fakeBrowser), { code: '42501' });
  const failing = db.withPlugin({
    transformQuery: () => { throw refusal; },
    transformResult: ({ result }) => Promise.resolve(result),
  });
  const logs: string[] = [];
  const run = await register(new SessionRetention(failing, { log: (message) => { logs.push(message); } }));
  await assert.rejects(run(), (error: Error) => {
    assert.equal(error.message, 'expired session cleanup failed (42501)');
    // pg-boss stores a cause with the job, so the original error must not ride along.
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.deepEqual(logs, ['[sessions] expired session cleanup failed (42501)']);
});
