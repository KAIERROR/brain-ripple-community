import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { kbDocRenamed, kbDocSaved } from '@brain-ripple/contracts/kb';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import type { Audit, AuditInput } from '../src/audit-port.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import type { RateBucket } from '../src/chat.ts';
import { KbService } from '../src/kb.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz(),
  () => undefined, { retry: { off: 'the tests count the pushes and read the pending rows' } });

const run = randomUUID().slice(0, 8);
const tenantId = 'tnt_kbaudit_' + run;
const sourceId = 'kbs_kbaudit_' + run;
const people = {
  alice: { id: 'usr_kbaudit_alice_' + run, name: '林核心', tier: 'core' },
  dave: { id: 'usr_kbaudit_dave_' + run, name: '周訪客', tier: 'guest' },
} as const;
type Who = keyof typeof people;

// The real audit. After each written record a test may look around in the transaction, or make it fail.
type AfterRecord = (tx: DbTransaction, input: AuditInput) => Promise<unknown>;
let afterRecord: AfterRecord | undefined;
let written = 0;
const watchedAudit: Audit = {
  async record(tx, input) {
    await audit.record(tx, input);
    written += 1;
    await afterRecord?.(tx, input);
  },
};
/** PostgreSQL itself refuses, inside the transaction of the change. */
const refuse = (code: string, constraint?: string) => (tx: DbTransaction) => sql.raw(`do $$ begin
  raise exception 'injected' using errcode = '${code}'${constraint ? `, constraint = '${constraint}'` : ''}; end $$`).execute(tx);

const kb = new KbService(db, sync, () => undefined);
let indexed: string[] = [];
kb.onSynced = (_tenant, source) => {
  indexed.push(source);
  return Promise.resolve();
};
let pushed: string[] = [];
let pushConfirms = true;
const flush = sync.flush.bind(sync);
sync.flush = (tenant, objects) => {
  pushed.push(...objects.map((object) => object.id));
  return pushConfirms ? flush(tenant, objects) : Promise.resolve(false);
};
// The tests make more changes in a minute than one person may; the limit itself is tested in document-limits.
const relaxed = () => Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  return Promise.resolve(Object.values(people).some((person) => person.id === userId) ? { tenantId, userId } : null);
}, watchedAudit, { authzSync: sync, kb, rateLimits: relaxed(), bridgeTokenPepper: 'test-pepper-' + run,
  orchestrator: new Orchestrator(db, watchedAudit, new AgentAccess(sync), { log: () => undefined }) });

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Organize audit fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Organize audit fixture', ${tenantId}, now())`.execute(tx);
    for (const person of Object.values(people)) {
      await tx.insertInto('user').values({ id: person.id, name: person.name, email: person.id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: person.id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${person.tier} where tenant_id = ${tenantId} and user_id = ${person.id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${person.id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${person.id})`.execute(tx);
    }
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
        canonical, imported_at, imported_commit)
      values (${sourceId}, ${tenantId}, 'FAKE', 'example/fake', 'main', ${people.alice.id}, 60, ${people.alice.id},
        'postgres', now(), ${'a'.repeat(40)})`.execute(tx);
  });
  await push([{ type: 'tenant', id: tenantId }]);
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function push(objects: Parameters<typeof flush>[1]) {
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  assert.equal(await flush(tenantId, objects), true);
}

const organizing = ['archive', 'unarchive', 'trash', 'untrash', 'move', 'rename'] as const;
type Organizing = typeof organizing[number];
type Action = Organizing | 'purge';
const recordedAs: Record<Action, string> = {
  archive: 'kb.doc_archived', unarchive: 'kb.doc_archived', trash: 'kb.doc_trashed', untrash: 'kb.doc_untrashed',
  move: 'kb.doc_moved', rename: 'kb.doc_renamed', purge: 'kb.doc_purged',
};

interface Target { docId: string; linkerId: string; folder: string; name: string; otherFolder: string; otherSpaceId: string; spaceId: string; rev: number }

async function act(who: Who, what: Action, target: Target, change: { baseRev?: number; spaceId?: string; path?: string } = {}) {
  const baseRev = change.baseRev ?? target.rev;
  const bodies: Record<Action, object | undefined> = {
    archive: { archived: true, base_rev: baseRev }, unarchive: { archived: false, base_rev: baseRev },
    trash: { base_rev: baseRev }, untrash: { base_rev: baseRev },
    move: { base_rev: baseRev, space_id: change.spaceId ?? target.otherSpaceId, ...(change.path ? { path: change.path } : {}) },
    rename: { base_rev: baseRev, path: change.path ?? target.folder + '/新名稱-' + target.name + '.md' },
    purge: undefined,
  };
  const body = bodies[what];
  const route = '/api/kb/docs/' + target.docId + (what === 'purge' ? '' : '/' + (what === 'unarchive' ? 'archive' : what));
  const response = await app.request(route, {
    method: what === 'purge' ? 'DELETE' : 'POST',
    headers: { cookie: people[who].id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, text: await response.text() };
}

/** Two folders that are set up: one with a document and a second that links to it, the other empty and one level up. */
async function makeTarget(): Promise<Target> {
  const hex = randomUUID().replaceAll('-', '');
  const target: Target = {
    docId: 'kbd_kbaudit_a' + hex.slice(0, 16), linkerId: 'kbd_kbaudit_b' + hex.slice(0, 16), name: '文件' + hex.slice(0, 8),
    folder: '原處' + hex.slice(0, 8), spaceId: 'ksp_' + hex.slice(0, 24),
    otherFolder: '別處' + hex.slice(0, 8), otherSpaceId: 'ksp_' + hex.slice(8, 32), rev: 1,
  };
  const commit = 'a'.repeat(40);
  await admin.transaction().execute(async (tx) => {
    for (const [id, folder, floor] of [[target.spaceId, target.folder, null], [target.otherSpaceId, target.otherFolder, 'internal']] as const) {
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, classification, awaiting_setup)
        values (${id}, ${tenantId}, ${sourceId}, ${folder}, 'tenant', ${floor}, true)`.execute(tx);
    }
    await openSpaces(tx, tenantId, [target.spaceId, target.otherSpaceId]);
    for (const [id, name, body] of [[target.docId, target.name, '假資料'],
      [target.linkerId, '連過來的' + target.name, '見 [[' + target.name + ']]']] as const) {
      const path = target.folder + '/' + name + '.md';
      await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev,
          links_rev)
        values (${id}, ${tenantId}, ${sourceId}, ${target.spaceId}, ${path}, ${name}, ${body}, 'public', 'public', ${commit}, 1, 1)`.execute(tx);
      await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
        values (${tenantId}, ${id}, 1, ${path}, ${name}, ${body}, 'sync', now(), ${commit})`.execute(tx);
    }
    await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, to_doc_id)
      values (${tenantId}, ${target.linkerId}, 0, ${'[[' + target.name + ']]'}, ${target.name}, ${target.name}, ${target.docId})`.execute(tx);
  });
  await push([{ type: 'kb_space', id: target.spaceId }, { type: 'kb_space', id: target.otherSpaceId },
    { type: 'kb_doc', id: target.docId }, { type: 'kb_doc', id: target.linkerId }]);
  return target;
}

/** A document that `what` can be done to, with the counters at zero. */
async function targetFor(what: Action): Promise<Target> {
  const target = await makeTarget();
  const first = what === 'unarchive' ? 'archive' : what === 'untrash' || what === 'purge' ? 'trash' : undefined;
  if (first) {
    const done = await act('alice', first, target);
    assert.equal(done.status, 200, done.text);
    target.rev += 1;
  }
  startCounting();
  return target;
}
function startCounting() {
  [indexed, pushed, written] = [[], [], 0];
}

/** Both documents as stored, column by column, with every version, and what OpenFGA still has to be told. */
async function stored(target: Target) {
  const ids = [target.docId, target.linkerId];
  const docs = (await sql<{ doc: Record<string, unknown>; versions: unknown }>`select to_jsonb(d) as doc,
      (select jsonb_agg(to_jsonb(r) order by r.rev) from kb_revisions r where r.tenant_id = d.tenant_id and r.doc_id = d.id) as versions
    from kb_docs d where d.tenant_id = ${tenantId} and d.id = any(${ids}::text[]) order by d.id`.execute(admin)).rows;
  const toPush = (await sql<{ object_id: string; version: string; synced_version: string }>`
    select object_id, version::text as version, synced_version::text as synced_version from authz_sync
    where tenant_id = ${tenantId} and object_id = any(${ids}::text[]) order by object_id`.execute(admin)).rows;
  return { docs, toPush };
}
const catchUp = (docId: string) => sql`update kb_docs set links_rev = rev where tenant_id = ${tenantId} and id = ${docId}`.execute(admin);
const versionsOf = async (docId: string) => (await sql<{ rev: number }>`select rev from kb_revisions
  where tenant_id = ${tenantId} and doc_id = ${docId} order by rev`.execute(admin)).rows.map((row) => row.rev);
const revOf = async (docId: string) => (await sql<{ rev: number }>`select rev from kb_docs
  where tenant_id = ${tenantId} and id = ${docId}`.execute(admin)).rows.at(0)?.rev;
/** Every record of this company, so a second one under another name or object is seen too. */
const records = async () => (await sql<{ id: string; action: string; actor_id: string; object_id: string; metadata: Record<string, unknown> }>`
  select id, action, actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId} order by seq`.execute(admin)).rows;

/** Runs `work` with `hook` after each record. */
async function during<T>(hook: AfterRecord, work: () => Promise<T>) {
  afterRecord = hook;
  try {
    return await work();
  } finally {
    afterRecord = undefined;
  }
}

/** One change with one record, and what follows the commit done once. */
async function assertDoneOnce(what: Action, target: Target, recordsBefore: number) {
  const added = (await records()).slice(recordsBefore);
  assert.deepEqual(added.map((row) => [row.action, row.actor_id, row.object_id]), [[recordedAs[what], people.alice.id, target.docId]], what);
  if (what === 'purge') {
    assert.deepEqual([await revOf(target.docId), await versionsOf(target.docId)], [undefined, []]);
    assert.equal(added[0].metadata.revision_count, target.rev);
  } else {
    assert.equal(await revOf(target.docId), target.rev + 1, what);
    assert.deepEqual(await versionsOf(target.docId), Array.from({ length: target.rev + 1 }, (_, index) => index + 1), what);
    assert.equal(added[0].metadata.rev, target.rev + 1, what);
  }
  assert.deepEqual(await versionsOf(target.linkerId), what === 'rename' ? [1, 2] : [1], what);
  assert.deepEqual(indexed, what === 'purge' ? [] : [sourceId], what + ': the vector index is queued once');
  assert.deepEqual(pushed, what === 'move' || what === 'purge' ? [target.docId] : [], what + ': OpenFGA is told once');
}

const asAlice = (path: string, method: string, body?: object) => Promise.resolve(app.request('/api/kb' + path, {
  method, headers: { cookie: people.alice.id, 'content-type': 'application/json' },
  ...(body && { body: JSON.stringify(body) }),
}));

for (const operation of ['create source', 'update source', 'request sync', 'request import'] as const) {
  void test(operation + ' commits together with its audit record', async () => {
    const hex = randomUUID().replaceAll('-', '');
    const ownSource = 'kbs_audit_' + hex;
    const repo = 'example/audit-' + hex;
    const path = '/sources/' + ownSource;
    const create = () => asAlice('/sources', 'POST', { name: 'Fixture', repo, sync_user_id: people.alice.id });
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${ownSource}, ${tenantId}, 'Original', ${'example/setup-' + hex}, 'main', ${people.alice.id}, 60, ${people.alice.id})`
      .execute(admin);
    const actByOperation = {
      'create source': { call: create, code: 201, action: 'kb.source_created' },
      'update source': { call: () => asAlice(path, 'PATCH', { name: 'Changed' }), code: 200, action: 'kb.source_updated' },
      'request sync': { call: () => asAlice(path + '/sync', 'POST'), code: 202, action: 'kb.sync_triggered' },
      'request import': { call: () => asAlice(path + '/import', 'POST'), code: 202, action: 'kb.import_requested' },
    }[operation];
    const snapshot = async () => ({
      sources: (await sql`select to_jsonb(s) from kb_sources s where tenant_id = ${tenantId}
        and (id = ${ownSource} or repo = ${repo}) order by id`.execute(admin)).rows,
      runs: (await sql`select to_jsonb(r) from kb_sync_runs r where tenant_id = ${tenantId}
        and source_id = ${ownSource} order by id`.execute(admin)).rows,
      audit: await records(),
    });
    const before = await snapshot();
    startCounting();
    const failed = await during(refuse('P0001'), actByOperation.call);
    assert.equal(failed.status, 500);
    assert.equal(written, 1);
    assert.deepEqual(await snapshot(), before);

    startCounting();
    const done = await actByOperation.call();
    assert.equal(done.status, actByOperation.code, await done.clone().text());
    const after = await snapshot();
    assert.equal(written, 1);
    assert.deepEqual(after.audit.slice(before.audit.length).map(({ action, actor_id }) => [action, actor_id]),
      [[actByOperation.action, people.alice.id]]);
    assert.notDeepEqual(after.sources, before.sources);
    if (operation === 'request sync' || operation === 'request import') assert.equal(after.runs.length, 1);
  });
}

for (const operation of ['edit', 'restore'] as const) {
  void test('a document ' + operation + ' stores its version and audit together and queues indexing once', async () => {
    const target = await makeTarget();
    const edit = (body: string, baseRev: number) =>
      asAlice('/docs/' + target.docId + '/body', 'PUT', { body, base_rev: baseRev });
    if (operation === 'restore') assert.equal((await edit('Second version', 1)).status, 200);
    const change = operation === 'edit' ? () => edit('Second version', 1)
      : () => asAlice('/docs/' + target.docId + '/restore', 'POST', { rev: 1, base_rev: 2 });
    const [was, before] = [await stored(target), await records()];
    startCounting();
    assert.equal((await during(refuse('P0001'), change)).status, 500);
    assert.equal(written, 1);
    assert.deepEqual(await stored(target), was);
    assert.deepEqual(await records(), before);
    assert.deepEqual(indexed, []);

    startCounting();
    const done = await during((tx) => written === 1 ? refuse('40P01')(tx) : Promise.resolve(), change);
    assert.equal(done.status, 200, await done.clone().text());
    const rev = operation === 'edit' ? 2 : 3;
    assert.equal(await revOf(target.docId), rev);
    assert.deepEqual(await versionsOf(target.docId), Array.from({ length: rev }, (_, i) => i + 1));
    assert.deepEqual((await records()).slice(before.length).map(({ action, actor_id, object_id }) =>
      [action, actor_id, object_id]), [[operation === 'edit' ? 'kb.doc_edited' : 'kb.doc_restored', people.alice.id, target.docId]]);
    assert.deepEqual([written, indexed], [2, [sourceId]]);
  });
}

/** Returns once another session waits for a lock that the session `pid` holds. */
async function someoneWaitsFor(pid: number) {
  for (let i = 0; i < 250; i++) {
    const waiting = (await sql`select from pg_stat_activity where ${pid}::int = any(pg_blocking_pids(pid))`
      .execute(admin)).rows.length > 0;
    if (waiting) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('no session waited for ' + String(pid));
}

void test('an edit whose retry finds a newer version answers 409 and queues no indexing or link rebuild', { timeout: 30_000 }, async () => {
  const target = await makeTarget();
  const path = target.folder + '/' + target.name + '.md';
  const newer = '見 [[連過來的' + target.name + ']]';
  // Fails the commit of an edit of this document, after its version, its record and the code before the commit ran.
  const fault = 'kb_commit_fault_' + randomUUID().replaceAll('-', '').slice(0, 12);
  await sql.raw(`create function ${fault}() returns trigger language plpgsql as $f$ begin
      if new.tenant_id = '${tenantId}' and new.doc_id = '${target.docId}' and new.origin = 'edit' then
        raise exception 'injected deadlock' using errcode = '40P01';
      end if;
      return null; end $f$;
    create constraint trigger ${fault} after insert on kb_revisions deferrable initially deferred
      for each row execute function ${fault}();`).execute(admin);
  const other: { save?: Promise<void> } = {};
  try {
    const before = await records();
    startCounting();
    const answer = await during(async (tx) => {
      if (written !== 1) return;
      const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid;
      // Another save of the document waits for the first attempt and commits before the second attempt reads it.
      other.save = admin.transaction().execute(async (save) => {
        await sql`set local lock_timeout = '10s'`.execute(save);
        await sql`update kb_docs set body = ${newer}, rev = 2, updated_at = now()
          where tenant_id = ${tenantId} and id = ${target.docId}`.execute(save);
        await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
          values (${tenantId}, ${target.docId}, 2, ${path}, ${target.name}, ${newer}, 'sync', now(), ${'b'.repeat(40)})`
          .execute(save);
      });
      await someoneWaitsFor(pid);
    }, () => asAlice('/docs/' + target.docId + '/body', 'PUT', { body: 'Second version', base_rev: 1 }));
    assert.ok(other.save, 'the first attempt wrote its record');
    await other.save;
    assert.equal(answer.status, 409, await answer.clone().text());
    assert.equal(written, 1, 'the first attempt was undone with its record, and the second one records nothing');
    assert.deepEqual(indexed, [], 'no indexing is queued');
    assert.deepEqual(await records(), before);
    const doc = (await sql<{ rev: number; links_rev: number; body: string }>`select rev, links_rev, body from kb_docs
      where tenant_id = ${tenantId} and id = ${target.docId}`.execute(admin)).rows.at(0);
    assert.deepEqual(doc, { rev: 2, links_rev: 1, body: newer }, 'the links are not rebuilt');
    const links = (await sql`select ord from kb_links where tenant_id = ${tenantId} and from_doc_id = ${target.docId}`
      .execute(admin)).rows;
    assert.deepEqual(links, []);
    assert.deepEqual(await versionsOf(target.docId), [1, 2]);
  } finally {
    await other.save?.catch(() => undefined);
    // No later rename in this source has to wait for this document.
    await catchUp(target.docId);
    await sql.raw(`drop trigger ${fault} on kb_revisions; drop function ${fault}()`).execute(admin);
  }
});

void test('a record that cannot be written undoes the change; the same request then goes through', async () => {
  for (const what of organizing) {
    const target = await targetFor(what);
    const [was, before] = [await stored(target), await records()];
    const failed = await during(refuse('P0001'), () => act('alice', what, target));
    assert.equal(failed.status, 500, what + ' ' + failed.text);
    assert.deepEqual(await stored(target), was, what + ' left nothing behind');
    assert.deepEqual(await records(), before, what);
    assert.deepEqual([written, indexed, pushed], [1, [], []], what + ': not tried again, and nothing follows a change that was undone');

    startCounting();
    const done = await act('alice', what, target);
    assert.equal(done.status, 200, what + ' ' + done.text);
    await assertDoneOnce(what, target, before.length);
  }
});

void test('the change and its record are one transaction, the record last', async () => {
  for (const what of organizing) {
    const target = await targetFor(what);
    const before = await records();
    const seen: unknown[] = [];
    const done = await during(async (tx) => {
      const inside = (await sql<{ rev: number }>`select rev from kb_docs where tenant_id = ${tenantId} and id = ${target.docId}`.execute(tx)).rows.at(0)?.rev;
      seen.push({ inside, outside: await revOf(target.docId), recordsOutside: (await records()).length });
    }, () => act('alice', what, target));
    assert.equal(done.status, 200, what + ' ' + done.text);
    // A moved document waits for OpenFGA from the move on, so not even the mover's own transaction reads it.
    assert.deepEqual(seen, [{ inside: what === 'move' ? undefined : target.rev + 1, outside: target.rev, recordsOutside: before.length }], what);

    const record = (await records())[before.length];
    const writers = (await sql<{ writer: string }>`select xmin::text as writer from audit_records where tenant_id = ${tenantId} and id = ${record.id}
      union select xmin::text from kb_revisions where tenant_id = ${tenantId}
        and ((doc_id = ${target.docId} and rev > ${target.rev}) or (doc_id = ${target.linkerId} and rev > 1))`.execute(admin)).rows;
    assert.equal(writers.length, 1, what + ': the same transaction wrote the versions and the record');
  }
});

void test('a rename with a document that links to it is one record; a failed one leaves the link as it was', async () => {
  const target = await targetFor('rename');
  const before = await records();
  assert.equal((await during(refuse('P0001'), () => act('alice', 'rename', target))).status, 500);
  const linker = async () => (await stored(target)).docs.find((row) => row.doc.id === target.linkerId)?.doc.body;
  assert.equal(await linker(), '見 [[' + target.name + ']]');

  const done = await act('alice', 'rename', target);
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(kbDocRenamed.parse(JSON.parse(done.text)).updated, [target.linkerId]);
  assert.equal(await linker(), '見 [[新名稱-' + target.name + ']]');
  const added = (await records()).slice(before.length);
  assert.deepEqual(added.map((row) => [row.action, row.object_id, row.metadata.updated_doc_count]), [['kb.doc_renamed', target.docId, 1]]);
});

void test('a move under a new name points the link at it in its own transaction, before the record; a failed one leaves the link', async () => {
  const target = await targetFor('move');
  const path = target.otherFolder + '/新名稱-' + target.name + '.md';
  const [was, before] = [await stored(target), await records()];
  const failed = await during(refuse('P0001'), () => act('alice', 'move', target, { path }));
  assert.equal(failed.status, 500, failed.text);
  assert.deepEqual([await stored(target), await records()], [was, before], 'the link and the move were undone together');
  assert.deepEqual([written, indexed, pushed], [1, [], []]);

  startCounting();
  const seen: unknown[] = [];
  const done = await during(async (tx) => {
    const inside = (await sql<{ rev: number; body: string }>`select rev, body from kb_docs
      where tenant_id = ${tenantId} and id = ${target.linkerId}`.execute(tx)).rows.at(0);
    seen.push({ inside, outside: await revOf(target.linkerId) });
  }, () => act('alice', 'move', target, { path }));
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(JSON.parse(done.text), { rev: 2, changed: true, updated: [target.linkerId], not_updated: [] });
  // Before the record, in the move's transaction: the link already points at the new name; outside, not yet.
  assert.deepEqual(seen, [{ inside: { rev: 2, body: '見 [[新名稱-' + target.name + ']]' }, outside: 1 }]);
  const record = (await records())[before.length];
  assert.deepEqual([record.action, record.object_id, record.metadata.updated_doc_count], ['kb.doc_moved', target.docId, 1]);
  const versions = (await sql<{ doc_id: string; origin: string; operation_id: string; writer: string }>`select doc_id, origin,
      operation_id, xmin::text as writer from kb_revisions where tenant_id = ${tenantId}
      and ((doc_id = ${target.docId} and rev = 2) or (doc_id = ${target.linkerId} and rev = 2)) order by doc_id`.execute(admin)).rows;
  assert.deepEqual(versions.map((row) => [row.doc_id, row.origin, row.operation_id]),
    [[target.docId, 'move', record.metadata.operation_id], [target.linkerId, 'move', record.metadata.operation_id]]);
  const writers = (await sql<{ writer: string }>`select xmin::text as writer from audit_records
    where tenant_id = ${tenantId} and id = ${record.id}`.execute(admin)).rows.map((row) => row.writer);
  assert.equal(new Set([...writers, ...versions.map((row) => row.writer)]).size, 1,
    'the same transaction wrote both versions and the record');
  assert.deepEqual([indexed, pushed], [[sourceId], [target.docId]], 'what follows the commit, once');
});

void test('a rename and a move are told to come back while the links of a document are still worked out', async () => {
  for (const what of ['rename', 'move'] as const) {
    const target = await targetFor(what);
    await sql`update kb_docs set links_rev = 0 where tenant_id = ${tenantId} and id = ${target.linkerId}`.execute(admin);
    try {
      const [was, before] = [await stored(target), await records()];
      const refused = await act('alice', what, target);
      assert.deepEqual([refused.status, (JSON.parse(refused.text) as { error: { message: string } }).error.message],
        [409, '連結還在整理，請稍後再試。'], what);
      assert.deepEqual([await stored(target), await records()], [was, before], what);
      assert.deepEqual([written, indexed, pushed], [0, [], []], what);
    } finally {
      await catchUp(target.linkerId);
    }
    assert.equal((await act('alice', what, target)).status, 200, what);
  }
});

void test('only a path that is in use is called a taken name', async () => {
  const takenName = '這個位置已經有同名的文件';
  for (const what of ['move', 'rename'] as const) {
    const target = await targetFor(what);
    const [was, before] = [await stored(target), await records()];
    const refused = await during(refuse('23505', 'audit_records_pkey'), () => act('alice', what, target));
    assert.equal(refused.status, 409, what + ' ' + refused.text);
    assert.ok(!refused.text.includes(takenName), what + ' ' + refused.text);
    assert.deepEqual([await stored(target), await records()], [was, before], what);

    const taken = await act('alice', what, target, { spaceId: target.spaceId, path: target.folder + '/連過來的' + target.name + '.md' });
    assert.equal(taken.status, 409, what + ' ' + taken.text);
    assert.ok(taken.text.includes(takenName), what + ' ' + taken.text);
    assert.deepEqual([await stored(target), await records()], [was, before], what);
    assert.deepEqual([indexed, pushed], [[], []], what);
  }
});

void test('a request that changes nothing records nothing', async () => {
  const before = await records();
  const same = await targetFor('archive');
  const path = same.folder + '/' + same.name + '.md';
  const was = await stored(same);
  for (const [what, change] of [['unarchive', {}], ['move', { spaceId: same.spaceId, path }], ['rename', { path }]] as const) {
    const answer = await act('alice', what, same, change);
    assert.equal(answer.status, 200, what + ' ' + answer.text);
    assert.equal(kbDocSaved.parse(JSON.parse(answer.text)).changed, false, what);
  }
  for (const what of ['archive', 'trash', 'move', 'rename'] as const) {
    const stale = await act('alice', what, same, { baseRev: same.rev - 1 });
    assert.equal(stale.status, 409, what + ' ' + stale.text);
    const guest = await act('dave', what, same);
    assert.ok([403, 404].includes(guest.status), what + ' ' + guest.text);
  }
  assert.deepEqual([await stored(same), await records()], [was, before]);
  assert.deepEqual([written, indexed, pushed], [0, [], []]);
});

void test('a move that OpenFGA has not confirmed answers 503 and is recorded once', async () => {
  const target = await targetFor('move');
  const before = (await records()).length;
  pushConfirms = false;
  try {
    const answer = await act('alice', 'move', target);
    assert.equal(answer.status, 503, answer.text);
  } finally {
    pushConfirms = true;
  }
  await assertDoneOnce('move', target, before);
  const waiting = (await stored(target)).toPush.filter((row) => row.version !== row.synced_version).map((row) => row.object_id);
  assert.deepEqual(waiting, [target.docId]);
  assert.equal(await flush(tenantId, [{ type: 'kb_doc', id: target.docId }]), true, 'the next push confirms it');
});

void test('after one deadlock the action is tried again: one change, one record', async () => {
  for (const what of [...organizing, 'purge'] as const) {
    const target = await targetFor(what);
    const before = (await records()).length;
    const deadlock = refuse('40P01');
    const answer = await during(async (tx) => { if (written === 1) await deadlock(tx); }, () => act('alice', what, target));
    assert.equal(answer.status, 200, what + ' ' + answer.text);
    assert.equal(written, 2, what + ': the first attempt was undone with its record');
    await assertDoneOnce(what, target, before);
  }
});

void test('a second deadlock answers 503 and leaves nothing behind', async () => {
  for (const what of [...organizing, 'purge'] as const) {
    const target = await targetFor(what);
    const [was, before] = [await stored(target), await records()];
    const answer = await during(refuse('40P01'), () => act('alice', what, target));
    assert.equal(answer.status, 503, what + ' ' + answer.text);
    assert.equal(written, 2, what + ': tried again once, not more');
    assert.deepEqual([await stored(target), await records()], [was, before], what);
    assert.deepEqual([indexed, pushed], [[], []], what);
  }
});
