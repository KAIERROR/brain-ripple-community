import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { staffRequestResult, takeoverResult } from '@brain-ripple/contracts/a2a';
import { memoryBridgeSaveResult, memoryBridgeSearchResult } from '@brain-ripple/contracts/memory';
import { settled } from './fga-test.ts';
import { admin, bot, orchestrator, request, sync, user, world } from './limited-knowledge-world.ts';
import { summaryOnCard } from '../src/takeover-lines.ts';
import type { World } from './limited-knowledge-world.ts';

/**
 * Every way messages of a channel get into a run. A channel that is not public marks the run, so that what the run writes
 * stays with the asker; each way has a twin with a public channel, which leaves no mark. `boss` asks, `lead` is in the
 * channels too, and `mate`, of the same tier, is in none of them.
 */
const people = ['boss', 'mate', 'lead'];
type Visibility = 'public' | 'private';
const denied = ['denied', 'local_only'];
const said = '名單上有三家供應商';

const setVisibility = async (f: World, id: string, visibility: Visibility) => {
  await sql`update channels set visibility = ${visibility} where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
  await sync.markPendingCommitted(f.tenantId, { type: 'channel', id });
  // A push that fails here is retried in the background: wait until the permission service has the change.
  await sync.flush(f.tenantId, [{ type: 'channel', id }]);
  await settled(admin, f.tenantId);
};
const channel = async (f: World, visibility: Visibility, level: 'internal' | 'secret' = 'internal') => {
  const id = 'chn_' + randomUUID();
  await sql`insert into channels (id, tenant_id, name, description, visibility, created_by, data_level)
    values (${id}, ${f.tenantId}, ${'room-' + id.slice(4, 12)}, '', ${visibility}, ${f.ids.boss}, ${level})`.execute(admin);
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${f.tenantId}, ${id}, ${f.ids.boss}, 'owner'), (${f.tenantId}, ${id}, ${f.ids.lead}, 'member')
    on conflict do nothing`.execute(admin);
  await setVisibility(f, id, visibility);
  return id;
};
/** `who` writes in the channel; the message. */
const post = async (f: World, who: string, room: string, body = said) => {
  const sent = await f.call(who, '/channels/' + room + '/messages', { topic: '供應商', body });
  assert.equal(sent.status, 201, sent.text);
  const id = sent.json?.id;
  assert.ok(id);
  return id;
};
const mention = (agent: string) => '@[助手](' + agent + ') ';
/** The task a channel message asked for. */
const askedBy = async (f: World, message: string) => {
  const { rows } = await sql<{ id: string; thread: string[]; line: string | null }>`select t.id, h.body->'context'->'message_ids' as thread,
      t.status_message_id as line
    from agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id
    where t.tenant_id = ${f.tenantId} and h.body->'entry'->>'message_id' = ${message}`.execute(admin);
  assert.equal(rows.length, 1);
  return rows[0];
};
interface Background { channel_id?: string; message_ids?: string[]; work_item_id?: string }
/** `boss` writes to their Agent and brings channel messages along, in a new conversation if `new`; the task. */
const write = async (f: World, agent: string, body: string, background?: Background, conversation?: 'new') => {
  const sent = await f.call('boss', '/agents/' + agent + '/direct-messages', { body, ...(conversation && { conversation }),
    ...(background && { advanced: { context: { message_ids: [], source_ids: [], ...background } } }) });
  assert.equal(sent.status, 201, sent.text);
  const id = staffRequestResult.parse(sent.json).task?.id;
  assert.ok(id);
  return id;
};
/** The task is started at `boss`'s Bridge; all of what it was given. */
const started = async (f: World, id: string) => {
  const given = await f.claim();
  assert.equal(given.id, id);
  return given.text;
};
/** One way in, with a private channel and then with a public one: the mark each task has before it starts. */
const twins = async (f: World, way: (room: string) => Promise<string>, level?: 'secret') => {
  const marks: boolean[] = [];
  for (const visibility of ['private', 'public'] as const) marks.push(await f.marked(await way(await channel(f, visibility, level))));
  return marks;
};
/** One way in with a public channel, which then turns private or stays public: each task's mark [before, after] it starts. */
const turned = async (f: World, way: (room: string) => Promise<string>, options: { level?: 'secret'; gives?: string } = {}) => {
  const marks: boolean[][] = [];
  for (const visibility of ['private', 'public'] as const) {
    const room = await channel(f, 'public', options.level);
    const id = await way(room);
    const before = await f.marked(id);
    if (visibility === 'private') await setVisibility(f, room, visibility);
    assert.ok((await started(f, id)).includes(options.gives ?? said));
    marks.push([before, await f.marked(id)]);
  }
  return marks;
};

void test('what a run writes from a private channel is read by nobody outside it', async () => {
  const f = await world(people);
  const [helper, team] = [await f.agent('boss'), await f.agent('boss', 'team')];
  const asked = async (visibility: Visibility) => {
    const message = await post(f, 'lead', await channel(f, visibility));
    // Not claimed, so that it is not local work too (see `running`); what a claim is given is the test of `turned`.
    const run = await f.running(await write(f, await f.agent('boss'), '整理這則訊息', { message_ids: [message] }));
    return { run, marked: await f.marked(run) };
  };
  const listed = async (card: string) => {
    const { work_item_id: workItem } = await f.card(card);
    return f.as('mate', async (tx) => (await sql<{ title: string }>`select title from work_items where id = ${workItem}`.execute(tx)).rows);
  };
  const [hidden, open] = [await asked('private'), await asked('public')];
  assert.deepEqual([hidden.marked, open.marked], [true, false], 'from the start');
  assert.deepEqual(await f.said('boss', hidden.run, request(user(f.ids.mate), { title: said })), denied);
  assert.deepEqual(await f.said('boss', hidden.run, request(user(f.ids.lead), { title: said })), denied, 'also who is in the channel');
  assert.deepEqual(await f.said('boss', hidden.run, request(bot(team), { title: said })), denied, 'others may use a team Agent');
  const own = await f.dispatch(hidden.run, bot(helper), { title: said });
  assert.deepEqual([await f.readers(own), await listed(own)], [['boss'], [{ title: '派工內容' }]]);
  const card = await f.dispatch(open.run, user(f.ids.mate), { title: said });
  assert.deepEqual([await f.readers(card), await listed(card)], [['boss', 'mate'], [{ title: said }]]);
});

void test('a message that mentions an Agent in a private channel marks the work, with the thread it is asked in', async () => {
  const f = await world(people);
  assert.deepEqual(await twins(f, async (room) => {
    const before = await post(f, 'lead', room);
    const message = await post(f, 'boss', room, mention(await f.agent('boss', 'team')) + '整理一下');
    const work = await askedBy(f, message);
    assert.deepEqual(work.thread, [before, message]);
    return work.id;
  }), [true, false]);
});

void test('a message in a private channel marks the work also when its thread is left out', async () => {
  const f = await world(people);
  assert.deepEqual(await twins(f, async (room) => {
    const work = await askedBy(f, await post(f, 'boss', room, mention(await f.agent('boss', 'team')) + '整理一下'));
    assert.deepEqual(work.thread, [], 'the asker does not read this level');
    return work.id;
  }, 'secret'), [true, false]);
});

void test('the latest messages of a private channel mark the work they are brought into', async () => {
  const f = await world(people);
  assert.deepEqual(await twins(f, async (room) => {
    await post(f, 'lead', room);
    return write(f, await f.agent('boss'), '整理這個頻道', { channel_id: room });
  }), [true, false]);
});

void test('one message of a private channel among those of other channels marks the work', async () => {
  const f = await world(people);
  const open = await post(f, 'lead', await channel(f, 'public'));
  assert.deepEqual(await twins(f, async (room) =>
    write(f, await f.agent('boss'), '整理這些訊息', { message_ids: [open, await post(f, 'lead', room)] })), [true, false]);
});

void test('work that the personal assistant hands on carries the mark of a private channel', async () => {
  const f = await world(people);
  const brought = await twins(f, async (room) => {
    const sent = await f.call('boss', '/staff/requests', { body: mention(await f.agent('boss')) + '整理這則訊息',
      context: { message_ids: [await post(f, 'lead', room)], source_ids: [] } });
    assert.equal(sent.status, 201, sent.text);
    const id = staffRequestResult.parse(sent.json).task?.id;
    assert.ok(id);
    return id;
  });
  assert.deepEqual(brought, [true, false], 'messages brought into the conversation with the assistant');
  const { rows: [assistant] } = await sql<{ id: string }>`select id from agents where tenant_id = ${f.tenantId}
    and owner_id = ${f.ids.boss} and kind = 'staff'`.execute(admin);
  const mentioned = await twins(f, async (room) =>
    (await askedBy(f, await post(f, 'boss', room, mention(assistant.id) + mention(await f.agent('boss', 'team')) + '整理一下'))).id);
  assert.deepEqual(mentioned, [true, false], 'the assistant is asked in the channel');
});

void test('work that a colleague takes over in a private channel is marked', async () => {
  const f = await world(people);
  assert.deepEqual(await twins(f, async (room) => {
    const { line } = await askedBy(f, await post(f, 'boss', room, mention(await f.agent('boss', 'team')) + '整理一下'));
    assert.ok(line, 'it waits for the Bridge of the asker');
    const taken = await f.call('lead', '/channels/' + room + '/messages/' + line + '/take-over', {});
    assert.equal(taken.status, 201, taken.text);
    const { task } = takeoverResult.parse(taken.json);
    assert.equal(task.taken_over_from_user_id, f.ids.boss);
    return task.id;
  }), [true, false]);
});

void test('messages of a channel that turned private mark the work when it starts', async () => {
  const f = await world(people);
  assert.deepEqual(await turned(f, async (room) => {
    await post(f, 'lead', room);
    return write(f, await f.agent('boss'), '整理這個頻道', { channel_id: room });
  }), [[false, true], [false, false]]);
});

void test('the message that asks for work marks it when it starts, if its channel turned private', async () => {
  const f = await world(people);
  assert.deepEqual(await turned(f, async (room) => {
    const work = await askedBy(f, await post(f, 'boss', room, mention(await f.agent('boss', 'team')) + '整理一下'));
    assert.deepEqual(work.thread, [], 'the asker does not read this level');
    return work.id;
  }, { level: 'secret', gives: '整理一下' }), [[false, true], [false, false]]);
});

void test('work that goes on after a pause is marked when its channel turned private meanwhile', async () => {
  const f = await world(people);
  assert.deepEqual(await turned(f, async (room) => {
    await post(f, 'lead', room);
    const id = await write(f, await f.agent('boss'), '整理這個頻道', { channel_id: room });
    await started(f, id);
    const paused = await f.bridgeCall('boss', '/tasks/' + id + '/complete',
      { status: 'waiting_quota', text: '', summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(paused.status, 204, paused.text);
    await sql`update agent_tasks set retry_at = now() - interval '1 minute' where tenant_id = ${f.tenantId} and id = ${id}`.execute(admin);
    return id;
  }), [[false, true], [false, false]]);
});

void test('work that a schedule or a webhook starts with messages of a private channel is marked', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  for (const workOrigin of ['schedule', 'webhook'] as const) {
    assert.deepEqual(await twins(f, async (room) => {
      const message = await post(f, 'lead', room);
      const task = await f.as('boss', (tx) => orchestrator.dispatchDirect(tx, { tenantId: f.tenantId, userId: f.ids.boss }, {
        agentId: agent, body: '整理這個頻道', requestId: 'req_' + randomUUID(), entry: { kind: 'agent_dm', agent_id: agent },
        actionLevel: 'A0', context: { channel_id: room, message_ids: [message], source_ids: [] }, origin: 'schedule', workOrigin }));
      return task.id;
    }), [true, false], workOrigin);
  }
});

void test('words the asker types in a direct message leave dispatching as it was', async () => {
  const f = await world(people);
  await post(f, 'lead', await channel(f, 'private'));
  const agent = await f.agent('boss');
  const run = await write(f, agent, '同事說：' + said);
  await started(f, run);
  assert.equal(await f.marked(run), false);
  // Claimed at boss's own Bridge it is local work, which dispatches nothing: the same words, not claimed, dispatch.
  const twin = await f.running(await write(f, agent, '同事說：' + said, undefined, 'new'));
  assert.equal(await f.marked(twin), false);
  assert.deepEqual(await f.readers(await f.dispatch(twin, user(f.ids.mate))), ['boss', 'mate']);
});

void test('the channel line of work that read a private channel says only where to look', async () => {
  const f = await world(people);
  const team = await f.agent('boss', 'team');
  const result = '整理好了：甲乙丙三家供應商';
  const lines = async (visibility: Visibility) => {
    const room = await channel(f, visibility);
    const { id } = await askedBy(f, await post(f, 'boss', room, mention(team) + '整理一下'));
    await started(f, id);
    // A later post, so that the result is a line of its own rather than the waiting line.
    await post(f, 'lead', room, '另一則訊息');
    const done = await f.bridgeCall('boss', '/tasks/' + id + '/complete',
      { status: 'succeeded', text: result, summary: result, engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(done.status, 204, done.text);
    const { rows: details } = await sql<{ body: string }>`select body from agent_summary_details
      where tenant_id = ${f.tenantId} and task_id = ${id}`.execute(admin);
    const { rows: shown } = await sql<{ body: string }>`select body from messages
      where tenant_id = ${f.tenantId} and channel_id = ${room} and kind = 'agent_summary' order by seq`.execute(admin);
    return { marked: await f.marked(id), details: details.map((row) => row.body), shown: shown.map((row) => row.body) };
  };
  const hidden = await lines('private');
  assert.equal(hidden.marked, true);
  assert.deepEqual(hidden.details, [], 'no title or result for the channel');
  assert.ok(hidden.shown.every((body) => !body.includes(result)));
  assert.ok(hidden.shown.at(-1)?.endsWith(summaryOnCard), 'only where to look: ' + String(hidden.shown.at(-1)));
  const open = await lines('public');
  assert.equal(open.marked, false);
  assert.ok(open.details.some((body) => body.includes(result)), 'control: the result of work from a public channel is posted');
  assert.ok(open.shown.every((body) => !body.endsWith(summaryOnCard)));
});

const news = ['整理供應商報價', '丙家的報價和文件不一樣', '整理好了：先不用丙家'] as const;
const [newsTask, newsNote, newsResult] = news;
/**
 * Work for a public channel dispatches a card, and is told the news of it. `before` is done with the card's own task before
 * that one writes the news. The marks of the work at its end, and the last line in the channel with its detail.
 */
const lineAfterNews = async (f: World, before: (work: string) => Promise<unknown>) => {
  const room = await channel(f, 'public');
  const helper = await f.agent('boss');
  const sent = await f.call('boss', '/staff/requests', { body: mention(await f.agent('boss')) + newsTask,
    context: { channel_id: room, message_ids: [], source_ids: [] } });
  assert.equal(sent.status, 201, sent.text);
  const id = staffRequestResult.parse(sent.json).task?.id;
  assert.ok(id);
  await started(f, id);
  const card = await f.dispatch(id, bot(helper));
  const work = await f.start(card);
  await before(work);
  assert.deepEqual(await f.said('boss', work, await f.on('dispatch_return', card, { return_code: 'other', reason: newsNote })),
    ['allowed', undefined]);
  const marks = async () => {
    const row = await f.taskRow(id);
    return { local: row.local_touched, limited: row.limited_touched, localNotes: row.local_notes_read };
  };
  assert.deepEqual(await marks(), { local: false, limited: false, localNotes: false }, 'the news is not told yet');
  const told = (await f.heartbeat('boss')).dispatch_updates ?? [];
  assert.ok(told.some((update) => update.card_id === card && update.note === newsNote), 'the work is told the news');
  // A later post, so that the result is a line of its own rather than the waiting line.
  await post(f, 'lead', room, '另一則訊息');
  const done = await f.bridgeCall('boss', '/tasks/' + id + '/complete', { status: 'succeeded', text: newsResult + '，' + newsNote,
    summary: newsResult + '，' + newsNote, engine: 'claude', account: 'personal', model_used: 'sonnet' });
  assert.equal(done.status, 204, done.text);
  const { rows } = await sql<{ body: string; detail: string | null }>`select m.body, s.body as detail from messages m
    left join agent_summary_details s on s.tenant_id = m.tenant_id and s.message_id = m.id
    where m.tenant_id = ${f.tenantId} and m.channel_id = ${room} and m.kind = 'agent_summary' order by m.seq desc limit 1`.execute(admin);
  return { marks: await marks(), ...rows[0] };
};
const newsLine = 'boss 的幕僚分派的工作完成。';

void test('the channel line of work told the news of a card by a limited run says only where to look', async () => {
  const f = await world(people);
  const [own, shared] = [await f.doc('own'), await f.doc('open')];
  assert.deepEqual(await lineAfterNews(f, (work) => f.open(work, own)),
    { marks: { local: false, limited: true, localNotes: false }, body: newsLine + summaryOnCard, detail: null });
  const open = await lineAfterNews(f, (work) => f.open(work, shared));
  assert.deepEqual([open.marks.limited, open.body], [false, newsLine]);
  for (const words of news) assert.ok(open.detail?.includes(words), 'control: without the mark the line shows ' + words);
});

void test('the channel line of work given words of a run on local files says only where to look', async () => {
  const f = await world(people);
  assert.deepEqual(await lineAfterNews(f, (work) =>
    sql`update agent_tasks set local_notes_read = true where tenant_id = ${f.tenantId} and id = ${work}`.execute(admin)),
  { marks: { local: false, limited: false, localNotes: true }, body: newsLine + summaryOnCard, detail: null });
  const open = await lineAfterNews(f, () => Promise.resolve());
  assert.deepEqual([open.marks, open.body], [{ local: false, limited: false, localNotes: false }, newsLine]);
  for (const words of news) assert.ok(open.detail?.includes(words), 'control: without a mark the line shows ' + words);
});

void test('a question without an answer is kept in the words of the asker only when the work has no mark', async () => {
  const f = await world(people);
  const team = await f.agent('boss', 'team');
  const asked = '丙家的報價可以公開嗎';
  const kept = async (visibility: Visibility) => {
    const { id } = await askedBy(f, await post(f, 'boss', await channel(f, visibility), mention(team) + asked));
    await started(f, id);
    const done = await f.bridgeCall('boss', '/tasks/' + id + '/complete', { status: 'succeeded', text: '查不到，不能承諾。',
      summary: '查不到', engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(done.status, 204, done.text);
    const { rows } = await sql<{ question: string }>`select question from kb_unanswered_questions
      where tenant_id = ${f.tenantId} and task_id = ${id}`.execute(admin);
    return { marked: await f.marked(id), questions: rows.map((row) => row.question) };
  };
  assert.deepEqual(await kept('private'), { marked: true, questions: ['（限定內容，未記錄）'] });
  const open = await kept('public');
  assert.deepEqual([open.marked, open.questions.length], [false, 1]);
  assert.ok(open.questions[0]?.includes(asked), 'control: without the mark the words are kept');
});

void test('a note saved from a private channel for a work item marks the work of that item that finds it', async () => {
  const f = await world(people);
  const agent = await f.agent('boss');
  const workItem = await f.item('boss');
  const room = await channel(f, 'private');
  await post(f, 'lead', room);
  const first = await write(f, agent, '整理這個頻道', { channel_id: room, work_item_id: workItem });
  assert.equal(await f.marked(first), true);
  assert.ok((await started(f, first)).includes(said));
  const noted = '供應商名單上有甲乙丙三家';
  const saved = memoryBridgeSaveResult.parse((await f.bridgeCall('boss', '/tasks/' + first + '/memories/save',
    { body: noted, tools_used: [] })).json);
  assert.ok(saved.outcome === 'saved' && saved.status === 'active', JSON.stringify(saved));
  // The note's own mark is left to the runs below, so that a note saved without it fails where the work would leave.
  const { rows: [note] } = await sql<{ source_work_item_id: string | null; updated_at: Date }>`select source_work_item_id,
      updated_at from agent_memories where tenant_id = ${f.tenantId} and id = ${saved.id}`.execute(admin);
  assert.equal(note.source_work_item_id, workItem);
  /**
   * Work of the same item without a channel, unmarked until it reads the note: its id and all it was given. A new
   * conversation, as the next message in the same one carries the mark of the turns before it.
   */
  const sameItem = async () => {
    const id = await write(f, agent, '整理這個項目', { work_item_id: workItem }, 'new');
    assert.equal(await f.marked(id), false, 'nothing of the channel when it is asked');
    return { id, given: await started(f, id) };
  };
  const searched = await sameItem();
  assert.ok(!searched.given.includes(noted), 'not pinned yet');
  assert.equal(await f.marked(searched.id), false);
  const found = memoryBridgeSearchResult.parse((await f.bridgeCall('boss', '/tasks/' + searched.id + '/memories/search',
    { query: '供應商名單', limit: 5 })).json);
  assert.deepEqual(found.outcome === 'found' ? found.items.map((item) => item.id) : found.outcome, [saved.id]);
  assert.equal(await f.marked(searched.id), true, 'found by search');
  assert.deepEqual(await f.said('boss', searched.id, request(user(f.ids.mate), { title: noted })), denied);
  const pinned = await f.call('boss', '/memories/' + saved.id, { pinned: true, updated_at: note.updated_at.toISOString() }, 'PATCH');
  assert.equal(pinned.status, 200, pinned.text);
  const given = await sameItem();
  assert.ok(given.given.includes(noted), 'the pinned note comes with the claim');
  assert.equal(await f.marked(given.id), true, 'given as a pinned note');
  assert.deepEqual(await f.said('boss', given.id, request(user(f.ids.mate), { title: noted })), denied);
});
