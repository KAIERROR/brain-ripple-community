import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import type { TestContext } from 'node:test';
import { inspect } from 'node:util';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createAuthenticated } from '../src/auth.ts';
import { AuthzUnavailable, memoryAuthz } from '../src/authz.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import { openDb } from '../src/db.ts';
import { onCallNotifier, onCallText } from '../src/on-call.ts';
import type { OnCallNotice, OnCallOptions } from '../src/on-call.ts';
import { serverAppOptions } from '../src/server-options.ts';
import type { ServerParts } from '../src/server-options.ts';

// What is told to on-call besides the log: when it is sent, what it says, and which addresses it may go to. Every request
// to the webhook is taken by the test itself; none leaves this machine. The clock of `channel` is the test's own, except
// for the time limit.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!databaseUrl || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(databaseUrl);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});

const second = 1000, minute = 60 * second;
const key = 'not-a-real-token';
const address = 'https://discord.com/api/webhooks/1234567890/' + key;
const notice = (workspaces: number): OnCallNotice => ({ workspaces, objects: 0, longestWaitMs: 10 * minute });
const taken = () => new Response(null, { status: 204 });
const refused = (status: number, headers: Record<string, string> = {}) => new Response(null, { status, headers });

/** A channel to `to`, on a clock that only `pass` moves. `answer` takes every request. */
function channel(answer: (init: RequestInit) => Response | Promise<Response> = taken, options: OnCallOptions = {}, to = address) {
  let time = 0;
  const sent: { at: number; url: string; init: RequestInit }[] = [], lines: string[] = [];
  let timers: { at: number; run: () => void }[] = [];
  const notify = onCallNotifier(to, {
    log: (message) => { lines.push(message); },
    now: () => time,
    later: (run, ms) => { timers.push({ at: time + ms, run }); },
    send: (url, init) => {
      sent.push({ at: time, url, init });
      return Promise.resolve().then(() => answer(init));
    },
    ...options,
  });
  assert.ok(notify, 'control: the address is one that is used');
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  /** Moves the clock on, and stops where a timer is due. */
  const pass = async (ms: number) => {
    const end = time + ms;
    for (;;) {
      await settled();
      const due = Math.min(...timers.map(({ at }) => at));
      if (due > end) break;
      time = due;
      const now = timers.filter(({ at }) => at === due);
      timers = timers.filter(({ at }) => at !== due);
      for (const { run } of now) run();
    }
    time = end;
  };
  return { notify, sent, lines, pass, settled, texts: () => sent.map(({ init }) => contentOf(init)) };
}
const bodyOf = (init: RequestInit) => JSON.parse(typeof init.body === 'string' ? init.body : '') as { content: string };
const contentOf = (init: RequestInit) => bodyOf(init).content;
const at = (sent: readonly { at: number }[]) => sent.map((request) => request.at / minute);

async function until(what: string, reached: () => boolean) {
  const end = Date.now() + 10_000;
  while (!reached()) {
    assert.ok(Date.now() < end, 'not reached in time: ' + what);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const parts = (authz: ServerParts['authz']): ServerParts => ({ authz, bridgeTokenPepper: '', schedules: {} as ServerParts['schedules'] });

/** What a server with this setting sends, and what it writes to the log for on-call, while the permission service does not
 *  take one object of a workspace ten rounds in a row. */
async function whileNotTaken(t: TestContext, setting: string | undefined) {
  const requests: { url: string; init: RequestInit | undefined }[] = [], alerts: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: input instanceof Request ? input.url : String(input), init });
    return Promise.resolve(taken());
  });
  t.mock.method(console, 'error', (line: unknown) => { alerts.push(String(line)); });
  t.mock.method(console, 'warn', () => undefined);
  const memory = memoryAuthz();
  const stuck: AuthzObject = { type: 'kb_doc', id: 'kbd_10' }, next: AuthzObject = { type: 'kb_doc', id: 'kbd_11' };
  const options = serverAppOptions({ ON_CALL_WEBHOOK_URL: setting }, parts({
    ...memory,
    syncFence: (tenantId, type, id) => id === stuck.id ? Promise.reject(new AuthzUnavailable()) : memory.syncFence(tenantId, type, id),
  }));
  const { authzSync } = createAuthenticated(db, {
    baseURL: 'http://localhost:4310', webOrigin: 'http://localhost:5187', secret: randomUUID() + randomUUID(),
  }, audit, { ...options, schedules: undefined });
  const suffix = randomUUID().replaceAll('-', '').slice(0, 24), tenantId = 'tnt_' + suffix, userId = 'usr_' + suffix;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'on-call fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'on-call fixture', ${tenantId}, now())`.execute(tx);
    await tx.insertInto('user').values({ id: userId, name: userId, email: userId + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId, role: 'member', createdAt: new Date() }).execute();
    await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${userId}`.execute(tx);
  });
  const tenant: AuthzObject = { type: 'tenant', id: tenantId };
  await authzSync.markPendingCommitted(tenantId, tenant);
  assert.equal(await authzSync.flush(tenantId, [tenant]), true, 'control: the workspace is confirmed');
  await authzSync.markPendingCommitted(tenantId, stuck);
  for (let round = 1; round <= 10; round += 1) {
    assert.deepEqual([alerts, requests], [[], []], 'before round ' + String(round));
    await authzSync.markPendingCommitted(tenantId, next);
    assert.equal(await authzSync.reconcile(tenantId), false, 'control: one object is not taken');
  }
  return { requests, alerts, alert: '[authz] alert: kb_doc ' + stuck.id + ' of ' + tenantId + ' failed 10 rounds in a row while the next '
    + 'one went through; it stays pending until the permission service takes it' };
}

void test('without ON_CALL_WEBHOOK_URL nothing is sent and on-call is told in the log', { timeout: 60_000 }, async (t) => {
  for (const setting of [undefined, '', ' ']) {
    assert.equal(serverAppOptions({ ON_CALL_WEBHOOK_URL: setting }, parts(memoryAuthz())).notifyOnCall, undefined, JSON.stringify(setting));
  }
  const { requests, alerts, alert } = await whileNotTaken(t, undefined);
  assert.deepEqual(alerts, [alert]);
  assert.deepEqual(requests, []);
});

void test('with ON_CALL_WEBHOOK_URL the server also sends the totals there, without the ids that are in the log', { timeout: 60_000 }, async (t) => {
  const { requests, alerts, alert } = await whileNotTaken(t, address);
  assert.deepEqual(alerts, [alert], 'the log is the same as without it');
  assert.deepEqual(requests.map(({ url }) => url), [address + '?wait=true']);
  assert.equal(requests.at(0)?.init?.body, JSON.stringify({
    content: 'Permission changes are not going through, or it is not known whether they are: about 1 workspace, about 1 object '
      + 'counted one by one, longest wait about 0 minutes. For more than these rough numbers, see "[authz] alert:" in the API log.',
    allowed_mentions: { parse: [] },
  }));
});

void test('the text for on-call has only the numbers, also when it is handed more', () => {
  const says = 'Permission changes are not going through, or it is not known whether they are: ';
  const see = '. For more than these rough numbers, see "[authz] alert:" in the API log.';
  for (const [workspaces, objects, longestWaitMs, text] of [
    [2, 3, 40 * minute, 'about 2 workspaces, about 3 objects counted one by one, longest wait about 40 minutes'],
    [1, 1, minute, 'about 1 workspace, about 1 object counted one by one, longest wait about 1 minute'],
    [1, 0, 2 * minute - 1, 'about 1 workspace, about 0 objects counted one by one, longest wait about 1 minute'],
    [3, 12, minute - 1, 'about 3 workspaces, about 12 objects counted one by one, longest wait about 0 minutes'],
  ] as const) {
    const more = { workspaces, objects, longestWaitMs, tenantId: 'tnt_fixture', object: 'kbd_10', message: '[authz] alert: kb_doc kbd_10' };
    assert.equal(onCallText(more), says + text + see);
  }
});

void test('the first notice goes out at once, then at most one every five minutes with the newest totals, and none without news', async () => {
  const { notify, sent, texts, pass } = channel();
  void notify(notice(1));
  await pass(minute);
  void notify(notice(2));
  await pass(minute);
  void notify(notice(3));
  await pass(3 * minute - 1);
  assert.deepEqual(at(sent), [0], 'before five minutes');
  await pass(1);
  assert.deepEqual(at(sent), [0, 5]);
  await pass(60 * minute);
  assert.deepEqual(at(sent), [0, 5], 'nothing new');
  void notify(notice(4));
  await pass(0);
  assert.deepEqual(at(sent), [0, 5, 65]);
  assert.deepEqual(texts(), [1, 3, 4].map((workspaces) => onCallText(notice(workspaces))));
});

void test('one notice is sent at a time', async () => {
  let release: (response: Response) => void = () => undefined;
  const { notify, sent, pass } = channel(() => new Promise((resolve) => { release = resolve; }));
  void notify(notice(1));
  void notify(notice(2));
  await pass(20 * minute);
  assert.equal(sent.length, 1, 'the first has no answer yet');
  release(taken());
  await pass(5 * minute);
  assert.deepEqual(at(sent), [0, 25]);
});

void test('a notice that is not taken is tried again after 1, 2, 4, 8 and 16 minutes and then every 30, until it is taken', async () => {
  let isTaken = false;
  const answers = [() => refused(500), () => refused(404), () => { throw new Error('no connection'); }];
  let count = 0;
  const { notify, sent, texts, pass } = channel(() => isTaken ? taken() : answers[count++ % answers.length]());
  void notify(notice(2));
  await pass(90 * minute);
  assert.deepEqual(at(sent), [0, 1, 3, 7, 15, 31, 61]);
  isTaken = true;
  await pass(minute);
  assert.deepEqual(at(sent), [0, 1, 3, 7, 15, 31, 61, 91]);
  assert.deepEqual(new Set(texts()), new Set([onCallText(notice(2))]), 'the same notice every time');
  await pass(120 * minute);
  assert.equal(sent.length, 8, 'it was taken');
  isTaken = false;
  void notify(notice(1));
  await pass(minute);
  assert.deepEqual(at(sent).slice(8), [211, 212], 'the next failure begins with one minute again');
});

void test('newer totals take the place of a notice that was not taken', async () => {
  let release: (response: Response) => void = () => undefined;
  const { notify, texts, pass } = channel(() => new Promise((resolve) => { release = resolve; }));
  void notify(notice(1));
  void notify(notice(2));
  await pass(0);
  release(refused(500));
  await pass(minute);
  assert.deepEqual(texts(), [1, 2].map((workspaces) => onCallText(notice(workspaces))));
});

void test('a request without an answer ends at the time limit and is tried again', { timeout: 60_000 }, async () => {
  const { notify, sent, lines, pass } = channel((init) => new Promise((_, reject) => {
    init.signal?.addEventListener('abort', () => { reject(new Error('no answer from ' + address)); });
  }), { timeoutMs: 20 });
  void notify(notice(1));
  await until('the time limit', () => lines.length > 0);
  assert.deepEqual(lines, ['[on-call] a notice could not be sent (timed out); it is tried again in 1 minute']);
  await pass(minute);
  assert.deepEqual(at(sent), [0, 1]);
});

void test('the log says why a notice was not taken in a word or a status, without the address', async () => {
  for (const [answer, reason] of [
    [() => refused(500), 'status 500'],
    [() => refused(404), 'status 404'],
    [() => { throw new TypeError('fetch failed: ' + address, { cause: new Error(address) }); }, 'could not connect'],
  ] as const) {
    const { notify, lines, pass } = channel(answer);
    void notify(notice(1));
    await pass(minute);
    assert.deepEqual(lines, ['1 minute', '2 minutes'].map((wait) =>
      '[on-call] a notice could not be sent (' + reason + '); it is tried again in ' + wait));
  }
});

void test('a refusal is waited out for as long as its Retry-After asks, and for the own time when that is longer, missing or unreasonable', async () => {
  for (const [asked, wait] of [
    ['90', 90 * second], ['90.5', 90.5 * second], ['1800', 30 * minute],
    ['1', minute], [undefined, minute], ['', minute], ['0', minute], ['-300', minute], ['soon', minute], ['1801', minute],
    ['Fri, 25 Dec 2026 12:00:00 GMT', minute],
  ] as const) {
    const { notify, sent, pass } = channel(() => refused(429, asked === undefined ? {} : { 'retry-after': asked }));
    void notify(notice(1));
    await pass(wait - 1);
    assert.equal(sent.length, 1, String(asked) + ': too early');
    await pass(1);
    assert.equal(sent.length, 2, String(asked) + ': after ' + String(wait) + ' ms');
  }
});

void test('a notice is a JSON text that mentions nobody', async () => {
  const { notify, sent, pass } = channel();
  void notify(notice(1));
  await pass(0);
  const init = sent.at(0)?.init;
  assert.ok(init);
  assert.equal(init.method, 'POST');
  assert.deepEqual(init.headers, { 'content-type': 'application/json' });
  assert.deepEqual(bodyOf(init), { content: onCallText(notice(1)), allowed_mentions: { parse: [] } });
});

void test('the webhook is asked to confirm that it kept the text', async () => {
  for (const [to, url] of [
    [address, address + '?wait=true'], [address + '?wait=false', address + '?wait=true'],
    [address + '?thread_id=1', address + '?thread_id=1&wait=true'],
  ] as const) {
    const { notify, sent, pass } = channel(taken, {}, to);
    void notify(notice(1));
    await pass(0);
    assert.deepEqual(sent.map((request) => request.url), [url]);
  }
});

void test('a redirect is not followed and counts as not taken', { timeout: 60_000 }, async () => {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(String(request.method) + ' ' + String(request.url));
    response.writeHead(request.url === '/first' ? 302 : 204, { location: '/second' }).end();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const here = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port) + '/first';
  try {
    const { notify, lines } = channel((init) => fetch(here, init));
    void notify(notice(1));
    await until('an answer', () => lines.length > 0 || asked.length > 1);
    assert.deepEqual(asked, ['POST /first']);
    assert.deepEqual(lines, ['[on-call] a notice could not be sent (status 302); it is tried again in 1 minute']);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
});

void test('what the webhook answers is not read', async () => {
  let isCancelled = false;
  const answer = new Response(new ReadableStream({ cancel: () => { isCancelled = true; } }));
  const { notify, sent, pass } = channel(() => answer);
  void notify(notice(1));
  await pass(0);
  assert.equal(sent.length, 1);
  assert.equal(isCancelled, true);
});

/** What the server says when it refuses to start with this value. */
function refusal(value: string) {
  let refusedWith: unknown;
  try {
    serverAppOptions({ ON_CALL_WEBHOOK_URL: value }, parts(memoryAuthz()));
  } catch (error) {
    refusedWith = error;
  }
  assert.ok(refusedWith instanceof Error, 'the server would start with ' + value);
  return refusedWith;
}
const refuses = (part: string, values: readonly string[]) => {
  for (const value of values) assert.equal(refusal(value).message, 'ON_CALL_WEBHOOK_URL must ' + part, value);
};
const path = '/api/webhooks/1234567890/' + key;
const wrong = {
  noAddress: ['discord.com' + path, 'on', 'https://'],
  notHttps: ['http://discord.com' + path, 'ftp://discord.com' + path],
  otherHost: ['https://discord.com.example.net' + path, 'https://discord.com@example.net' + path, 'https://example.net' + path,
    'https://hooks.discord.com' + path, 'https://discord.com.' + path],
  withUser: ['https://' + key + '@discord.com' + path, 'https://:' + key + '@discord.com' + path],
  withPort: ['https://discord.com:8443' + path],
  otherPath: ['https://discord.com/', 'https://discord.com/api/webhook/1/' + key, 'https://discord.com/other' + path,
    'https://discord.com/api/webhooks/../users/' + key],
  otherParts: ['https://discord.com' + path + '/', 'https://discord.com' + path + '/more', 'https://discord.com/api/webhooks/',
    'https://discord.com/api/webhooks/1234567890', 'https://discord.com/api/webhooks/1234567890/',
    'https://discord.com/api/webhooks//' + key, 'https://discord.com/api/webhooks/1234567890//' + key],
};

void test('a value that is no address stops the server', () => { refuses('be a complete URL', wrong.noAddress); });
void test('an address that is not https stops the server', () => { refuses('start with https:', wrong.notHttps); });
void test('an address with another host stops the server, also when it begins like the right one', () => {
  refuses('have the host discord.com', wrong.otherHost);
});
void test('an address with a user name or a password stops the server', () => {
  refuses('have no user name and no password', wrong.withUser);
});
void test('an address with a port stops the server', () => { refuses('have no port', wrong.withPort); });
void test('an address with another path stops the server', () => {
  refuses('have a path of /api/webhooks/, an id and a key', wrong.otherPath);
});
void test('an address with more or less than an id and a key after /api/webhooks/ stops the server, also with one more slash', () => {
  refuses('have a path of /api/webhooks/, an id and a key', wrong.otherParts);
});

void test('the refusal to start holds neither the address nor the key in it', () => {
  for (const value of Object.values(wrong).flat().filter((one) => one.includes(key))) {
    // More than a log line shows of it: the message, the stack, the cause and the hidden properties.
    const shown = inspect(refusal(value), { depth: null, showHidden: true });
    assert.ok(!shown.includes(key) && !shown.includes(value), shown);
  }
});

/** Runs src/server.ts until it says where notices go, or ends by itself, or 60 seconds are over. */
function startServer(setting: string) {
  return new Promise<{ code: number | null; line: string | undefined; stderr: string }>((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env, DATABASE_URL: databaseUrl, BETTER_AUTH_SECRET: randomBytes(24).toString('hex'), API_PORT: '4543', WEB_PORT: '4544',
      SCHEDULER: 'off', AUTHZ_MODE: 'none', OPENFGA_API_URL: '', ON_CALL_WEBHOOK_URL: setting,
    };
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
      cwd: new URL('..', import.meta.url), env, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    const lineOf = () => /^\[on-call\] (.*)\n/m.exec(stderr)?.[1];
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (lineOf() !== undefined) child.kill();
    });
    const timer = setTimeout(() => { child.kill(); }, 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, line: lineOf(), stderr });
    });
  });
}

void test('the server says at its start that notices go only to the log while ON_CALL_WEBHOOK_URL is not set', async () => {
  const run = await startServer('');
  assert.equal(run.line, 'ON_CALL_WEBHOOK_URL is not set: notices go only to this log', run.stderr);
});

void test('the server says at its start that nothing is sent without a permission service, also with ON_CALL_WEBHOOK_URL set', async () => {
  // Without a permission service no change is retried, so this server has nothing to send either.
  const run = await startServer(address);
  assert.equal(run.line, 'ON_CALL_WEBHOOK_URL is set, but without a permission service no change is retried and nothing is sent', run.stderr);
});

void test('the server does not start with an ON_CALL_WEBHOOK_URL of another kind, and does not print it', async () => {
  const run = await startServer('http://discord.com' + path);
  assert.equal(run.line, undefined, run.stderr);
  assert.ok(run.code !== null && run.code !== 0, 'it ended by itself with an error: ' + run.stderr);
  assert.match(run.stderr, /ON_CALL_WEBHOOK_URL must start with https:/);
  assert.ok(!run.stderr.includes(key), run.stderr);
});
