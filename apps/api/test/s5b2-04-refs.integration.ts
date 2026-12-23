import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { dmMessagePage, dmMessageRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import type { Tier } from '@brain-ripple/contracts/members';
import { refSearchResult, refShareCheckResult, refShareResult, refShareRevokeResult } from '@brain-ripple/contracts/refs';
import { withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { settled } from './fga-test.ts';
import { startWorld } from './s6p-08-world.ts';
import { openSpaces } from './kb-space-fixture.ts';

const world = await startWorld('s5b204');
after(world.close);

const hex = () => randomBytes(12).toString('hex');
type Company<W extends string> = Awaited<ReturnType<typeof world.tenant<W>>>;

/** A knowledge source with a tenant-wide space and personal spaces, synced to the permission service. */
async function knowledge(tenantId: string, syncUser: string) {
  const source = 'kbs_' + hex();
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${source}, ${tenantId}, 'S5b2-04', 'fixture/vault', 'main', ${syncUser}, 60, ${syncUser})`.execute(world.admin);
  const spaces = new Map<string, string>();
  const space = async (folder: string, owner: string | null) => {
    const known = spaces.get(folder);
    if (known) return known;
    const id = 'ksp_' + hex();
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
      values (${id}, ${tenantId}, ${source}, ${folder}, ${owner ? 'personal' : 'tenant'}, ${owner}, true)`.execute(world.admin);
    await openSpaces(world.admin, tenantId, [id]);
    spaces.set(folder, id);
    await world.sync.markPendingCommitted(tenantId, { type: 'kb_space', id });
    assert.equal(await world.sync.flush(tenantId, [{ type: 'kb_space', id }]), true);
    return id;
  };
  return async (title: string, level: 'public' | 'internal' | 'confidential' | 'secret', owner: string | null = null) => {
    const id = 'kbd_' + hex();
    const spaceId = await space(owner ? '個人-' + owner : '公司', owner);
    await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
      values (${id}, ${tenantId}, ${source}, ${spaceId}, ${'p/' + id + '.md'}, ${title}, ${'假資料內文 ' + title},
        ${level}, ${level}, ${'a'.repeat(40)})`.execute(world.admin);
    await world.sync.markPendingCommitted(tenantId, { type: 'kb_doc', id });
    assert.equal(await world.sync.flush(tenantId, [{ type: 'kb_doc', id }]), true);
    return id;
  };
}

async function workItem(tenantId: string, owner: string, title: string, level = 'confidential') {
  const id = 'wi_' + hex();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
    values (${id}, ${tenantId}, ${title}, '假資料', ${owner}, 'open', ${owner}, ${level})`.execute(world.admin);
  return id;
}
async function decision(tenantId: string, owner: string, title: string) {
  const id = 'dec_' + hex();
  await sql`insert into decisions (id, tenant_id, title, context, decision, decided_by, status, created_by)
    values (${id}, ${tenantId}, ${title}, '假資料', '假資料', ${owner}, 'decided', ${owner})`.execute(world.admin);
  return id;
}

async function setup() {
  const tiers: Record<string, Tier> = { ann: 'core', bob: 'inner', cat: 'guest', dan: 'inner' };
  const ours = await world.tenant(tiers);
  const theirs = await world.tenant({ ben: 'core' });
  const doc = await knowledge(ours.tenantId, ours.ids.ann);
  const theirDoc = await knowledge(theirs.tenantId, theirs.ids.ben);
  const room = await ours.channel('ann', 'private', ['bob', 'cat']);
  return {
    ours, theirs, room,
    work: await workItem(ours.tenantId, ours.ids.ann, 'S5b2-04 工作 假資料'),
    decided: await decision(ours.tenantId, ours.ids.ann, 'S5b2-04 決策 假資料'),
    annNotes: await doc('安的筆記 假資料', 'internal', ours.ids.ann),
    annDraft: await doc('安的草稿 假資料', 'internal', ours.ids.ann),
    bobNotes: await doc('柏的筆記 假資料', 'internal', ours.ids.bob),
    open: await doc('公司公告 假資料', 'public'),
    secret: await doc('極機密計畫 假資料', 'secret'),
    theirDoc: await theirDoc('別家文件 假資料', 'public'),
    theirWork: await workItem(theirs.tenantId, theirs.ids.ben, '別家工作 假資料'),
  };
}

const send = <W extends string>(company: Company<W>, who: W, channelId: string, refs: object[], body = 'FAKE @ 物件') =>
  company.call(who, '/channels/' + channelId + '/messages', { topic: 't', body, refs });
const page = async <W extends string>(company: Company<W>, who: W, channelId: string) =>
  messagePage.parse(await company.ok(company.call(who, '/channels/' + channelId + '/messages'), 200)).items;
const revoke = <W extends string>(company: Company<W>, who: W, docId: string, userId: string) =>
  company.call(who, '/kb/docs/' + docId + '/shares/' + userId, undefined, 'DELETE');
/** The share check's answer as it was sent, not parsed: parsing drops a field the contract does not know. */
const checked = async <W extends string>(company: Company<W>, who: W, conversation: object, docIds: string[]) => {
  const answer = await company.call(who, '/refs/share-check', { conversation, doc_ids: docIds });
  assert.equal(answer.status, 200, answer.text);
  refShareCheckResult.parse(JSON.parse(answer.text));
  return answer.text;
};
const checkText = (docId: string, someoneCannotRead: boolean) =>
  JSON.stringify({ items: [{ doc_id: docId, someone_cannot_read: someoneCannotRead }] });
/** The @ share's answer as it was sent. */
const sharedText = async <W extends string>(company: Company<W>, who: W, conversation: object, docId: string) => {
  const answer = await company.call(who, '/refs/share', { conversation, doc_id: docId });
  assert.equal(answer.status, 200, answer.text);
  refShareResult.parse(JSON.parse(answer.text));
  return answer.text;
};

void test('@ only what the author can read; missing, other-company or unreadable ids get the same 404', async () => {
  const s = await setup();
  const refused = [
    [{ type: 'doc', id: s.secret }], [{ type: 'doc', id: s.annNotes }], [{ type: 'doc', id: s.theirDoc }],
    [{ type: 'doc', id: 'kbd_' + hex() }], [{ type: 'work', id: s.theirWork }], [{ type: 'decision', id: 'dec_' + hex() }],
    [{ type: 'work', id: s.work }, { type: 'doc', id: s.secret }],
  ];
  const answers = new Set<string>();
  for (const refs of refused) {
    const answer = await send(s.ours, 'bob', s.room.id, refs);
    assert.equal(answer.status, 404, JSON.stringify(refs) + ' ' + answer.text);
    answers.add(answer.text);
  }
  assert.equal(answers.size, 1, 'one answer for every reason: ' + [...answers].join(' | '));
  // Nothing was posted by the refused sends.
  assert.deepEqual(await page(s.ours, 'bob', s.room.id), []);
  // The same in a DM, and on edit.
  const dm = await s.ours.openDm('bob', 'ann');
  assert.equal((await s.ours.call('bob', '/dms/' + dm.id + '/messages', { body: 'FAKE', refs: [{ type: 'doc', id: s.secret }] })).status, 404);
  const own = messageRecord.parse(await s.ours.ok(send(s.ours, 'bob', s.room.id, [{ type: 'work', id: s.work }]), 201));
  assert.equal((await s.ours.call('bob', '/messages/' + own.id, { body: 'FAKE edited', refs: [{ type: 'doc', id: s.theirDoc }] },
    'PATCH')).status, 404);
  // Control: what Bob can read goes through, in his order.
  assert.deepEqual(own.refs, [{ visible: true, type: 'work', id: s.work, title: 'S5b2-04 工作 假資料', status: 'open' }]);
  // Too many or twice the same: 400 from the contract.
  assert.equal((await send(s.ours, 'bob', s.room.id, Array.from({ length: 11 }, () => ({ type: 'work', id: 'wi_' + hex() })))).status, 400);
  assert.equal((await send(s.ours, 'bob', s.room.id, [{ type: 'work', id: s.work }, { type: 'work', id: s.work }])).status, 400);
});

void test('each reader sees a ref by their own rights; hidden is visible false with no id or title', async () => {
  const s = await setup();
  const sent = messageRecord.parse(await s.ours.ok(send(s.ours, 'ann', s.room.id, [
    { type: 'work', id: s.work }, { type: 'decision', id: s.decided }, { type: 'doc', id: s.secret }, { type: 'doc', id: s.annNotes },
  ]), 201));
  assert.deepEqual(sent.refs, [
    { visible: true, type: 'work', id: s.work, title: 'S5b2-04 工作 假資料', status: 'open' },
    { visible: true, type: 'decision', id: s.decided, title: 'S5b2-04 決策 假資料', status: 'decided' },
    { visible: true, type: 'doc', id: s.secret, title: '極機密計畫 假資料', status: null },
    { visible: true, type: 'doc', id: s.annNotes, title: '安的筆記 假資料', status: null },
  ]);
  for (const who of ['bob', 'cat'] as const) {
    const response = await s.ours.call(who, '/channels/' + s.room.id + '/messages');
    assert.equal(response.status, 200);
    const hiddenHere = [s.secret, s.annNotes, '極機密計畫', '安的筆記',
      ...(who === 'cat' ? [s.work, 'S5b2-04 工作', s.decided, 'S5b2-04 決策'] : [])];
    for (const hidden of hiddenHere) assert.ok(!response.text.includes(hidden), who + ' sees ' + hidden);
    const message = messagePage.parse(response.json).items[0];
    assert.deepEqual(message.refs.map((ref) => [ref.visible, ref.type, ref.id]), [
      who === 'bob' ? [true, 'work', s.work] : [false, 'work', null],
      who === 'bob' ? [true, 'decision', s.decided] : [false, 'decision', null], [false, 'doc', null],
      [false, 'doc', null],
    ]);
  }
  // A DM: Bob sees Ann's personal document as hidden; Ann sees it.
  const dm = await s.ours.openDm('ann', 'bob');
  const dmSent = dmMessageRecord.parse(await s.ours.ok(s.ours.call('ann', '/dms/' + dm.id + '/messages',
    { body: 'FAKE', refs: [{ type: 'doc', id: s.annNotes }] }), 201));
  assert.equal(dmSent.refs[0]?.visible, true);
  const bobDm = await s.ours.call('bob', '/dms/' + dm.id + '/messages');
  assert.ok(!bobDm.text.includes(s.annNotes));
  assert.deepEqual(dmMessagePage.parse(bobDm.json).items[0]?.refs, [{ visible: false, type: 'doc', id: null }]);

  // Shared, then the share taken back: the same message shows the title, then hides it again.
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values (${s.ours.tenantId}, ${s.annNotes}, 'user',
    ${s.ours.ids.bob})`.execute(world.admin);
  assert.deepEqual((await page(s.ours, 'bob', s.room.id))[0]?.refs[3],
    { visible: true, type: 'doc', id: s.annNotes, title: '安的筆記 假資料', status: null });
  // Taken back by Ann, the owner (no longer by admin SQL).
  assert.deepEqual(refShareRevokeResult.parse(await s.ours.ok(revoke(s.ours, 'ann', s.annNotes, s.ours.ids.bob), 200)),
    { still_in_frontmatter: false });
  assert.deepEqual((await page(s.ours, 'bob', s.room.id))[0]?.refs[3], { visible: false, type: 'doc', id: null });
  // Shared again, then Bob's tier drops to guest (below internal): the same ref goes hidden.
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values (${s.ours.tenantId}, ${s.annNotes}, 'user',
    ${s.ours.ids.bob})`.execute(world.admin);
  assert.equal((await page(s.ours, 'bob', s.room.id))[0]?.refs[3]?.visible, true);
  await sql`update channel_members set exception = true where tenant_id = ${s.ours.tenantId} and channel_id = ${s.room.id}
    and user_id = ${s.ours.ids.bob}`.execute(world.admin);
  await s.ours.setTier('bob', 'guest');
  assert.deepEqual((await page(s.ours, 'bob', s.room.id))[0]?.refs[3], { visible: false, type: 'doc', id: null });
});

void test('an edit with refs replaces them, without keeps them; a deleted message keeps none', async () => {
  const s = await setup();
  const dm = await s.ours.openDm('ann', 'bob');
  const sent = dmMessageRecord.parse(await s.ours.ok(s.ours.call('ann', '/dms/' + dm.id + '/messages',
    { body: 'FAKE', refs: [{ type: 'work', id: s.work }] }), 201));
  const kept = dmMessageRecord.parse(await s.ours.ok(s.ours.call('ann', '/dm-messages/' + sent.id, { body: 'FAKE 2' }, 'PATCH'), 200));
  assert.deepEqual(kept.refs.map((ref) => ref.id), [s.work]);
  const replaced = dmMessageRecord.parse(await s.ours.ok(s.ours.call('ann', '/dm-messages/' + sent.id,
    { body: 'FAKE 3', refs: [{ type: 'decision', id: s.decided }, { type: 'doc', id: s.open }] }, 'PATCH'), 200));
  assert.deepEqual(replaced.refs.map((ref) => ref.id), [s.decided, s.open]);
  const gone = dmMessageRecord.parse(await s.ours.ok(s.ours.call('ann', '/dm-messages/' + sent.id, undefined, 'DELETE'), 200));
  assert.deepEqual(gone.refs, []);
  assert.equal(await s.ours.count(sql`select count(*) as n from message_object_refs where tenant_id = ${s.ours.tenantId}
    and message_id = ${sent.id}`), 0, 'the trigger dropped the rows');
  // A channel message an admin removes loses its refs too (br_remove_message sets deleted_at).
  const channelSent = messageRecord.parse(await s.ours.ok(send(s.ours, 'bob', s.room.id, [{ type: 'work', id: s.work }]), 201));
  await sql`update messages set body = '', deleted_at = now(), deleted_by = 'admin' where tenant_id = ${s.ours.tenantId}
    and id = ${channelSent.id}`.execute(world.admin);
  assert.equal(await s.ours.count(sql`select count(*) as n from message_object_refs where tenant_id = ${s.ours.tenantId}
    and message_id = ${channelSent.id}`), 0);
});

void test('row security: refs of readable messages only, written only to a message of the writer and a readable object', async () => {
  const s = await setup();
  const annMessage = messageRecord.parse(await s.ours.ok(send(s.ours, 'ann', s.room.id, [{ type: 'doc', id: s.secret }]), 201));
  const bobMessage = messageRecord.parse(await s.ours.ok(send(s.ours, 'bob', s.room.id, []), 201));
  const as = (who: 'ann' | 'bob' | 'cat' | 'dan') => <T>(run: (tx: DbTransaction) => Promise<T>) =>
    withSession(world.db, s.ours.sessionOf(who), run);
  const insert = (message: string, type: string, id: string) => sql`insert into message_object_refs
    (tenant_id, scope, message_id, ord, object_type, object_id) values (${s.ours.tenantId}, 'channel', ${message}, 0, ${type}, ${id})`;
  // Bob, on his own message, to a document he cannot read: refused by ref_write.
  await assert.rejects(as('bob')((tx) => insert(bobMessage.id, 'doc', s.secret).execute(tx)), /row-level security/);
  await assert.rejects(as('bob')((tx) => insert(bobMessage.id, 'doc', s.annNotes).execute(tx)), /row-level security/);
  // On Ann's message: refused (not his own).
  await assert.rejects(as('bob')((tx) => insert(annMessage.id, 'work', s.work).execute(tx)), /row-level security/);
  // Nor can he take Ann's refs away.
  const removed = await as('bob')((tx) => sql`delete from message_object_refs where tenant_id = ${s.ours.tenantId}
    and message_id = ${annMessage.id}`.execute(tx));
  assert.equal(Number(removed.numAffectedRows), 0);
  // Control: his own message, a readable object.
  await as('bob')((tx) => insert(bobMessage.id, 'work', s.work).execute(tx));
  // Dan is not in the room: he reads no ref row of it. Ben, another company, none at all.
  assert.equal((await as('dan')((tx) => sql`select 1 from message_object_refs where tenant_id = ${s.ours.tenantId}`.execute(tx))).rows.length, 0);
  assert.equal((await withSession(world.db, s.theirs.sessionOf('ben'), (tx) => sql`select 1 from message_object_refs`.execute(tx))).rows.length, 0);
  assert.equal((await as('cat')((tx) => sql`select 1 from message_object_refs where tenant_id = ${s.ours.tenantId}`.execute(tx))).rows.length, 2);
  // The app cannot change a row, and cannot reach the definer-only helpers.
  await assert.rejects(as('ann')((tx) => sql`update message_object_refs set object_id = ${s.open}
    where tenant_id = ${s.ours.tenantId}`.execute(tx)), /permission denied/);
  for (const call of [sql`select br_kb_user_can_read(${s.ours.tenantId}, ${s.secret}, ${s.ours.ids.ann})`,
    sql`select * from br_ref_conversation_people('channel', ${s.room.id})`]) {
    await assert.rejects(as('bob')((tx) => call.execute(tx)), /permission denied/);
  }
});

void test('@ shares: checked first, only a personal document of the owner, a too-low tier skipped, audited', async () => {
  const s = await setup();
  const conversation = { scope: 'channel', id: s.room.id };
  // Bob and Cat cannot read these two; everyone reads the announcement. Bob's notes are left out: Ann cannot read them.
  const items = (JSON.parse(await checked(s.ours, 'ann', conversation, [s.annNotes, s.secret, s.open, s.bobNotes])) as
    { items: { doc_id: string }[] }).items;
  assert.deepEqual(items.sort((a, b) => a.doc_id.localeCompare(b.doc_id)), [
    { doc_id: s.annNotes, someone_cannot_read: true },
    { doc_id: s.secret, someone_cannot_read: true },
    { doc_id: s.open, someone_cannot_read: false },
  ].sort((a, b) => a.doc_id.localeCompare(b.doc_id)));
  // Only documents the caller cannot read: the same 404 as outside the conversation.
  assert.equal((await s.ours.call('ann', '/refs/share-check', { conversation, doc_ids: [s.bobNotes] })).status, 404);
  // Not in the conversation, or another company: 404.
  assert.equal((await s.ours.call('dan', '/refs/share-check', { conversation, doc_ids: [s.open] })).status, 404);
  assert.equal((await s.theirs.call('ben', '/refs/share-check', { conversation, doc_ids: [s.theirDoc] })).status, 404);

  // No share before the @ is sent: nothing to share from.
  assert.equal((await s.ours.call('ann', '/refs/share', { conversation, doc_id: s.annNotes })).status, 404);
  await s.ours.ok(send(s.ours, 'ann', s.room.id, [{ type: 'doc', id: s.annNotes }, { type: 'doc', id: s.secret }]), 201);
  // Ann may read secret, but it is not her personal document: 403, nothing written.
  assert.equal((await s.ours.call('ann', '/refs/share', { conversation, doc_id: s.secret })).status, 403);
  // Cat (guest) is below internal: skipped, never shared with.
  assert.equal(await sharedText(s.ours, 'ann', conversation, s.annNotes), '{"someone_cannot_read":true}');
  assert.deepEqual((await sql<{ subject_id: string; via: string; role: string }>`select subject_id, via, role from kb_doc_shares
    where tenant_id = ${s.ours.tenantId} and doc_id in (${s.annNotes}, ${s.secret})`.execute(world.admin)).rows,
  [{ subject_id: s.ours.ids.bob, via: 'mention', role: 'edit' }]);
  assert.equal((await page(s.ours, 'bob', s.room.id))[0]?.refs[0]?.visible, true);
  assert.equal((await s.ours.call('bob', '/kb/docs/' + s.annNotes)).status, 200, 'the permission service has it too');
  assert.equal((await s.ours.call('cat', '/kb/docs/' + s.annNotes)).status, 404);
  assert.deepEqual(await s.ours.auditRows('kb.doc_shared_by_mention'), [{ actor_id: s.ours.ids.ann, object_id: s.annNotes,
    metadata: { conversation_id: s.room.id, shared_count: 1, skipped_count: 1 } }]);

  // Bob sends an @ of the public announcement: he can read it but it is no one's personal document.
  await s.ours.ok(send(s.ours, 'bob', s.room.id, [{ type: 'doc', id: s.open }]), 201);
  assert.equal((await s.ours.call('bob', '/refs/share', { conversation, doc_id: s.open })).status, 403);
  // Bob's own personal document, @-ed in a DM with Ann, but then deleted: the @ is gone, so is the share.
  const dm = await s.ours.openDm('bob', 'ann');
  const dmSent = dmMessageRecord.parse(await s.ours.ok(s.ours.call('bob', '/dms/' + dm.id + '/messages',
    { body: 'FAKE', refs: [{ type: 'doc', id: s.bobNotes }] }), 201));
  await s.ours.ok(s.ours.call('bob', '/dm-messages/' + dmSent.id, undefined, 'DELETE'), 200);
  assert.equal((await s.ours.call('bob', '/refs/share', { conversation: { scope: 'dm', id: dm.id }, doc_id: s.bobNotes })).status, 404);
  // Ann cannot pass Bob's personal document on through someone else's @ (she never sees it).
  assert.equal((await s.ours.call('ann', '/refs/share', { conversation: { scope: 'dm', id: dm.id }, doc_id: s.bobNotes })).status, 404);
  // Another company's person: nothing.
  assert.equal((await s.theirs.call('ben', '/refs/share', { conversation, doc_id: s.annNotes })).status, 404);
  // The share answered by a DM works the same way (Ann's draft, Bob in the DM).
  await s.ours.ok(s.ours.call('ann', '/dms/' + dm.id + '/messages', { body: 'FAKE', refs: [{ type: 'doc', id: s.annDraft }] }), 201);
  assert.equal(await sharedText(s.ours, 'ann', { scope: 'dm', id: dm.id }, s.annDraft), '{"someone_cannot_read":false}');
  await s.ours.auditChain();
});

void test('@ shares: only company members of the conversation count; an agent or a departed person is never counted or shared with', async () => {
  const s = await setup();
  const conversation = { scope: 'channel', id: s.room.id };
  // A second room with Ann alone, where a departed person and an agent are the only others.
  const alone = await s.ours.channel('ann', 'private', []);
  const aloneConversation = { scope: 'channel', id: alone.id };
  const departed = 'usr_s5b204_departed_' + hex();
  await world.admin.insertInto('user').values({ id: departed, name: 'departed', email: departed + '@example.test', emailVerified: true }).execute();
  await sql`insert into member_tiers (tenant_id, user_id, tier) values (${s.ours.tenantId}, ${departed}, 'core')`.execute(world.admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values
    (${s.ours.tenantId}, ${s.room.id}, ${departed}, 'member'), (${s.ours.tenantId}, ${alone.id}, ${departed}, 'member')`.execute(world.admin);
  assert.equal(await checked(s.ours, 'ann', aloneConversation, [s.annNotes]), checkText(s.annNotes, false), 'the departed person does not count');
  // Then Ann's own Agent in both rooms too.
  const agent = (await sql<{ id: string }>`select id from agents where tenant_id = ${s.ours.tenantId} and owner_id = ${s.ours.ids.ann}
    and kind = 'staff'`.execute(world.admin)).rows[0]?.id;
  assert.ok(agent);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role) values
    (${s.ours.tenantId}, ${s.room.id}, ${agent}, 'member'), (${s.ours.tenantId}, ${alone.id}, ${agent}, 'member')`.execute(world.admin);
  assert.equal(await checked(s.ours, 'ann', aloneConversation, [s.annNotes]), checkText(s.annNotes, false), 'an agent does not count');
  // The room also has Bob and Cat, who are members now and cannot read it.
  assert.equal(await checked(s.ours, 'ann', conversation, [s.annNotes]), checkText(s.annNotes, true));
  await s.ours.ok(send(s.ours, 'ann', s.room.id, [{ type: 'doc', id: s.annNotes }]), 201);
  assert.equal(await sharedText(s.ours, 'ann', conversation, s.annNotes), '{"someone_cannot_read":true}');
  assert.deepEqual((await sql<{ subject_id: string }>`select subject_id from kb_doc_shares where tenant_id = ${s.ours.tenantId}
    and doc_id = ${s.annNotes}`.execute(world.admin)).rows, [{ subject_id: s.ours.ids.bob }]);
});

void test('the @ share answers yes or no: the same for one person who still cannot read it and for two', async () => {
  const s = await setup();
  await s.ours.setTier('dan', 'guest');
  // Cat alone is below internal in the room; Cat and Dan are in the wide one.
  const wide = await s.ours.channel('ann', 'private', ['bob', 'cat', 'dan']);
  await s.ours.ok(send(s.ours, 'ann', s.room.id, [{ type: 'doc', id: s.annNotes }]), 201);
  await s.ours.ok(send(s.ours, 'ann', wide.id, [{ type: 'doc', id: s.annDraft }]), 201);
  const one = await sharedText(s.ours, 'ann', { scope: 'channel', id: s.room.id }, s.annNotes);
  assert.equal(one, '{"someone_cannot_read":true}');
  assert.equal(await sharedText(s.ours, 'ann', { scope: 'channel', id: wide.id }, s.annDraft), one);
  // The audit keeps the counts.
  const counts = (await s.ours.auditRows('kb.doc_shared_by_mention')).map((row) => [row.object_id, row.metadata] as const);
  assert.deepEqual(Object.fromEntries(counts), {
    [s.annNotes]: { conversation_id: s.room.id, shared_count: 1, skipped_count: 1 },
    [s.annDraft]: { conversation_id: wide.id, shared_count: 1, skipped_count: 2 },
  });
});

/** Ann @-s her notes in the room and shares them by @: Bob (inner) gets a share made by @. */
async function sharedByMention(s: Awaited<ReturnType<typeof setup>>) {
  const conversation = { scope: 'channel', id: s.room.id };
  await s.ours.ok(send(s.ours, 'ann', s.room.id, [{ type: 'doc', id: s.annNotes }]), 201);
  assert.equal(await sharedText(s.ours, 'ann', conversation, s.annNotes), '{"someone_cannot_read":true}');
  assert.equal((await page(s.ours, 'bob', s.room.id))[0]?.refs[0]?.visible, !world.failing.has('syncKbDoc'));
}
const sharesOf = async (s: Awaited<ReturnType<typeof setup>>, docId: string) => (await sql<{ subject_id: string; via: string }>`
  select subject_id, via from kb_doc_shares where tenant_id = ${s.ours.tenantId} and doc_id = ${docId}
  order by subject_id`.execute(world.admin)).rows;

void test('revoke: the owner takes back a share made by @, and the person then sees visible false', async () => {
  const s = await setup();
  await sharedByMention(s);
  assert.equal((await s.ours.call('bob', '/kb/docs/' + s.annNotes)).status, 200);
  assert.deepEqual(refShareRevokeResult.parse(await s.ours.ok(revoke(s.ours, 'ann', s.annNotes, s.ours.ids.bob), 200)),
    { still_in_frontmatter: false });
  assert.deepEqual(await sharesOf(s, s.annNotes), []);
  assert.deepEqual((await page(s.ours, 'bob', s.room.id))[0]?.refs[0], { visible: false, type: 'doc', id: null });
  assert.equal((await s.ours.call('bob', '/kb/docs/' + s.annNotes)).status, 404, 'the permission service took it back too');
  assert.deepEqual(await s.ours.auditRows('kb.share_revoked'), [{ actor_id: s.ours.ids.ann, object_id: s.annNotes,
    metadata: { user_id: s.ours.ids.bob, removed_count: 1, removed_via: ['mention'] } }]);
  // Nothing left to take back: the same answer, nothing recorded.
  const again = await revoke(s.ours, 'ann', s.annNotes, s.ours.ids.bob);
  assert.equal(again.status, 200);
  assert.equal(again.text, '{"still_in_frontmatter":false}');
  assert.equal((await s.ours.auditRows('kb.share_revoked')).length, 1);
  // A share the frontmatter still names goes too, but the owner is told the next sync brings it back.
  await sql`update kb_docs set share = ${JSON.stringify(['user:' + s.ours.ids.dan + '@example.test'])}::jsonb
    where tenant_id = ${s.ours.tenantId} and id = ${s.annDraft}`.execute(world.admin);
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values (${s.ours.tenantId}, ${s.annDraft}, 'user',
    ${s.ours.ids.dan})`.execute(world.admin);
  assert.deepEqual(refShareRevokeResult.parse(await s.ours.ok(revoke(s.ours, 'ann', s.annDraft, s.ours.ids.dan), 200)),
    { still_in_frontmatter: true });
  assert.deepEqual(await sharesOf(s, s.annDraft), []);
  assert.deepEqual((await s.ours.auditRows('kb.share_revoked')).find((row) => row.object_id === s.annDraft)?.metadata,
    { user_id: s.ours.ids.dan, removed_count: 1, removed_via: ['sync'] });
  await s.ours.auditChain();
});

void test('revoke: one answer whether the person had a share, never had one, or was skipped by the @ share', async () => {
  const s = await setup();
  await sharedByMention(s);
  // Bob has a share; Dan was never in the conversation; Cat was in it and got none.
  const answers: { status: number; text: string }[] = [];
  for (const who of ['bob', 'dan', 'cat'] as const) {
    const { status, text } = await revoke(s.ours, 'ann', s.annNotes, s.ours.ids[who]);
    answers.push({ status, text });
  }
  assert.deepEqual(answers, Array.from({ length: 3 }, () => ({ status: 200, text: '{"still_in_frontmatter":false}' })));
  // Only the share that was there is recorded.
  assert.deepEqual((await s.ours.auditRows('kb.share_revoked')).map((row) => row.metadata),
    [{ user_id: s.ours.ids.bob, removed_count: 1, removed_via: ['mention'] }]);
  await s.ours.auditChain();
});

void test('the share check and the @ share have a rate limit of their own: 20 a minute together, search stays open', async () => {
  const s = await setup();
  const conversation = { scope: 'channel', id: s.room.id };
  for (let at = 0; at < 20; at++) await checked(s.ours, 'ann', conversation, [s.open]);
  assert.equal((await s.ours.call('ann', '/refs/share-check', { conversation, doc_ids: [s.open] })).status, 429);
  assert.equal((await s.ours.call('ann', '/refs/share', { conversation, doc_id: s.annNotes })).status, 429);
  assert.equal((await s.ours.call('ann', '/refs/search?q=FAKE')).status, 200);
  // Another person's requests are counted apart.
  assert.equal(await checked(s.ours, 'bob', conversation, [s.open]), checkText(s.open, false));
});

/** The document's row in the permission-service queue (authz_sync): pending while version is past synced_version. */
const queued = async (s: Awaited<ReturnType<typeof setup>>, docId: string) => {
  const row = (await sql<{ version: string; synced_version: string }>`select version, synced_version from authz_sync
    where tenant_id = ${s.ours.tenantId} and object_type = 'kb_doc' and object_id = ${docId}`.execute(world.admin)).rows[0];
  assert.ok(row, 'no queue row for ' + docId);
  return BigInt(row.version) > BigInt(row.synced_version);
};
/**
 * Runs a share change while the permission service refuses document writes: the change must have queued the document
 * in its own transaction (markPending), so the failed push stays pending and the retry carries it later. A push that
 * happens to succeed hides a missing mark, which is why the service is made to fail here.
 */
async function queuedThroughFailure(s: Awaited<ReturnType<typeof setup>>, docId: string, change: () => Promise<void>) {
  assert.equal(await queued(s, docId), false, 'confirmed before the change');
  world.failing.add('syncKbDoc');
  try {
    await change();
    assert.equal(await queued(s, docId), true, 'the change queued the document for the permission service');
  } finally {
    world.failing.delete('syncKbDoc');
  }
  // The service answers again: the retry confirms it.
  await settled(world.admin, s.ours.tenantId);
  assert.equal(await queued(s, docId), false);
}

void test('@ share queues the document for the permission service: a failed push stays pending and is retried', async () => {
  const s = await setup();
  await queuedThroughFailure(s, s.annNotes, () => sharedByMention(s));
  assert.deepEqual(await sharesOf(s, s.annNotes), [{ subject_id: s.ours.ids.bob, via: 'mention' }]);
});

void test('revoke queues the document for the permission service: a failed push stays pending and is retried', async () => {
  const s = await setup();
  await sharedByMention(s);
  await queuedThroughFailure(s, s.annNotes, async () => {
    assert.deepEqual(refShareRevokeResult.parse(await s.ours.ok(revoke(s.ours, 'ann', s.annNotes, s.ours.ids.bob), 200)),
      { still_in_frontmatter: false });
  });
  assert.deepEqual(await sharesOf(s, s.annNotes), []);
});

void test('revoke: anyone but the owner gets the same 404, and the share stays', async () => {
  const s = await setup();
  await sharedByMention(s);
  const answers = new Set<string>();
  for (const [who, doc] of [['bob', s.annNotes], ['cat', s.annNotes], ['dan', s.annNotes], ['ann', s.open], ['ann', s.secret],
    ['bob', s.bobNotes + 'x'], ['ann', 'kbd_' + hex()], ['ann', 'not-a-doc']] as const) {
    const answer = await revoke(s.ours, who, doc, s.ours.ids.bob);
    assert.equal(answer.status, 404, who + ' ' + doc + ' ' + answer.text);
    answers.add(answer.text);
  }
  assert.equal(answers.size, 1, 'one answer for every reason: ' + [...answers].join(' | '));
  // Bob cannot take his own share of Ann's notes away either, nor anyone else's: only the owner decides.
  assert.equal((await revoke(s.ours, 'bob', s.annNotes, s.ours.ids.bob)).status, 404);
  assert.deepEqual(await sharesOf(s, s.annNotes), [{ subject_id: s.ours.ids.bob, via: 'mention' }]);
  assert.deepEqual(await s.ours.auditRows('kb.share_revoked'), []);
});

void test('revoke: another company gets 404 for our document and our person', async () => {
  const s = await setup();
  await sharedByMention(s);
  const theirs = await revoke(s.theirs, 'ben', s.annNotes, s.ours.ids.bob);
  assert.equal(theirs.status, 404, theirs.text);
  // Their own document id with our person: nothing of ours is touched, and their own document is no personal one.
  assert.equal((await revoke(s.theirs, 'ben', s.theirDoc, s.ours.ids.bob)).status, 404);
  assert.deepEqual(await sharesOf(s, s.annNotes), [{ subject_id: s.ours.ids.bob, via: 'mention' }]);
});

void test('revoke row security: the app role calling br_kb_share_revoke as anyone but the owner gets 42501', async () => {
  const s = await setup();
  await sharedByMention(s);
  const call = (session: ReturnType<typeof s.ours.sessionOf>, doc: string) => withSession(world.db, session,
    (tx) => sql`select * from br_kb_share_revoke(${doc}, ${s.ours.ids.bob})`.execute(tx));
  const refused: string[] = [];
  for (const [session, doc] of [[s.ours.sessionOf('bob'), s.annNotes], [s.ours.sessionOf('cat'), s.annNotes],
    [s.ours.sessionOf('ann'), s.open], [s.theirs.sessionOf('ben'), s.annNotes], [s.ours.sessionOf('ann'), 'kbd_' + hex()]] as const) {
    await call(session, doc).then(() => { refused.push('allowed ' + session.userId + ' ' + doc); },
      (error: unknown) => { if ((error as { code?: string }).code !== '42501') refused.push('not 42501 ' + String(error)); });
  }
  assert.deepEqual(refused, []);
  // Signed in to no one: refused too.
  await assert.rejects(world.db.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${s.ours.tenantId}, true)`.execute(tx);
    return sql`select * from br_kb_share_revoke(${s.annNotes}, ${s.ours.ids.bob})`.execute(tx);
  }), (error: { code?: string }) => error.code === '42501');
  assert.deepEqual(await sharesOf(s, s.annNotes), [{ subject_id: s.ours.ids.bob, via: 'mention' }]);
  // Control: the owner, the same call.
  assert.equal((await call(s.ours.sessionOf('ann'), s.annNotes)).rows.length, 1);
  assert.deepEqual(await sharesOf(s, s.annNotes), []);
});

void test('the picker lists only what the author can read', async () => {
  const s = await setup();
  const search = async <W extends string>(company: Company<W>, who: W, q: string, type?: string) => refSearchResult.parse(await company.ok(
    company.call(who, '/refs/search?q=' + encodeURIComponent(q) + (type ? '&type=' + type : '')), 200)).items;
  const ann = await search(s.ours, 'ann', '假資料');
  for (const id of [s.work, s.decided, s.annNotes, s.secret, s.open]) assert.ok(ann.some((hit) => hit.id === id), id);
  assert.ok(!ann.some((hit) => hit.id === s.bobNotes || hit.id === s.theirDoc || hit.id === s.theirWork));
  const bob = await search(s.ours, 'bob', '假資料');
  assert.ok(bob.some((hit) => hit.id === s.open) && bob.some((hit) => hit.id === s.bobNotes));
  assert.ok(!bob.some((hit) => hit.id === s.secret || hit.id === s.annNotes));
  assert.deepEqual((await search(s.ours, 'ann', '假資料', 'decision')).map((hit) => hit.type), ['decision']);
  assert.ok(!(await search(s.theirs, 'ben', '假資料')).some((hit) => [s.work, s.decided, s.open].includes(hit.id)));
  assert.equal((await s.ours.call('ann', '/refs/search?q=')).status, 400);
});

void test('br_kb_user_can_read gives the same answer as br_kb_can_read for each person and document', async () => {
  const s = await setup();
  // Shares of each kind, so every branch of the rule is asked.
  const group = 'grp_' + hex();
  await sql`insert into groups (id, tenant_id, name, created_by) values (${group}, ${s.ours.tenantId}, ${'S5b2-04 ' + group}, ${s.ours.ids.ann})`
    .execute(world.admin);
  await sql`insert into group_members (tenant_id, group_id, user_id) values (${s.ours.tenantId}, ${group}, ${s.ours.ids.dan})`.execute(world.admin);
  await sql`insert into kb_doc_shares (tenant_id, doc_id, subject, subject_id) values
    (${s.ours.tenantId}, ${s.annNotes}, 'group', ${group}), (${s.ours.tenantId}, ${s.annDraft}, 'channel', ${s.room.id}),
    (${s.ours.tenantId}, ${s.secret}, 'user', ${s.ours.ids.bob})`.execute(world.admin);
  const unit = 'ou_' + hex();
  await sql`insert into org_units (id, tenant_id, kind, name, created_by)
    values (${unit}, ${s.ours.tenantId}, 'project', ${'S5b2-04 ' + unit}, ${s.ours.ids.ann})`.execute(world.admin);
  await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
    values (${s.ours.tenantId}, ${unit}, 'user', ${s.ours.ids.dan}, 'member', ${s.ours.ids.ann})`.execute(world.admin);
  const unitSpace = 'ksp_' + hex();
  const unitDoc = 'kbd_' + hex();
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, unit_id, awaiting_setup)
    select ${unitSpace}, tenant_id, source_id, '專案', 'unit', ${unit}, true
    from kb_docs where tenant_id = ${s.ours.tenantId} and id = ${s.open}`.execute(world.admin);
  await openSpaces(world.admin, s.ours.tenantId, [unitSpace]);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    select ${unitDoc}, tenant_id, source_id, ${unitSpace}, ${'p/' + unitDoc + '.md'}, '專案文件 假資料', '假資料', 'internal', 'internal', commit
      from kb_docs where tenant_id = ${s.ours.tenantId} and id = ${s.open}`.execute(world.admin);
  const docs = [s.annNotes, s.annDraft, s.bobNotes, s.open, s.secret, s.theirDoc, unitDoc];
  const people = ['ann', 'bob', 'cat', 'dan'] as const;
  const differ: string[] = [];
  let readable = 0;
  for (const who of people) {
    const userId = s.ours.ids[who];
    for (const doc of docs) {
      const own = (await withSession(world.db, s.ours.sessionOf(who), (tx) => sql<{ ok: boolean }>`select br_kb_can_read(${s.ours.tenantId},
        ${doc}) as ok`.execute(tx))).rows[0]?.ok;
      // Asked by someone else in the company (the owner's role, as the definers run it).
      const other = (await world.admin.transaction().execute(async (tx) => {
        await sql`select set_config('app.tenant_id', ${s.ours.tenantId}, true), set_config('app.user_id', ${s.ours.ids.ann}, true)`.execute(tx);
        return sql<{ ok: boolean }>`select br_kb_user_can_read(${s.ours.tenantId}, ${doc}, ${userId}) as ok`.execute(tx);
      })).rows[0]?.ok;
      if (own !== other) differ.push(who + ' ' + doc + ' ' + String(own) + '/' + String(other));
      if (own) readable += 1;
      if (doc === unitDoc) assert.equal(own, who === 'dan', who + ' and the project document');
    }
  }
  assert.deepEqual(differ, []);
  // Both answers were asked about: some true, some false.
  assert.ok(readable > 3 && readable < people.length * docs.length, String(readable));
});

void test('(098): a trashed or a pending document is not found by @, shown as hidden and never shared', async () => {
  const s = await setup();
  const { tenantId, ids } = s.ours;
  const conversation = { scope: 'channel', id: s.room.id };
  // An editable source: Ann manages her document, so kb_read still shows it to her in the trash. A GitHub-canonical one
  // is hidden by that policy already, and the two checks under test (refs.ts, br_ref_object_readable) were never reached.
  await sql`update kb_sources set canonical = 'postgres', imported_at = now(), imported_commit = ${'a'.repeat(40)}
    where tenant_id = ${tenantId}`.execute(world.admin);
  const trash = (on: boolean) => sql`update kb_docs set trashed_at = case when ${on} then now() end, trashed_by = case when ${on} then ${ids.ann} end
    where tenant_id = ${tenantId} and id = ${s.annNotes}`.execute(world.admin);
  // The world's retry confirms a pending document within 250 ms: a failing document push holds it back while the
  // pending state is checked, so a slow run does not see it confirmed half way.
  const pending = async (on: boolean) => {
    if (on) world.failing.add('syncKbDoc');
    await sql`update authz_sync set synced_version = version - ${on ? 1 : 0}
      where tenant_id = ${tenantId} and object_type = 'kb_doc' and object_id = ${s.annNotes}`.execute(world.admin);
    if (!on) world.failing.delete('syncKbDoc');
  };
  /** br_kb_user_can_read for each person, as the definers ask it. */
  const readers = () => world.admin.transaction().execute(async (tx) => {
    await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${ids.ann}, true)`.execute(tx);
    const people = ['ann', 'bob', 'cat', 'dan'] as const;
    const rows = await Promise.all(people.map(async (who) => ({ who, ok: (await sql<{ ok: boolean }>`select
      br_kb_user_can_read(${tenantId}, ${s.annNotes}, ${ids[who]}) as ok`.execute(tx)).rows[0]?.ok })));
    return rows.filter((row) => row.ok).map((row) => row.who);
  });
  const ref = [{ type: 'doc', id: s.annNotes }];
  await s.ours.ok(send(s.ours, 'ann', s.room.id, ref), 201);
  assert.deepEqual(await readers(), ['ann']);
  const refOf = async () => (await page(s.ours, 'ann', s.room.id))[0]?.refs[0];
  assert.equal((await refOf()).visible, true);
  try {
    for (const [state, set] of [['trashed', trash], ['pending', pending]] as const) {
      await set(true);
      assert.deepEqual(await readers(), [], state);
      assert.deepEqual(await refOf(), { visible: false, type: 'doc', id: null }, state);
      assert.equal((await send(s.ours, 'ann', s.room.id, ref)).status, 404, state);
      assert.equal((await s.ours.call('ann', '/refs/share-check', { conversation, doc_ids: [s.annNotes] })).status, 404, state);
      assert.equal((await s.ours.call('ann', '/refs/share', { conversation, doc_id: s.annNotes })).status, 404, state);
      assert.deepEqual(await sharesOf(s, s.annNotes), [], state);
      // The database refuses the ref too, not only the API's check.
      const readable = (await withSession(world.db, s.ours.sessionOf('ann'), (tx) => sql<{ ok: boolean }>`select
        br_ref_object_readable(${tenantId}, 'doc', ${s.annNotes}) as ok`.execute(tx))).rows[0]?.ok;
      assert.equal(readable, false, state);
      await set(false);
    }
  } finally {
    // A failed check above leaves no fault on for the tests after it.
    world.failing.delete('syncKbDoc');
  }
  // Back from the trash and confirmed: the same @ shows and shares again.
  assert.equal((await refOf()).visible, true);
  await sharedByMention(s);
});

void test('an @ of a work item above the level of the reader is hidden, not found and not listed, like GET /work-items', async () => {
  const tiers: Record<'ann' | 'ivy' | 'eve' | 'gus', Tier> = { ann: 'core', ivy: 'inner', eve: 'outer', gus: 'guest' };
  const reach = { ann: 4, ivy: 3, eve: 2, gus: 1 };
  const f = await world.tenant(tiers);
  const room = await f.channel('ann', 'private', ['ivy', 'eve', 'gus']);
  const levels = ['public', 'internal', 'confidential', 'secret'] as const;
  /** One work item per level, owned and created by `owner`, all in one message of Ann's (core: she reads every level). */
  const posted = async (owner: keyof typeof tiers) => {
    const title = 'S5b2-04 等級 ' + owner + ' ';
    const items: string[] = [];
    for (const level of levels) items.push(await workItem(f.tenantId, f.ids[owner], title + level, level));
    const refs = items.map((id) => ({ type: 'work', id }));
    const sent = messageRecord.parse(await f.ok(send(f, 'ann', room.id, refs), 201));
    assert.deepEqual(sent.refs.map((ref) => ref.id), items);
    return { title, items, refs, sent };
  };
  const anns = await posted('ann');
  for (const who of ['ivy', 'eve', 'gus'] as const) {
    const dm = await f.openDm('ann', who);
    // Ann's items: row security hides those above the reader's level too (107). The reader's own items: row security shows
    // them at any level (107, 本人), so there only the level checks of the @ hide them, as GET /work-items/:id does.
    for (const { title, items, refs, sent } of [anns, await posted(who)]) {
      const set = who + ' ' + title;
      const own = items !== anns.items;
      const rows = await withSession(world.db, f.sessionOf(who), (tx) => sql<{ id: string }>`select id from work_items
        where tenant_id = ${f.tenantId} and id = any(${items}::text[])`.execute(tx));
      assert.equal(rows.rows.length, own ? levels.length : reach[who], set + 'row security');
      const seen = items.map((id, at) => at < reach[who] ? id : null);
      const inDm = dmMessageRecord.parse(await f.ok(f.call('ann', '/dms/' + dm.id + '/messages', { body: 'FAKE', refs }), 201));
      // Reading: the API's own answer for the item, the channel, the DM and the picker agree.
      const channelPage = await f.call(who, '/channels/' + room.id + '/messages');
      const dmRead = await f.call(who, '/dms/' + dm.id + '/messages');
      const picker = await f.call(who, '/refs/search?type=work&q=' + encodeURIComponent(title.trim()));
      assert.deepEqual(messagePage.parse(channelPage.json).items.find((message) => message.id === sent.id)?.refs.map((ref) => ref.id), seen, set);
      assert.deepEqual(dmMessagePage.parse(dmRead.json).items.find((message) => message.id === inDm.id)?.refs.map((ref) => ref.id), seen, set);
      assert.deepEqual(refSearchResult.parse(picker.json).items.map((hit) => hit.id).sort(), items.slice(0, reach[who]).sort(), set);
      // Writing: send and edit, channel and DM, and ref_write on its own.
      const mine = messageRecord.parse(await f.ok(send(f, who, room.id, []), 201));
      const myDm = dmMessageRecord.parse(await f.ok(f.call(who, '/dms/' + dm.id + '/messages', { body: 'FAKE' }), 201));
      for (const [at, id] of items.entries()) {
        const may = at < reach[who];
        const where = set + levels[at];
        assert.equal((await f.call(who, '/work-items/' + id)).status, may ? 200 : 404, where);
        for (const response of [channelPage, dmRead, picker]) {
          assert.equal(response.text.includes(id), may, where);
          assert.equal(response.text.includes(title + levels[at]), may, where);
        }
        const one = [{ type: 'work', id }];
        assert.equal((await send(f, who, room.id, one)).status, may ? 201 : 404, where + ' send');
        assert.equal((await f.call(who, '/dms/' + dm.id + '/messages', { body: 'FAKE', refs: one })).status, may ? 201 : 404, where + ' dm');
        assert.equal((await f.call(who, '/messages/' + mine.id, { body: 'FAKE 2', refs: one }, 'PATCH')).status, may ? 200 : 404, where + ' edit');
        assert.equal((await f.call(who, '/dm-messages/' + myDm.id, { body: 'FAKE 2', refs: one }, 'PATCH')).status, may ? 200 : 404,
          where + ' dm edit');
        const insert = withSession(world.db, f.sessionOf(who), (tx) => sql`insert into message_object_refs
          (tenant_id, scope, message_id, ord, object_type, object_id) values (${f.tenantId}, 'channel', ${mine.id}, 9, 'work', ${id})`.execute(tx));
        // Allowed: the row goes in, or (the edit above already wrote this ref) only the primary key refuses it.
        if (may) await insert.catch((error: unknown) => { assert.match(String(error), /duplicate key/, where); });
        else await assert.rejects(insert, /row-level security/, where);
      }
    }
  }
});

void test('group DM: share-check and @ share read the people of the group (all three), a fourth person gets 404', async () => {
  const s = await setup();
  // Ann opens a group with Bob and Dan; Cat (a member of the company, not of the group) is the fourth person.
  const group = (await s.ours.ok(s.ours.call('ann', '/dms', { user_ids: [s.ours.ids.bob, s.ours.ids.dan] }), 201)) as { id: string };
  const conversation = { scope: 'dm', id: group.id };
  // Each of the three is in it: a document they can all read comes back with a no.
  for (const who of ['ann', 'bob', 'dan'] as const) {
    assert.equal(await checked(s.ours, who, conversation, [s.open]), checkText(s.open, false), who);
  }
  // Ann's personal document: the other two cannot read it (096 read user_a/user_b, empty for a group: 404 here).
  const others = [s.ours.ids.bob, s.ours.ids.dan].sort();
  const two = await checked(s.ours, 'ann', conversation, [s.annDraft]);
  assert.equal(two, checkText(s.annDraft, true));
  assert.equal((await s.ours.call('cat', '/refs/share-check', { conversation, doc_ids: [s.open] })).status, 404);
  assert.equal((await s.theirs.call('ben', '/refs/share-check', { conversation, doc_ids: [s.theirDoc] })).status, 404);
  // The @ share in the group reaches both others; Cat cannot share through it.
  await s.ours.ok(s.ours.call('ann', '/dms/' + group.id + '/messages', { body: 'FAKE', refs: [{ type: 'doc', id: s.annDraft }] }), 201);
  assert.equal((await s.ours.call('cat', '/refs/share', { conversation, doc_id: s.annDraft })).status, 404);
  assert.equal(await sharedText(s.ours, 'ann', conversation, s.annDraft), '{"someone_cannot_read":false}');
  const shared = (await sql<{ user_id: string }>`select subject_id as user_id from kb_doc_shares where tenant_id = ${s.ours.tenantId}
    and doc_id = ${s.annDraft} and subject = 'user' order by subject_id`.execute(world.admin)).rows.map((row) => row.user_id);
  assert.deepEqual(shared, others);
  // Both can read it now; with Dan's share taken back one of the two cannot, and the answer is the same as for two.
  assert.equal(await checked(s.ours, 'ann', conversation, [s.annDraft]), checkText(s.annDraft, false));
  assert.equal((await revoke(s.ours, 'ann', s.annDraft, s.ours.ids.dan)).status, 200);
  assert.equal(await checked(s.ours, 'ann', conversation, [s.annDraft]), two, 'one person or two: one answer');
  await s.ours.auditChain();
});

void test('br_kb_share_check: only the app role may run it, and it returns the document and one yes or no', async () => {
  const s = await setup();
  const rights = (await sql<{ app: boolean; everyone: boolean }>`select has_function_privilege('brain_ripple_app', p.oid, 'execute') as app,
    exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as everyone
    from pg_proc p where p.proname = 'br_kb_share_check'`.execute(world.admin)).rows;
  assert.deepEqual(rights, [{ app: true, everyone: false }], 'one function of this name');
  const asked = (who: 'ann' | 'dan', docs: string[]) => withSession(world.db, s.ours.sessionOf(who), async (tx) =>
    (await sql`select * from br_kb_share_check('channel', ${s.room.id}, ${docs}::text[])`.execute(tx)).rows);
  assert.deepEqual(await asked('ann', [s.annNotes]), [{ doc_id: s.annNotes, someone_cannot_read: true }]);
  // Dan reads the announcement but is not in the room; Ann is in the room but cannot read Bob's notes.
  assert.deepEqual(await asked('dan', [s.open]), []);
  assert.deepEqual(await asked('ann', [s.bobNotes]), []);
  // No document, or more than 10: no rows.
  assert.deepEqual(await asked('ann', []), []);
  assert.deepEqual(await asked('ann', [s.annNotes, ...Array.from({ length: 10 }, () => 'kbd_' + hex())]), []);
});
