import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, mock, test } from 'node:test';
import { sql } from 'kysely';
import { z } from 'zod';
import { audit } from '@brain-ripple/audit';
import { chatApiError, dmMessagePage, dmRecord } from '@brain-ripple/contracts/chat';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import { invitationList } from '@brain-ripple/contracts/members';
import { createAuthenticatedApp } from '../src/auth.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz } from '../src/authz.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { TestAuthzSync } from './fga-test.ts';
import { openDb } from '../src/db.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to read audit rows');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const baseURL = 'http://localhost:4310';
const webOrigin = 'http://localhost:5187';
const clientId = 'fixture.apps.googleusercontent.com';
const run = randomUUID();
const email = (label: string) => 's6p08-' + label + '-' + run + '@example.test';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-google', alg: 'RS256', use: 'sig' };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
function idToken(address: string, nonce: string | null) {
  const iat = Math.floor(Date.now() / 1000);
  const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({
    sub: address, email: address, email_verified: true, iss: 'https://accounts.google.com', aud: clientId,
    name: 'Fixture user', iat, exp: iat + 300, nonce,
  });
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}
const cookie = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');

const fgaUrl = process.env.OPENFGA_TEST_URL;
const fgaOrigin = fgaUrl && new URL(fgaUrl).origin;
const service = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz();
const authzSync = new TestAuthzSync(db, service);
const config = { baseURL, webOrigin, secret: randomUUID() + randomUUID(), google: { clientId, clientSecret: 'fixture-only' } };
const seeded = ['core', 'inner', 'outer'] as const;
const preaccepted = { preaccepted: new Set([...seeded, 'guest'].map(email)) };
const seed = createAuthenticatedApp(db, { ...config, allowedEmails: new Set(seeded.map(email)),
  initialTier: (address) => seeded.find((tier) => email(tier) === address) ?? 'outer' }, audit, { authzSync, notice: preaccepted });
const app = createAuthenticatedApp(db, config, audit, { authzSync, notice: preaccepted });

const codes = new Map<string, string>();
const localFetch = globalThis.fetch;
mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
  const href = input instanceof Request ? input.url : String(input);
  if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Promise.resolve(Response.json({ keys: [jwk] }));
  if (href === 'https://oauth2.googleapis.com/token') {
    const body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '';
    const token = codes.get(new URLSearchParams(body).get('code') ?? '');
    return Promise.resolve(token ? Response.json({ id_token: token, access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 })
      : Response.json({ error: 'invalid_grant' }, { status: 400 }));
  }
  if (fgaOrigin && new URL(href).origin === fgaOrigin) return localFetch(input, init);
  throw new Error('Unexpected external request');
});

/** Signs in with the mocked Google; '' when the sign-in is refused. */
async function login(address: string, first = false) {
  const target = first ? seed : app;
  const start = await target.request(baseURL + '/api/auth/sign-in/social', {
    method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google', callbackURL: webOrigin }),
  });
  const authorization = new URL(z.object({ url: z.string() }).parse(await start.json()).url);
  const code = randomUUID();
  codes.set(code, idToken(address, authorization.searchParams.get('nonce')));
  const query = new URLSearchParams({ code, state: authorization.searchParams.get('state') ?? '' });
  const response = await target.request(baseURL + '/api/auth/callback/google?' + query.toString(), { headers: { cookie: cookie(start) } });
  return response.headers.getSetCookie().some((header) => /session_token=[^;]/.test(header)) ? cookie(response) : '';
}

async function call(session: string, path: string, method = 'GET', body?: object) {
  const response = await app.request(baseURL + '/api' + path, {
    method, headers: { origin: webOrigin, cookie: session, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, json: (text ? JSON.parse(text) : null) as unknown };
}

const sessions = { core: '', inner: '', outer: '', guest: '' };
before(async () => {
  // The sign-in tenant, as db:seed makes it, so this file also runs on a database that was only migrated.
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Bell Tech') on conflict do nothing`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'Bell Tech', 'bell-tech', now()) on conflict do nothing`.execute(tx);
    await sql`insert into spaces (id, tenant_id, created_by, name, description, status)
      values ('spc_default', ${tenantId}, 'usr_system', 'Bell Tech', '', 'active') on conflict do nothing`.execute(tx);
  });
  for (const tier of seeded) {
    sessions[tier] = await login(email(tier), true);
    assert.ok(sessions[tier], tier);
  }
});
after(async () => {
  mock.restoreAll();
  await db.destroy();
  await admin.destroy();
});

async function invite(who: keyof typeof sessions, address: string, extra: object = {}) {
  const created = await call(sessions[who], '/invitations', 'POST', { email: address, ...extra });
  assert.equal(created.status, 201, created.text);
  return z.object({ id: z.string() }).parse(created.json).id;
}

/** The invitations of this run that `who` is shown. */
async function shown(who: keyof typeof sessions) {
  const listed = await call(sessions[who], '/invitations');
  assert.equal(listed.status, 200, listed.text);
  const items = invitationList.parse(listed.json).items;
  return { all: items.length, mine: items.filter((item) => item.email.includes(run)).map((item) => item.email.split('-')[1]).sort() };
}

void test('(236) 邀請清單：核心圈看全部、內圈只看自己發的、外圈和更外圈拿到空清單', async () => {
  const room = await call(sessions.core, '/channels', 'POST', { name: 's6p08-' + run, visibility: 'public', data_level: 'public' });
  assert.equal(room.status, 201, room.text);
  const roomId = z.object({ id: z.string() }).parse(room.json).id;
  const guestInvite = await invite('core', email('guest'), { tier: 'guest', channel_ids: [roomId] });
  sessions.guest = await login(email('guest'));
  assert.ok(sessions.guest);
  assert.equal((await call(sessions.guest, '/invitations/' + guestInvite + '/accept', 'POST')).status, 200);
  await invite('core', email('fromcore'));
  await invite('inner', email('frominner'));
  assert.deepEqual((await shown('core')).mine, ['fromcore', 'frominner']);
  assert.deepEqual((await shown('inner')).mine, ['frominner']);
  assert.equal((await shown('inner')).all, 1);
  assert.equal((await shown('outer')).all, 0);
  assert.equal((await shown('guest')).all, 0);
});

void test(' 邀請人現在發不出的邀請，清單顯示失效，不當待接受', async () => {
  const innerId = (await sql<{ id: string }>`select id from "user" where email = ${email('inner')}`.execute(admin)).rows[0].id;
  const setInnerTier = (tier: string) => sql`update member_tiers set tier = ${tier}
    where tenant_id = ${tenantId} and user_id = ${innerId}`.execute(admin);
  const statusFor = async (who: keyof typeof sessions, id: string) => {
    const listed = await call(sessions[who], '/invitations');
    assert.equal(listed.status, 200, listed.text);
    return invitationList.parse(listed.json).items.find((item) => item.id === id)?.status;
  };
  const lost = await invite('inner', email('lostright'));
  const fine = await invite('core', email('stillfine'));
  assert.deepEqual([await statusFor('core', lost), await statusFor('inner', lost)], ['pending', 'pending']);
  const intoCore = 'inv_' + randomUUID();
  try {
    await setInnerTier('outer');
    // 像 116 之前就降級的人：觸發器沒取消到，列還是 pending。
    await sql`update "invitation" set status = 'pending' where id = ${lost}`.execute(admin);
    assert.deepEqual([await statusFor('core', lost), await statusFor('core', fine)], ['expired', 'pending']);
    // 還是 core、但不是管理員：他發的 core 邀請也不能再接受；他發的外圈邀請照樣有效。
    await setInnerTier('core');
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${intoCore}, ${tenantId}, ${email('intocore')}, 'member', 'pending', now() + interval '7 days', ${innerId}, 'core')`
      .execute(admin);
    assert.deepEqual([await statusFor('core', intoCore), await statusFor('core', lost)], ['expired', 'pending']);
  } finally {
    await setInnerTier('inner');
    await sql`update "invitation" set status = 'canceled' where id in (${lost}, ${fine}, ${intoCore}) and status = 'pending'`
      .execute(admin);
  }
});

void test('(238) 內圈只能取消自己發的邀請；不是待接受的回 409；取消寫稽核', async () => {
  const theirs = await invite('core', email('kept'));
  const own = await invite('inner', email('dropped'));
  assert.equal((await call(sessions.inner, '/invitations/' + theirs, 'DELETE')).status, 403);
  assert.equal((await call(sessions.outer, '/invitations/' + own, 'DELETE')).status, 403);
  assert.ok((await shown('core')).mine.includes('kept'), 'the refused cancel changed nothing');
  assert.equal((await call(sessions.inner, '/invitations/' + own, 'DELETE')).status, 204);
  assert.equal((await call(sessions.inner, '/invitations/' + own, 'DELETE')).status, 409);
  assert.equal((await call(sessions.core, '/invitations/' + own, 'DELETE')).status, 409);
  const rows = (await sql<{ n: number }>`select count(*)::int as n from audit_records
    where tenant_id = ${tenantId} and action = 'invitation.canceled' and object_id = ${own}`.execute(admin)).rows;
  assert.equal(rows[0]?.n, 1);
});

void test('an invitation waits while the inviter\'s Computer Use may run; taking one back does not', async () => {
  const earlier = await invite('inner', email('cubefore'));
  const inner = (await sql<{ id: string }>`select id from "user" where email = ${email('inner')}`.execute(admin)).rows[0].id;
  const work = await mayRunComputerUse(admin, tenantId, inner);
  try {
    const refused = await call(sessions.inner, '/invitations', 'POST', { email: email('cuwaits') });
    assert.equal(refused.status, 400, refused.text);
    assert.ok(refused.text.includes(computerUseRunningText), refused.text);
    assert.equal((await sql`select 1 from "invitation" where email = ${email('cuwaits')}`.execute(admin)).rows.length, 0);
    assert.equal((await call(sessions.inner, '/invitations/' + earlier, 'DELETE')).status, 204);
    await invite('core', email('cuother')); // someone else's own computer is not in use
  } finally {
    await work.stop();
  }
  await invite('inner', email('cuwaits'));
});

void test('(邀請) 沒指定圈是外圈、預設 7 天；自訂期限要在未來且最多 30 天', async () => {
  const day = 86_400_000;
  const view = z.object({ tier: z.string(), expires_at: z.string(), created_at: z.string() });
  const send = (label: string, extra: object = {}) => call(sessions.core, '/invitations', 'POST', { email: email(label), ...extra });
  const plain = await send('plaindefault');
  assert.equal(plain.status, 201, plain.text);
  const made = view.parse(plain.json);
  assert.equal(made.tier, 'outer');
  const lifetime = Date.parse(made.expires_at) - Date.parse(made.created_at);
  assert.ok(Math.abs(lifetime - 7 * day) < 60_000, String(lifetime));
  assert.equal((await send('past', { expires_at: new Date(Date.now() - 60_000).toISOString() })).status, 400);
  assert.equal((await send('toolong', { expires_at: new Date(Date.now() + 30 * day + 3_600_000).toISOString() })).status, 400);
  const until = new Date(Date.now() + 29 * day).toISOString();
  const custom = await send('inrange', { expires_at: until });
  assert.equal(custom.status, 201, custom.text);
  assert.equal(view.parse(custom.json).expires_at, until);
});

void test('(接受) 接受寫稽核；已經是成員回 409；被隱藏的圈不能邀請也不能接受', async () => {
  const room = await call(sessions.core, '/channels', 'POST', { name: 's6p72-' + run, visibility: 'public', data_level: 'public' });
  assert.equal(room.status, 201, room.text);
  const guestOf = { tier: 'guest', channel_ids: [z.object({ id: z.string() }).parse(room.json).id] };
  const accepted = await invite('core', email('newguest'), guestOf);
  const newcomer = await login(email('newguest'));
  assert.equal((await call(newcomer, '/invitations/' + accepted + '/accept', 'POST')).status, 200);
  const rows = (await sql<{ n: number }>`select count(*)::int as n from audit_records
    where tenant_id = ${tenantId} and action = 'invitation.accepted' and object_id = ${accepted}`.execute(admin)).rows;
  assert.equal(rows[0]?.n, 1);

  // A second pending invitation for someone who already belongs (the API will not make one).
  const again = 'inv_' + randomUUID();
  await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId")
    select ${again}, "organizationId", email, role, 'pending', now() + interval '1 day', "inviterId"
    from "invitation" where id = ${accepted}`.execute(admin);
  assert.equal((await call(newcomer, '/invitations/' + again + '/accept', 'POST')).status, 409);

  const waiting = await invite('core', email('hiddenguest'), guestOf);
  const invitee = await login(email('hiddenguest'));
  assert.ok(invitee);
  const before = (await sql<{ hidden_tiers: string[] }>`select hidden_tiers from tenant_settings
    where tenant_id = ${tenantId}`.execute(admin)).rows.at(0)?.hidden_tiers;
  // Hidden by hand: the setting itself refuses while the tier still has members.
  await sql`insert into tenant_settings as s (tenant_id, hidden_tiers) values (${tenantId}, array['guest'])
    on conflict (tenant_id) do update set hidden_tiers = excluded.hidden_tiers`.execute(admin);
  try {
    assert.equal((await call(sessions.core, '/invitations', 'POST', { email: email('latecomer'), ...guestOf })).status, 409);
    assert.equal((await call(invitee, '/invitations/' + waiting + '/accept', 'POST')).status, 409);
  } finally {
    await sql`update tenant_settings set hidden_tiers = ${before ?? []}::text[] where tenant_id = ${tenantId}`.execute(admin);
  }
  assert.equal((await call(invitee, '/invitations/' + waiting + '/accept', 'POST')).status, 200, 'control: shown again');
});

void test(' 邀請帶的頻道等級高過受邀職等：建邀請整筆 400；接受時被調高的頻道略過、只記數量', async () => {
  const channel = async (label: string, level: string) => {
    const made = await call(sessions.core, '/channels', 'POST', { name: 's6p162-' + label + '-' + run, visibility: 'public', data_level: level });
    assert.equal(made.status, 201, made.text);
    return z.object({ id: z.string() }).parse(made.json).id;
  };
  const open = await channel('open', 'public');
  const inside = await channel('inside', 'internal');
  // Made: an internal channel is above a guest's ceiling (public), so the whole invitation is refused, naming it by a
  // fixed code and an id list (the screen reads these, never the message text).
  const refused = await call(sessions.core, '/invitations', 'POST', { email: email('s162refused'), tier: 'guest', channel_ids: [open, inside] });
  assert.equal(refused.status, 400, refused.text);
  const body = chatApiError.parse(refused.json);
  assert.equal(body.error.code, 'INVITATION_CHANNEL_LEVEL');
  assert.deepEqual(body.error.channel_ids, [inside]);
  assert.equal(body.error.retryable, false);
  assert.equal((await sql`select 1 from "invitation" where email = ${email('s162refused')}`.execute(admin)).rows.length, 0);
  // Any other 400 keeps the plain envelope, without channel_ids.
  const plain = await call(sessions.core, '/invitations', 'POST', { email: email('s162plain'), tier: 'guest', channel_ids: [] });
  assert.equal(plain.status, 400, plain.text);
  assert.equal(chatApiError.parse(plain.json).error.code, 'BAD_REQUEST');
  assert.ok(!('channel_ids' in chatApiError.parse(plain.json).error), plain.text);
  // Within the ceiling it is made; an outer invitation may bring the internal channel.
  const later = await call(sessions.core, '/channels', 'POST', { name: 's6p162-later-' + run, visibility: 'public', data_level: 'public' });
  const raised = z.object({ id: z.string() }).parse(later.json).id;
  const alsoOpen = await channel('also-open', 'public');
  const id = await invite('core', email('s162guest'), { tier: 'guest', channel_ids: [open, alsoOpen, raised] });
  await invite('core', email('s162outer'), { tier: 'outer', channel_ids: [inside] });
  await sql`update channels set data_level = 'internal' where tenant_id = ${tenantId} and id = ${raised}`.execute(admin);
  const newcomer = await login(email('s162guest'));
  assert.equal((await call(newcomer, '/invitations/' + id + '/accept', 'POST')).status, 200);
  const user = z.object({ user_id: z.string() }).parse((await call(newcomer, '/me')).json).user_id;
  const joined = (await sql<{ channel_id: string }>`select channel_id from channel_members
    where tenant_id = ${tenantId} and user_id = ${user} order by channel_id`.execute(admin)).rows.map((row) => row.channel_id);
  assert.deepEqual([...joined].sort(), [open, alsoOpen].sort());
  const metadata = (await sql<{ metadata: unknown }>`select metadata from audit_records
    where tenant_id = ${tenantId} and action = 'invitation.accepted' and object_id = ${id}`.execute(admin)).rows.map((row) => row.metadata);
  assert.deepEqual(metadata, [{ tier: 'guest', channel_count: 2, skipped_channel_count: 1 }]);
});

void test('(私訊 134) 被移出公司的人，原登入和寬限期重新登入都讀不到私訊', async () => {
  const me = z.object({ user_id: z.string() }).parse((await call(sessions.outer, '/me')).json).user_id;
  const opened = await call(sessions.core, '/dms', 'POST', { user_id: me });
  assert.ok(opened.status === 200 || opened.status === 201, opened.text);
  const dm = dmRecord.parse(opened.json).id;
  const said = await call(sessions.core, '/dms/' + dm + '/messages', 'POST', { body: '假資料：只給對方看' });
  assert.equal(said.status, 201, said.text);
  const before = await call(sessions.outer, '/dms/' + dm + '/messages');
  assert.equal(before.status, 200, 'control');
  assert.equal(dmMessagePage.parse(before.json).items.length, 1);
  assert.equal((await call(sessions.core, '/members/' + me, 'DELETE')).status, 204);
  const departedSession = await login(email('outer'));
  assert.ok(departedSession, 'the grace period lets a departed member sign in for export');
  for (const session of [sessions.outer, departedSession]) {
    for (const path of ['/dms', '/dms/' + dm + '/messages']) {
      const refused = await call(session, path);
      assert.equal(refused.status, 401, path);
      assert.ok(!refused.text.includes('只給對方看'));
    }
    assert.equal((await call(session, '/dms/' + dm + '/messages', 'POST', { body: '還在嗎' })).status, 401);
  }
});

/** OpenFGA as it is, except that a permission question is taken and never answered. */
async function silentChecks(target: string) {
  const server = createServer((incoming, outgoing) => {
    if (/\/(batch-)?check$/.test(incoming.url ?? '')) return;
    const forward = request(new URL(incoming.url ?? '/', target), { method: incoming.method, headers: incoming.headers }, (answer) => {
      outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(outgoing);
    });
    forward.on('error', () => outgoing.destroy());
    incoming.pipe(forward);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, close: async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  } };
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

const pendingSync = async () => (await sql<{ n: number }>`select count(*)::int as n from authz_sync
  where tenant_id = ${tenantId} and version <> synced_version`.execute(admin)).rows[0]?.n;

// Last in this file: the second server resynchronises the sign-in tenant while it starts.
void test('(294) the real server refuses with 503 within 2.5 seconds when OpenFGA never answers the question',
  { skip: !fgaUrl && 'needs OpenFGA (OPENFGA_TEST_URL)' }, async () => {
    assert.ok(fgaUrl);
    const openFga = await silentChecks(fgaUrl);
    const port = await freePort();
    const child = spawn(process.execPath, ['--experimental-strip-types', 'src/server.ts'], {
      cwd: new URL('..', import.meta.url), stdio: 'ignore',
      env: { ...process.env, DATABASE_URL: url, BETTER_AUTH_SECRET: config.secret, BETTER_AUTH_URL: baseURL,
        WEB_PORT: '5187', API_PORT: String(port), SCHEDULER: 'off',
        OPENFGA_API_URL: 'http://127.0.0.1:' + String(openFga.port), OPENFGA_API_TOKEN: process.env.OPENFGA_TEST_TOKEN },
    });
    const ask = async () => {
      const started = Date.now();
      const response = await localFetch('http://127.0.0.1:' + String(port) + '/api/invitations',
        { headers: { cookie: sessions.core, origin: webOrigin }, signal: AbortSignal.timeout(15_000) });
      return { status: response.status, text: await response.text(), waited: Date.now() - started };
    };
    try {
      // Until the server is up and its start-up synchronisation is done, it refuses at once without asking.
      const end = Date.now() + 40_000;
      let answer: Awaited<ReturnType<typeof ask>> | undefined;
      while (!answer || answer.waited < 1000) {
        assert.ok(Date.now() < end && child.exitCode === null, 'the server never asked OpenFGA: ' + JSON.stringify(answer));
        await new Promise((resolve) => { setTimeout(resolve, 300); });
        answer = await ask().catch(() => undefined);
        if (answer) assert.equal(answer.status, 503, answer.text);
      }
      assert.ok(!answer.text.includes('example.test'), 'no invitation is shown');
      assert.ok(answer.waited >= 1500 && answer.waited < 3500, 'waited ' + String(answer.waited) + ' ms');
      console.log('[s6p-08] the real server gave up after ' + String(answer.waited) + ' ms');
      while (await pendingSync() !== 0) {
        assert.ok(Date.now() < end, 'the sign-in tenant was left unsynchronised');
        await new Promise((resolve) => { setTimeout(resolve, 200); });
      }
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      await openFga.close();
    }
  });

void test(' 部門頻道不能寫進邀請；寫進去的邀請接受時資料庫也擋', async () => {
  const made = await call(sessions.core, '/org-units', 'POST', { kind: 'department', name: 's5b101-' + run.slice(0, 8),
    description: '', due_on: null, data_level: 'internal', member_ids: [], agent_ids: [] });
  assert.equal(made.status, 201, made.text);
  const unitChannel = z.object({ channel_id: z.string() }).parse(made.json).channel_id;
  const room = await call(sessions.core, '/channels', 'POST', { name: 's5b101-room-' + run.slice(0, 8), visibility: 'public' });
  assert.equal(room.status, 201, room.text);
  const roomId = z.object({ id: z.string() }).parse(room.json).id;
  for (const extra of [{ tier: 'guest', channel_ids: [unitChannel] }, { tier: 'outer', channel_ids: [roomId, unitChannel] }]) {
    const refused = await call(sessions.core, '/invitations', 'POST', { email: email('unitrefused'), ...extra });
    assert.equal(refused.status, 409, refused.text);
    assert.equal(z.object({ error: z.object({ code: z.string() }) }).parse(refused.json).error.code, 'UNIT_CHANNEL');
  }
  const invitation = await invite('core', email('unitguest'), { tier: 'outer', channel_ids: [roomId] });
  await sql`update "invitation" set "channelIds" = ${unitChannel} where id = ${invitation}`.execute(admin);
  const newcomer = await login(email('unitguest'));
  assert.notEqual((await call(newcomer, '/invitations/' + invitation + '/accept', 'POST')).status, 200);
  const rows = (await sql<{ n: number }>`select count(*)::int as n from channel_members m join "user" u on u.id = m.user_id
    where m.tenant_id = ${tenantId} and m.channel_id = ${unitChannel} and u.email = ${email('unitguest')}`.execute(admin)).rows;
  assert.equal(rows[0]?.n, 0);
});

void test('an invitation keeps the address in small letters: the same person in other letters is not invited twice and accepts it', async () => {
  const lower = email('mixedcase');
  const created = await call(sessions.core, '/invitations', 'POST', { email: lower.toUpperCase() });
  assert.equal(created.status, 201, created.text);
  const { id, email: stored } = z.object({ id: z.string(), email: z.string() }).parse(created.json);
  assert.equal(stored, lower);
  assert.notEqual((await call(sessions.core, '/invitations', 'POST', { email: lower })).status, 201);
  const pending = (await sql<{ email: string }>`select email from "invitation"
    where "organizationId" = ${tenantId} and lower(email) = ${lower} and status = 'pending'`.execute(admin)).rows;
  assert.deepEqual(pending.map((row) => row.email), [lower]);
  const invitee = await login(lower);
  assert.ok(invitee);
  assert.equal((await call(invitee, '/invitations/' + id + '/accept', 'POST')).status, 200);
});
