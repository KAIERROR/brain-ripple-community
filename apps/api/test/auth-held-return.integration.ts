import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { after, before, mock, test } from 'node:test';
import { sql } from 'kysely';
import { z } from 'zod';
import { audit } from '@brain-ripple/audit';
import { createAuthenticatedApp } from '../src/auth.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

// Coming back through the real sign-in and the accept route: what the new tier does not read is held, and recorded.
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
const email = (label: string) => 'kbheldreturn-' + label + '-' + run + '@example.test';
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
const service = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz();
const authzSync = new TestAuthzSync(db, service);
const config = { baseURL, webOrigin, secret: randomUUID() + randomUUID(), google: { clientId, clientSecret: 'fixture-only' } };
const preaccepted = { preaccepted: new Set(['core', 'comesback'].map(email)) };
const seed = createAuthenticatedApp(db, { ...config, allowedEmails: new Set([email('core')]), initialTier: () => 'core' }, audit,
  { authzSync, notice: preaccepted });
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

let core = '';
before(async () => {
  // The sign-in tenant, as db:seed makes it, so this file also runs on a database that was only migrated.
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Bell Tech') on conflict do nothing`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'Bell Tech', 'bell-tech', now()) on conflict do nothing`.execute(tx);
    await sql`insert into spaces (id, tenant_id, created_by, name, description, status)
      values ('spc_default', ${tenantId}, 'usr_system', 'Bell Tech', '', 'active') on conflict do nothing`.execute(tx);
  });
  core = await login(email('core'), true);
  assert.ok(core);
});
after(async () => {
  mock.restoreAll();
  await db.destroy();
  await admin.destroy();
});

void test('who comes back by an invitation into a lower tier: what that tier does not read is held and recorded as their doing', async () => {
  const join = async (tier: 'inner' | 'outer') => {
    const created = await call(core, '/invitations', 'POST', { email: email('comesback'), tier });
    assert.equal(created.status, 201, created.text);
    const { id } = z.object({ id: z.string() }).parse(created.json);
    const session = await login(email('comesback'));
    const accepted = await call(session, '/invitations/' + id + '/accept', 'POST');
    assert.equal(accepted.status, 200, accepted.text);
    return z.object({ user_id: z.string() }).parse((await call(session, '/me')).json).user_id;
  };
  const admitting = z.object({ user_id: z.string() }).parse((await call(core, '/me')).json).user_id;
  const user = await join('inner');
  const hex = () => randomUUID().replaceAll('-', '').slice(0, 24);
  const [sourceId, spaceId, folder] = ['kbs_' + hex(), 'ksp_' + hex(), 'personal-' + run];
  const [above, fits] = ['kbd_' + hex(), 'kbd_' + hex()];
  try {
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${sourceId}, ${tenantId}, 'FAKE', ${'example/' + run}, 'main', ${admitting}, 60, ${admitting})`.execute(admin);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
      values (${spaceId}, ${tenantId}, ${sourceId}, ${folder}, 'personal', ${user}, true)`.execute(admin);
    await openSpaces(admin, tenantId, [spaceId]);
    for (const [id, level] of [[above, 'confidential'], [fits, 'internal']]) {
      await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
        values (${id}, ${tenantId}, ${sourceId}, ${spaceId}, ${folder + '/' + id + '.md'}, 'FAKE', 'FAKE', ${level}, ${level},
          ${'a'.repeat(40)})`.execute(admin);
    }
    const marks = async () => (await sql<{ id: string; held: boolean }>`select id, held from kb_docs
      where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(admin)).rows;
    assert.ok((await marks()).every((row) => !row.held), 'control: the inner tier reads both');
    assert.equal((await call(core, '/members/' + user, 'DELETE')).status, 204);
    assert.equal(await join('outer'), user);
    assert.deepEqual((await marks()).filter((row) => row.held).map((row) => row.id), [above]);
    const recorded = (await sql<{ actor_id: string | null; object_id: string; metadata: unknown }>`select actor_id, object_id, metadata
      from audit_records where tenant_id = ${tenantId} and action = 'kb.doc_held' and object_id in (${above}, ${fits})
      order by seq`.execute(admin)).rows;
    assert.deepEqual(recorded, [{ actor_id: user, object_id: above, metadata: { space_id: spaceId, data_level: 'confidential' } }]);
  } finally {
    await sql`delete from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(admin);
    await sql`delete from kb_sources where tenant_id = ${tenantId} and id = ${sourceId}`.execute(admin);
  }
});
