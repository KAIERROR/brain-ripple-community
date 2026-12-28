// Only our own pages act with a person's cookie. One check in front of the whole signed-in server:
//  1. An Origin decides alone; without one Sec-Fetch-Site does; a client that sends neither goes through.
//  2. It covers every changing route, before the database is asked. A read stays open, a counted read does not.
//  3. The Bridge and webhooks bring a token, not a cookie: not held back, and no way around the check with a cookie.
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { driveApiPaths, driveScope } from '@brain-ripple/contracts/drive';
import { createAuthenticated } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSystemTenant } from '../src/db.ts';
import { fixtureDriveClient } from '../src/drive.ts';
import { errorBody } from '../src/http.ts';
import { joinAsFixture } from './fixture-member.ts';
import { confirmedPair } from './pair-confirmed.ts';

const plain = openDb(process.env.DATABASE_URL ?? '');
const admin = openDb(process.env.DATABASE_ADMIN_TEST_URL ?? '');
let queries = 0;
const db = plain.withPlugin({
  transformQuery: ({ node }) => { queries += 1; return node; },
  transformResult: ({ result }) => Promise.resolve(result),
});

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const alice = 'usr_origin_alice_' + run;
const webOrigin = 'http://localhost:5187';
const config = {
  baseURL: 'http://localhost:4310', webOrigin, secret: randomUUID() + randomUUID(),
  google: { clientId: 'fixture.apps.googleusercontent.com', clientSecret: 'fixture-only' },
};
const { app } = createAuthenticated(db, config, audit, {
  authz: memoryAuthz(), notice: { gate: false }, driveClient: fixtureDriveClient([]), bridgeTokenPepper: 'origin-' + run,
});

let cookie = '';
before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    await tx.insertInto('user').values({ id: alice, name: alice, email: alice + '@example.test', emailVerified: true }).execute();
    await joinAsFixture(tx, tenantId, alice, 'core');
  });
  const token = randomBytes(24).toString('base64url');
  await sql`insert into "session" (id, token, "userId", "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
    values (${'ses_' + randomUUID()}, ${token}, ${alice}, now() + interval '1 hour', now(), now(), ${tenantId})`.execute(admin);
  cookie = 'better-auth.session_token='
    + encodeURIComponent(token + '.' + createHmac('sha256', config.secret).update(token).digest('base64'));
});
after(async () => { await plain.destroy(); await admin.destroy(); });

type Sent = Record<string, string>;
const desktop = 'tauri://localhost';
/** What a browser adds to a request started by a page that is not ours. */
const fromOthers: Sent[] = [
  { origin: 'https://outside.example', 'sec-fetch-site': 'cross-site' },
  { origin: 'https://outside.example' },
  { 'sec-fetch-site': 'cross-site' },
  { 'sec-fetch-site': 'same-site' },
];
async function ask(method: string, path: string, headers: Sent, body?: BodyInit) {
  const start = queries;
  const response = await app.request(config.baseURL + path, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  return { status: response.status, json: (text.startsWith('{') ? JSON.parse(text) : null) as unknown, queries: queries - start };
}
/** The refusal of the check: nothing was looked up, so nothing was changed. */
const refused = { status: 403, json: errorBody('FORBIDDEN'), queries: 0 };

const createFolder = (name: string, headers: Sent) => ask('POST', '/api/agent-folders',
  { cookie, 'content-type': 'application/json', ...headers }, JSON.stringify({ name }));
const hasFolder = async (name: string) => (await sql`select 1 from agent_folders where user_id = ${alice} and name = ${name}`
  .execute(admin)).rows.length === 1;
const someName = () => 'f-' + randomUUID().slice(0, 8);
async function goesThrough(headers: Sent) {
  const name = someName();
  const answer = await createFolder(name, headers);
  assert.equal(answer.status, 201, JSON.stringify([headers, answer.json]));
  assert.ok(await hasFolder(name));
}
async function isRefused(headers: Sent) {
  const name = someName();
  assert.deepEqual(await createFolder(name, headers), refused, JSON.stringify(headers));
  assert.equal(await hasFolder(name), false, JSON.stringify(headers));
}

// ---- 1. The rule ---------------------------------------------------------------------------

void test('a page of another origin changes nothing, whatever else the request says', async () => {
  for (const origin of ['https://outside.example', 'http://localhost:5188', 'https://localhost:5187', 'http://files.localhost:5187',
    webOrigin + '.outside.example', webOrigin + '/', webOrigin + ', https://outside.example']) {
    await isRefused({ origin });
    await isRefused({ origin, 'sec-fetch-site': 'same-origin' });
  }
});

void test('an opaque page, whose origin is the word null, changes nothing', async () => {
  await isRefused({ origin: 'null' });
  await isRefused({ origin: 'null', 'sec-fetch-site': 'same-origin' });
});

void test('no origin, and the browser says another site: refused', async () => {
  await isRefused({ 'sec-fetch-site': 'cross-site' });
});

void test('no origin, and the browser says a neighbouring subdomain: refused', async () => {
  await isRefused({ 'sec-fetch-site': 'same-site' });
});

void test('the web page itself goes on, with or without an origin', async () => {
  await goesThrough({ origin: webOrigin, 'sec-fetch-site': 'same-origin' });
  await goesThrough({ origin: webOrigin });
  await goesThrough({ 'sec-fetch-site': 'same-origin' });
  await goesThrough({ 'sec-fetch-site': 'none' });
});

void test('the desktop app goes on, though its window is another site to the server', async () => {
  for (const origin of [desktop, 'http://tauri.localhost', 'https://tauri.localhost']) {
    await goesThrough({ origin, 'sec-fetch-site': 'cross-site' });
  }
});

void test('a client that sends neither header is no browser and goes on', async () => {
  await goesThrough({});
});

// ---- 2. Where it applies ---------------------------------------------------------------------

const changing = [...new Set(app.routes.filter(({ method, path }) => !['ALL', 'GET'].includes(method) && path.startsWith('/api/'))
  .map(({ method, path }) => method + ' ' + path))].sort().map((route) => {
  const [method = '', path = ''] = route.split(' ');
  return { route, method, path: path.replace('/api/auth/*', '/api/auth/sign-out').replace(/:\w+/g, 'zzz') };
});

void test('every changing route refuses other pages before the database is asked', async () => {
  assert.ok(changing.length > 150, 'the route list was read: ' + String(changing.length));
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.ok(changing.some((item) => item.method === method), method);
  const open: string[] = [];
  for (const { route, method, path } of changing) {
    for (const headers of fromOthers) {
      const answer = await ask(method, path, { cookie, 'content-type': 'application/json', ...headers },
        method === 'DELETE' ? undefined : '{}');
      if (answer.status !== 403 || answer.queries !== 0) open.push(route + ' ' + JSON.stringify([headers, answer.status, answer.queries]));
    }
  }
  assert.deepEqual(open, []);
});

void test('a form or a request without a body is no way around it', async () => {
  const form = new FormData();
  form.append('file', new File(['FAKE'], 'note.txt', { type: 'text/plain' }));
  const [upload, leave] = ['/api/channels/chn_none/files', '/api/invitations/inv_none/accept'];
  for (const headers of fromOthers) {
    assert.deepEqual(await ask('POST', upload, { cookie, ...headers }, form), refused, 'upload');
    assert.deepEqual(await ask('POST', upload, { cookie, 'content-type': 'text/plain', ...headers }, '{}'), refused, 'plain text');
    assert.deepEqual(await ask('POST', leave, { cookie, ...headers }), refused, 'no body');
  }
  // Control: from our page both get to the route, which does not know these ids.
  assert.equal((await ask('POST', upload, { cookie, origin: webOrigin }, form)).status, 404);
  assert.equal((await ask('POST', leave, { cookie, origin: webOrigin })).status, 404);
});

void test('connecting and ending Google Drive follow the same check, also when no origin was sent', async () => {
  await sql`insert into "account" (id, "accountId", "providerId", "userId", "accessToken", scope, "createdAt", "updatedAt")
    values (${'acc_' + randomUUID()}, ${'google-' + alice}, 'google', ${alice}, 'FAKE',
      ${'openid,email,profile,' + driveScope}, now(), now())`.execute(admin);
  const connected = async () => (await sql<{ scope: string }>`select scope from "account" where "userId" = ${alice}`.execute(admin))
    .rows[0]?.scope.includes(driveScope);
  const json = { cookie, 'content-type': 'application/json' };
  for (const headers of fromOthers) {
    assert.deepEqual(await ask('POST', driveApiPaths.link, { ...json, ...headers }, '{}'), refused, 'connect');
    assert.deepEqual(await ask('DELETE', driveApiPaths.link, { cookie, ...headers }), refused, 'end');
  }
  assert.equal(await connected(), true, 'the connection is still there');
  const start = await ask('POST', driveApiPaths.link, { ...json, origin: webOrigin }, '{}');
  assert.equal(start.status, 200, JSON.stringify(start.json));
  // The stored token is not a real one, so Google confirms nothing: 200 with that answer, not 204.
  const end = await ask('DELETE', driveApiPaths.link, { cookie, origin: webOrigin });
  assert.deepEqual([end.status, end.json], [200, { google_confirmed: false }]);
  assert.equal(await connected(), false, 'control: our page ends it');
});

void test('ordinary reads stay open: a link from another site still opens', async () => {
  for (const headers of fromOthers) assert.equal((await ask('GET', '/api/agent-folders', { cookie, ...headers })).status, 200);
  // Google sends the browser back to us, which is a request from another site. Without a sign-in it ends in an error page, not here.
  const back = await ask('GET', '/api/auth/callback/google?code=none&state=none', { 'sec-fetch-site': 'cross-site' });
  assert.notEqual(back.status, 403);
});

/** One counted read: other pages do not get to it, by GET or by HEAD; our pages and a client that is no browser do. */
async function countedRead(route: string, status: number) {
  assert.ok(app.routes.some((item) => item.method === 'GET' && item.path === route), route + ' is a route of the server');
  const path = route.replace(/:\w+/g, 'zzz') + (route.includes('/search') ? '?q=zzz' : '');
  for (const headers of fromOthers) {
    assert.deepEqual(await ask('GET', path, { cookie, ...headers }), refused, JSON.stringify(headers));
    // An answer to HEAD has no body.
    assert.deepEqual(await ask('HEAD', path, { cookie, ...headers }), { ...refused, json: null }, 'HEAD ' + JSON.stringify(headers));
  }
  const ours: Sent[] = [{ origin: webOrigin }, { 'sec-fetch-site': 'same-origin' }, { origin: desktop, 'sec-fetch-site': 'cross-site' }, {}];
  for (const headers of ours) {
    const answer = await ask('GET', path, { cookie, ...headers });
    assert.equal(answer.status, status, JSON.stringify([headers, answer.json]));
    assert.ok(answer.queries > 0, 'control: the route was asked');
  }
}

void test('opening a document follows the check', () => countedRead('/api/kb/docs/:id', 404));
void test('opening an older version of a document follows the check', () => countedRead('/api/kb/docs/:id/revisions/:rev', 404));
void test('a file of a direct message follows the check', () => countedRead('/api/dms/:id/files/:fileId', 404));
void test('a file of a channel follows the check', () => countedRead('/api/channels/:id/files/:fileId', 404));
void test('a file sent to an agent follows the check', () => countedRead('/api/attachments/:id', 404));
void test('searching messages follows the check', () => countedRead('/api/search/messages', 200));
void test('the list of left workspaces follows the check', () => countedRead('/api/departed', 200));
void test('searching for something to link follows the check', () => countedRead('/api/refs/search', 200));
void test('the list of tables follows the check', () => countedRead('/api/tables', 200));
void test('opening a table follows the check', () => countedRead('/api/tables/:id', 404));
void test('the memories of an agent follow the check', () => countedRead('/api/agents/:agentId/memories', 404));
void test('looking at a folder preview again follows the check', () => countedRead('/api/kb/sources/:id/import-previews/:previewId', 404));

void test('the reads next to a counted read stay open', async () => {
  for (const path of ['/api/kb/tree', '/api/kb/docs/zzz/revisions', '/api/channels/zzz/messages', '/api/attachment-retention',
    '/api/agents', '/api/agents/zzz', '/api/kb/sources/zzz/runs']) {
    // The last one answers this person with a 403 of its own, after a look into the database.
    const ours = await ask('GET', path, { cookie, origin: webOrigin });
    for (const headers of fromOthers) {
      const answer = await ask('GET', path, { cookie, ...headers });
      assert.equal(answer.status, ours.status, path + ' ' + JSON.stringify(headers));
      assert.ok(answer.queries > 0, path + ' ' + JSON.stringify(headers));
    }
  }
});

// ---- 3. Routes with their own token ------------------------------------------------------------

const heartbeat = JSON.stringify({ accounts: [{ engine: 'claude', account: 'company', models: ['sonnet'] }], running_task_ids: [] });

void test('the Bridge is not held back, and a cookie on its route brings the check back', async () => {
  const paired = await ask('POST', '/api/bridges', { cookie, origin: webOrigin, 'content-type': 'application/json' },
    JSON.stringify(await confirmedPair((path, body) => ask('POST', '/api' + path,
      { cookie, origin: webOrigin, 'content-type': 'application/json' }, JSON.stringify(body)), { device_name: 'Origin Mac' })));
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const bearer = { authorization: 'Bearer ' + bridgePairResult.parse(paired.json).token, 'content-type': 'application/json' };
  for (const headers of [{}, ...fromOthers]) {
    const answer = await ask('POST', '/api/bridge/heartbeat', { ...bearer, ...headers }, heartbeat);
    assert.equal(answer.status, 200, JSON.stringify([headers, answer.json]));
  }
  for (const headers of fromOthers) {
    assert.deepEqual(await ask('POST', '/api/bridge/heartbeat', { ...bearer, cookie, ...headers }, heartbeat), refused);
  }
  // The pairing signs in with the cookie: its path only looks like a Bridge route.
  for (const headers of fromOthers) {
    assert.deepEqual(await ask('POST', '/api/bridges', { cookie, 'content-type': 'application/json', ...headers },
      JSON.stringify({ device_name: 'Other Mac' })), refused);
  }
});

void test('a webhook call is not held back, and a cookie on its route brings the check back', async () => {
  const path = '/api/hooks/schedules/sch_' + randomUUID();
  const bearer = { authorization: 'Bearer whk_' + randomBytes(32).toString('base64url'), 'content-type': 'application/json' };
  for (const headers of [{}, ...fromOthers]) {
    // The database is asked for the token: the call got as far as the route's own check.
    const answer = await ask('POST', path, { ...bearer, ...headers }, '{}');
    assert.equal(answer.status, 401, JSON.stringify(headers));
    assert.ok(answer.queries > 0);
  }
  for (const headers of fromOthers) assert.deepEqual(await ask('POST', path, { ...bearer, cookie, ...headers }, '{}'), refused);
});
