import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { approvalList } from '@brain-ripple/contracts/a2a';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmPastAgentList, levelRaiseList } from '@brain-ripple/contracts/dm';
import { sql } from 'kysely';
import { startWorld } from './s6p-08-world.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
before(async () => { world = await startWorld('s6p05'); });
after(async () => { await world.close(); });

/** Where each stored notice matching `where` is: [whose conversation, which Agent direct message (null = 幕僚)]. */
const placesOf = async (where: ReturnType<typeof sql>) => (await sql<{ owner_id: string; agent_id: string | null }>`
  select owner_id, agent_id from staff_messages where ${where}`.execute(world.admin)).rows
  .map((row) => [row.owner_id, row.agent_id]);

/**
 * (8)、(8b): staff message `id` of i stores the agent's id, never its name; i reads the current name while they may use
 * the agent (a renames it), and only 「@Agent」 after a excludes them. `path` is the list i reads it from.
 */
async function assertNamedPerReader(t: Awaited<ReturnType<typeof world.tenant<'a' | 'i'>>>, id: string,
  agent: { id: string; name: string }, path: string) {
  // Stored: the answering agent's id, never its name in the body.
  const stored = (await sql<{ body: string; row: string }>`select body, to_jsonb(s)::text as row from staff_messages s
    where tenant_id = ${t.tenantId} and id = ${id}`.execute(world.admin)).rows[0];
  assert.ok(stored);
  assert.ok(stored.row.includes(agent.id), stored.row);
  assert.ok(!stored.body.includes(agent.name), stored.body);
  // Read back by i, as the server sends it (not parsed, so a name in a new field counts too).
  const shown = async () => {
    const page = await t.ok(t.call('i', path + '?limit=100'), 200) as { items: { id: string }[] };
    const message = page.items.find((item) => item.id === id);
    assert.ok(message);
    return JSON.stringify(message);
  };
  const usable = await shown();
  assert.ok(usable.includes(agent.name), usable);
  const renamed = '改名後的幫手 ' + agent.id.slice(-6);
  await t.ok(t.call('a', '/agents/' + agent.id, { name: renamed }, 'PATCH'), 200);
  const current = await shown();
  assert.ok(current.includes(renamed) && !current.includes(agent.name), current);
  await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
  const hidden = await shown();
  assert.ok(hidden.includes('@Agent'), hidden);
  for (const secret of [agent.name, renamed, agent.id]) assert.ok(!hidden.includes(secret), hidden);
}

void test(' after losing an agent you still read your history with it and cannot send',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner', x: 'inner' });
    const agent = await t.company('a', { position: 'outer' });
    const task = (await t.askDm('i', agent.id, '失去使用權前的紀錄 S6P05HISTORY')).task;
    assert.ok(task);
    await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
    const lost = JSON.stringify(await t.dmThread('i', agent.id));
    assert.ok(lost.includes('S6P05HISTORY'));
    assert.ok(!lost.includes(agent.id), 'the history of a lost agent shows no agent id, not even in agent_id');
    const refused = await t.call('i', '/agents/' + agent.id + '/direct-messages', { body: '再一件' });
    assert.ok(refused.status === 403 || refused.status === 404, String(refused.status));
    assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}`), 1);
    // Only the old history stays open: the agent itself does not come back, and its creator does not read i's history.
    await t.ok(t.call('i', '/agents/' + agent.id + '/limits'), 404);
    await t.ok(t.call('i', '/agents/' + agent.id), 404);
    assert.ok(!JSON.stringify(await t.dmThread('a', agent.id)).includes('S6P05HISTORY'));
    // Without a use right and without any history there is nothing to read: 404, the same as an agent that does not exist.
    await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.x }] }, 'PATCH'), 200);
    await t.ok(t.call('x', '/agents/' + agent.id + '/direct-messages?limit=100'), 404);
    // The 幕僚 is not an agent direct message: its id never opens a history here.
    await t.staffThread('i');
    const staffId = (await sql<{ id: string }>`select id from agents where tenant_id = ${t.tenantId} and owner_id = ${t.ids.i}
      and kind = 'staff'`.execute(world.admin)).rows[0]?.id;
    assert.ok(staffId, 'the staff agent of i exists');
    await t.ok(t.call('i', '/agents/' + staffId + '/direct-messages?limit=100'), 404);
  });

void test(' past Agents: only ones with my own history that I cannot use now, newest first, without names',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner', x: 'inner' });
    const past = dmApiPaths.pastAgents.slice('/api'.length);
    const [older, lost, kept, never] = [await t.company('a', { position: 'outer' }), await t.company('a', { position: 'outer' }),
      await t.company('a', { position: 'outer' }), await t.company('a', { position: 'outer' })];
    assert.deepEqual(dmPastAgentList.parse(await t.ok(t.call('i', past), 200)).items, []);
    for (const [agent, body] of [[older, '較早的紀錄 S6P76OLDER'], [lost, '之後失去 S6P76LOST'], [kept, '一直能用 S6P76KEPT']] as const) {
      assert.ok((await t.askDm('i', agent.id, body)).task);
    }
    // Still usable: nothing to list yet.
    assert.deepEqual(dmPastAgentList.parse(await t.ok(t.call('i', past), 200)).items, []);
    for (const agent of [older, lost, never]) {
      await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
    }
    const raw = await t.call('i', past);
    assert.equal(raw.status, 200, raw.text);
    const items = dmPastAgentList.parse(raw.json).items;
    // Newest first; never: lost without history is not listed; kept: still usable.
    assert.deepEqual(items.map((item) => item.agent_id), [lost.id, older.id]);
    for (const secret of [older.name, lost.name, kept.name, never.name, kept.id, never.id, 'S6P76']) {
      assert.ok(!raw.text.includes(secret), raw.text);
    }
    assert.deepEqual(Object.keys(items[0] ?? {}).sort(), ['agent_id', 'last_message_at']);
    // The entry opens the history (3); someone else with the same loss and no history of their own lists nothing.
    assert.ok(JSON.stringify(await t.dmThread('i', lost.id)).includes('S6P76LOST'));
    await t.ok(t.call('a', '/agents/' + lost.id, { excluded: [{ subject: 'user', user_id: t.ids.i }, { subject: 'user', user_id: t.ids.x }] },
      'PATCH'), 200);
    assert.deepEqual(dmPastAgentList.parse(await t.ok(t.call('x', past), 200)).items, []);
    // Given back: off the list again.
    await t.ok(t.call('a', '/agents/' + lost.id, { excluded: [] }, 'PATCH'), 200);
    assert.deepEqual(dmPastAgentList.parse(await t.ok(t.call('i', past), 200)).items.map((item) => item.agent_id), [older.id]);
  });

void test(' the past Agent list waits for confirmed permissions after a service outage',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner' });
    const past = dmApiPaths.pastAgents.slice('/api'.length);
    const lost = await t.company('a', { position: 'outer' });
    const available = await t.company('a', { position: 'outer' });
    assert.ok((await t.askDm('i', lost.id, '測試舊紀錄')).task);
    assert.ok((await t.askDm('i', available.id, '測試目前對話')).task);
    await t.ok(t.call('a', '/agents/' + lost.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);

    const list = async () => dmPastAgentList.parse(await t.ok(t.call('i', past), 200)).items;
    world.failing.add('listUsableAgents');
    world.failing.add('useLevel');
    try {
      assert.deepEqual(await list(), []);
    } finally {
      world.failing.delete('listUsableAgents');
      world.failing.delete('useLevel');
    }
    assert.deepEqual((await list()).map((item) => item.agent_id), [lost.id]);
  });

void test(' a reference raises the work to its own level, not always to confidential',
  async () => {
    const t = await world.tenant({ a: 'core' });
    const mine = await t.personal('a');
    const levelWith = async (level: 'public' | 'internal' | 'confidential') => {
      const room = await t.channel('a', 'public');
      await sql`update channels set data_level = ${level} where tenant_id = ${t.tenantId} and id = ${room.id}`.execute(world.admin);
      const task = (await t.askDm('a', mine.id, '看這個頻道', {
        conversation: 'new', advanced: { context: { channel_id: room.id, message_ids: [], source_ids: [] } },
      })).task;
      assert.ok(task);
      return task.handoff.data_level;
    };
    // A reference only raises: a public one never pulls the work below its level without references (internal).
    assert.equal(await levelWith('public'), 'internal');
    assert.equal(await levelWith('internal'), 'internal');
    assert.equal(await levelWith('confidential'), 'confidential');
  });

void test(' a work item or source nobody classified still makes the work confidential', async () => {
  const t = await world.tenant({ a: 'core' });
  const mine = await t.personal('a');
  const created = async (path: string, body: object) => (await t.ok(t.call('a', path, body), 201) as { id: string }).id;
  const workItem = await created('/work-items', { title: '未分級的工作項目', description: '', owner_id: t.ids.a });
  const source = await created('/sources', { kind: 'file', uri: 'src_fixture', title: '未分級的來源' });
  const levelWith = async (context: { work_item_id?: string; message_ids: string[]; source_ids: string[] }) => {
    const task = (await t.askDm('a', mine.id, '看這個參考', { conversation: 'new', advanced: { context } })).task;
    assert.ok(task);
    return task.handoff.data_level;
  };
  // Control: with no reference the work keeps its automatic level.
  assert.equal(await levelWith({ message_ids: [], source_ids: [] }), 'internal');
  assert.equal(await levelWith({ work_item_id: workItem, message_ids: [], source_ids: [] }), 'confidential');
  assert.equal(await levelWith({ message_ids: [], source_ids: [source] }), 'confidential');
});

void test(' with no online Bridge the work waits, and runs once one is online', async () => {
  const t = await world.tenant({ i: 'inner' });
  const mine = await t.personal('i');
  const task = (await t.askDm('i', mine.id, '電腦關著時送出')).task;
  assert.ok(task);
  assert.equal(task.status, 'waiting_bridge');
  assert.equal((await t.task('i', task.id)).status, 'waiting_bridge');
  assert.equal((await (await t.bridge('i')).claim())?.task_id, task.id);
});

void test(' a reply cut at the direct message limit says so and points to the work',
  async () => {
    const t = await world.tenant({ i: 'inner' });
    const mine = await t.personal('i');
    const task = (await t.askDm('i', mine.id, '給我很長的答案')).task;
    assert.ok(task);
    const bridge = await t.bridge('i');
    assert.equal((await bridge.claim())?.task_id, task.id);
    const long = '長'.repeat(9000) + 'S6P05END';
    // The summary stays short: only the reply itself is over the limit.
    const done = await bridge.send('/tasks/' + task.id + '/complete',
      { status: 'succeeded', text: long, summary: '很長的答案', engine: 'claude', account: 'personal', model_used: 'sonnet' });
    assert.equal(done.status, 204, done.text);
    const reply = (await t.dmThread('i', mine.id)).find((message) => message.body.startsWith('長'));
    assert.ok(reply);
    assert.ok(reply.body.length <= 8000, String(reply.body.length));
    assert.ok(reply.body.slice(-300).includes('內容過長，完整結果請看工作'), reply.body.slice(-300));
    // The link: the message belongs to the work, and the work holds the whole reply.
    assert.equal(reply.task_id, task.id);
    assert.ok((await t.task('i', task.id)).result?.includes('S6P05END'));
  });

void test(' 「已收到」, the approval card and a permission change are written in the agent direct message, not the 幕僚 one',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner' });
    // A company agent asked by someone who did not create it: the notice must be in the asker's own direct message,
    // never in the creator's one with the same agent.
    const agent = await t.company('a', { position: 'outer' });
    const asked = (await t.askDm('i', agent.id, '寄出週報')).task;
    assert.ok(asked);
    assert.deepEqual(await placesOf(sql`task_id = ${asked.id} and role = 'staff' and body like '已收到%'`),
      [[t.ids.i, agent.id]]);
    const bridge = await t.bridge('i');
    assert.equal((await bridge.claim())?.task_id, asked.id);
    const raised = await bridge.events(asked.id, [{ type: 'action_request', level: 'A3', action: '寄信', detail: '寄給假收件人' }]);
    assert.deepEqual(raised.results.map((result) => result.outcome), ['pending'], raised.text);
    assert.deepEqual(await placesOf(sql`task_id = ${asked.id} and approval_id is not null`), [[t.ids.i, agent.id]]);

    const later = await t.company('a', { position: 'outer' });
    const waiting = (await t.askDm('i', later.id, '稍後執行')).task;
    assert.ok(waiting);
    await t.ok(t.call('a', '/agents/' + later.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
    assert.equal(await bridge.claim(), null);
    assert.deepEqual(await placesOf(sql`tenant_id = ${t.tenantId} and body like '%使用權限已變更%'`), [[t.ids.i, later.id]]);
  });

void test(' after a handoff the result in the direct message names the answering agent as the reader may see it',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner' });
    const first = await t.company('a', { position: 'outer' });
    const helper = await t.company('a', { position: 'outer' });
    const task = (await t.askDm('i', first.id, '請交接')).task;
    assert.ok(task);
    const bridge = await t.bridge('i');
    assert.equal((await bridge.claim())?.task_id, task.id);
    const handed = await bridge.events(task.id,
      [{ type: 'handoff_request', to_agent_id: helper.id, title: '幫忙', instructions: '接手', action_level: 'A0' }]);
    const childId = handed.results[0]?.task_id;
    assert.ok(childId, handed.text);
    await bridge.complete(task.id, '第一棒完成');
    assert.equal((await bridge.claim())?.task_id, childId);
    await bridge.complete(childId, '第二棒結果 S6P05CHAIN');
    const back = (await t.dmThread('i', first.id)).find((message) => message.body.includes('S6P05CHAIN'));
    assert.ok(back);
    await assertNamedPerReader(t, back.id, helper, '/agents/' + first.id + '/direct-messages');
  });

void test(' the 幕僚 line that says an agent finished names it as the reader may see it',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner' });
    const agent = await t.company('a', { position: 'outer' });
    const task = (await t.askDm('i', agent.id, '整理假資料')).task;
    assert.ok(task);
    const bridge = await t.bridge('i');
    assert.equal((await bridge.claim())?.task_id, task.id);
    await bridge.complete(task.id, '整理好了');
    const line = (await t.staffThread('i')).find((message) => message.task_id === task.id && message.body.includes('完成'));
    assert.ok(line);
    await assertNamedPerReader(t, line.id, agent, '/staff/messages');
  });

// (8b) also covers the A3 card line, the 幕僚 summary list and the channel summary. The card line moves to the agent's
// own direct message with (7), where i reads it after losing the agent with (3).
void test(' the line asking to approve an A3 names the agent as the reader may see it',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner' });
    const agent = await t.company('a', { position: 'outer' });
    const task = (await t.askDm('i', agent.id, '寄出假週報')).task;
    assert.ok(task);
    const bridge = await t.bridge('i');
    assert.equal((await bridge.claim())?.task_id, task.id);
    const raised = await bridge.events(task.id, [{ type: 'action_request', level: 'A3', action: '寄信', detail: '寄給假收件人' }]);
    assert.deepEqual(raised.results.map((result) => result.outcome), ['pending'], raised.text);
    const lines = (await sql<{ id: string; agent_id: string | null }>`select id, agent_id from staff_messages
      where tenant_id = ${t.tenantId} and task_id = ${task.id} and approval_id is not null`.execute(world.admin)).rows;
    assert.equal(lines.length, 1);
    const [line] = lines;
    await assertNamedPerReader(t, line.id, agent, line.agent_id ? '/agents/' + line.agent_id + '/direct-messages' : '/staff/messages');
  });

void test(' the 幕僚 summary of several agents names each one as the reader may see it',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner' });
    const one = await t.company('a', { position: 'outer' });
    const two = await t.company('a', { position: 'outer' });
    const asked = await t.askStaff('i', t.mention(one) + ' ' + t.mention(two) + ' 整理假資料');
    assert.equal(asked.tasks.length, 2);
    const bridge = await t.bridge('i');
    for (let n = 0; n < 2; n += 1) {
      const job = await bridge.claim();
      assert.ok(job);
      await bridge.complete(job.task_id, '整理好了');
    }
    const summary = (await t.staffThread('i')).find((message) => message.is_summary);
    assert.ok(summary);
    // Each agent on its own: with only `one` taken away i still reads `two` by name (the first read for `two`), and
    // `two` is stored and hidden the same way.
    await assertNamedPerReader(t, summary.id, one, '/staff/messages');
    await assertNamedPerReader(t, summary.id, two, '/staff/messages');
  });

void test(' a channel result summary names the agent only to readers who may use it, by its current name',
  async () => {
    const t = await world.tenant({ a: 'core', i: 'inner' });
    const agent = await t.company('a', { position: 'outer' });
    const room = await t.channel('i', 'public');
    await t.ok(t.call('i', '/channels/' + room.id + '/messages', { topic: '假資料', body: t.mention(agent) + ' 整理' }), 201);
    const bridge = await t.bridge('i');
    const job = await bridge.claim();
    assert.ok(job);
    // FAKE: internal work, so the channel keeps a detailed summary (confidential work shows a general line only).
    await sql`update agent_tasks set data_level = 'internal' where tenant_id = ${t.tenantId} and id = ${job.task_id}`.execute(world.admin);
    // FAKE: a title without the name. The title is the asker's own words (here with the @), not what (8b) is about.
    await sql`update handoffs h set body = jsonb_set(h.body, '{task,title}', '"整理假資料"') from agent_tasks t
      where t.tenant_id = ${t.tenantId} and t.id = ${job.task_id} and h.tenant_id = t.tenant_id and h.id = t.handoff_id`.execute(world.admin);
    await bridge.complete(job.task_id, '整理好了');
    const stored = (await sql<{ message_id: string; agent_id: string; body: string }>`select message_id, agent_id, body
      from agent_summary_details where tenant_id = ${t.tenantId} and task_id = ${job.task_id}`.execute(world.admin)).rows;
    assert.equal(stored.length, 1);
    const [detail] = stored;
    assert.equal(detail.agent_id, agent.id);
    assert.ok(!detail.body.includes(agent.name), detail.body);
    const shown = async () => {
      const page = await t.ok(t.call('i', '/channels/' + room.id + '/messages?limit=100'), 200) as { items: { id: string }[] };
      const message = page.items.find((item) => item.id === detail.message_id);
      assert.ok(message);
      return JSON.stringify(message);
    };
    const usable = await shown();
    for (const detailed of [agent.name, '整理假資料', '整理好了']) assert.ok(usable.includes(detailed), usable);
    const renamed = '改名後的幫手 ' + agent.id.slice(-6);
    await t.ok(t.call('a', '/agents/' + agent.id, { name: renamed }, 'PATCH'), 200);
    const current = await shown();
    assert.ok(current.includes(renamed) && !current.includes(agent.name), current);
    // Without the agent, a channel reader gets the general line: no name, no id (not even 「@Agent」).
    await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
    const hidden = await shown();
    for (const secret of [agent.name, renamed, agent.id, '整理假資料', '整理好了']) assert.ok(!hidden.includes(secret), hidden);
  });

void test(' after the asker lowered a message to A0, only the asker can widen it, and no A3 card opens before that',
  async () => {
    // a created the company agent and may approve its A3 work; i is the one asking.
    const t = await world.tenant({ a: 'core', i: 'inner' });
    const agent = await t.company('a', { position: 'outer' });
    const desk = async (who: 'a' | 'i') => {
      const bridge = await t.bridge(who);
      // The answer as the server sends it: `reason` (9b) is not in the contract yet, so it is not parsed away.
      const send = async (taskId: string, event: BridgeEvent) => {
        const result = await bridge.events(taskId, [event]);
        assert.equal(result.status, 200, result.text);
        const [answer] = (result.json as { results: { outcome: string; reason?: string }[] }).results;
        return { outcome: answer.outcome, reason: answer.reason };
      };
      return {
        ask: async (extra: object) => {
          const task = (await t.askDm(who, agent.id, '寄出週報', { conversation: 'new', ...extra })).task;
          assert.ok(task);
          assert.equal((await bridge.claim())?.task_id, task.id);
          return task.id;
        },
        act: async (taskId: string, level: 'A1' | 'A3') =>
          (await send(taskId, { type: 'action_request', level, action: '寄信', detail: '寄給假收件人' })).outcome,
        /** An A3 asked above the asker's limit. */
        over: (taskId: string) => send(taskId, { type: 'action_request', level: 'A3', action: '寄信', detail: '寄給假收件人' }),
        raise: async (taskId: string, to: 'A1' | 'A2') =>
          (await send(taskId, { type: 'level_raise_request', to_level: to, reason: '要多做一步' })).outcome,
      };
    };
    const cards = (taskId: string) =>
      t.count(sql`select count(*) as n from approvals where tenant_id = ${t.tenantId} and task_id = ${taskId}`);
    // a really is an approver of this agent: a opens and approves their own A3 card.
    const creator = await desk('a');
    const own = await creator.ask({});
    assert.equal(await creator.act(own, 'A3'), 'pending');
    const ownCard = approvalList.parse(await t.ok(t.call('a', '/approvals?status=pending'), 200)).items[0];
    assert.ok(ownCard);
    await t.ok(t.call('a', '/approvals/' + ownCard.id, { decision: 'approve' }), 200);

    const asker = await desk('i');
    // Control: with the automatic limit the same A3 request opens a card.
    const automatic = await asker.ask({});
    assert.equal(await asker.act(automatic, 'A3'), 'pending');
    assert.equal(await cards(automatic), 1);

    // (9b): a limit the asker set below A2 (here A1, then A0): the A3 is denied with a fixed code and opens no card.
    const refused = { outcome: 'denied', reason: 'cap_exceeded' };
    const atOne = await asker.ask({ advanced: { action_level: 'A1' } });
    assert.deepEqual(await asker.over(atOne), refused);
    assert.equal(await cards(atOne), 0);

    const lowered = await asker.ask({ advanced: { action_level: 'A0' } });
    const raises = async (who: 'a' | 'i') => levelRaiseList
      .parse(await t.ok(t.call(who, dmApiPaths.levelRaises.slice('/api'.length) + '?status=pending'), 200)).items
      .filter((item) => item.task_id === lowered);
    const decide = (id: string) => dmApiPaths.decideLevelRaise(id).slice('/api'.length);
    assert.deepEqual(await asker.over(lowered), refused);
    // Being refused does not open a raise card by itself: the agent has to ask.
    assert.deepEqual(await raises('i'), []);
    assert.equal(await asker.raise(lowered, 'A1'), 'pending');
    const [card] = await raises('i');
    assert.ok(card);
    assert.deepEqual(await raises('a'), []);
    await t.ok(t.call('a', decide(card.id), { decision: 'approve' }), 404);
    // Until i answers, nothing above A0 runs and no A3 card opens.
    assert.equal(await asker.act(lowered, 'A1'), 'denied');
    assert.deepEqual(await asker.over(lowered), refused);
    assert.equal(await cards(lowered), 0);
    await t.ok(t.call('i', decide(card.id), { decision: 'approve' }), 200);
    assert.equal(await asker.act(lowered, 'A1'), 'allowed');
    assert.deepEqual(await asker.over(lowered), refused);
    assert.equal(await cards(lowered), 0);
    // Widened to A2, the highest a raise reaches: the A3 opens its own card, and only i presses it.
    assert.equal(await asker.raise(lowered, 'A2'), 'pending');
    const [wider] = await raises('i');
    assert.ok(wider);
    await t.ok(t.call('i', decide(wider.id), { decision: 'approve' }), 200);
    assert.equal(await asker.act(lowered, 'A3'), 'pending');
    assert.equal(await cards(lowered), 1);
    const approval = approvalList.parse(await t.ok(t.call('i', '/approvals?status=pending'), 200)).items
      .find((item) => item.task_id === lowered);
    assert.ok(approval);
    await t.ok(t.call('a', '/approvals/' + approval.id, { decision: 'approve' }), 404);
    await t.ok(t.call('i', '/approvals/' + approval.id, { decision: 'approve' }), 200);
  });

void test(' a limit the asker chose stays with the work it is handed to', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const first = await t.company('a', { position: 'outer' });
  const helper = await t.company('a', { position: 'outer' });
  const bridge = await t.bridge('i');
  const childA3 = async (extra: object) => {
    const task = (await t.askDm('i', first.id, '請交接', { conversation: 'new', ...extra })).task;
    assert.ok(task);
    assert.equal((await bridge.claim())?.task_id, task.id);
    const handed = await bridge.events(task.id,
      [{ type: 'handoff_request', to_agent_id: helper.id, title: '幫忙', instructions: '接手', action_level: 'A1' }]);
    const childId = handed.results[0]?.task_id;
    assert.ok(childId, handed.text);
    await bridge.complete(task.id, '第一棒完成');
    assert.equal((await bridge.claim())?.task_id, childId);
    const asked = await bridge.events(childId, [{ type: 'action_request', level: 'A3', action: '寄信', detail: '寄給假收件人' }]);
    assert.equal(asked.status, 200, asked.text);
    const [answer] = (asked.json as { results: { outcome: string; reason?: string }[] }).results;
    const cards = await t.count(sql`select count(*) as n from approvals where tenant_id = ${t.tenantId} and task_id = ${childId}`);
    return { outcome: answer.outcome, reason: answer.reason, cards };
  };
  // Control: with the automatic limit a child still never goes above its parent's limit, but nobody chose it.
  assert.deepEqual(await childA3({}), { outcome: 'denied', reason: undefined, cards: 0 });
  assert.deepEqual(await childA3({ advanced: { action_level: 'A1' } }), { outcome: 'denied', reason: 'cap_exceeded', cards: 0 });
});

void test(' after losing an agent its plain-text name in your history reads 「@Agent」', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const task = (await t.askDm('i', agent.id, '自我介紹')).task;
  assert.ok(task);
  const bridge = await t.bridge('i');
  assert.equal((await bridge.claim())?.task_id, task.id);
  await bridge.complete(task.id, '我是 ' + agent.name + '，結果 S6P05PLAIN');
  const before = (await t.dmThread('i', agent.id)).find((message) => message.body.includes('S6P05PLAIN'));
  assert.ok(before?.body.includes(agent.name), before?.body);
  await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
  const after = (await t.dmThread('i', agent.id)).find((message) => message.body.includes('S6P05PLAIN'));
  assert.ok(after);
  assert.ok(!after.body.includes(agent.name) && after.body.includes('@Agent'), after.body);
});
