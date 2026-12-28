import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { createApp } from '../src/app.ts';
import { createAuthenticatedApp } from '../src/auth.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import { sourceOf } from '../src/source-limit.ts';
import { confirmedPair } from './pair-confirmed.ts';

const plain = openDb(process.env.DATABASE_URL ?? '');
const admin = openDb(process.env.DATABASE_ADMIN_TEST_URL ?? '');
let queries = 0;
const db = plain.withPlugin({
  transformQuery: ({ node }) => { queries += 1; return node; },
  transformResult: ({ result }) => Promise.resolve(result),
});

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_limits_' + suffix;
const alice = 'usr_limits_alice_' + suffix;
const bridgeTokenPepper = 'limits-' + suffix;
const server = () => createApp(db, (request) =>
  Promise.resolve(request.headers.get('cookie') === 'alice' ? { tenantId, userId: alice } : null), audit,
{ authzSync: new AuthzSync(db, memoryAuthz()), bridgeTokenPepper });
type App = ReturnType<typeof server>;

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Open route fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Open route fixture', ${tenantId}, now())`
      .execute(tx);
    await tx.insertInto('user').values({ id: alice, name: alice, email: alice + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: alice, role: 'admin', createdAt: new Date() })
      .execute();
  });
});
after(async () => { await plain.destroy(); await admin.destroy(); });

/** One request as Caddy passes it on from `source`, and what it cost. */
async function ask(app: Pick<App, 'request'>, path: string, source: string | undefined, headers: Record<string, string> = {}, method = 'POST') {
  const start = queries;
  const response = await app.request(path, { method,
    headers: { 'content-type': 'application/json', ...(source === undefined ? {} : { 'x-forwarded-for': source }), ...headers },
    ...(method === 'GET' ? {} : { body: '{}' }) });
  return { status: response.status, after: response.headers.get('retry-after'), body: await response.json().catch(() => null) as unknown,
    queries: queries - start };
}
const refused = { status: 429, after: '60', queries: 0,
  body: { error: { code: 'RATE_LIMITED', message: '這個網路位址的請求太多，請一分鐘後再試。', retryable: true } } };
const bearer = (token: string) => ({ authorization: 'Bearer ' + token });
const wrong = () => bearer(randomBytes(32).toString('base64url'));

/** Headers a client can make up itself; the last X-Forwarded-For entry is the one our proxy writes. */
const forgeries = (source: string): Record<string, string>[] => [
  { 'x-forwarded-for': '198.51.100.77, ' + source }, { 'x-forwarded-for': '2001:db8:77::1,' + source },
  { 'x-real-ip': '198.51.100.77' }, { forwarded: 'for=198.51.100.77' }, { 'cf-connecting-ip': '198.51.100.77' },
  { 'x-client-ip': '198.51.100.77' }, { 'true-client-ip': '198.51.100.77' },
];

void test('webhooks: 60 a minute per source, then 429 with Retry-After and no query; another source is not affected', async () => {
  const app = server();
  const path = '/api/hooks/schedules/sch_' + randomUUID();
  // The right form, so only the database can tell that it opens nothing.
  const guess = () => bearer('whk_' + randomBytes(32).toString('base64url'));
  for (let n = 0; n < 60; n += 1) {
    const answer = await ask(app, path, '203.0.113.10', guess());
    assert.equal(answer.status, 401, 'request ' + String(n + 1));
    assert.ok(answer.queries > 0, 'a call that is let in asks the database');
  }
  assert.deepEqual(await ask(app, path, '203.0.113.10', guess()), refused);
  for (const forged of forgeries('203.0.113.10')) {
    assert.deepEqual(await ask(app, path, '203.0.113.10', { ...guess(), ...forged }), refused, JSON.stringify(forged));
  }
  assert.equal((await ask(app, path, '203.0.113.11', guess())).status, 401);
});

void test('invitations: 60 a minute per source, refused before the session or the join notice is looked up', async () => {
  const secret = randomUUID() + randomUUID();
  const app = createAuthenticatedApp(db, { baseURL: 'http://localhost:4310', webOrigin: 'http://localhost:5187', secret }, audit,
    { authz: memoryAuthz() });
  // A session cookie with a good signature for a session that does not exist: only the database can tell.
  const token = randomBytes(24).toString('base64url');
  const cookie = 'better-auth.session_token=' + encodeURIComponent(token + '.' + createHmac('sha256', secret).update(token).digest('base64'));
  const calls = [['GET', '/api/invitations'], ['POST', '/api/invitations'], ['DELETE', '/api/invitations/inv_x'],
    ['POST', '/api/invitations/inv_x/accept']] as const;
  for (let n = 0; n < 60; n += 1) {
    const [method, path] = calls[n % calls.length] ?? calls[0];
    const answer = await ask(app, path, '203.0.113.20', { cookie }, method);
    assert.equal(answer.status, 401, method + ' ' + path);
    assert.ok(answer.queries > 0, method + ' ' + path + ' asks the database');
  }
  for (const [method, path] of calls) {
    assert.deepEqual(await ask(app, path, '203.0.113.20', { cookie }, method), refused, method + ' ' + path);
    for (const forged of forgeries('203.0.113.20')) {
      assert.deepEqual(await ask(app, path, '203.0.113.20', { cookie, ...forged }, method), refused, JSON.stringify(forged));
    }
    assert.equal((await ask(app, path, '203.0.113.21', { cookie }, method)).status, 401);
  }
  assert.equal((await ask(app, '/api/me', '203.0.113.20', { cookie }, 'GET')).status, 401, 'other routes have their own limits');
});

const pair = async (app: App) => {
  const post = (path: string, body: object) => app.request('/api' + path, { method: 'POST',
    headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const response = await post('/bridges', await confirmedPair(async (path, body) => (await post(path, body)).json(),
    { device_name: 'Open route Mac' }));
  assert.equal(response.status, 201, await response.clone().text());
  return bridgePairResult.parse(await response.json());
};
const beat = async (app: App, source: string, token: string) => {
  const response = await app.request('/api/bridge/heartbeat', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': source, ...bearer(token) },
    body: JSON.stringify({ accounts: [{ engine: 'claude', account: 'company', models: ['sonnet'] }], running_task_ids: [] }) });
  return response.status;
};
/** One path of every route group behind a Bridge token. */
const bridgePaths = ['/api/bridge/heartbeat', '/api/bridge/claim', '/api/bridge/kb/claim', '/api/bridge/tasks/tsk_x/kb/search'];

void test('Bridge: 30 wrong tokens a minute per source, then no query; the right Bridges there go on', async () => {
  const app = server();
  const source = '203.0.113.30';
  const working = await pair(app);
  assert.equal(await beat(app, source, working.token), 200);
  for (let n = 0; n < 30; n += 1) {
    const answer = await ask(app, bridgePaths[n % bridgePaths.length] ?? '', source, wrong());
    assert.equal(answer.status, 401, 'wrong token ' + String(n + 1));
    assert.ok(answer.queries > 0);
  }
  for (const path of bridgePaths) {
    assert.deepEqual(await ask(app, path, source, wrong()), refused, path);
    for (const forged of forgeries(source)) {
      assert.deepEqual(await ask(app, path, source, { ...wrong(), ...forged }), refused, JSON.stringify(forged));
    }
  }
  // Wrong ones keep coming all the time, the Bridge at work next to them notices nothing.
  for (let n = 0; n < 40; n += 1) {
    const [bad, good] = await Promise.all([ask(app, '/api/bridge/heartbeat', source, wrong()), beat(app, source, working.token)]);
    assert.equal(bad.status, 429);
    assert.equal(good, 200, 'heartbeat ' + String(n + 1));
  }
  // Nor does one that is paired now.
  assert.equal(await beat(app, source, (await pair(app)).token), 200);
  assert.equal((await ask(app, '/api/bridge/heartbeat', '203.0.113.31', wrong())).status, 401, 'another source');
});

void test('Bridge: 100 wrong tokens at once get no more than the 30 queries', async () => {
  const app = server();
  const start = queries;
  const answers = await Promise.all(Array.from({ length: 100 }, async () => app.request('/api/bridge/heartbeat',
    { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.40', ...wrong() } })));
  assert.equal(answers.filter((answer) => answer.status === 401).length, 30);
  assert.equal(answers.filter((answer) => answer.status === 429).length, 70);
  assert.equal(queries - start, 60, 'two for each token let in: is it a Bridge, is it one whose owner left');
});

void test('Bridge: right tokens never use up the count, also after a restart; a revoked one is a wrong one', async () => {
  const first = server();
  const bridges = [];
  for (let n = 0; n < 3; n += 1) bridges.push(await pair(first));
  const app = server(); // a new process: it has seen none of these tokens
  const source = '203.0.113.50';
  for (const { token } of bridges) {
    // Two at once with a token that is new to the server: both slots come back.
    assert.deepEqual(await Promise.all([beat(app, source, token), beat(app, source, token)]), [200, 200]);
    for (let n = 0; n < 12; n += 1) assert.equal(await beat(app, source, token), 200);
  }
  for (let n = 0; n < 29; n += 1) assert.equal((await ask(app, '/api/bridge/heartbeat', source, wrong())).status, 401, String(n + 1));
  const [revoked] = bridges;
  assert.ok(revoked);
  const gone = await app.request('/api/bridges/' + revoked.bridge.id, { method: 'DELETE', headers: { cookie: 'alice' } });
  assert.equal(gone.status, 200);
  assert.equal((await ask(app, '/api/bridge/heartbeat', source, bearer(revoked.token))).status, 401);
  assert.equal((await ask(app, '/api/bridge/heartbeat', source, bearer(revoked.token))).status, 401, 'the 30th slot');
  assert.deepEqual(await ask(app, '/api/bridge/heartbeat', source, bearer(revoked.token)), refused);
});

void test('the source is the address our proxy wrote last; an IPv6 source is its /64', () => {
  const of = (value?: string) => sourceOf(new Headers(value === undefined ? {} : { 'x-forwarded-for': value }));
  assert.equal(of('203.0.113.9'), '203.0.113.9');
  assert.equal(of('10.0.0.1, 198.51.100.4 , 203.0.113.9'), '203.0.113.9');
  assert.equal(of('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), of('2001:0DB8:1:2::9'));
  assert.equal(of('2001:db8::1'), of('2001:db8:0:0:5::'));
  assert.notEqual(of('2001:db8:1:2::1'), of('2001:db8:1:3::1'));
  assert.equal(of('fe80::1%eth0'), of('fe80::2'));
  assert.notEqual(of('::ffff:203.0.113.9'), of('::ffff:203.0.113.10'), 'IPv4 written as IPv6 stays one address each');
  for (const none of [undefined, '', 'unknown', '203.0.113.9, ', '203.0.113.9:4711', 'x'.repeat(5000)]) assert.equal(of(none), 'unknown');
});
