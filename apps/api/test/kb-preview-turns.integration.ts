import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import { loadModel } from '@brain-ripple/authz';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { AuthzUnavailable, memoryAuthz, withTimeout } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';

/** What one preview's end means for its own checks and for another preview. Against a stand-in for OpenFGA. */
const tenantId = 'tnt_turns';
const storeId = '01JXAAAAAAAAAAAAAAAAAAAAAA';
let asked = 0;
/** The number of the batch that is answered with an error. */
let failing: number | undefined;
const server = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const { pathname } = new URL(request.url ?? '', 'http://openfga.test');
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (pathname === '/stores') {
      json(200, { stores: [{ id: storeId, name: 'brain-ripple/' + tenantId, created_at: '2026-12-04T00:00:00Z',
        updated_at: '2026-12-04T00:00:00Z' }], continuation_token: '' });
    } else if (pathname.endsWith('/authorization-models')) {
      json(200, { authorization_models: [{ id: '01JYYYYYYYYYYYYYYYYYYYYYYY', ...loadModel() }], continuation_token: '' });
    } else if (asked++ === failing) {
      json(500, { code: 'internal_error', message: 'refused' });
    } else {
      const { checks } = JSON.parse(Buffer.concat(chunks).toString()) as { checks: { correlation_id: string }[] };
      json(200, { result: Object.fromEntries(checks.map(({ correlation_id }) => [correlation_id, { allowed: true }])) });
    }
  });
});
let authz: Authz;
before(async () => {
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  authz = openFgaAuthz({ apiUrl: 'http://127.0.0.1:' + String((server.address() as AddressInfo).port), timeoutMs: 10_000 });
  await authz.ensureStore(tenantId);
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { asked = 0; failing = undefined; });

const readers = ['usr_ann', 'usr_ben'];
/** A preview of one batch. */
const preview = (service: Authz, signal?: AbortSignal) => service.previewKbReaders(tenantId, readers,
  { kind: 'tenant', channel_id: null, owner_id: null }, [{ level: 'internal', shares: [] }], signal);

void test('a preview whose caller has given up asks the permission service nothing', async () => {
  await assert.rejects(preview(authz, AbortSignal.abort()), AuthzUnavailable);
  assert.equal(asked, 0);
  assert.deepEqual(await preview(authz, new AbortController().signal), [readers]);
  assert.equal(asked, 1);
});

void test('a preview is told that its caller gave up after 20 seconds, and not before', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const told: (AbortSignal | undefined)[] = [];
  const gaveUp = () => told.map((signal) => signal?.aborted);
  const service = withTimeout({ ...memoryAuthz(), previewKbReaders: (_tenantId, _userIds, _space, _docs, signal) => {
    told.push(signal);
    return new Promise(() => undefined);
  } });
  const refused = assert.rejects(preview(service), AuthzUnavailable);
  t.mock.timers.tick(19_999);
  assert.deepEqual(gaveUp(), [false]);
  t.mock.timers.tick(1);
  assert.deepEqual(gaveUp(), [true]);
  await refused;
});

void test('of two previews at the same time, the one that fails leaves the other as it is', async () => {
  for (const [failed, other] of [[0, 1], [1, 0]] as const) {
    asked = 0;
    failing = failed;
    const made = await Promise.allSettled([preview(authz), preview(authz)]);
    assert.equal(asked, 2);
    const refused = made[failed];
    assert.ok(refused.status === 'rejected' && refused.reason instanceof AuthzUnavailable);
    assert.deepEqual(made[other], { status: 'fulfilled', value: [readers] });
  }
});
