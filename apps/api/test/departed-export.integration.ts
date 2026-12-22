import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { chatApiError } from '@brain-ripple/contracts/chat';
import { departedApiPaths, departedExportsPerHour, departedTenants, personalSpaceExportGraceDays } from '@brain-ripple/contracts/kb';
import { createApp } from '../src/app.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { createAuthenticatedApp } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { joinAsFixture } from './fixture-member.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL to move the departure clock');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const people = {
  alice: { id: 'usr_kbdep_alice_' + run, tier: 'core' },
  bob: { id: 'usr_kbdep_bob_' + run, tier: 'inner' },
  carol: { id: 'usr_kbdep_carol_' + run, tier: 'inner' },
  dave: { id: 'usr_kbdep_dave_' + run, tier: 'inner' },
  erin: { id: 'usr_kbdep_erin_' + run, tier: 'inner' },
  fay: { id: 'usr_kbdep_fay_' + run, tier: 'inner' },
  gina: { id: 'usr_kbdep_gina_' + run, tier: 'inner' },
  hugo: { id: 'usr_kbdep_hugo_' + run, tier: 'inner' },
  ivy: { id: 'usr_kbdep_ivy_' + run, tier: 'inner' },
  jack: { id: 'usr_kbdep_jack_' + run, tier: 'inner' },
  kate: { id: 'usr_kbdep_kate_' + run, tier: 'inner' },
  lena: { id: 'usr_kbdep_lena_' + run, tier: 'inner' },
  mona: { id: 'usr_kbdep_mona_' + run, tier: 'inner' },
  nora: { id: 'usr_kbdep_nora_' + run, tier: 'inner' },
  olga: { id: 'usr_kbdep_olga_' + run, tier: 'inner' },
} as const;
type Who = keyof typeof people;

const sync = new AuthzSync(db, memoryAuthz());
const relaxed = () => Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const cookieUser = (request: Request) => {
  const userId = /(?:^|;\s*)kbdep_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return userId && Object.values(people).some((person) => person.id === userId) ? userId : null;
};
const app = createApp(db, (request) => {
  const userId = cookieUser(request);
  return Promise.resolve(userId ? { tenantId, userId } : null);
}, audit, {
  rateLimits: relaxed(), authzSync: sync, bridgeTokenPepper: 'kbdep-pepper-' + run,
  resolveUser: (request) => Promise.resolve(cookieUser(request)),
});

const sourceId = 'kbs_kbdep_' + run;
const hex = () => randomUUID().replaceAll('-', '');
const commit = 'a'.repeat(40);
const spaces = {} as Record<Who, string>;
const company = 'ksp_' + hex().slice(0, 24);
const started = new Date();

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const [name, person] of Object.entries(people)) {
      await tx.insertInto('user').values({ id: person.id, name, email: person.id + '@example.test', emailVerified: true }).execute();
      await joinAsFixture(tx, tenantId, person.id, person.tier);
    }
  });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${sourceId}, ${tenantId}, 'FAKE', 'example/fake', 'main', ${people.alice.id}, 60, ${people.alice.id})`.execute(admin);
  for (const who of Object.keys(people) as Who[]) {
    spaces[who] = 'ksp_' + hex().slice(0, 24);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
      values (${spaces[who]}, ${tenantId}, ${sourceId}, ${'personal-' + who + '-' + run}, 'personal', ${people[who].id}, true)`.execute(admin);
  }
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
    values (${company}, ${tenantId}, ${sourceId}, ${'company-' + run}, 'tenant', 'public', true)`.execute(admin);
  await openSpaces(admin, tenantId, [...Object.values(spaces), company]);
});

after(async () => {
  await sql`delete from kb_docs where tenant_id = ${tenantId} and source_id = ${sourceId}`.execute(admin);
  await sql`delete from kb_sources where tenant_id = ${tenantId} and id = ${sourceId}`.execute(admin);
  await db.destroy();
  await admin.destroy();
});

/** A document (internal level) in `space` at `path` under the space folder. */
async function doc(space: string, folder: string, path: string, title: string, body: string) {
  const id = 'kbd_kbdep_' + hex().slice(0, 16);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    values (${id}, ${tenantId}, ${sourceId}, ${space}, ${folder + '/' + path}, ${title}, ${body}, 'internal', 'internal',
      ${commit})`.execute(admin);
  return id;
}
const personal = (who: Who, path: string, title: string, body = 'FAKE 內容') =>
  doc(spaces[who], 'personal-' + who + '-' + run, path, title, body);
const share = (docId: string, who: Who) => sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
  values (${tenantId}, ${docId}, 'user', ${people[who].id}) on conflict do nothing`.execute(admin);
const readable = async (who: Who, ids: string[]) => (await withSession(db, { tenantId, userId: people[who].id }, (tx) =>
  sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId} and id = any(${ids}::text[]) order by id`
    .execute(tx))).rows.map((row) => row.id).sort();
/** Moves `who`'s departure (and the freeze that came with it) back by `interval`. */
const leftAgo = (who: Who, interval: string) => admin.transaction().execute(async (tx) => {
  await sql`update member_departures set left_at = now() - ${interval}::interval
    where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(tx);
  await sql`update kb_spaces set frozen_at = now() - ${interval}::interval
    where tenant_id = ${tenantId} and id = ${spaces[who]}`.execute(tx);
});
const exportAudits = async (who: Who) => (await sql<{ actor_id: string | null; metadata: unknown }>`select actor_id, metadata
  from audit_records where tenant_id = ${tenantId} and action = 'kb.departed_export' and recorded_at >= ${started}
    and actor_id = ${people[who].id} order by seq`.execute(admin)).rows;

async function call(who: Who | null, path: string, method = 'GET', body?: object) {
  const response = await app.request(path, {
    method,
    headers: { ...(who ? { cookie: 'kbdep_user=' + people[who].id } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, type: response.headers.get('content-type'), bytes: Buffer.from(await response.arrayBuffer()) };
}
const remove = async (who: Who) => {
  assert.equal((await call('alice', '/api/members/' + people[who].id, 'DELETE')).status, 204);
};
const list = async (who: Who) => {
  const response = await call(who, departedApiPaths.list);
  assert.equal(response.status, 200, response.bytes.toString());
  return departedTenants.parse(JSON.parse(response.bytes.toString())).items;
};

/** Names and text of a zip (stored with deflate by apps/api/src/zip.ts). */
function unzip(zip: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50, 'zip end record');
  let at = zip.readUInt32LE(end + 16);
  for (let index = 0; index < zip.readUInt16LE(end + 10); index += 1) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50, 'zip directory entry');
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    out.set(zip.subarray(at + 46, at + 46 + nameLength).toString('utf8'),
      inflateRawSync(zip.subarray(start, start + size)).toString('utf8'));
    at += 46 + nameLength;
  }
  return out;
}

void test('within the grace the removed member exports only their own personal documents, audited with counts', async () => {
  const own = await personal('bob', 'notes/plan.md', 'FAKE Bob 的計畫', 'FAKE 計畫內文\n第二行');
  const top = await personal('bob', 'inbox.md', 'FAKE "引號" 標題');
  const carols = await personal('carol', 'for-bob.md', 'FAKE Carol 給 Bob', 'FAKE CAROL BODY');
  await share(carols, 'bob');
  const companyDoc = await doc(company, 'company-' + run, 'handbook.md', 'FAKE 公司手冊', 'FAKE COMPANY BODY');
  // Control: before the removal Bob reads all four.
  assert.deepEqual(await readable('bob', [own, top, carols, companyDoc]), [own, top, carols, companyDoc].sort());
  assert.deepEqual(await list('bob'), [], 'a member has nothing to export');

  await remove('bob');
  const left = (await sql<{ left_at: Date }>`select left_at from member_departures
    where tenant_id = ${tenantId} and user_id = ${people.bob.id}`.execute(admin)).rows[0]?.left_at;
  assert.ok(left);
  const items = await list('bob');
  assert.equal(items.length, 1);
  assert.equal(items[0]?.tenant_id, tenantId);
  assert.equal(new Date(items[0]?.export_until ?? 0).getTime(), left.getTime() + personalSpaceExportGraceDays * 86_400_000);

  const response = await call('bob', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  assert.equal(response.type, 'application/zip');
  const files = unzip(response.bytes);
  const folder = 'personal-bob-' + run;
  assert.deepEqual([...files.keys()].sort(), [folder + '/inbox.md', folder + '/notes/plan.md'], 'own documents only, folders kept');
  const plan = files.get(folder + '/notes/plan.md') ?? '';
  assert.match(plan, /^---\ntitle: "FAKE Bob 的計畫"\nclassification: "internal"\nupdated_at: "[^"]+"\n---\n\nFAKE 計畫內文\n第二行$/);
  assert.match(files.get(folder + '/inbox.md') ?? '', /^---\ntitle: "FAKE \\"引號\\" 標題"\n/);
  const all = [...files.values()].join('\n');
  assert.ok(!all.includes('CAROL') && !all.includes('COMPANY'), 'not a document shared with him, not the company space');

  assert.deepEqual(await readable('alice', [own, top]), []);
  assert.deepEqual(await readable('carol', [own, top]), []);

  assert.deepEqual((await exportAudits('bob')).map((row) => [row.actor_id, row.metadata]),
    [[people.bob.id, { doc_count: 2, bytes: response.bytes.length }]]);
  assert.ok(!JSON.stringify(await exportAudits('bob')).includes('FAKE'), 'the audit has counts only');
});

void test('an export whose audit record fails is not given: 500, no zip, nothing recorded; then it works', async () => {
  const secret = 'FAKE unrecorded ' + run;
  await personal('kate', 'private.md', secret + ' title', secret);
  await remove('kate');
  let down = true;
  let failed = 0;
  const brokenAudit = { record: async (tx: DbTransaction, input: AuditInput) => {
    await audit.record(tx, input);
    if (!down || input.action !== 'kb.departed_export') return;
    failed += 1;
    throw new Error('audit store down');
  } };
  const broken = createApp(db, () => Promise.resolve(null), brokenAudit, {
    rateLimits: relaxed(), authzSync: sync, resolveUser: () => Promise.resolve(people.kate.id),
  });
  const refused = await broken.request(departedApiPaths.export(tenantId));
  const body = await refused.text();
  assert.equal(failed, 1, 'the export reached its audit record');
  assert.equal(refused.status, 500);
  assert.match(refused.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(refused.headers.get('content-disposition'), null);
  assert.equal(chatApiError.parse(JSON.parse(body)).error.code, 'INTERNAL');
  assert.ok(!body.includes(secret) && !body.includes('private.md'), 'no document text, title or path in the error');
  assert.deepEqual(await exportAudits('kate'), [], 'no half record');

  // The audit store is back: the same person exports from the same server, recorded once.
  down = false;
  const response = await broken.request(departedApiPaths.export(tenantId));
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200, 'the failure above was the record, not the export');
  assert.equal(response.headers.get('content-type'), 'application/zip');
  assert.ok(unzip(bytes).get('personal-kate-' + run + '/private.md')?.endsWith(secret));
  assert.deepEqual((await exportAudits('kate')).map((row) => [row.actor_id, row.metadata]),
    [[people.kate.id, { doc_count: 1, bytes: bytes.length }]]);
});

void test('a folder that is not set up stays out of the export, even when it carries the member\'s name', async () => {
  const waiting = 'ksp_' + hex().slice(0, 24);
  const folder = 'lena-notes-' + run;
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
    values (${waiting}, ${tenantId}, ${sourceId}, ${folder}, 'tenant', 'secret', true)`.execute(admin);
  await doc(waiting, folder, 'plan.md', 'FAKE waiting', 'FAKE WAITING BODY');
  await personal('lena', 'own.md', 'FAKE own');
  await remove('lena');
  const response = await call('lena', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  assert.deepEqual([...unzip(response.bytes).keys()], ['personal-lena-' + run + '/own.md']);
});

void test('a document above their level is left out of the export, which says how many and nothing else about them', async () => {
  await personal('mona', 'mine.md', 'FAKE Mona');
  const above = await personal('mona', 'above.md', 'FAKE above title', 'FAKE ABOVE BODY');
  await sql`update kb_docs set data_level = 'secret' where tenant_id = ${tenantId} and id = ${above}`.execute(admin);
  await remove('mona');
  const response = await call('mona', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes);
  assert.deepEqual([...files.keys()].sort(), ['not-included.txt', 'personal-mona-' + run + '/mine.md']);
  const note = files.get('not-included.txt') ?? '';
  assert.ok(note.startsWith('有 1 份文件'), note);
  const all = [...files.keys(), ...files.values()].join('\n');
  assert.ok(!all.includes('above'), 'no path and no title');
  assert.ok(!all.includes('ABOVE BODY'));
  assert.deepEqual((await exportAudits('mona')).map((row) => row.metadata), [{ doc_count: 1, bytes: response.bytes.length }]);
});

void test('what a higher lowest level holds after they left is out of the export too, and the note counts it without a reason', async () => {
  const [first, second, own] = [await personal('nora', 'first.md', 'FAKE raised title', 'FAKE RAISED BODY'),
    await personal('nora', 'second.md', 'FAKE raised title', 'FAKE RAISED BODY'), await personal('nora', 'own.md', 'FAKE Nora')];
  await sql`update kb_docs set declared_level = 'confidential', data_level = 'confidential'
    where tenant_id = ${tenantId} and id = ${own}`.execute(admin);
  await remove('nora');
  const folder = 'personal-nora-' + run;
  const saved = await call('alice', '/api/kb/sources/' + sourceId + '/spaces', 'PUT',
    { folder, kind: 'personal', owner_id: people.nora.id, classification: 'confidential' });
  assert.equal(saved.status, 200, saved.bytes.toString());
  assert.equal((JSON.parse(saved.bytes.toString()) as { held_count?: number }).held_count, 2);
  const held = (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId} and space_id = ${spaces.nora}
    and held`.execute(admin)).rows.map((row) => row.id).sort();
  assert.deepEqual(held, [first, second].sort());

  const response = await call('nora', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes);
  assert.deepEqual([...files.keys()].sort(), ['not-included.txt', folder + '/own.md']);
  const note = files.get('not-included.txt') ?? '';
  assert.ok(note.startsWith('有 2 份文件'), note);
  assert.ok(!note.includes('離開時'), 'it was held later, so the note does not say that it was above their level that day');
  const all = [...files.keys(), ...files.values()].join('\n');
  assert.ok(!['first', 'second', 'raised', 'RAISED'].some((word) => all.includes(word)), 'no path, no title and no text');
  assert.deepEqual((await exportAudits('nora')).map((row) => row.metadata), [{ doc_count: 1, bytes: response.bytes.length }]);
});

void test('past the grace the export answers 404 and the list drops the workspace', async () => {
  await personal('erin', 'late.md', 'FAKE Erin');
  await remove('erin');
  await leftAgo('erin', String(personalSpaceExportGraceDays) + ' days -1 minute');
  assert.equal((await call('erin', departedApiPaths.export(tenantId))).status, 200, 'one minute before the end: still open');
  await leftAgo('erin', String(personalSpaceExportGraceDays) + ' days 1 minute');
  const late = await call('erin', departedApiPaths.export(tenantId));
  assert.equal(late.status, 404, late.bytes.toString());
  assert.deepEqual(await list('erin'), []);
});

void test('a member still in the workspace gets 404, and the database refuses them', async () => {
  await personal('dave', 'mine.md', 'FAKE Dave');
  const response = await call('dave', departedApiPaths.export(tenantId));
  assert.equal(response.status, 404);
  assert.deepEqual(await list('dave'), []);
  await assert.rejects(db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${people.dave.id}, true)`.execute(tx);
    await sql`select * from br_departed_export(${tenantId})`.execute(tx);
  }), { code: '42501' });
});

void test('another workspace\'s id, someone else\'s sign-in or none: the same 404 (401 signed out)', async () => {
  const member = await call('carol', departedApiPaths.export(tenantId));
  const elsewhere = await call('bob', departedApiPaths.export('tnt_kbdep_other_' + run));
  const malformed = await call('bob', departedApiPaths.export('not-a-tenant'));
  assert.deepEqual([member.status, elsewhere.status, malformed.status], [404, 404, 404]);
  assert.equal(elsewhere.bytes.toString(), member.bytes.toString(), 'one answer for every refusal');
  assert.equal((await call(null, departedApiPaths.export(tenantId))).status, 401);
  assert.equal((await call(null, departedApiPaths.list)).status, 401);
  // No user in the transaction (and no workspace): refused.
  await assert.rejects(db.transaction().execute((tx) => sql`select * from br_departed_export(${tenantId})`.execute(tx)),
    { code: '42501' });
  await assert.rejects(db.transaction().execute((tx) => sql`select * from br_departed_tenants()`.execute(tx)), { code: '42501' });
});

void test('at most 5 exports an hour per person and workspace', async () => {
  await personal('fay', 'one.md', 'FAKE Fay');
  await remove('fay');
  for (let index = 0; index < departedExportsPerHour; index += 1) {
    assert.equal((await call('fay', departedApiPaths.export(tenantId))).status, 200);
  }
  assert.equal((await call('fay', departedApiPaths.export(tenantId))).status, 429);
  assert.equal((await exportAudits('fay')).length, departedExportsPerHour, 'refused exports write nothing');
  assert.equal(departedExportsPerHour, 5);
});

// ---- The real sign-in: createAuthenticated's own resolveUser and session, as production wires them --------------------

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 's5k04c', alg: 'RS256', use: 'sig' };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const cookies = (response: Response) => response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');

const firstGitHubId = Math.floor(Math.random() * 1e9);
const githubId = (who: Who) => firstGitHubId + Object.keys(people).indexOf(who);

/** The signed-in server with nobody on a fixture allow list, as in production, and a Google or GitHub sign-in for `who`. */
function realServer(t: TestContext) {
  const baseURL = 'http://localhost:4310';
  const webOrigin = 'http://localhost:5187';
  const clientId = 'fixture.apps.googleusercontent.com';
  const tokens = new Map<string, string>();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = input instanceof Request ? input.url : String(input);
    if (href === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    // The fake GitHub: the access token names the person (FAKE data).
    const person = /^Bearer gho_fixture_(\w+)$/i.exec(new Headers(input instanceof Request ? input.headers : init?.headers)
      .get('authorization') ?? '')?.[1] as Who | undefined;
    if (person && href === 'https://api.github.com/user') {
      return Response.json({ id: githubId(person), login: 'fixture-' + person, name: 'Fixture', email: null, avatar_url: null });
    }
    if (person && href === 'https://api.github.com/user/emails') {
      return Response.json([{ email: people[person].id + '@example.test', primary: true, verified: true }]);
    }
    if (href !== 'https://oauth2.googleapis.com/token' && href !== 'https://github.com/login/oauth/access_token') {
      throw new Error('Unexpected external request');
    }
    const body = new URLSearchParams(input instanceof Request ? await input.text() : init?.body as string);
    if (href.startsWith('https://github.com/')) {
      return Response.json({ access_token: tokens.get(body.get('code') ?? ''), token_type: 'bearer', scope: 'read:user,user:email' });
    }
    return Response.json({ id_token: tokens.get(body.get('code') ?? ''), access_token: 'fixture-access', token_type: 'Bearer', expires_in: 300 });
  });
  const signedIn = createAuthenticatedApp(db, { baseURL, webOrigin, secret: randomUUID() + randomUUID(),
    google: { clientId, clientSecret: 'fixture-only' }, github: { clientId: 'fixture-github-client', clientSecret: 'fixture-only' },
  }, audit, { authzSync: sync, rateLimits: relaxed() });
  const get = async (path: string, cookie: string, headers: Record<string, string> = {}, method = 'GET') => {
    const response = await signedIn.request(baseURL + path, { method, headers: { cookie, ...headers } });
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
  };
  /** Signs in; the session cookie, or null when the sign-in was refused. */
  const login = async (who: Who, provider: 'google' | 'github' = 'google'): Promise<string | null> => {
    const started = await signedIn.request(baseURL + '/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: webOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider, callbackURL: webOrigin }),
    });
    const url = new URL(((await started.json()) as { url: string }).url);
    const iat = Math.floor(Date.now() / 1000);
    const data = encode({ alg: 'RS256', kid: jwk.kid }) + '.' + encode({ sub: 'google-' + people[who].id, name: 'Fixture',
      email: people[who].id + '@example.test', email_verified: true, iss: 'https://accounts.google.com', aud: clientId,
      iat, exp: iat + 300, nonce: url.searchParams.get('nonce') });
    const code = randomUUID();
    tokens.set(code, provider === 'github' ? 'gho_fixture_' + who
      : data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url'));
    const back = await signedIn.request(baseURL + '/api/auth/callback/' + provider + '?'
      + new URLSearchParams({ code, state: url.searchParams.get('state') ?? '' }).toString(), { headers: { cookie: cookies(started) } });
    return back.headers.getSetCookie().some((value) => /session_token=[^;]/.test(value)) ? cookies(back) : null;
  };
  return { get, login };
}
/** The identity `who` signed in with before, so the next sign-in finds the same person. */
const linkAccount = (who: Who, provider: 'google' | 'github', accountId: string) => sql`insert into "account"
  (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
  values (${'acc_' + randomUUID()}, ${accountId}, ${provider}, ${people[who].id}, now(), now())`.execute(admin);
const linkGoogle = (who: Who) => linkAccount(who, 'google', 'google-' + people[who].id);
const setVerified = (who: Who, verified: boolean) =>
  sql`update "user" set "emailVerified" = ${verified} where id = ${people[who].id}`.execute(admin);

void test('real sign-in: within the grace the removed member signs in again and exports, with no way into the workspace', async (t) => {
  await personal('gina', 'mine.md', 'FAKE Gina 的文件');
  await linkGoogle('gina');
  const server = realServer(t);
  const asMember = await server.login('gina');
  assert.ok(asMember, 'control: a member signs in');
  assert.equal((await server.get('/api/members', asMember)).status, 200, 'control: a member reads the workspace');

  await remove('gina');
  assert.equal((await server.get(departedApiPaths.list, asMember)).status, 401, 'the removal ended the old session');
  const cookie = await server.login('gina');
  assert.ok(cookie, 'the departed member signs in again');
  const listed = await server.get(departedApiPaths.list, cookie);
  assert.equal(listed.status, 200, listed.bytes.toString());
  assert.deepEqual(departedTenants.parse(JSON.parse(listed.bytes.toString())).items.map((item) => item.tenant_id), [tenantId]);
  const exported = await server.get(departedApiPaths.export(tenantId), cookie);
  assert.equal(exported.status, 200, exported.bytes.toString());
  assert.deepEqual([...unzip(exported.bytes).keys()], ['personal-gina-' + run + '/mine.md']);
  for (const path of ['/api/members', '/api/channels', '/api/kb/docs/kbd_none']) {
    assert.equal((await server.get(path, cookie)).status, 401, path + ': the sign-in opens no workspace');
  }

  // The same session, with the address no longer verified: signed out for these routes.
  await setVerified('gina', false);
  assert.equal((await server.get(departedApiPaths.list, cookie)).status, 401, 'unverified email: no list');
  assert.equal((await server.get(departedApiPaths.export(tenantId), cookie)).status, 401, 'unverified email: no export');
  await setVerified('gina', true);
  assert.equal((await server.get(departedApiPaths.list, cookie)).status, 200, 'control: only the verification changed');
});

void test('real sign-in: past the grace the departed member cannot sign in', async (t) => {
  await linkGoogle('hugo');
  const server = realServer(t);
  await remove('hugo');
  await leftAgo('hugo', String(personalSpaceExportGraceDays) + ' days -1 minute');
  const cookie = await server.login('hugo');
  assert.ok(cookie, 'one minute before the end: still open');
  await leftAgo('hugo', String(personalSpaceExportGraceDays) + ' days 1 minute');
  assert.equal(await server.login('hugo'), null, 'past the grace');
  assert.equal((await server.get(departedApiPaths.export(tenantId), cookie)).status, 404, 'a session from before the end exports nothing');
});

void test('someone who joined with GitHub signs in with GitHub again within the grace, not after it', async (t) => {
  await personal('ivy', 'mine.md', 'FAKE Ivy 的文件');
  await linkAccount('ivy', 'github', String(githubId('ivy')));
  const server = realServer(t);
  await remove('ivy');
  const cookie = await server.login('ivy', 'github');
  assert.ok(cookie, 'the departed member signs in with GitHub');
  const exported = await server.get(departedApiPaths.export(tenantId), cookie);
  assert.equal(exported.status, 200, exported.bytes.toString());
  assert.deepEqual([...unzip(exported.bytes).keys()], ['personal-ivy-' + run + '/mine.md']);
  assert.equal((await server.get('/api/members', cookie)).status, 401, 'the sign-in opens no workspace');
  await leftAgo('ivy', String(personalSpaceExportGraceDays) + ' days 1 minute');
  assert.equal(await server.login('ivy', 'github'), null, 'past the grace');
});

void test('a GitHub account with the address of a departed Google user does not get their documents', async (t) => {
  await personal('jack', 'mine.md', 'FAKE Jack 的文件');
  await linkGoogle('jack');
  const server = realServer(t);
  await remove('jack');
  assert.equal(await server.login('jack', 'github'), null, 'GitHub is not how this person signed in');
  const linked = await sql<{ provider: string }>`select "providerId" as provider from account where "userId" = ${people.jack.id}`.execute(admin);
  assert.deepEqual(linked.rows.map((row) => row.provider), ['google'], 'GitHub was not joined to the account');
  assert.ok(await server.login('jack'), 'control: the same person signs in with Google');
});

void test('real sign-in: another site cannot start an export, so it uses up nothing and leaves no record', async (t) => {
  await personal('olga', 'mine.md', 'FAKE Olga 的文件');
  await linkGoogle('olga');
  const server = realServer(t);
  await remove('olga');
  const cookie = await server.login('olga');
  assert.ok(cookie);
  const path = departedApiPaths.export(tenantId);
  const others: Record<string, string>[] = [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
    { origin: 'https://outside.example' }, { origin: 'null' }];
  // HEAD runs the same export. Together more tries than one person has in an hour.
  for (const method of ['GET', 'HEAD']) {
    for (const headers of others) assert.equal((await server.get(path, cookie, headers, method)).status, 403, method + JSON.stringify(headers));
  }
  assert.equal((await server.get(path.replace('departed', '%64eparted'), cookie, others[0])).status, 403, 'the same path, written otherwise');
  assert.deepEqual(await exportAudits('olga'), []);
  assert.ok(2 * others.length > departedExportsPerHour);
  // A link on our own page, the address bar, and a client that is no browser.
  const own: Record<string, string>[] = [{ 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }, {}];
  for (const headers of own) {
    assert.equal((await server.get(path, cookie, headers)).status, 200, JSON.stringify(headers));
  }
  assert.equal((await exportAudits('olga')).length, own.length);
});
