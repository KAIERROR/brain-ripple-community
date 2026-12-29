import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateRawSync } from 'node:zlib';
import { Hono } from 'hono';
import { sql, type RawBuilder } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { chatApiError } from '@brain-ripple/contracts/chat';
import { departedApiPaths, departedExportHeaders, departedExportLists, departedExportPartBytes, departedExportPartDocs, departedExportPartsPerHour,
  departedTenants, personalSpaceExportGraceDays } from '@brain-ripple/contracts/kb';
import { createApp } from '../src/app.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { createAuthenticatedApp } from '../src/auth.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { departedRoutes, sentBody } from '../src/departed.ts';
import type { ExportDoc } from '../src/departed-parts.ts';
import { buildExportPart, exportPlan } from '../src/departed-parts.ts';
import { ApiError, errorBody, errorBodyOf, errors } from '../src/http.ts';
import { KbService, withKbSync } from '../src/kb.ts';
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
  ivan: { id: 'usr_kbdep_ivan_' + run, tier: 'inner' },
  judy: { id: 'usr_kbdep_judy_' + run, tier: 'inner' },
  nora: { id: 'usr_kbdep_nora_' + run, tier: 'inner' },
  olga: { id: 'usr_kbdep_olga_' + run, tier: 'inner' },
  pete: { id: 'usr_kbdep_pete_' + run, tier: 'inner' },
  quin: { id: 'usr_kbdep_quin_' + run, tier: 'inner' },
  rosa: { id: 'usr_kbdep_rosa_' + run, tier: 'inner' },
  sara: { id: 'usr_kbdep_sara_' + run, tier: 'inner' },
  tina: { id: 'usr_kbdep_tina_' + run, tier: 'inner' },
  uma: { id: 'usr_kbdep_uma_' + run, tier: 'inner' },
  vera: { id: 'usr_kbdep_vera_' + run, tier: 'inner' },
  wes: { id: 'usr_kbdep_wes_' + run, tier: 'inner' },
  xena: { id: 'usr_kbdep_xena_' + run, tier: 'inner' },
  yuri: { id: 'usr_kbdep_yuri_' + run, tier: 'inner' },
  zoe: { id: 'usr_kbdep_zoe_' + run, tier: 'inner' },
  abel: { id: 'usr_kbdep_abel_' + run, tier: 'inner' },
  cleo: { id: 'usr_kbdep_cleo_' + run, tier: 'inner' },
  dora: { id: 'usr_kbdep_dora_' + run, tier: 'inner' },
  eli: { id: 'usr_kbdep_eli_' + run, tier: 'inner' },
  finn: { id: 'usr_kbdep_finn_' + run, tier: 'inner' },
  gus: { id: 'usr_kbdep_gus_' + run, tier: 'inner' },
  hana: { id: 'usr_kbdep_hana_' + run, tier: 'inner' },
  iris: { id: 'usr_kbdep_iris_' + run, tier: 'inner' },
  jude: { id: 'usr_kbdep_jude_' + run, tier: 'inner' },
  kim: { id: 'usr_kbdep_kim_' + run, tier: 'inner' },
  liam: { id: 'usr_kbdep_liam_' + run, tier: 'inner' },
  mila: { id: 'usr_kbdep_mila_' + run, tier: 'inner' },
  nell: { id: 'usr_kbdep_nell_' + run, tier: 'inner' },
  otis: { id: 'usr_kbdep_otis_' + run, tier: 'inner' },
  zara: { id: 'usr_kbdep_zara_' + run, tier: 'inner' },
  rex: { id: 'usr_kbdep_rex_' + run, tier: 'inner' },
  sven: { id: 'usr_kbdep_sven_' + run, tier: 'inner' },
  tess: { id: 'usr_kbdep_tess_' + run, tier: 'inner' },
  uli: { id: 'usr_kbdep_uli_' + run, tier: 'inner' },
  viv: { id: 'usr_kbdep_viv_' + run, tier: 'inner' },
  walt: { id: 'usr_kbdep_walt_' + run, tier: 'inner' },
  ada: { id: 'usr_kbdep_ada_' + run, tier: 'inner' },
  ben: { id: 'usr_kbdep_ben_' + run, tier: 'inner' },
  ruth: { id: 'usr_kbdep_ruth_' + run, tier: 'inner' },
  owen: { id: 'usr_kbdep_owen_' + run, tier: 'inner' },
  pia: { id: 'usr_kbdep_pia_' + run, tier: 'inner' },
  lou: { id: 'usr_kbdep_lou_' + run, tier: 'inner' },
  max: { id: 'usr_kbdep_max_' + run, tier: 'inner' },
  nia: { id: 'usr_kbdep_nia_' + run, tier: 'inner' },
  rita: { id: 'usr_kbdep_rita_' + run, tier: 'inner' },
  omar: { id: 'usr_kbdep_omar_' + run, tier: 'inner' },
  theo: { id: 'usr_kbdep_theo_' + run, tier: 'inner' },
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

/** Writes the current state of the documents `which` is true for as a version, as every writer of them does. */
const writeVersion = (tx: typeof admin, which: RawBuilder<unknown>) => sql`insert into kb_revisions
    (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
  select tenant_id, id, rev, path, title, body, 'sync', now(), commit from kb_docs
    where tenant_id = ${tenantId} and ${which}`.execute(tx);
/** A document (internal level) in `space` at `path` under the space folder, with its first version. */
async function doc(space: string, folder: string, path: string, title: string, body: string) {
  const id = 'kbd_kbdep_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev)
      values (${id}, ${tenantId}, ${sourceId}, ${space}, ${folder + '/' + path}, ${title}, ${body}, 'internal', 'internal',
        ${commit}, 1)`.execute(tx);
    await writeVersion(tx, sql`id = ${id}`);
  });
  return id;
}
/** A later version, as a sync writes it. What `to` leaves out stays; its time is tomorrow, to tell it from the first. */
const rewrite = (docId: string, to: { path?: string; title?: string; body?: string; level?: 'public' | 'internal' | 'secret' }) =>
  admin.transaction().execute(async (tx) => {
    await sql`update kb_docs set path = coalesce(${to.path ?? null}, path), title = coalesce(${to.title ?? null}, title),
        body = coalesce(${to.body ?? null}, body), declared_level = coalesce(${to.level ?? null}, declared_level),
        data_level = coalesce(${to.level ?? null}, data_level), rev = rev + 1, updated_at = now() + interval '1 day'
      where tenant_id = ${tenantId} and id = ${docId}`.execute(tx);
    await writeVersion(tx, sql`id = ${docId}`);
  });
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
/** Raises the document above what any inner member reads; the database then holds it. */
const raise = (docId: string) => sql`update kb_docs set data_level = 'secret'
  where tenant_id = ${tenantId} and id = ${docId}`.execute(admin);
/** What the API does for `who`: a transaction that knows the person and no workspace. */
const asDeparted = <T>(who: Who, work: (tx: DbTransaction) => Promise<T>) => db.transaction().execute(async (tx) => {
  await sql`select set_config('app.user_id', ${people[who].id}, true)`.execute(tx);
  return work(tx);
});
const exportIndex = async (tx: DbTransaction) => (await sql<{ id: string; path: string; bytes: number }>`select id, path, bytes
  from br_departed_export_index(${tenantId})`.execute(tx)).rows;
const exportDocs = async (tx: DbTransaction, ids: string[]) => (await sql<ExportDoc>`select path, body, frontmatter, updated_at
  from br_departed_export(${tenantId}, ${ids}::text[])`.execute(tx)).rows;
const exportHeld = async (tx: DbTransaction) => (await sql<{ n: number }>`select br_departed_export_held(${tenantId}) as n`
  .execute(tx)).rows[0].n;
const exportLimits = { docs: departedExportPartDocs, bytes: departedExportPartBytes };
const exportAudits = async (who: Who) => (await sql<{ actor_id: string | null; metadata: unknown }>`select actor_id, metadata
  from audit_records where tenant_id = ${tenantId} and action = 'kb.departed_export' and recorded_at >= ${started}
    and actor_id = ${people[who].id} order by seq`.execute(admin)).rows;

async function call(who: Who | null, path: string, method = 'GET', body?: object) {
  const response = await app.request(path, {
    method,
    headers: { ...(who ? { cookie: 'kbdep_user=' + people[who].id } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, headers: response.headers, type: response.headers.get('content-type'),
    bytes: Buffer.from(await response.arrayBuffer()) };
}
const remove = async (who: Who) => {
  assert.equal((await call('alice', '/api/members/' + people[who].id, 'DELETE')).status, 204);
};
/** `who` comes back through an invitation, as the accept route does it. */
const comeBack = async (who: Who) => {
  const invitation = 'inv_kbdep_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into "invitation" (id, "organizationId", email, role, status, "expiresAt", "inviterId", tier)
      values (${invitation}, ${tenantId}, ${people[who].id + '@example.test'}, 'member', 'accepted', now() + interval '1 day',
        ${people.alice.id}, ${people[who].tier})`.execute(tx);
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: people[who].id, role: 'member',
      createdAt: new Date() }).execute();
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${people[who].id}, true)`.execute(tx);
    await sql`select * from br_apply_invitation(${invitation})`.execute(tx);
  });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
};
const list = async (who: Who) => {
  const response = await call(who, departedApiPaths.list);
  assert.equal(response.status, 200, response.bytes.toString());
  return departedTenants.parse(JSON.parse(response.bytes.toString())).items;
};

const numbered = (who: Who, n: number | '') => `kbd_kbdep_${who}_${run}_${String(n)}`;
/**
 * `count` small documents in the space of `who`, named by number: 1.md, 2.md, ... They are deleted when test `t` ends,
 * passed or not, so the workspace holds those of one test at a time. Every list and part reads the size of each document
 * it may give: with all of them left in, a list that wrongly takes in other spaces read some 40 000 rows for each of the
 * hundreds of requests after them, and the run went on for minutes instead of failing.
 */
async function fill(t: TestContext, who: Who, count: number) {
  t.after(async () => {
    await sql`delete from kb_docs where tenant_id = ${tenantId} and starts_with(id, ${numbered(who, '')})`.execute(admin);
  });
  await sql`insert into kb_docs
      (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev)
    select ${numbered(who, '')}::text || n, ${tenantId}, ${sourceId}, ${spaces[who]}, ${`personal-${who}-${run}/`}::text || n || '.md',
        'FAKE ' || n, 'FAKE 內容 ' || n, 'internal', 'internal', ${commit}, 1
      from generate_series(1, ${count}::int) n`.execute(admin);
  await writeVersion(admin, sql`starts_with(id, ${numbered(who, '')})`);
}
/** One part, with the plan the caller has. */
const getPart = (who: Who, part: number, plan?: string) => call(who, departedApiPaths.export(tenantId, part, plan));
const codeOf = (response: { bytes: Buffer }) => chatApiError.parse(JSON.parse(response.bytes.toString())).error.code;
const planOf = async (who: Who) => {
  const [item] = await list(who);
  return item.plan;
};

type ExportOptions = Parameters<typeof departedRoutes>[0];
/** The export routes as the app mounts them, with limits of their own and the parts of them that a test replaces. */
const exportsWith = (options: Partial<ExportOptions>) => new Hono()
  .onError((error, c) => (error instanceof ApiError ? c.json(errorBodyOf(error.code, error), errors[error.code][0])
    : c.json(errorBody('INTERNAL'), errors.INTERNAL[0])))
  .route('/api/departed', departedRoutes({ db, audit, resolveUser: (request) => Promise.resolve(cookieUser(request)), ...options }));
/** The whole answer of `routes`; status 0 when there is none after 5 seconds, so a request that only waits fails its test. */
const ask = (routes: ReturnType<typeof exportsWith>, who: Who, path: string) => Promise.race([
  (async () => {
    const response = await routes.request(path, { headers: { cookie: 'kbdep_user=' + people[who].id } });
    return { status: response.status, retry: response.headers.get('retry-after'), type: response.headers.get('content-type'),
      text: Buffer.from(await response.arrayBuffer()).toString() };
  })(),
  delay(5000, { status: 0, retry: null, type: null, text: 'no answer' }, { ref: false }),
]);
/** A clock that gives these times in order, then the last one for good. */
const clock = (...times: number[]) => {
  let at = 0;
  return () => times[Math.min(at++, times.length - 1)];
};
const minute = 60_000;

/** The info file of an export in one part. */
const infoFile = 'export-info-1-of-1.txt';

/** Names and text of a zip (stored with deflate by apps/api/src/zip.ts); `days` gets the date of each entry, as 2026-7-9. */
function unzip(zip: Buffer, days?: Map<string, string>): Map<string, string> {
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
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const day = zip.readUInt16LE(at + 14);
    days?.set(name, [1980 + (day >> 9), (day >> 5) & 15, day & 31].join('-'));
    out.set(name, inflateRawSync(zip.subarray(start, start + size)).toString('utf8'));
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
  assert.deepEqual([items[0]?.part_count, items[0]?.doc_count], [1, 2]);
  assert.equal(items[0]?.tenant_id, tenantId);
  assert.equal(new Date(items[0]?.export_until ?? 0).getTime(), left.getTime() + personalSpaceExportGraceDays * 86_400_000);

  const response = await call('bob', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  assert.equal(response.type, 'application/zip');
  const files = unzip(response.bytes);
  const folder = 'personal-bob-' + run;
  assert.deepEqual([...files.keys()].sort(), [infoFile, folder + '/inbox.md', folder + '/notes/plan.md'],
    'own documents only, folders kept');
  const plan = files.get(folder + '/notes/plan.md') ?? '';
  assert.match(plan, /^---\ntitle: "FAKE Bob 的計畫"\nclassification: "internal"\nupdated_at: "[^"]+"\n---\n\nFAKE 計畫內文\n第二行$/);
  assert.match(files.get(folder + '/inbox.md') ?? '', /^---\ntitle: "FAKE \\"引號\\" 標題"\n/);
  const all = [...files.values()].join('\n');
  assert.ok(!all.includes('CAROL') && !all.includes('COMPANY'), 'not a document shared with him, not the company space');

  assert.deepEqual(await readable('alice', [own, top]), []);
  assert.deepEqual(await readable('carol', [own, top]), []);

  assert.deepEqual((await exportAudits('bob')).map((row) => [row.actor_id, row.metadata]),
    [[people.bob.id, { doc_count: 2, bytes: response.bytes.length, part: 1, part_count: 1 }]]);
  assert.ok(!JSON.stringify(await exportAudits('bob')).includes('FAKE'), 'the audit has counts only');

  for (const [name, value] of Object.entries({
    'content-type': 'application/zip',
    'content-disposition': 'attachment; filename="personal-documents.zip"',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
  })) assert.equal(response.headers.get(name), value, 'the only part: ' + name);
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
    [[people.kate.id, { doc_count: 1, bytes: bytes.length, part: 1, part_count: 1 }]]);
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
  assert.deepEqual([...unzip(response.bytes).keys()], [infoFile, 'personal-lena-' + run + '/own.md']);
});

void test('a document above their level is left out of the export, which says how many and nothing else about them', async () => {
  await personal('mona', 'mine.md', 'FAKE Mona');
  const above = await personal('mona', 'above.md', 'FAKE above title', 'FAKE ABOVE BODY');
  await raise(above);
  await remove('mona');
  const response = await call('mona', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes);
  assert.deepEqual([...files.keys()].sort(), [infoFile, 'not-included.txt', 'personal-mona-' + run + '/mine.md']);
  const note = files.get('not-included.txt') ?? '';
  assert.ok(note.startsWith('這次匯出共有 1 篇文件'), note);
  assert.doesNotMatch(note, /等級|資料夾/, 'how many, not why');
  const all = [...files.keys(), ...files.values()].join('\n');
  assert.ok(!all.includes('above'), 'no path and no title');
  assert.ok(!all.includes('ABOVE BODY'));
  assert.deepEqual((await exportAudits('mona')).map((row) => row.metadata),
    [{ doc_count: 1, bytes: response.bytes.length, part: 1, part_count: 1 }]);
});

void test('what a higher lowest level holds after they left is out of the export too, and the note counts it without a reason', async () => {
  const [first, second, own] = [await personal('ruth', 'first.md', 'FAKE raised title', 'FAKE RAISED BODY'),
    await personal('ruth', 'second.md', 'FAKE raised title', 'FAKE RAISED BODY'), await personal('ruth', 'own.md', 'FAKE Ruth')];
  await sql`update kb_docs set declared_level = 'confidential', data_level = 'confidential'
    where tenant_id = ${tenantId} and id = ${own}`.execute(admin);
  await remove('ruth');
  const folder = 'personal-ruth-' + run;
  // A higher lowest level for the folder of someone who left is the workspace admin's: alice is that for this save.
  const adminBefore = (await sql<{ admin_user_id: string | null }>`select admin_user_id from tenant_settings
    where tenant_id = ${tenantId}`.execute(admin)).rows.at(0)?.admin_user_id ?? null;
  await sql`update tenant_settings set admin_user_id = ${people.alice.id} where tenant_id = ${tenantId}`.execute(admin);
  const saved = await call('alice', '/api/kb/sources/' + sourceId + '/spaces', 'PUT',
    { folder, kind: 'personal', owner_id: people.ruth.id, classification: 'confidential' })
    .finally(() => sql`update tenant_settings set admin_user_id = ${adminBefore} where tenant_id = ${tenantId}`.execute(admin));
  assert.equal(saved.status, 200, saved.bytes.toString());
  assert.equal((JSON.parse(saved.bytes.toString()) as { held_count?: number }).held_count, 2);
  const held = (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId} and space_id = ${spaces.ruth}
    and held`.execute(admin)).rows.map((row) => row.id).sort();
  assert.deepEqual(held, [first, second].sort());

  const response = await call('ruth', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes);
  assert.deepEqual([...files.keys()].sort(), [infoFile, 'not-included.txt', folder + '/own.md']);
  const note = files.get('not-included.txt') ?? '';
  assert.ok(note.startsWith('這次匯出共有 2 篇文件'), note);
  assert.ok(!note.includes('離開時'), 'it was held later, so the note does not say that it was above their level that day');
  const all = [...files.keys(), ...files.values()].join('\n');
  assert.ok(!['first', 'second', 'raised', 'RAISED'].some((word) => all.includes(word)), 'no path, no title and no text');
  assert.deepEqual((await exportAudits('ruth')).map((row) => row.metadata), [{ doc_count: 1, bytes: response.bytes.length, part: 1, part_count: 1 }]);
});

void test('past the grace the export answers 404 and the list drops the workspace', async () => {
  const own = await personal('erin', 'late.md', 'FAKE Erin');
  await remove('erin');
  await leftAgo('erin', String(personalSpaceExportGraceDays) + ' days -1 minute');
  assert.equal((await call('erin', departedApiPaths.export(tenantId))).status, 200, 'one minute before the end: still open');
  await leftAgo('erin', String(personalSpaceExportGraceDays) + ' days 1 minute');
  const late = await call('erin', departedApiPaths.export(tenantId));
  assert.equal(late.status, 404, late.bytes.toString());
  assert.deepEqual(await list('erin'), []);
  // The 404 above comes from whichever function refuses first; each of them refuses on its own.
  const refusals: [string, (tx: DbTransaction) => Promise<unknown>][] = [
    ['the document list', (tx) => exportIndex(tx)],
    ['the texts', (tx) => exportDocs(tx, [own])],
    ['the number held', (tx) => sql`select br_departed_export_held(${tenantId})`.execute(tx)],
  ];
  for (const [what, work] of refusals) {
    await assert.rejects(asDeparted('erin', work), { code: '42501' }, what + ' past the grace');
  }
});

void test('a member still in the workspace gets 404, and the database refuses them', async () => {
  await personal('dave', 'mine.md', 'FAKE Dave');
  const response = await call('dave', departedApiPaths.export(tenantId));
  assert.equal(response.status, 404);
  assert.deepEqual(await list('dave'), []);
  await assert.rejects(db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${people.dave.id}, true)`.execute(tx);
    await sql`select * from br_departed_export(${tenantId}, array[]::text[])`.execute(tx);
  }), { code: '42501' });
  await assert.rejects(db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${people.dave.id}, true)`.execute(tx);
    await sql`select * from br_departed_export_index(${tenantId})`.execute(tx);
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
  await assert.rejects(db.transaction().execute((tx) =>
    sql`select * from br_departed_export(${tenantId}, array[]::text[])`.execute(tx)), { code: '42501' });
  await assert.rejects(db.transaction().execute((tx) =>
    sql`select * from br_departed_export_index(${tenantId})`.execute(tx)), { code: '42501' });
  await assert.rejects(db.transaction().execute((tx) => sql`select * from br_departed_tenants()`.execute(tx)), { code: '42501' });
});

void test('at most 60 parts an hour per person and workspace', async () => {
  await personal('fay', 'one.md', 'FAKE Fay');
  await remove('fay');
  for (let index = 0; index < departedExportPartsPerHour; index += 1) {
    assert.equal((await call('fay', departedApiPaths.export(tenantId))).status, 200);
  }
  const refused = await call('fay', departedApiPaths.export(tenantId));
  assert.deepEqual([refused.status, refused.headers.get('retry-after')], [429, '3600']);
  assert.equal((await exportAudits('fay')).length, departedExportPartsPerHour, 'refused exports write nothing');
  assert.equal(departedExportPartsPerHour, 60);
});

void test('5001 documents export in two parts, none missing or twice, and each part checks the grace again', async (t) => {
  const folder = 'personal-ivan-' + run;
  await fill(t, 'ivan', departedExportPartDocs + 1);
  await remove('ivan');
  const [item] = await list('ivan');
  assert.deepEqual([item.part_count, item.doc_count], [2, departedExportPartDocs + 1]);

  const path = departedApiPaths.export(tenantId);
  // The first part may be asked for without the plan; its header gives it for the others.
  const first = await call('ivan', path + '?part=1');
  assert.equal(first.headers.get(departedExportHeaders.plan), item.plan);
  const second = await getPart('ivan', 2, item.plan);
  assert.deepEqual([first.status, second.status], [200, 200]);
  const header = (response: typeof first) => Object.values(departedExportHeaders).map((name) => response.headers.get(name));
  assert.deepEqual([header(first), header(second)], [['1', '2', '5000', '5001', item.plan], ['2', '2', '1', '5001', item.plan]]);
  assert.match(second.headers.get('content-disposition') ?? '', /personal-documents-2-of-2\.zip/);
  assert.equal(second.headers.get('content-length'), String(second.bytes.length));
  const names = [first, second].flatMap((response) => [...unzip(response.bytes).keys()]).filter((name) => name.endsWith('.md'));
  assert.deepEqual(names.sort(), Array.from({ length: departedExportPartDocs + 1 }, (_, index) => `${folder}/${String(index + 1)}.md`).sort());
  for (const [name, text] of unzip(second.bytes)) {
    if (name.endsWith('.md')) assert.ok(text.endsWith('FAKE 內容 ' + name.slice(folder.length + 1, -3)), 'each name has its own text');
  }
  assert.deepEqual((await exportAudits('ivan')).map((row) => row.metadata), [
    { doc_count: 5000, bytes: first.bytes.length, part: 1, part_count: 2 }, { doc_count: 1, bytes: second.bytes.length, part: 2, part_count: 2 }]);

  for (const part of ['0', '3', '-1', '1.5', 'x', '']) {
    assert.equal((await call('ivan', path + '?part=' + part + '&plan=' + item.plan)).status, 404, 'no part ' + part);
  }
  await leftAgo('ivan', String(personalSpaceExportGraceDays) + ' days 1 minute');
  assert.equal((await call('ivan', path + '?part=2')).status, 404, 'the grace ran out between two parts');

  for (const [part, { headers }] of [['1', first], ['2', second]] as const) {
    for (const [name, value] of Object.entries({
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="personal-documents-${part}-of-2.zip"`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
    })) assert.equal(headers.get(name), value, `part ${part} of 2: ${name}`);
  }
});

void test('a document held between two parts: the next part is refused with 409, and a new start has every document left', async (t) => {
  const count = 2 * departedExportPartDocs + 1;
  await fill(t, 'rosa', count);
  await remove('rosa');
  const plan = await planOf('rosa');
  const first = await getPart('rosa', 1);
  assert.deepEqual([first.status, first.headers.get(departedExportHeaders.plan)], [200, plan]);

  const middle = departedExportPartDocs;
  await raise(numbered('rosa', middle));
  for (const [part, asked] of [[2, plan], [3, plan], [1, plan], [2, undefined]] as const) {
    const refused = await getPart('rosa', part, asked);
    assert.deepEqual([refused.status, refused.type?.split(';')[0]], [409, 'application/json'], `part ${String(part)}`);
    assert.deepEqual(JSON.parse(refused.bytes.toString()),
      { error: { code: 'EXPORT_CHANGED', message: '文件有變動，請從第 1 份重新下載', retryable: false } });
  }
  assert.equal((await exportAudits('rosa')).length, 1, 'a refused part is no export');

  const again = await planOf('rosa');
  assert.notEqual(again, plan);
  const parts = [await getPart('rosa', 1, again), await getPart('rosa', 2, again)];
  assert.deepEqual(parts.map((part) => part.status), [200, 200]);
  const names = parts.flatMap((part) => [...unzip(part.bytes).keys()]).filter((name) => name.endsWith('.md'));
  assert.deepEqual(names.sort(), Array.from({ length: count }, (_, index) => index + 1).filter((n) => n !== middle)
    .map((n) => `personal-rosa-${run}/${String(n)}.md`).sort());
});

void test('5001 documents become 5000: the second part is 409, not 404, until the new plan is used', async (t) => {
  await fill(t, 'sara', departedExportPartDocs + 1);
  await remove('sara');
  const plan = await planOf('sara');
  assert.equal((await getPart('sara', 1, plan)).status, 200);
  await raise(numbered('sara', 1));
  const gone = await getPart('sara', 2, plan);
  assert.deepEqual([gone.status, codeOf(gone)], [409, 'EXPORT_CHANGED']);
  assert.equal((await getPart('sara', 2, await planOf('sara'))).status, 404, 'with the new plan there is no second part');
});

void test('a document deleted between two parts: the second part is 409, and a new start has every document left', async (t) => {
  const count = departedExportPartDocs + 2;
  await fill(t, 'kim', count);
  await remove('kim');
  const plan = await planOf('kim');
  assert.equal((await getPart('kim', 1, plan)).status, 200);
  await sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${numbered('kim', 1)}`.execute(admin);
  const refused = await getPart('kim', 2, plan);
  assert.deepEqual([refused.status, codeOf(refused)], [409, 'EXPORT_CHANGED']);
  const again = await planOf('kim');
  const parts = [await getPart('kim', 1, again), await getPart('kim', 2, again)];
  assert.deepEqual(parts.map((part) => part.status), [200, 200]);
  const names = parts.flatMap((part) => [...unzip(part.bytes).keys()]).filter((name) => name.endsWith('.md'));
  assert.deepEqual(names.sort(), Array.from({ length: count - 1 }, (_, index) => `personal-kim-${run}/${String(index + 2)}.md`).sort());
});

void test('a document added between two parts: the second part is 409, and a new start has it too', async (t) => {
  const count = departedExportPartDocs + 1;
  await fill(t, 'liam', count);
  await remove('liam');
  const plan = await planOf('liam');
  assert.equal((await getPart('liam', 1, plan)).status, 200);
  // Only a member's folder takes new documents: they come back, one is added, and they leave again.
  await comeBack('liam');
  await personal('liam', 'added.md', 'FAKE added');
  await remove('liam');
  const refused = await getPart('liam', 2, plan);
  assert.deepEqual([refused.status, codeOf(refused)], [409, 'EXPORT_CHANGED']);
  const again = await planOf('liam');
  const parts = [await getPart('liam', 1, again), await getPart('liam', 2, again)];
  assert.deepEqual(parts.map((part) => part.status), [200, 200]);
  const names = parts.flatMap((part) => [...unzip(part.bytes).keys()]).filter((name) => name.endsWith('.md'));
  assert.deepEqual([names.length, new Set(names).size], [count + 1, count + 1]);
  assert.ok(names.includes(`personal-liam-${run}/added.md`));
});

void test('a document that a sync adds after they left is not given and not counted: the plan and the next part stay', async (t) => {
  await fill(t, 'mila', departedExportPartDocs + 1);
  await remove('mila');
  const plan = await planOf('mila');
  assert.equal((await getPart('mila', 1, plan)).status, 200);
  await personal('mila', 'added.md', 'FAKE ADDED LATER');
  const second = await getPart('mila', 2, plan);
  assert.equal(second.status, 200, second.bytes.toString());
  const files = unzip(second.bytes);
  assert.equal([...files.keys()].filter((name) => name.endsWith('.md')).length, 1);
  assert.ok(!files.has('not-included.txt'), 'it was never theirs, so it is not left out either');
  assert.ok(![...files.keys(), ...files.values()].join('\n').toLowerCase().includes('added'));
  assert.equal(await planOf('mila'), plan);
});

void test('a text that changes after they left changes neither the plan nor a part', async (t) => {
  await fill(t, 'tina', departedExportPartDocs + 1);
  await remove('tina');
  const plan = await planOf('tina');
  assert.equal((await getPart('tina', 1, plan)).status, 200);
  await rewrite(numbered('tina', 1), { title: 'FAKE LATER', body: 'FAKE LATER' });
  assert.equal(await planOf('tina'), plan);
  const [first, second] = [await getPart('tina', 1, plan), await getPart('tina', 2, plan)];
  assert.deepEqual([first.status, second.status, second.headers.get(departedExportHeaders.plan)], [200, 200, plan]);
  assert.ok(unzip(first.bytes).get(`personal-tina-${run}/1.md`)?.endsWith('\n\nFAKE 內容 1'));
});

void test('a name that changes after they left keeps the plan, a document held changes it: 409 for every part, and refused parts are not counted', async (t) => {
  await fill(t, 'uma', 3);
  await remove('uma');
  const plan = await planOf('uma');
  await rewrite(numbered('uma', 2), { path: `personal-uma-${run}/renamed.md` });
  assert.equal(await planOf('uma'), plan);
  await raise(numbered('uma', 3));
  for (let index = 0; index <= departedExportPartsPerHour; index += 1) {
    const refused = await getPart('uma', 1 + index % 2, plan);
    assert.deepEqual([refused.status, codeOf(refused)], [409, 'EXPORT_CHANGED']);
  }
  assert.deepEqual(await exportAudits('uma'), []);
  const response = await getPart('uma', 1, await planOf('uma'));
  assert.equal(response.status, 200, 'more refusals than parts in an hour, and still a part');
  assert.deepEqual([...unzip(response.bytes).keys()].filter((name) => name.endsWith('.md')),
    [1, 2].map((n) => `personal-uma-${run}/${String(n)}.md`));
});

void test('someone who may not export gets the same 404 with a wrong plan or none', async () => {
  const wrong = '0'.repeat(16);
  const usual = await call('carol', departedApiPaths.export(tenantId));
  assert.equal(usual.status, 404);
  for (const answer of [
    await getPart('carol', 1, wrong), await getPart('carol', 2, wrong), await getPart('carol', 2),
    await call('bob', departedApiPaths.export('tnt_kbdep_other_' + run, 2, wrong)),
  ]) {
    assert.equal(answer.status, 404);
    assert.equal(answer.bytes.toString(), usual.bytes.toString());
  }
});

void test('at most 150 requests in 10 minutes list the documents of one person, also refused ones; the list has its own', async (t) => {
  assert.deepEqual(departedExportLists, { requests: 150, minutes: 10 });
  await fill(t, 'vera', 1);
  await remove('vera');
  const answers: number[] = [];
  for (let index = 0; index < departedExportLists.requests; index += 1) answers.push((await getPart('vera', 2)).status);
  assert.deepEqual([...new Set(answers)], [409]);
  const refused = await getPart('vera', 1);
  assert.deepEqual([refused.status, codeOf(refused), refused.headers.get('retry-after')], [429, 'RATE_LIMITED', '600']);
  for (let index = 0; index < departedExportLists.requests; index += 1) assert.equal((await list('vera')).length, 1);
  const listed = await call('vera', departedApiPaths.list);
  assert.deepEqual([listed.status, listed.headers.get('retry-after')], [429, '600']);
  assert.deepEqual(await exportAudits('vera'), []);
});

void test('the database leaves out a document outside the personal space of the caller', async () => {
  const own = await personal('judy', 'mine.md', 'FAKE Judy');
  const carols = await personal('carol', 'for-judy.md', 'FAKE Carol 給 Judy', 'FAKE CAROL BODY');
  await share(carols, 'judy');
  const companyDoc = await doc(company, 'company-' + run, 'for-all.md', 'FAKE 公司文件', 'FAKE COMPANY BODY');
  // Viv left too, so whose folder it is is the only difference.
  const vivs = await personal('viv', 'mine.md', 'FAKE Viv', 'FAKE VIV BODY');
  for (const who of ['viv', 'judy'] as const) await remove(who);
  assert.deepEqual((await asDeparted('viv', exportIndex)).map((row) => row.id), [vivs], 'control: Viv is given it');
  const rows = await db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${people.judy.id}, true)`.execute(tx);
    return (await sql<{ path: string }>`select path
      from br_departed_export(${tenantId}, ${[own, carols, companyDoc, vivs]}::text[])`.execute(tx)).rows;
  });
  assert.deepEqual(rows.map((row) => row.path), ['personal-judy-' + run + '/mine.md']);
  assert.deepEqual((await asDeparted('judy', exportIndex)).map((row) => row.id), [own]);
});

/** `who` leaves this workspace with one personal document, and has a personal folder with two in a second workspace, the
 *  second of them held. They left that one too ('left': a frozen folder and the version of that moment, so only the
 *  workspace keeps it out) or are still a member of it ('member'). Only the rows matter there, not the people and the
 *  setup around them. */
async function inTwoWorkspaces(who: Who, second: 'left' | 'member') {
  const other = 'tnt_kbdep_' + who + '_' + run;
  const source = 'kbs_kbdep_' + who + '_' + run;
  const space = 'ksp_' + hex().slice(0, 24);
  const folder = 'personal-' + who + '-elsewhere';
  const elsewhere = 'kbd_kbdep_' + hex().slice(0, 16);
  const heldThere = 'kbd_kbdep_' + hex().slice(0, 16);
  const left = second === 'left';
  const own = await personal(who, 'mine.md', 'FAKE 這裡的文件');
  await admin.transaction().execute(async (tx) => {
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`insert into tenants (id, name) values (${other}, 'FAKE second workspace')`.execute(tx);
    if (left) await sql`insert into member_departures (tenant_id, user_id, left_at) values (${other}, ${people[who].id}, now())`.execute(tx);
    else await tx.insertInto('member').values({ id: randomUUID(), organizationId: other, userId: people[who].id, role: 'member',
      createdAt: new Date() }).execute();
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${source}, ${other}, 'FAKE', 'example/fake', 'main', ${people[who].id}, 60, ${people[who].id})`.execute(tx);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup, frozen_at)
      values (${space}, ${other}, ${source}, ${folder}, 'personal', ${people[who].id}, false,
        case when ${left}::boolean then now() end)`.execute(tx);
    for (const [id, name, level, held] of [[elsewhere, 'other.md', 'internal', false], [heldThere, 'above.md', 'secret', true]] as const) {
      await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev,
          held, departed_rev)
        values (${id}, ${other}, ${source}, ${space}, ${folder + '/' + name}, 'FAKE 別的工作區',
          'FAKE OTHER WORKSPACE BODY', ${level}, ${level}, ${commit}, 1, ${held}, case when ${left}::boolean then 1 end)`.execute(tx);
    }
    // No trigger runs here, so the version names its folder and level itself.
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit, declared_level, space_id)
      select tenant_id, id, rev, path, title, body, 'sync', now(), commit, declared_level, space_id from kb_docs
        where tenant_id = ${other}`.execute(tx);
    await sql`insert into kb_owner_allowances (tenant_id, doc_id, space_id, owner_id, level)
      values (${other}, ${elsewhere}, ${space}, ${people[who].id}, 'internal')`.execute(tx);
  });
  await remove(who);
  /** What the second workspace gives them: the control that nothing but the workspace keeps it out of the first. */
  const givenThere = () => asDeparted(who, async (tx) => ({
    listed: (await sql<{ id: string }>`select id from br_departed_export_index(${other})`.execute(tx)).rows.map((row) => row.id),
    given: (await sql<{ path: string }>`select path from br_departed_export(${other}, ${[own, elsewhere, heldThere]}::text[])`
      .execute(tx)).rows.map((row) => row.path),
    held: (await sql<{ n: number }>`select br_departed_export_held(${other}) as n`.execute(tx)).rows[0].n,
  }));
  /** The rows of the second workspace that leaving and coming back write: the folder, the versions, the allowance. */
  const rowsThere = async () => ({
    frozen: (await sql<{ at: string | null }>`select frozen_at::text as at from kb_spaces
      where tenant_id = ${other} and id = ${space}`.execute(admin)).rows[0].at,
    versions: (await sql<{ rev: number | null }>`select departed_rev as rev from kb_docs
      where tenant_id = ${other}`.execute(admin)).rows.map((row) => row.rev),
    allowances: (await sql<{ n: number }>`select count(*)::int as n from kb_owner_allowances
      where tenant_id = ${other}`.execute(admin)).rows[0].n,
  });
  const drop = () => admin.transaction().execute(async (tx) => {
    await sql`set local session_replication_role = replica`.execute(tx);
    await sql`delete from kb_owner_allowances where tenant_id = ${other}`.execute(tx);
    await sql`delete from kb_revisions where tenant_id = ${other}`.execute(tx);
    await sql`delete from kb_docs where tenant_id = ${other}`.execute(tx);
    await sql`delete from kb_spaces where tenant_id = ${other}`.execute(tx);
    await sql`delete from kb_sources where tenant_id = ${other}`.execute(tx);
    await sql`delete from member_departures where tenant_id = ${other}`.execute(tx);
    await sql`delete from "member" where "organizationId" = ${other}`.execute(tx);
    await sql`delete from tenants where id = ${other}`.execute(tx);
  });
  return { own, elsewhere, heldThere, control: { listed: [elsewhere], given: [folder + '/other.md'], held: 1 }, givenThere, rowsThere, drop };
}
/** The folder of `who` in this workspace is frozen, and the version its document was left with. */
const leftHere = async (who: Who, docId: string) => (await sql<{ frozen: boolean; rev: number | null }>`select
    s.frozen_at is not null as frozen, d.departed_rev as rev
  from kb_docs d join kb_spaces s on s.tenant_id = d.tenant_id and s.id = d.space_id
  where d.tenant_id = ${tenantId} and d.id = ${docId} and s.id = ${spaces[who]}`.execute(admin)).rows[0];

void test('the list of documents to export leaves out the personal documents the same person has in another workspace', async () => {
  const { own, control, givenThere, drop } = await inTwoWorkspaces('owen', 'left');
  try {
    assert.deepEqual((await asDeparted('owen', exportIndex)).map((row) => row.id), [own]);
    assert.deepEqual(await givenThere(), control, 'the other workspace gives its own, and only that');
  } finally {
    await drop();
  }
});

void test('the documents read for an export leave out a personal document the same person has in another workspace', async () => {
  const { own, elsewhere, heldThere, control, givenThere, drop } = await inTwoWorkspaces('pia', 'left');
  try {
    const docs = await asDeparted('pia', (tx) => exportDocs(tx, [own, elsewhere, heldThere]));
    assert.deepEqual(docs.map((row) => row.path), ['personal-pia-' + run + '/mine.md']);
    assert.deepEqual(await givenThere(), control, 'the other workspace gives its own, and only that');
  } finally {
    await drop();
  }
});

void test('the number held leaves out a personal document the same person has in another workspace', async () => {
  const { control, givenThere, drop } = await inTwoWorkspaces('lou', 'left');
  try {
    assert.deepEqual(await givenThere(), control, 'control: the other workspace counts its own');
    assert.equal(await asDeparted('lou', exportHeld), 0);
  } finally {
    await drop();
  }
});

void test('coming back to a workspace changes nothing in another one that the same person left', async () => {
  const { own, control, givenThere, rowsThere, drop } = await inTwoWorkspaces('max', 'left');
  try {
    const before = await rowsThere();
    assert.ok(before.frozen);
    assert.deepEqual(before.versions, [1, 1]);
    assert.deepEqual(await leftHere('max', own), { frozen: true, rev: 1 });
    await comeBack('max');
    assert.deepEqual(await leftHere('max', own), { frozen: false, rev: null }, 'control: they are back here');
    assert.deepEqual(await rowsThere(), before);
    assert.deepEqual(await givenThere(), control, 'the other workspace still gives the same');
  } finally {
    await drop();
  }
});

void test('leaving a workspace changes nothing in another one where the same person is a member, and being a member there opens nothing here', async () => {
  const { own, rowsThere, drop } = await inTwoWorkspaces('nia', 'member');
  try {
    assert.deepEqual(await leftHere('nia', own), { frozen: true, rev: 1 }, 'control: they left here');
    assert.deepEqual(await rowsThere(), { frozen: null, versions: [null, null], allowances: 1 });
    // The 365-day sweep drops the departure row; only someone who is a member of this workspace again gets the folder back.
    await sql`delete from member_departures where tenant_id = ${tenantId} and user_id = ${people.nia.id}`.execute(admin);
    assert.deepEqual(await leftHere('nia', own), { frozen: true, rev: 1 });
  } finally {
    await drop();
  }
});

void test('the export asks about the workspace it is for: a member of another one still exports here, and nothing there', async () => {
  const { own, givenThere, drop } = await inTwoWorkspaces('rita', 'member');
  try {
    assert.deepEqual((await asDeparted('rita', exportIndex)).map((row) => row.id), [own]);
    // They left here within the grace; that is no departure from the other one.
    await assert.rejects(givenThere(), { code: '42501' }, 'still a member there');
  } finally {
    await drop();
  }
});

void test('the database measures the title and the text of each document in bytes, before any text is read', async () => {
  const texts = { 'long-title.md': ['FAKE 長標題'.repeat(1000), 'x'], 'text.md': ['FAKE', '內文'.repeat(500)] } as const;
  for (const [path, [title, body]] of Object.entries(texts)) await personal('dora', path, title, body);
  await remove('dora');
  const index = await asDeparted('dora', exportIndex);
  assert.deepEqual(index.map((row) => [row.path, row.bytes]), Object.entries(texts).map(([path, [title, body]]) =>
    [`personal-dora-${run}/${path}`, Buffer.byteLength(title) + Buffer.byteLength(body)]));
});

void test('one part at a time per person: the next is refused until the first is sent or dropped', async () => {
  const path = departedApiPaths.export(tenantId);
  const get = () => app.request(path, { headers: { cookie: 'kbdep_user=' + people.bob.id } });
  const open = await get();
  assert.equal(open.status, 200);
  const busy = await get();
  assert.deepEqual([busy.status, busy.headers.get('retry-after')], [429, '5'], 'the first is not read yet');
  await open.body?.cancel();
  const again = await get();
  assert.equal(again.status, 200, 'dropped: free again');
  await again.arrayBuffer();
  assert.equal((await getPart('bob', 9, await planOf('bob'))).status, 404);
  const head = await app.request(path, { method: 'HEAD', headers: { cookie: 'kbdep_user=' + people.bob.id } });
  assert.equal(head.status, 404, 'HEAD makes no part');
  assert.equal((await call('bob', path)).status, 200, 'sent, refused and HEAD: free again');
});

void test('parts that two people keep open leave room for others; a full server answers 429 with Retry-After', async () => {
  const get = (who: Who) => app.request(departedApiPaths.export(tenantId), { headers: { cookie: 'kbdep_user=' + people[who].id } });
  const open: Response[] = [];
  for (const who of ['wes', 'xena', 'yuri', 'zoe', 'abel'] as const) await remove(who);
  try {
    for (const who of ['wes', 'xena'] as const) {
      const response = await get(who);
      open.push(response);
      assert.equal(response.status, 200, who);
      const second = await get(who);
      assert.deepEqual([second.status, second.headers.get('retry-after')], [429, '5'], who + ' has one place, not two');
    }
    for (const who of ['yuri', 'zoe'] as const) {
      const response = await get(who);
      open.push(response);
      assert.equal(response.status, 200, who + ' is not kept out by the first two');
    }
    const full = await get('abel');
    assert.deepEqual([full.status, full.headers.get('retry-after')], [429, '5'], 'the server is full');
    assert.deepEqual(await exportAudits('abel'), [], 'refused: no part, no record');
    await open[0].body?.cancel();
    assert.equal((await call('abel', departedApiPaths.export(tenantId))).status, 200, 'one place is free again');
  } finally {
    for (const response of open) await response.body?.cancel();
  }
});

void test('one person has one document list made at a time, for the page and for a part together', async () => {
  await remove('eli');
  const one = openDb(url, undefined, { max: 1 });
  const routes = exportsWith({ db: one });
  const paths = [departedApiPaths.list, departedApiPaths.export(tenantId)];
  try {
    for (const first of paths) {
      // The only connection is in use: the first request has its place and waits; the next ones are refused without waiting.
      const holder = await one.startTransaction().execute();
      const waiting = ask(routes, 'eli', first);
      try {
        await delay(1);
        for (const next of paths) {
          const refused = await ask(routes, 'eli', next);
          assert.deepEqual([refused.status, refused.retry], [429, '5'], `${next} while ${first} waits`);
        }
      } finally {
        await holder.rollback().execute();
      }
      assert.equal((await waiting).status, 200, first);
    }
    for (const path of paths) assert.equal((await ask(routes, 'eli', path)).status, 200, path + ': free again');
  } finally {
    await one.destroy();
  }
});

void test('two document lists are made at a time, for the page and for parts together; the next person gets 429 until one is done', async () => {
  for (const who of ['finn', 'gus', 'hana'] as const) await remove(who);
  const one = openDb(url, undefined, { max: 1 });
  const routes = exportsWith({ db: one });
  const paths = [departedApiPaths.list, departedApiPaths.export(tenantId)];
  try {
    const holder = await one.startTransaction().execute();
    const waiting = [ask(routes, 'finn', paths[0]), ask(routes, 'gus', paths[1])];
    try {
      await delay(1);
      for (const path of paths) {
        const refused = await ask(routes, 'hana', path);
        assert.deepEqual([refused.status, refused.retry], [429, '5'], path);
      }
    } finally {
      await holder.rollback().execute();
    }
    assert.deepEqual((await Promise.all(waiting)).map((answer) => answer.status), [200, 200]);
    for (const path of paths) assert.equal((await ask(routes, 'hana', path)).status, 200, path + ': free again');
  } finally {
    await one.destroy();
  }
});

void test('a refused part gives its place for the document list back: 404, 409 and 429', async () => {
  const routes = exportsWith({});
  const refused = async (who: Who, path: string, status: number) => {
    assert.equal((await ask(routes, who, path)).status, status, path);
    assert.equal((await ask(routes, who, departedApiPaths.list)).status, 200, `the list after a ${String(status)}`);
  };
  await refused('carol', departedApiPaths.export(tenantId), 404);
  await refused('hana', departedApiPaths.export(tenantId, 1, '0'.repeat(16)), 409);
  await refused('hana', departedApiPaths.export(tenantId, 9, await planOf('hana')), 404);
  const open = await routes.request(departedApiPaths.export(tenantId), { headers: { cookie: 'kbdep_user=' + people.hana.id } });
  try {
    assert.equal(open.status, 200);
    await refused('hana', departedApiPaths.export(tenantId), 429);
  } finally {
    await open.body?.cancel();
  }
});

void test('a part that is being built leaves the place for the document list to others', async () => {
  const during: number[] = [];
  const routes = exportsWith({ audit: { record: async (tx: DbTransaction, input: AuditInput) => {
    during.push((await ask(routes, 'hana', departedApiPaths.list)).status);
    await audit.record(tx, input);
  } } });
  assert.equal((await ask(routes, 'hana', departedApiPaths.export(tenantId))).status, 200);
  assert.deepEqual(during, [200]);
});

void test('a document list that is stuck is cut off when its minute is up; its place and its connection are free again', async () => {
  await remove('iris');
  const one = openDb(url, undefined, { max: 1 });
  try {
    for (const path of [departedApiPaths.list, departedApiPaths.export(tenantId)]) {
      // 300 ms of the minute are left when the first statement starts.
      const routes = exportsWith({ db: one, now: clock(0, minute - 300) });
      const holder = await admin.startTransaction().execute();
      try {
        await sql`lock table member_departures in access exclusive mode`.execute(holder);
        const stuck = await ask(routes, 'iris', path);
        assert.deepEqual([stuck.status, stuck.type?.split(';')[0]], [500, 'application/json'], path);
      } finally {
        await holder.rollback().execute();
      }
      assert.equal((await ask(routes, 'iris', path)).status, 200, path + ': the next try');
    }
    assert.equal((await exportAudits('iris')).length, 1, 'the one that was given');
  } finally {
    await one.destroy();
  }
});

void test('the minute of a document list is for all workspaces together', async () => {
  const other = 'tnt_kbdep_' + run;
  await sql`insert into tenants (id, name) values (${other}, 'FAKE second workspace')`.execute(admin);
  await sql`insert into member_departures (tenant_id, user_id, left_at) values (${other}, ${people.iris.id}, now())`.execute(admin);
  try {
    // The clock is read at the start, before the workspaces are asked for, and before each of the two.
    const routes = exportsWith({ now: clock(0, 0, minute - 10_000, minute) });
    assert.equal((await ask(routes, 'iris', departedApiPaths.list)).status, 500, 'nothing is left for the second');
    assert.equal((await ask(routes, 'iris', departedApiPaths.list)).status, 200, 'the place is free again');
    const quick = await ask(exportsWith({ now: clock(0, 0, minute - 20_000, minute - 10_000) }), 'iris', departedApiPaths.list);
    assert.equal(quick.status, 200);
    assert.equal(departedTenants.parse(JSON.parse(quick.text)).items.length, 2);
  } finally {
    await sql`delete from member_departures where tenant_id = ${other}`.execute(admin);
  }
});

void test('a part that takes more than 5 minutes to build is not given and not recorded, and gives its place back', async (t) => {
  // Two reads: a batch holds 200 documents.
  await fill(t, 'jude', 201);
  await remove('jude');
  const path = departedApiPaths.export(tenantId);
  // The clock is read twice for the list, once when the part starts, and after each read.
  const routes = exportsWith({ now: clock(0, 0, 0, 4 * minute, 5 * minute + 1) });
  const late = await ask(routes, 'jude', path);
  assert.deepEqual([late.status, late.type?.split(';')[0]], [500, 'application/json']);
  assert.deepEqual(await exportAudits('jude'), []);
  assert.equal((await ask(routes, 'jude', path)).status, 200, 'the place is free again');
  const inTime = exportsWith({ now: clock(0, 0, 0, 4 * minute, 5 * minute) });
  assert.equal((await ask(inTime, 'jude', path)).status, 200);
  assert.equal((await exportAudits('jude')).length, 2);
});

void test('the record is kept and the transaction is over before a part is sent', async () => {
  await remove('cleo');
  const one = openDb(url, undefined, { max: 1 });
  const routes = departedRoutes({ db: one, audit, resolveUser: () => Promise.resolve(people.cleo.id) });
  const response = await routes.request(`/${tenantId}/export`);
  try {
    assert.equal(response.status, 200);
    // Nothing of the part is read yet, and the only connection serves another query.
    const next = await Promise.race([sql<{ n: number }>`select 1 as n`.execute(one).then(({ rows }) => rows[0].n),
      delay(5000, 'the connection is still in use', { ref: false })]);
    assert.equal(next, 1);
    assert.equal((await exportAudits('cleo')).length, 1);
  } finally {
    await response.body?.cancel();
    await one.destroy();
  }
});

void test('a statement that is stuck fails the part after a time limit, and the next try gets one', async () => {
  let stuck = true;
  let limit: string | undefined;
  const slowAudit = { record: async (tx: DbTransaction, input: AuditInput) => {
    if (stuck) {
      limit = (await sql<{ value: string }>`select current_setting('statement_timeout') as value`.execute(tx)).rows[0].value;
      await sql`select set_config('statement_timeout', '50', true)`.execute(tx);
      await sql`select pg_sleep(20)`.execute(tx);
    }
    await audit.record(tx, input);
  } };
  const slow = createApp(db, () => Promise.resolve(null), slowAudit, {
    rateLimits: relaxed(), authzSync: sync, resolveUser: () => Promise.resolve(people.cleo.id),
  });
  const refused = await slow.request(departedApiPaths.export(tenantId));
  assert.deepEqual([refused.status, refused.headers.get('content-disposition')], [500, null]);
  assert.equal(limit, '1min');
  stuck = false;
  const response = await slow.request(departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, 'the place is free again');
  await response.arrayBuffer();
});

void test('a part has a whole minute for each statement, also after its document list used up most of its own', async () => {
  await personal('nell', 'one.md', 'FAKE Nell');
  await remove('nell');
  let limit: string | undefined;
  const timedAudit = { record: async (tx: DbTransaction, input: AuditInput) => {
    limit = (await sql<{ value: string }>`select current_setting('statement_timeout') as value`.execute(tx)).rows[0].value;
    // Longer than the second the list has left, far shorter than the minute of a part.
    await sql`select pg_sleep(1.5)`.execute(tx);
    await audit.record(tx, input);
  } };
  // The clock is read twice for the list: 59 s of its minute are gone when its statement starts, so it gets 1 s.
  // Then once when the part starts and after each read, always at that time: the part itself takes no time.
  const routes = exportsWith({ audit: timedAudit, now: clock(0, 59_000) });
  const response = await ask(routes, 'nell', departedApiPaths.export(tenantId));
  assert.deepEqual([response.status, limit], [200, '1min'], response.text.slice(0, 200));
  assert.equal((await exportAudits('nell')).length, 1);
});

void test('the part is sent whole, and breaks off when it takes too long', async () => {
  let done = 0;
  const archive = Buffer.alloc(600 * 1024, 7);
  const body = sentBody(archive, () => { done += 1; });
  assert.deepEqual(Buffer.from(await new Response(body).arrayBuffer()), archive);
  assert.equal(done, 1);
  // Nothing reads it, so only its time limit ends it. Without one it would stay open for good: the test waits 2 s of its
  // own, then fails, and drops the part so that nothing is left behind for the tests after it.
  const slow = sentBody(archive, () => { done += 1; }, 1).getReader();
  let waiting: NodeJS.Timeout | undefined;
  const stillOpen = new Promise<'still open'>((resolve) => { waiting = setTimeout(() => { resolve('still open'); }, 2000); });
  try {
    const ended = await Promise.race([slow.closed.then(() => 'closed', (error: unknown) => error), stillOpen]);
    if (ended === 'still open') assert.fail('no time limit: the part was still open 2 s after its 1 ms ran out');
    assert.ok(ended instanceof Error, 'the part breaks off with an error, not as if it were sent');
    assert.match(ended.message, /sent too slowly/);
  } finally {
    clearTimeout(waiting);
    await slow.cancel().catch(() => undefined);
  }
  assert.equal(done, 2, 'the slot is free');
});

void test('a document held after the list was made stops the part; the next try leaves it out and counts it', async () => {
  const folder = 'personal-nora-' + run;
  await personal('nora', 'a.md', 'FAKE a');
  // The last one: without it the paths of the others still match, only the number of documents tells.
  const last = await personal('nora', 'b.md', 'FAKE b');
  await remove('nora');
  await assert.rejects(asDeparted('nora', async (tx) => {
    const index = await exportIndex(tx);
    assert.deepEqual(index.map((row) => row.path), [folder + '/a.md', folder + '/b.md']);
    await raise(last);
    return buildExportPart({ plan: exportPlan(index, exportLimits), held: 0, number: 1, now: new Date(),
      read: (from, count) => exportDocs(tx, index.slice(from, from + count).map((row) => row.id)) });
  }), /changed while reading/);

  const response = await call('nora', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes);
  assert.deepEqual([...files.keys()], [infoFile, 'not-included.txt', folder + '/a.md']);
  assert.ok(files.get('not-included.txt')?.includes('共有 1 篇文件'));
});

void test('the database gives no held document, also when asked for it by id', async () => {
  const own = await personal('olga', 'mine.md', 'FAKE mine');
  const above = await personal('olga', 'above.md', 'FAKE above', 'FAKE ABOVE BODY');
  const raised = await personal('olga', 'raised-before.md', 'FAKE raised', 'FAKE RAISED BODY');
  await raise(raised);
  await remove('olga');
  const read = (tx: DbTransaction) => exportDocs(tx, [own, above, raised]);
  const folder = 'personal-olga-' + run;
  assert.deepEqual((await asDeparted('olga', read)).map((row) => row.path), [folder + '/above.md', folder + '/mine.md'],
    'control: the mark is the only difference');
  await raise(above);
  assert.deepEqual((await asDeparted('olga', read)).map((row) => row.path), [folder + '/mine.md']);
  assert.deepEqual((await asDeparted('olga', exportIndex)).map((row) => row.id), [own]);
});

void test('the database gives no document of a folder that is not set up, also when asked for it by id', async () => {
  const own = await personal('pete', 'mine.md', 'FAKE mine');
  await raise(await personal('pete', 'above.md', 'FAKE above'));
  await remove('pete');
  const index = async () => (await asDeparted('pete', exportIndex)).map((row) => row.id);
  const read = async () => (await asDeparted('pete', (tx) => exportDocs(tx, [own]))).map((row) => row.path);
  const path = 'personal-pete-' + run + '/mine.md';
  assert.deepEqual([await index(), await read()], [[own], [path]], 'control: set up, both give it');
  assert.equal(await asDeparted('pete', exportHeld), 1);
  await sql`update kb_spaces set awaiting_setup = true where tenant_id = ${tenantId} and id = ${spaces.pete}`.execute(admin);
  assert.deepEqual(await index(), [], 'the list');
  assert.deepEqual(await read(), [], 'the texts');
  assert.equal(await asDeparted('pete', exportHeld), 0, 'the number held');
});

// ---- The version of the moment they left (migration 201) -------------------------------------------------------------

void test('what changes after they left is not theirs: name, title, text, level and time are those of the moment they left', async () => {
  const folder = 'personal-otis-' + run;
  const id = await personal('otis', 'plan.md', 'FAKE 舊標題', 'FAKE 舊內文');
  await remove('otis');
  const before = await asDeparted('otis', exportIndex);
  const { created_at: written } = (await sql<{ created_at: Date }>`select created_at from kb_revisions
    where tenant_id = ${tenantId} and doc_id = ${id} and rev = 1`.execute(admin)).rows[0];
  await rewrite(id, { path: folder + '/later.md', title: 'FAKE LATER TITLE', body: 'FAKE LATER BODY', level: 'public' });
  // Leaving written down once more (br_remove_member_rows updates the row that is there) sets no newer version.
  await sql`update member_departures set left_at = left_at where tenant_id = ${tenantId} and user_id = ${people.otis.id}`.execute(admin);

  const days = new Map<string, string>();
  const response = await call('otis', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes, days);
  assert.deepEqual([...files.keys()], [infoFile, folder + '/plan.md']);
  assert.equal(files.get(folder + '/plan.md'), '---\ntitle: "FAKE 舊標題"\nclassification: "internal"\nupdated_at: "'
    + written.toISOString() + '"\n---\n\nFAKE 舊內文');
  assert.equal(days.get(folder + '/plan.md'), [written.getFullYear(), written.getMonth() + 1, written.getDate()].join('-'));
  assert.deepEqual(await asDeparted('otis', exportIndex), before, 'the name and the size in the list too');
});

void test('what others do later changes nothing for who left before: someone else leaves, and comes back', async () => {
  const plan = await personal('ada', 'plan.md', 'FAKE Ada', 'FAKE 離職那天的內文');
  const bens = await personal('ben', 'above.md', 'FAKE Ben');
  const stays = await personal('alice', 'stays.md', 'FAKE Alice');
  await raise(bens);
  await remove('ada');
  await rewrite(plan, { title: 'FAKE LATER', body: 'FAKE LATER BODY' });
  const added = await personal('ada', 'added.md', 'FAKE ADDED', 'FAKE ADDED BODY');
  const versions = async () => {
    const { rows } = await sql<{ id: string; rev: number | null }>`select id, departed_rev as rev from kb_docs
      where tenant_id = ${tenantId} and id in (${plan}, ${added}, ${bens}, ${stays})`.execute(admin);
    return [plan, added, bens, stays].map((id) => rows.find((row) => row.id === id)?.rev);
  };
  const adas = async () => ({
    listed: (await asDeparted('ada', exportIndex)).map((row) => row.id),
    given: (await asDeparted('ada', (tx) => exportDocs(tx, [plan, added, bens, stays]))).map((row) => row.body),
    held: await asDeparted('ada', exportHeld),
  });
  const thatDay = { listed: [plan], given: ['FAKE 離職那天的內文'], held: 0 };
  assert.deepEqual([await versions(), await adas()], [[1, null, null, null], thatDay]);

  await remove('ben');
  assert.deepEqual([await versions(), await adas()], [[1, null, 1, null], thatDay], 'Ben left; Alice, who stays, has no version');
  assert.equal(await asDeparted('ben', exportHeld), 1, 'control: Ben has one held, and it is not counted for Ada');
  await comeBack('ben');
  assert.deepEqual([await versions(), await adas()], [[1, null, null, null], thatDay], 'Ben is back');
});

void test('every personal folder of the person is given as it was when they left', async () => {
  const [second, folder] = ['ksp_' + hex().slice(0, 24), 'personal-zara-second-' + run];
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
    values (${second}, ${tenantId}, ${sourceId}, ${folder}, 'personal', ${people.zara.id}, true)`.execute(admin);
  await openSpaces(admin, tenantId, [second]);
  const ids = [await personal('zara', 'one.md', 'FAKE one', 'FAKE 一'), await doc(second, folder, 'two.md', 'FAKE two', 'FAKE 二')];
  await remove('zara');
  for (const id of ids) await rewrite(id, { body: 'FAKE LATER' });
  assert.deepEqual((await asDeparted('zara', (tx) => exportDocs(tx, ids))).map((row) => [row.path, row.body]),
    [['personal-zara-' + run + '/one.md', 'FAKE 一'], [folder + '/two.md', 'FAKE 二']]);
  assert.equal((await asDeparted('zara', exportIndex)).length, 2);
});

void test('a document that a sync renamed and raised above them before they left is not given under its old name, and is counted', async () => {
  const kb = new KbService(db, sync, () => undefined);
  const folder = 'personal-theo-' + run;
  const alice = { tenantId, userId: people.alice.id }, bridge = 'brg_kbdep_' + hex().slice(0, 16);
  const file = (level: string, text: string) => '---\nclassification: ' + level + '\n---\n\n# FAKE Theo\n\n' + text + '\n';
  /** One whole run of the source, as Alice's Bridge brings it. */
  const synced = async (round: string, changes: Parameters<typeof kb.applyChanges>[4]) => {
    const runId = 'kbr_kbdep_' + hex().slice(0, 16), head = round.repeat(40);
    await sql`insert into kb_sync_runs (id, tenant_id, source_id, trigger, status)
      values (${runId}, ${tenantId}, ${sourceId}, 'schedule', 'queued')`.execute(admin);
    assert.equal((await kb.claim(alice, bridge))?.run_id, runId);
    assert.equal(await kb.applyChanges(alice, bridge, runId, head, changes), changes.length);
    assert.equal(await kb.complete(alice, bridge, runId, 'succeeded', head, null), true);
  };
  const docs = async () => (await sql<{ id: string; path: string; held: boolean }>`select id, path, held from kb_docs
    where tenant_id = ${tenantId} and space_id = ${spaces.theo} order by path`.execute(admin)).rows;

  await synced('1', [{ op: 'upsert', path: folder + '/mine.md', content: file('internal', 'FAKE MINE') },
    { op: 'upsert', path: folder + '/old-name.md', content: file('internal', 'FAKE OLD BODY') }]);
  const [mine, renamed] = await docs();
  assert.deepEqual([mine, renamed].map(({ path, held }) => [path, held]),
    [[folder + '/mine.md', false], [folder + '/old-name.md', false]], 'control: both are theirs');
  await synced('2', [{ op: 'rename', from: folder + '/old-name.md', path: folder + '/raised-name.md',
    content: file('secret', 'FAKE NEW BODY') }]);
  assert.deepEqual(await docs(), [mine, { id: renamed.id, path: folder + '/raised-name.md', held: true }],
    'the same document, held before they leave');

  await remove('theo');
  assert.deepEqual((await asDeparted('theo', exportIndex)).map((row) => row.id), [mine.id]);
  assert.deepEqual((await asDeparted('theo', (tx) => exportDocs(tx, [mine.id, renamed.id]))).map((row) => row.path), [folder + '/mine.md']);
  assert.equal(await asDeparted('theo', exportHeld), 1);
  const response = await call('theo', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes);
  assert.deepEqual([...files.keys()].sort(), [infoFile, 'not-included.txt', folder + '/mine.md']);
  assert.ok(files.get('not-included.txt')?.startsWith('這次匯出共有 1 篇文件'));
  const all = [...files.keys(), ...files.values()].join('\n');
  assert.ok(!['old-name', 'raised-name', 'OLD BODY', 'NEW BODY'].some((word) => all.includes(word)), 'neither name and no text');
});

void test('a document that rose above them after they left stays back when it is lowered again, and is counted', async () => {
  const id = await personal('rex', 'mine.md', 'FAKE Rex');
  await remove('rex');
  await rewrite(id, { level: 'secret' });
  await rewrite(id, { level: 'internal' });
  assert.deepEqual([await asDeparted('rex', exportIndex), await asDeparted('rex', (tx) => exportDocs(tx, [id]))], [[], []]);
  assert.equal(await asDeparted('rex', exportHeld), 1);
});

void test('a document deleted after they left and added again under the same name is another document: not given, not counted', async () => {
  const gone = await personal('sven', 'same.md', 'FAKE Sven');
  await remove('sven');
  await sql`delete from kb_docs where tenant_id = ${tenantId} and id = ${gone}`.execute(admin);
  const added = await personal('sven', 'same.md', 'FAKE Sven', 'FAKE ADDED BODY');
  assert.deepEqual([await asDeparted('sven', exportIndex), await asDeparted('sven', (tx) => exportDocs(tx, [gone, added]))], [[], []]);
  assert.equal(await asDeparted('sven', exportHeld), 0);
});

void test('documents that were archived or in the trash when they left are given', async () => {
  const [archived, trashed] = [await personal('tess', 'archived.md', 'FAKE a'), await personal('tess', 'trashed.md', 'FAKE t')];
  await sql`update kb_docs set archived = true where tenant_id = ${tenantId} and id = ${archived}`.execute(admin);
  await sql`update kb_docs set trashed_at = now(), trashed_by = ${people.tess.id}
    where tenant_id = ${tenantId} and id = ${trashed}`.execute(admin);
  await remove('tess');
  assert.deepEqual((await asDeparted('tess', exportIndex)).map((row) => row.id), [archived, trashed]);
  assert.equal((await asDeparted('tess', (tx) => exportDocs(tx, [archived, trashed]))).length, 2);
});

void test('a folder that is not frozen gives nothing, also when its documents still have the version of a departure', async () => {
  const own = await personal('uli', 'mine.md', 'FAKE mine');
  await raise(await personal('uli', 'above.md', 'FAKE above'));
  await remove('uli');
  const given = async () => [(await asDeparted('uli', exportIndex)).length, (await asDeparted('uli', (tx) => exportDocs(tx, [own]))).length,
    await asDeparted('uli', exportHeld)];
  assert.deepEqual(await given(), [1, 1, 1], 'control: frozen');
  await sql`update kb_spaces set frozen_at = null where tenant_id = ${tenantId} and id = ${spaces.uli}`.execute(admin);
  assert.deepEqual(await given(), [0, 0, 0]);
});

void test('the sync writer may not choose the version: only leaving and coming back set it', async () => {
  const folder = 'personal-walt-' + run;
  const id = await personal('walt', 'mine.md', 'FAKE Walt');
  const refused = { code: '42501', message: /departed_rev is set by leaving and coming back only/ };
  const update = (rev: number | null) => withKbSync(db, tenantId, (tx) => sql`update kb_docs set title = title, departed_rev = ${rev}
    where tenant_id = ${tenantId} and id = ${id}`.execute(tx));
  const insert = (rev: number | null) => withKbSync(db, tenantId, (tx) => sql`insert into kb_docs
      (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, departed_rev)
    values (${'kbd_kbdep_' + hex().slice(0, 16)}, ${tenantId}, ${sourceId}, ${spaces.walt}, ${folder + '/' + hex() + '.md'}, 'FAKE', '',
      'internal', 'internal', ${commit}, ${rev})`.execute(tx));
  assert.deepEqual([(await update(null)).numAffectedRows, (await insert(null)).numAffectedRows], [1n, 1n],
    'control: the role writes the rest of the document');
  await assert.rejects(update(1), refused, 'a version set');
  await assert.rejects(insert(1), refused, 'a document added with one');
  await remove('walt');
  await assert.rejects(update(null), refused, 'a version taken away');
});

void test('migration 201 stops when the functions it replaces are not there yet', async () => {
  const migration = readFileSync(new URL('../migrations/201-kb-departed-export-version.sql', import.meta.url), 'utf8');
  const check = /^DO \$\$ BEGIN[\s\S]*?^END \$\$;$/m.exec(migration)?.[0];
  assert.ok(check, 'migration 201 looks before it starts');
  const after = (change: string) => admin.transaction().execute(async (tx) => {
    await sql.raw(change).execute(tx);
    await sql.raw(check).execute(tx);
    throw new Error('the check passed');
  });
  await assert.rejects(after('select 1'), /the check passed/, 'control: all of them are there');
  for (const [change, first] of [
    ['alter table kb_docs rename column held to held_before', 198],
    ['alter function br_kb_recheck_space(text, text) rename to br_kb_recheck_before', 198],
    ['alter function br_departed_export_held(text) rename to br_departed_held_before', 198],
    ['alter function br_departed_export_check(text) rename to br_departed_check_before', 199],
    ['alter function br_departed_export_index(text) rename to br_departed_index_before', 199],
    ['alter function br_departed_export(text, text[]) rename to br_departed_before', 199],
  ] as const) {
    await assert.rejects(after(change), new RegExp(`migration ${String(first)} \\(.*\\) must run before 201`), change);
  }
});

void test('nothing but held documents: one part that says so', async () => {
  const above = await personal('quin', 'above.md', 'FAKE above title', 'FAKE ABOVE BODY');
  await raise(above);
  await remove('quin');
  const [item] = await list('quin');
  assert.deepEqual([item.part_count, item.doc_count], [1, 0]);
  const response = await call('quin', departedApiPaths.export(tenantId));
  assert.equal(response.status, 200, response.bytes.toString());
  const files = unzip(response.bytes);
  assert.deepEqual([...files.keys()], [infoFile, 'not-included.txt']);
  assert.ok(files.get('not-included.txt')?.includes('共有 1 篇文件'));
  assert.deepEqual((await exportAudits('quin')).map((row) => row.metadata),
    [{ doc_count: 0, bytes: response.bytes.length, part: 1, part_count: 1 }]);
});

void test('only the API role runs the export functions, and nobody runs the check on its own', async () => {
  const { rows } = await sql<{ name: string; api: boolean; everyone: boolean }>`
    select p.oid::regprocedure::text as name, has_function_privilege('brain_ripple_app', p.oid, 'execute') as api,
        exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          where a.grantee = 0 and a.privilege_type = 'EXECUTE') as everyone
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'br\\_departed\\_export%'
      order by p.proname`.execute(admin);
  assert.deepEqual(rows, [
    { name: 'br_departed_export(text,text[])', api: true, everyone: false },
    { name: 'br_departed_export_check(text)', api: false, everyone: false },
    { name: 'br_departed_export_held(text)', api: true, everyone: false },
    { name: 'br_departed_export_index(text)', api: true, everyone: false },
  ]);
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
  assert.deepEqual([...unzip(exported.bytes).keys()], [infoFile, 'personal-gina-' + run + '/mine.md']);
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
  assert.deepEqual([...unzip(exported.bytes).keys()], [infoFile, 'personal-ivy-' + run + '/mine.md']);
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
  await personal('omar', 'mine.md', 'FAKE Omar 的文件');
  await linkGoogle('omar');
  const server = realServer(t);
  await remove('omar');
  const cookie = await server.login('omar');
  assert.ok(cookie);
  const path = departedApiPaths.export(tenantId);
  const others: Record<string, string>[] = [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' },
    { origin: 'https://outside.example' }, { origin: 'null' }];
  // HEAD reaches the same handler, which counts only GET. The GETs alone are more than one person has, for the document
  // list and for the parts.
  for (let tries = 0; tries <= Math.max(departedExportLists.requests, departedExportPartsPerHour); tries += others.length) {
    for (const method of ['GET', 'HEAD']) {
      for (const headers of others) assert.equal((await server.get(path, cookie, headers, method)).status, 403, method + JSON.stringify(headers));
    }
  }
  assert.equal((await server.get(path.replace('departed', '%64eparted'), cookie, others[0])).status, 403, 'the same path, written otherwise');
  assert.deepEqual(await exportAudits('omar'), []);
  // A link on our own page, the address bar, and a client that is no browser.
  const own: Record<string, string>[] = [{ 'sec-fetch-site': 'same-origin' }, { 'sec-fetch-site': 'none' }, {}];
  for (const headers of own) {
    assert.equal((await server.get(path, cookie, headers)).status, 200, JSON.stringify(headers));
  }
  assert.equal((await exportAudits('omar')).length, own.length);
});
