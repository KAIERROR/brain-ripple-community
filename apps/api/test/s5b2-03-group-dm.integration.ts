import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { dmList, dmMessagePage, dmMessageRecord, dmRecord, unreadSummary } from '@brain-ripple/contracts/chat';
import { workspaceApiPaths } from '@brain-ripple/contracts/members';
import { messageSearchResult } from '@brain-ripple/contracts/search';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { RateBucket } from '../src/chat.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { dmGroupMessage } from '../src/promotions.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to a migrated and seeded test database');
const db = openDb(url);
const admin = openDb(adminUrl);

const tenantId = 'tnt_belltech';
const run = randomUUID().slice(0, 8);
const names = ['bob', 'carol', 'dave', 'eve', 'frank', 'grace', 'heidi', 'ivan', 'judy', 'ken', 'leo'] as const;
type Who = typeof names[number];
const people = Object.fromEntries(names.map((name) => [name, 'usr_gd_' + name + '_' + run])) as Record<Who, string>;
// A real account that is not a member of this workspace, a member of another company, and an Agent of this one (the
// arch ruling, must-fix 5 and 9: none of them can be put in a group, and the API answers each with the same 404).
const outsider = 'usr_gd_outsider_' + run;
const otherCompany = 'tnt_gd_other_' + run;
const elsewhere = 'usr_gd_elsewhere_' + run;
const agentId = 'agt_gd_' + run;

const sync = new AuthzSync(db, memoryAuthz());
const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'agent'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const app = createApp(db, (request) => {
  const userId = /(?:^|;\s*)gd_user=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1];
  return Promise.resolve(userId && Object.values(people).includes(userId) ? { tenantId, userId } : null);
}, audit, { rateLimits: relaxed(), authzSync: sync, bridgeTokenPepper: 'group-dm-pepper-' + run });

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const name of names) {
      await tx.insertInto('user').values({ id: people[name], name, email: people[name] + '@example.test', emailVerified: true })
        .execute();
    }
    await tx.insertInto('user').values({ id: outsider, name: 'outsider', email: outsider + '@example.test', emailVerified: true })
      .execute();
  });
  for (const name of names) await withSystemTenant(db, tenantId, (tx) => joinAsFixture(tx, tenantId, people[name], 'inner'));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${otherCompany}, 'S5b2-03 other')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${otherCompany}, 'S5b2-03 other', ${otherCompany}, now())`
      .execute(tx);
    await tx.insertInto('user').values({ id: elsewhere, name: 'elsewhere', email: elsewhere + '@example.test', emailVerified: true })
      .execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: otherCompany, userId: elsewhere, role: 'member',
      createdAt: new Date() }).execute();
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${agentId}, ${tenantId}, 'personal', 'S5b2-03 agent', ${people.bob}, 'test', 'bridge',
        ${JSON.stringify({ engine: 'claude', model: '' })}, ${JSON.stringify({ space_ids: [], channel_ids: [], tools: [] })},
        ${JSON.stringify({ summary: 'S5b2-03', skills: [], examples: [] })})`.execute(tx);
  });
  assert.ok(await sync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
});

after(async () => {
  await db.destroy();
  await admin.destroy();
});

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await app.request(path, {
    method,
    headers: { cookie: 'gd_user=' + people[who], ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as unknown : null, text };
}

async function openGroup(who: Who, others: Who[], expected = 201) {
  const { status, json, text } = await call(who, '/api/dms', { user_ids: others.map((name) => people[name]) });
  assert.equal(status, expected, text);
  return dmRecord.parse(json);
}

async function send(who: Who, dmId: string, body: string) {
  const { status, json, text } = await call(who, '/api/dms/' + dmId + '/messages', { body, file_ids: [] });
  assert.equal(status, 201, text);
  return dmMessageRecord.parse(json);
}

async function listed(who: Who) {
  const { status, json, text } = await call(who, '/api/dms');
  assert.equal(status, 200, text);
  return dmList.parse(json).items;
}

const as = <T>(who: Who, work: (tx: DbTransaction) => Promise<T>) => withSession(db, { tenantId, userId: people[who] }, work);
const sorted = (...who: Who[]) => who.map((name) => people[name]).sort();

void test('three people open a group DM; each reads and writes it, the same people reopen it, nobody else sees it', async () => {
  const group = await openGroup('bob', ['carol', 'dave']);
  assert.equal(group.kind, 'group');
  assert.deepEqual(group.member_ids, sorted('bob', 'carol', 'dave'));
  assert.equal(group.peer_left, false);
  // The same people, in another order and opened by another of them: the same group (200), not a new one.
  assert.equal((await openGroup('dave', ['bob', 'carol', 'carol'], 200)).id, group.id);

  const tag = 'grp' + run;
  await send('bob', group.id, '週五前對一下預算 ' + tag);
  await send('carol', group.id, '好 ' + tag);
  await send('dave', group.id, '收到 ' + tag);
  for (const who of ['bob', 'carol', 'dave'] as const) {
    assert.ok((await listed(who)).some((dm) => dm.id === group.id), who);
    const page = dmMessagePage.parse((await call(who, '/api/dms/' + group.id + '/messages')).json);
    assert.deepEqual(page.items.map((message) => message.author_id).sort(), sorted('bob', 'carol', 'dave'), who);
  }

  // eve is in the company but not in the group: not listed, 404 on read and write, nothing found by search.
  assert.ok(!(await listed('eve')).some((dm) => dm.id === group.id));
  assert.equal((await call('eve', '/api/dms/' + group.id + '/messages')).status, 404);
  assert.equal((await call('eve', '/api/dms/' + group.id + '/messages', { body: '我也來 ' + tag, file_ids: [] })).status, 404);
  const search = (who: Who) => call(who, '/api/search/messages?' + new URLSearchParams({ q: tag }).toString())
    .then(({ json }) => messageSearchResult.parse(json).items.filter((hit) => hit.kind === 'dm' && hit.dm_id === group.id));
  assert.equal((await search('carol')).length, 3);
  assert.equal((await search('eve')).length, 0);
  const unread = async (who: Who) => {
    const { status, json, text } = await call(who, '/api/unread');
    assert.equal(status, 200, text);
    return unreadSummary.parse(json).items.find((entry) => entry.scope === 'dm' && entry.conversation_id === group.id);
  };
  assert.equal((await unread('dave'))?.unread_count, 2, 'dave did not write the other two');
  assert.equal((await unread('carol'))?.unread_count, 2);
  assert.equal(await unread('eve'), undefined);
});

void test('the API refuses a group of the wrong size (400) and anyone who is not a member of this workspace (404)', async () => {
  const refused = async (who: Who, userIds: string[], status: number) => {
    const answer = await call(who, '/api/dms', { user_ids: userIds });
    assert.equal(answer.status, status, JSON.stringify(userIds) + ' ' + answer.text);
    return answer.text;
  };
  await refused('bob', [people.carol], 400);
  await refused('bob', [people.carol, people.carol], 400);
  await refused('bob', [people.bob, people.carol], 400);
  await refused('bob', names.filter((name) => name !== 'bob').slice(0, 9).map((name) => people[name]), 400);
  await refused('bob', [people.carol, agentId], 400);
  // Nobody, an account outside this workspace, a member of another company: the same 404 and the same words, so the
  // answer does not say which person id it was.
  const notFound = [
    await refused('bob', [people.carol, 'usr_gd_nobody_' + run], 404),
    await refused('bob', [people.carol, outsider], 404),
    await refused('bob', [people.carol, elsewhere], 404),
  ];
  assert.deepEqual(new Set(notFound).size, 1, notFound.join(' | '));
  // The largest group: 9 people, the caller included.
  const nine = await openGroup('bob', names.filter((name) => name !== 'bob').slice(0, 8));
  assert.equal(nine.member_ids.length, 9);
});

void test("row security: the app role cannot write who is in a group, insert a group row, or read another group's people", async () => {
  const group = await openGroup('frank', ['grace', 'heidi']);
  const denied = (error: unknown) => (error as { code?: string }).code === '42501';
  await assert.rejects(as('eve', (tx) => sql`insert into dm_members (tenant_id, dm_id, user_id)
    values (${tenantId}, ${group.id}, ${people.eve})`.execute(tx)), denied);
  await assert.rejects(as('frank', (tx) => sql`insert into dm_members (tenant_id, dm_id, user_id)
    values (${tenantId}, ${group.id}, ${people.eve})`.execute(tx)), denied);
  await assert.rejects(as('frank', (tx) => sql`delete from dm_members where tenant_id = ${tenantId} and dm_id = ${group.id}`
    .execute(tx)), denied);
  await assert.rejects(as('eve', (tx) => sql`insert into dm_conversations (id, tenant_id, kind, created_by, members_key)
    values (${'dm_' + randomUUID()}, ${tenantId}, 'group', ${people.eve}, ${[people.eve, people.frank, people.grace].sort()}::text[])`
    .execute(tx)), denied);

  const seen = (who: Who) => as(who, async (tx) => ({
    people: (await sql<{ user_id: string }>`select user_id from dm_members where tenant_id = ${tenantId} and dm_id = ${group.id}`
      .execute(tx)).rows.map((row) => row.user_id).sort(),
    conversations: (await sql`select id from dm_conversations where tenant_id = ${tenantId} and id = ${group.id}`.execute(tx)).rows.length,
    member: (await sql<{ yes: boolean }>`select br_is_dm_member(${tenantId}, ${group.id}) as yes`.execute(tx)).rows[0]?.yes,
  }));
  assert.deepEqual(await seen('grace'), { people: sorted('frank', 'grace', 'heidi'), conversations: 1, member: true });
  assert.deepEqual(await seen('eve'), { people: [], conversations: 0, member: false });
  // Search below the API (039 in 087): the definer finds the group's messages for its people only. The API reads hits
  // again under row security, so this is the layer that would leak first.
  const tag = 'gdsearch' + run;
  await send('frank', group.id, tag);
  const found = (who: Who) => as(who, async (tx) => (await sql<{ id: string }>`select id from br_search_messages(
    ${['%' + tag + '%']}::text[], 'dms', null, null, null, null, null, null, 50)`.execute(tx)).rows.length);
  assert.equal(await found('grace'), 1);
  assert.equal(await found('eve'), 0);
  const bumped = async (who: Who) => {
    let rows = -1n;
    await as(who, async (tx) => {
      rows = (await sql`update dm_conversations set last_seq = 1000000`.execute(tx)).numAffectedRows ?? -1n;
      throw new Error('roll back');
    }).catch((error: unknown) => { if ((error as Error).message !== 'roll back') throw error; });
    return rows;
  };
  const own = (who: Who) => as(who, async (tx) => BigInt((await sql`select id from dm_conversations`.execute(tx)).rows.length));
  assert.equal(await bumped('eve'), await own('eve'));
  assert.ok(await bumped('grace') > 0n);
  assert.equal(await bumped('grace'), await own('grace'));
  // A session that names a person of the group but no workspace is nobody's member.
  assert.notEqual(await db.transaction().execute(async (tx) => {
    await sql`select set_config('app.user_id', ${people.grace}, true)`.execute(tx);
    return (await sql<{ yes: boolean | null }>`select br_is_dm_member(${tenantId}, ${group.id}) as yes`.execute(tx)).rows[0]?.yes;
  }), true);
  // Without the API, eve cannot post into it either.
  await assert.rejects(as('eve', (tx) => sql`insert into dm_messages (id, tenant_id, dm_id, seq, body, author_id)
    values (${'dmm_probe_' + randomUUID()}, ${tenantId}, ${group.id}, 1000000, 'probe', ${people.eve})`.execute(tx)),
  /row-level security/);
});

void test('br_dm_group_open: always puts the caller in, and checks size and membership itself', async () => {
  const opened = await as('eve', async (tx) => (await sql<{ dm_id: string; created: boolean }>`select dm_id, created
    from br_dm_group_open(${[people.ivan, people.judy]}::text[])`.execute(tx)).rows[0]);
  assert.ok(opened.created);
  const members = await as('ivan', async (tx) => (await sql<{ user_id: string }>`select user_id from dm_members
    where tenant_id = ${tenantId} and dm_id = ${opened.dm_id}`.execute(tx)).rows.map((row) => row.user_id).sort());
  assert.deepEqual(members, sorted('eve', 'ivan', 'judy'));
  const code = (who: Who, ids: string[]) => as(who, (tx) => sql`select * from br_dm_group_open(${ids}::text[])`.execute(tx))
    .then(() => 'ok', (error: unknown) => (error as { code?: string }).code);
  assert.equal(await code('eve', [people.ivan]), '22023');
  assert.equal(await code('eve', [people.ivan, people.eve]), '22023');
  assert.equal(await as('eve', (tx) => sql`select * from br_dm_group_open(array[${people.ivan}, ${people.judy}, null]::text[])`
    .execute(tx)).then(() => 'ok', (error: unknown) => (error as { code?: string }).code), '22023');
  assert.equal(await code('eve', [people.ivan, outsider]), 'P0002');
  assert.equal(await code('eve', [people.ivan, 'usr_gd_nobody_' + run]), 'P0002');
  assert.equal(await code('eve', [people.ivan, elsewhere]), 'P0002');
  assert.equal(await code('eve', [people.ivan, agentId]), 'P0002');
  // No signed-in person (system context): refused.
  const system = await withSystemTenant(db, tenantId, (tx) => sql`select * from br_dm_group_open(${[people.ivan, people.judy]}::text[])`
    .execute(tx)).then(() => 'ok', (error: unknown) => (error as { code?: string }).code);
  assert.equal(system, '42501');
});

void test('a group stays writable while another person is still here, and turns read-only once all others left', async () => {
  const group = await openGroup('ken', ['leo', 'heidi']);
  await send('ken', group.id, '第一則 ' + run);
  // A signed-in browser of leo's (fake), so the check after leaving shows it went.
  await sql`insert into "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt", "activeOrganizationId")
    values (${'ses_gd_' + run}, ${people.leo}, ${'tok_gd_' + run}, now() + interval '1 day', now(), now(), ${tenantId})`
    .execute(admin);
  assert.equal((await call('leo', workspaceApiPaths.leave, {})).status, 204);
  assert.equal((await listed('ken')).find((dm) => dm.id === group.id)?.peer_left, false);
  const gone = (await sql<{ sessions: string; members: string }>`select
      (select count(*) from "session" where "userId" = ${people.leo}) as sessions,
      (select count(*) from "member" where "organizationId" = ${tenantId} and "userId" = ${people.leo}) as members`
    .execute(admin)).rows[0];
  assert.deepEqual([Number(gone.sessions), Number(gone.members)], [0, 0]);
  await send('ken', group.id, 'leo 走了，heidi 還在 ' + run);
  assert.equal((await call('heidi', workspaceApiPaths.leave, {})).status, 204);
  assert.equal((await listed('ken')).find((dm) => dm.id === group.id)?.peer_left, true);
  const refused = await call('ken', '/api/dms/' + group.id + '/messages', { body: '還有人嗎 ' + run, file_ids: [] });
  assert.equal(refused.status, 409, refused.text);
  // Reading stays.
  assert.equal(dmMessagePage.parse((await call('ken', '/api/dms/' + group.id + '/messages')).json).items.length, 2);
  // Row security alone refuses the same post.
  await assert.rejects(as('ken', (tx) => sql`insert into dm_messages (id, tenant_id, dm_id, seq, body, author_id)
    values (${'dmm_probe_' + randomUUID()}, ${tenantId}, ${group.id}, 1000000, 'probe', ${people.ken})`.execute(tx)),
  /row-level security/);
});

void test('(spec 7): a group message is not promoted: 409 from the API, and row security refuses the row too', async () => {
  const group = await openGroup('ivan', ['judy', 'bob']);
  const message = await send('ivan', group.id, 'FAKE group text');
  const asked = await call('ivan', '/api/promotions', {
    source_kind: 'dm', dm_id: group.id, message_ids: [message.id], target_kind: 'work_item', title: 'FAKE title',
  });
  assert.equal(asked.status, 409, asked.text);
  const { error } = asked.json as { error: { code: string; message: string } };
  assert.deepEqual([error.code, error.message], ['CONFLICT', dmGroupMessage]);
  await assert.rejects(as('ivan', (tx) => sql`insert into message_promotions (id, tenant_id, source_kind, dm_id, message_ids,
      target_kind, title, note, counterpart_id, status)
    values (${'prm_' + randomUUID()}, ${tenantId}, 'dm', ${group.id}, ${[message.id]}::text[], 'work_item', 'FAKE title', '',
      ${people.judy}, 'pending')`.execute(tx)), /row-level security/);
  const rows = (await sql`select id from message_promotions where tenant_id = ${tenantId} and dm_id = ${group.id}`.execute(admin)).rows;
  assert.deepEqual(rows, []);
});

void test('a DM between two people is unchanged (pair, one per pair)', async () => {
  const first = await call('bob', '/api/dms', { user_id: people.eve });
  assert.ok(first.status === 201 || first.status === 200, first.text);
  const pair = dmRecord.parse(first.json);
  assert.equal(pair.kind, 'pair');
  assert.deepEqual([...pair.member_ids].sort(), sorted('bob', 'eve'));
  const again = await call('eve', '/api/dms', { user_id: people.bob });
  assert.equal(again.status, 200, again.text);
  assert.equal(dmRecord.parse(again.json).id, pair.id);
  await send('eve', pair.id, '兩人私訊 ' + run);
  // Arch ruling must-fix 1: a pair opened after 087 has its two people in dm_members (the trigger), so both read it.
  for (const who of ['bob', 'eve'] as const) {
    const page = await call(who, '/api/dms/' + pair.id + '/messages');
    assert.equal(page.status, 200, page.text);
    assert.equal(dmMessagePage.parse(page.json).items.at(-1)?.body, '兩人私訊 ' + run);
  }
  const pairPeople = (who: Who) => as(who, async (tx) => (await sql<{ user_id: string }>`select user_id from dm_members
    where tenant_id = ${tenantId} and dm_id = ${pair.id}`.execute(tx)).rows.map((row) => row.user_id).sort());
  assert.deepEqual(await pairPeople('bob'), sorted('bob', 'eve'));
  assert.deepEqual(await pairPeople('carol'), []);
  const carolReads = await call('carol', '/api/dms/' + pair.id + '/messages');
  assert.equal(carolReads.status, 404, carolReads.text);
});

void test('the shape CHECK refuses a malformed conversation even from the table owner (23514)', async () => {
  const three = sorted('bob', 'carol', 'dave');
  const insert = (tx: DbTransaction, row: { kind: string; user_a?: string; user_b?: string; key?: string[] | null }) =>
    sql`insert into dm_conversations (id, tenant_id, kind, user_a, user_b, created_by, members_key)
      values (${'dm_gdshape_' + randomUUID().slice(0, 8)}, ${tenantId}, ${row.kind}, ${row.user_a ?? null}, ${row.user_b ?? null},
        ${row.kind === 'group' ? people.bob : null}, ${row.key ?? null}::text[])`.execute(tx);
  const shape = (error: unknown) => (error as { code?: string }).code === '23514' && String(error).includes('dm_conversations_shape');
  const malformed = {
    'a group with user_a': { kind: 'group', user_a: three[0], key: three },
    'a group with no members_key': { kind: 'group', key: null },
    'a group of two': { kind: 'group', key: sorted('bob', 'carol') },
    'a pair with members_key': { kind: 'pair', user_a: three[0], user_b: three[1], key: three },
  };
  for (const [what, row] of Object.entries(malformed)) {
    await assert.rejects(admin.transaction().execute((tx) => insert(tx, row)), shape, what);
  }
  // Control: the same insert with a well-formed group goes through (rolled back: no members, so nobody would see it).
  // Its people are a set no other test opens: bob, carol and dave already have a group (test 1), and the unique index
  // (tenant, members_key) would refuse that before the point of this check.
  const rolledBack = new Error('roll back');
  await assert.rejects(admin.transaction().execute(async (tx) => {
    await insert(tx, { kind: 'group', key: sorted('carol', 'grace', 'judy') });
    throw rolledBack;
  }), (error) => error === rolledBack);
});

void test('the 087 backfill gives each existing pair exactly its two people; the people of every group are its members_key', async () => {
  // Pairs made after 087 get their people from the trigger; the backfill only ever ran on databases with older pairs, so
  // a fresh one never runs it on anything. Run 087's own statement on shadow copies of the two tables (pg_temp first on
  // the search_path) holding this database's pairs, and compare with what the trigger wrote.
  // At least one of each (either may already be open from an earlier test: 200).
  for (const body of [{ user_ids: [people.carol, people.dave] }, { user_id: people.frank }]) {
    const opened = await call('eve', '/api/dms', body);
    assert.ok(opened.status === 201 || opened.status === 200, opened.text);
  }
  const migration = await readFile(new URL('../migrations/087-group-dm.sql', import.meta.url), 'utf8');
  const backfill = /INSERT INTO dm_members \(tenant_id, dm_id, user_id, added_at\)[^;]*;/.exec(migration)?.[0];
  assert.ok(backfill, '087 has its backfill statement');
  interface Member { tenant_id: string; dm_id: string; user_id: string; added_at: Date }
  const order = 'order by tenant_id, dm_id, user_id';
  const { replayed, live } = await admin.transaction().execute(async (tx) => {
    await sql`set local search_path = pg_temp, public`.execute(tx);
    await sql`create temp table dm_conversations on commit drop as select * from public.dm_conversations where kind = 'pair'`.execute(tx);
    await sql`create temp table dm_members (like public.dm_members including all) on commit drop`.execute(tx);
    await sql.raw(backfill).execute(tx);
    return {
      replayed: (await sql<Member>`select tenant_id, dm_id, user_id, added_at from pg_temp.dm_members ${sql.raw(order)}`.execute(tx)).rows,
      live: (await sql<Member>`select m.tenant_id, m.dm_id, m.user_id, c.created_at as added_at from public.dm_members m
        join public.dm_conversations c on c.tenant_id = m.tenant_id and c.id = m.dm_id where c.kind = 'pair' ${sql.raw(order)}`.execute(tx)).rows,
    };
  });
  assert.ok(live.length >= 2);
  assert.deepEqual(replayed, live);
  // The invariant on the live tables, both shapes: a pair's people are user_a and user_b, a group's its members_key.
  const off = (await sql<{ id: string }>`select c.id from dm_conversations c
      where (select coalesce(array_agg(m.user_id order by m.user_id), '{}') from dm_members m
             where m.tenant_id = c.tenant_id and m.dm_id = c.id)
        is distinct from (case when c.kind = 'pair' then array[c.user_a, c.user_b]
          else (select array_agg(k order by k) from unnest(c.members_key) k) end)`.execute(admin)).rows;
  assert.deepEqual(off, []);
});
