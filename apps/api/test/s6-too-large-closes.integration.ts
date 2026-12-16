import assert from 'node:assert/strict';
import { Agent, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { audit } from '@brain-ripple/audit';
import { attachmentUploadMaxBytes } from '@brain-ripple/contracts/attachments';
import { createApp } from '../src/app.ts';
import { createAuthenticated } from '../src/auth.ts';
import { unavailableAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { openDb } from '../src/db.ts';
import { ApiError } from '../src/http.ts';
import { kbBridgeRoutes } from '../src/kb-routes.ts';
import { KbService } from '../src/kb.ts';

const db = openDb('postgres://nobody@127.0.0.1:1/none');
after(() => db.destroy());
// Nobody is waiting for a permission sync, so a signed-in request gets to the size limit without the database.
const authzSync = new AuthzSync(db, unavailableAuthz);
authzSync.awaitTenantSynced = () => Promise.resolve();
const session = { tenantId: 'tnt_belltech', userId: 'usr_s6' };

async function post(app: Pick<Hono, 'fetch'>, path: string, size: number, headers: Record<string, string> = {}) {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { status, connection, text } = await new Promise<{ status?: number; connection?: string; text: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path,
        headers: { connection: 'keep-alive', 'content-type': 'application/json', 'content-length': size, ...headers } }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (part: string) => { text += part; }).on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode, connection: res.headers.connection, text });
        });
      });
      req.on('error', reject);
      // Only the start of the body: the answer must not wait for the rest.
      req.write('{"a":"');
    });
    return { status, connection, code: (JSON.parse(text) as { error: { code: string } }).error.code };
  } finally { server.close(); }
}

const tooLarge = { status: 413, connection: 'close', code: 'PAYLOAD_TOO_LARGE' };

void test('a body over the limit is refused with Connection: close, signed in or not', async () => {
  const app = createApp(db, () => Promise.resolve(session), audit, { authzSync });
  assert.deepEqual(await post(app, '/api/hooks/schedules/sch_x', 65 * 1024), tooLarge, 'webhook, no session');
  assert.deepEqual(await post(app, '/api/goals', 129 * 1024), tooLarge, 'signed in');
});

void test('a file over the upload limit, and a 413 the code throws itself, are refused with Connection: close', async () => {
  const app = createApp(db, () => Promise.resolve(session), audit, { authzSync });
  assert.deepEqual(await post(app, '/api/dms/dm_x/files', attachmentUploadMaxBytes + 1), tooLarge, 'file in a DM');
  const throws = createApp(db, () => Promise.reject(new ApiError('PAYLOAD_TOO_LARGE')), audit);
  assert.deepEqual(await post(throws, '/api/goals', 6), tooLarge, 'thrown, through onError');
});

void test('an answer within the limit keeps the connection', async () => {
  const app = createApp(db, () => Promise.resolve(null), audit);
  const answer = await post(app, '/api/goals', 6);
  assert.equal(answer.status, 401);
  assert.equal(answer.connection, 'keep-alive');
});

void test('an invitation body over the limit is refused with Connection: close', async () => {
  const { app } = createAuthenticated(db, { baseURL: 'http://127.0.0.1:1', webOrigin: 'http://127.0.0.1:1',
    secret: 's6-test-only-'.repeat(4), allowedEmails: new Set() }, audit);
  assert.deepEqual(await post(app, '/api/invitations/inv_x/accept', 129 * 1024), tooLarge);
});

void test('knowledge base changes over the limit are a 413, not an internal error', async () => {
  const routes = kbBridgeRoutes({ db, kb: new KbService(db, authzSync),
    tokenLookup: () => Promise.resolve({ ...session, bridgeId: 'brg_x' }) });
  const answer = await post(new Hono().route('/api/bridge/kb', routes), '/api/bridge/kb/runs/run_x/changes',
    8 * 1024 * 1024 + 1, { authorization: 'Bearer ' + 'a'.repeat(40) });
  assert.equal(answer.status, 413);
  assert.equal(answer.code, 'PAYLOAD_TOO_LARGE');
});

void test('a 401 to a whole body leaves a connection that still works after the half second', async () => {
  const app = createApp(db, () => Promise.resolve(null), audit);
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const send = () => new Promise<{ status?: number; from?: number }>((resolve, reject) => {
    const body = JSON.stringify({ a: 'x'.repeat(100 * 1024) });
    const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: '/api/goals', agent,
      headers: { 'content-type': 'application/json', 'content-length': body.length } }, (res) => {
      const from = req.socket?.localPort;
      res.resume().on('end', () => { resolve({ status: res.statusCode, from }); });
    });
    req.on('error', reject);
    req.end(body);
  });
  try {
    const first = await send();
    assert.equal(first.status, 401);
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.deepEqual(await send(), first, 'same connection, same answer');
  } finally { agent.destroy(); server.close(); }
});
