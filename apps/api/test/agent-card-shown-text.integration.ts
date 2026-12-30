// What a person reads on a decision card and a takeover card: an Agent they may not see is not named, and every other
// character is the one that was stored. Whole texts are compared, so a word lost or added anywhere shows. Fake data only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { decisionCardList, decisionCardRecord, decisionCardReleaseResult } from '@brain-ripple/contracts/a2a';
import type { DecisionCard } from '@brain-ripple/contracts/a2a';
import { takeoverCard, takeoverList } from '@brain-ripple/contracts/takeover-payment';
import { AuthzUnavailable } from '../src/authz.ts';
import { admin, agent, call, connect, fga, fixtures, orchestrator, people, send, tenantId, unique, waitUntil } from './dm-world.ts';

/** An Agent of Alice's alone, with this name: Carol may not see it. */
async function hiddenAgent(name: string) {
  const { id } = await agent('alice', 'personal');
  await sql`update agents set name = ${name} where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  return id;
}

/** Work of Carol's own Agent in this state, for a card to belong to. */
async function work(t: TestContext, status?: 'awaiting_decision' | 'on_hold') {
  const { task } = await send('carol', fixtures.carolsOwn.id, unique('卡片上的字'));
  t.after(() => call('carol', '/tasks/' + task.id + '/cancel', {}));
  if (status) await sql`update agent_tasks set status = ${status} where tenant_id = ${tenantId} and id = ${task.id}`.execute(admin);
  return task.id;
}

// ---- Decision cards -----------------------------------------------------------------------------------------------------

type Words = Pick<DecisionCard, 'question' | 'options' | 'recommended' | 'risk'>;
type Stored = Partial<Words> & Pick<DecisionCard, 'question'>
  & Partial<Pick<DecisionCard, 'status' | 'speech_draft' | 'held_message_id' | 'ask_agent_ids'>>;
const other = { id: 'wait', label: '先等等', detail: '' };
const plain = { options: [{ id: 'go', label: '照做', detail: '' }, other], recommended: null, risk: '' };

/** A card of Carol's Agent, stored with exactly these words. A task has one pending card at most. */
async function decision(taskId: string, stored: Stored) {
  const id = 'dcc_' + randomUUID();
  const card = { ...plain, status: 'pending', ...stored };
  await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, recommended, risk,
      speech_draft, held_message_id, ask_agent_ids, status, due_at)
    values (${id}, ${tenantId}, ${taskId}, ${fixtures.carolsOwn.id}, ${people.carol.id}, ${card.question},
      ${JSON.stringify(card.options)}::jsonb, ${card.recommended ? JSON.stringify(card.recommended) : null}::jsonb, ${card.risk},
      ${card.speech_draft ?? null}, ${card.held_message_id ?? null}, ${card.ask_agent_ids ?? null}::text[], ${card.status},
      now() + interval '1 hour')`.execute(admin);
  return id;
}

/** The card as Carol's list has it. */
async function listed(id: string) {
  const list = await call('carol', '/decision-cards');
  assert.equal(list.status, 200, 'the list of cards can be read');
  const card = decisionCardList.parse(list.json).items.find((item) => item.id === id);
  assert.ok(card, 'the card is in the list');
  return card;
}
const wordsOf = ({ question, options, recommended, risk }: DecisionCard): Words => ({ question, options, recommended, risk });

void test('a decision card says @Agent for a hidden Agent in every field its Agent wrote, and keeps every other character', async (t) => {
  const id = await hiddenAgent('helper');
  const own = fixtures.carolsOwn.id;
  const words = (shown: string, name: string): Words => ({
    question: '[warning] 要請 ' + shown + ' 一起做嗎？（' + own + ' 照做）',
    options: [
      { id: 'helper', label: '交給 ' + name + '（' + shown + '）', detail: '[warning] 由 ' + shown + ' 接手\n  第二行照留' },
      { id: 'self', label: '自己來', detail: '不找 ' + name + '，"原樣"' },
    ],
    recommended: { option_id: 'helper', reason: '[warning] ' + shown + ' 做過一次' },
    risk: '[warning] ' + shown + ' 看得到草稿；helpers 是別的字',
  });
  const card = await listed(await decision(await work(t), words(id, 'helper')));
  assert.deepEqual(wordsOf(card), words('@Agent', '@Agent'));
  assert.equal(card.agent_id, own);
});

void test('a decision card keeps the draft its owner is to approve, and the Agents it asks, as they are stored', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const draft = '請 ' + id + ' 看一下，鋼筆助理知道的。';
  const stored = { question: '要送出給 ' + id + ' 嗎？', speech_draft: draft, ask_agent_ids: [id] };
  const card = await listed(await decision(await work(t), stored));
  assert.equal(card.question, '要送出給 @Agent 嗎？');
  assert.equal(card.speech_draft, draft);
  assert.deepEqual(card.ask_agent_ids, [id]);
});

void test('a decision card keeps words that only another card of the list makes the name of a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const taskId = await work(t);
  const first = await decision(taskId, { question: '訂鋼筆助理的墨水，問 ' + id, status: 'stopped' });
  const second = await decision(taskId, { question: '訂鋼筆助理的墨水' });
  assert.equal((await listed(first)).question, '訂@Agent的墨水，問 @Agent');
  assert.equal((await listed(second)).question, '訂鋼筆助理的墨水');
});

void test('while nobody can say whether a person may use a company Agent, a decision card says @Agent for it', async (t) => {
  const words = (shown: string) => '要請 ' + shown + ' 一起做嗎？';
  const card = await decision(await work(t), { question: words(fixtures.team.id) });
  assert.equal((await listed(card)).question, words(fixtures.team.id), 'Carol may use it');
  const silent = () => Promise.reject(new AuthzUnavailable());
  t.mock.method(fga, 'listUsableAgents', silent);
  t.mock.method(fga, 'useLevel', silent);
  assert.equal((await listed(card)).question, words('@Agent'));
});

// Each way a decision card reaches a person, with one hidden Agent in its question and in an option.
const asked = (shown: string): Words => ({ ...plain, question: '[warning] 要請 ' + shown + ' 一起做嗎？',
  options: [{ id: 'go', label: '請 ' + shown, detail: '' }, other] });

void test('the list of decision cards says @Agent for a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await decision(await work(t), asked(id));
  const { status, json } = await call('carol', '/decision-cards?status=pending');
  assert.equal(status, 200, JSON.stringify(json));
  assert.deepEqual(decisionCardList.parse(json).items.filter((item) => item.id === card).map(wordsOf), [asked('@Agent')]);
});

void test('an answered decision card says @Agent for a hidden Agent and keeps the note of the person who answered', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await decision(await work(t, 'awaiting_decision'), asked(id));
  const answer = { option_id: 'go', note: '找 ' + id + '，也就是鋼筆助理' };
  const { status, json } = await call('carol', '/decision-cards/' + card, answer);
  assert.equal(status, 200, JSON.stringify(json));
  const answered = decisionCardRecord.parse(json);
  assert.equal(answered.status, 'answered');
  assert.deepEqual(wordsOf(answered), asked('@Agent'));
  assert.deepEqual(answered.answer, answer);
});

void test('a pushed decision card says @Agent for a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await decision(await work(t, 'awaiting_decision'), asked(id));
  const asker = connect('carol');
  t.after(() => { asker.socket.close(); });
  await asker.ready;
  const { status, json } = await call('carol', '/decision-cards/' + card, { option_id: 'wait' });
  assert.equal(status, 200, JSON.stringify(json));
  const pushed = await waitUntil(() => asker.frames.flatMap((frame) =>
    frame.type === 'decision_card.decided' && frame.card.id === card ? [frame.card] : []).at(0), 5000, 'the pushed card');
  assert.deepEqual(wordsOf(pushed), asked('@Agent'));
});

/** The card of a reply that waits for its owner, in the words of `asked`. */
const heldReply = (taskId: string, id: string) =>
  decision(taskId, { ...asked(id), speech_draft: '假回覆', held_message_id: 'msg_' + randomUUID() });

void test('a decision card whose approval was refused says @Agent for a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await heldReply(await work(t, 'awaiting_decision'), id);
  t.mock.method(orchestrator, 'releaseAgentHeld', () => Promise.resolve({ refused: 'permission' }));
  const { status, json } = await call('carol', '/decision-cards/' + card + '/release', { body: '假回覆' });
  assert.equal(status, 200, JSON.stringify(json));
  const result = decisionCardReleaseResult.parse(json);
  assert.equal(result.refused, 'permission');
  assert.equal(result.card.status, 'pending');
  assert.deepEqual(wordsOf(result.card), asked('@Agent'));
});

void test('a decision card whose approval went out says @Agent for a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await heldReply(await work(t, 'awaiting_decision'), id);
  t.mock.method(orchestrator, 'releaseAgentHeld', () => Promise.resolve({}));
  const { status, json } = await call('carol', '/decision-cards/' + card + '/release', { body: '假回覆' });
  assert.equal(status, 200, JSON.stringify(json));
  const result = decisionCardReleaseResult.parse(json);
  assert.equal(result.refused, undefined);
  assert.equal(result.card.status, 'answered');
  assert.deepEqual(wordsOf(result.card), asked('@Agent'));
});

// Last of the decision cards: a card this one made unreadable would take the list from the tests after it.
void test('a decision card that @Agent would make too long says a shorter mark in all its fields, and the list can be read', async (t) => {
  const id = await hiddenAgent('小明');
  const taskId = await work(t);
  // One card is over the limit of a label (120), the other over that of a detail (1000).
  const words = (label: number, detail: number) => (shown: string, name: string): Words => ({ ...plain, question: '問 ' + shown + '：',
    options: [{ id: 'go', label: name.repeat(label), detail: name.repeat(detail) }, other] });
  const [longLabel, longDetail] = [words(60, 1), words(1, 500)];
  const first = await decision(taskId, { ...longLabel(id, '小明'), status: 'stopped' });
  const second = await decision(taskId, longDetail(id, '小明'));
  assert.deepEqual(wordsOf(await listed(first)), longLabel('◇', '◇'));
  assert.deepEqual(wordsOf(await listed(second)), longDetail('◇', '◇'));
});

// ---- Takeover cards -----------------------------------------------------------------------------------------------------

/** A waiting takeover card of Carol's Agent, stored with exactly this note. */
async function takeover(taskId: string, note: string) {
  const id = 'tko_' + randomUUID();
  await sql`insert into takeovers (id, tenant_id, task_id, agent_id, origin_user_id, requested_by_bridge, reason, site_origin, note,
      expires_at)
    values (${id}, ${tenantId}, ${taskId}, ${fixtures.carolsOwn.id}, ${people.carol.id}, 'brg_none', 'sign_in',
      'https://shop.example.test', ${note}, now())`.execute(admin);
  return id;
}
async function listedTakeover(id: string) {
  const list = await call('carol', '/takeovers');
  assert.equal(list.status, 200, 'the list of cards can be read');
  const card = takeoverList.parse(list.json).items.find((item) => item.id === id);
  assert.ok(card, 'the card is in the list');
  return card;
}
const noteFor = (shown: string, name: string) => '[warning] 請先登入，' + shown + ' 在等；' + name + '說 "好了" 再按';

void test('the list of takeover cards says @Agent for a hidden Agent and keeps the name of the Agent that asks', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await listedTakeover(await takeover(await work(t), noteFor(id, '鋼筆助理')));
  assert.equal(card.note, noteFor('@Agent', '@Agent'));
  assert.equal(card.agent_name, fixtures.carolsOwn.name);
});

void test('a takeover card that was just answered says @Agent for a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await takeover(await work(t), noteFor(id, '鋼筆助理'));
  const { status, json } = await call('carol', '/takeovers/' + card, { result: 'cancel' });
  assert.equal(status, 200, JSON.stringify(json));
  const answered = takeoverCard.parse(json);
  assert.equal(answered.state, 'cancelled');
  assert.equal(answered.note, noteFor('@Agent', '@Agent'));
});

void test('a takeover card whose work was started again says @Agent for a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const card = await takeover(await work(t, 'on_hold'), noteFor(id, '鋼筆助理'));
  await sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where tenant_id = ${tenantId}
    and id = ${card}`.execute(admin);
  const { status, json } = await call('carol', '/takeovers/' + card + '/reopen', {});
  assert.equal(status, 200, JSON.stringify(json));
  const reopened = takeoverCard.parse(json);
  assert.equal(reopened.state, 'expired');
  assert.equal(reopened.note, noteFor('@Agent', '@Agent'));
});

void test('a takeover card that @Agent would make too long says a shorter mark, and the list can be read', async (t) => {
  const id = await hiddenAgent('小明');
  const words = (shown: string, name: string) => '問 ' + shown + '：' + name.repeat(200);
  assert.ok(words(id, '小明').length <= 500 && words('@Agent', '@Agent').length > 500);
  assert.equal((await listedTakeover(await takeover(await work(t), words(id, '小明')))).note, words('◇', '◇'));
});
