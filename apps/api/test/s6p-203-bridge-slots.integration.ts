import assert from 'node:assert/strict';
import { Agent, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { CompiledQuery, DatabaseConnection, QueryResult } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createApp } from '../src/app.ts';
import { unavailableAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { bridgeSlotLimits, bridgeSlots } from '../src/bridge-slots.ts';
import type { openDb } from '../src/db.ts';
import { bridgeTokenHash } from '../src/orchestration-routes.ts';

const pepper = 'p'.repeat(32);
const tokenOf = (bridge: string) => bridge.padEnd(40, 'a');
/** Token hash to the person who paired that Bridge: 'ann-1' and 'ann-2' are two Bridges of one person. */
const owners = new Map<string, string>();

/** One Bridge per token: its id comes from the token's hash. */
class AnyBridge extends DummyDriver {
  override acquireConnection(): Promise<DatabaseConnection> {
    return Promise.resolve({
      executeQuery: <R>({ sql, parameters }: CompiledQuery) => Promise.resolve({
        rows: sql.includes('br_bridge_by_token(')
          ? [{ id: 'brg_' + String(parameters[0]).slice(0, 20), tenant_id: 'tnt_belltech',
            owner_id: owners.get(String(parameters[0])) ?? 'usr_s6' }] : [],
      } as unknown as QueryResult<R>),
      streamQuery: () => { throw new Error('not used'); },
    });
  }
}
const db: ReturnType<typeof openDb> = new Kysely({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new AnyBridge(),
  createIntrospector: (inner) => new PostgresIntrospector(inner),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} });
const authzSync = new AuthzSync(db, unavailableAuthz);
authzSync.awaitTenantSynced = () => Promise.resolve();
const newApp = (person: { tenantId: string; userId: string } | null = null, limitBridgeRequests?: boolean) =>
  createApp(db, () => Promise.resolve(person), audit, { authzSync, bridgeTokenPepper: pepper,
    ...(limitBridgeRequests !== undefined && { orchestration: { limitBridgeRequests } }) });

const KiB = 1024;
const changes = '/api/bridge/kb/runs/run_x/changes';
const heartbeat = '/api/bridge/heartbeat';
const refused = { status: 429, retryAfter: '1', connection: 'close', code: 'RATE_LIMITED', read: false };
const late = { status: 408, retryAfter: null, connection: 'close', code: 'BAD_REQUEST', read: true };
/** Lets everything that is ready run. Only setTimeout is mocked in these tests. */
const settle = async () => { for (let at = 0; at < 20; at += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
/** Moves the mocked clock and lets what became due run. */
const pass = async (t: TestContext, ms: number) => { t.mock.timers.tick(ms); await settle(); };

/** A request whose body arrives only when the test says so. `size` undefined: no content-length. */
function open(app: Pick<Hono, 'request'>, path: string, bridge: string, size: number | undefined) {
  owners.set(bridgeTokenHash(pepper, tokenOf(bridge)), 'usr_' + (bridge.split('-')[0] ?? ''));
  let read = false;
  let started = () => { /* replaced below */ };
  let end: (how: 'finish' | 'break') => void = () => { /* replaced below */ };
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const ended = new Promise<'finish' | 'break'>((resolve) => { end = resolve; });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      read = true;
      started();
      if (await ended === 'break') { controller.error(new Error('connection lost')); return; }
      controller.enqueue(new TextEncoder().encode('{}'));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const answer = Promise.resolve(app.request(path, { method: 'POST', body, duplex: 'half', headers: {
    authorization: 'Bearer ' + tokenOf(bridge), 'content-type': 'application/json',
    ...(size === undefined ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(size) }),
  } } as RequestInit)).then(async (response) => ({
    status: response.status, retryAfter: response.headers.get('retry-after'), connection: response.headers.get('connection'),
    code: (await response.json() as { error?: { code: string } }).error?.code, read,
  }));
  return { reading, answer, end: (how: 'finish' | 'break') => { end(how); return answer; } };
}
/** Opens a request and waits until its route reads the body, so it holds its slot. */
async function hold(app: Pick<Hono, 'request'>, path: string, bridge: string, size: number | undefined) {
  const one = open(app, path, bridge, size);
  await Promise.race([one.reading, one.answer.then((answer) => { assert.fail('not held: ' + JSON.stringify(answer)); })]);
  return one;
}
/** Whether a request gets a slot now; it ends at once. */
async function accepted(app: Pick<Hono, 'request'>, path: string, bridge: string, size: number | undefined) {
  const one = open(app, path, bridge, size);
  const answer = await one.end('finish');
  return answer.status !== 429;
}

void test('the third batch of knowledge changes of one Bridge is refused unread; another Bridge is not affected', async () => {
  const app = newApp();
  const first = await hold(app, changes, 'one', 7 * 1024 * KiB);
  const second = await hold(app, changes, 'one', 10); // a small batch counts too
  assert.deepEqual(await open(app, changes, 'one', 7 * 1024 * KiB).end('finish'), refused);
  assert.equal(await accepted(app, changes, 'two', 7 * 1024 * KiB), true, 'another Bridge');
  assert.equal(await accepted(app, heartbeat, 'one', 300 * KiB), true, 'the other routes have their own count');
  await first.end('finish');
  assert.equal(await accepted(app, changes, 'one', 7 * 1024 * KiB), true, 'one has ended');
  await second.end('finish');
});

void test('the fifth large request of one Bridge to the other routes is refused unread; small ones always pass', async () => {
  const app = newApp();
  const held = [];
  for (const size of [256 * KiB + 1, 4 * 1024 * KiB, undefined, undefined]) held.push(await hold(app, heartbeat, 'one', size));
  assert.deepEqual(await open(app, heartbeat, 'one', 256 * KiB + 1).end('finish'), refused);
  // Without a content-length its size is unknown, so it counts as large.
  assert.deepEqual(await open(app, heartbeat, 'one', undefined).end('finish'), refused);
  assert.equal(await accepted(app, heartbeat, 'one', 256 * KiB), true, 'at 256 KiB it is not large');
  assert.equal(await accepted(app, heartbeat, 'two', 300 * KiB), true, 'another Bridge');
  // A GET has no content-length either, but its body is never read: every Bridge GET still passes.
  const reads = app.routes.filter(({ method, path }) => method === 'GET' && path.startsWith('/api/bridge/'));
  for (const path of ['/api/bridge/not-a-route', ...reads.map((route) => route.path.replaceAll(/:\w+/g, 'x1'))]) {
    const answer = await app.request(path, { headers: { authorization: 'Bearer ' + 'one'.padEnd(40, 'a') } });
    assert.notEqual(answer.status, 429, 'GET ' + path);
  }
  // Every other Bridge route shares this count. A new route is covered without being listed here.
  const others = new Set(app.routes.filter(({ method, path }) => method === 'POST' && path.startsWith('/api/bridge/')
    && !path.endsWith('/changes')).map(({ path }) => path.replaceAll(/:\w+/g, 'x1')));
  assert.ok(others.size >= 10);
  for (const path of others) assert.deepEqual(await open(app, path, 'one', 300 * KiB).end('finish'), refused, path);
  await held[0]?.end('finish');
  assert.equal(await accepted(app, heartbeat, 'one', 300 * KiB), true, 'one has ended');
  await Promise.all(held.map((one) => one.end('finish')));
});

void test('16 large requests of all Bridges together; the next one is refused whatever its Bridge', async () => {
  const app = newApp();
  const held = [];
  for (const bridge of ['a', 'b', 'c', 'd']) {
    for (let at = 0; at < 2; at += 1) held.push(await hold(app, changes, bridge, 300 * KiB));
    for (let at = 0; at < 2; at += 1) held.push(await hold(app, heartbeat, bridge, 300 * KiB));
  }
  assert.equal(held.length, 16);
  assert.deepEqual(await open(app, heartbeat, 'e', 300 * KiB).end('finish'), refused);
  assert.deepEqual(await open(app, changes, 'e', 300 * KiB).end('finish'), refused);
  assert.equal(await accepted(app, heartbeat, 'e', 2), true, 'small requests pass');
  assert.equal(await accepted(app, changes, 'e', 2), true, 'a small batch is not a large request');
  await held[0]?.end('finish');
  assert.equal(await accepted(app, heartbeat, 'e', 300 * KiB), true, 'one has ended');
  await Promise.all(held.map((one) => one.end('finish')));
});

void test('a slot is free again after an answer, an error in the route and a body that breaks off', async () => {
  for (const only of ['large', 'owner', 'all'] as const) {
    const app = new Hono<{ Variables: { bridge: { bridgeId: string; session: { userId: string } } } }>();
    const slots = bridgeSlots({ ...bridgeSlotLimits, [only]: 1 });
    app.use('*', async (c, next) => { c.set('bridge', { bridgeId: 'brg_x', session: { userId: 'usr_x' } }); await next(); });
    app.use('*', slots.large);
    app.post('/ok', async (c) => c.json(await c.req.json()));
    app.post('/throws', async (c) => { await c.req.text(); throw new Error('route failed'); });
    app.onError((_error, c) => c.json({ error: { code: 'INTERNAL' } }, 500));
    for (const [path, how, status] of [['/ok', 'finish', 200], ['/throws', 'finish', 500], ['/ok', 'break', 500]] as const) {
      const one = await hold(app, path, 'one', 300 * KiB);
      assert.equal(await accepted(app, '/ok', 'one', 300 * KiB), false, `${only}: ${path} holds the only slot`);
      assert.equal((await one.end(how)).status, status);
      assert.equal(await accepted(app, '/ok', 'one', 300 * KiB), true, `${only}: ${path} ${how}: the slot is back`);
    }
  }
});

void test('the seventh large request of one person over all their Bridges is refused unread; another person is not affected', async () => {
  const app = newApp();
  const held = [];
  for (const [bridge, path] of [['ann-1', changes], ['ann-1', changes], ['ann-2', heartbeat], ['ann-2', heartbeat],
    ['ann-3', changes], ['ann-3', heartbeat]] as const) held.push(await hold(app, path, bridge, 300 * KiB));
  for (const bridge of ['ann-1', 'ann-2', 'ann-3', 'ann-4']) {
    assert.deepEqual(await open(app, heartbeat, bridge, 300 * KiB).end('finish'), refused, bridge);
    assert.equal(await accepted(app, heartbeat, bridge, 256 * KiB), true, bridge + ': a small request passes');
  }
  assert.deepEqual(await open(app, changes, 'ann-4', 300 * KiB).end('finish'), refused, 'a large batch counts too');
  assert.equal(await accepted(app, changes, 'ann-4', 2), true, 'a small batch is not a large request');
  for (const path of [heartbeat, changes]) assert.equal(await accepted(app, path, 'ben-1', 300 * KiB), true, 'another person');
  await held[0]?.end('finish');
  assert.equal(await accepted(app, heartbeat, 'ann-4', 300 * KiB), true, 'one has ended');
  await Promise.all(held.map((one) => one.end('finish')));
});

void test('a large request whose content is not complete after 60 seconds is answered with 408 and gives its slots back', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = newApp();
  // Six is all that one person may have open, so the second round passes only when every slot of the first is back.
  for (const round of ['first', 'second']) {
    const held = [];
    for (const [bridge, path, size] of [['ann-1', changes, 7 * 1024 * KiB], ['ann-1', changes, undefined], ['ann-2', heartbeat, 300 * KiB],
      ['ann-2', heartbeat, undefined], ['ann-3', heartbeat, 300 * KiB], ['ann-3', heartbeat, undefined]] as const) {
      held.push(await hold(app, path, bridge, size));
    }
    let answered = 0;
    for (const one of held) void one.answer.then(() => { answered += 1; });
    await pass(t, 59_999);
    assert.equal(answered, 0, round + ': nothing is answered before 60 seconds');
    await pass(t, 1);
    assert.equal(answered, held.length, round + ': all are answered at 60 seconds');
    for (const one of held) assert.deepEqual(await one.answer, late, round);
  }
});

void test('content that keeps arriving slowly does not extend the 60 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = new Hono<{ Variables: { bridge: { bridgeId: string; session: { userId: string } } } }>();
  app.use('*', async (c, next) => { c.set('bridge', { bridgeId: 'brg_x', session: { userId: 'usr_x' } }); await next(); });
  app.use('*', bridgeSlots().large);
  app.post('/ok', async (c) => c.json({ length: (await c.req.text()).length }));
  app.onError((_error, c) => c.json({ error: { code: 'INTERNAL' } }, 500));
  let send: (text: string) => void = () => { /* replaced below */ };
  const body = new ReadableStream<Uint8Array>({
    start(controller) { send = (text) => { controller.enqueue(new TextEncoder().encode(text)); }; },
  });
  let status = 0;
  void Promise.resolve(app.request('/ok', { method: 'POST', body, duplex: 'half',
    headers: { 'content-length': String(300 * KiB) } } as RequestInit)).then((response) => { status = response.status; });
  await settle();
  for (let at = 0; at < 5; at += 1) { send('x'); await pass(t, 10_000); }
  assert.equal(status, 0, 'still open after 50 seconds');
  send('x');
  await pass(t, 10_000);
  assert.equal(status, 408);
});

void test('the 60 seconds do not count what the route does before and after it reads the content', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = new Hono<{ Variables: { bridge: { bridgeId: string; session: { userId: string } } } }>();
  app.use('*', async (c, next) => { c.set('bridge', { bridgeId: 'brg_x', session: { userId: 'usr_x' } }); await next(); });
  app.use('*', bridgeSlots().large);
  const steps: (() => void)[] = [];
  const wait = () => new Promise<void>((resolve) => { steps.push(resolve); });
  app.post('/ok', async (c) => {
    await wait();
    await c.req.text();
    await wait();
    return c.json({});
  });
  app.onError((_error, c) => c.json({ error: { code: 'INTERNAL' } }, 500));
  const one = open(app, '/ok', 'one', 300 * KiB);
  await settle();
  assert.equal(steps.length, 1, 'the route is busy before it reads');
  await pass(t, 120_000);
  steps[0]?.();
  await settle();
  await pass(t, 59_000);
  const answer = one.end('finish');
  await settle();
  assert.equal(steps.length, 2, 'the route is busy after it has read');
  await pass(t, 120_000);
  steps[1]?.();
  assert.equal((await answer).status, 200);
});

void test('a file that a person uploads slowly is not ended after 60 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = newApp({ tenantId: 'tnt_belltech', userId: 'usr_ann' });
  for (const path of ['/api/channels/chn_x/files', '/api/dms/dm_x/files', '/api/agents/agt_x/attachments']) {
    const one = await hold(app, path, 'ann-1', undefined);
    let answered = false;
    void one.answer.then(() => { answered = true; });
    await pass(t, 280_000);
    assert.equal(answered, false, path + ' is still being read');
    assert.notEqual((await one.end('finish')).status, 408, path);
  }
});

void test('a large request with late content is answered with 408, then its connection is closed', async () => {
  const app = new Hono<{ Variables: { bridge: { bridgeId: string; session: { userId: string } } } }>();
  app.use('*', async (c, next) => { c.set('bridge', { bridgeId: 'brg_x', session: { userId: 'usr_x' } }); await next(); });
  app.use('*', bridgeSlots({ ...bridgeSlotLimits, large: 1, largeBodyMs: 200 }).large);
  app.post('/ok', async (c) => c.json(await c.req.json()));
  app.onError((_error, c) => c.json({ error: { code: 'INTERNAL' } }, 500));
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const agent = new Agent({ keepAlive: true });
  const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: '/ok', agent,
    headers: { 'content-type': 'application/json', 'content-length': 300 * KiB } });
  try {
    const closed = new Promise<void>((resolve) => { req.once('socket', (socket) => socket.once('close', () => { resolve(); })); });
    const status = new Promise<number | undefined>((resolve, reject) => {
      req.once('response', (response) => { response.resume(); resolve(response.statusCode); });
      req.on('error', reject);
    });
    req.write('{"text":"');
    const deadline = new Promise<never>((_resolve, reject) => {
      setTimeout(() => { reject(new Error('not answered and closed in time')); }, 10_000).unref();
    });
    assert.equal(await Promise.race([status, deadline]), 408);
    await Promise.race([closed, deadline]);
    assert.equal(await accepted(app, '/ok', 'one', 300 * KiB), true, 'the slot is back');
  } finally {
    req.destroy();
    agent.destroy();
    server.close();
  }
});

void test('a Bridge whose connection is lost in the middle of a batch gets its slot back', async () => {
  const app = newApp();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const until = async (free: boolean, what: string) => {
    for (const end = Date.now() + 15_000; await accepted(app, changes, 'one', 2) !== free;) {
      assert.ok(Date.now() < end, what);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const sockets = [1, 2].map(() => {
    const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: changes,
      headers: { authorization: 'Bearer ' + 'one'.padEnd(40, 'a'), 'content-type': 'application/json', 'content-length': 7 * 1024 * KiB } });
    req.on('error', () => { /* destroyed below */ });
    req.write('{"head_commit":"');
    return req;
  });
  try {
    await until(false, 'two half-sent batches hold both slots');
    sockets[0]?.destroy();
    await until(true, 'the lost connection gave its slot back');
  } finally {
    for (const req of sockets) req.destroy();
    server.close();
  }
});

void test('a request without a valid token is refused as before and takes no slot', async () => {
  const app = newApp();
  for (let at = 0; at < 20; at += 1) {
    const answer = await app.request(changes, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    assert.equal(answer.status, 401);
  }
  assert.equal(await accepted(app, changes, 'one', 300 * KiB), true);
});

/** Opens `count` requests of one Bridge and waits until each of them holds its slot. */
async function holdMany(app: Pick<Hono, 'request'>, path: string, bridge: string, count: number, size: number) {
  const held = [];
  for (let at = 0; at < count; at += 1) held.push(await hold(app, path, bridge, size));
  return held;
}

void test('with the request limit on, the 33rd request of one Bridge is refused unread until one has ended', async () => {
  const app = newApp(null, true);
  const held = await holdMany(app, heartbeat, 'ann-1', 32, 255 * KiB);
  assert.deepEqual(await open(app, heartbeat, 'ann-1', 255 * KiB).end('finish'), refused);
  assert.deepEqual(await open(app, heartbeat, 'ann-1', 2).end('finish'), refused, 'whatever its size');
  assert.equal(await accepted(app, heartbeat, 'ann-2', 255 * KiB), true, 'another Bridge of the same person');
  assert.equal(await accepted(app, heartbeat, 'ben-1', 255 * KiB), true, 'a Bridge of another person');
  await held[0]?.end('finish');
  const next = await hold(app, heartbeat, 'ann-1', 255 * KiB);
  assert.deepEqual(await open(app, heartbeat, 'ann-1', 255 * KiB).end('finish'), refused, 'the next one took the free slot');
  await Promise.all([...held, next].map((one) => one.end('finish')));
  assert.equal(await accepted(app, heartbeat, 'ann-1', 255 * KiB), true, 'all have ended');
});

void test('with the request limit not set or off, 33 requests of one Bridge are all handled', async () => {
  for (const setting of [undefined, false]) {
    const app = newApp(null, setting);
    const held = await holdMany(app, heartbeat, 'one', 33, 255 * KiB);
    for (const answer of await Promise.all(held.map((one) => one.end('finish')))) {
      assert.notEqual(answer.status, 429, String(setting));
      assert.equal(answer.read, true, String(setting));
    }
  }
});

void test('a Bridge at its request limit can still read: GET and HEAD are not counted', async () => {
  const app = newApp(null, true);
  const held = await holdMany(app, heartbeat, 'one', 32, 2);
  const reads = app.routes.filter(({ method, path }) => method === 'GET' && path.startsWith('/api/bridge/'));
  assert.ok(reads.length > 0);
  for (const path of ['/api/bridge/not-a-route', ...reads.map((route) => route.path.replaceAll(/:\w+/g, 'x1'))]) {
    for (const method of ['GET', 'HEAD']) {
      const answer = await app.request(path, { method, headers: { authorization: 'Bearer ' + tokenOf('one') } });
      assert.notEqual(answer.status, 429, method + ' ' + path);
    }
  }
  assert.deepEqual(await open(app, heartbeat, 'one', 2).end('finish'), refused, 'the Bridge is still at its limit');
  await Promise.all(held.map((one) => one.end('finish')));
});

void test('batches of knowledge changes and all other routes share the request limit, and each request counts once', async () => {
  const app = newApp(null, true);
  const batches = await holdMany(app, changes, 'one', 2, 10);
  const large = await holdMany(app, heartbeat, 'one', 4, 300 * KiB);
  const small = await holdMany(app, heartbeat, 'one', 25, 2);
  const last = await hold(app, heartbeat, 'one', 2); // the 32nd
  const routes = new Set(app.routes.filter(({ method, path }) => method === 'POST' && path.startsWith('/api/bridge/'))
    .map(({ path }) => path.replaceAll(/:\w+/g, 'x1')));
  assert.ok(routes.size >= 10);
  for (const path of routes) assert.deepEqual(await open(app, path, 'one', 2).end('finish'), refused, path);
  await Promise.all(batches.map((one) => one.end('finish')));
  const others = await holdMany(app, heartbeat, 'one', 2, 2);
  assert.deepEqual(await open(app, changes, 'one', 2).end('finish'), refused, 'no other batch is open, but 32 requests are');
  await Promise.all([...large, ...small, last, ...others].map((one) => one.end('finish')));
});

/** The answer to a request whose content stays open. Without one in 10 seconds the test fails and the request is broken off. */
async function answerInTime(one: ReturnType<typeof open>) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new assert.AssertionError({ message: 'not answered in time' }));
      void one.end('break');
    }, 10_000);
  });
  try { return await Promise.race([one.answer, deadline]); } finally { clearTimeout(timer); }
}

/** An app where one Bridge may have one request open. `reading` resolves when a route starts to read its content. */
function oneRequestApp() {
  const app = new Hono<{ Variables: { bridge: { bridgeId: string; session: { userId: string } } } }>();
  let started = () => { /* replaced below */ };
  const reading = new Promise<void>((resolve) => { started = resolve; });
  app.use('*', async (c, next) => { c.set('bridge', { bridgeId: 'brg_x', session: { userId: 'usr_x' } }); await next(); });
  app.use('*', bridgeSlots({ ...bridgeSlotLimits, requests: 1, largeBodyMs: 1000 }, true).large);
  app.post('/ok', async (c) => { started(); return c.json(await c.req.json()); });
  app.post('/throws', async (c) => { await c.req.text(); throw new Error('route failed'); });
  app.onError((_error, c) => c.json({ error: { code: 'INTERNAL' } }, 500));
  return { app, reading };
}

void test('the slot of the request limit is free again after an answer, an error, a body that breaks off and late content', async () => {
  const { app } = oneRequestApp();
  for (const [path, how, size, status] of [['/ok', 'finish', 2, 200], ['/throws', 'finish', 2, 500], ['/ok', 'break', 2, 500],
    ['/ok', 'late', 300 * KiB, 408]] as const) {
    const one = await hold(app, path, 'one', size);
    assert.equal(await accepted(app, '/ok', 'one', 2), false, `${path} ${how} holds the only slot`);
    assert.equal((await (how === 'late' ? answerInTime(one) : one.end(how))).status, status);
    assert.equal(await accepted(app, '/ok', 'one', 2), true, `${path} ${how}: the slot is back`);
  }
});

void test('the slot of the request limit is free again after a lost connection and after the time limit of the server', async () => {
  for (const ends of ['connection lost', 'server time limit'] as const) {
    const { app, reading } = oneRequestApp();
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0, ...(ends === 'server time limit' && {
      serverOptions: { requestTimeout: 2000, headersTimeout: 2000, connectionsCheckingInterval: 100 } }) });
    await new Promise((resolve) => server.once('listening', resolve));
    const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: '/ok',
      headers: { 'content-type': 'application/json', 'content-length': 100 } });
    req.on('error', () => { /* the connection ends early in both cases */ });
    try {
      req.write('{"text":"');
      await reading;
      assert.equal(await accepted(app, '/ok', 'one', 2), false, ends + ': the half-sent request holds the only slot');
      if (ends === 'connection lost') req.destroy();
      for (const end = Date.now() + 15_000; !await accepted(app, '/ok', 'one', 2);) {
        assert.ok(Date.now() < end, ends + ': the slot is back');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      req.destroy();
      server.close();
    }
  }
});
