import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import pg from 'pg';
import { audit } from '@brain-ripple/audit';
import { channelRecord, chatApiError, dmMessageRecord, dmRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { displayText, messageSearchResult } from '@brain-ripple/contracts/search';
import type { MessageSearchResult } from '@brain-ripple/contracts/search';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import type { RateBucket } from '../src/chat.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import { openDb, withSystemTenant } from '../src/db.ts';
import { likePattern } from '../src/search.ts';
import { joinAsFixture } from './fixture-member.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL to a migrated and seeded test database');
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!adminUrl) throw new Error('Set DATABASE_ADMIN_TEST_URL: these tests remove members and messages directly');
const db = openDb(url);
const admin = openDb(adminUrl);
after(async () => {
  await db.destroy();
  await admin.destroy();
});

const tenantId = 'tnt_belltech';
const authzSync = new AuthzSync(db, memoryAuthz());
const run = randomUUID().slice(0, 8);
// A tag only this run's messages carry, so earlier runs in the same database never match.
const tag = 'zq' + run;
const people = {
  a: { id: 'usr_search_a_' + run, name: 'Alice ' + run },
  b: { id: 'usr_search_b_' + run, name: 'Bob ' + run },
  c: { id: 'usr_search_c_' + run, name: 'Carol ' + run },
};
type Person = keyof typeof people;

before(async () => {
  await withSystemTenant(db, tenantId, async (tx) => {
    for (const person of Object.values(people)) {
      await tx.insertInto('user').values({
        id: person.id, name: person.name, email: person.id + '@example.test', emailVerified: true,
        createdAt: new Date(), updatedAt: new Date(),
      }).execute();
      await joinAsFixture(tx, tenantId, person.id, 'core');
    }
  });
  assert.ok(await authzSync.flush(tenantId, [{ type: 'tenant', id: tenantId }]));
});

const relaxed = () => Object.fromEntries(['post', 'create', 'member', 'read', 'search'].map((bucket) =>
  [bucket, slidingWindowLimiter(1000, 1000)])) as Record<RateBucket, ReturnType<typeof slidingWindowLimiter>>;
const apps = Object.fromEntries(Object.entries(people).map(([key, person]) =>
  [key, createApp(db, () => Promise.resolve({ tenantId, userId: person.id }), audit, { rateLimits: relaxed(), authzSync })])) as Record<Person, ReturnType<typeof createApp>>;

async function call(who: Person, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await apps[who].request('/api' + path, {
    method, ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  });
  return { status: response.status, json: (await response.json()) as unknown };
}

async function search(who: Person, params: Record<string, string>): Promise<MessageSearchResult> {
  const { status, json } = await call(who, '/search/messages?' + new URLSearchParams(params).toString());
  assert.equal(status, 200, JSON.stringify(json));
  return messageSearchResult.parse(json);
}

const ids = (result: MessageSearchResult) => result.items.map((item) => item.id).sort();

async function createChannel(who: Person, visibility: 'public' | 'private', memberIds: string[] = []) {
  const { status, json } = await call(who, '/channels', { name: 'search-' + run + '-' + randomUUID().slice(0, 6), visibility, member_ids: memberIds });
  assert.equal(status, 201);
  return channelRecord.parse(json);
}

async function post(who: Person, channelId: string, body: string, topic = 'general') {
  const { status, json } = await call(who, '/channels/' + channelId + '/messages', { topic, body });
  assert.equal(status, 201, JSON.stringify(json));
  return messageRecord.parse(json);
}

/** A channel message written straight to the database (bodies the API would act on, such as agent mentions). */
async function insertMessage(channelId: string, authorId: string, body: string) {
  const id = 'msg_' + randomUUID();
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id)
    values (${id}, ${tenantId}, ${channelId}, ${1_000_000 + Math.floor(Math.random() * 1_000_000_000)}, 'general', ${body}, ${authorId})`
    .execute(admin);
  return id;
}

async function deleteMessage(id: string) {
  await admin.transaction().execute(async (tx) => {
    for (const table of ['message_mentions', 'message_edits', 'agent_summary_details']) {
      await sql`delete from ${sql.table(table)} where tenant_id = ${tenantId} and message_id = ${id}`.execute(tx);
    }
    await sql`delete from messages where tenant_id = ${tenantId} and id = ${id}`.execute(tx);
  });
}

async function removeMember(channelId: string, userId: string) {
  await sql`delete from channel_members where tenant_id = ${tenantId} and channel_id = ${channelId} and user_id = ${userId}`.execute(admin);
}

void test('only messages the person can read now; removal, revoked access and deletion hide result, snippet and count', async () => {
  const open = await createChannel('a', 'public', [people.b.id]);
  const secret = await createChannel('a', 'private', [people.b.id]);
  const notJoined = await createChannel('a', 'public');
  const dm = dmRecord.parse((await call('a', '/dms', { user_id: people.b.id })).json);
  const inOpen = await post('a', open.id, `季度預算會議 ${tag} 在三樓`);
  const inSecret = await post('a', secret.id, `機密預算 ${tag}`);
  const inNotJoined = await post('a', notJoined.id, `公開但沒加入 預算 ${tag}`);
  const inDm = dmMessageRecord.parse((await call('a', '/dms/' + dm.id + '/messages', { body: `私訊預算 ${tag}` })).json);

  // Alice sees all four; Bob is not in notJoined (public, but search covers joined channels only); Carol sees nothing.
  const forA = await search('a', { q: '預算 ' + tag });
  assert.deepEqual(ids(forA), [inOpen.id, inSecret.id, inNotJoined.id, inDm.id].sort());
  assert.equal(forA.total, 4);
  const forB = await search('b', { q: '預算 ' + tag });
  assert.deepEqual(ids(forB), [inOpen.id, inSecret.id, inDm.id].sort());
  assert.equal(forB.total, 3);
  const forC = await search('c', { q: '預算 ' + tag });
  assert.deepEqual(forC.items, []);
  assert.equal(forC.total, 0);
  // Not even by naming the channel: no error that would tell it exists, just nothing.
  assert.deepEqual((await search('c', { q: tag, channel_id: secret.id })).items, []);

  // Result shape: where it is and a snippet; the client highlights the terms.
  const hit = forB.items.find((item) => item.id === inOpen.id);
  assert.ok(hit?.kind === 'channel');
  assert.equal(hit.channel_id, open.id);
  assert.equal(hit.topic, 'general');
  assert.equal(hit.author_id, people.a.id);
  assert.ok(hit.snippet.includes('預算') && hit.snippet.includes(tag));
  const dmHit = forB.items.find((item) => item.id === inDm.id);
  assert.ok(dmHit?.kind === 'dm');
  assert.equal(dmHit.dm_id, dm.id);

  // Removed from the private channel: gone from results and from the count, even when filtering by that channel.
  await removeMember(secret.id, people.b.id);
  const afterRemoval = await search('b', { q: '預算 ' + tag });
  assert.deepEqual(ids(afterRemoval), [inOpen.id, inDm.id].sort());
  assert.equal(afterRemoval.total, 2);
  assert.deepEqual((await search('b', { q: tag, channel_id: secret.id })).items, []);
  assert.ok(!JSON.stringify(afterRemoval).includes('機密'));

  // Left a public channel: still readable in the channel itself, but not searched.
  await removeMember(open.id, people.b.id);
  assert.deepEqual(ids(await search('b', { q: '預算 ' + tag })), [inDm.id]);

  // Edited: the old text is no longer found, the new text is.
  assert.equal((await call('a', '/messages/' + inOpen.id, { body: `改成人力規劃 ${tag}` }, 'PATCH')).status, 200);
  assert.ok(!ids(await search('a', { q: '預算 ' + tag })).includes(inOpen.id));
  assert.deepEqual(ids(await search('a', { q: '人力規劃 ' + tag })), [inOpen.id]);

  // Deleted: gone from results and count.
  await deleteMessage(inSecret.id);
  const afterDelete = await search('a', { q: '預算 ' + tag });
  assert.deepEqual(ids(afterDelete), [inNotJoined.id, inDm.id].sort());
  assert.equal(afterDelete.total, 2);
});

void test('text the reader cannot see (hidden agent names) is never matched, shown or counted', async () => {
  const channel = await createChannel('a', 'public', [people.b.id]);
  const hiddenName = '黑盒代號' + tag;
  await insertMessage(channel.id, people.a.id, `請 @[${hiddenName}](agt_hidden_${run}) 看報價 ${tag}x`);
  const byName = await search('b', { q: hiddenName });
  assert.deepEqual(byName.items, []);
  assert.equal(byName.total, 0);
  const byTag = await search('b', { q: tag + 'x' });
  assert.equal(byTag.items.length, 1);
  assert.equal(byTag.total, 1);
  assert.ok(byTag.items[0]?.snippet.includes('@Agent'));
  assert.ok(!JSON.stringify(byTag).includes(hiddenName));

  // Person mentions match as shown (「@名字」), never by the id inside the token.
  const mention = await post('a', channel.id, `@[${people.b.name}](${people.b.id}) 請確認 ${tag}m`);
  assert.deepEqual(ids(await search('b', { q: '@' + people.b.name.split(' ')[0] + ' ' + tag + 'm' })), [mention.id]);
  assert.deepEqual((await search('b', { q: people.b.id, channel_id: channel.id })).items, []);
  assert.equal((await search('b', { q: tag + 'm' })).items[0]?.snippet, `@${people.b.name} 請確認 ${tag}m`);
});

void test('Chinese two characters, English any case, literal wildcards, every term required', async () => {
  const channel = await createChannel('a', 'private', [people.b.id]);
  const chinese = await post('a', channel.id, `部署 ${tag}c`);
  const english = await post('b', channel.id, `Release Notes ${tag}c`);
  const percent = await post('a', channel.id, `進度 100%_done ${tag}c`);
  const scoped = { channel_id: channel.id };
  assert.deepEqual(ids(await search('a', { q: '部署', ...scoped })), [chinese.id]);
  assert.deepEqual(ids(await search('a', { q: 'release NOTES', ...scoped })), [english.id]);
  assert.deepEqual(ids(await search('a', { q: '0%_d', ...scoped })), [percent.id]);
  // % and _ are not wildcards: "%%" and "__" match nothing here.
  assert.deepEqual((await search('a', { q: '%%', ...scoped })).items, []);
  assert.deepEqual((await search('a', { q: '__', ...scoped })).items, []);
  assert.deepEqual((await search('a', { q: '部署 release', ...scoped })).items, []);

  for (const q of ['部', 'a b', '一二 三', 'aa bb cc dd ee ff', 'x'.repeat(101), '']) {
    const { status, json } = await call('a', '/search/messages?' + new URLSearchParams({ q }).toString());
    assert.equal(status, 400, q);
    assert.equal(chatApiError.parse(json).error.code, 'BAD_REQUEST');
  }
  const conflict = await call('a', '/search/messages?' + new URLSearchParams({ q: tag, scope: 'dms', channel_id: channel.id }).toString());
  assert.equal(conflict.status, 400);
});

void test('filters by channel, person, time and scope; pages newest first without repeats', async () => {
  const one = await createChannel('a', 'private', [people.b.id]);
  const two = await createChannel('a', 'private', [people.b.id]);
  const dm = dmRecord.parse((await call('a', '/dms', { user_id: people.b.id })).json);
  const term = tag + 'f';
  const fromA = await post('a', one.id, '週報 ' + term);
  const fromB = await post('b', two.id, '週報 ' + term);
  const dmId = dmMessageRecord.parse((await call('b', '/dms/' + dm.id + '/messages', { body: '週報 ' + term })).json).id;

  assert.deepEqual(ids(await search('a', { q: term, channel_id: one.id })), [fromA.id]);
  assert.deepEqual(ids(await search('a', { q: term, person_id: people.b.id })), [fromB.id, dmId].sort());
  assert.deepEqual(ids(await search('a', { q: term, scope: 'dms' })), [dmId]);
  assert.deepEqual(ids(await search('a', { q: term, scope: 'channels' })), [fromA.id, fromB.id].sort());
  assert.deepEqual((await search('a', { q: term, from: new Date(Date.now() + 60_000).toISOString() })).items, []);
  assert.equal((await search('a', { q: term, to: new Date(Date.now() + 60_000).toISOString() })).items.length, 3);
  assert.deepEqual((await search('a', { q: term, to: fromA.created_at })).items, []);

  const page = tag + 'p';
  const posted: string[] = [];
  for (let index = 0; index < 23; index += 1) posted.push((await post('a', one.id, `第 ${String(index)} 則 ${page}`)).id);
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const result: MessageSearchResult = await search('a', { q: page, limit: '10', ...(cursor ? { cursor } : {}) });
    if (pages === 0) assert.equal(result.total, 23);
    else assert.equal(result.total, null);
    seen.push(...result.items.map((item) => item.id));
    cursor = result.next_cursor;
    pages += 1;
  } while (cursor && pages < 5);
  assert.equal(pages, 3);
  assert.deepEqual(seen, [...posted].reverse());

  const bad = await call('a', '/search/messages?' + new URLSearchParams({ q: page, cursor: 'nope' }).toString());
  assert.equal(bad.status, 400);
});

void test('the database and the contract agree on the text as shown', async () => {
  const samples = [
    '請 @[Bob 王](usr_b-1_x) 和 @[法務 Agent](agt_legal) 看', '@[a](usr_)', '@[](usr_x)', '@[x\ny](usr_z)',
    '@[' + 'n'.repeat(81) + '](usr_x)', '@[名](agt_' + 'a'.repeat(65) + ')', 'mail@[x](usr_y)z', '@[a](usr_b) @[c](agt_d)', '沒有提及',
  ];
  for (const sample of samples) {
    const row = (await sql<{ text: string }>`select br_message_text(${sample}) as text`.execute(db)).rows.at(0);
    assert.equal(row?.text, displayText(sample), sample);
  }
});

void test('searches are rate limited per person', async () => {
  const limited = createApp(db, () => Promise.resolve({ tenantId, userId: people.c.id }), audit,
    { rateLimits: { search: slidingWindowLimiter(1, 60_000) }, authzSync });
  const path = '/api/search/messages?' + new URLSearchParams({ q: tag }).toString();
  assert.equal((await limited.request(path)).status, 200);
  assert.equal((await limited.request(path)).status, 429);
});

// The plan of the query inside br_search_messages, logged by auto_explain (needs the admin role to load it).
async function searchPlan(userId: string, terms: string[]) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  const lines: string[] = [];
  client.on('notice', (notice) => { lines.push(notice.message ?? ''); });
  try {
    await client.query('begin');
    await client.query(`select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [tenantId, userId]);
    await client.query(`load 'auto_explain'`);
    await client.query(`set local auto_explain.log_min_duration = 0`);
    await client.query(`set local auto_explain.log_nested_statements = on`);
    await client.query(`set local auto_explain.log_analyze = on`);
    await client.query(`set local client_min_messages = log`);
    const started = performance.now();
    const rows = await client.query(`select * from br_search_messages($1::text[], 'all', null, null, null, null, null, null, 501)`,
      [terms.map((term) => '%' + term + '%')]);
    const ms = performance.now() - started;
    await client.query('rollback');
    return { plan: lines.filter((line) => line.includes('WITH hits')).join('\n'), rows: rows.rowCount ?? 0, ms };
  } finally {
    await client.end();
  }
}

/** `count` channel messages written straight to the database, `minutesAgo` back, one millisecond apart (newest last). */
async function insertMany(channelId: string, count: number, body: string, minutesAgo: number, label: string) {
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, created_at)
    select 'msg_' || ${label} || '_' || ${run} || '_' || i, ${tenantId}, ${channelId}, 1500000000 + i + ${Math.floor(Math.random() * 100_000_000)}, 'general',
      ${body} || ' ' || i, ${people.a.id}, now() - make_interval(mins => ${minutesAgo}) + make_interval(secs => i / 1000.0)
    from generate_series(1, ${count}) as i`.execute(admin);
}

void test('matches the reader cannot see never change the count, the capped flag or the cursor', async () => {
  const term = 'qx' + run;
  const hiddenOnly = 'hx' + run;
  const nothing = 'nx' + run;
  const empty = { items: [], next_cursor: null, total: 0, total_capped: false };

  // Bob can read 25 older messages with the term. 520 newer ones match only through a hidden agent's name (shown to him
  // as「@Agent」), more than one scan of candidates.
  const channel = await createChannel('a', 'public', [people.b.id]);
  await insertMany(channel.id, 25, `可見 ${term}`, 60, 'seen');
  await insertMany(channel.id, 520, `請 @[${hiddenOnly} ${term}](agt_hidden_${run}) 看`, 30, 'hidden');

  // Searching text only hidden names carry answers exactly like searching a word that is nowhere.
  assert.deepEqual(await search('b', { q: nothing }), empty);
  assert.deepEqual(await search('b', { q: hiddenOnly }), empty);
  assert.deepEqual(await search('b', { q: hiddenOnly, limit: '5' }), empty);

  // The term: exactly the 25 visible messages, as if the hidden ones did not exist, across the batches of candidates.
  const first = await search('b', { q: term });
  assert.equal(first.items.length, 20);
  assert.equal(first.total, 25);
  assert.equal(first.total_capped, false);
  assert.ok(first.next_cursor);
  assert.ok(first.items.every((item) => item.id.startsWith('msg_seen_')));
  const second = await search('b', { q: term, cursor: first.next_cursor });
  assert.equal(second.items.length, 5);
  assert.equal(second.next_cursor, null);
  assert.ok(second.items.every((item) => item.id.startsWith('msg_seen_')));
  assert.equal(new Set([...ids(first), ...ids(second)]).size, 25);

  // Access revoked: 520 messages in a private channel Bob was removed from answer like nothing, too.
  const revoked = 'rx' + run;
  const secret = await createChannel('a', 'private', [people.b.id]);
  await insertMany(secret.id, 520, `機密 ${revoked}`, 20, 'revoked');
  assert.equal((await search('b', { q: revoked })).total_capped, true);
  await removeMember(secret.id, people.b.id);
  assert.deepEqual(await search('b', { q: revoked }), empty);
  assert.deepEqual(await search('b', { q: revoked, channel_id: secret.id }), empty);

  // More than 500 the reader can see: capped, counted as 500, with a cursor.
  const many = await search('a', { q: revoked });
  assert.equal(many.total, 500);
  assert.equal(many.total_capped, true);
  assert.ok(many.next_cursor);
});

void test('10k messages — the bigram index is used, two Chinese characters included (EXPLAIN via auto_explain)', async (t) => {
  const channel = await createChannel('a', 'private');
  const words = ['會議', '預算', '設計', '部署', '測試', '客戶', '合約', '報表'];
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id)
    select 'msg_bulk_' || ${run} || '_' || i, ${tenantId}, ${channel.id}, 2000000000 + i, 'general',
      (${words}::text[])[1 + i % 8] || ' 第' || i || '則 ' || md5(i::text) ||
        case when i % 1000 = 0 then ' 年度審查' || ${tag} else '' end,
      ${people.a.id}
    from generate_series(1, 10000) as i`.execute(admin);
  await sql`analyze messages`.execute(admin);
  await sql`analyze dm_messages`.execute(admin);
  await sql`analyze agent_summary_details`.execute(admin);

  const rare = await searchPlan(people.a.id, ['年度審查' + tag]);
  t.diagnostic(`rare term: ${String(rare.rows)} rows in ${rare.ms.toFixed(1)} ms\n${rare.plan}`);
  assert.equal(rare.rows, 10);
  assert.match(rare.plan, /Bitmap Index Scan on messages_text_bigrams/);

  const english = await searchPlan(people.a.id, ['c4ca42']);
  t.diagnostic(`english 6 chars: ${String(english.rows)} rows in ${english.ms.toFixed(1)} ms\n${english.plan}`);
  assert.match(english.plan, /Bitmap Index Scan on messages_text_bigrams/);

  // Two Chinese characters: 039's trigram index could not narrow these (search-bench.md); the bigram index does.
  const two = await searchPlan(people.a.id, ['預算']);
  t.diagnostic(`two Chinese characters: ${String(two.rows)} rows (capped at 501) in ${two.ms.toFixed(1)} ms\n${two.plan}`);
  assert.equal(two.rows, 501);
  assert.match(two.plan, /Bitmap Index Scan on messages_text_bigrams/);
  const rareTwo = await searchPlan(people.a.id, ['審查']);
  assert.equal(rareTwo.rows, 10);
  assert.match(rareTwo.plan, /Bitmap Index Scan on messages_text_bigrams/);
});

void test('below the API, the search function finds nothing for a non-member or from another company', async () => {
  // The function trusts the session's company and person (the API sets them from the sign-in), and one person can
  // belong to two companies: signed in to the other one, Alice must not get this company's hits back, not even as ids.
  const otherCompany = 'tnt_search_other_' + run;
  const channel = await createChannel('a', 'private', [people.b.id]);
  const dm = dmRecord.parse((await call('a', '/dms', { user_id: people.b.id })).json);
  const term = tag + 'x' + '公司';
  await post('a', channel.id, `跨公司 ${term}`);
  assert.equal((await call('a', '/dms/' + dm.id + '/messages', { body: `跨公司私訊 ${term}` })).status, 201);
  const found = (company: string, userId: string, scope: string) => db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${company}, true), set_config('app.user_id', ${userId}, true)`.execute(tx);
    return (await sql<{ kind: string }>`select kind from br_search_messages(${[likePattern(term)]}::text[], ${scope},
      null, null, null, null, null, null, 50)`.execute(tx)).rows.map((row) => row.kind).sort();
  });
  assert.deepEqual(await found(tenantId, people.a.id, 'all'), ['channel', 'dm']);
  assert.deepEqual(await found(tenantId, people.b.id, 'all'), ['channel', 'dm']);
  // Carol: same company, in neither the channel nor the DM.
  assert.deepEqual(await found(tenantId, people.c.id, 'all'), []);
  // Alice and Bob, signed in to another company.
  for (const userId of [people.a.id, people.b.id]) {
    assert.deepEqual(await found(otherCompany, userId, 'channels'), []);
    assert.deepEqual(await found(otherCompany, userId, 'dms'), []);
  }
});
