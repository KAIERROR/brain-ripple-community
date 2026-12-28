import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import type { CompiledQuery, DatabaseConnection, QueryResult } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { createApp } from '../src/app.ts';
import { unavailableAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { openDb } from '../src/db.ts';

class OneBridge extends DummyDriver {
  override acquireConnection(): Promise<DatabaseConnection> {
    return Promise.resolve({
      executeQuery: <R>({ sql }: CompiledQuery) => Promise.resolve({ rows: sql.includes('br_bridge_by_token(')
        ? [{ id: 'brg_x', tenant_id: 'tnt_belltech', owner_id: 'usr_s6' }] : [] } as unknown as QueryResult<R>),
      streamQuery: () => { throw new Error('not used'); },
    });
  }
}
const db: ReturnType<typeof openDb> = new Kysely({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new OneBridge(),
  createIntrospector: (inner) => new PostgresIntrospector(inner),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} });
const authzSync = new AuthzSync(db, unavailableAuthz);
authzSync.awaitTenantSynced = () => Promise.resolve();
const app = createApp(db, () => Promise.resolve(null), audit, { authzSync });

const KiB = 1024;
const MiB = 1024 * KiB;
/** Every Bridge route that takes a body. A new one is red here until someone decides its limit. Routes for every method
 *  (ALL: the middleware of each group) are not listed; a handler added with .all() must be added here by hand. */
const limits: Record<string, number> = {
  'POST /api/bridge/token': 4 * MiB,
  'POST /api/bridge/heartbeat': 4 * MiB,
  'POST /api/bridge/claim': 4 * MiB,
  'POST /api/bridge/tasks/:id/events': 4 * MiB,
  'POST /api/bridge/tasks/:id/complete': 4 * MiB,
  // (main 00c5083a): a payment check before the card number and before the pay click.
  'POST /api/bridge/payments/verify': 4 * MiB,
  'POST /api/bridge/kb/claim': 256 * KiB,
  'POST /api/bridge/kb/runs/:id/changes': 8 * MiB,
  'POST /api/bridge/kb/runs/:id/complete': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/kb/list': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/kb/search': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/kb/docs/:docId': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/drive/search': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/drive/files/:fileId': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/memories/save': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/memories/search': 256 * KiB,
  // the table routes sit in the knowledge tools' group and take its 256 KiB.
  'POST /api/bridge/tasks/:taskId/tables/list': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/tables/create': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/tables/:tableId/query': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/tables/:tableId/rows': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/tables/:tableId/rows/:rowId': 256 * KiB,
  'POST /api/bridge/tasks/:taskId/change-drafts/*': 256 * KiB,
};
const signedIn = { authorization: 'Bearer ' + 'a'.repeat(40) };

async function send(route: string, body: string, headers: Record<string, string> = signedIn) {
  const [method = '', path = ''] = route.split(' ');
  const answer = await app.request(path.replaceAll(/:\w+/g, 'x1'), { method, body,
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers } });
  const { error } = await answer.json() as { error?: { code: string } };
  return { status: answer.status, connection: answer.headers.get('connection'), code: error?.code };
}
/** JSON of exactly this many bytes. */
const json = (bytes: number) => JSON.stringify({ a: 'x'.repeat(bytes - 8) });
const tooLarge = { status: 413, connection: 'close', code: 'PAYLOAD_TOO_LARGE' };

void test('every Bridge route that takes a body is in the table above', () => {
  const routes = app.routes.filter(({ method, path }) => path.startsWith('/api/bridge/') && !['ALL', 'GET'].includes(method));
  assert.deepEqual([...new Set(routes.map(({ method, path }) => method + ' ' + path))].sort(), Object.keys(limits).sort());
});

for (const [route, limit] of Object.entries(limits)) {
  void test(`${route} takes ${String(limit / KiB)} KiB and refuses one byte more`, async () => {
    // The answer comes from the route itself (no such task, not valid); only the size matters here.
    assert.notEqual((await send(route, json(limit))).status, 413, 'at the limit');
    assert.deepEqual(await send(route, json(limit + 1)), tooLarge);
    // No content-length: the size shows only while reading.
    assert.deepEqual(await send(route, json(limit + 1), { ...signedIn, 'transfer-encoding': 'chunked' }), tooLarge);
  });
}

void test('without a content-length no route reads more than its own limit', async () => {
  const chunk = 64 * KiB;
  for (const [route, limit] of Object.entries(limits)) {
    let read = 0;
    const body = new ReadableStream<Uint8Array>({
      // Ends at 12 MiB, so a route without any limit fails this test instead of reading forever.
      pull: (controller) => {
        if (read >= 12 * MiB) { controller.close(); return; }
        read += chunk;
        controller.enqueue(new Uint8Array(chunk));
      },
    }, { highWaterMark: 0 });
    const answer = await app.request(route.slice('POST '.length).replaceAll(/:\w+/g, 'x1'), { method: 'POST', body, duplex: 'half',
      headers: { ...signedIn, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } } as RequestInit);
    assert.equal(answer.status, 413, route);
    assert.ok(read > limit && read <= limit + 2 * chunk, `${route} read ${String(read / KiB)} KiB`);
  }
});

void test('a large body without a valid token is a 401 and is not read', async () => {
  for (const route of Object.keys(limits)) {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => { reads += 1; controller.enqueue(new Uint8Array(MiB)); },
    }, { highWaterMark: 0 });
    const answer = await app.request(route.slice('POST '.length).replaceAll(/:\w+/g, 'x1'), { method: 'POST', body, duplex: 'half',
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' } } as RequestInit);
    assert.equal(answer.status, 401, route);
    assert.equal(reads, 0, route);
  }
});

void test('the largest batch of events the contract allows, in Chinese, gets past the size limit', async () => {
  const events = Array.from({ length: 50 }, () => ({ type: 'text_delta', text: '漣'.repeat(20_000) }));
  const body = JSON.stringify({ events });
  assert.ok(Buffer.byteLength(body) > 2.8 * MiB);
  const answer = await send('POST /api/bridge/tasks/:id/events', body);
  // The stub has no such claim, so the route refuses it; 400 would mean the batch was not read or not valid.
  assert.ok(![400, 413].includes(answer.status), JSON.stringify(answer));
});

void test('knowledge changes of 257 KiB and of 7 MiB are read in full', async () => {
  for (const size of [257 * KiB, 7 * MiB]) {
    const changes = Array.from({ length: 10 }, (_, n) => ({ op: 'upsert', path: `大檔/${String(n)}.md`, content: 'x'.repeat(size / 10) }));
    const answer = await send('POST /api/bridge/kb/runs/:id/changes', JSON.stringify({ head_commit: 'a'.repeat(40), changes }));
    assert.equal(answer.code, 'CONFLICT', String(size) + ': read and valid, the stub has no such run');
  }
});
