import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { kbMoveMoreReaders, kbMoveMoreReadersMessage } from '@brain-ripple/contracts/kb';
import type { Tier } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession } from '../src/db.ts';
import { KbService } from '../src/kb.ts';
import { openApi } from '../src/openapi.ts';
import { maxData, Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

// A move that may let more people read a document waits until the person confirms it (br_kb_move_readers, migration 225).
const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz(),
  () => undefined, { retry: { off: 'the tests count the pushes' } });

const run = randomUUID().slice(0, 8);
const hex = () => randomUUID().replaceAll('-', '');
const tenantId = 'tnt_kbmr_' + run;
const sourceId = 'kbs_kbmr_' + run;
const commit = 'a'.repeat(40);
interface Person { id: string; name: string }
const people = new Set<string>();

const kb = new KbService(db, sync, () => undefined);
let pushed: string[] = [];
const flush = sync.flush.bind(sync);
sync.flush = (tenant, objects) => {
  pushed.push(...objects.map((object) => object.id));
  return flush(tenant, objects);
};
const relaxed = Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const userId = request.headers.get('cookie') ?? '';
  return Promise.resolve(people.has(userId) ? { tenantId, userId } : null);
}, audit, { authzSync: sync, kb, rateLimits: relaxed, bridgeTokenPepper: 'test-pepper-' + run,
  orchestrator: new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined }) });

async function call(who: Person, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await app.request('/api' + path, {
    method, headers: { cookie: who.id, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, text: await response.text() };
}

async function push(objects: Parameters<typeof flush>[1]) {
  for (const object of objects) await sync.markPendingCommitted(tenantId, object);
  assert.equal(await flush(tenantId, objects), true);
}

/** `names` as fake members of the company, all of one tier. */
async function join(names: readonly string[], tier: Tier): Promise<Person[]> {
  const made = names.map((name) => ({ id: 'usr_kbmr_' + hex().slice(0, 16), name }));
  await admin.transaction().execute(async (tx) => {
    for (const { id, name } of made) {
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member',
        createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
    }
  });
  for (const { id } of made) people.add(id);
  return made;
}

let boss: Person, alice: Person, ann: Person, ben: Person, cal: Person, dave: Person;
before(async () => {
  await sql`insert into tenants (id, name) values (${tenantId}, 'Move readers fixture')`.execute(admin);
  await sql`insert into "organization" (id, name, slug, "createdAt")
    values (${tenantId}, 'Move readers fixture', ${tenantId}, now())`.execute(admin);
  [boss, alice] = await join(['核心一', '核心二'], 'core');
  [ann, ben] = await join(['內圈安', '內圈本'], 'inner');
  [cal] = await join(['外圈卡'], 'outer');
  [dave] = await join(['訪客大'], 'guest');
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by,
      canonical, imported_at, imported_commit)
    values (${sourceId}, ${tenantId}, 'FAKE', 'example/fake', 'main', ${boss.id}, 60, ${boss.id}, 'postgres', now(),
      ${commit})`.execute(admin);
  await push([{ type: 'tenant', id: tenantId }]);
});
after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function channel(members: readonly Person[]) {
  const id = 'chn_kbmr_' + hex().slice(0, 16);
  await admin.transaction().execute(async (tx) => {
    await sql`insert into channels (id, tenant_id, name, visibility, created_by, data_level)
      values (${id}, ${tenantId}, ${'頻道' + id.slice(-8)}, 'private', ${boss.id}, 'internal')`.execute(tx);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      select ${tenantId}, ${id}, user_id, 'member' from unnest(${members.map((member) => member.id)}::text[]) as x(user_id)`.execute(tx);
  });
  await push([{ type: 'channel', id }]);
  return id;
}
async function project(members: readonly Person[]) {
  const id = 'ou_' + randomUUID();
  await sql`insert into org_units (id, tenant_id, kind, name, data_level, created_by)
    values (${id}, ${tenantId}, 'project', ${'專案' + id.slice(3, 11)}, 'internal', ${boss.id})`.execute(admin);
  for (const member of members) {
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${tenantId}, ${id}, 'user', ${member.id}, 'member', ${boss.id})`.execute(admin);
  }
  await push([{ type: 'org_unit', id }]);
  return id;
}

interface Space { id: string; folder: string; floor: DataLevel }
/** A folder that is set up: of the whole company, or of the people of a channel or a project, or one person's own. */
async function space(of: { channel?: string; unit?: string; owner?: Person; floor?: DataLevel } = {}): Promise<Space> {
  const made: Space = { id: 'ksp_' + hex().slice(0, 24), folder: '資料夾' + hex().slice(0, 10), floor: of.floor ?? 'public' };
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, channel_id, unit_id, owner_id, classification, awaiting_setup)
    values (${made.id}, ${tenantId}, ${sourceId}, ${made.folder},
      ${of.channel ? 'channel' : of.unit ? 'unit' : of.owner ? 'personal' : 'tenant'},
      ${of.channel ?? null}, ${of.unit ?? null}, ${of.owner?.id ?? null}, ${of.floor ?? null}, true)`.execute(admin);
  await openSpaces(admin, tenantId, [made.id]);
  await push([{ type: 'kb_space', id: made.id }]);
  return made;
}
const spaceOf = async (...members: Person[]) => space({ channel: await channel(members) });

interface Doc { id: string; path: string; name: string }
/** A document that declares `level`; the folder's floor may raise it, as in a sync. */
async function doc(where: Space, level: DataLevel = 'internal', linksTo?: Doc): Promise<Doc> {
  const mark = hex();
  const made = { id: 'kbd_kbmr_' + mark.slice(0, 16), name: '文件' + mark.slice(16, 26), path: '' };
  made.path = where.folder + '/' + made.name + '.md';
  const body = linksTo ? '見 [[' + linksTo.name + ']]' : '假資料';
  await admin.transaction().execute(async (tx) => {
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit, rev,
        links_rev)
      values (${made.id}, ${tenantId}, ${sourceId}, ${where.id}, ${made.path}, ${made.name}, ${body}, ${level},
        ${maxData(level, where.floor)}, ${commit}, 1, 1)`.execute(tx);
    await sql`insert into kb_revisions (tenant_id, doc_id, rev, path, title, body, origin, authored_at, commit)
      values (${tenantId}, ${made.id}, 1, ${made.path}, ${made.name}, ${body}, 'sync', now(), ${commit})`.execute(tx);
    if (linksTo) {
      await sql`insert into kb_links (tenant_id, from_doc_id, ord, raw, target, target_key, to_doc_id)
        values (${tenantId}, ${made.id}, 0, ${linksTo.name}, ${linksTo.name}, ${linksTo.name}, ${linksTo.id})`.execute(tx);
    }
  });
  await push([{ type: 'kb_doc', id: made.id }]);
  return made;
}
async function share(target: Doc, subject: 'user' | 'group' | 'channel', id: string, via: 'sync' | 'mention' | 'request' = 'sync') {
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id, via)
    values (${tenantId}, ${target.id}, ${subject}, ${id}, ${via})`.execute(admin);
  await push([{ type: 'kb_doc', id: target.id }]);
}
/** Ann shares her own document with the people of a channel: her message there names it, and then the share itself. */
async function shareByMention(target: Doc, channelId: string) {
  const sent = await call(ann, '/channels/' + channelId + '/messages',
    { topic: '假資料', body: '假資料', refs: [{ type: 'doc', id: target.id }] });
  assert.equal(sent.status, 201, sent.text);
  const shared = await call(ann, '/refs/share', { conversation: { scope: 'channel', id: channelId }, doc_id: target.id });
  assert.equal(shared.status, 200, shared.text);
}
/** What a sync writes for a document whose text names `who`: its own shares anew, and one that is there already stays. */
async function shareBySync(target: Doc, who: Person) {
  await admin.transaction().execute(async (tx) => {
    await sql`delete from kb_doc_shares where tenant_id = ${tenantId} and doc_id = ${target.id} and via = 'sync'`.execute(tx);
    await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id)
      values (${tenantId}, ${target.id}, 'user', ${who.id}) on conflict do nothing`.execute(tx);
  });
  await push([{ type: 'kb_doc', id: target.id }]);
}
const sharesOf = async (target: Doc) => (await sql<{ subject_id: string; via: string }>`select subject_id, via from kb_doc_shares
  where tenant_id = ${tenantId} and doc_id = ${target.id} order by subject_id`.execute(admin)).rows;
async function group(members: readonly Person[]) {
  const id = 'grp_kbmr_' + hex().slice(0, 16);
  await sql`insert into groups (id, tenant_id, name, created_by)
    values (${id}, ${tenantId}, ${'群組' + id.slice(-8)}, ${boss.id})`.execute(admin);
  for (const member of members) {
    await sql`insert into group_members (tenant_id, group_id, user_id) values (${tenantId}, ${id}, ${member.id})`.execute(admin);
  }
  await push([{ type: 'group', id }]);
  return id;
}

const move = (who: Person, target: Doc, to: Space, extra: { confirm_more_readers?: boolean; path?: string; base_rev?: number } = {}) =>
  call(who, '/kb/docs/' + target.id + '/move', { base_rev: 1, space_id: to.id, ...extra });
/** What a move that waits says: who else may read the document, and which documents link to it. */
function waits(answer: { status: number; text: string }, why = '') {
  assert.equal(answer.status, 409, why + ' ' + answer.text);
  const said = JSON.parse(answer.text) as unknown;
  const read = kbMoveMoreReaders.parse(said);
  assert.deepEqual(said, read, 'nothing beyond the contract');
  assert.deepEqual(read.error, { code: 'CONFLICT', message: kbMoveMoreReadersMessage, retryable: false });
  return read.more_readers;
}
const named = (...of: Person[]) => of.map(({ id, name }) => ({ user_id: id, name })).sort((a, b) => a.user_id.localeCompare(b.user_id));
const byId = (list: { user_id: string; name: string }[]) => list.toSorted((a, b) => a.user_id.localeCompare(b.user_id));
const only = (...of: Person[]) => ({ people: named(...of), people_count: of.length, others: false, linking: [] });
const sorted = (said: ReturnType<typeof waits>) => ({ ...said, people: byId(said.people) });

const stored = async (target: Doc) => (await sql<{ doc: Record<string, unknown>; versions: number; version: string }>`
  select to_jsonb(d) as doc, (select count(*)::int from kb_revisions r where r.tenant_id = d.tenant_id and r.doc_id = d.id) as versions,
    (select a.version::text from authz_sync a where a.tenant_id = d.tenant_id and a.object_type = 'kb_doc'
      and a.object_id = d.id) as version
  from kb_docs d where d.tenant_id = ${tenantId} and d.id = ${target.id}`.execute(admin)).rows[0];
const records = async () => (await sql<{ action: string; actor_id: string; object_id: string; metadata: Record<string, unknown> }>`
  select action, actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId} and action = 'kb.doc_moved'
  order by seq`.execute(admin)).rows;
const lastRecord = async () => (await records()).at(-1);

void test('a move that lets more people read the document waits for a confirmation, and writes nothing before it', async () => {
  const [from, to] = [await spaceOf(ann, ben), await space()];
  const target = await doc(from);
  assert.equal((await call(cal, '/kb/docs/' + target.id)).status, 404, 'control: not for Cal yet');
  const [was, before] = [await stored(target), await records()];
  pushed = [];
  for (const extra of [{}, { confirm_more_readers: false }]) {
    waits(await move(ann, target, to, extra), JSON.stringify(extra));
    assert.deepEqual([await stored(target), await records(), pushed], [was, before, []], JSON.stringify(extra));
  }
  const unclear = await call(ann, '/kb/docs/' + target.id + '/move', { base_rev: 1, space_id: to.id, confirm_more_readers: 'yes' });
  assert.equal(unclear.status, 400, unclear.text);
  assert.deepEqual([await stored(target), await records(), pushed], [was, before, []], 'only true or false');

  const moved = await move(ann, target, to, { confirm_more_readers: true });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(JSON.parse(moved.text), { rev: 2, changed: true });
  const now = await stored(target);
  assert.deepEqual([now.doc.space_id, now.doc.rev, now.versions, pushed], [to.id, 2, 2, [target.id]]);
  const added = (await records()).slice(before.length);
  assert.equal(added.length, 1);
  const { operation_id, ...metadata } = added[0].metadata;
  assert.match(String(operation_id), /^kbo_[0-9a-f]{24}$/);
  assert.deepEqual([added[0].actor_id, added[0].object_id, metadata], [ann.id, target.id,
    { rev: 2, from_space_id: from.id, to_space_id: to.id, from_level: 'internal', to_level: 'internal', readers_grew: true }]);
  assert.equal((await call(cal, '/kb/docs/' + target.id)).status, 200, 'and now Cal reads it');
});

void test('a move with nobody new on the lists the mover sees and no lower level goes at once, and the record says that nobody was added', async () => {
  const company = await space();
  for (const [why, from, to, path] of [
    ['company to company', company, await space(), undefined],
    ['company to a channel', company, await spaceOf(ann, ben), undefined],
    ['a channel to another one with the same people', await spaceOf(ann, ben), await spaceOf(ben, ann), undefined],
    ['a channel to a smaller one', await spaceOf(ann, ben, cal), await spaceOf(ann, cal), undefined],
    ['the same people in a project', await spaceOf(ann, ben), await space({ unit: await project([ann, ben]) }), undefined],
    ['the same folder', company, company, company.folder + '/子資料夾/新名稱-' + hex().slice(0, 8) + '.md'],
    ['a higher level', company, await space({ floor: 'confidential' }), undefined],
  ] as const) {
    const target = await doc(from);
    const moved = await move(ann, target, to, path ? { path } : {});
    assert.equal(moved.status, 200, why + ' ' + moved.text);
    const record = await lastRecord();
    assert.deepEqual([record?.object_id, record?.metadata.readers_grew], [target.id, false], why);
  }
  // A confirmation nobody asked for changes nothing in the record.
  const target = await doc(company);
  assert.equal((await move(ann, target, await space(), { confirm_more_readers: true })).status, 200);
  assert.deepEqual([(await lastRecord())?.object_id, (await lastRecord())?.metadata.readers_grew], [target.id, false]);
});

const strict = async (...members: Person[]) => space({ channel: await channel(members), floor: 'confidential' });
/** Ann is told that there may be more people, and not who: no name and no number. */
const unnamed = { people: [], people_count: 0, others: true, linking: [] };

void test('a move that lowers the level asks about people who are there already and could not read it', async () => {
  // The same people on both sides. Only the folder's floor keeps the document from Cal.
  const [from, to] = [await strict(alice, ann, cal), await spaceOf(alice, ann, cal)];
  const target = await doc(from);
  assert.equal((await call(cal, '/kb/docs/' + target.id)).status, 404, 'control: above what Cal reads');
  assert.deepEqual(sorted(waits(await move(alice, target, to), 'core')), only(cal), 'the core tier is told who');
  assert.deepEqual(waits(await move(ann, target, to), 'inner'), unnamed);
  const moved = await move(ann, target, to, { confirm_more_readers: true });
  assert.equal(moved.status, 200, moved.text);
  const record = await lastRecord();
  assert.deepEqual([record?.object_id, record?.metadata.from_level, record?.metadata.to_level, record?.metadata.readers_grew],
    [target.id, 'confidential', 'internal', true]);
  assert.equal((await call(cal, '/kb/docs/' + target.id)).status, 200, 'and now Cal reads it');

  // Everyone there read it at the higher level as well. The core tier has nothing to confirm; Ann hears the same as before.
  const [all, same] = [await strict(alice, ann, ben), await spaceOf(alice, ann, ben)];
  const direct = await move(alice, await doc(all), same);
  assert.equal(direct.status, 200, direct.text);
  assert.equal((await lastRecord())?.metadata.readers_grew, false);
  const again = await doc(all);
  assert.deepEqual(waits(await move(ann, again, same)), unnamed);
  assert.equal((await move(ann, again, same, { confirm_more_readers: true })).status, 200);
  assert.equal((await lastRecord())?.metadata.readers_grew, false, 'the record has what is so');

  // Nobody else is there. Ann hears the same again, and nothing is written before she confirms.
  const [alone, nobody] = [await doc(await strict(ann)), await spaceOf(ann)];
  const [was, before] = [await stored(alone), await records()];
  assert.deepEqual(waits(await move(ann, alone, nobody)), unnamed);
  assert.deepEqual([await stored(alone), await records()], [was, before]);
  const went = await move(ann, alone, nobody, { confirm_more_readers: true });
  assert.equal(went.status, 200, went.text);
  assert.equal((await lastRecord())?.metadata.readers_grew, false);
});

void test('the answer names who may read the document: by person, not by how many', async () => {
  const [from, wider] = [await spaceOf(alice, ann, ben), [alice, ann, ben, cal, dave]];
  for (const [why, to] of [['channel', await spaceOf(...wider)], ['project', await space({ unit: await project(wider) })]] as const) {
    // Dave is on the list of the target as well, but a guest does not read an internal document. Only the core tier is told.
    assert.deepEqual(sorted(waits(await move(ann, await doc(from), to), why)), only(cal, dave), why);
    assert.deepEqual(sorted(waits(await move(alice, await doc(from), to), why)), only(cal), why + ', core');
  }
  assert.deepEqual(sorted(waits(await move(ann, await doc(from, 'public'), await spaceOf(...wider)))), only(cal, dave));
  assert.deepEqual(sorted(waits(await move(ann, await doc(from), await spaceOf(ann, cal)))), only(cal),
    'one person for others: fewer on the list than before, and still someone new');
  assert.deepEqual(sorted(waits(await move(ann, await doc(await space({ owner: ann })), await spaceOf(ann, ben)))), only(ben),
    'out of a personal folder');
  // Someone joins the list who does not read the document: only the core tier's move goes at once.
  const [few, plusDave] = [await spaceOf(alice, ann), await spaceOf(alice, ann, dave)];
  assert.deepEqual(sorted(waits(await move(ann, await doc(few), plusDave))), only(dave));
  assert.equal((await move(alice, await doc(few), plusDave)).status, 200);
  assert.equal((await lastRecord())?.metadata.readers_grew, false);
});

void test('into a company folder only the core tier gets names; anyone else hears that there are more people', async () => {
  const [from, to] = [await spaceOf(ann, alice, ben), await space()];
  // Dave would not read an internal document there. Ann is not told who else would not.
  assert.deepEqual(waits(await move(ann, await doc(from), to)), unnamed);
  assert.deepEqual(sorted(waits(await move(alice, await doc(from), to))), only(boss, cal));
});

void test('the answer never tells who is in a group or a channel that the person does not see', async () => {
  const to = await spaceOf(ann, ben, cal);
  const from = await spaceOf(ann, ben);
  for (const [subject, withCal, without] of [
    ['group', await group([cal]), await group([dave])],
    ['channel', await channel([cal]), await channel([dave])],
  ] as const) {
    const answers = [];
    for (const [id, grew] of [[withCal, false], [without, true]] as const) {
      const target = await doc(from);
      await share(target, subject, id);
      answers.push((await move(ann, target, to)).text);
      assert.equal((await move(ann, target, to, { confirm_more_readers: true })).status, 200);
      assert.equal((await lastRecord())?.metadata.readers_grew, grew, subject + ': the record has what is so');
    }
    assert.equal(answers[0], answers[1], subject + ': the same answer, whether or not Cal read it already');
    assert.deepEqual(sorted(waits({ status: 409, text: answers[0] })), only(cal), subject);
  }
  // A channel that Ann is in as well: Cal is on a list she sees already, so there is nothing to ask.
  const target = await doc(from);
  await share(target, 'channel', await channel([ann, cal]));
  const moved = await move(ann, target, to);
  assert.equal(moved.status, 200, moved.text);
});

void test('below the core tier a share with one person by name does not change what a move asks', async () => {
  const [eve] = await join(['變動葛'], 'guest');
  const own = await space({ owner: ann });
  const [room, to] = [await channel([ann, eve]), await spaceOf(ann, eve)];
  await keepInChannels(eve);
  // Eve reads an internal document from the outer tier up. A share by @ or by a request leaves a guest out.
  const cases: [string, (target: Doc, tier: Tier) => Promise<void>, Partial<Record<Tier, string>>][] = [
    ['no share', () => Promise.resolve(), {}],
    ['by @', (target) => shareByMention(target, room), { outer: 'mention' }],
    ['by @ and then by a sync', async (target) => {
      await shareByMention(target, room);
      await shareBySync(target, eve);
    }, { outer: 'mention', guest: 'sync' }],
    ['by a request', (target, tier) => tier === 'outer' ? share(target, 'user', eve.id, 'request') : Promise.resolve(),
      { outer: 'request' }],
  ];
  const answers: { status: number; text: string }[] = [];
  for (const [why, prepare, via] of cases) {
    for (const tier of ['outer', 'guest'] as const) {
      await setTier(eve, tier);
      const target = await doc(own);
      await prepare(target, tier);
      assert.deepEqual(await sharesOf(target), via[tier] ? [{ subject_id: eve.id, via: via[tier] }] : [], why + ', control: ' + tier);
      const answer = await move(ann, target, to);
      assert.deepEqual(waits(answer, why + ', ' + tier), only(eve), why + ', ' + tier);
      answers.push(answer);
      assert.equal((await move(ann, target, to, { confirm_more_readers: true })).status, 200, why + ', ' + tier);
      // The record, which Ann is not told about, has what is so.
      assert.equal((await lastRecord())?.metadata.readers_grew, tier === 'outer' && !via[tier], why + ', ' + tier);
    }
  }
  assert.deepEqual(answers, answers.map(() => answers[0]), 'to the letter');
});

void test('below the core tier a move to a lower level asks the same with and without a share, and after it is taken back', async () => {
  const [eve] = await join(['變動荷'], 'guest');
  const own = await space({ owner: ann, floor: 'confidential' });
  const [room, to] = [await channel([ann, eve]), await spaceOf(ann)];
  await keepInChannels(eve);
  const answers: { status: number; text: string }[] = [];
  const ask = async (target: Doc, why: string) => {
    const answer = await move(ann, target, to);
    assert.deepEqual(waits(answer, why), unnamed, why);
    answers.push(answer);
  };
  // Eve reads a confidential document from the inner tier up.
  for (const tier of ['inner', 'outer'] as const) {
    await setTier(eve, tier);
    const target = await doc(own);
    await ask(target, tier + ', no share');
    await shareByMention(target, room);
    assert.deepEqual(await sharesOf(target), tier === 'inner' ? [{ subject_id: eve.id, via: 'mention' }] : [], 'control: ' + tier);
    await ask(target, tier + ', shared');
    const taken = await call(ann, '/kb/docs/' + target.id + '/shares/' + eve.id, undefined, 'DELETE');
    assert.ok([200, 204].includes(taken.status), taken.text);
    assert.deepEqual(await sharesOf(target), [], 'control: ' + tier);
    await ask(target, tier + ', taken back');
    assert.equal((await move(ann, target, to, { confirm_more_readers: true })).status, 200, tier);
    assert.equal((await lastRecord())?.metadata.readers_grew, false, tier);
  }
  assert.deepEqual(answers, answers.map(() => answers[0]), 'to the letter');
});

void test('the core tier is asked, without a name, when the only new reader is in a group or a channel they do not see', async () => {
  const [from, to] = [await strict(alice, ann), await spaceOf(alice, ann)];
  for (const [subject, id] of [['group', await group([cal])], ['channel', await channel([cal])]] as const) {
    const target = await doc(from);
    await share(target, subject, id);
    assert.equal((await call(cal, '/kb/docs/' + target.id)).status, 404, subject + ', control: above what Cal reads');
    assert.deepEqual(waits(await move(alice, target, to), subject), unnamed, subject);
    const moved = await move(alice, target, to, { confirm_more_readers: true });
    assert.equal(moved.status, 200, subject + ' ' + moved.text);
    assert.equal((await lastRecord())?.metadata.readers_grew, true, subject);
    assert.equal((await call(cal, '/kb/docs/' + target.id)).status, 200, subject + ': and now Cal reads it');
  }
});

void test('what the core tier is told about someone new in the folder is the same whether or not a group or a channel they do not see already lets that person read', async () => {
  const [from, to] = [await spaceOf(alice, ann, ben), await spaceOf(alice, ann, ben, cal)];
  for (const [subject, withCal, without] of [
    ['group', await group([cal]), await group([dave])],
    ['channel', await channel([cal]), await channel([dave])],
  ] as const) {
    const [reads, not] = [await doc(from), await doc(from)];
    await share(reads, subject, withCal);
    await share(not, subject, without);
    assert.equal((await call(cal, '/kb/docs/' + reads.id)).status, 200, subject + ', control: Cal reads this one already');
    assert.equal((await call(cal, '/kb/docs/' + not.id)).status, 404, subject + ', control: and not the other one');
    const [first, second] = [await move(alice, reads, to), await move(alice, not, to)];
    assert.deepEqual([first.status, first.text], [second.status, second.text], subject + ': to the letter');
    assert.deepEqual(sorted(waits(first, subject)), only(cal), subject);
  }
});

void test('someone who edits by a share is also asked about people of a folder they do not see', async () => {
  // Cal edits by a share and does not see the folder the document is in. Ben reads it there; Cal cannot know that.
  const target = await doc(await spaceOf(ann, ben));
  await share(target, 'user', cal.id);
  const to = await spaceOf(cal, ben);
  assert.deepEqual(sorted(waits(await move(cal, target, to))), only(ben), 'Ben is on the list of a channel Cal is in');
  const moved = await move(cal, target, to, { confirm_more_readers: true });
  assert.equal(moved.status, 200, moved.text);
  assert.equal((await lastRecord())?.metadata.readers_grew, false, 'the record has what is so');
});

void test('under a new name the answer lists the linking documents the person reads, and is the same without the others', async () => {
  const [from, to] = [await spaceOf(ann, ben), await spaceOf(ann, ben, cal)];
  const target = await doc(from);
  const linking = await doc(from, 'internal', target);
  const path = to.folder + '/新名稱-' + hex().slice(0, 8) + '.md';
  const without = await move(ann, target, to, { path });
  const hidden = [await doc(await space({ owner: ben }), 'internal', target), await doc(await spaceOf(ben), 'internal', target)];
  const withThem = await move(ann, target, to, { path });
  assert.deepEqual([withThem.status, withThem.text], [without.status, without.text], 'to the letter');
  assert.deepEqual(sorted(waits(withThem)), { ...only(cal), linking: [{ doc_id: linking.id, path: linking.path }] });
  // The same words with and without such documents, and also when no link changes at all.
  assert.match(kbMoveMoreReadersMessage, /可能還有你看不到的文件連到它。$/);
  assert.deepEqual(waits(await move(ann, target, to)).linking, [], 'under the same name every link stays as it is');

  const moved = await move(ann, target, to, { path, confirm_more_readers: true });
  assert.equal(moved.status, 200, moved.text);
  assert.deepEqual(JSON.parse(moved.text), { rev: 2, changed: true, updated: [linking.id], not_updated: [] });
  for (const { id } of hidden) assert.ok(!moved.text.includes(id));
});

const tiers = ['core', 'inner', 'outer', 'guest'] as const satisfies readonly Tier[];
const setTier = (who: Person, tier: Tier) =>
  sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${who.id}`.execute(admin);
/** Keeps `who` in their channels when their tier is lowered (117), so that only the tier differs between two answers. */
async function keepInChannels(who: Person) {
  const kept = await sql`update channel_members set exception = true where tenant_id = ${tenantId} and user_id = ${who.id}`
    .execute(admin);
  assert.ok(Number(kept.numAffectedRows) > 0, 'control: they are in a channel');
}

void test('below the core tier the whole answer is the same whatever tier another person has', async () => {
  const [eve] = await join(['變動伊'], 'guest');
  const members = (await sql<{ user_id: string }>`select user_id from member_tiers where tenant_id = ${tenantId}`.execute(admin)).rows;
  const allButEve = members.filter((member) => member.user_id !== eve.id).map((member) => ({ id: member.user_id, name: '' }));
  const alone = await spaceOf(ann);
  const cases = [
    ['into a channel', alone, await spaceOf(ann, eve), only(eve)],
    ['into a project', alone, await space({ unit: await project([ann, eve]) }), only(eve)],
    ['into a company folder', await spaceOf(...allButEve), await space(), unnamed],
    ['to a lower level', await strict(ann, eve), await spaceOf(ann, eve), unnamed],
    ['into a channel and to a lower level', await strict(ann), await spaceOf(ann, eve), { ...only(eve), others: true }],
    ['the same people and level', await spaceOf(ann, eve), await spaceOf(ann, eve), null],
  ] as const;
  await keepInChannels(eve);
  for (const [why, from, to, said] of cases) {
    const answers: { status: number; text: string }[] = [];
    for (const tier of tiers) {
      await setTier(eve, tier);
      const { status, text } = await move(ann, await doc(from), to);
      answers.push({ status, text });
    }
    assert.deepEqual(answers, tiers.map(() => answers[0]), why + ': to the letter');
    if (said) assert.deepEqual(waits(answers[0], why), said, why);
    else assert.equal(answers[0].status, 200, why + ' ' + answers[0].text);
  }
});

void test('a move is never let through without a question when someone new reads the document', async () => {
  const [eve] = await join(['變動芙'], 'guest');
  const froms = [await spaceOf(ann), await spaceOf(ann, eve), await space({ owner: ann })];
  const tos = [await spaceOf(ann), await spaceOf(ann, eve), await space({ unit: await project([ann, eve]) }), await space()];
  await keepInChannels(eve);
  const eves = await group([eve]);
  const docs: string[] = [];
  for (const from of froms) {
    for (const level of ['public', 'internal', 'confidential'] as const) {
      const [plain, direct, hidden] = [await doc(from, level), await doc(from, level), await doc(from, level)];
      await share(direct, 'user', eve.id);
      await share(hidden, 'group', eves);
      docs.push(plain.id, direct.id, hidden.id);
    }
  }
  interface Row { place: string; grew: boolean; asks: boolean; said: string }
  const ask = async () => withSession(db, { tenantId, userId: ann.id }, async (tx) => (await sql<Row>`
    select d.id || ' ' || s.id || ' ' || l.level as place, r.grew, r.asks,
        jsonb_build_array(r.asks, r.people, r.people_count, r.others)::text as said
      from unnest(${docs}::text[]) d(id) cross join unnest(${tos.map((to) => to.id)}::text[]) s(id)
        cross join unnest(array['public', 'internal', 'confidential', 'secret']) l(level)
        cross join lateral br_kb_move_readers(d.id, s.id, l.level) r order by 1`.execute(tx)).rows);
  let grew = 0;
  let first: Row[] | undefined;
  for (const tier of tiers) {
    await setTier(eve, tier);
    const rows = await ask();
    assert.equal(rows.length, docs.length * tos.length * 4, tier + ': an answer for each');
    // At most three rows in a failure: all of them would push the names of the other tests out of the log.
    assert.deepEqual(rows.filter((row) => row.grew && !row.asks).slice(0, 3), [], tier);
    grew += rows.filter((row) => row.grew).length;
    first ??= rows;
    const before = first.map((row) => ({ place: row.place, said: row.said }));
    const other = rows.map((row, index) => ({ place: row.place, said: row.said, before: before[index] }))
      .filter((row) => row.place !== row.before.place || row.said !== row.before.said);
    assert.deepEqual(other.slice(0, 3), [], tier + ': the same answers');
  }
  assert.ok(grew > 0, 'control: in some of them someone new reads the document');
});

void test('more than 50 people: the first 50 by name, and how many there are', async () => {
  const names = Array.from({ length: 60 }, (_, index) => '眾人' + String(index + 1).padStart(3, '0'));
  const crowd = await join(names, 'guest');
  const said = waits(await move(ann, await doc(await spaceOf(ann), 'public'), await spaceOf(ann, ...crowd.toReversed())));
  assert.deepEqual([said.people.map((person) => person.name), said.people_count, said.others], [names.slice(0, 50), 60, false]);
});

void test('a move that is refused for another reason says that reason, and nobody\'s name', async () => {
  const [from, to] = [await spaceOf(ann, ben), await spaceOf(ann, ben, cal)];
  const target = await doc(from);
  for (const [why, status, answer] of [
    ['an old version', 409, await move(ann, target, to, { base_rev: 7 })],
    ['a folder Ann is not in', 404, await move(ann, target, await spaceOf(ben, cal))],
    ['a document Cal does not read', 404, await move(cal, target, to)],
    ['the first folder of another space', 400, await move(ann, target, to, { path: from.folder + '/別的.md' })],
  ] as const) {
    assert.equal(answer.status, status, why + ' ' + answer.text);
    assert.ok(!answer.text.includes('more_readers') && !answer.text.includes(cal.name), why + ' ' + answer.text);
  }
});

void test('the function answers only someone who may move the document there, and only the API may run it', async () => {
  const [from, to] = [await spaceOf(ann, ben, dave), await spaceOf(ann, ben, cal, dave)];
  const target = await doc(from, 'public');
  const asked = (who: Person, where = to, tenant = tenantId) => withSession(db, { tenantId: tenant, userId: who.id }, async (tx) =>
    (await sql<{ grew: boolean; asks: boolean; people_count: number }>`select grew, asks, people_count
      from br_kb_move_readers(${target.id}, ${where.id}, 'public')`.execute(tx)).rows);
  assert.deepEqual(await asked(ann), [{ grew: true, asks: true, people_count: 1 }], 'control');
  assert.equal((await call(dave, '/kb/docs/' + target.id)).status, 200, 'control: Dave reads the document and is in both channels');
  assert.deepEqual(await asked(dave), [], 'a guest moves nothing');
  assert.deepEqual(await asked(boss), [], 'not in either channel');
  assert.deepEqual(await asked(ann, await spaceOf(ben, cal)), [], 'a folder Ann is not in');
  assert.deepEqual(await asked(ann, to, 'tnt_kbmr_other_' + run), [], 'another company');

  const made = (await sql<{ definer: boolean; config: string[]; roles: string[] }>`select p.prosecdef as definer, p.proconfig as config,
      array(select case when acl.grantee = 0 then 'PUBLIC' else acl.grantee::regrole::text end
        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        where acl.privilege_type = 'EXECUTE' and acl.grantee <> p.proowner order by 1) as roles
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'br_kb_move_readers'`.execute(admin)).rows;
  assert.deepEqual(made, [{ definer: true, config: ['search_path=pg_catalog, public, pg_temp'], roles: ['brain_ripple_app'] }]);
});

void test('the API description has the confirmation and the answer of a move that waits', () => {
  interface Schema { content?: { 'application/json': { schema: unknown } } }
  const paths = openApi().paths as Partial<Record<string, { post?: { requestBody: Schema; responses: Partial<Record<string, Schema>> } }>>;
  const described = paths['/api/kb/docs/{id}/move']?.post;
  assert.match(JSON.stringify(described?.requestBody), /"confirm_more_readers":/);
  const conflict = JSON.stringify(described?.responses['409']);
  assert.match(conflict, /"more_readers":/);
  assert.match(conflict, /"others":/);
});
