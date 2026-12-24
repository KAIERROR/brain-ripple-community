import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { admin, bot, request, sync, user, world } from './limited-knowledge-world.ts';
import type { World } from './limited-knowledge-world.ts';

/**
 * What a run writes on a dispatch card after it read a document that only some people may read: such words stay with the
 * asker and the Agents that are theirs alone. Each refusal has a twin that goes through, with the same people.
 */
const denied = ['denied', 'local_only'];
const allowed = ['allowed', undefined];
/** A running task of the Agent that has read `boss`'s own document. */
const limitedTask = async (f: World, agentId: string, own: string, workItem?: string) => {
  const id = await f.task(agentId, 'boss', { workItem });
  await f.open(id, own);
  assert.equal(await f.marked(id), true);
  return id;
};
const ok = (answer: { status: number; text: string }, status = 200) => { assert.equal(answer.status, status, answer.text); };

void test('a run that read a limited document dispatches only to the asker and the Agents that are theirs alone', async () => {
  const f = await world(['boss', 'mate']);
  const [mine, helper, team] = [await f.agent('boss'), await f.agent('boss'), await f.agent('boss', 'team')];
  const own = await f.doc('own');
  const run = await f.task(mine);
  // Before it reads: a colleague may be sent work, and would not have been able to read the document.
  const before = await f.dispatch(run, user(f.ids.mate));
  assert.deepEqual([await f.readers(before), await f.without(before, own)], [['boss', 'mate'], ['mate']]);
  await f.open(run, own);
  assert.deepEqual(await f.said('boss', run, request(user(f.ids.mate))), denied);
  assert.deepEqual(await f.said('boss', run, request(bot(team))), denied, 'others may use a team Agent');
  for (const to of [user(f.ids.boss), bot(helper)]) {
    const card = await f.dispatch(run, to);
    assert.deepEqual([await f.readers(card), await f.without(card, own)], [['boss'], []]);
  }
});

void test('a team Agent that read a limited document dispatches to nobody', async () => {
  const f = await world(['boss']);
  const team = await f.agent('boss', 'team');
  const run = await f.task(team);
  await f.dispatch(run, user(f.ids.boss));
  await f.open(run, await f.doc('own'));
  assert.deepEqual(await f.said('boss', run, request(user(f.ids.boss))), denied);
});

void test('documents open to the whole company leave dispatching as it was', async () => {
  const f = await world(['boss', 'mate']);
  const doc = await f.doc('open');
  const run = await f.task(await f.agent('boss'));
  await f.open(run, doc);
  assert.equal(await f.marked(run), false);
  const card = await f.dispatch(run, user(f.ids.mate));
  assert.deepEqual([await f.readers(card), await f.without(card, doc)], [['boss', 'mate'], []]);
  assert.deepEqual([await f.titleOf(card), (await f.card(card)).reason, await f.marks(card)],
    ['整理名單', '請幫忙整理', [['created', false]]]);
});

void test('the work item of a limited card has a fixed title, and the card keeps the Agent\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const helper = await f.agent('boss');
  const run = await limitedTask(f, await f.agent('boss'), await f.doc('own'));
  const card = await f.dispatch(run, bot(helper), { title: '只有我知道的事' });
  assert.equal(await f.titleOf(card), '派工內容');
  assert.equal((await f.card(card)).reason, '只有我知道的事\n請幫忙整理');
  const seen = async (id: string) => {
    const { work_item_id: workItem } = await f.card(id);
    return f.as('mate', async (tx) => (await sql<{ title: string }>`select title from work_items where id = ${workItem}`.execute(tx)).rows);
  };
  assert.deepEqual(await seen(card), [{ title: '派工內容' }], 'a colleague lists the work item');
  const plain = await f.dispatch(await f.task(await f.agent('boss')), bot(helper), { title: '大家都知道的事' });
  assert.deepEqual(await seen(plain), [{ title: '大家都知道的事' }]);
});

void test('a card records at its creation that a limited run wrote it', async () => {
  const f = await world(['boss']);
  const run = await f.task(await f.agent('boss'));
  const plain = await f.dispatch(run, user(f.ids.boss));
  await f.open(run, await f.doc('own'));
  const card = await f.dispatch(run, user(f.ids.boss));
  assert.deepEqual([await f.marks(plain), await f.marks(card)], [[['created', false]], [['created', true]]]);
});

void test('a card that waits for its confirmation has the same readers and the same record', async () => {
  const f = await world(['boss', 'mate']);
  const run = await f.task(await f.agent('boss'));
  // Three automatic cards an hour; the next ones wait.
  for (const to of [await f.agent('boss'), await f.agent('boss'), await f.agent('boss')]) await f.dispatch(run, bot(to));
  // Dated a day later; they still count toward the hour's cap.
  await sql`update dispatch_cards set created_at = created_at + interval '1 day' where tenant_id = ${f.tenantId}`.execute(admin);
  const waits = async (to: string) => {
    const result = await f.send('boss', run, request(user(to)));
    assert.equal(result.outcome, 'needs_confirm', result.reason);
    return f.marks(result.card_id ?? '');
  };
  assert.deepEqual(await waits(f.ids.mate), [['needs_confirm', false]]);
  await f.open(run, await f.doc('own'));
  assert.deepEqual(await f.said('boss', run, request(user(f.ids.mate))), denied, 'a reader once it is confirmed');
  assert.deepEqual(await waits(f.ids.boss), [['needs_confirm', true]]);
});

void test('a limited run returns a card only among the asker\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const [helper, own] = [await f.agent('boss'), await f.doc('own')];
  const back = { return_code: 'other', reason: '文件裡沒有寫' };
  const shared = await f.heldBefore(bot(helper));
  const run = await limitedTask(f, helper, own);
  assert.deepEqual(await f.without(shared, own), ['mate'], 'a colleague held it before');
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', shared, back)), denied);
  assert.deepEqual(await f.said('boss', await f.task(helper), await f.on('dispatch_return', shared, back)), allowed, 'a run that read nothing');
  const alone = await f.place(user(f.ids.boss), bot(helper));
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', alone, back)), allowed);
  assert.deepEqual([await f.marks(alone), await f.without(alone, own)], [[['returned', true]], []]);
});

void test('a limited run submits its result only among the asker\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const [helper, own] = [await f.agent('boss'), await f.doc('own')];
  const run = await limitedTask(f, helper, own);
  const shared = await f.heldBefore(bot(helper));
  const alone = await f.place(user(f.ids.boss), bot(helper));
  for (const card of [shared, alone]) assert.deepEqual(await f.said('boss', run, await f.on('dispatch_accept', card)), allowed, 'no words');
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_submit', shared, { summary: '文件的摘要' })), denied);
  assert.deepEqual(await f.said('boss', await f.task(helper), await f.on('dispatch_submit', shared, { summary: '公開資料的摘要' })), allowed);
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_submit', alone, { summary: '文件的摘要' })), allowed);
  assert.deepEqual([(await f.marks(alone)).at(-1), (await f.marks(shared)).at(-1)], [['submitted', true], ['submitted', false]]);
  assert.deepEqual(await f.without(alone, own), []);
});

void test('a limited run writes the reason of a transfer request only among the asker\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const [helper, next, own] = [await f.agent('boss'), await f.agent('boss'), await f.doc('own')];
  const run = await limitedTask(f, helper, own);
  const shared = await f.heldBefore(bot(helper));
  const pass = { to: bot(next), reason: '文件裡說要找它' };
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_transfer', shared, pass)), denied, 'a colleague held it before');
  const alone = await f.place(user(f.ids.boss), bot(helper));
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_transfer', alone, pass)), allowed);
  assert.deepEqual([await f.marks(alone), await f.without(alone, own)], [[['transfer_requested', true]], []]);
});

void test('a limited run asks to transfer a card only to the asker\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const [mine, helper, own] = [await f.agent('boss'), await f.agent('boss'), await f.doc('own')];
  const ask = async (run: string, card: string) =>
    f.said('boss', run, await f.on('dispatch_transfer', card, { to: user(f.ids.mate), reason: '同事比較熟' }));
  const card = await f.place(bot(mine), bot(helper));
  assert.deepEqual(await ask(await limitedTask(f, helper, own), card), denied);
  assert.deepEqual(await ask(await f.task(helper), card), allowed, 'a run that read nothing');
  // The words are on the card already, and a person asks.
  const written = await f.place(bot(mine), user(f.ids.boss));
  await f.markCard(written, bot(mine));
  const asked = await f.step('boss', written, 'transfer-requests', { to: user(f.ids.mate), reason: '請同事做' });
  assert.deepEqual([asked.status, asked.code], [422, 'CARD_WORDS_LIMITED']);
  ok(await f.step('boss', written, 'transfer-requests', { to: bot(helper), reason: '交給我的助手' }), 201);
});

void test('a limited run writes why work must be done again only among the asker\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const [mine, helper, own] = [await f.agent('boss'), await f.agent('boss'), await f.doc('own')];
  const run = await limitedTask(f, mine, own);
  const redo = { decision: 'redo', note: '和文件寫的不一樣' };
  const shared = await f.place(bot(mine), user(f.ids.mate));
  ok(await f.step('mate', shared, 'accept'));
  ok(await f.step('mate', shared, 'submit', { summary: '做好了' }));
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_review', shared, redo)), denied);
  assert.deepEqual(await f.said('boss', await f.task(mine), await f.on('dispatch_review', shared, redo)), allowed, 'a run that read nothing');
  const alone = await f.place(bot(mine), bot(helper));
  const work = await f.task(helper);
  assert.deepEqual(await f.said('boss', work, await f.on('dispatch_accept', alone)), allowed);
  assert.deepEqual(await f.said('boss', work, await f.on('dispatch_submit', alone, { summary: '做好了' })), allowed);
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_review', alone, redo)), allowed);
  assert.deepEqual([(await f.marks(shared)).at(-1), (await f.marks(alone)).at(-1)], [['redo', false], ['redo', true]]);
});

const redoNote = '和文件寫的不一樣，請照文件改';
/**
 * A card from one of `boss`'s Agents to another, handed in while its own task still runs, then sent back by the run
 * `review` gives (of the Agent that dispatched). Only `boss` and their own Agents read the card. The card's task.
 */
const sentBack = async (f: World, review: (mine: string) => Promise<string>) => {
  const [mine, helper] = [await f.agent('boss'), await f.agent('boss')];
  const card = await f.dispatch(await f.task(mine), bot(helper));
  const work = await f.start(card);
  assert.deepEqual(await f.said('boss', work, await f.on('dispatch_accept', card)), allowed);
  assert.deepEqual(await f.said('boss', work, await f.on('dispatch_submit', card, { summary: '做好了' })), allowed);
  assert.deepEqual(await f.said('boss', await review(mine), await f.on('dispatch_review', card, { decision: 'redo', note: redoNote })),
    allowed);
  const row = await f.taskRow(work);
  assert.deepEqual([row.status, row.limited_touched, row.local_touched], ['running', false, false], 'the card\'s task read nothing');
  return work;
};
/**
 * The run given the card's words next: one the card's task hands work to, or the card's task itself, claimed again once
 * it waited for its quota. Unmarked until it is claimed.
 */
const nextRun = async (f: World, work: string, how: 'handed' | 'again') => {
  let id = work;
  if (how === 'handed') {
    const handed = await f.send('boss', work, { type: 'handoff_request', to_agent_id: await f.agent('boss'), title: '幫忙',
      instructions: '接手', action_level: 'A0' });
    assert.equal(handed.outcome, 'allowed', handed.error_kind);
    assert.ok(handed.task_id);
    id = handed.task_id;
  } else {
    const parked = await f.bridgeCall('boss', '/tasks/' + work + '/complete', { status: 'waiting_quota',
      retry_at: new Date(Date.now() + 60_000).toISOString(), text: '額度用完', summary: '', engine: 'claude', account: 'personal',
      model_used: 'sonnet', error_kind: 'quota' });
    assert.equal(parked.status, 204, parked.text);
    await sql`update agent_tasks set retry_at = now() - interval '1 second' where tenant_id = ${f.tenantId} and id = ${work}`
      .execute(admin);
  }
  const before = await f.taskRow(id);
  assert.deepEqual([before.limited_touched, before.local_touched], [false, false], how);
  const got = await f.claim();
  assert.equal(got.id, id, how);
  assert.ok(got.text.includes(redoNote), how + ': the run is given why the work was sent back');
  return got.id;
};

void test('work handed on after a card was sent back with limited words carries the mark', async () => {
  const f = await world(['boss', 'mate']);
  const own = await f.doc('own');
  const work = await sentBack(f, (mine) => limitedTask(f, mine, own));
  const run = await nextRun(f, work, 'handed');
  assert.equal(await f.marked(run), true);
  assert.deepEqual(await f.said('boss', run, request(user(f.ids.mate))), denied);
  const kept = await f.dispatch(run, user(f.ids.boss));
  assert.deepEqual([await f.readers(kept), await f.without(kept, own)], [['boss'], []]);
});

void test('a card\'s task claimed again after the card was sent back with limited words carries the mark', async () => {
  const f = await world(['boss', 'mate']);
  const own = await f.doc('own');
  const work = await sentBack(f, (mine) => limitedTask(f, mine, own));
  assert.equal(await nextRun(f, work, 'again'), work);
  assert.equal(await f.marked(work), true);
  assert.deepEqual(await f.said('boss', work, request(user(f.ids.mate))), denied);
  const kept = await f.dispatch(work, user(f.ids.boss));
  assert.deepEqual([await f.readers(kept), await f.without(kept, own)], [['boss'], []]);
});

void test('a card sent back with words open to everyone leaves the runs after it as they were', async () => {
  // A company for each path: both in one would pass the asker's three cards an hour, and the last card would wait.
  for (const how of ['handed', 'again'] as const) {
    const f = await world(['boss', 'mate']);
    const open = await f.doc('open');
    const work = await sentBack(f, async (mine) => {
      const id = await f.task(mine);
      await f.open(id, open);
      return id;
    });
    const run = await nextRun(f, work, how);
    const row = await f.taskRow(run);
    assert.deepEqual([row.limited_touched, row.local_touched], [false, false], how);
    const out = await f.dispatch(run, user(f.ids.mate));
    assert.deepEqual([await f.readers(out), await f.without(out, open)], [['boss', 'mate'], []], how);
  }
});

void test('a card sent back with words from local files marks the runs after it as local', async () => {
  const f = await world(['boss', 'mate']);
  for (const how of ['handed', 'again'] as const) {
    const work = await sentBack(f, async (mine) => {
      const id = await f.task(mine);
      await sql`update agent_tasks set local_touched = true where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
      return id;
    });
    const run = await nextRun(f, work, how);
    const row = await f.taskRow(run);
    assert.deepEqual([row.local_touched, row.limited_touched], [true, false], how);
    assert.deepEqual(await f.said('boss', run, request(user(f.ids.mate))), denied, how);
  }
});

void test('a card sent back with words given by a local run marks the runs after it, and they hand work only to the asker\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const theirs = await f.agent('mate', 'team');
  for (const how of ['handed', 'again'] as const) {
    const work = await sentBack(f, async (mine) => {
      const id = await f.task(mine);
      await sql`update agent_tasks set local_notes_read = true where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
      return id;
    });
    assert.equal((await f.taskRow(work)).local_notes_read, false, how);
    const run = await nextRun(f, work, how);
    const row = await f.taskRow(run);
    assert.deepEqual([row.local_touched, row.limited_touched, row.local_notes_read], [false, false, true], how);
    const handed = await f.send('boss', run, { type: 'handoff_request', to_agent_id: theirs, title: '幫忙', instructions: '接手',
      action_level: 'A0' });
    assert.deepEqual([handed.outcome, handed.error_kind], ['denied', 'permission'], how);
  }
});

/**
 * A run of `boss`'s Agent that read what only `boss` may read, other than a document: a message of a private channel that
 * `boss` brought to it, or a file `boss` sent it. The same mark as a limited document, so the same carry on the card.
 */
const privateRun = async (f: World, agentId: string, source: 'channel' | 'file') => {
  let id: string;
  if (source === 'channel') {
    const room = 'chn_' + randomUUID();
    await sql`insert into channels (id, tenant_id, name, description, visibility, created_by, data_level)
      values (${room}, ${f.tenantId}, ${'room-' + room.slice(4, 12)}, '', 'private', ${f.ids.boss}, 'internal')`.execute(admin);
    await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
      values (${f.tenantId}, ${room}, ${f.ids.boss}, 'owner')`.execute(admin);
    await sync.markPendingCommitted(f.tenantId, { type: 'channel', id: room });
    assert.equal(await sync.flush(f.tenantId, [{ type: 'channel', id: room }]), true);
    const posted = await f.call('boss', '/channels/' + room + '/messages', { topic: '名單', body: '名單上有三家供應商' });
    assert.equal(posted.status, 201, posted.text);
    const message = posted.json?.id;
    assert.ok(message);
    const sent = await f.call('boss', '/agents/' + agentId + '/direct-messages', { body: '整理這則訊息',
      advanced: { context: { message_ids: [message], source_ids: [] } } });
    assert.equal(sent.status, 201, sent.text);
    // Marked when it is asked; not claimed, so that it is not local work too (see `running`).
    id = await f.running(staffRequestResult.parse(sent.json).task?.id ?? '');
  } else {
    id = await f.task(agentId);
    const file = 'att_' + randomUUID();
    const content = Buffer.from('本月薪資總額九十萬');
    await sql`insert into attachments (id, tenant_id, owner_id, agent_id, name, mime_type, size, data_level, content)
      values (${file}, ${f.tenantId}, ${f.ids.boss}, ${agentId}, '薪資表.txt', 'text/plain', ${content.length}, 'internal', ${content})`
      .execute(admin);
    await sql`update attachments set task_id = ${id} where tenant_id = ${f.tenantId} and id = ${file}`.execute(admin);
    assert.equal((await f.fetchFile(id, file)).status, 200);
  }
  assert.equal(await f.marked(id), true, source);
  return id;
};
/** Both runs after a card sent back by such a run: the one it is handed to, and the card's task claimed again. */
const sentBackPrivately = async (source: 'channel' | 'file') => {
  const f = await world(['boss', 'mate']);
  for (const how of ['handed', 'again'] as const) {
    const work = await sentBack(f, (mine) => privateRun(f, mine, source));
    const run = await nextRun(f, work, how);
    const row = await f.taskRow(run);
    assert.deepEqual([row.limited_touched, row.local_touched], [true, false], how);
    assert.deepEqual(await f.said('boss', run, request(user(f.ids.mate))), denied, how);
  }
};

void test('a card sent back by a run that read a private channel marks the runs after it', async () => {
  await sentBackPrivately('channel');
});

void test('a card sent back by a run that fetched a file of a direct message marks the runs after it', async () => {
  await sentBackPrivately('file');
});

void test('an Agent redispatches a card with limited words only to the asker\'s own', async () => {
  const f = await world(['boss', 'mate']);
  const [mine, helper, next, team, own] = [await f.agent('boss'), await f.agent('boss'), await f.agent('boss'), await f.agent('boss', 'team'),
    await f.doc('own')];
  const returned = async (run: string) => {
    const card = await f.place(bot(mine), bot(helper));
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', card, { return_code: 'other', reason: '做不完' })), allowed);
    return card;
  };
  // The run that redispatches has read nothing: the words are the card's.
  const lead = await f.task(mine);
  const card = await returned(await limitedTask(f, helper, own));
  for (const to of [user(f.ids.mate), bot(team)]) {
    assert.deepEqual(await f.said('boss', lead, await f.on('dispatch_redispatch', card, { to })), denied, to.kind);
  }
  assert.equal((await f.card(card)).status, 'returned');
  assert.deepEqual(await f.said('boss', lead, await f.on('dispatch_redispatch', card, { to: bot(next) })), allowed);
  assert.deepEqual(await f.without(card, own), []);
  const plain = await returned(await f.task(helper));
  assert.deepEqual(await f.said('boss', lead, await f.on('dispatch_redispatch', plain, { to: user(f.ids.mate) })), allowed);
});

void test('a person redispatches a card with limited words only to themselves and their own Agents', async () => {
  const f = await world(['boss', 'mate']);
  const [helper, next, team, own] = [await f.agent('boss'), await f.agent('boss'), await f.agent('boss', 'team'), await f.doc('own')];
  const returned = async (run: string) => {
    const card = await f.place(user(f.ids.boss), bot(helper));
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', card, { return_code: 'other', reason: '做不完' })), allowed);
    return card;
  };
  const card = await returned(await limitedTask(f, helper, own));
  for (const to of [user(f.ids.mate), bot(team)]) {
    const answer = await f.step('boss', card, 'redispatch', { to });
    assert.deepEqual([answer.status, answer.code], [422, 'CARD_WORDS_LIMITED'], to.kind);
    assert.ok(!answer.text.includes(own), 'it does not say which document');
  }
  ok(await f.step('boss', card, 'redispatch', { to: bot(next) }));
  assert.deepEqual([await f.readers(card), await f.without(card, own)], [['boss'], []]);
  const plain = await returned(await f.task(helper));
  ok(await f.step('boss', plain, 'redispatch', { to: user(f.ids.mate) }));
  assert.deepEqual(await f.readers(plain), ['boss', 'mate']);
});

void test('a person cannot approve a transfer that shows limited words to somebody else', async () => {
  const f = await world(['boss', 'mate']);
  const helper = await f.agent('boss');
  const asked = async () => {
    const card = await f.place(user(f.ids.boss), bot(helper));
    assert.deepEqual(await f.said('boss', await f.task(helper),
      await f.on('dispatch_transfer', card, { to: user(f.ids.mate), reason: '同事比較熟' })), allowed);
    const { rows } = await sql<{ id: string }>`select id from dispatch_transfer_requests where card_id = ${card}`.execute(admin);
    return { card, decide: 'transfer-requests/' + rows[0].id + '/decide' };
  };
  const plain = await asked();
  ok(await f.step('boss', plain.card, plain.decide, { approve: true }));
  const limited = await asked();
  await f.markCard(limited.card, bot(helper));
  const answer = await f.step('boss', limited.card, limited.decide, { approve: true });
  assert.deepEqual([answer.status, answer.code, await f.readers(limited.card)], [422, 'CARD_WORDS_LIMITED', ['boss']]);
  ok(await f.step('boss', limited.card, limited.decide, { approve: false }));
});

void test('the rules approve no transfer of a card with limited words to an Agent others may use', async () => {
  const f = await world(['boss', 'mate', 'lead']);
  const [team, near] = [await f.agent('boss', 'team'), await f.agent('boss', 'team')];
  const unit = 'ou_' + randomUUID().slice(0, 12);
  await sql`insert into org_units (id, tenant_id, kind, name, created_by)
    values (${unit}, ${f.tenantId}, 'project', '測試單位', ${f.ids.lead})`.execute(admin);
  for (const [kind, id, role] of [['user', f.ids.lead, 'lead'], ['agent', team, 'member'], ['agent', near, 'member']]) {
    await sql`insert into org_unit_members (tenant_id, unit_id, member_kind, member_id, role, added_by)
      values (${f.tenantId}, ${unit}, ${kind}, ${id}, ${role}, ${f.ids.lead})`.execute(admin);
  }
  const ask = (card: string) => f.step('mate', card, 'transfer-requests', { to: bot(near), reason: '交給同單位的 Agent' });
  const plain = await f.place(bot(team), user(f.ids.mate));
  ok(await ask(plain), 201);
  assert.deepEqual([(await f.card(plain)).status, (await f.card(plain)).assignee_id], ['pending', near], 'approved by the rules');
  const limited = await f.place(bot(team), user(f.ids.mate));
  await f.markCard(limited, bot(team));
  const answer = await ask(limited);
  assert.deepEqual([answer.status, answer.code, (await f.card(limited)).assignee_id], [422, 'CARD_WORDS_LIMITED', f.ids.mate]);
});

void test('somebody else does not take over a card with limited words', async () => {
  const f = await world(['boss', 'mate']);
  const mine = await f.agent('boss');
  const [plain, limited, own] = [await f.place(bot(mine), user(f.ids.mate)), await f.place(bot(mine), user(f.ids.mate)),
    await f.place(bot(mine), user(f.ids.boss))];
  for (const card of [limited, own]) await f.markCard(card, bot(mine));
  const answer = await f.step('mate', limited, 'accept');
  assert.deepEqual([answer.status, answer.code], [422, 'CARD_WORDS_LIMITED']);
  ok(await f.step('mate', plain, 'accept'));
  ok(await f.step('boss', own, 'accept'));
});

void test('confirming a card with limited words sends it to nobody else', async () => {
  const f = await world(['boss', 'mate']);
  const mine = await f.agent('boss');
  const waiting = (to: string) => f.place(bot(mine), user(to), 'needs_confirm');
  const [plain, limited, own] = [await waiting(f.ids.mate), await waiting(f.ids.mate), await waiting(f.ids.boss)];
  for (const card of [limited, own]) await f.markCard(card, bot(mine));
  const answer = await f.step('boss', limited, 'confirm');
  assert.deepEqual([answer.status, answer.code, await f.readers(limited)], [422, 'CARD_WORDS_LIMITED', ['boss']]);
  ok(await f.step('boss', plain, 'confirm'));
  assert.deepEqual(await f.readers(plain), ['boss', 'mate']);
  ok(await f.step('boss', own, 'confirm'));
});

void test('a limited run writes no note on the parent work item', async () => {
  const f = await world(['boss']);
  const [lead, own, parent] = [await f.agent('boss'), await f.doc('own'), await f.item('boss')];
  const run = await f.task(lead, 'boss', { workItem: parent });
  const card = await f.dispatch(run, user(f.ids.boss));
  ok(await f.step('boss', card, 'accept'));
  // Filing the result opens the rollup; a card to oneself may need no review.
  ok(await f.step('boss', card, 'submit', { summary: '好了' }));
  if ((await f.card(card)).status === 'submitted') {
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_review', card, { decision: 'accept' })), allowed);
  }
  const { rows } = await sql<{ version: number }>`select version from dispatch_rollups where tenant_id = ${f.tenantId}
    and parent_work_item_id = ${parent}`.execute(admin);
  const note = { type: 'dispatch_rollup_note', parent_work_item_id: parent, expected_version: rows[0].version, note: '三件都完成' };
  assert.deepEqual(await f.said('boss', await limitedTask(f, lead, own, parent), note), denied, 'also when only the asker would read it');
  assert.deepEqual(await f.said('boss', run, note), allowed);
});

void test('the task of a card starts with the mark of the run that dispatched it', async () => {
  const f = await world(['boss']);
  const run = await f.task(await f.agent('boss'));
  const card = await f.dispatch(run, bot(await f.agent('boss')));
  const plain = await f.start(card);
  assert.deepEqual(await f.said('boss', plain, await f.on('dispatch_return', card, { return_code: 'other', reason: '做不完' })), allowed);
  await f.open(run, await f.doc('own'));
  const limited = await f.start(await f.dispatch(run, bot(await f.agent('boss'))));
  // No marked words on the first card: the run read the document after it wrote it, and now sends it on.
  assert.deepEqual(await f.said('boss', run, await f.on('dispatch_redispatch', card, { to: bot(await f.agent('boss')) })), allowed);
  assert.ok((await f.marks(card)).every(([, words]) => words === false));
  const again = await f.start(card);
  assert.notEqual(again, plain);
  assert.deepEqual([await f.marked(plain), await f.marked(limited), await f.marked(again)], [false, true, true]);
});

void test('the next task of a card starts with the mark of the words on it', async () => {
  const f = await world(['boss']);
  const [helper, own] = [await f.agent('boss'), await f.doc('own')];
  const next = async (run: string) => {
    // A person's card: only its words carry the mark.
    const card = await f.place(user(f.ids.boss), bot(helper));
    assert.deepEqual(await f.said('boss', run, await f.on('dispatch_return', card, { return_code: 'other', reason: '做不完' })), allowed);
    ok(await f.step('boss', card, 'redispatch', { to: bot(await f.agent('boss')) }));
    return f.marked(await f.start(card));
  };
  assert.equal(await next(await f.task(helper)), false);
  assert.equal(await next(await limitedTask(f, helper, own)), true);
});

void test('news of a card marks the task that dispatched it when a limited run wrote the news', async () => {
  const f = await world(['boss']);
  const [helper, other] = [await f.agent('boss'), await f.agent('boss')];
  const news = async (to: string, reads: string) => {
    const run = await f.task(await f.agent('boss'));
    const card = await f.dispatch(run, bot(to));
    const work = await f.start(card);
    await f.open(work, reads);
    assert.deepEqual(await f.said('boss', work, await f.on('dispatch_return', card, { return_code: 'other', reason: '做不完' })), allowed);
    assert.equal(await f.marked(run), false, 'the news is not told yet');
    const told = (await f.heartbeat('boss')).dispatch_updates ?? [];
    assert.ok(told.some((update) => update.card_id === card));
    return f.marked(run);
  };
  assert.equal(await news(helper, await f.doc('open')), false);
  assert.equal(await news(other, await f.doc('own')), true);
});

void test('a mark is never taken back, and words keep the mark they were written with', async () => {
  const f = await world(['boss']);
  const [mine, own] = [await f.agent('boss'), await f.doc('own')];
  const run = await limitedTask(f, mine, own);
  const turn = (id: string, to: boolean) => f.as('boss', (tx) => sql`update agent_tasks set limited_touched = ${to} where id = ${id}`.execute(tx));
  await turn(run, false);
  assert.equal(await f.marked(run), true, 'the app\'s role');
  await sql`update agent_tasks set limited_touched = false where id = ${run}`.execute(admin);
  assert.equal(await f.marked(run), true, 'the tables\' owner');
  const plain = await f.task(mine);
  await turn(plain, true);
  assert.equal(await f.marked(plain), true);
  const card = await f.dispatch(run, user(f.ids.boss));
  await assert.rejects(f.as('boss', (tx) => sql`update dispatch_card_events set from_limited = false where card_id = ${card}`.execute(tx)),
    { code: '42501' });
  await assert.rejects(f.as('boss', (tx) => sql`update agent_memories set from_limited = false where agent_id = ${mine}`.execute(tx)),
    { code: '42501' });
});
