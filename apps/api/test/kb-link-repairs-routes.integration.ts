import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { audit } from '@brain-ripple/audit';
import { kbApiPaths, kbIndexRetried, kbLinkConfirmed, kbLinkRepairList } from '@brain-ripple/contracts/kb';
import type { KbLinkRepairDoc } from '@brain-ripple/contracts/kb';
import { sql } from 'kysely';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { memoryAuthz, unavailableAuthz } from '../src/authz.ts';
import type { Authz } from '../src/authz.ts';
import type { RateBucket } from '../src/chat.ts';
import { KbService } from '../src/kb.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { fgaTestOptions, TestAuthzSync } from './fga-test.ts';
import { admin, alreadyFailed, archive, attempts, catchUp, cleanUp, db, doc, folder, givenUp, newSource, people, rename, repairs,
  save, setUp, share, tearDown, tenantId, trash } from './kb-link-repairs-world.ts';
import type { Folder, Who } from './kb-link-repairs-world.ts';

// The routes for documents that a rename passed over (193). The database decides who is told what, which is tested in
// kb-link-repairs-access; here it is what the API gives out, and that the permission service has to agree.
const fgaUrl = process.env.OPENFGA_TEST_URL;
const pepper = 'test-pepper-' + randomUUID();
function serve(authz: Authz, documents = 1000) {
  const sync = new TestAuthzSync(db, authz, () => undefined, { retry: { off: 'the tests say which documents the service knows' } });
  const limits = Object.fromEntries(['post', 'document', 'create', 'member', 'read', 'agent'].map((bucket) =>
    [bucket, slidingWindowLimiter(bucket === 'document' ? documents : 1000, 60_000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
  const app = createApp(db, (request) => {
    const person = Object.values(people).find(({ id }) => id === request.headers.get('cookie'));
    return Promise.resolve(person ? { tenantId: person.tenant, userId: person.id } : null);
  }, audit, { authzSync: sync, kb: new KbService(db, sync, () => undefined), rateLimits: limits, bridgeTokenPepper: pepper,
    orchestrator: new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined }) });
  return { sync, app };
}
const service = fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, ...fgaTestOptions }) : memoryAuthz();
const { sync, app } = serve(service);

async function push(tenant: string, objects: Parameters<typeof sync.flush>[1]) {
  for (const object of objects) await sync.markPendingCommitted(tenant, object);
  assert.equal(await sync.flush(tenant, objects), true);
}
/** Tells the permission service about everything in the source, as the API does after a change, but not about `hidden`. */
async function known(...hidden: string[]) {
  const spaces = (await sql<{ id: string; channel_id: string | null; unit_id: string | null }>`select id, channel_id, unit_id
    from kb_spaces where tenant_id = ${tenantId} and source_id = ${source}`.execute(admin)).rows;
  const docs = (await sql<{ id: string }>`select id from kb_docs where tenant_id = ${tenantId} and source_id = ${source}`.execute(admin)).rows;
  await push(tenantId, [
    ...spaces.flatMap(({ channel_id: id }) => id === null ? [] : [{ type: 'channel' as const, id }]),
    ...spaces.flatMap(({ unit_id: id }) => id === null ? [] : [{ type: 'org_unit' as const, id }]),
    ...spaces.map(({ id }) => ({ type: 'kb_space' as const, id })),
    ...docs.filter(({ id }) => !hidden.includes(id)).map(({ id }) => ({ type: 'kb_doc' as const, id })),
  ]);
}

let source: string;
before(async () => {
  await setUp();
  await admin.transaction().execute(async (tx) => {
    for (const { id, tenant } of Object.values(people)) {
      await sql`select set_config('app.tenant_id', ${tenant}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenant}, ${id})`.execute(tx);
    }
  });
  for (const id of [tenantId, people.stranger.tenant]) await push(id, [{ type: 'tenant', id }]);
});
beforeEach(async () => { source = await newSource(); });
afterEach(cleanUp);
after(tearDown);

async function call(who: Who, path: string, body?: object, to = app) {
  const response = await to.request(path, { method: body ? 'POST' : 'GET',
    headers: { cookie: people[who].id, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
  return { status: response.status, json: await response.json() as unknown };
}
async function listed(who: Who) {
  const { status, json } = await call(who, kbApiPaths.linkRepairs);
  assert.equal(status, 200, JSON.stringify(json));
  return kbLinkRepairList.parse(json).items;
}
/** What the list says to this person about one document. */
async function told(who: Who, id: string): Promise<KbLinkRepairDoc> {
  const found = (await listed(who)).flatMap((item) => item.docs).find((one) => one.id === id);
  assert.ok(found, 'they are told about it');
  return found;
}
const messageOf = (json: unknown) => (json as { error: { message: string } }).error.message;
const missing = 'kbd_kblink_none';

/** A document of `place` that failed three times and that the rename of a document of the whole company passed over. */
async function passedOver(place: Folder, level: 'public' | 'internal' = 'internal') {
  const target = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const given = await givenUp(place, ['Old name'], { level });
  await rename('boss', target, 'New name');
  assert.deepEqual((await repairs(source)).map((repair) => repair.doc_id), [given]);
  return { given, target };
}
/** The same, and another document of the whole company has the old name by now: nothing is left to try. */
async function meantTheOther(place: Folder) {
  const target = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const holder = await doc(await folder(source, 'tenant'), { name: 'Old name', caughtUp: true });
  const given = await givenUp(place, ['Old name']);
  await rename('boss', target, 'New name');
  await catchUp(given, [{ key: 'old name', to: holder }]);
  assert.deepEqual((await repairs(source)).map((repair) => [repair.doc_id, repair.status]), [[given, 'name_reused']]);
  return { given, target };
}

// ---- The list ------------------------------------------------------------------------------------------------------
void test('who may put a document right is told its name, what is wrong and the new name of the other one', async () => {
  const { given, target } = await passedOver(await folder(source, 'channel', ['bob', 'gina']), 'public');
  await alreadyFailed(given, 3, 'index');
  await known();
  const items = await listed('bob');
  assert.deepEqual(items.map(({ source_id, outdated, counts }) => ({ source_id, outdated, counts })),
    [{ source_id: source, outdated: true, counts: undefined }], 'no number for who is not in the core');
  const [{ docs }] = items;
  assert.equal(docs.length, 1, 'one entry for the links and the index of a document');
  const [{ path, title, rev, seen_at, ...rest }] = docs;
  assert.deepEqual([rev, path.endsWith('/' + title + '.md'), typeof seen_at], [2, true, 'string']);
  assert.deepEqual({ ...rest, repairs: rest.repairs.map((one) => [one.status, one.target?.id, one.target?.path.split('/')[1]]) },
    { id: given, archived: false, can_retry: true, link_failed: true, index_failed: true, repairs: [['retryable', target, 'New name.md']] });
  // A guest who only reads it knows that something is not up to date, and nothing else.
  assert.deepEqual(await listed('gina'), [{ source_id: source, outdated: true, docs: [] }]);
});

void test('a source with nothing to tell is not in the list, and neither is anything in the list of another company', async () => {
  const channel = await folder(source, 'channel', ['bob']);
  const target = await doc(channel, { name: 'Old name', caughtUp: true });
  await givenUp(channel, ['Old name']);
  await known();
  await rename('bob', target, 'New name');
  assert.equal((await listed('bob')).length, 1, 'control: there is something to tell');
  assert.deepEqual(await listed('dave'), [], 'they read nothing of the source');
  assert.deepEqual(await listed('stranger'), []);
});

void test('a personal document is on the list of its owner alone, also when it is shared with the core', async () => {
  const { given } = await passedOver(await folder(source, 'personal', ['bob']));
  await share(given, 'alice');
  await alreadyFailed(given, 3, 'index');
  await known();
  assert.deepEqual(await listed('alice'), []);
  assert.deepEqual(await listed('dave'), []);
  assert.equal((await told('bob', given)).link_failed, true);
  // Last: opening a document works its links out, and then they have not failed any more.
  assert.equal((await call('alice', kbApiPaths.doc(given))).status, 200, 'control: they read it');
});

void test('the core gets the numbers, and no name of a document in a channel it is not in', async () => {
  const channel = await folder(source, 'channel', ['bob']);
  const hidden = await givenUp(channel, []);
  await alreadyFailed(hidden, 3, 'index');
  const own = await givenUp(await folder(source, 'tenant'), []);
  await known();
  const [item] = await listed('alice');
  assert.deepEqual(item.counts, { link: { documents: 2, elsewhere: 1 }, index: { documents: 1, elsewhere: 1 } });
  assert.deepEqual(item.docs.map((one) => one.id), [own]);
  assert.equal(JSON.stringify(item).includes(hidden) || JSON.stringify(item).includes(channel.name), false);
});

void test('the places that need a person are listed once, after the others, and those by path', async () => {
  const everybody = await folder(source, 'tenant');
  const closed = await folder(source, 'channel', ['dave']);
  const names = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
  const readable: string[] = [];
  for (const name of names) readable.push(await doc(everybody, { name, caughtUp: true }));
  const unreadable = [await doc(closed, { name: 'Seven', caughtUp: true }), await doc(closed, { name: 'Eight', caughtUp: true })];
  const given = await givenUp(await folder(source, 'channel', ['bob']), [...names, 'Seven', 'Eight']);
  for (const [at, id] of readable.entries()) await rename('boss', id, String(9 - at) + ' new');
  for (const [at, id] of unreadable.entries()) await rename('dave', id, 'Hidden ' + String(at));
  assert.equal((await repairs(source)).length, 8);
  await known();
  assert.deepEqual((await told('bob', given)).repairs.map(({ status, target }) => [status, target?.path.split('/')[1]]),
    [...['4', '5', '6', '7', '8', '9'].map((at) => ['retryable', at + ' new.md']), ['manual', undefined]]);
});

// ---- The permission service has to agree ---------------------------------------------------------------------------
void test('a document the permission service does not know is not on the list and cannot be put right', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  await alreadyFailed(given, 3, 'index');
  await known(given);
  const [item] = await listed('bob');
  assert.deepEqual(item.docs, []);
  assert.equal(JSON.stringify(item).includes(given), false);
  const look = { rev: 2, seen_at: new Date().toISOString() };
  for (const [path, body] of [[kbApiPaths.docLinksRetry(given), {}], [kbApiPaths.docLinksConfirm(given), look],
    [kbApiPaths.docIndexRetry(given), {}]] as const) assert.equal((await call('bob', path, body)).status, 404, path);
  assert.deepEqual((await attempts([given])).map((row) => [row.kind, row.failures]), [['index', 3]]);
  assert.equal((await repairs(source)).length, 1);
});

void test('a target the permission service does not know looks like any other target that is not readable', async () => {
  const { given, target } = await passedOver(await folder(source, 'channel', ['bob']));
  await known(target);
  assert.deepEqual((await told('bob', given)).repairs, [{ status: 'manual', target: null }]);
});

void test('that some links were not updated is told only to who also reads a document for the permission service', async () => {
  await givenUp(await folder(source, 'channel', ['bob']), []);
  const only = await doc(await folder(source, 'tenant'), { caughtUp: true });
  await known(only);
  assert.deepEqual(await listed('dave'), []);
  await known();
  assert.deepEqual(await listed('dave'), [{ source_id: source, outdated: true, docs: [] }]);
});

void test('without the permission service nothing is listed and nothing is put right', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const down = serve(unavailableAuthz).app;
  assert.equal((await call('bob', kbApiPaths.linkRepairs, undefined, down)).status, 503);
  assert.equal((await call('bob', kbApiPaths.docLinksRetry(given), {}, down)).status, 503);
  assert.equal((await call('bob', kbApiPaths.docIndexRetry(given), {}, down)).status, 503);
  assert.equal((await call('bob', kbApiPaths.docLinksConfirm(given), { rev: 2, seen_at: new Date().toISOString() }, down)).status, 503);
  assert.equal((await repairs(source)).length, 1);
});

// ---- One answer for every document that is not theirs to put right -------------------------------------------------
void test('a missing, unreadable, foreign, archived or trashed document and one that is up to the core get the same answer', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  const company = await givenUp(await folder(source, 'tenant'), []);
  const archived = await givenUp(await folder(source, 'channel', ['bob']), []);
  const trashed = await givenUp(await folder(source, 'channel', ['bob']), []);
  await archive(archived, true);
  await trash('bob', trashed, true);
  await known();
  const cases: [Who, string][] = [['bob', missing], ['bob', 'not an id'], ['erin', given], ['stranger', given], ['bob', company],
    ['bob', archived], ['bob', trashed]];
  const { seen_at } = await told('bob', given);
  assert.ok(seen_at);
  for (const [make, body] of [[kbApiPaths.docLinksRetry, {}], [kbApiPaths.docLinksConfirm, { rev: 2, seen_at }],
    [kbApiPaths.docIndexRetry, {}]] as const) {
    const first = await call('bob', make(missing), body);
    assert.equal(first.status, 404);
    for (const [who, id] of cases) assert.deepEqual(await call(who, make(encodeURIComponent(id)), body), first, make(id) + ' ' + who);
  }
  assert.equal((await repairs(source)).length, 1, 'nothing was closed');
});

// ---- Putting right -------------------------------------------------------------------------------------------------
/** A request that would wait for good is given up here, so that the test fails and does not hang. */
const inTime = <T>(answer: Promise<T>) => Promise.race([answer, new Promise<never>((_resolve, reject) => {
  setTimeout(() => { reject(new Error('fixture: it still waits for the lock')); }, 12_000).unref();
})]);

void test('trying the links again gives the new name to the text, and the document is off the list', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob']));
  await known();
  const { status, json } = await call('bob', kbApiPaths.docLinksRetry(given), {});
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(json, { status: 'done', rev: 3, changed: true });
  assert.deepEqual(await listed('bob'), []);
});

void test('trying the links again where a person has to look says only that, and the document stays on the list', async () => {
  const { given, target } = await passedOver(await folder(source, 'channel', ['bob']));
  await known(target);
  assert.deepEqual(await call('bob', kbApiPaths.docLinksRetry(given), {}),
    { status: 200, json: { status: 'manual', rev: 2, changed: false } });
  assert.deepEqual((await told('bob', given)).repairs, [{ status: 'manual', target: null }]);
});

void test('links that are not worked out yet are told as such, with the text already written', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob']));
  await catchUp(given, [{ key: 'old name', to: null }]);
  await known();
  const answer = await admin.transaction().execute(async (tx) => {
    await sql`select from kb_links where tenant_id = ${tenantId} and from_doc_id = ${given} for update`.execute(tx);
    return inTime(call('bob', kbApiPaths.docLinksRetry(given), {}));
  });
  assert.deepEqual(answer, { status: 200, json: { status: 'behind', rev: 3, changed: true } });
});

void test('trying the links again while somebody else works in the source is refused and asks to wait', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob']));
  await known();
  const { status, json } = await admin.transaction().execute(async (tx) => {
    await sql`select from kb_sources where tenant_id = ${tenantId} and id = ${source} for no key update`.execute(tx);
    return inTime(call('bob', kbApiPaths.docLinksRetry(given), {}));
  });
  assert.deepEqual([status, messageOf(json)], [409, '連結還在整理，請稍後再試。']);
  assert.deepEqual((await repairs(source)).map((repair) => [repair.doc_id, repair.status]), [[given, 'retryable']]);
});

void test('trying the links again counts for the limit of saves in a minute', async () => {
  const { given } = await passedOver(await folder(source, 'channel', ['bob']));
  await known();
  const limited = serve(service, 1).app;
  assert.equal((await call('bob', kbApiPaths.docLinksRetry(given), {}, limited)).status, 200);
  assert.equal((await call('bob', kbApiPaths.docLinksRetry(given), {}, limited)).status, 429);
});

void test('what the list said goes back with a confirmation, which is recorded and takes the document off the list', async () => {
  const { given } = await meantTheOther(await folder(source, 'tenant'));
  await known();
  const { rev, seen_at, repairs: open } = await told('alice', given);
  assert.deepEqual(open.map((one) => one.status), ['name_reused']);
  const { status, json } = await call('alice', kbApiPaths.docLinksConfirm(given), { rev, seen_at });
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(kbLinkConfirmed.parse(json), { confirmed: true });
  assert.deepEqual(await listed('alice'), []);
  const recorded = (await sql<{ actor_id: string; metadata: unknown }>`select actor_id, metadata from audit_records
    where tenant_id = ${tenantId} and action = 'kb.link_repairs_confirmed' and object_id = ${given}`.execute(admin)).rows;
  assert.deepEqual(recorded, [{ actor_id: people.alice.id, metadata: { closed_repair_count: 1 } }]);
});

void test('a confirmation of a text that somebody changed since is refused and asks to look again', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  await known();
  const { rev, seen_at } = await told('bob', given);
  await save(given, 'FAKE [[Old name]] and more');
  const answer = await call('bob', kbApiPaths.docLinksConfirm(given), { rev, seen_at });
  assert.deepEqual([answer.status, messageOf(answer.json)], [409, '內容已變更，請重新看過再確認。']);
  assert.equal((await repairs(source)).length, 1);
});

void test('a confirmation before the links are worked out is refused and asks to wait', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  await save(given, 'FAKE [[Old name]] and more');
  await known();
  const { rev, seen_at } = await told('bob', given);
  const answer = await call('bob', kbApiPaths.docLinksConfirm(given), { rev, seen_at });
  assert.deepEqual([answer.status, messageOf(answer.json)], [409, '連結還在整理，請稍後再試。']);
  assert.equal((await repairs(source)).length, 1);
});

void test('a confirmation says what it is about, and nothing else', async () => {
  const { given } = await meantTheOther(await folder(source, 'channel', ['bob']));
  await known();
  const { rev, seen_at } = await told('bob', given);
  for (const body of [{}, { rev }, { seen_at }, { rev, seen_at: 'yesterday' }, { rev, seen_at, target: missing }]) {
    assert.equal((await call('bob', kbApiPaths.docLinksConfirm(given), body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await repairs(source)).length, 1);
});

void test('the search index of a document goes back in the queue with its failures at none', async () => {
  const given = await doc(await folder(source, 'channel', ['bob']), { caughtUp: true });
  await alreadyFailed(given, 3, 'index');
  await known();
  assert.equal((await told('bob', given)).index_failed, true);
  const { status, json } = await call('bob', kbApiPaths.docIndexRetry(given), {});
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(kbIndexRetried.parse(json), { queued: true });
  assert.deepEqual((await attempts([given])).map((row) => [row.kind, row.failures]), [['index', 0]]);
  assert.deepEqual(await listed('bob'), []);
});
