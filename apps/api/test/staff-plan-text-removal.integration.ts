import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { staffPlanRecord } from '@brain-ripple/contracts/a2a';
import { taskRemovedLabel as label } from '@brain-ripple/contracts/dm';
import { clearAlreadyRemoved, removeAsBefore, rolledBack } from './removed-text.ts';
import { startWorld } from './s6p-08-world.ts';
import { cleared, planCompany } from './staff-plan-world.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
const company = () => planCompany(world);
before(async () => {
  world = await startWorld('staff-plan-text', { orchestration: { staffAiPlan: true } });
});
after(async () => { await world.close(); });

void test('removing a plan task\'s output clears the words of the plan and of the work it sent out, and keeps the row', async () => {
  const f = await company();
  const { requestId, taskId, texts, words } = await f.planned();
  const [before, work] = [await f.plan(requestId), await f.sent(requestId)];
  assert.deepEqual([before.status, before.summary, work.length], ['dispatched', words.summary, 2]);
  assert.deepEqual(work.map((task) => task.instructions).sort(), [...words.parts].sort());
  for (const text of words.parts) assert.deepEqual((await f.tablesWith(text)).filter((name) => ['handoffs', 'staff_plans'].includes(name)),
    ['handoffs', 'staff_plans']);

  await f.remove(taskId);
  for (const text of texts) assert.deepEqual(await f.tablesWith(text), [], text);
  // request_id and status say that a plan sent this work out: without them it would read as asked for by a person directly.
  assert.deepEqual(await f.plan(requestId), cleared(before));
  assert.deepEqual(await f.sent(requestId), work.map((task) => ({ ...task, title: label, instructions: label })), 'the work goes on');
  const pages = [];
  for (const path of ['/staff/plans', '/staff/plans/' + before.id, '/staff/messages', ...work.map((task) => '/tasks/' + task.id)]) {
    const answer = await f.t.call('kai', path);
    assert.equal(answer.status, 200, path + ' ' + answer.text);
    pages.push(answer.text);
  }
  for (const text of texts) assert.ok(!pages.join('\n').includes(text), text + ' is still read');
  const shown = staffPlanRecord.parse(await f.t.ok(f.t.call('kai', '/staff/plans/' + before.id), 200));
  assert.deepEqual([shown.summary, shown.items.map((item) => item.instructions), [...shown.task_ids].sort()],
    [label, [label, label], work.map((task) => task.id).sort()]);
});

void test('a plan that waits for its owner sends nothing out after its output is removed; it can still be cancelled', async () => {
  const f = await company();
  const { requestId, taskId, texts } = await f.planned('A3');
  const before = await f.plan(requestId);
  assert.equal(before.status, 'proposed');
  await f.remove(taskId);
  for (const text of texts) assert.deepEqual(await f.tablesWith(text), [], text);
  const refused = await f.t.call('kai', '/staff/plans/' + before.id + '/confirm', {});
  assert.equal(refused.status, 409, refused.text);
  assert.deepEqual([await f.plan(requestId), await f.sent(requestId)], [cleared(before), []]);
  const cancelled = await f.t.call('kai', '/staff/plans/' + before.id + '/cancel', {});
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal((await f.plan(requestId)).status, 'cancelled');
});

void test('the title in a channel summary and the question kept for the knowledge base go with the plan', async () => {
  const f = await company();
  const [first, second] = [await f.ask(), await f.ask()];
  const [mine, other] = [await f.answer(first), await f.answer(second)];
  const room = await f.t.channel('kai', 'private');
  const agentId = (await f.plan(mine.requestId)).items[0].agent_id;
  const posted = async (requestId: string) => {
    const task = (await f.sent(requestId))[0];
    const messageId = 'msg_' + randomUUID();
    await world.admin.transaction().execute(async (tx) => {
      await sql`update channels set last_seq = last_seq + 1 where id = ${room.id}`.execute(tx);
      await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
        select ${messageId}, ${f.t.tenantId}, ${room.id}, last_seq, 'general', '幕僚工作狀態已更新。', ${f.t.ids.kai}, 'agent_summary'
        from channels where id = ${room.id}`.execute(tx);
      await sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body, task_id)
        values (${f.t.tenantId}, ${messageId}, ${agentId}, ${'@文案助理 已派工：' + task.title}, ${task.id})`.execute(tx);
      await sql`insert into kb_unanswered_questions (tenant_id, task_id, asker_id, question, question_sha256)
        values (${f.t.tenantId}, ${task.id}, ${f.t.ids.kai}, ${task.instructions}, ${'0'.repeat(64)})`.execute(tx);
    });
    return { task, kept: async () => (await sql<{ summary: string; questions: string[] }>`select
      (select body from agent_summary_details where message_id = ${messageId}) as summary,
      array(select question from kb_unanswered_questions where tenant_id = ${f.t.tenantId} and task_id = ${task.id}) as questions`
      .execute(world.admin)).rows[0] };
  };
  const [gone, untouched] = [await posted(mine.requestId), await posted(other.requestId)];
  await f.remove(mine.taskId);
  assert.deepEqual(await gone.kept(), { summary: '@文案助理 已派工：' + label, questions: [] });
  assert.deepEqual(await untouched.kept(),
    { summary: '@文案助理 已派工：' + untouched.task.title, questions: [untouched.task.instructions] });
});

void test('only work of the plan\'s own request is cleared, whatever task id its parts name', async () => {
  const f = await company();
  // Both are taken before either is answered: what a plan sends out waits for the same Bridge.
  const [first, second] = [await f.ask(), await f.ask()];
  const [mine, other] = [await f.answer(first), await f.answer(second)];
  const theirs = await f.sent(other.requestId);
  const untouched = await f.plan(other.requestId);
  await sql`update staff_plans set items = items || jsonb_build_array(jsonb_set(items->0, '{task_id}', ${JSON.stringify(theirs[0].id)}::jsonb))
    where tenant_id = ${f.t.tenantId} and request_id = ${mine.requestId}`.execute(world.admin);
  await f.remove(mine.taskId);
  for (const text of mine.texts) assert.deepEqual(await f.tablesWith(text), [], text);
  assert.deepEqual([await f.sent(other.requestId), await f.plan(other.requestId)], [theirs, untouched]);
});

void test('a plan whose output was removed before this was added is cleared by the migration', async () => {
  const f = await company();
  const { requestId, taskId, texts } = await f.planned();
  const [before, work] = [await f.plan(requestId), await f.sent(requestId)];
  await rolledBack(world.admin, async (tx) => {
    await removeAsBefore(tx, { tenantId: f.t.tenantId, userId: f.t.ids.kai }, taskId);
    for (const text of texts) assert.notDeepEqual(await f.tablesWith(text, tx), [], text + ' was left');
    await clearAlreadyRemoved(tx);
    for (const text of texts) assert.deepEqual(await f.tablesWith(text, tx), [], text);
    assert.deepEqual(await f.plan(requestId, tx), cleared(before));
    assert.deepEqual(await f.sent(requestId, tx), work.map((task) => ({ ...task, title: label, instructions: label })));
  });
});
