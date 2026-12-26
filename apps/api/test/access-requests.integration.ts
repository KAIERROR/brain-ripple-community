import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { accessRequestApiPaths, accessRequestList, accessRequestOwn } from '@brain-ripple/contracts/access-requests';
import { computerUseRunningText } from '@brain-ripple/contracts/desktop';
import type { Tier } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import { syncDatabaseUrl } from '../src/deployment-guard.ts';
import { MemberRequestRetention } from '../src/member-requests.ts';
import { TierChanges } from '../src/members.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { mayRunComputerUse } from './computer-use-run.ts';
import { TestAuthzSync } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const syncDb = openDb(syncDatabaseUrl(process.env) ?? url, undefined, { max: 2, name: 'access request test pool' });
const sync = new TestAuthzSync(db, memoryAuthz(), undefined, { syncDb });
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync));
const tierChanges = new TierChanges(db, audit, sync, orchestrator);
const hex = () => randomUUID().replaceAll('-', '');
const list = accessRequestApiPaths.list.slice(4);

after(async () => {
  await sync.stopRetry();
  await db.destroy();
  await admin.destroy();
  await syncDb.destroy();
});

/** Reads until it gives what is wanted: owners are told after the answer, in a transaction of its own. */
async function settles<T>(read: () => Promise<T>, want: T) {
  for (let tries = 0; tries < 50; tries += 1) {
    try {
      assert.deepEqual(await read(), want);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.deepEqual(await read(), want);
}

/** The first core member is the workspace admin. Every name starts with FAKE-NAME, so a leak is easy to find. */
async function fixture(tiers: Record<string, Tier>, changes: TierChanges = tierChanges) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_acr_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name, index) => [name, 'usr_acr_' + String(index) + '_' + suffix]));
  const sourceId = 'kbs_acr_' + suffix;
  const spaces: Record<string, string> = {};
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'FAKE access requests')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt")
      values (${tenantId}, 'FAKE access requests', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name: 'FAKE-NAME ' + name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() -
        make_interval(days => 10) where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
    const first = Object.values(ids)[0];
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${sourceId}, ${tenantId}, 'FAKE', 'example/fake', 'main', ${first}, 60, ${first})`.execute(tx);
    for (const [name, id] of Object.entries(ids)) {
      spaces[name] = 'ksp_' + hex().slice(0, 24);
      await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
        values (${spaces[name]}, ${tenantId}, ${sourceId}, ${'personal-' + name}, 'personal', ${id}, true)`.execute(tx);
    }
    await openSpaces(tx, tenantId, Object.values(spaces));
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  const app = createApp(db, (request) => {
    const who = request.headers.get('cookie');
    const userId = who ? ids[who] : undefined;
    return Promise.resolve(userId ? { tenantId, userId } : null);
  }, audit, { authzSync: sync, orchestrator, tierChanges: changes });
  async function call(who: string, resource: string, method = 'GET', body?: object) {
    const response = await app.request('/api' + resource, {
      method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, cache: response.headers.get('cache-control'), body: response.status === 204 ? null : await response.json() as unknown };
  }
  async function ask(who: string, kind: 'channel' | 'doc', target: string) {
    const answer = await call(who, list, 'POST', { kind, target_id: target });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return accessRequestOwn.parse(answer.body).id;
  }
  async function channel(who: string, input: { visibility?: 'public' | 'private'; data_level?: string } = {}) {
    const answer = await call(who, '/channels', 'POST', { name: 'fake-room-' + randomUUID().slice(0, 8), visibility: 'private', ...input });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return (answer.body as { id: string }).id;
  }
  /** A personal document of `who`, made past the API. */
  async function doc(who: string, level = 'internal') {
    const id = 'kbd_acr_' + hex().slice(0, 16);
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
      values (${id}, ${tenantId}, ${sourceId}, ${spaces[who]}, ${'personal-' + who + '/' + id + '.md'}, 'FAKE title',
        'FAKE body', ${level}, ${level}, ${'a'.repeat(40)})`.execute(admin);
    return id;
  }
  const decide = (who: string, id: string, decision: 'grant' | 'decline') =>
    call(who, '/access-requests/' + id + '/decision', 'POST', { decision });
  const toMe = async (who: string) => accessRequestList.parse((await call(who, list + '?view=to_me')).body).items;
  const mine = async (who: string) => accessRequestList.parse((await call(who, list + '?view=mine')).body).items;
  const stored = async (id: string) => (await sql<{ status: string; decided_by: string | null }>`select status, decided_by
    from access_requests where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows.at(0);
  /** The owner's side: who said no (null when the facts changed), or undefined when nobody did. */
  const refused = async (id: string) => (await sql<{ who: string | null }>`select refused_by as who from access_requests
    where tenant_id = ${tenantId} and id = ${id} and refused_at is not null`.execute(admin)).rows.at(0);
  const inChannel = async (id: string, who: string) => (await sql`select 1 from channel_members where tenant_id = ${tenantId}
    and channel_id = ${id} and user_id = ${ids[who]}`.execute(admin)).rows.length;
  const shares = async (docId: string, who: string) => (await sql<{ via: string; role: string }>`select via, role from kb_doc_shares
    where tenant_id = ${tenantId} and doc_id = ${docId} and subject = 'user' and subject_id = ${ids[who]}`.execute(admin))
    .rows.map((row) => row.via + ' ' + row.role);
  async function records() {
    const chain = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ action: string; actor_id: string | null; object_id: string | null; metadata: unknown }>`select action,
      actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId}
      and action like 'access_request.%' order by seq`.execute(admin)).rows;
  }
  const notices = async (who: string) => (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId}
    and owner_id = ${ids[who]} and role = 'staff'`.execute(admin)).rows.map((row) => row.body).filter((body) => body.includes('頻道或文件'));
  const session = (who: string) => ({ tenantId, userId: ids[who] });
  return { tenantId, ids, call, ask, channel, doc, decide, toMe, mine, stored, refused, inChannel, shares, records, notices, session };
}

void test('the owner hears of it and adds the person to the channel; the workspace admin is not asked', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner' });
  const room = await f.channel('ian');
  const id = await f.ask('ivy', 'channel', room);
  await settles(() => f.notices('ian'), ['有人申請看你的頻道或文件。']);
  assert.deepEqual(await f.notices('alice'), [], 'the admin hears nothing');
  assert.deepEqual(await f.toMe('alice'), [], 'the admin does not see it');
  assert.equal((await f.decide('alice', id, 'grant')).status, 404, 'the admin may not decide it');
  const item = (await f.toMe('ian')).at(0);
  assert.deepEqual(item && { id: item.id, view: item.view }, { id, view: 'owner' });
  const granted = await f.decide('ian', id, 'grant');
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  assert.equal(await f.inChannel(room, 'ivy'), 1);
  assert.deepEqual(await f.stored(id), { status: 'granted', decided_by: f.ids.ian });
  assert.equal((await f.mine('ivy'))[0]?.view, 'requester');
  assert.deepEqual(await f.notices('ivy'), ['你申請看的頻道或文件，擁有者已經開給你了。']);
  assert.equal((await f.decide('ian', id, 'grant')).status, 404, 'decided once');
});

void test('a guest asks for nothing, and the answer does not tell whether the channel or document exists', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', greta: 'guest' });
  assert.equal((await f.call('greta', list, 'POST', { kind: 'channel', target_id: await f.channel('alice') })).status, 403);
  for (const view of ['mine', 'to_me']) assert.equal((await f.call('greta', list + '?view=' + view)).status, 404, 'a guest has no list');
  const [room, paper] = [await f.channel('alice'), await f.doc('alice')];
  const shape = async (kind: 'channel' | 'doc', target: string) => {
    const answer = await f.call('ivy', list, 'POST', { kind, target_id: target });
    const own = accessRequestOwn.parse(answer.body);
    return [answer.status, answer.cache, own.state, own.granted_at];
  };
  assert.deepEqual(await shape('channel', room), await shape('channel', 'chn_' + hex().slice(0, 24)));
  assert.deepEqual(await shape('doc', paper), await shape('doc', 'kbd_' + hex().slice(0, 24)));
  assert.equal((await f.call('ivy', list, 'POST', { kind: 'channel', target_id: room })).status, 409, 'one open request per thing');
  assert.equal((await f.call('ivy', list, 'POST', { kind: 'doc', target_id: 'not-an-id' })).status, 400);
});

void test('a declined or voided request looks to the person who asked like one for nothing', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  const [room, secretRoom, none] = [await f.channel('alice'), await f.channel('alice', { data_level: 'secret' }),
    'chn_' + hex().slice(0, 24)];
  const [declined, voided, nothing] = [await f.ask('ivy', 'channel', room), await f.ask('ivy', 'channel', secretRoom),
    await f.ask('ivy', 'channel', none)];
  assert.equal((await f.decide('alice', declined, 'decline')).status, 200);
  assert.equal((await f.decide('alice', voided, 'grant')).status, 409, 'the tier no longer reads that level');
  assert.equal(await f.inChannel(secretRoom, 'ivy'), 0);
  assert.deepEqual([await f.refused(declined), await f.refused(voided), await f.refused(nothing)],
    [{ who: f.ids.alice }, { who: null }, undefined], 'kept on the owner\'s side');
  assert.deepEqual(await f.toMe('alice'), [], 'the owner is not asked again');
  assert.equal((await f.decide('alice', declined, 'grant')).status, 404, 'decided once');
  // The list, asking again, and taking it back: each the same as for a channel that does not exist.
  const look = async (id: string) => {
    const item = (await f.mine('ivy')).find((row) => row.id === id);
    return item?.view === 'requester' ? [item.state, item.granted_at] : item;
  };
  assert.deepEqual(await look(nothing), ['open', null]);
  for (const id of [declined, voided]) assert.deepEqual(await look(id), await look(nothing));
  const again = async (target: string) => {
    const answer = await f.call('ivy', list, 'POST', { kind: 'channel', target_id: target });
    return [answer.status, answer.body];
  };
  const twice = await again(none);
  assert.equal(twice[0], 409);
  for (const target of [room, secretRoom]) assert.deepEqual(await again(target), twice);
  const takeBack = async (id: string) => {
    const answer = await f.call('ivy', '/access-requests/' + id + '/withdraw', 'POST');
    const own = accessRequestOwn.parse(answer.body);
    return [answer.status, own.state, own.granted_at];
  };
  const [first, ...rest] = [await takeBack(nothing), await takeBack(declined), await takeBack(voided)];
  assert.deepEqual(first, [200, 'withdrawn', null]);
  for (const answer of rest) assert.deepEqual(answer, first);
  assert.deepEqual(await f.notices('ivy'), [], 'only a yes is told');
});

void test('only the person who asked sees a request or takes it back, and only while not a guest', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ida: 'inner' });
  const room = await f.channel('alice');
  const id = await f.ask('ivy', 'channel', room);
  // Past the route too: the functions themselves answer only for the caller's own requests.
  const listed = (who: string, request: string | null) => withSession(db, f.session(who), async (tx) =>
    (await sql<{ id: string }>`select id from br_my_access_requests(${request}, null, 51)`.execute(tx)).rows.map((row) => row.id));
  const takeBack = (who: string) => withSession(db, f.session(who), async (tx) =>
    (await sql<{ answer: string }>`select br_withdraw_access_request(${id}) as answer`.execute(tx)).rows.at(0)?.answer);
  for (const who of ['ida', 'alice']) {
    assert.deepEqual(await f.mine(who), [], who + ' does not see it');
    assert.deepEqual([await listed(who, null), await listed(who, id)], [[], []], who + ' does not list it');
    assert.equal((await f.call(who, '/access-requests/' + id + '/withdraw', 'POST')).status, 404, who + ' may not take it back');
    assert.equal(await takeBack(who), 'missing', who + ' may not take it back past the route');
  }
  assert.equal((await f.stored(id))?.status, 'open', 'still waiting');
  assert.notEqual(await f.ask('ida', 'channel', room), id, 'somebody else may ask for the same thing');
  assert.deepEqual(await listed('ivy', null), [id]);
  // Made a guest: no list and no taking back, even past the route.
  await sql`update member_tiers set tier = 'guest' where tenant_id = ${f.tenantId} and user_id = ${f.ids.ivy}`.execute(admin);
  assert.deepEqual(await listed('ivy', null), [], 'a guest lists nothing');
  assert.equal(await takeBack('ivy'), 'missing', 'a guest takes nothing back');
  assert.equal((await f.stored(id))?.status, 'open');
});

void test('ten open, and ten in a day, counted the same whether the thing asked for exists or not', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  const rooms: string[] = [];
  for (let index = 0; index < 6; index += 1) rooms.push(await f.channel('alice'));
  const nothing = () => 'chn_' + hex().slice(0, 24);
  const asked: string[] = [];
  for (let index = 0; index < 10; index += 1) asked.push(await f.ask('ivy', 'channel', index % 2 === 0 ? rooms[index / 2] ?? '' : nothing()));
  const over = async (target: string) => {
    const answer = await f.call('ivy', list, 'POST', { kind: 'channel', target_id: target });
    return [answer.status, answer.body];
  };
  const full = await over(nothing());
  assert.equal(full[0], 409, 'the eleventh open one');
  assert.deepEqual(await over(rooms[5] ?? ''), full);
  assert.equal((await f.call('ivy', '/access-requests/' + (asked[0] ?? '') + '/withdraw', 'POST')).status, 200);
  assert.deepEqual(await over(nothing()), full, 'a withdrawn one still counts toward ten a day');
  assert.deepEqual(await over(rooms[5] ?? ''), full);
  await sql`update access_requests set created_at = now() - interval '25 hours' where tenant_id = ${f.tenantId}`.execute(admin);
  assert.equal((await f.call('ivy', list, 'POST', { kind: 'channel', target_id: rooms[5] })).status, 201, 'nine open, none today');
});

void test('the answer does not wait for the owners to be told', async () => {
  const opener: { open?: () => void } = {};
  const gate = new Promise<void>((resolve) => {
    opener.open = () => { resolve(); };
  });
  const held = Object.create(tierChanges) as TierChanges;
  held.notify = async (...args) => {
    await gate;
    await tierChanges.notify(...args);
  };
  const f = await fixture({ alice: 'core', ivy: 'inner' }, held);
  const room = await f.channel('alice');
  try {
    const answer = await Promise.race([f.call('ivy', list, 'POST', { kind: 'channel', target_id: room }),
      new Promise((resolve) => {
        setTimeout(() => { resolve('still waiting'); }, 5000);
      })]);
    assert.notEqual(answer, 'still waiting', 'the answer came after the notice');
    assert.equal((answer as { status: number }).status, 201);
    assert.deepEqual(await f.notices('alice'), []);
  } finally {
    opener.open?.();
  }
  await settles(() => f.notices('alice'), ['有人申請看你的頻道或文件。']);
});

void test('the owner of a personal document shares it once the tier reads its level', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner' });
  const [open, secret] = [await f.doc('ian'), await f.doc('ian', 'secret')];
  const [toOpen, toSecret] = [await f.ask('ivy', 'doc', open), await f.ask('ivy', 'doc', secret)];
  assert.deepEqual((await f.toMe('alice')).length, 0, 'core does not see a personal document');
  assert.equal((await f.decide('ian', toOpen, 'grant')).status, 200);
  assert.deepEqual(await f.shares(open, 'ivy'), ['request edit']);
  assert.equal((await f.decide('ian', toSecret, 'grant')).status, 409);
  assert.deepEqual(await f.shares(secret, 'ivy'), []);
  // As a share by @: only what the owner can read now. A document in the trash is not handed out.
  const trashed = await f.doc('ian');
  const toTrashed = await f.ask('ivy', 'doc', trashed);
  await sql`update kb_docs set trashed_at = now(), trashed_by = ${f.ids.ian}
    where tenant_id = ${f.tenantId} and id = ${trashed}`.execute(admin);
  assert.equal((await f.decide('ian', toTrashed, 'grant')).status, 409);
  assert.deepEqual(await f.shares(trashed, 'ivy'), []);
  assert.deepEqual(await f.refused(toTrashed), { who: null });
  const taken = await f.call('ian', '/kb/docs/' + open + '/shares/' + f.ids.ivy, 'DELETE');
  assert.ok([200, 204].includes(taken.status), JSON.stringify(taken.body));
  assert.deepEqual(await f.shares(open, 'ivy'), [], 'taken back like any other share');
});

void test('while the owner\'s Computer Use may run, a yes waits and the request stays open; a no does not wait', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner' });
  const [paper, other, room] = [await f.doc('ian'), await f.doc('ian'), await f.channel('ian')];
  const [toPaper, toOther, toRoom] = [await f.ask('ivy', 'doc', paper), await f.ask('ivy', 'doc', other),
    await f.ask('ivy', 'channel', room)];
  const waits = async (id: string) => {
    const { status, body } = await f.decide('ian', id, 'grant');
    assert.equal(status, 400, JSON.stringify(body));
    assert.ok(JSON.stringify(body).includes(computerUseRunningText), JSON.stringify(body));
    assert.deepEqual(await f.stored(id), { status: 'open', decided_by: null });
    assert.equal(await f.refused(id), undefined, 'nobody said no');
  };
  const run = await mayRunComputerUse(admin, f.tenantId, f.ids.ian);
  for (const id of [toPaper, toRoom]) await waits(id);
  assert.deepEqual(await f.shares(paper, 'ivy'), []);
  assert.equal(await f.inChannel(room, 'ivy'), 0);
  assert.equal((await f.toMe('ian')).length, 3, 'all still in the owner\'s list');
  assert.equal((await f.decide('ian', toOther, 'decline')).status, 200);
  await run.stop('1 second');
  await waits(toPaper);
  await run.stop('11 seconds');
  for (const id of [toPaper, toRoom]) assert.equal((await f.decide('ian', id, 'grant')).status, 200);
  assert.deepEqual(await f.shares(paper, 'ivy'), ['request edit']);
  assert.equal(await f.inChannel(room, 'ivy'), 1);
  assert.deepEqual((await f.records()).map((row) => row.action).filter((action) => action !== 'access_request.created'),
    ['access_request.declined', 'access_request.granted', 'access_request.granted'], 'a waiting yes leaves no record');
});

void test('of two decisions at once, one wins', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  const id = await f.ask('ivy', 'channel', await f.channel('alice'));
  const answers = await Promise.all([f.decide('alice', id, 'grant'), f.decide('alice', id, 'decline')]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 404]);
  assert.equal((await f.records()).filter((row) => row.action !== 'access_request.created').length, 1);
});

void test('somebody who leaves takes their requests with them; a request to somebody who left stays like one for nothing', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner', oscar: 'outer' });
  const room = await f.channel('ian');
  const [byIvy, byOscar, forNothing] = [await f.ask('ivy', 'channel', room), await f.ask('oscar', 'doc', await f.doc('ian')),
    await f.ask('oscar', 'doc', 'kbd_' + hex().slice(0, 24))];
  assert.equal((await f.call('alice', '/members/' + f.ids.ivy, 'DELETE')).status, 204);
  assert.equal(await f.stored(byIvy), undefined);
  assert.equal((await f.decide('ian', byIvy, 'grant')).status, 404);
  assert.equal((await f.call('alice', '/members/' + f.ids.ian, 'DELETE')).status, 204);
  assert.deepEqual(await f.stored(byOscar), await f.stored(forNothing));
  const states = Object.fromEntries((await f.mine('oscar')).map((item) => [item.id, item.view === 'requester' ? item.state : item.view]));
  assert.deepEqual(states, { [byOscar]: 'open', [forNothing]: 'open' });
});

void test('another company sees none of it, through the API or as the application role', async () => {
  const [ours, theirs] = [await fixture({ alice: 'core', ivy: 'inner' }), await fixture({ alice: 'core', ivy: 'inner' })];
  const room = await ours.channel('alice');
  const id = await ours.ask('ivy', 'channel', room);
  assert.equal((await theirs.decide('alice', id, 'grant')).status, 404);
  assert.equal((await theirs.call('ivy', '/access-requests/' + id + '/withdraw', 'POST')).status, 404);
  assert.equal((await theirs.call('ivy', list, 'POST', { kind: 'channel', target_id: room })).status, 201, 'asking tells nothing');
  assert.deepEqual(await theirs.toMe('alice'), []);
  assert.equal((await ours.stored(id))?.status, 'open');
  const rows = await withSession(db, theirs.session('alice'), (tx) => sql`select id from access_requests`.execute(tx)).catch((error: unknown) => error);
  assert.equal((rows as { code?: string }).code, '42501', 'the table is not the application role\'s to read');
});

void test('the daily sweep ends old open requests and deletes old closed ones, once', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner' });
  const [openYoung, openOld, closedYoung, closedOld, refusedOld] = [await f.ask('ivy', 'channel', await f.channel('alice')),
    await f.ask('ivy', 'channel', await f.channel('alice')), await f.ask('ivy', 'channel', await f.channel('alice')),
    await f.ask('ivy', 'channel', await f.channel('alice')), await f.ask('ivy', 'channel', await f.channel('alice'))];
  for (const id of [closedYoung, closedOld]) assert.equal((await f.call('ivy', '/access-requests/' + id + '/withdraw', 'POST')).status, 200);
  assert.equal((await f.decide('alice', refusedOld, 'decline')).status, 200);
  const age = (id: string, column: 'created_at' | 'decided_at', ago: string) => sql`update access_requests
    set ${sql.ref(column)} = now() - ${ago}::interval where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  await age(openYoung, 'created_at', '90 days -1 minute');
  await age(openOld, 'created_at', '90 days 1 second');
  await age(refusedOld, 'created_at', '90 days 1 second');
  await age(closedYoung, 'decided_at', '30 days -1 minute');
  await age(closedOld, 'decided_at', '30 days 1 second');
  const sweep = new MemberRequestRetention(db, audit, { syncDb });
  await sweep.sweep();
  assert.equal((await f.stored(openYoung))?.status, 'open');
  assert.deepEqual(await f.stored(openOld), { status: 'expired', decided_by: null });
  assert.deepEqual(await f.stored(refusedOld), await f.stored(openOld), 'a refused one ends when an open one does');
  assert.equal((await f.stored(closedYoung))?.status, 'withdrawn');
  assert.equal(await f.stored(closedOld), undefined);
  const expired = (await f.records()).filter((row) => row.action === 'access_request.expired');
  assert.deepEqual(new Set(expired.map((row) => row.object_id)), new Set([openOld, refusedOld]));
  assert.ok(expired.every((row) => row.actor_id === null), 'nobody decided them');
  await sweep.sweep();
  assert.equal((await f.records()).filter((row) => row.action === 'access_request.expired').length, 2, 'once');
  await assert.rejects(withSession(db, f.session('alice'), (tx) => sql`select * from br_sweep_access_requests(90, 30)`.execute(tx)), { code: '42501' });
  for (const [open, closed] of [[91, 30], [90, 31], [0, 30]]) {
    await assert.rejects(withSystemTenant(db, f.tenantId, (tx) => sql`select * from br_sweep_access_requests(${open}::int, ${closed}::int)`.execute(tx)), { code: '22023' });
  }
});

void test('audit records and notices hold no channel, no document and no name', async () => {
  const f = await fixture({ alice: 'core', ivy: 'inner', ian: 'inner' });
  const [room, paper] = [await f.channel('ian'), await f.doc('ian')];
  const [toRoom, toPaper] = [await f.ask('ivy', 'channel', room), await f.ask('ivy', 'doc', paper)];
  assert.equal((await f.decide('ian', toRoom, 'grant')).status, 200);
  assert.equal((await f.decide('ian', toPaper, 'decline')).status, 200);
  await settles(async () => (await f.notices('ian')).length, 2);
  const rows = await f.records();
  assert.deepEqual(rows.map((row) => row.action).sort(),
    ['access_request.created', 'access_request.created', 'access_request.declined', 'access_request.granted']);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row.metadata as object).sort(), ['kind', 'requester_id']);
    const text = JSON.stringify(row);
    for (const secret of [room, paper, 'FAKE-NAME', 'FAKE title']) assert.ok(!text.includes(secret), secret + ' in ' + text);
  }
  for (const who of ['ian', 'ivy']) {
    for (const body of await f.notices(who)) for (const secret of [room, paper, 'FAKE-NAME', 'FAKE title']) assert.ok(!body.includes(secret));
  }
});
