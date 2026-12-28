// When a task first ran (started_at) and when its Agent last reported a step (last_step_at), as the person who asked reads
// them: alone, in the list, in the answers to a message, a follow-up and a cancel, and in the live notice. The step the
// server adds for an archived channel is in rls-archived-channel, a hidden Agent and another workspace in task-timeline, a
// removed output in task-removal. Fake people and Bridges driven by hand; no AI engine, no keys.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { taskList, taskRecord } from '@brain-ripple/contracts/a2a';
import type { AgentTask } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { dmApiPaths, instructionResult } from '@brain-ripple/contracts/dm';
import { readTaskRow, toTask } from '../src/orchestration.ts';
import { maskTasks } from '../src/task-timeline.ts';
import { settled } from './fga-test.ts';
import {
  access, admin, api, both, call, card, claim, complete, connect, events, expectError, fixtures, heartbeat, orchestrator, people,
  rawBridge, scope, send, sleep, task, tenantId, unique, waitUntil,
} from './dm-world.ts';

const timesOf = ({ started_at, last_step_at }: AgentTask) => ({ started_at, last_step_at });

/** Carol's task as she reads it, the same alone and in her list. */
async function times(id: string) {
  const alone = timesOf(await task('carol', id));
  const listed = taskList.parse((await call('carol', '/tasks?limit=100')).json).items.find((item) => item.id === id);
  assert.ok(listed, 'the list has the task');
  assert.deepEqual(timesOf(listed), alone, 'the list and the single read say the same');
  return alone;
}

/** What the database has: the first start, the row's own last change, and each step's time, oldest first. */
async function stored(id: string) {
  const row = (await sql<{ first_claimed_at: Date | null; updated_at: Date }>`select first_claimed_at, updated_at from agent_tasks
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows.at(0);
  assert.ok(row);
  const steps = (await sql<{ created_at: Date }>`select created_at from task_events where tenant_id = ${tenantId}
    and task_id = ${id} and type = 'step' order by id`.execute(admin)).rows.map((step) => step.created_at.toISOString());
  return { start: row.first_claimed_at?.toISOString() ?? null, updated: row.updated_at.toISOString(), steps };
}

void test('while a task waits both times are null; once it runs it has its start and no step yet', async () => {
  const bridge = await rawBridge('carol');
  const { task: sent } = await send('carol', fixtures.carolsOwn.id, unique('整理備忘錄'));
  const none = { started_at: null, last_step_at: null };
  assert.deepEqual(timesOf(sent), none, 'the answer to the message');
  assert.deepEqual(await times(sent.id), none);
  await sleep(20);
  await claim(bridge.token, sent.id);
  const running = await times(sent.id);
  const { start } = await stored(sent.id);
  assert.ok(start && Date.parse(start) > Date.parse(sent.created_at), 'the wait is not counted');
  assert.deepEqual(running, { started_at: start, last_step_at: null });
  await complete(bridge.token, sent.id, '好了');
  assert.deepEqual(await times(sent.id), running, 'the end of the task moves neither');
  await bridge.retire();
});

void test('each step an Agent reports moves the time of the last step; text does not, and the start stays', async () => {
  const bridge = await rawBridge('carol');
  const { id } = (await send('carol', fixtures.carolsOwn.id, unique('寫週報'))).task;
  await claim(bridge.token, id);
  const { started_at } = await times(id);
  await sleep(20);
  await events(bridge.token, id, [{ type: 'step', label: '讀取檔案' }]);
  const first = await times(id);
  const one = await stored(id);
  assert.deepEqual(first, { started_at, last_step_at: one.steps[0] });
  assert.notEqual(first.last_step_at, one.updated, 'a step does not touch updated_at');
  await sleep(20);
  await events(bridge.token, id, [{ type: 'text_delta', text: '第一段。' }, { type: 'text', text: '第二段。' }]);
  assert.deepEqual(await times(id), first, 'text moves neither');
  await sleep(20);
  await events(bridge.token, id, [{ type: 'step', label: '整理重點' }]);
  const second = await times(id);
  assert.deepEqual(second, { started_at, last_step_at: (await stored(id)).steps[1] });
  assert.ok(first.last_step_at && second.last_step_at && Date.parse(second.last_step_at) > Date.parse(first.last_step_at));
  await complete(bridge.token, id, '第一段。第二段。');
  await bridge.retire();
});

void test('a task that waits again and runs again keeps its first start', async () => {
  const bridge = await rawBridge('carol', both);
  const { id } = (await send('carol', fixtures.carolsOwn.id, unique('整理需求'))).task;
  await claim(bridge.token, id);
  await events(bridge.token, id, [{ type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' },
    { type: 'step', label: '讀取需求' }]);
  const first = await times(id);
  assert.ok(first.started_at && first.last_step_at);
  // Codex takes a follow-up by starting over: the task goes back to waiting.
  const added = instructionResult.parse((await call('carol', api(dmApiPaths.instructions(id)), { body: '加上時程' })).json);
  assert.equal(added.delivery, 'restart');
  assert.notEqual(added.task.status, 'running');
  assert.deepEqual(timesOf(added.task), first, 'the answer to the follow-up');
  await heartbeat(bridge.token, [id], both);
  await heartbeat(bridge.token, [], both);
  await sleep(20);
  await claim(bridge.token, id);
  assert.deepEqual(await times(id), first, 'it runs again');
  await complete(bridge.token, id, '含時程');
  await bridge.retire();
});

void test('the live notice and the answer to a cancel say the same times as the task read alone', async () => {
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  await asker.ready;
  const { id } = (await send('carol', fixtures.carolsOwn.id, unique('列出日期'))).task;
  await claim(bridge.token, id);
  await events(bridge.token, id, [{ type: 'step', label: '讀取行事曆' }]);
  const read = await times(id);
  assert.ok(read.started_at && read.last_step_at);
  const pushed = await waitUntil(() => asker.frames.flatMap((frame) => frame.type === 'task.updated' && frame.task.id === id
    && frame.task.last_step_at ? [frame.task] : []).at(0), 5000, 'the notice of the step');
  assert.deepEqual(timesOf(pushed), read);
  const cancelled = await call('carol', '/tasks/' + id + '/cancel', {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  assert.deepEqual(timesOf(taskRecord.parse(cancelled.json)), read);
  await heartbeat(bridge.token, []);
  await bridge.retire();
  // A stopped run holds up a new pairing for 10 more seconds; the tests after this one pair at once.
  await sql`update agent_tasks set finished_at = finished_at - interval '11 seconds' where id = ${id}`.execute(admin);
});

void test('nobody but the person who asked gets the times of a task: for others the fields are absent', async () => {
  const bridge = await rawBridge('carol');
  const { id } = (await send('carol', fixtures.carolsOwn.id, unique('整理名單'))).task;
  await claim(bridge.token, id);
  await events(bridge.token, id, [{ type: 'step', label: '讀取名單' }]);
  // Bob is an admin: someone else's task is not his to read.
  await expectError(call('bob', '/tasks/' + id), 404);
  const carol = { tenantId, userId: people.carol.id };
  const bob = { tenantId, userId: people.bob.id };
  const row = await orchestrator.run(carol, (tx) => readTaskRow(tx, carol, id));
  assert.ok(row?.first_claimed_at);
  const own = (await orchestrator.run(carol, (tx) => maskTasks(tx, carol, access, [toTask(row, carol)]))).at(0);
  assert.ok(own?.started_at && own.last_step_at);
  // Wherever the same task is shown to someone else, neither field is there, not even as null.
  const shown = (await orchestrator.run(bob, (tx) => maskTasks(tx, bob, access, [toTask(row, bob)]))).at(0);
  assert.ok(shown);
  assert.deepEqual(['started_at' in shown, 'last_step_at' in shown], [false, false]);
  await complete(bridge.token, id, '好了');
  await bridge.retire();
});

void test('only the person who asked reads whether they chose the action limit, and the skill they named', async () => {
  const carol = { tenantId, userId: people.carol.id };
  const bob = { tenantId, userId: people.bob.id };
  const automatic = (await send('carol', fixtures.carolsOwn.id, unique('整理名單'))).task;
  const lowered = (await send('carol', fixtures.carolsOwn.id, unique('只看名單'), { advanced: { action_level: 'A0' } })).task;
  for (const [sent, chosen] of [[automatic, false], [lowered, true]] as const) {
    assert.deepEqual([sent.action_level_chosen, sent.skill_id], [chosen, null], 'the answer to the message');
    const read = await task('carol', sent.id);
    assert.deepEqual([read.action_level_chosen, read.skill_id], [chosen, null], 'the task read alone');
    const row = await orchestrator.run(carol, (tx) => readTaskRow(tx, carol, sent.id));
    assert.ok(row);
    // For anyone else neither field is there, not even as false or null.
    const shown = toTask(row, bob);
    assert.deepEqual(['action_level_chosen' in shown, 'skill_id' in shown], [false, false]);
    assert.equal((await call('carol', '/tasks/' + sent.id + '/cancel', {})).status, 200);
  }
});

void test('a step of a cloud run counts as one of its Agent', async (t) => {
  const made = await call('carol', '/agents', { kind: 'personal', name: unique('雲端').slice(0, 60), system_prompt: '你是測試 Agent。',
    runtime: 'cloud', model: { engine: 'claude', model: '' }, scope, capability: card });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  await settled(admin, tenantId);
  const { id } = (await send('carol', agentDetail.parse(made.json).id, unique('[慢] 整理清單'))).task;
  t.after(() => call('carol', '/tasks/' + id + '/cancel', {}));
  const start = await waitUntil(async () => {
    const now = await stored(id);
    return now.steps.length > 0 ? now.start : undefined;
  }, 10_000, 'a step of the cloud run');
  assert.ok(start);
  const read = await task('carol', id);
  assert.ok(read.last_step_at, 'the step counts');
  assert.ok((await stored(id)).steps.includes(read.last_step_at));
  assert.equal(read.started_at, start);
});
