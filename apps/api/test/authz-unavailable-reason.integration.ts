import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { audit } from '@brain-ripple/audit';
import { AuthzTimeout, loadModel, storeName } from '@brain-ripple/authz';
import { createApp } from '../src/app.ts';
import { createAuthenticatedApp } from '../src/auth.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { AgentMarkCleared } from '../src/authz-sync.ts';
import { AuthzUnavailable, memoryAuthz, unavailableAuthz, withTimeout } from '../src/authz.ts';
import type { Authz, UnavailableReason } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import { ApiError } from '../src/http.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set the local migrated fixture database URL');
const db = openDb(url);
after(() => db.destroy());

const reasons: UnavailableReason[] = ['timeout', 'call_failed', 'unsynced', 'changed', 'mark_cleared', 'not_configured', 'unspecified'];
const answered = { error: { code: 'UNAVAILABLE', message: '服務暫時無法使用，請稍後再試。', retryable: true } };

/** What the caller gets and what the server logs for one request. */
async function ask(request: () => Response | Promise<Response>) {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    const response = await request();
    return { status: response.status, headers: JSON.stringify([...response.headers]), body: await response.json() as unknown, lines };
  } finally {
    console.error = original;
  }
}

const reasonOf = (call: Promise<unknown>) => call.then(() => 'answered', (error: unknown) => {
  assert.ok(error instanceof AuthzUnavailable, String(error));
  assert.equal(error.message, 'Authorization service unavailable');
  return error.reason;
});

void test('the caller gets the same answer whatever the reason is, and the server log names the reason', async () => {
  for (const reason of reasons) {
    const thrown: [Error, string][] = [
      [new AuthzUnavailable(reason), '[onError] AuthzUnavailable | code=' + reason],
      [Object.assign(new ApiError('UNAVAILABLE'), { cause: new AuthzUnavailable(reason) }), '[onError] ApiError | code=UNAVAILABLE | reason=' + reason],
    ];
    for (const [error, line] of thrown) {
      const { status, headers, body, lines } = await ask(() => createApp(db, () => Promise.reject(error), audit).request('/api/me'));
      assert.equal(status, 503);
      assert.deepEqual(body, answered);
      assert.ok(!headers.includes(reason), headers);
      assert.deepEqual(lines, [line]);
    }
  }
});

void test('the app around the sign-in answers the same and logs the reason once', async () => {
  const app = createAuthenticatedApp(db, { baseURL: 'http://localhost:4310', webOrigin: 'http://localhost:5187', secret: 's'.repeat(64) }, audit, {
    rateLimits: { invitation: { take: () => { throw new AuthzUnavailable('unsynced'); }, undo: () => false } },
  });
  const { status, headers, body, lines } = await ask(() => app.request('/api/invitations/inv_x'));
  assert.equal(status, 503);
  assert.deepEqual(body, answered);
  assert.ok(!headers.includes('unsynced'), headers);
  assert.deepEqual(lines, ['[onError] AuthzUnavailable | code=unsynced']);
});

void test('the wrapper of the permission service keeps the reason of the call inside', async () => {
  const failing = (error: Error) => withTimeout({ ...memoryAuthz(), ensureStore: () => Promise.reject(error) }, 10_000).ensureStore('tnt_x');
  for (const reason of reasons) assert.equal(await reasonOf(failing(new AuthzUnavailable(reason))), reason);
  assert.equal(await reasonOf(failing(new AgentMarkCleared())), 'mark_cleared');
  assert.equal(await reasonOf(failing(new AuthzTimeout('ensureStore'))), 'timeout');
  assert.equal(await reasonOf(failing(new TypeError('connection reset'))), 'call_failed');
  assert.equal(await reasonOf(withTimeout(unavailableAuthz, 10_000).ensureStore('tnt_x')), 'not_configured');
});

void test('the wrapper of the permission service names its own time limit', async () => {
  // The timer of withTimeout does not keep Node running, and nothing else here waits.
  const running = setInterval(() => undefined, 1000);
  try {
    const authz = withTimeout({ ...memoryAuthz(), ensureStore: () => new Promise<void>(() => undefined) }, 50);
    assert.equal(await reasonOf(authz.ensureStore('tnt_x')), 'timeout');
  } finally {
    clearInterval(running);
  }
});

void test('the client of the permission service hands on why a call has no answer', async () => {
  const tenantId = 'tnt_reason';
  const storeId = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
  let silent = false;
  // Opens the store like OpenFGA. Every other call gets an error, or nothing at all.
  const server = createServer((request, response) => {
    request.resume();
    const path = request.url ?? '';
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    const at = '2026-12-15T00:00:00Z';
    if (path.startsWith('/stores?')) {
      json(200, { stores: [{ id: storeId, name: storeName(tenantId), created_at: at, updated_at: at }], continuation_token: '' });
    } else if (path.startsWith('/stores/' + storeId + '/authorization-models')) {
      json(200, { authorization_models: [{ id: '01JYYYYYYYYYYYYYYYYYYYYYYY', ...loadModel() }], continuation_token: '' });
    } else if (!silent) json(500, { code: 'internal_error', message: 'no answer' });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const apiUrl = 'http://127.0.0.1:' + String((server.address() as AddressInfo).port);
    const calls: ((authz: Authz) => Promise<unknown>)[] = [
      (authz) => authz.useLevel(tenantId, 'usr_x', 'agt_x'),
      (authz) => authz.agentPosition(tenantId, 'agt_x'),
      (authz) => authz.previewKbReaders(tenantId, ['usr_x'], { kind: 'tenant', channel_id: null, owner_id: null }, [{ level: 'internal', shares: [] }]),
    ];
    const reasonsWith = async (timeoutMs: number) => {
      const authz = withTimeout(openFgaAuthz({ apiUrl, timeoutMs, setupTimeoutMs: 10_000 }), 20_000);
      await authz.ensureStore(tenantId);
      const found: string[] = [];
      for (const call of calls) found.push(await reasonOf(call(authz)));
      return found;
    };
    assert.deepEqual(await reasonsWith(10_000), ['call_failed', 'call_failed', 'call_failed']);
    silent = true;
    assert.deepEqual(await reasonsWith(200), ['timeout', 'timeout', 'timeout']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
