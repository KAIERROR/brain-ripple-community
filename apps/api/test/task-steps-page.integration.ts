import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'kysely';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { channelRecord } from '@brain-ripple/contracts/chat';
import { dmApiPaths, taskStreamPage } from '@brain-ripple/contracts/dm';
import { AuthzUnavailable } from '../src/authz.ts';
import {
  admin, agent, api, bridgeCall, call, card, claim, complete, completeOk, connect, events, expectError, fixtures, people, rawBridge, run,
  scope, send, sync, task, tenantId, unique, waitUntil,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { settled } from './fga-test.ts';

// Fake steps. The text piece ends with a full stop: one that ends in plain letters or digits is kept back until more
// text comes or the task ends.
const marks = {
  first: 'FAKE-STEP-ONE-' + run, second: 'FAKE-STEP-TWO-' + run, piece: 'FAKE-PIECE-' + run + '。',
  late: 'FAKE-STEP-LATE-' + run, latePiece: 'FAKE-PIECE-LATE-' + run + '。', tail: 'FAKE-TAIL-' + run,
};
const stepId = 'stp_' + '1'.padStart(16, '0');
const reported: BridgeEvent[] = [
  { type: 'step', label: marks.first, step_id: stepId }, { type: 'step', label: marks.second },
  { type: 'text_delta', text: marks.piece }, { type: 'step_state', step_id: stepId, state: 'waiting', waiting_for: 'approval' },
];
/** One more batch of the same run. */
const lateBatch: BridgeEvent[] = [
  { type: 'step', label: marks.late }, { type: 'text_delta', text: marks.latePiece }, { type: 'step_state', step_id: stepId, state: 'done' },
];
/** What each batch is on the asker's socket, in order. */
const pushedFirst = [marks.first, marks.second, marks.piece, 'waiting'];
const pushedLate = [marks.late, marks.latePiece, 'done'];
const carolMay = { grants: [{ subject: 'user', user_id: people.carol.id, level: 'assign' }] };
const without = (who: Who) => ({ excluded: [{ subject: 'user', user_id: people[who].id }] });

const stepsPage = (who: Who, taskId: string, query = '') => call(who, api(dmApiPaths.events(taskId)) + query);

/** An outer company Agent of Alice's with a public home channel that Carol and Erin are in. */
async function companyAgent(extra: object = {}) {
  const room = await call('alice', '/channels',
    { name: unique('room'), visibility: 'public', member_ids: [people.carol.id, people.erin.id] });
  assert.equal(room.status, 201, JSON.stringify(room.json));
  const channelId = channelRecord.parse(room.json).id;
  const made = await call('alice', '/agents', { kind: 'team', name: unique('助理'), system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope, capability: card, home_channel_id: channelId, position: 'outer', ...extra });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  await settled(admin, tenantId);
  return { ...agentDetail.parse(made.json), channelId };
}

/** Carol asks an inner company Agent; her Bridge takes the task and reports two steps, a text piece and a state. */
async function askedWithSteps() {
  const helper = await agent('alice', 'team', carolMay.grants, 'inner');
  const bridge = await rawBridge('carol');
  const { task: sent } = await send('carol', helper.id, 'FAKE question ' + run);
  await claim(bridge.token, sent.id);
  await events(bridge.token, sent.id, reported);
  return { helper, bridge, taskId: sent.id };
}

/** Carol's card names the Agent and her page has what was reported, in order. Returns the items. */
async function assertShown(taskId: string, agentId: string) {
  const shown = await task('carol', taskId);
  assert.equal(shown.hidden, undefined);
  assert.equal(shown.agent_id, agentId);
  const { status, json } = await stepsPage('carol', taskId);
  assert.equal(status, 200, JSON.stringify(json));
  const { items, has_more: more } = taskStreamPage.parse(json);
  assert.deepEqual(items.map((item) => item.type === 'step' ? item.label : item.text), [marks.first, marks.second, marks.piece]);
  assert.equal(items[0].type === 'step' && items[0].state, 'waiting');
  assert.equal(more, false);
  return items;
}

/** Carol's card hides the Agent and her page is empty, whatever part of it she asks for. */
async function assertHidden(taskId: string) {
  const shown = await task('carol', taskId);
  assert.equal(shown.hidden, true);
  assert.equal(shown.agent_id, hiddenAgentId);
  for (const query of ['', '?after=1', '?limit=1']) {
    assert.deepEqual(await stepsPage('carol', taskId, query), { status: 200, json: { items: [], has_more: false } }, 'page ' + query);
  }
  return shown;
}

/** Alice changes who the Agent is closed to, and the change has reached the access service. */
async function closedTo(agentId: string, excluded: object[], seenByCarol: 200 | 404) {
  const changed = await call('alice', '/agents/' + agentId, { excluded }, 'PATCH');
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  await settled(admin, tenantId);
  assert.equal((await call('carol', '/agents/' + agentId)).status, seenByCarol);
}

/** The tasks of an Agent, as the database has them. */
const tasksOf = async (agentId: string) => (await sql<{ id: string; origin_user_id: string }>`select id, origin_user_id from agent_tasks
  where tenant_id = ${tenantId} and agent_id = ${agentId} order by created_at`.execute(admin)).rows;
/** The steps and text pieces of a task, as the database has them. */
const stored = async (taskId: string) => (await sql<{ type: string; seq: number | null; payload: unknown }>`select type, seq, payload
  from task_events where tenant_id = ${tenantId} and task_id = ${taskId} and type in ('step', 'text_delta') order by id`.execute(admin)).rows;

void test('the steps page is empty while the card of a running task hides its Agent', async () => {
  const { helper, bridge, taskId } = await askedWithSteps();
  try {
    await assertShown(taskId, helper.id);
    await closedTo(helper.id, without('carol').excluded, 404);
    assert.equal((await assertHidden(taskId)).status, 'running');
    // The Bridge still holds the task and reports one more step: refused, not stored, and the task ends.
    const late = await bridgeCall(bridge.token, '/tasks/' + taskId + '/events', { events: [{ type: 'step', label: marks.late }] });
    assert.equal(late.status, 403, JSON.stringify(late.json));
    assert.ok(!JSON.stringify(await stored(taskId)).includes(marks.late));
    const ended = await assertHidden(taskId);
    assert.deepEqual([ended.status, ended.error_kind], ['failed', 'permission']);
    await expectError(stepsPage('erin', taskId), 404);
  } finally {
    await bridge.retire();
  }
});

void test('the steps page is empty while the card of an ended task hides its Agent', async () => {
  const { helper, bridge, taskId } = await askedWithSteps();
  try {
    await complete(bridge.token, taskId, 'FAKE-RESULT-' + run);
    await assertShown(taskId, helper.id);
    await closedTo(helper.id, without('carol').excluded, 404);
    assert.equal((await assertHidden(taskId)).status, 'succeeded');
    await expectError(stepsPage('erin', taskId), 404);
  } finally {
    await bridge.retire();
  }
});

void test('the steps page is whole again when the card shows its Agent again', async () => {
  const { helper, bridge, taskId } = await askedWithSteps();
  try {
    await complete(bridge.token, taskId, 'FAKE-RESULT-' + run);
    const before = await assertShown(taskId, helper.id);
    await closedTo(helper.id, without('carol').excluded, 404);
    await assertHidden(taskId);
    await closedTo(helper.id, [], 200);
    assert.deepEqual(await assertShown(taskId, helper.id), before);
  } finally {
    await bridge.retire();
  }
});

/**
 * Reads what Carol's socket got for a task since the last read. Each read sends one more step of a task of her own Agent,
 * and pushes keep the order in which their transactions ended: what has not come before that step was not pushed.
 */
async function pushesTo(asker: ReturnType<typeof connect>, token: string) {
  const { task: own } = await send('carol', fixtures.carolsOwn.id, 'FAKE own question ' + run);
  await claim(token, own.id);
  let from = 0;
  return async (taskId: string) => {
    const label = unique('FAKE-MARKER');
    await events(token, own.id, [{ type: 'step', label }]);
    const end = await waitUntil(() => {
      const at = asker.frames.findIndex((frame) => frame.type === 'task.step' && frame.task_id === own.id && frame.label === label);
      return at < 0 ? undefined : at;
    }, 10_000, 'the step ' + label);
    const got = asker.frames.slice(from, end).flatMap((frame) => {
      if (frame.type === 'task.step' && frame.task_id === taskId) return [frame.label];
      if (frame.type === 'task.step_state' && frame.task_id === taskId) return [frame.state];
      return frame.type === 'task.text_delta' && frame.task_id === taskId ? [frame.text] : [];
    });
    from = end + 1;
    return got;
  };
}

void test('steps, text pieces and states are pushed to their asker, and a batch refused for its Agent is neither stored nor pushed', async () => {
  const asker = connect('carol');
  await asker.ready;
  const { helper, bridge, taskId } = await askedWithSteps();
  try {
    const pushed = await pushesTo(asker, bridge.token);
    assert.deepEqual(await pushed(taskId), pushedFirst);
    const kept = await stored(taskId);
    assert.equal(kept.length, pushedFirst.length);

    await closedTo(helper.id, without('carol').excluded, 404);
    const late = await bridgeCall(bridge.token, '/tasks/' + taskId + '/events', { events: lateBatch });
    assert.equal(late.status, 403, JSON.stringify(late.json));
    assert.deepEqual(await stored(taskId), kept);
    assert.deepEqual(await pushed(taskId), []);
  } finally {
    asker.socket.close();
    await bridge.retire();
  }
});

void test('no step is shown, stored or pushed while the access service does not answer, and the same batch goes through once it does', async (t) => {
  const asker = connect('carol');
  await asker.ready;
  const { helper, bridge, taskId } = await askedWithSteps();
  try {
    const pushed = await pushesTo(asker, bridge.token);
    assert.deepEqual(await pushed(taskId), pushedFirst);
    const before = await assertShown(taskId, helper.id);
    const kept = await stored(taskId);
    const sendLate = () => bridgeCall(bridge.token, '/tasks/' + taskId + '/events', { events: lateBatch });

    // Both questions, about one Agent and about all of them: the test does not depend on which one is asked.
    const unanswered = () => Promise.reject(new AuthzUnavailable());
    const down = [t.mock.method(sync.authz, 'useLevel', unanswered), t.mock.method(sync.authz, 'listUsableAgents', unanswered)];
    try {
      assert.equal((await assertHidden(taskId)).status, 'running');
      const refused = await sendLate();
      assert.equal(refused.status, 503, JSON.stringify(refused.json));
      assert.deepEqual(await stored(taskId), kept);
    } finally {
      for (const { mock } of down) mock.restore();
    }
    assert.deepEqual(await pushed(taskId), []);
    assert.deepEqual(await assertShown(taskId, helper.id), before);

    const again = await sendLate();
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.deepEqual(await pushed(taskId), pushedLate);
    const now = await stored(taskId);
    assert.deepEqual(now.slice(0, kept.length), kept);
    assert.equal(now.length, kept.length + lateBatch.length);
  } finally {
    asker.socket.close();
    await bridge.retire();
  }
});

void test('the end of the text kept back from a cancelled task is stored and on the page but not pushed, unlike that of a finished one', async () => {
  const asker = connect('carol');
  await asker.ready;
  const { helper, bridge, taskId } = await askedWithSteps();
  try {
    const pushed = await pushesTo(asker, bridge.token);
    assert.deepEqual(await pushed(taskId), pushedFirst);
    /** Sends a piece whose end is kept back until the task ends. */
    const unfinished = async (id: string) => {
      await events(bridge.token, id, [{ type: 'text_delta', text: '草稿 ' + marks.tail }]);
      assert.deepEqual(await pushed(id), ['草稿 ']);
    };
    const lastText = async (id: string) => {
      const { status, json } = await stepsPage('carol', id);
      assert.equal(status, 200, JSON.stringify(json));
      const last = taskStreamPage.parse(json).items.at(-1);
      return last?.type === 'text_delta' ? last.text : undefined;
    };

    await unfinished(taskId);
    await complete(bridge.token, taskId, 'FAKE-RESULT-' + run);
    assert.equal(await lastText(taskId), marks.tail);
    assert.deepEqual(await pushed(taskId), [marks.tail]);

    const { task: next } = await send('carol', helper.id, 'FAKE next question ' + run);
    await claim(bridge.token, next.id);
    await unfinished(next.id);
    const cancelled = await call('carol', '/tasks/' + next.id + '/cancel', {});
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    const ended = await bridgeCall(bridge.token, '/tasks/' + next.id + '/complete', { ...completeOk, status: 'cancelled', text: '', summary: '' });
    assert.equal(ended.status, 204, JSON.stringify(ended.json));
    assert.equal(await lastText(next.id), marks.tail);
    assert.deepEqual(await pushed(next.id), []);
  } finally {
    asker.socket.close();
    await bridge.retire();
  }
});

void test('the steps page is empty until a change of the Agent has reached the access service', async () => {
  const { helper, bridge, taskId } = await askedWithSteps();
  try {
    const before = await assertShown(taskId, helper.id);
    await sync.withRetryPaused(async () => {
      await sync.markPendingCommitted(tenantId, { type: 'agent', id: helper.id });
      await assertHidden(taskId);
    });
    await settled(admin, tenantId);
    assert.deepEqual(await assertShown(taskId, helper.id), before);
  } finally {
    await bridge.retire();
  }
});

void test('a handoff makes a task only for an Agent the asker can use, and its steps follow its own card', async () => {
  const first = await companyAgent(carolMay);
  const second = await companyAgent(carolMay);
  const closed = await companyAgent(without('carol'));
  await expectError(call('carol', '/agents/' + closed.id), 404);
  const handoff = (to: string): BridgeEvent =>
    ({ type: 'handoff_request', to_agent_id: to, title: '幫忙', instructions: '接手', action_level: 'A0' });
  const bridge = await rawBridge('carol');
  try {
    const { task: sent } = await send('carol', first.id, 'FAKE question ' + run);
    await claim(bridge.token, sent.id);
    await events(bridge.token, sent.id, reported);
    const [refused] = await events(bridge.token, sent.id, [handoff(closed.id)]);
    assert.deepEqual([refused.outcome, refused.error_kind, refused.task_id], ['denied', 'permission', undefined]);
    assert.deepEqual(await tasksOf(closed.id), []);

    const [handed] = await events(bridge.token, sent.id, [handoff(second.id)]);
    assert.equal(handed.outcome, 'allowed', JSON.stringify(handed));
    assert.ok(handed.task_id);
    await complete(bridge.token, sent.id, 'FAKE-RESULT-' + run);
    await claim(bridge.token, handed.task_id);
    await events(bridge.token, handed.task_id, reported);
    const before = await assertShown(sent.id, first.id);
    await assertShown(handed.task_id, second.id);

    await closedTo(second.id, without('carol').excluded, 404);
    await assertHidden(handed.task_id);
    assert.deepEqual(await assertShown(sent.id, first.id), before);
  } finally {
    await bridge.retire();
  }
});

void test('a channel request makes a task only for who can use the Agent, and its steps are for its asker only', async () => {
  const helper = await companyAgent({ ...carolMay, ...without('erin') });
  await expectError(call('erin', '/agents/' + helper.id), 404);
  const ask = async (who: Who) => {
    const posted = await call(who, '/channels/' + helper.channelId + '/messages',
      { topic: '一般', body: '@[' + helper.name + '](' + helper.id + ') 幫我整理' });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
  };
  const bridge = await rawBridge('carol');
  try {
    await ask('erin');
    assert.deepEqual(await tasksOf(helper.id), []);
    await ask('carol');
    const made = await tasksOf(helper.id);
    assert.deepEqual(made.map((row) => row.origin_user_id), [people.carol.id]);
    const [{ id }] = made;
    await claim(bridge.token, id);
    await events(bridge.token, id, reported);
    await assertShown(id, helper.id);
    // Erin is in the same channel, and Alice made the Agent.
    await expectError(stepsPage('erin', id), 404);
    await expectError(stepsPage('alice', id), 404);
    await closedTo(helper.id, [...without('erin').excluded, ...without('carol').excluded], 404);
    await assertHidden(id);
  } finally {
    await bridge.retire();
  }
});

void test('a cloud run is made only for who can use the Agent, and its steps are not on the page', async (t) => {
  const helper = await companyAgent({ ...carolMay, ...without('erin'), runtime: 'cloud' });
  await expectError(call('erin', api(dmApiPaths.messages(helper.id)), { body: 'FAKE question ' + run }), 404);
  assert.deepEqual(await tasksOf(helper.id), []);
  const { task: sent } = await send('carol', helper.id, unique('[慢] 整理清單'));
  t.after(() => call('carol', '/tasks/' + sent.id + '/cancel', {}));
  const rows = await waitUntil(async () => {
    const now = await stored(sent.id);
    return now.length > 0 ? now : undefined;
  }, 10_000, 'a step of the cloud run');
  assert.ok(rows.every((row) => row.seq === null), JSON.stringify(rows));
  assert.deepEqual(await stepsPage('carol', sent.id), { status: 200, json: { items: [], has_more: false } });
  await expectError(stepsPage('erin', sent.id), 404);
  await closedTo(helper.id, [...without('erin').excluded, ...without('carol').excluded], 404);
  await assertHidden(sent.id);
});
