import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { approvalList } from '@brain-ripple/contracts/a2a';
import { messageRecord, messageRemovalRecord } from '@brain-ripple/contracts/chat';
import { agentConversationList, agentConversationRecord } from '@brain-ripple/contracts/sidebar';
import { sql } from 'kysely';
import { startWorld } from './s6p-08-world.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
before(async () => { world = await startWorld('s6p255'); });
after(async () => { await world.close(); });

const dmReceipt = '已收到一項 Agent 私訊工作。';
const channelReceipt = '已收到一項頻道 Agent 工作。';

type World = Awaited<ReturnType<typeof world.tenant<'a' | 'b' | 'i'>>>;
const tenant = () => world.tenant({ a: 'core', b: 'core', i: 'inner' });
/** i's Agent list entry of `agentId`; null = their 幕僚. */
async function entryOf(t: World, agentId: string | null) {
  const list = agentConversationList.parse(await t.ok(t.call('i', '/agent-conversations'), 200)).items;
  const entry = list.find((item) => agentId === null ? item.staff : item.agent_id === agentId);
  assert.ok(entry, JSON.stringify(list));
  return entry;
}
const unreadOf = async (t: World, agentId: string | null) => (await entryOf(t, agentId)).unread;
const previewOf = async (t: World, agentId: string | null) => (await entryOf(t, agentId)).last_message?.preview;
async function ask(t: World, agentId: string, body: string) {
  const { task } = await t.askDm('i', agentId, body);
  assert.ok(task);
  return task;
}
async function claimed(t: World) {
  const bridge = await t.bridge('i');
  return { ...bridge, async take(taskId: string) { assert.equal((await bridge.claim())?.task_id, taskId); } };
}

void test('until the Agent answers, its row shows my own message and no number; the answer takes both', async () => {
  const t = await tenant();
  const agent = await t.company('a', { position: 'outer' });
  const bridge = await claimed(t);
  const live = await t.connect('i');
  const pushed = () => live.frames.flatMap((frame) => frame.type === 'agent_conversation.changed'
    && frame.conversation.agent_id === agent.id ? [frame.conversation] : []);

  const task = await ask(t, agent.id, '整理假資料');
  const thread = await t.dmThread('i', agent.id);
  const mine = thread.find((message) => message.role === 'user');
  assert.ok(mine);
  // The line itself is still in the conversation, as it was, and the API does not tell that it is a receipt.
  const receipt = thread.find((message) => message.body === dmReceipt);
  assert.ok(receipt, JSON.stringify(thread));
  const raw = await t.call('i', '/agents/' + agent.id + '/direct-messages');
  assert.ok(raw.text.includes(dmReceipt) && !raw.text.includes('"receipt"'), raw.text);

  const waiting = await entryOf(t, agent.id);
  assert.deepEqual([waiting.last_message, waiting.unread, waiting.unread_more],
    [{ id: mine.id, role: 'user', preview: '整理假資料', created_at: mine.created_at }, 0, false]);
  // The open list hears the same, also from the push that follows the receipt.
  await t.until(() => Promise.resolve(live.frames.some((frame) => frame.type === 'staff_message.created'
    && frame.message.id === receipt.id) && pushed().length >= 2), 'both pushes');
  for (const entry of pushed()) assert.deepEqual(entry, waiting);

  await bridge.take(task.id);
  await bridge.complete(task.id, '整理好了');
  const answered = await entryOf(t, agent.id);
  assert.deepEqual([answered.last_message?.role, answered.last_message?.preview, answered.unread], ['staff', '整理好了', 1]);
  await t.until(() => Promise.resolve(pushed().some((entry) => entry.last_message?.preview === '整理好了' && entry.unread === 1)),
    'the answer pushed');

  // Reading goes to the end of the thread, past a receipt too.
  await ask(t, agent.id, '再一件');
  const read = agentConversationRecord.parse(await t.ok(t.call('i', '/agent-conversations/' + agent.id + '/read', {}), 200));
  assert.deepEqual([read.unread, read.last_message?.preview], [0, '再一件']);
});

void test('asking an Agent in a channel does not make my 幕僚 unread; its result does', async () => {
  const t = await tenant();
  const agent = await t.company('a', { position: 'outer' });
  const bridge = await claimed(t);
  const room = await t.channel('i', 'public');
  const before = await entryOf(t, null);
  await t.ok(t.call('i', '/channels/' + room.id + '/messages', { topic: '假資料', body: t.mention(agent) + ' 整理' }), 201);
  assert.equal((await t.staffThread('i')).filter((message) => message.body === channelReceipt).length, 1, 'still in the 幕僚 thread');
  assert.deepEqual(await entryOf(t, null), before);
  const taken = await bridge.claim();
  assert.ok(taken);
  await bridge.complete(taken.task_id, '整理好了');
  assert.equal(await unreadOf(t, null), before.unread + 1);
});

void test('a card to approve, a decision, approved work and a failure still count and show', async () => {
  const t = await tenant();
  const agent = await t.company('a', { position: 'outer' });
  const bridge = await claimed(t);

  const approval = await ask(t, agent.id, '寄出週報');
  await bridge.take(approval.id);
  const raised = await bridge.events(approval.id, [{ type: 'action_request', level: 'A3', action: '寄信', detail: '寄給假收件人' }]);
  assert.deepEqual(raised.results.map((result) => result.outcome), ['pending'], raised.text);
  assert.equal(await unreadOf(t, agent.id), 1);
  assert.match(await previewOf(t, agent.id) ?? '', /要執行需要你核准的動作（A3）：寄信/);
  const card = approvalList.parse(await t.ok(t.call('i', '/approvals?status=pending'), 200)).items
    .find((item) => item.task_id === approval.id);
  assert.ok(card);
  await t.ok(t.call('i', '/approvals/' + card.id, { decision: 'approve', via: 'button' }), 200);
  await bridge.complete(approval.id, '寄好了');
  assert.deepEqual([await unreadOf(t, agent.id), await previewOf(t, agent.id)], [2, '寄好了']);

  const decision = await ask(t, agent.id, '安排兩件事');
  await bridge.take(decision.id);
  const asked = await bridge.events(decision.id, [{ type: 'decision_request', question: '先做哪一個？',
    options: [{ id: 'first', label: '先做 A' }, { id: 'second', label: '先做 B' }],
    recommended: { option_id: 'first', reason: 'A 比較快' }, risk: '選 B 會晚一天' }]);
  assert.deepEqual(asked.results.map((result) => result.outcome), ['pending'], asked.text);
  assert.equal(await unreadOf(t, agent.id), 3);
  assert.match(await previewOf(t, agent.id) ?? '', /這件工作需要你做個決定：先做哪一個？/);

  const other = await t.company('a', { position: 'outer' });
  const failing = await ask(t, other.id, '會失敗的工作');
  await bridge.take(failing.id);
  const failed = await bridge.send('/tasks/' + failing.id + '/complete', { status: 'failed', error_kind: 'other', text: '沒有寫成',
    summary: '', engine: 'claude', account: 'personal', model_used: 'sonnet' });
  assert.equal(failed.status, 204, failed.text);
  const after = await entryOf(t, other.id);
  assert.equal(after.unread, 1);
  assert.equal(after.last_message?.role, 'staff');
  assert.notEqual(after.last_message.preview, dmReceipt);
});

void test('an Agent that answers with the words of the receipt is still unread and shown', async () => {
  const t = await tenant();
  const agent = await t.company('a', { position: 'outer' });
  const bridge = await claimed(t);
  const task = await ask(t, agent.id, '請照念一句');
  await bridge.take(task.id);
  await bridge.complete(task.id, dmReceipt);
  const answer = (await t.dmThread('i', agent.id)).filter((message) => message.body === dmReceipt).at(-1);
  const entry = await entryOf(t, agent.id);
  assert.deepEqual([entry.last_message?.id, entry.last_message?.preview, entry.unread], [answer?.id, dmReceipt, 1]);
});

void test('after a removal the row shows the rewritten line, not the receipt that came after it', async () => {
  const t = await tenant();
  const agent = await t.company('a', { position: 'outer' });
  const bridge = await claimed(t);
  const room = await t.channel('i', 'public');
  const post = async (body: string) => messageRecord.parse(await t.ok(t.call('i', '/channels/' + room.id + '/messages',
    { topic: '假資料', body: t.mention(agent) + ' ' + body }), 201));
  const first = await post('S6P255SECRET');
  const taken = await bridge.claim();
  assert.ok(taken);
  await bridge.complete(taken.task_id, '整理好了');
  const before = await entryOf(t, null);
  assert.ok(before.last_message, JSON.stringify(before));
  assert.ok(before.last_message.preview.includes('S6P255SECRET'), before.last_message.preview);
  await post('下一件');
  assert.equal((await t.staffThread('i')).at(-1)?.body, channelReceipt);
  assert.deepEqual(await entryOf(t, null), before);

  const request = messageRemovalRecord.parse(await t.ok(t.call('a', '/messages/' + first.id + '/removal', { reason: 'credential' }), 201));
  await t.ok(t.call('b', '/message-removals/' + request.id + '/decision', { decision: 'confirm' }), 200);
  const removed = await entryOf(t, null);
  assert.equal(removed.last_message?.id, before.last_message.id);
  assert.ok(removed.last_message.preview.includes('已由管理員移除') && !removed.last_message.preview.includes('S6P255SECRET'),
    removed.last_message.preview);
});

void test('only a line of the staff side can be a receipt, and older lines are none', async () => {
  const t = await tenant();
  const insert = (id: string, role: 'user' | 'staff', receipt?: boolean) => receipt === undefined
    ? sql`insert into staff_messages (id, tenant_id, owner_id, role, body) values (${id}, ${t.tenantId}, ${t.ids.i}, ${role}, ${dmReceipt})`
    : sql`insert into staff_messages (id, tenant_id, owner_id, role, body, receipt)
        values (${id}, ${t.tenantId}, ${t.ids.i}, ${role}, ${dmReceipt}, ${receipt})`;
  const id = 'stm_s6p255_' + t.ids.i.slice(-8);
  await assert.rejects(insert(id + '_u', 'user', true).execute(world.admin), /staff_messages_receipt/);
  const before = await unreadOf(t, null);
  await insert(id + '_s', 'staff').execute(world.admin);
  assert.equal(await unreadOf(t, null), before + 1);
});
