import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { storeName } from '@brain-ripple/authz';
import { kbImportPreview, kbImportStale, kbImportUnconfirmed } from '@brain-ripple/contracts/kb';
import type { KbImportItemKind, KbImportPreview } from '@brain-ripple/contracts/kb';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import { openDb } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { asApp, KbService, withKb, withKbSync } from '../src/kb.ts';
import { replaceSourceAcls } from '../src/kb-source-acl.ts';
import type { SourceAcl, SourceAclEntry } from '../src/kb-source-acl.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fgaTestOptions, settled, TestAuthzSync } from './fga-test.ts';
import { fakeSourceEmailKey, previewingMemoryAuthz } from './kb-space-fixture.ts';
import { patientFga, pushed, trouble } from './patient-fga.ts';

/**
 * A fake company with folders that wait for their first setting, for the tests of the preview. The tests of one file run
 * one after another in the same company, and each puts back the people it changes.
 */
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
export const db = openDb(url);
export const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
/** For tests of what only the real permission service does. CI always has one. */
export const needsFga = { skip: !fgaUrl && 'OPENFGA_TEST_URL is not set' };

export const hex = (length: number) => (randomUUID() + randomUUID()).replaceAll('-', '').slice(0, length);
export const run = hex(8);
export const tenantId = 'tnt_preview_' + run;
const domain = 'firma-' + run + '.test';
const person = (who: string, name: string, tier: Tier, at = domain) =>
  ({ id: 'usr_preview_' + who + '_' + run, name, tier, email: who + '.' + run + '@' + at });
export const people = {
  // The first core member is the workspace admin.
  boss: person('boss', '陳管理', 'core'),
  alice: person('alice', '林核心', 'core'),
  bob: person('bob', '張內圈', 'inner'),
  /** Of another company whose domain only ends like ours. */
  dave: person('dave', '周他域', 'inner', 'evil-' + domain),
  carol: person('carol', '李外圈', 'outer'),
  gina: person('gina', '吳訪客', 'guest'),
};
export type Who = keyof typeof people;
export const everyone = Object.keys(people) as Who[];
export const as = (who: Who) => ({ tenantId, userId: people[who].id });
export const companyDomain = domain;

// ---- The permission service, behind a proxy that can lose a batch of questions or one answer -------------------------
interface BatchBody { checks: { correlation_id: string; contextual_tuples?: { tuple_keys: unknown[] } }[] }
export const batches = {
  /** What becomes of one batch: nothing (undefined), answered with an error, or answered without its first answer. The
   *  batch is held while it decides. */
  fault: undefined as ((body: BatchBody) => Promise<'fail' | 'drop' | undefined>) | undefined,
  asked: [] as { checks: number; tuples: number }[],
};
const proxy = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => void (async () => {
    const body = Buffer.concat(chunks);
    const batch = req.url?.endsWith('/batch-check') ? JSON.parse(body.toString()) as BatchBody : undefined;
    const fault = batch && await batches.fault?.(batch);
    if (batch) {
      batches.asked.push({ checks: batch.checks.length,
        tuples: batch.checks.reduce((sum, check) => sum + (check.contextual_tuples?.tuple_keys.length ?? 0), 0) });
    }
    if (fault === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"code":"internal_error","message":"injected"}');
      return;
    }
    const answer = await fetch(String(fgaUrl) + (req.url ?? ''), { method: req.method,
      headers: { 'content-type': 'application/json', authorization: req.headers.authorization ?? '' },
      ...(body.length > 0 ? { body } : {}) });
    let text = await answer.text();
    if (fault === 'drop') {
      const { result, ...rest } = JSON.parse(text) as { result: Record<string, unknown> };
      const [, ...kept] = Object.entries(result);
      text = JSON.stringify({ ...rest, result: Object.fromEntries(kept) });
    }
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(text);
  })().catch(() => { res.destroy(); }));
});
// Keep idle connections open: the SDK reuses them, and one that closes as it is reused fails with ECONNRESET.
proxy.keepAliveTimeout = 0;
await new Promise<void>((resolve) => { proxy.listen(0, '127.0.0.1', resolve); });
const proxyUrl = 'http://127.0.0.1:' + String((proxy.address() as AddressInfo).port);

export const sync = new TestAuthzSync(db, fgaUrl ? patientFga({ apiUrl: proxyUrl, ...fgaTestOptions })
  : previewingMemoryAuthz(), (message) => { trouble.note(message); });
export const kb = new KbService(db, sync, () => undefined);

// ---- The API ---------------------------------------------------------------------------------------------------------
type AppOptions = NonNullable<Parameters<typeof createApp>[3]>;
/** The cookie is who it is and, after a semicolon, which of their sessions. */
export const appWith = (options: Partial<AppOptions>) => createApp(db, (request) => {
  const [userId] = (request.headers.get('cookie') ?? '').split(';');
  return Promise.resolve(Object.values(people).some(({ id }) => id === userId) ? { tenantId, userId } : null);
}, audit, { authzSync: sync, kb, bridgeTokenPepper: 'test-pepper-' + run, sourceEmailHmacKey: fakeSourceEmailKey,
  rateLimits: { importPreview: slidingWindowLimiter(1000, 1000) },
  orchestrator: new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined }), ...options });
type App = ReturnType<typeof appWith>;
const app = appWith({});

export interface Answer { status: number; text: string; json: unknown }
export async function call(who: Who, path: string, body?: object, { method = body ? 'POST' : 'GET', through = app, session = 'one' }:
  { method?: string; through?: App; session?: string } = {}): Promise<Answer> {
  const response = await through.request('/api' + path, {
    method, headers: { cookie: people[who].id + ';' + session, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) as unknown : null };
}
export const codeOf = (answer: Answer) => (answer.json as { error?: { code?: string } } | null)?.error?.code;
/** An answer as one word, for comparing: its status and its error code. */
export const said = (answer: Answer) => [answer.status, codeOf(answer)].filter((part) => part !== undefined).join(' ');
export const staleOf = (answer: Answer) => [said(answer), kbImportStale.parse(answer.json).reason];
export const missingOf = (answer: Answer) => kbImportUnconfirmed.parse(answer.json).missing;

// ---- People ----------------------------------------------------------------------------------------------------------
export const tenantObject = { type: 'tenant', id: tenantId } as const;
export async function push(objects: readonly AuthzObject[]) {
  assert.equal(await pushed(sync, tenantId, objects), true);
}
export const quiet = () => settled(admin, tenantId);

/** A member again, the rows only. */
export const joinRows = (who: Who) => async (tx: DbTransaction) => {
  const { id, tier } = people[who];
  await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
  await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
};
/** The rows only: the permission service is not told. */
export const tierRow = (who: Who, to: Tier) => (tx: DbTransaction) =>
  sql`update member_tiers set tier = ${to} where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(tx);
export async function moveTo(who: Who, to: Tier) {
  await admin.transaction().execute(tierRow(who, to));
  await push([tenantObject]);
}
export const leaveRows = (who: Who) => async (tx: DbTransaction) => {
  await sql`delete from member_tiers where tenant_id = ${tenantId} and user_id = ${people[who].id}`.execute(tx);
  await sql`delete from "member" where "organizationId" = ${tenantId} and "userId" = ${people[who].id}`.execute(tx);
};
export async function remove(who: Who) {
  await admin.transaction().execute(leaveRows(who));
  await push([tenantObject]);
}
/** Everybody is a member again, with the tier they started with. */
export async function putBack() {
  const changed = await admin.transaction().execute(async (tx) => {
    const now = new Map((await sql<{ user_id: string; tier: Tier }>`select t.user_id, t.tier from member_tiers t
      join "member" m on m."organizationId" = t.tenant_id and m."userId" = t.user_id where t.tenant_id = ${tenantId}`.execute(tx)).rows
      .map((row) => [row.user_id, row.tier]));
    const others = everyone.filter((who) => now.get(people[who].id) !== people[who].tier);
    for (const who of others) await (now.has(people[who].id) ? tierRow(who, people[who].tier)(tx) : joinRows(who)(tx));
    return others.length > 0;
  });
  if (changed) await push([tenantObject]);
}

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Import preview fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Import preview fixture', ${tenantId}, now())`.execute(tx);
    for (const who of everyone) {
      const { id, name, email } = people[who];
      await tx.insertInto('user').values({ id, name, email, emailVerified: true }).execute();
      await joinRows(who)(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
  });
  await push([tenantObject]);
});
after(async () => {
  await sync.stopRetry();
  proxy.closeAllConnections();
  await new Promise((resolve) => { proxy.close(resolve); });
  await db.destroy();
  await admin.destroy();
});

// ---- Places a share or a setting can name ----------------------------------------------------------------------------
export async function channel(members: readonly Who[], visibility: 'public' | 'private' = 'private') {
  const id = 'chn_preview_' + hex(16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into channels (id, tenant_id, name, visibility, created_by)
      values (${id}, ${tenantId}, ${'頻道' + hex(10)}, ${visibility}, ${people.boss.id})`.execute(tx);
    for (const who of members) await addToChannel(id, who)(tx);
  });
  await push([{ type: 'channel', id }]);
  return id;
}
export const addToChannel = (id: string, who: Who) => (tx: DbTransaction) => sql`insert into channel_members
  (tenant_id, channel_id, user_id, role) values (${tenantId}, ${id}, ${people[who].id}, 'member')`.execute(tx);
export const leaveChannel = (id: string, who: Who) => (tx: DbTransaction) => sql`delete from channel_members
  where tenant_id = ${tenantId} and channel_id = ${id} and user_id = ${people[who].id}`.execute(tx);

export async function group(members: readonly Who[]) {
  const id = 'grp_preview_' + hex(16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into groups (id, tenant_id, name, created_by) values (${id}, ${tenantId}, ${'群組' + hex(10)}, ${people.boss.id})`.execute(tx);
    for (const who of members) await addToGroup(id, who)(tx);
  });
  await push([{ type: 'group', id }]);
  return id;
}
export const addToGroup = (id: string, who: Who) => (tx: DbTransaction) => sql`insert into group_members (tenant_id, group_id, user_id)
  values (${tenantId}, ${id}, ${people[who].id})`.execute(tx);

export async function unit(kind: 'project' | 'department', members: readonly Who[]) {
  const id = 'ou_preview_' + hex(16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into org_units (id, tenant_id, kind, name, data_level, created_by)
      values (${id}, ${tenantId}, ${kind}, ${'單位' + hex(10)}, 'secret', ${people.boss.id})`.execute(tx);
    for (const who of members) await addToUnit(id, who)(tx);
  });
  await push([{ type: 'org_unit', id }]);
  return id;
}
export const addToUnit = (id: string, who: Who) => (tx: DbTransaction) => sql`insert into org_unit_members
  (tenant_id, unit_id, member_kind, member_id, role, added_by)
  values (${tenantId}, ${id}, 'user', ${people[who].id}, 'member', ${people.boss.id})`.execute(tx);
/** A project with its channel, which nobody but the people of the project is in. */
export async function projectChannel(members: readonly Who[]) {
  const project = await unit('project', members);
  const id = 'chn_preview_' + hex(16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into channels (id, tenant_id, name, visibility, created_by, unit_id, data_level)
      values (${id}, ${tenantId}, ${'專案頻道' + hex(10)}, 'private', ${people.boss.id}, ${project}, 'secret')`.execute(tx);
    for (const who of members) await addToChannel(id, who)(tx);
  });
  await push([{ type: 'channel', id }]);
  return { id, project };
}
export const leaveUnit = (id: string, who: Who) => (tx: DbTransaction) => sql`delete from org_unit_members
  where tenant_id = ${tenantId} and unit_id = ${id} and member_id = ${people[who].id}`.execute(tx);

// ---- Sources and their folders ---------------------------------------------------------------------------------------
export interface SourceList { complete?: boolean; entries: SourceAclEntry[] }
export const sees = (who: Who, role = 'reader'): SourceAclEntry => ({ type: 'user', email: people[who].email, role });
/** The list of a document that everybody here could already open at the source, each by name. */
export const listsEveryone: SourceList = { entries: everyone.map((who) => sees(who, who === 'boss' ? 'owner' : 'reader')) };

interface DocInput {
  title?: string; level?: DataLevel; shares?: { subject: 'user' | 'channel' | 'group'; subject_id: string }[];
  /** null: the source gave none. Documents given the same object have one list together. */
  list?: SourceList | null;
}
export interface Doc extends DocInput { id: string; title: string; path: string; word: string }
export interface Folder { name: string; spaceId: string; docs: Doc[] }
export interface Source { id: string; path: string; folders: Folder[] }

const newDoc = (folder: string, input: DocInput): Doc => {
  const title = (input.title ?? '標題') + hex(8);
  return { ...input, id: 'kbd_preview_' + hex(16), title, path: folder + '/' + title + '.md', word: '暗號' + hex(12) };
};
async function insertDoc(tx: DbTransaction, sourceId: string, spaceId: string, doc: Doc) {
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev, links_rev)
    values (${doc.id}, ${tenantId}, ${sourceId}, ${spaceId}, ${doc.path}, ${doc.title}, ${doc.word}, ${doc.level ?? 'internal'},
      'secret', ${'a'.repeat(40)}, 1, 1)`.execute(tx);
  for (const { subject, subject_id } of doc.shares ?? []) {
    await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
      values (${tenantId}, ${doc.id}, ${subject}, ${subject_id})`.execute(tx);
  }
}
/** What the sync stores about who the source lets in: every list of the source anew. */
export async function readLists(source: Source) {
  const byList = new Map<SourceList, string[]>();
  for (const { id, list = listsEveryone } of source.folders.flatMap(({ docs }) => docs)) {
    if (list) byList.set(list, [...byList.get(list) ?? [], id]);
  }
  const acls: SourceAcl[] = [...byList].map(([{ complete = true, entries }, docIds]) => ({ complete, entries, docIds }));
  await withKbSync(db, tenantId, (tx) => replaceSourceAcls(tx, tenantId, source.id, acls, fakeSourceEmailKey));
}
/** A source with folders as the sync leaves them: waiting, tenant-wide, secret. Their names get an ending of their own.
 *  `pushed`: the permission service has heard of the folders and documents too. */
export async function sourceWith(folders: readonly { name?: string; docs?: readonly DocInput[] }[], { pushed = false } = {}) {
  const id = 'kbs_preview_' + hex(16);
  const source: Source = { id, path: '/kb/sources/' + id + '/import-previews', folders: folders.map(({ name = '產品', docs = [{}] }) => {
    const folder = name + '-' + hex(6);
    return { name: folder, spaceId: 'ksp_' + hex(24), docs: docs.map((doc) => newDoc(folder, doc)) };
  }) };
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by, canonical,
        imported_at, imported_commit)
      values (${id}, ${tenantId}, 'FAKE', ${'example/' + id}, 'main', ${people.boss.id}, 60, ${people.boss.id}, 'postgres', now(),
        ${'a'.repeat(40)})`.execute(tx);
    for (const { name, spaceId, docs } of source.folders) {
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
        values (${spaceId}, ${tenantId}, ${id}, ${name}, 'tenant', 'secret', true)`.execute(tx);
      for (const doc of docs) await insertDoc(tx, id, spaceId, doc);
    }
  });
  await readLists(source);
  if (pushed) {
    await push(source.folders.flatMap(({ spaceId, docs }) => [{ type: 'kb_space' as const, id: spaceId },
      ...docs.map((doc) => ({ type: 'kb_doc' as const, id: doc.id }))]));
  }
  return source;
}
/** One more document, as a sync adds it. */
export async function addDoc(source: Source, folder: Folder, input: DocInput) {
  const doc = newDoc(folder.name, input);
  folder.docs.push(doc);
  await admin.transaction().execute((tx) => insertDoc(tx, source.id, folder.spaceId, doc));
  return doc;
}

// ---- Previews --------------------------------------------------------------------------------------------------------
export type Setting = { classification?: DataLevel | null; max_level?: DataLevel | null } & (
  { kind: 'tenant' } | { kind: 'channel'; channel_id: string } | { kind: 'personal'; owner_id: string; confirm_above_owner?: boolean } | { kind: 'unit'; unit_id: string });
/** What a folder here needs no confirming with: its source named everybody who reads it, and few people is confidential. */
export const plain: Setting = { kind: 'tenant', classification: 'confidential' };

export const askedFor = (source: Source, settings: readonly Setting[] = []) =>
  ({ folders: source.folders.map(({ name }, index) => ({ folder: name, setting: settings[index] ?? plain })) });
/** A preview of every folder of the source, in order; a folder without a setting gets `plain`. */
export async function preview(source: Source, settings: readonly Setting[] = [], who: Who = 'alice') {
  await quiet();
  const answer = await call(who, source.path, askedFor(source, settings));
  assert.equal(answer.status, 201, answer.text);
  return kbImportPreview.parse(answer.json);
}
/** The answer of a preview that is refused. */
export const refusedPreview = async (source: Source, settings: readonly Setting[] = [], who: Who = 'alice') => {
  await quiet();
  return call(who, source.path, askedFor(source, settings));
};
export const itemsOf = (made: KbImportPreview) => made.folders.flatMap(({ items }) => items.map((item) => item.item_id));
export const kindsOf = (folder: KbImportPreview['folders'][number]): KbImportItemKind[] => folder.items.map(({ kind }) => kind);
export const apply = (source: Source, made: KbImportPreview, { who = 'alice', confirmed = itemsOf(made), version = made.preview_version }:
  { who?: Who; confirmed?: string[]; version?: string } = {}) =>
  call(who, source.path + '/' + made.preview_id + '/apply', { preview_version: version, confirmed });
export const namesOf = (readers: readonly { user_id: string }[]) =>
  everyone.filter((who) => readers.some(({ user_id }) => user_id === people[who].id));

/** Whether a preview is open, and why not. */
export async function stateOf({ preview_id: id }: { preview_id: string }) {
  const row = (await sql<{ status: string; void_reason: string | null }>`select status, void_reason from kb_import_previews
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
  return row.void_reason ? row.status + ' ' + row.void_reason : row.status;
}
/** What the folders of a source are set to: true is still waiting. */
export const waiting = async (source: Source) => {
  const rows = new Map((await sql<{ id: string; awaiting_setup: boolean }>`select id, awaiting_setup from kb_spaces
    where tenant_id = ${tenantId} and source_id = ${source.id}`.execute(admin)).rows.map((row) => [row.id, row.awaiting_setup]));
  return source.folders.map(({ spaceId }) => rows.get(spaceId));
};
export const auditsOf = async (objectId: string) => (await sql<{ action: string; actor_id: string; metadata: Record<string, unknown> }>`
  select action, actor_id, metadata from audit_records where tenant_id = ${tenantId} and object_id = ${objectId} order by seq`
  .execute(admin)).rows;
/** How many previews of the source were ever stored. */
export const stored = async (source: Source) => Number((await sql<{ count: string }>`select count(*) as count from kb_import_previews
  where tenant_id = ${tenantId} and source_id = ${source.id}`.execute(admin)).rows[0].count);

/** Who reads a document now, as the permission service and as the database answer. */
export async function readersOf(docId: string) {
  const fga: Who[] = [];
  const database: Who[] = [];
  for (const who of everyone) {
    if (await sync.authz.canReadKbDoc(tenantId, people[who].id, docId)) fga.push(who);
    const reads = await withKb(db, as(who), (tx) => sql`select from kb_docs where id = ${docId}`.execute(tx));
    if (reads.rows.length > 0) database.push(who);
  }
  return { fga, database };
}

/** Every relation the permission service holds about this company, sorted. */
export async function storedTuples() {
  const ask = async (path: string, body?: object) => {
    const answer = await fetch(String(fgaUrl) + path, { method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + String(fgaTestOptions.apiToken) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(answer.status, 200);
    return answer.json() as Promise<unknown>;
  };
  const { storeNamespace: namespace } = fgaTestOptions as { storeNamespace?: string };
  const name = storeName(tenantId, namespace);
  const { stores } = await ask('/stores?name=' + encodeURIComponent(name)) as { stores: { id: string; name: string }[] };
  const store = stores.find((one) => one.name === name);
  assert.ok(store, 'the company has a store');
  const found: string[] = [];
  let next = '';
  do {
    const page = await ask('/stores/' + store.id + '/read', { page_size: 100, ...(next ? { continuation_token: next } : {}) }) as {
      tuples: { key: { user: string; relation: string; object: string } }[]; continuation_token: string };
    found.push(...page.tuples.map(({ key }) => [key.user, key.relation, key.object].join(' ')));
    next = page.continuation_token;
  } while (next);
  return found.sort();
}

// ---- Two things at once ----------------------------------------------------------------------------------------------
/** Sends `request` while a transaction that did `first` is open, sees whether it waits for that transaction, then does
 *  `then` in it and commits. */
export async function during<T>(first: (tx: DbTransaction) => Promise<unknown>, request: () => Promise<T>,
  then: (tx: DbTransaction) => Promise<unknown> = () => Promise.resolve()) {
  const sent = await admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true)`.execute(tx);
    await first(tx);
    const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid;
    const answer = request();
    let waited = false;
    for (let i = 0; i < 250 && !waited; i++) {
      waited = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.length > 0;
      if (!waited) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (waited) await then(tx);
    return { answer, waited };
  });
  return { answer: await sent.answer, waited: sent.waited };
}

/** In one transaction of `who` in the API's role: applies their preview in the database, then does `operation`. */
export const applyingInDatabase = (who: Who, made: KbImportPreview, operation: (tx: DbTransaction) => Promise<unknown>) =>
  withKb(db, as(who), async (tx) => {
    assert.equal(await asApp(tx, () => applyInDatabase(tx, made)), true, 'the preview itself is applied');
    await operation(tx);
  });
export const applyInDatabase = async (tx: DbTransaction, made: KbImportPreview, { confirmed = itemsOf(made),
  version = made.preview_version }: { confirmed?: string[]; version?: string } = {}) => (await sql<{ ok: boolean }>`
  select br_kb_apply_import_preview(${made.preview_id}, ${version}, ${confirmed}::text[]) as ok`.execute(tx)).rows[0].ok;
