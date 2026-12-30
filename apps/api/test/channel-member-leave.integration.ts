import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { agentList } from '@brain-ripple/contracts/agents';
import { channelRecord, mentionToken, messagePage, messageRecord, unreadSummary } from '@brain-ripple/contracts/chat';
import { kbSearchResult } from '@brain-ripple/contracts/kb';
import { orgUnitDetail } from '@brain-ripple/contracts/org-units';
import { messageSearchResult } from '@brain-ripple/contracts/search';
import { tableDetail, tableList, tableQaPage } from '@brain-ripple/contracts/tables';
import { admin, orchestrator, subject, sync, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';
import { settled } from './fga-test.ts';

/**
 * Taking a person out of a plain channel, and leaving one. `boss` owns the channels, `mate` and `lead` are plain members
 * where a test adds them, and `chief` is core. Unit channels keep their own rule and are managed from the unit.
 */
const people = ['boss', 'mate', 'lead', 'chief'];
const onlyOwner = '只有頻道擁有者可以把人移出這個頻道。';
const ownerStays = '頻道擁有者不能被別人移出。';
const lastOwner = '你是這個頻道唯一的擁有者，不能直接退出。頻道要先有另一位擁有者，你才能退出。';

const pushChannel = async (f: World, id: string) => {
  await sync.markPendingCommitted(f.tenantId, { type: 'channel', id });
  assert.equal(await sync.flush(f.tenantId, [{ type: 'channel', id }]), true);
  await settled(admin, f.tenantId);
};
/** A plain channel of `boss`, with the others as plain members; its id. */
const room = async (f: World, others: string[], visibility: 'private' | 'public' = 'private') => {
  const id = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
    values (${id}, ${f.tenantId}, ${'room-' + id.slice(4, 12)}, '', ${visibility}, ${f.ids.boss})`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${id}, ${f.ids.boss}, 'owner') on conflict do nothing`.execute(admin);
  for (const name of others) await member(f, id, name);
  await pushChannel(f, id);
  return id;
};
const member = (f: World, channel: string, name: string, role: 'owner' | 'member' = 'member') => sql`insert into channel_members
  (tenant_id, channel_id, user_id, role) values (${f.tenantId}, ${channel}, ${f.ids[name]}, ${role})
  on conflict (tenant_id, channel_id, user_id) do update set role = excluded.role`.execute(admin);
/** The channel a team document belongs to. */
const teamRoom = async (f: World, docId: string) => (await sql<{ id: string }>`select s.channel_id as id from kb_docs d
  join kb_spaces s on s.tenant_id = d.tenant_id and s.id = d.space_id
  where d.tenant_id = ${f.tenantId} and d.id = ${docId}`.execute(admin)).rows[0].id;
/** `who` takes `target` out of the channel (themselves: they leave). */
const remove = (f: World, who: string, channel: string, target: string) =>
  f.call(who, '/channels/' + channel + '/members/' + f.ids[target], {}, 'DELETE');
const inRoom = async (f: World, channel: string) => (await sql<{ user_id: string; role: string }>`select user_id, role
  from channel_members where tenant_id = ${f.tenantId} and channel_id = ${channel} order by user_id`.execute(admin)).rows
  .map((row) => [Object.keys(f.ids).find((name) => f.ids[name] === row.user_id), row.role]);
const removals = async (f: World, channel: string) => (await sql<{ actor_id: string; metadata: unknown }>`select actor_id, metadata
  from audit_records where tenant_id = ${f.tenantId} and action = 'channel.member_removed' and object_id = ${channel}
  order by seq`.execute(admin)).rows;
const notices = async (f: World, who: string) => (await sql<{ body: string }>`select body from staff_messages
  where tenant_id = ${f.tenantId} and owner_id = ${f.ids[who]} and role = 'staff'`.execute(admin)).rows
  .map((row) => row.body).filter((body) => body.includes('移出頻道'));
/** How many changes of the channel were handed to the permission service; one that fails to write is retried from here. */
const marked = async (f: World, channel: string) => Number((await sql<{ version: string }>`select version::text as version
  from authz_sync where tenant_id = ${f.tenantId} and object_type = 'channel' and object_id = ${channel}`.execute(admin)).rows.at(0)?.version ?? 0);
const makeCore = async (f: World, who: string) => {
  await sql`update member_tiers set tier = 'core' where tenant_id = ${f.tenantId} and user_id = ${f.ids[who]}`.execute(admin);
  await sync.markPendingCommitted(f.tenantId, { type: 'tenant', id: f.tenantId });
  assert.equal(await sync.flush(f.tenantId, [{ type: 'tenant', id: f.tenantId }]), true);
  await settled(admin, f.tenantId);
};

void test('the owner takes a plain member out: the row goes, the change is audited and the person is told', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate']);
  const name = (await sql<{ name: string }>`select name from channels where tenant_id = ${f.tenantId} and id = ${channel}`
    .execute(admin)).rows[0].name;
  const before = await marked(f, channel);
  const out = await remove(f, 'boss', channel, 'mate');
  assert.equal(out.status, 204, out.text);
  assert.equal(await marked(f, channel), before + 1, 'the change is kept for the permission service until it is written');
  assert.deepEqual(await inRoom(f, channel), [['boss', 'owner']]);
  assert.deepEqual(await removals(f, channel), [{ actor_id: f.ids.boss, metadata: { conversation_id: channel, member_id: f.ids.mate } }]);
  assert.deepEqual(await notices(f, 'mate'), [`你已被移出頻道「${name}」，之後不會再收到這個頻道的訊息。`]);
  assert.equal((await remove(f, 'boss', channel, 'mate')).code, 'NOT_FOUND', 'not in the channel any more');
});

void test('a plain member cannot take anyone else out', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate', 'lead']);
  const out = await remove(f, 'mate', channel, 'lead');
  assert.deepEqual([out.status, out.code, (out.json as { error?: { message?: string } } | null)?.error?.message],
    [403, 'FORBIDDEN', onlyOwner]);
  assert.deepEqual(await inRoom(f, channel), [['boss', 'owner'], ['lead', 'member'], ['mate', 'member']]);
  assert.deepEqual(await removals(f, channel), []);
});

void test('core who is not in a public channel cannot take its members out', async () => {
  const f = await world(people);
  await makeCore(f, 'chief');
  const made = await f.call('boss', '/channels', { name: 'open-' + randomUUID().slice(0, 8), visibility: 'public', member_ids: [f.ids.mate] });
  assert.equal(made.status, 201, made.text);
  const channel = channelRecord.parse(made.json).id;
  assert.equal((await f.call('chief', '/channels/' + channel)).status, 200, 'core reads the public channel');
  const out = await remove(f, 'chief', channel, 'mate');
  assert.deepEqual([out.status, out.code, (out.json as { error?: { message?: string } } | null)?.error?.message],
    [403, 'FORBIDDEN', onlyOwner]);
  assert.deepEqual((await inRoom(f, channel)).map(([name]) => name).toSorted(), ['boss', 'mate']);
});

void test('a person leaves a channel on their own, without a notice to themselves', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate']);
  const out = await remove(f, 'mate', channel, 'mate');
  assert.equal(out.status, 204, out.text);
  assert.deepEqual(await inRoom(f, channel), [['boss', 'owner']]);
  assert.deepEqual(await removals(f, channel), [{ actor_id: f.ids.mate, metadata: { conversation_id: channel, member_id: f.ids.mate } }]);
  assert.deepEqual(await notices(f, 'mate'), []);
  assert.equal((await f.call('mate', '/channels/' + channel)).status, 404);
});

void test('the only owner cannot leave, an owner is not taken out by another, and with a second owner the first may go', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate']);
  const alone = await remove(f, 'boss', channel, 'boss');
  assert.deepEqual([alone.status, alone.code, (alone.json as { error?: { message?: string } } | null)?.error?.message],
    [409, 'CONFLICT', lastOwner]);
  assert.deepEqual((await inRoom(f, channel)).find(([name]) => name === 'boss'), ['boss', 'owner']);
  await member(f, channel, 'lead', 'owner');
  await pushChannel(f, channel);
  const other = await remove(f, 'boss', channel, 'lead');
  assert.deepEqual([other.status, other.code, (other.json as { error?: { message?: string } } | null)?.error?.message],
    [403, 'FORBIDDEN', ownerStays]);
  assert.deepEqual((await inRoom(f, channel)).find(([name]) => name === 'lead'), ['lead', 'owner']);
  const left = await remove(f, 'boss', channel, 'boss');
  assert.equal(left.status, 204, left.text);
  assert.deepEqual((await inRoom(f, channel)).map(([name]) => name).toSorted(), ['lead', 'mate']);
});

void test('two owners leaving at the same moment: one goes, the other is refused, so the channel keeps an owner', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate']);
  await member(f, channel, 'lead', 'owner');
  await pushChannel(f, channel);
  /** The sessions that wait for `holder`, other than `except`. */
  const waitingOn = async (holder: number, except = 0) => (await sql<{ pid: number }>`select pid from pg_stat_activity
    where pid <> ${except}::int and ${holder}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows.map((row) => row.pid);
  const until = async (what: string, found: () => Promise<number | undefined>) => {
    for (let i = 0; i < 250; i++) {
      const pid = await found();
      if (pid !== undefined) return pid;
      await delay(20);
    }
    return assert.fail(what);
  };
  // The channel's permission row is held, so the first leave stops at its last step, after its delete and before its
  // commit. The second leave starts then: it waits for the first one, or (when nothing orders them) gets past its own
  // owner count and delete and stops at the same row. Either way it has decided before the row is let go.
  const [first, second] = await sync.withRetryPaused(() => admin.transaction().execute(async (tx) => {
    const { pid } = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0];
    await sql`select from authz_sync where tenant_id = ${f.tenantId} and object_type = 'channel' and object_id = ${channel}
      for update`.execute(tx);
    const byBoss = remove(f, 'boss', channel, 'boss');
    const boss = await until('the first leave did not reach its last step', async () => (await waitingOn(pid)).at(0));
    const byLead = remove(f, 'lead', channel, 'lead');
    await until('the second leave neither waited for the first nor reached its last step',
      async () => [...await waitingOn(pid, boss), ...await waitingOn(boss)].at(0));
    return [byBoss, byLead] as const;
  }));
  const [left, refused] = await Promise.all([first, second]);
  assert.equal(left.status, 204, left.text);
  assert.deepEqual([refused.status, refused.code, (refused.json as { error?: { message?: string } } | null)?.error?.message],
    [409, 'CONFLICT', lastOwner]);
  assert.deepEqual((await inRoom(f, channel)).filter(([, role]) => role === 'owner'), [['lead', 'owner']]);
});

void test('the creator of a private channel who leaves it reads it no more', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate']);
  const words = '燈塔夜間值班表';
  const sent = await f.call('boss', '/channels/' + channel + '/messages', { topic: '值班', body: words });
  assert.equal(sent.status, 201, sent.text);
  const paths = ['', '/messages', '/members'];
  const statuses = () => Promise.all(paths.map(async (path) => (await f.call('boss', '/channels/' + channel + path)).status));
  const found = async () => messageSearchResult.parse((await f.call('boss', '/search/messages?q=' + encodeURIComponent(words))).json)
    .items.filter((hit) => hit.kind === 'channel' && hit.channel_id === channel).length;
  const listed = async () => ((await f.call('boss', '/channels')).json as { items: { id: string }[] }).items
    .some((item) => item.id === channel);
  const reads = (who: string, id: string) => f.as(who, async (tx) => (await sql<{ ok: boolean }>`select
    br_can_read_channel(${f.tenantId}, ${id}) as ok`.execute(tx)).rows[0].ok);
  assert.deepEqual([await statuses(), await found(), await listed(), await reads('boss', channel)], [[200, 200, 200], 1, true, true]);

  await member(f, channel, 'lead', 'owner');
  await pushChannel(f, channel);
  const left = await remove(f, 'boss', channel, 'boss');
  assert.equal(left.status, 204, left.text);
  assert.equal((await sql<{ created_by: string }>`select created_by from channels where tenant_id = ${f.tenantId}
    and id = ${channel}`.execute(admin)).rows[0].created_by, f.ids.boss, 'boss still made the channel');
  assert.deepEqual([await statuses(), await found(), await listed(), await reads('boss', channel)], [[404, 404, 404], 0, false, false]);
  assert.equal(await reads('mate', channel), true, 'the members still read it');

  // A channel nobody is in yet is its creator's: that is the moment it is made, before the creator's own owner row.
  const fresh = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
    values (${fresh}, ${f.tenantId}, ${'room-' + fresh.slice(4, 12)}, '', 'private', ${f.ids.boss})`.execute(admin);
  assert.deepEqual([await reads('boss', fresh), await reads('mate', fresh)], [true, false]);
});

void test('a creator who left a private channel stays out once everyone else is gone, and cannot add themselves back', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate']);
  await member(f, channel, 'lead', 'owner');
  await pushChannel(f, channel);
  assert.equal((await remove(f, 'boss', channel, 'boss')).status, 204, 'boss leaves');
  const words = '冰原補給站盤點';
  const later = await f.call('lead', '/channels/' + channel + '/messages', { topic: '盤點', body: words });
  assert.equal(later.status, 201, later.text);
  // The others go the ways a channel empties: its owner takes the plain member out, then the last owner is lowered below
  // the channel's level, which takes even the only owner out (117).
  assert.equal((await remove(f, 'lead', channel, 'mate')).status, 204, 'lead takes mate out');
  await sql`update member_tiers set tier = 'guest' where tenant_id = ${f.tenantId} and user_id = ${f.ids.lead}`.execute(admin);
  assert.deepEqual(await inRoom(f, channel), [], 'nobody is in the channel');
  await pushChannel(f, channel);

  const paths = ['', '/messages', '/members'];
  const statuses = () => Promise.all(paths.map(async (path) => (await f.call('boss', '/channels/' + channel + path)).status));
  const found = async () => messageSearchResult.parse((await f.call('boss', '/search/messages?q=' + encodeURIComponent(words))).json)
    .items.filter((hit) => hit.kind === 'channel' && hit.channel_id === channel).length;
  const listed = async () => ((await f.call('boss', '/channels')).json as { items: { id: string }[] }).items
    .some((item) => item.id === channel);
  const may = (who: string, id: string) => f.as(who, async (tx) => (await sql<{ read: boolean; add: boolean }>`select
    br_can_read_channel(${f.tenantId}, ${id}) as read, br_can_add_member(${f.tenantId}, ${id}, ${f.ids[who]}, 'owner') as add`
    .execute(tx)).rows[0]);
  assert.deepEqual([await statuses(), await found(), await listed(), await may('boss', channel)],
    [[404, 404, 404], 0, false, { read: false, add: false }]);
  const back = await f.call('boss', '/channels/' + channel + '/members', { user_id: f.ids.boss });
  assert.equal(back.status, 404, back.text);
  await assert.rejects(f.as('boss', (tx) => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${channel}, ${f.ids.boss}, 'owner')`.execute(tx)), { code: '42501' }, 'not straight into the table either');
  assert.deepEqual(await inRoom(f, channel), []);

  // Controls: a channel nobody has been in yet is still its creator's to read and to join as owner, and making one
  // through the API (the channel, then the creator's owner row, in one transaction) still works.
  const fresh = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by)
    values (${fresh}, ${f.tenantId}, ${'room-' + fresh.slice(4, 12)}, '', 'private', ${f.ids.boss})`.execute(admin);
  assert.deepEqual([await may('boss', fresh), await may('mate', fresh)], [{ read: true, add: true }, { read: false, add: false }]);
  const made = await f.call('boss', '/channels', { name: 'kept-' + randomUUID().slice(0, 8), visibility: 'private', member_ids: [] });
  assert.equal(made.status, 201, made.text);
  const own = channelRecord.parse(made.json).id;
  assert.deepEqual([(await f.call('boss', '/channels/' + own)).status, await inRoom(f, own)], [200, [['boss', 'owner']]]);
});

void test('a creator who left a private channel stays out once everyone else is removed from the company', async () => {
  const f = await world(people);
  await makeCore(f, 'chief');
  const channel = await room(f, ['mate']);
  await member(f, channel, 'lead', 'owner');
  await pushChannel(f, channel);
  assert.equal((await remove(f, 'boss', channel, 'boss')).status, 204, 'boss leaves');
  // Removing someone from the company takes all their member rows (br_remove_member), the only owner's too.
  for (const name of ['mate', 'lead']) {
    const gone = await f.call('chief', '/members/' + f.ids[name], {}, 'DELETE');
    assert.equal(gone.status, 204, gone.text);
  }
  assert.deepEqual(await inRoom(f, channel), [], 'nobody is in the channel');
  await pushChannel(f, channel);

  const may = (who: string, id: string) => f.as(who, async (tx) => (await sql<{ read: boolean; add: boolean }>`select
    br_can_read_channel(${f.tenantId}, ${id}) as read, br_can_add_member(${f.tenantId}, ${id}, ${f.ids[who]}, 'owner') as add`
    .execute(tx)).rows[0]);
  assert.deepEqual([(await f.call('boss', '/channels/' + channel)).status, await may('boss', channel)],
    [404, { read: false, add: false }]);
  const back = await f.call('boss', '/channels/' + channel + '/members', { user_id: f.ids.boss });
  assert.equal(back.status, 404, back.text);
  await assert.rejects(f.as('boss', (tx) => sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${channel}, ${f.ids.boss}, 'owner')`.execute(tx)), { code: '42501' }, 'not straight into the table either');
  assert.deepEqual(await inRoom(f, channel), []);
});

void test('a person taken out reads nothing of the channel: not by search, a mention, an Agent or its knowledge', async () => {
  const f = await world(people);
  const docId = await f.doc('team');
  const channel = await teamRoom(f, docId);
  const words = '藍鯨航線補給點';
  const tag = mentionToken({ id: f.ids.mate, name: 'mate' });
  const post = async (body: string) => {
    const sent = await f.call('boss', '/channels/' + channel + '/messages', { topic: '航線', body });
    assert.equal(sent.status, 201, sent.text);
    return messageRecord.parse(sent.json);
  };
  const fileId = 'att_' + randomUUID().replaceAll('-', '');
  const bytes = '"FAKE 檔案"';
  /** A file sent with `message`: the members read it through that message. */
  const attach = (message: string) => sql`insert into channel_files (id, tenant_id, channel_id, owner_id, message_id, name,
    mime_type, size, content) values (${fileId}, ${f.tenantId}, ${channel}, ${f.ids.boss}, ${message}, 'fake.txt', 'text/plain',
      ${Buffer.byteLength(bytes)}, convert_to(${bytes}, 'UTF8'))`.execute(admin);
  const agentOfMate = await f.agent('mate');
  let run = '';
  const searched = async () => messageSearchResult.parse((await f.call('mate', '/search/messages?q=' + encodeURIComponent(words))).json)
    .items.filter((hit) => hit.kind === 'channel' && hit.channel_id === channel).length;
  const mentioned = async () => unreadSummary.parse((await f.call('mate', '/unread')).json).items
    .filter((entry) => entry.conversation_id === channel).map((entry) => entry.mention_count);
  const kbPage = async () => kbSearchResult.parse((await f.call('mate', '/kb/search?q=' + encodeURIComponent(subject))).json)
    .items.map((hit) => hit.doc.id);
  const kbTool = async () => {
    const got = await f.bridgeCall('mate', '/tasks/' + run + '/kb/search', { query: subject, limit: 10 });
    assert.equal(got.status, 200, got.text);
    return kbSearchResult.parse(got.json).items.map((hit) => hit.doc.id);
  };
  const askAgent = async () => {
    const sent = await f.call('mate', '/agents/' + agentOfMate + '/direct-messages', { body: '整理這個頻道', conversation: 'new',
      advanced: { context: { message_ids: [], source_ids: [], channel_id: channel } } });
    assert.equal(sent.status, 201, sent.text);
    const id = staffRequestResult.parse(sent.json).task?.id;
    assert.ok(id);
    const given = await f.claim('mate');
    assert.equal(given.id, id);
    await f.finish(id, 'mate');
    return given.text.includes(words);
  };

  // While mate is in the channel, every way reaches it: the controls for what follows.
  const first = await post(words + ' ' + tag);
  await attach(first.id);
  assert.equal(await askAgent(), true);
  // A run of mate's Agent at mate's Bridge, for its knowledge tool; the Bridge runs nothing else meanwhile.
  run = await f.task(agentOfMate, 'mate');
  assert.deepEqual(first.mentions, [f.ids.mate]);
  assert.equal((await f.call('mate', '/channels/' + channel + '/files/' + fileId)).status, 200);
  assert.equal(await searched(), 1);
  assert.deepEqual(await mentioned(), [1]);
  assert.ok((await f.reads('mate')).includes(docId));
  assert.ok((await kbPage()).includes(docId));
  assert.ok((await kbTool()).includes(docId));

  // With the background retry paused, only the route itself can have told the permission service.
  await sync.withRetryPaused(async () => {
    const out = await remove(f, 'boss', channel, 'mate');
    assert.equal(out.status, 204, out.text);
    assert.equal((await f.reads('mate')).includes(docId), false, 'the permission service no longer lets mate read the document');
  });

  const paths = ['', '/messages', '/members', '/files/' + fileId];
  assert.deepEqual(await Promise.all(paths.map(async (path) => (await f.call('mate', '/channels/' + channel + path)).status)),
    [404, 404, 404, 404]);
  assert.equal(await searched(), 0, 'search finds nothing of the channel');
  const second = await post(words + ' ' + tag);
  assert.deepEqual(second.mentions, [], 'a mention of someone outside the channel is plain text');
  assert.deepEqual(await mentioned(), [], 'no unread or mention left for the channel');
  assert.equal((await f.call('mate', '/channels/' + channel + '/messages', { topic: '航線', body: '還在嗎' })).status, 404);
  assert.equal((await kbPage()).includes(docId), false);
  assert.equal((await kbTool()).includes(docId), false, 'the Agent tool finds nothing of the channel knowledge');
  await f.finish(run, 'mate');
  assert.equal(await askAgent(), false, 'an Agent run brings in nothing of the channel');
});

/** `mate` asks the team Agent in a topic of its own; the task. */
const askedInTopic = async (f: World, channel: string, agent: string, topic: string) => {
  const sent = await f.call('mate', '/channels/' + channel + '/messages', { topic, body: '@[助手](' + agent + ') 整理一下' });
  assert.equal(sent.status, 201, sent.text);
  const { rows } = await sql<{ id: string; status: string; line: string | null; thread: string[] }>`select t.id, t.status,
      t.status_message_id as line, h.body->'context'->'message_ids' as thread
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${f.tenantId} and h.body->'entry'->>'message_id' = ${messageRecord.parse(sent.json).id}`.execute(admin);
  assert.equal(rows.length, 1);
  return rows[0];
};
const inTopic = async (f: World, channel: string, topic: string) => (await sql<{ id: string; kind: string }>`select id, kind from messages
  where tenant_id = ${f.tenantId} and channel_id = ${channel} and topic = ${topic} order by seq`.execute(admin)).rows;

void test('work asked for in a private channel by a person taken out since: no knowledge for it, nothing posted, and it ends as usual', async () => {
  const f = await world(people);
  const [teamDoc, openDoc] = [await f.doc('team'), await f.doc('open')];
  const channel = await teamRoom(f, teamDoc);
  // Above what the Agent reads: the work is given no message of the channel, so it goes on when its asker is out.
  await sql`update channels set data_level = 'confidential' where tenant_id = ${f.tenantId} and id = ${channel}`.execute(admin);
  await pushChannel(f, channel);
  const agent = await f.agent('boss', 'team', 'outer');
  const asked = async (topic: string) => {
    await f.heartbeat('mate');
    const task = await askedInTopic(f, channel, agent, topic);
    assert.deepEqual([task.status, task.line, task.thread], ['queued', null, []]);
    return task.id;
  };
  const found = async (task: string) => {
    const got = await f.bridgeCall('mate', '/tasks/' + task + '/kb/search', { query: subject, limit: 10 });
    assert.equal(got.status, 200, got.text);
    return kbSearchResult.parse(got.json).items.map((hit) => hit.doc.id).sort();
  };

  // The control: the same work, done while mate is in the channel.
  const before = await asked('之前');
  assert.equal((await f.claim('mate')).id, before);
  assert.deepEqual(await found(before), [teamDoc, openDoc].sort());
  await f.finish(before, 'mate');
  assert.deepEqual((await inTopic(f, channel, '之前')).map((message) => message.kind), ['user', 'agent_summary']);

  const after = await asked('之後');
  const out = await remove(f, 'boss', channel, 'mate');
  assert.equal(out.status, 204, out.text);
  await settled(admin, f.tenantId);
  assert.equal((await f.claim('mate')).id, after, 'the work goes on');
  assert.deepEqual(await found(after), [], 'also not the document that the whole company reads');
  await f.finish(after, 'mate');
  assert.deepEqual((await inTopic(f, channel, '之後')).map((message) => message.kind), ['user']);
});

void test('the waiting line of work in a public channel gets no result once its asker is taken out', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate', 'lead'], 'public');
  const agent = await f.agent('boss', 'team', 'outer');
  await f.heartbeat('mate');
  /** Work of mate's that waits for their Bridge; its line is the last message of the topic. */
  const waiting = async (topic: string) => {
    await sql`update bridges set last_seen_at = now() - interval '1 hour' where tenant_id = ${f.tenantId}`.execute(admin);
    const task = await askedInTopic(f, channel, agent, topic);
    assert.equal(task.status, 'waiting_bridge');
    const messages = await inTopic(f, channel, topic);
    assert.deepEqual(messages.map((message) => message.kind), ['user', 'agent_summary']);
    assert.ok(task.line);
    assert.equal(messages[1].id, task.line);
    return { id: task.id, line: task.line };
  };
  const done = async (task: string, result: string) => {
    assert.equal((await f.claim('mate')).id, task);
    await f.finish(task, 'mate', result);
  };
  const details = async (line: string) => (await sql<{ body: string }>`select body from agent_summary_details
    where tenant_id = ${f.tenantId} and message_id = ${line}`.execute(admin)).rows.map((row) => row.body);
  /** The topic as another member, who may use the Agent, reads it. */
  const readByLead = async (topic: string) => {
    const got = await f.call('lead', '/channels/' + channel + '/messages?limit=100&topic=' + encodeURIComponent(topic));
    assert.equal(got.status, 200, got.text);
    return got.text;
  };

  // The control: the same work, done while mate is in the channel.
  const before = await waiting('之前');
  await done(before.id, '藍鯨結論');
  const written = await details(before.line);
  assert.equal(written.length, 1);
  assert.ok(written[0].includes('藍鯨結論'));
  assert.ok((await readByLead('之前')).includes('藍鯨結論'));

  const after = await waiting('之後');
  const out = await remove(f, 'boss', channel, 'mate');
  assert.equal(out.status, 204, out.text);
  await settled(admin, f.tenantId);
  await done(after.id, '白鯨結論');
  assert.deepEqual(await details(after.line), []);
  assert.equal((await readByLead('之後')).includes('白鯨結論'), false);
  assert.deepEqual((await inTopic(f, channel, '之後')).map((message) => message.id).at(-1), after.line, 'no message of its own either');
});

const leaveTask = async (f: World, id: string) => {
  const row = (await sql<{ status: string; status_message_id: string | null; error_kind: string | null;
    context_note: string | null; channel_id: string | null; message_ids: string[] }>`select t.status, t.status_message_id, t.error_kind,
    t.context_note, h.body->'context'->>'channel_id' as channel_id, h.body->'context'->'message_ids' as message_ids
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${f.tenantId} and t.id = ${id}`.execute(admin)).rows[0];
  assert.ok(row, 'the channel task exists');
  return row;
};

const postToRoom = async (f: World, who: string, channel: string, topic: string, body: string) => {
  const sent = await f.call(who, '/channels/' + channel + '/messages', { topic, body });
  assert.equal(sent.status, 201, sent.text);
  return messageRecord.parse(sent.json);
};

const roomMessages = async (f: World, who: string, channel: string, topic: string) => {
  const result = await f.call(who, '/channels/' + channel + '/messages?limit=100&topic=' + encodeURIComponent(topic));
  assert.equal(result.status, 200, result.text);
  return messagePage.parse(result.json).items;
};

const teamMention = async (f: World, position: 'inner' | 'outer' = 'inner') => {
  const id = await f.agent('boss', 'team', position);
  for (const who of ['mate', 'lead']) {
    const listed = await f.call(who, '/agents?kind=team');
    assert.equal(listed.status, 200, listed.text);
    assert.ok(agentList.parse(listed.json).items.some((agent) => agent.id === id), who + ' can use the team Agent');
  }
  const row = (await sql<{ name: string }>`select name from agents where tenant_id = ${f.tenantId} and id = ${id}`
    .execute(admin)).rows[0];
  return { id, token: '@[' + row.name + '](' + id + ')' };
};

const askInRoom = async (f: World, channel: string, topic: string, token: string, prompt = 'Summarize the fixture') => {
  const message = await postToRoom(f, 'mate', channel, topic, token + ' ' + prompt);
  const rows = (await sql<{ id: string }>`select t.id from agent_tasks t
    join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${f.tenantId} and h.body->'entry'->>'message_id' = ${message.id}`.execute(admin)).rows;
  assert.equal(rows.length, 1, 'the mention starts one task');
  return rows[0].id;
};

const claimAsMate = async (f: World, id: string) => {
  const given = await f.claim('mate');
  assert.equal(given.id, id);
  return given;
};

const handToHelper = async (f: World, parent: string, helper: string) => {
  const handed = await f.send('mate', parent, { type: 'handoff_request', to_agent_id: helper,
    title: 'Continue the fixture task', instructions: 'Review the synthetic notes', action_level: 'A0' });
  assert.equal(handed.outcome, 'allowed', JSON.stringify(handed));
  assert.ok(handed.task_id);
  assert.equal((await leaveTask(f, handed.task_id)).status, 'queued');
  return handed.task_id;
};

const makeFixtureTable = async (f: World, name: string, channel?: string) => {
  const created = await f.call('boss', '/tables', { name, scope: channel ? 'channel' : 'tenant',
    ...(channel && { channel_id: channel }), data_level: 'internal', columns: [{ name: 'Note', kind: 'text', position: 0 }] });
  assert.equal(created.status, 201, created.text);
  return tableDetail.parse(created.json);
};

const addFixtureRow = async (f: World, table: Awaited<ReturnType<typeof makeFixtureTable>>, note: string) => {
  const inserted = await f.call('boss', '/tables/' + table.id + '/rows', { rows: [{ [table.columns[0].id]: note }] });
  assert.equal(inserted.status, 201, inserted.text);
};

const channelDocumentText = 'Field notes for the private channel fixture';

const privateTaskFixture = async () => {
  const f = await world(people);
  const channelDoc = await f.doc('team', { body: subject + ' ' + channelDocumentText });
  const companyDoc = await f.doc('open');
  const channel = await teamRoom(f, channelDoc);
  const channelTable = await makeFixtureTable(f, 'Channel notes', channel);
  const companyTable = await makeFixtureTable(f, 'Company notes');
  await addFixtureRow(f, channelTable, 'Original channel note');
  await addFixtureRow(f, companyTable, 'Original company note');
  const agent = await teamMention(f);
  const helper = await f.agent('mate');
  const topic = 'Project notes';
  await f.heartbeat('mate');
  const prior = await postToRoom(f, 'boss', channel, topic, 'Original project message');
  const parent = await askInRoom(f, channel, topic, agent.token, subject);
  const task = await leaveTask(f, parent);
  assert.equal(task.status, 'queued');
  assert.equal(task.channel_id, channel);
  assert.ok(task.message_ids.includes(prior.id));
  await claimAsMate(f, parent);
  return { f, channel, channelDoc, companyDoc, channelTable, companyTable, parent, helper, topic };
};

type PrivateTaskFixture = Awaited<ReturnType<typeof privateTaskFixture>>;

const newChannelContent = { message: 'violet fixture message', document: 'copper fixture document', row: 'maple fixture row' };

const removeMateAndAddContent = async ({ f, channel, topic, channelTable }: PrivateTaskFixture) => {
  const out = await remove(f, 'boss', channel, 'mate');
  assert.equal(out.status, 204, out.text);
  await postToRoom(f, 'boss', channel, topic, newChannelContent.message);
  await f.doc('team', { body: subject + ' ' + newChannelContent.document });
  await addFixtureRow(f, channelTable, newChannelContent.row);
};

const documentsFor = async (f: World, id: string) => {
  const result = await f.bridgeCall('mate', '/tasks/' + id + '/kb/search', { query: subject, limit: 10 });
  assert.equal(result.status, 200, result.text);
  return kbSearchResult.parse(result.json).items;
};

const tablesFor = async (f: World, id: string) => {
  const result = await f.bridgeCall('mate', '/tasks/' + id + '/tables/list');
  assert.equal(result.status, 200, result.text);
  return tableList.parse(result.json).items;
};

const taskTableRows = (f: World, task: string, table: string) =>
  f.bridgeCall('mate', '/tasks/' + task + '/tables/' + table + '/query');

const assertCurrentChannelAccess = async ({ f, channelTable, companyTable }: PrivateTaskFixture, task: string, claimText: string) => {
  for (const text of Object.values(newChannelContent)) assert.ok(!claimText.includes(text), text);
  assert.deepEqual(await documentsFor(f, task), []);
  assert.deepEqual(await tablesFor(f, task), []);
  for (const table of [channelTable, companyTable]) {
    const rows = await taskTableRows(f, task, table.id);
    assert.equal(rows.status, 404, rows.text);
  }
};

void test('removing a private channel member stops work with thread references and limits work that can finish', async (t) => {
  t.after(() => { Object.assign(orchestrator, { agentQuestions: false }); });
  Object.assign(orchestrator, { agentQuestions: true });
  const fixture = await privateTaskFixture();
  const { f, channel, channelTable, parent, helper, topic } = fixture;
  const directBefore = await f.call('mate', '/tables/' + channelTable.id);
  assert.equal(directBefore.status, 200, directBefore.text);
  const firstTopic = 'First message';
  const agent = await teamMention(f, 'outer');
  // The ask is the first message in its topic. Its Agent can take the request while the channel is above its reading level.
  await sql`update channels set data_level = 'confidential' where tenant_id = ${f.tenantId} and id = ${channel}`.execute(admin);
  await pushChannel(f, channel);
  const control = await askInRoom(f, channel, 'Member control', agent.token, subject);
  const first = await askInRoom(f, channel, firstTopic, agent.token, subject);
  assert.notEqual(control, first);
  for (const id of [control, first]) {
    const task = await leaveTask(f, id);
    assert.deepEqual([task.status, task.context_note, task.channel_id, task.message_ids], ['queued', 'agent_level', null, []]);
  }
  await sql`update channels set data_level = 'internal' where tenant_id = ${f.tenantId} and id = ${channel}`.execute(admin);
  await pushChannel(f, channel);

  const postStatus = (id: string) =>
    f.send('mate', id, { type: 'agent_message', to_agent_ids: [], body: 'What is the current status?' });
  await claimAsMate(f, control);
  const posted = await postStatus(control);
  assert.equal(posted.outcome, 'posted', JSON.stringify(posted));
  await f.finish(control, 'mate', 'Fixture work completed');
  const child = await handToHelper(f, parent, helper);

  await removeMateAndAddContent(fixture);
  const report = await f.bridgeCall('mate', '/tasks/' + parent + '/events', { events: [{ type: 'step', label: 'Review notes' }] });
  assert.equal(report.status, 403, report.text);
  const failed = await leaveTask(f, parent);
  assert.deepEqual([failed.status, failed.error_kind], ['failed', 'permission']);
  assert.equal((await leaveTask(f, child)).status, 'queued');

  const direct = await f.call('mate', '/tables/' + channelTable.id);
  assert.equal(direct.status, 404, direct.text);
  for (const [id, thread] of [[first, firstTopic], [child, topic]]) {
    const claim = await claimAsMate(f, id);
    await assertCurrentChannelAccess(fixture, id, claim.text);
    const before = await roomMessages(f, 'boss', channel, thread);
    if (id === first) {
      const post = await postStatus(id);
      assert.deepEqual([post.outcome, post.error_kind], ['denied', 'permission'], JSON.stringify(post));
    }
    await f.finish(id, 'mate', 'Fixture work completed');
    assert.equal((await leaveTask(f, id)).status, 'succeeded');
    const after = await roomMessages(f, 'boss', channel, thread);
    assert.deepEqual(after.map((message) => message.id), before.map((message) => message.id));
  }
});

void test('a private channel member can use the shared documents and tables and finish a follow-up in the channel', async () => {
  const { f, channel, channelDoc, companyDoc, channelTable, companyTable, parent, helper, topic } = await privateTaskFixture();
  const child = await handToHelper(f, parent, helper);
  const claim = await claimAsMate(f, child);
  assert.ok(claim.text.includes(channelDocumentText), 'the claim includes text from the channel document');
  const documents = await documentsFor(f, child);
  for (const id of [channelDoc, companyDoc]) assert.ok(documents.some((item) => item.doc.id === id), id);
  const tables = await tablesFor(f, child);
  for (const table of [channelTable, companyTable]) {
    assert.ok(tables.some((item) => item.id === table.id), table.name);
    const rows = await taskTableRows(f, child, table.id);
    assert.equal(rows.status, 200, rows.text);
    assert.equal(tableQaPage.parse(rows.json).items.length, 1, table.name);
  }
  const before = await roomMessages(f, 'boss', channel, topic);
  await f.finish(child, 'mate', 'Fixture follow-up completed');
  const after = await roomMessages(f, 'boss', channel, topic);
  assert.equal(after.length, before.length + 1);
  assert.equal(after.find((message) => !before.some((old) => old.id === message.id))?.kind, 'agent_summary');
});

void test('claiming a private channel follow-up while a member is removed uses current channel access', async (t) => {
  const fixture = await privateTaskFixture();
  const { f, parent, helper } = fixture;
  const child = await handToHelper(f, parent, helper);
  const assemble = orchestrator.assembleContext.bind(orchestrator);
  let changed = false;
  const gate = t.mock.method(orchestrator, 'assembleContext', async (...args: Parameters<typeof assemble>) => {
    if (args[1].tenantId === f.tenantId && !changed) {
      changed = true;
      await removeMateAndAddContent(fixture);
    }
    return assemble(...args);
  });
  const claim = await claimAsMate(f, child).finally(() => {
    gate.mock.restore();
  });
  assert.equal(changed, true, 'membership changes before the claim reads its context');
  await assertCurrentChannelAccess(fixture, child, claim.text);
  await f.finish(child, 'mate');
});

void test('leaving a public channel keeps an online task running and its result off the channel', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate', 'lead'], 'public');
  const agent = await teamMention(f, 'outer');
  await f.heartbeat('mate');
  const start = async (topic: string) => {
    const prior = await postToRoom(f, 'boss', channel, topic, 'Original public message');
    const id = await askInRoom(f, channel, topic, agent.token);
    const task = await leaveTask(f, id);
    assert.deepEqual([task.status, task.status_message_id, task.channel_id], ['queued', null, channel]);
    assert.ok(task.message_ids.includes(prior.id));
    await claimAsMate(f, id);
    return id;
  };

  const controlTopic = 'Result while a member';
  const control = await start(controlTopic);
  const beforeControl = await roomMessages(f, 'lead', channel, controlTopic);
  const controlSummary = 'Public member fixture result';
  await f.finish(control, 'mate', controlSummary);
  const afterControl = await roomMessages(f, 'lead', channel, controlTopic);
  assert.equal(afterControl.length, beforeControl.length + 1);
  assert.ok(afterControl.some((message) => message.kind === 'agent_summary' && message.body.includes(controlSummary)));

  const topic = 'Result after leaving';
  const id = await start(topic);
  const left = await remove(f, 'mate', channel, 'mate');
  assert.equal(left.status, 204, left.text);
  assert.equal((await leaveTask(f, id)).status, 'running');
  const before = await roomMessages(f, 'lead', channel, topic);
  await f.finish(id, 'mate', 'Public former member fixture result');
  assert.equal((await leaveTask(f, id)).status, 'succeeded');
  const after = await roomMessages(f, 'lead', channel, topic);
  assert.deepEqual(after.map((message) => message.id), before.map((message) => message.id));
});

void test('a public channel waiting line shows result details only when the task finishes for a current member', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate', 'lead'], 'public');
  const agent = await teamMention(f, 'outer');
  await f.heartbeat('mate');
  const startWaiting = async (topic: string) => {
    await sql`update bridges set last_seen_at = now() - interval '1 hour'
      where tenant_id = ${f.tenantId} and owner_id = ${f.ids.mate}`.execute(admin);
    const id = await askInRoom(f, channel, topic, agent.token);
    const task = await leaveTask(f, id);
    assert.equal(task.status, 'waiting_bridge');
    assert.ok(task.status_message_id);
    const messages = await roomMessages(f, 'lead', channel, topic);
    const line = messages.find((message) => message.id === task.status_message_id);
    assert.ok(line);
    assert.deepEqual([line.kind, line.body], ['agent_summary', 'mate 交辦的工作等待中。']);
    const latestHuman = (await sql<{ has_later: boolean }>`select exists (
      select from messages m join messages status on status.tenant_id = m.tenant_id and status.id = ${line.id}
      where m.tenant_id = ${f.tenantId} and m.channel_id = ${channel} and m.topic = ${topic}
        and m.kind = 'user' and m.deleted_at is null and m.seq > status.seq) as has_later`.execute(admin)).rows[0];
    assert.equal(latestHuman.has_later, false);
    return { id, line: line.id, messages: messages.map((message) => message.id) };
  };
  const details = async (id: string) => (await sql<{ body: string }>`select body from agent_summary_details
    where tenant_id = ${f.tenantId} and message_id = ${id}`.execute(admin)).rows;

  const controlTopic = 'Waiting result while a member';
  const control = await startWaiting(controlTopic);
  await claimAsMate(f, control.id);
  const controlSummary = 'Orange fixture summary';
  await f.finish(control.id, 'mate', controlSummary);
  const controlDetails = await details(control.line);
  assert.equal(controlDetails.length, 1);
  assert.ok(controlDetails[0].body.includes(controlSummary));
  const visible = await roomMessages(f, 'lead', channel, controlTopic);
  assert.deepEqual(visible.map((message) => message.id), control.messages);
  assert.ok(visible.some((message) => message.id === control.line && message.via_agent_id === agent.id
    && message.body.includes(controlSummary)));

  const topic = 'Waiting result after removal';
  const waiting = await startWaiting(topic);
  const removed = await remove(f, 'boss', channel, 'mate');
  assert.equal(removed.status, 204, removed.text);
  await claimAsMate(f, waiting.id);
  const summary = 'Silver fixture summary';
  await f.finish(waiting.id, 'mate', summary);
  assert.equal((await leaveTask(f, waiting.id)).status, 'succeeded');
  assert.deepEqual(await details(waiting.line), []);
  const after = await roomMessages(f, 'lead', channel, topic);
  assert.deepEqual(after.map((message) => message.id), waiting.messages);
  const line = after.find((message) => message.id === waiting.line);
  assert.deepEqual([line?.body, line?.via_agent_id], ['mate 交辦的工作完成。', null]);
  assert.ok(after.every((message) => !message.body.includes(summary)));
});

void test('a unit channel is managed from the unit, not here', async () => {
  const f = await world(people);
  const made = await f.call('lead', '/org-units', { kind: 'project', name: '專案-' + randomUUID().slice(0, 8), description: '',
    due_on: null, data_level: 'internal', member_ids: [f.ids.mate], agent_ids: [] });
  assert.equal(made.status, 201, made.text);
  const channel = orgUnitDetail.parse(made.json).channel_id;
  assert.ok(channel);
  const before = await inRoom(f, channel);
  assert.deepEqual(before.map(([name]) => name).toSorted(), ['lead', 'mate']);
  const byLead = await remove(f, 'lead', channel, 'mate');
  const bySelf = await remove(f, 'mate', channel, 'mate');
  assert.deepEqual([[byLead.status, byLead.code], [bySelf.status, bySelf.code]], [[409, 'UNIT_CHANNEL'], [409, 'UNIT_CHANNEL']]);
  assert.deepEqual(await inRoom(f, channel), before);
});

void test('the database refuses a removal outside the rule when the table is written directly', async () => {
  const f = await world(people);
  const take = (who: string, channel: string, target: string) => f.as(who, async (tx) => (await sql`delete from channel_members
    where tenant_id = ${f.tenantId} and channel_id = ${channel} and user_id = ${f.ids[target]} returning user_id`.execute(tx)).rows.length);
  const plain = await room(f, ['mate', 'lead']);
  assert.equal(await take('mate', plain, 'lead'), 0, 'a member takes out another member');
  assert.equal(await take('chief', plain, 'lead'), 0, 'someone not in the channel');
  await member(f, plain, 'chief', 'owner');
  assert.equal(await take('chief', plain, 'boss'), 0, 'an owner takes out another owner');
  const alone = await room(f, ['mate']);
  assert.equal(await take('boss', alone, 'boss'), 0, 'the only owner leaves');
  const made = await f.call('lead', '/org-units', { kind: 'project', name: '專案-' + randomUUID().slice(0, 8), description: '',
    due_on: null, data_level: 'internal', member_ids: [f.ids.mate], agent_ids: [] });
  assert.equal(made.status, 201, made.text);
  const unit = orgUnitDetail.parse(made.json).channel_id;
  assert.ok(unit);
  assert.equal(await take('mate', unit, 'mate'), 0, 'a unit member leaves the unit channel');
  // Controls: the same rule lets the allowed rows go.
  assert.equal(await take('boss', plain, 'lead'), 1, 'the owner takes out a plain member');
  assert.equal(await take('mate', plain, 'mate'), 1, 'a member leaves');
  assert.equal(await take('boss', plain, 'boss'), 1, 'an owner leaves while another owner stays');
});

/** What the database tells `who` of `f`, asked straight, about whether the channel has an owner other than them. */
const otherOwner = (f: World, who: string, tenant: string, channel: string) => f.as(who, async (tx) => (await sql<{ ok: boolean }>`select
  br_channel_has_other_owner(${tenant}, ${channel}) as ok`.execute(tx)).rows[0].ok);

void test('whether a channel has another owner is told only to a member of that channel', async () => {
  const f = await world(people);
  const channel = await room(f, ['mate']);
  assert.equal(await otherOwner(f, 'mate', f.tenantId, channel), true, 'a member, with the owner besides them');
  assert.equal(await otherOwner(f, 'boss', f.tenantId, channel), false, 'the only owner');
  assert.equal(await otherOwner(f, 'lead', f.tenantId, channel), false, 'someone of the company who is not in the channel');
});

void test('whether a channel has another owner is not told of a channel of another company', async () => {
  const f = await world(people);
  const other = await world(people);
  const away = await room(other, []);
  // mate is written into the other company's channel beside its owner, so only the company keeps the answer from mate.
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${other.tenantId}, ${away}, ${f.ids.mate}, 'member')`.execute(admin);
  assert.equal(await otherOwner(f, 'mate', other.tenantId, away), false, 'a channel of another company');
  const home = await room(f, ['mate']);
  assert.equal(await otherOwner(f, 'mate', f.tenantId, home), true, 'the same person in a channel of their own company');
});
