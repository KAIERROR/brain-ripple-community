import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { CompiledQuery, DatabaseConnection, QueryResult } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createApp } from '../src/app.ts';
import { unavailableAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { bridgeSlots } from '../src/bridge-slots.ts';
import type { openDb } from '../src/db.ts';

/** One Bridge per token: its id comes from the token's hash. */
class AnyBridge extends DummyDriver {
  override acquireConnection(): Promise<DatabaseConnection> {
    return Promise.resolve({
      executeQuery: <R>({ sql, parameters }: CompiledQuery) => Promise.resolve({
        rows: sql.includes('br_bridge_by_token(')
          ? [{ id: 'brg_' + String(parameters[0]).slice(0, 20), tenant_id: 'tnt_belltech', owner_id: 'usr_s6' }] : [],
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
const newApp = () => createApp(db, () => Promise.resolve(null), audit, { authzSync });

const KiB = 1024;
const changes = '/api/bridge/kb/runs/run_x/changes';
const heartbeat = '/api/bridge/heartbeat';
const refused = { status: 429, retryAfter: '1', connection: 'close', code: 'RATE_LIMITED', read: false };

/** A request whose body arrives only when the test says so. `size` undefined: no content-length. */
function open(app: Pick<Hono, 'request'>, path: string, bridge: string, size: number | undefined) {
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
    authorization: 'Bearer ' + bridge.padEnd(40, 'a'), 'content-type': 'application/json',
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
  const app = new Hono<{ Variables: { bridge: { bridgeId: string } } }>();
  const slots = bridgeSlots({ changes: 1, large: 1, all: 1 });
  app.use('*', async (c, next) => { c.set('bridge', { bridgeId: 'brg_x' }); await next(); });
  app.use('*', slots.large);
  app.post('/ok', async (c) => c.json(await c.req.json()));
  app.post('/throws', async (c) => { await c.req.text(); throw new Error('route failed'); });
  app.onError((_error, c) => c.json({ error: { code: 'INTERNAL' } }, 500));
  for (const [path, how, status] of [['/ok', 'finish', 200], ['/throws', 'finish', 500], ['/ok', 'break', 500]] as const) {
    const one = await hold(app, path, 'one', 300 * KiB);
    assert.equal(await accepted(app, '/ok', 'one', 300 * KiB), false, path + ' holds the only slot');
    assert.equal((await one.end(how)).status, status);
    assert.equal(await accepted(app, '/ok', 'one', 300 * KiB), true, `${path} ${how}: the slot is back`);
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
