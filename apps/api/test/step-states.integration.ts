import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { channelRecord, messageRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths, taskStreamPage } from '@brain-ripple/contracts/dm';
import { withSession } from '../src/db.ts';
import {
  admin, agent, api, bridgeCall, call, claim, complete, connect, db, events, expectError, fixtures, heartbeat, orchestrator,
  people, rawBridge, send, sleep, task, tenantId, unique, waitUntil,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { clearOfTheHour } from './hour-edge.ts';

type StateEvent = Extract<BridgeEvent, { type: 'step_state' }>;
const stepId = (n: number) => 'stp_' + String(n).padStart(16, '0');
const step = (n: number, label = '步驟 ' + String(n)): BridgeEvent => ({ type: 'step', label, step_id: stepId(n) });
const state = (n: number, how: Omit<StateEvent, 'type' | 'step_id'>): StateEvent => ({ type: 'step_state', step_id: stepId(n), ...how });

/** A task this Bridge runs, for the person whose Bridge it is. */
async function started(who: Who, token: string, agentId: string) {
  const sent = await send(who, agentId, '整理一下');
  await claim(token, sent.task.id);
  return sent.task.id;
}

/** Everything stored for a task, as the database has it. */
const stored = async (taskId: string) => (await sql<{ type: string; seq: number | null; payload: Record<string, unknown> }>`
  select type, seq, payload from task_events where task_id = ${taskId} order by id`.execute(admin)).rows;
/** Its states only, without the Bridge's id. */
const states = async (taskId: string) => (await stored(taskId)).filter((row) => row.payload.type === 'step_state')
  .map(({ payload }) => Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'type' && key !== 'bridge_id')));
const lastSeq = async (taskId: string) => (await sql<{ stream_seq: number }>`select stream_seq from agent_tasks
  where id = ${taskId}`.execute(admin)).rows[0].stream_seq;

const catchUp = async (who: Who, taskId: string, query = '') => {
  const { status, json } = await call(who, api(dmApiPaths.events(taskId)) + query);
  assert.equal(status, 200, JSON.stringify(json));
  return taskStreamPage.parse(json);
};
/** The steps of the whole page: what each one is now. */
const shown = async (who: Who, taskId: string) => (await catchUp(who, taskId)).items.flatMap((item) => item.type === 'step'
  ? [{ label: item.label, state: item.state, reason: item.reason, waiting_for: item.waiting_for, approval_id: item.approval_id }] : []);
const is = (label: string, now: Partial<Omit<StateEvent, 'type' | 'step_id'>> = {}) =>
  ({ label, state: undefined, reason: undefined, waiting_for: undefined, approval_id: undefined, ...now });

const framesOf = (watcher: ReturnType<typeof connect>, taskId: string) => watcher.frames.filter((frame) =>
  (frame.type === 'task.step' || frame.type === 'task.step_state' || frame.type === 'task.text_delta') && frame.task_id === taskId);

/** An A3 card of a running task of Alice's own Agent, which waits for her. */
async function asksForMail(token: string, taskId: string) {
  const [asked] = await events(token, taskId, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '週報' }]);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  assert.ok(asked.approval_id);
  return asked.approval_id;
}
/** She says yes, and the Bridge that runs these tasks hears it. */
async function approve(token: string, card: string, taskIds: string[]) {
  assert.equal((await call('alice', '/approvals/' + card, { decision: 'approve' })).status, 200);
  assert.ok((await heartbeat(token, taskIds)).approvals.some((answer) => answer.approval_id === card));
}

void test('the heartbeat tells the Bridge that this service takes the states of steps', async () => {
  const bridge = await rawBridge('carol');
  assert.equal((await heartbeat(bridge.token, [])).step_state_protocol, 1);
  await bridge.retire();
});

void test('what happened while the asker was away is on the step itself, whatever part of the page they ask for', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [
    step(1), { type: 'text_delta', text: '第一段' }, state(1, { state: 'waiting', waiting_for: 'decision' }),
    step(2), state(1, { state: 'failed', reason: 'tool_error' }), { type: 'text_delta', text: '第二段' },
  ]);
  const at = new Date(Date.now() - 60_000);
  await sql`update task_events set created_at = ${at} where task_id = ${id} and seq = 5`.execute(admin);

  const whole = await catchUp('carol', id);
  assert.deepEqual(whole.items.map((item) => [item.seq, item.type]), [[1, 'step'], [2, 'text_delta'], [4, 'step'], [6, 'text_delta']]);
  assert.equal(whole.has_more, false);
  const [first, , second] = whole.items;
  assert.ok(first.type === 'step' && second.type === 'step');
  assert.deepEqual({ ...first, at: null }, { type: 'step', seq: 1, label: '步驟 1', at: null, step_id: stepId(1), state: 'failed',
    reason: 'tool_error', state_at: at.toISOString(), state_seq: 5 });
  // No state yet: it runs since it began.
  assert.deepEqual(second, { type: 'step', seq: 4, label: '步驟 2', at: second.at, step_id: stepId(2), state: 'running',
    state_at: second.at, state_seq: 4 });

  // The latest state counts, also when it is after the last item of the page.
  const cut = await catchUp('carol', id, '?limit=1');
  assert.deepEqual(cut, { items: [first], has_more: true });
  assert.deepEqual((await catchUp('carol', id, '?after=2&limit=1')).items, [second]);
  await complete(bridge.token, id, '第一段第二段');
  await bridge.retire();
});

void test('states are no items of the page: they fill no place in it and do not say that there is more', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1), state(1, { state: 'waiting', waiting_for: 'takeover' }), state(1, { state: 'running' }),
    step(2), state(1, { state: 'done' }), state(2, { state: 'done' })]);
  const page = await catchUp('carol', id, '?limit=2');
  assert.deepEqual(page.items.map((item) => item.seq), [1, 4]);
  assert.equal(page.has_more, false);
  assert.deepEqual(await catchUp('carol', id, '?after=4'), { items: [], has_more: false });
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a state is pushed to the asker as an event of its own, and to nobody else', async () => {
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  const owner = connect('alice');
  const other = connect('erin');
  await Promise.all([asker.ready, owner.ready, other.ready]);
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1), state(1, { state: 'waiting', waiting_for: 'approval' }),
    state(1, { state: 'denied', reason: 'rejected' })]);
  // What is missing shows in the comparison, not as a wait that ran out.
  await waitUntil(() => framesOf(asker, id).length >= 3 ? true : undefined, 5000).catch(() => undefined);
  const frames = framesOf(asker, id).sort((left, right) => ('seq' in left && 'seq' in right ? left.seq - right.seq : 0));
  assert.deepEqual(frames.map((frame) => 'at' in frame ? { ...frame, at: null } : frame), [
    { type: 'task.step', task_id: id, seq: 1, label: '步驟 1', step_id: stepId(1) },
    { type: 'task.step_state', task_id: id, seq: 2, step_id: stepId(1), state: 'waiting', waiting_for: 'approval', at: null },
    { type: 'task.step_state', task_id: id, seq: 3, step_id: stepId(1), state: 'denied', reason: 'rejected', at: null },
  ]);
  await sleep(300);
  // Neither the Agent's owner nor anyone else.
  for (const watcher of [owner, other]) assert.deepEqual(framesOf(watcher, id), []);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('only the asker reads the states on the catch-up page', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1), state(1, { state: 'done' })]);
  assert.deepEqual(await shown('carol', id), [is('步驟 1', { state: 'done' })]);
  await expectError(call('alice', api(dmApiPaths.events(id))), 404);
  await expectError(call('erin', api(dmApiPaths.events(id))), 404);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('an older Bridge sends steps without an id: they have no state, so nobody is told that they are done', async () => {
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  await asker.ready;
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [{ type: 'step', label: '讀取檔案' }]);
  await waitUntil(() => framesOf(asker, id).length > 0 ? true : undefined, 5000, 'the step');
  assert.deepEqual(framesOf(asker, id), [{ type: 'task.step', task_id: id, seq: 1, label: '讀取檔案' }]);
  await complete(bridge.token, id, '好');
  const [item] = (await catchUp('carol', id)).items;
  assert.deepEqual(item, { type: 'step', seq: 1, label: '讀取檔案', at: item.at });
  await bridge.retire();
});

void test('a state is stored as a row of type step that has codes and ids only', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1), state(1, { state: 'waiting', waiting_for: 'decision' }),
    state(1, { state: 'interrupted', reason: 'taken_over' })]);
  const rows = await stored(id);
  const by = { bridge_id: rows[0].payload.bridge_id };
  assert.deepEqual(rows, [
    { type: 'step', seq: 1, payload: { type: 'step', label: '步驟 1', step_id: stepId(1), ...by } },
    { type: 'step', seq: 2, payload: { type: 'step_state', step_id: stepId(1), state: 'waiting', waiting_for: 'decision', ...by } },
    { type: 'step', seq: 3, payload: { type: 'step_state', step_id: stepId(1), state: 'interrupted', reason: 'taken_over', ...by } },
  ]);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a state with a label or any other text is refused, and nothing of its request is stored', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1)]);
  const before = await stored(id);
  for (const extra of [{ label: 'FAKE 工具說的話' }, { text: 'FAKE 工具說的話' }, { error: 'FAKE 工具說的話' }, { path: '/FAKE/路徑' }]) {
    const answer = await bridgeCall(bridge.token, '/tasks/' + id + '/events',
      { events: [step(2), { ...state(1, { state: 'failed', reason: 'tool_error' }), ...extra }] });
    assert.equal(answer.status, 400, JSON.stringify([extra, answer.json]));
  }
  assert.deepEqual(await stored(id), before);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a state for a step of another task changes neither task, also when both use the same id', async () => {
  const bridge = await rawBridge('carol');
  const one = await started('carol', bridge.token, fixtures.team.id);
  const two = await started('carol', bridge.token, fixtures.carolsOwn.id);
  await events(bridge.token, one, [step(1)]);
  await events(bridge.token, two, [step(2)]);
  const before = [await stored(one), await stored(two)];
  await events(bridge.token, two, [state(1, { state: 'failed', reason: 'tool_error' })]);
  assert.deepEqual([await stored(one), await stored(two)], before);
  assert.deepEqual(await shown('carol', one), [is('步驟 1', { state: 'running' })]);

  await events(bridge.token, two, [step(1, '另一件的步驟'), state(1, { state: 'done' })]);
  assert.deepEqual(await stored(one), before[0]);
  assert.deepEqual(await shown('carol', one), [is('步驟 1', { state: 'running' })]);
  assert.deepEqual(await shown('carol', two), [is('步驟 2', { state: 'running' }), is('另一件的步驟', { state: 'done' })]);
  await complete(bridge.token, one, '好');
  await complete(bridge.token, two, '好');
  await bridge.retire();
});

void test('a task that is over takes no state', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1)]);
  await complete(bridge.token, id, '好');
  const before = await stored(id);
  const late = await bridgeCall(bridge.token, '/tasks/' + id + '/events', { events: [state(1, { state: 'done' })] });
  assert.deepEqual(await stored(id), before);
  assert.equal(late.status, 409, JSON.stringify(late.json));
  await bridge.retire();
});

void test('removing the output of a task takes the states with the steps', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1), state(1, { state: 'waiting', waiting_for: 'decision' }), step(2),
    state(1, { state: 'done' })]);
  await complete(bridge.token, id, '好');
  assert.equal((await stored(id)).filter((row) => JSON.stringify(row.payload).includes('stp_')).length, 4);
  const removed = await call('alice', '/tasks/' + id + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  assert.deepEqual((await stored(id)).filter((row) => row.type === 'step' || JSON.stringify(row.payload).includes('step')), []);
  assert.deepEqual(await catchUp('carol', id), { items: [], has_more: false });
  await bridge.retire();
});

void test('a state that comes after the output was removed is written into no row', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  // The removal keeps the token count row, so the service still knows this Bridge and says the task has ended.
  await events(bridge.token, id, [step(1), { type: 'usage', tokens: 12 }]);
  await complete(bridge.token, id, '好');
  const removed = await call('alice', '/tasks/' + id + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  const before = await stored(id);
  const late = await bridgeCall(bridge.token, '/tasks/' + id + '/events', { events: [state(1, { state: 'done' })] });
  assert.deepEqual(await stored(id), before);
  assert.deepEqual(await catchUp('carol', id), { items: [], has_more: false });
  assert.equal(late.status, 409, JSON.stringify(late.json));
  await bridge.retire();
});

void test('a state for a step that is not stored is dropped, also while the task still runs', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1), step(2)]);
  await sql`delete from task_events where task_id = ${id} and seq = 1`.execute(admin);
  const before = await stored(id);
  await events(bridge.token, id, [state(1, { state: 'done' }), state(3, { state: 'done' })]);
  assert.deepEqual(await stored(id), before);
  assert.equal(await lastSeq(id), 2);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('the state a step already has is not stored or pushed again and takes no number', async () => {
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  await asker.ready;
  const id = await started('carol', bridge.token, fixtures.team.id);
  // A step runs from the start; then the same wait twice, in one request and in the next.
  await events(bridge.token, id, [step(1), state(1, { state: 'running' }), state(1, { state: 'waiting', waiting_for: 'decision' }),
    state(1, { state: 'waiting', waiting_for: 'decision' })]);
  await events(bridge.token, id, [state(1, { state: 'waiting', waiting_for: 'decision' })]);
  assert.deepEqual(await states(id), [{ step_id: stepId(1), state: 'waiting', waiting_for: 'decision' }]);
  assert.equal(await lastSeq(id), 2);
  // Another wait is another state.
  await events(bridge.token, id, [state(1, { state: 'waiting', waiting_for: 'takeover' }), { type: 'text_delta', text: '第一段' }]);
  assert.equal(await lastSeq(id), 4);
  await waitUntil(() => framesOf(asker, id).some((frame) => frame.type === 'task.text_delta') ? true : undefined, 5000, 'the text');
  await sleep(300);
  assert.deepEqual(framesOf(asker, id).map((frame) => 'seq' in frame ? frame.seq : 0).sort((left, right) => left - right), [1, 2, 3, 4]);
  await complete(bridge.token, id, '第一段');
  await bridge.retire();
});

void test('a step that has ended stays as it ended', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  const ends = [{ state: 'done' }, { state: 'denied', reason: 'not_allowed' }, { state: 'failed', reason: 'tool_error' },
    { state: 'interrupted', reason: 'taken_over' }] as const;
  for (const [index, end] of ends.entries()) {
    const n = index + 1;
    await events(bridge.token, id, [step(n), state(n, end)]);
    await events(bridge.token, id, [state(n, { state: 'running' }), state(n, { state: 'waiting', waiting_for: 'approval' }),
      state(n, { state: 'done' }), state(n, { state: 'failed', reason: 'tool_error' }), state(n, { state: 'interrupted' })]);
  }
  assert.deepEqual(await states(id), ends.map((end, index) => ({ step_id: stepId(index + 1), ...end })));
  assert.deepEqual(await shown('carol', id), ends.map((end, index) => is('步驟 ' + String(index + 1), end)));
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('an id used twice stays the id of the first step; the second one is an ordinary step', async () => {
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  await asker.ready;
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1, '第一個'), step(1, '第二個')]);
  await events(bridge.token, id, [state(1, { state: 'done' })]);
  assert.deepEqual(await shown('carol', id), [is('第一個', { state: 'done' }), is('第二個')]);
  await waitUntil(() => framesOf(asker, id).length >= 3 ? true : undefined, 5000, 'both steps and the state');
  assert.deepEqual(framesOf(asker, id).flatMap((frame) => frame.type === 'task.step' ? [[frame.label, frame.step_id]] : []).sort(),
    [['第一個', stepId(1)], ['第二個', undefined]].sort());
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a dropped state costs nothing else of its request, and the log says only which task and how many', async () => {
  const lines: string[] = [];
  const log = orchestrator.log;
  Object.assign(orchestrator, { log: (line: string) => { if (line.startsWith('[events]')) lines.push(line); } });
  try {
    const bridge = await rawBridge('carol');
    const id = await started('carol', bridge.token, fixtures.team.id);
    await events(bridge.token, id, [step(1), state(1, { state: 'waiting', waiting_for: 'decision' })]);
    assert.deepEqual(lines, [], 'nothing was dropped yet');
    await events(bridge.token, id, [state(9, { state: 'done' }), step(2), state(9, { state: 'failed', reason: 'tool_error' }),
      { type: 'text_delta', text: '第一段' }, state(1, { state: 'done' }), { type: 'usage', tokens: 12 }]);
    assert.deepEqual((await stored(id)).map((row) => [row.type, row.seq, row.payload.state ?? null]),
      [['step', 1, null], ['step', 2, 'waiting'], ['step', 3, null], ['text_delta', 4, null], ['step', 5, 'done'], ['usage', null, null]]);
    assert.deepEqual(lines, ['[events] ' + id + ': 2 step state(s) not stored']);
    await complete(bridge.token, id, '第一段');
    await bridge.retire();
  } finally {
    Object.assign(orchestrator, { log });
  }
});

void test('a state names a card only when it is a card of the same task', async () => {
  const bridge = await rawBridge('alice');
  const mine = await agent('alice', 'personal');
  const asking = await started('alice', bridge.token, fixtures.alicesOwn.id);
  const other = await started('alice', bridge.token, mine.id);
  await events(bridge.token, asking, [step(1), step(2)]);
  const card = await asksForMail(bridge.token, asking);
  // Her own card, but of her other task; and one that does not exist.
  await events(bridge.token, other, [step(1), step(2), state(1, { state: 'waiting', waiting_for: 'approval', approval_id: card }),
    state(2, { state: 'waiting', waiting_for: 'approval', approval_id: 'apr_' + randomUUID() })]);
  assert.deepEqual(await states(other), [1, 2].map((n) => ({ step_id: stepId(n), state: 'waiting', waiting_for: 'approval' })));
  await events(bridge.token, asking, [state(1, { state: 'waiting', waiting_for: 'approval', approval_id: card }),
    // Only a step that waits has a card.
    state(2, { state: 'denied', reason: 'rejected', approval_id: card })]);
  assert.deepEqual(await shown('alice', asking), [is('步驟 1', { state: 'waiting', waiting_for: 'approval', approval_id: card }),
    is('步驟 2', { state: 'denied', reason: 'rejected' })]);
  await approve(bridge.token, card, [asking, other]);
  await complete(bridge.token, asking, '好');
  await complete(bridge.token, other, '好');
  await bridge.retire();
});

/** What the Bridge hears of the card of this task. */
const heardOf = async (token: string, taskId: string) => (await heartbeat(token, [taskId])).approvals.filter((answer) => answer.task_id === taskId);
/** A card of a running task of Alice's that she approved and the Bridge has not heard of. */
async function approvedCard(token: string) {
  const id = await started('alice', token, fixtures.alicesOwn.id);
  const card = await asksForMail(token, id);
  assert.equal((await call('alice', '/approvals/' + card, { decision: 'approve' })).status, 200);
  return { id, card };
}

void test('an approval past its time when it is handed over is a no that says it lapsed', async () => {
  const bridge = await rawBridge('alice');
  const { id, card } = await approvedCard(bridge.token);
  await sql`update approvals set expires_at = now() - interval '1 second' where id = ${card}`.execute(admin);
  assert.deepEqual(await heardOf(bridge.token, id), [{ task_id: id, decision: 'reject', approval_id: card, delivery_refused: true }]);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('an approval whose approver may no longer approve is a no that says it lapsed', async () => {
  const bridge = await rawBridge('alice');
  const { id, card } = await approvedCard(bridge.token);
  // Only the owner approves for a personal Agent, so Bob may not. How an approver loses it: approval-card-ends.
  await sql`update approvals set decided_by = ${people.bob.id} where id = ${card}`.execute(admin);
  assert.deepEqual(await heardOf(bridge.token, id), [{ task_id: id, decision: 'reject', approval_id: card, delivery_refused: true }]);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('neither a yes nor the no of the person says that an approval lapsed', async () => {
  const bridge = await rawBridge('alice');
  const { id, card } = await approvedCard(bridge.token);
  assert.deepEqual(await heardOf(bridge.token, id), [{ task_id: id, decision: 'approve', approval_id: card }]);
  // Her no through the API ends the task, so the Bridge hears a cancellation instead (approval-card-ends). Written here by
  // hand: a rejected card of a task that still runs.
  const refused = await asksForMail(bridge.token, id);
  await sql`update approvals set status = 'rejected', decided_by = ${people.alice.id}, decided_at = now() where id = ${refused}`.execute(admin);
  await sql`update agent_tasks set status = 'running' where id = ${id}`.execute(admin);
  assert.deepEqual(await heardOf(bridge.token, id), [{ task_id: id, decision: 'reject', approval_id: refused }]);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a field that does not go with the state is left out, and the state is kept', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  const cases = [
    [{ state: 'done', reason: 'tool_error' }, { state: 'done' }],
    [{ state: 'failed', reason: 'tool_error', waiting_for: 'approval' }, { state: 'failed', reason: 'tool_error' }],
    [{ state: 'waiting', reason: 'rejected', waiting_for: 'takeover' }, { state: 'waiting', waiting_for: 'takeover' }],
    // Without a code: the state is kept as it is.
    [{ state: 'denied' }, { state: 'denied' }],
  ] as const;
  for (const [index, [sent]] of cases.entries()) await events(bridge.token, id, [step(index + 1), state(index + 1, sent)]);
  assert.deepEqual(await states(id), cases.map(([, kept], index) => ({ step_id: stepId(index + 1), ...kept })));
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a state changes neither the progress line of its task nor its card', async () => {
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  await asker.ready;
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1, '讀取檔案')]);
  await events(bridge.token, id, [state(1, { state: 'waiting', waiting_for: 'decision' }), state(1, { state: 'done' })]);
  assert.equal((await task('carol', id)).progress, '讀取檔案');

  // Frames come in the order of the requests, however late they are. From the first step up to the next one there are only
  // that step, the one card it sends right after itself, and the two states.
  await events(bridge.token, id, [step(2, '寫入檔案')]);
  const heard = () => asker.frames.flatMap((frame): string[] => {
    if (frame.type === 'task.updated') return frame.task.id === id ? ['card'] : [];
    if (frame.type === 'task.step') return frame.task_id === id ? [frame.label] : [];
    return frame.type === 'task.step_state' && frame.task_id === id ? [frame.state] : [];
  });
  const frames = await waitUntil(() => {
    const now = heard();
    const next = now.indexOf('寫入檔案');
    return next >= 0 && now.includes('card', next) ? now : undefined;
  }, 5000, 'the next step and its card');
  assert.deepEqual(frames.slice(frames.indexOf('讀取檔案'), frames.indexOf('寫入檔案')), ['讀取檔案', 'card', 'waiting', 'done']);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a state leaves the time of the last step where it is, and the next step moves it', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  /** Its steps and their states as they were stored, oldest first; a step has no state of its own. */
  const rows = async () => (await sql<{ state: string | null; at: Date }>`select payload->>'state' as state, created_at as at
    from task_events where task_id = ${id} and type = 'step' order by id`.execute(admin)).rows
    .map((row) => ({ state: row.state, at: row.at.toISOString() }));
  const last = async () => (await task('carol', id)).last_step_at;
  // Each in a request of its own and a little later, so that no two rows have the same time.
  const later = async (event: BridgeEvent) => {
    await sleep(20);
    await events(bridge.token, id, [event]);
  };
  await later(step(1));
  await later(state(1, { state: 'waiting', waiting_for: 'decision' }));
  await later(state(1, { state: 'done' }));
  const [first, waits, ends] = await rows();
  assert.deepEqual([first.state, waits.state, ends.state], [null, 'waiting', 'done'], 'both states are stored after the step');
  assert.ok(first.at < waits.at && waits.at < ends.at, JSON.stringify([first, waits, ends]));
  assert.equal(await last(), first.at, 'a state is no step');

  await later(step(2));
  const second = (await rows())[3];
  assert.ok(second.state === null && second.at > ends.at, JSON.stringify(second));
  assert.equal(await last(), second.at, 'the next step');
  await later(state(2, { state: 'failed', reason: 'tool_error' }));
  assert.equal((await rows()).length, 5);
  assert.equal(await last(), second.at, 'nor is a state of the newest step');
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a state does not wait for someone who has the cards of its task open', async () => {
  const bridge = await rawBridge('alice');
  const id = await started('alice', bridge.token, fixtures.alicesOwn.id);
  await events(bridge.token, id, [step(1)]);
  const card = await asksForMail(bridge.token, id);
  let held = false;
  let open!: () => void;
  let ready!: () => void;
  const locked = new Promise<void>((resolve) => { ready = resolve; });
  const answered = new Promise<void>((resolve) => { open = resolve; });
  // It lets go by itself after 8 s, so a state that does wait for it ends as well.
  const holding = admin.transaction().execute(async (tx) => {
    await sql`select 1 from approvals where id = ${card} for update`.execute(tx);
    held = true;
    ready();
    await Promise.race([answered, sleep(8000)]);
    held = false;
  });
  await Promise.race([locked, holding]);
  await events(bridge.token, id, [state(1, { state: 'waiting', waiting_for: 'approval', approval_id: card })]);
  const heldAtAnswer = held;
  open();
  await holding;
  assert.equal(heldAtAnswer, true, 'the state was stored while the card was still locked');
  assert.deepEqual(await states(id), [{ step_id: stepId(1), state: 'waiting', waiting_for: 'approval', approval_id: card }]);
  await approve(bridge.token, card, [id]);
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('a request too long to look through for keys still has its states as they were sent', async () => {
  const bridge = await rawBridge('carol');
  const id = await started('carol', bridge.token, fixtures.team.id);
  await events(bridge.token, id, [step(1)]);
  const long = '字'.repeat(20_000);
  const card: BridgeEvent = { type: 'dispatch_request', to: { kind: 'user', id: people.carol.id }, title: long, reason: long, expected_output: long };
  const answer = await bridgeCall(bridge.token, '/tasks/' + id + '/events', { events: [
    ...Array.from({ length: 47 }, (): BridgeEvent => ({ type: 'text', text: long })), card, card, state(1, { state: 'failed', reason: 'tool_error' }),
  ] });
  assert.deepEqual(await states(id), [{ step_id: stepId(1), state: 'failed', reason: 'tool_error' }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.json).slice(0, 500));
  await complete(bridge.token, id, '好');
  await bridge.retire();
});

void test('an Agent that answers another Agent may say how its steps go too', async () => {
  await clearOfTheHour();
  const session = { tenantId, userId: people.carol.id };
  await sql`update agents set accept_agent_questions = true where id = ${fixtures.alicesOwn.id}`.execute(admin);
  const room = await call('alice', '/channels', { name: unique('step-states'), visibility: 'public', member_ids: [people.carol.id] });
  assert.equal(room.status, 201, JSON.stringify(room.json));
  const channelId = channelRecord.parse(room.json).id;
  const posted = await call('carol', '/channels/' + channelId + '/messages', { topic: '測試', body: '請問一下其他 Agent' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const made = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId: fixtures.carolsOwn.id, body: '請問一下其他 Agent', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: channelId, topic: '測試', message_id: messageRecord.parse(posted.json).id },
    context: { message_ids: [], source_ids: [] }, workOrigin: 'channel',
  }));
  const carol = await rawBridge('carol');
  const alice = await rawBridge('alice');
  await claim(carol.token, made.id);
  const [question] = await events(carol.token, made.id, [{ type: 'agent_message', to_agent_ids: [fixtures.alicesOwn.id],
    body: '你的 Agent 知道這件事嗎？', expects_reply: true }]);
  assert.equal(question.outcome, 'posted', JSON.stringify(question));
  const reply = (await sql<{ id: string }>`select id from agent_tasks where a2a_message_id = ${question.message_id ?? ''}
    and agent_id = ${fixtures.alicesOwn.id}`.execute(admin)).rows[0].id;
  await claim(alice.token, reply);
  assert.deepEqual(await events(alice.token, reply, [step(1), state(1, { state: 'done' })]), []);
  assert.deepEqual(await states(reply), [{ step_id: stepId(1), state: 'done' }]);
  await complete(alice.token, reply, '不知道');
  await complete(carol.token, made.id, '好');
});
