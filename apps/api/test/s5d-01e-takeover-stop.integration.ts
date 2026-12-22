import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { before, test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { bridgePairResult, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { desktopOnlyApproveText, desktopProofMessage } from '@brain-ripple/contracts/desktop';
import type { DesktopProofFields } from '@brain-ripple/contracts/desktop';
import { paymentVerifyResponse, takeoverCard } from '@brain-ripple/contracts/takeover-payment';
import { withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { readTaskRow } from '../src/orchestration.ts';
import { requestTakeover } from '../src/takeover-payment.ts';
import { lockTakeovers } from '../src/takeover-waiting.ts';
import {
  admin, agent, audited, base, bridgeCall, call, claim, completeOk, db, events, expectError, orchestrator, people, personal, recordingAudit, send, task,
  tenantId, unique,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { acceptMcpTool } from './mcp-accepted-world.ts';
import { confirmedPair } from './pair-confirmed.ts';

type Event<T extends BridgeEvent['type']> = Extract<BridgeEvent, { type: T }>;
const step = (extra: Partial<Event<'action_request'>> = {}): Event<'action_request'> => ({
  type: 'action_request', level: 'A1', action: 'anything', detail: 'computer_click target=好',
  computer_use: { app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: 'click', target: '好', text_preview: null }, ...extra,
});
const notes = '7988408d7450371ae6708d6412e74bfd';
const mcpCall = (extra: Partial<Event<'action_request'>> = {}): Event<'action_request'> => ({
  type: 'action_request', level: 'A3', action: 'mcp.' + notes + '.search', detail: '{"query":"假資料"}',
  mcp: { server_key: notes, tool: 'search', schema_hash: 'a'.repeat(64), args_sha256: 'b'.repeat(64),
    args_json: '{"query":"假資料","page_id":"page-1"}' }, ...extra,
});
// The tool is one each person here accepted: an unknown one is refused before any of this.
before(async () => {
  for (const who of ['alice', 'bob'] as const) {
    await acceptMcpTool(admin, { tenantId, userId: people[who].id }, { server_key: notes, tool: 'search', schema_hash: 'a'.repeat(64) });
  }
});
/** Another action that needs a card. */
const command = (detail: string): Event<'action_request'> => ({ type: 'action_request', level: 'A3', action: 'claude.Bash', detail });
const shop = 'https://shop.example.test';
const takeover: Event<'takeover_request'> = { type: 'takeover_request', reason: 'sign_in', site_origin: shop, note: '假資料：要登入' };
const checkout: Event<'payment_request'> = {
  type: 'payment_request', merchant_origin: shop, payment_origins: [shop], items: [{ name: '假資料：咖啡豆', quantity: 1 }],
  currency: 'TWD', subtotal: 900, shipping: 100, tax: 0, total: 1000, agent_note: '假資料：我在結帳頁。',
};

/** A paired Mac with the desktop app and a key made here; Computer Use on unless told otherwise. */
async function mac(t: TestContext, who: Who, on = true) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const response = await call(who, '/bridges', await confirmedPair((p, b) => call(who, p, b), { device_name: unique('Mac'), desktop_key: key }));
  assert.equal(response.status, 201, JSON.stringify(response.json));
  const { bridge, token } = bridgePairResult.parse(response.json);
  const beat = async (running: string[] = []) => {
    const { status, json } = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: running,
      ...(on && { computer_use_enabled: true }) });
    assert.equal(status, 200, JSON.stringify(json));
    return heartbeatResponse.parse(json);
  };
  const prove = (fields: Pick<DesktopProofFields, 'kind' | 'id' | 'answer' | 'issued_at'> & Partial<DesktopProofFields>) =>
    sign(null, Buffer.from(desktopProofMessage({ scope: 'once', bridge_id: bridge.id, tenant_id: tenantId, user_id: people[who].id, ...fields })),
      privateKey).toString('base64url');
  const retire = async () => { await call(who, '/bridges/' + bridge.id, undefined, 'DELETE'); };
  t.after(retire);
  await beat();
  return { who, id: bridge.id, token, beat, prove, retire };
}
type Mac = Awaited<ReturnType<typeof mac>>;

/** A local task running on `on`, in its owner's DM with an agent of its own (so two of them run side by side). */
async function work(t: TestContext, on: Mac) {
  const sent = await send(on.who, (await agent(on.who, 'personal')).id, unique('操作 App'));
  assert.equal((await claim(on.token, sent.task.id)).local, true);
  t.after(async () => {
    await call(on.who, '/tasks/' + sent.task.id + '/cancel', {});
    await sql`update agent_tasks set finished_at = finished_at - interval '11 seconds' where id = ${sent.task.id}`.execute(admin);
  });
  return sent.task.id;
}
const one = async (on: Mac, taskId: string, event: BridgeEvent) => (await events(on.token, taskId, [event]))[0];

/** Opens a 「請你接手」 card on this task and reads it as its person sees it. */
async function handOver(on: Mac, taskId: string) {
  const asked = await one(on, taskId, takeover);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  return cardOf(on.who, taskId);
}
async function cardOf(who: Who, taskId: string) {
  const { items } = (await call(who, '/takeovers')).json as { items: unknown[] };
  const found = items.map((item) => takeoverCard.parse(item)).find((item) => item.task_id === taskId && item.state === 'waiting');
  assert.ok(found, 'the card waits');
  return found;
}
const answer = (who: Who, id: string, body: object) => call(who, '/takeovers/' + id, body);
const doneFields = (card: { id: string; created_at: string }) =>
  ({ kind: 'takeover', id: card.id, answer: 'done', issued_at: card.created_at }) as const;
const done = async (on: Mac, card: { id: string; created_at: string }) => {
  const response = await answer(on.who, card.id, { result: 'done', desktop_proof: on.prove(doneFields(card)) });
  assert.equal(response.status, 200, JSON.stringify(response.json));
};
/** 15 minutes pass. Nothing sweeps the card: the next request that asks for it does. */
const timeIsUp = (id: string) => sql`update takeovers set expires_at = clock_timestamp() - interval '1 second' where id = ${id}`.execute(admin);
const state = async (id: string) => (await sql<{ state: string }>`select state from takeovers where id = ${id}`.execute(admin)).rows[0].state;
const records = (action: string, objectId: string) => audited.filter((entry) => entry.action === action && entry.objectId === objectId)
  .map((entry) => entry.metadata);

/** Asks for a step that needs a card; `approve` gives that card's approval from its own Mac. */
async function stepCard(on: Mac, taskId: string) {
  const asked = await one(on, taskId, step());
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  assert.ok(asked.approval_id && asked.issued_at);
  return { id: asked.approval_id, issued_at: asked.issued_at };
}
async function approve(on: Mac, asked: { id: string; issued_at: string }, scope: 'once' | 'conversation_app' = 'once') {
  const response = await call(on.who, '/approvals/' + asked.id, { decision: 'approve', scope,
    desktop_proof: on.prove({ kind: 'computer_use_step', id: asked.id, answer: 'approve', scope, issued_at: asked.issued_at }) });
  assert.equal(response.status, 200, JSON.stringify(response.json));
}
/** A payment card of this task, approved; returns what the Bridge asks right before paying. */
async function payment(on: Mac, taskId: string) {
  const asked = await one(on, taskId, checkout);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  const id = asked.approval_id ?? '';
  const { created_at } = (await sql<{ created_at: Date }>`select created_at from approvals where id = ${id}`.execute(admin)).rows[0];
  const approved = await call(on.who, '/approvals/' + id, { decision: 'approve',
    desktop_proof: on.prove({ kind: 'approval', id, answer: 'approve', issued_at: created_at.toISOString() }) });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  return async () => {
    const { status, json } = await bridgeCall(on.token, '/payments/verify',
      { approval_id: id, step: 'submit', top_origin: shop, frame_origin: shop, total: 1000, currency: 'TWD' });
    assert.equal(status, 200, JSON.stringify(json));
    return paymentVerifyResponse.parse(json);
  };
}
const held = { outcome: 'denied', reason: 'takeover_waiting' };
const outcome = ({ outcome: result, reason }: { outcome: string; reason?: string }) => ({ outcome: result, ...(reason && { reason }) });

// ---- 「完成了，繼續」 ------------------------------------------------------------------------------------------------

void test('done needs the desktop app\'s proof for this very card while Computer Use may run, and counts once', async (t) => {
  const here = await mac(t, 'alice');
  const gone = await mac(t, 'alice');
  await gone.retire();
  const id = await work(t, here);
  const card = await handOver(here, id);
  const right = doneFields(card);
  const bobs = await mac(t, 'bob');
  const refused: [string, string | undefined][] = [
    ['none', undefined],
    ['another card', here.prove({ ...right, id: 'tko_' + randomUUID() })],
    ['another kind', here.prove({ ...right, kind: 'approval' })],
    ['a step\'s answer', here.prove({ ...right, answer: 'approve' })],
    ['another time', here.prove({ ...right, issued_at: new Date(Date.parse(card.created_at) + 1).toISOString() })],
    ['another person\'s Mac', bobs.prove(right)],
    ['another person', here.prove({ ...right, user_id: people.bob.id })],
    ['another company', here.prove({ ...right, tenant_id: 'tnt_other' })],
    ['an unpaired Mac', gone.prove(right)],
  ];
  for (const [what, proof] of refused) {
    await expectError(answer('alice', card.id, { result: 'done', ...(proof && { desktop_proof: proof }) }), 400, desktopOnlyApproveText);
    assert.equal(await state(card.id), 'waiting', what);
  }
  const seen = await fetch('http://' + base + '/api/bridge/takeovers/' + card.id, { headers: { authorization: 'Bearer ' + here.token } });
  assert.deepEqual(await seen.json(), { id: card.id, state: 'waiting' }, 'the Bridge never reads done');
  assert.deepEqual(records('takeover.decided', card.id), []);

  await done(here, card);
  assert.equal(await state(card.id), 'done');
  assert.equal(records('takeover.decided', card.id).length, 1);
  assert.equal((await answer('alice', card.id, { result: 'done', desktop_proof: here.prove(right) })).status, 409, 'a proof counts once');
});

void test('a card past its time is refused, also with a valid proof', async (t) => {
  const here = await mac(t, 'alice');
  const card = await handOver(here, await work(t, here));
  await timeIsUp(card.id);
  assert.equal((await answer('alice', card.id, { result: 'done', desktop_proof: here.prove(doneFields(card)) })).status, 409);
  assert.equal(await state(card.id), 'expired');
});

void test('「不做了」 and asking again never need the app, also while Computer Use runs', async (t) => {
  const here = await mac(t, 'alice');
  const stopped = await handOver(here, await work(t, here));
  assert.equal((await answer('alice', stopped.id, { result: 'cancel' })).status, 200);
  assert.equal(await state(stopped.id), 'cancelled');
  const late = await handOver(here, await work(t, here));
  await timeIsUp(late.id);
  await call('alice', '/takeovers');
  const again = await call('alice', '/takeovers/' + late.id + '/reopen', {});
  assert.equal(again.status, 200, JSON.stringify(again.json));
});

void test('without Computer Use done needs no proof', async (t) => {
  const here = await mac(t, 'carol', false);
  const card = await handOver(here, await work(t, here));
  assert.equal((await answer('carol', card.id, { result: 'done' })).status, 200);
});

// ---- What a waiting card stops ---------------------------------------------------------------------------------------

void test('while a card waits no step and no payment of its person goes on, whatever let it through before', async (t) => {
  const here = await mac(t, 'alice');
  const mine = await work(t, here);
  const other = await work(t, here);
  await approve(here, await stepCard(here, other), 'conversation_app');
  assert.equal((await here.beat([mine, other])).approvals.length, 1);
  assert.equal((await one(here, other, step())).outcome, 'allowed', 'this conversation, this app');
  const pay = await payment(here, other);
  const bobs = await mac(t, 'bob');
  const bobsTask = await work(t, bobs);

  const ends: [string, (card: Awaited<ReturnType<typeof handOver>>) => Promise<unknown>][] = [
    ['done', (card) => done(here, card)],
    ['cancel', (card) => answer('alice', card.id, { result: 'cancel' })],
    // Another task's card past its time stops nothing more, also when nobody swept it yet.
    ['expiry', (card) => timeIsUp(card.id)],
  ];
  for (const [name, end] of ends) {
    const asking = name === 'done' ? mine : await work(t, here);
    const card = await handOver(here, asking);
    assert.equal((await here.beat([asking, other])).takeover_waiting, true);
    for (const taskId of [asking, other]) {
      assert.deepEqual(outcome(await one(here, taskId, step())), held, name + ': its own card or grant');
      assert.deepEqual(outcome(await one(here, taskId, step({ allowed_by: 'app_setting' }))), held, name + ': this Mac\'s setting');
      assert.deepEqual(outcome(await one(here, taskId, checkout)), held, name + ': a payment asked for');
    }
    assert.deepEqual(await pay(), { ok: false, reason: 'takeover_waiting' }, name);
    assert.equal((await one(bobs, bobsTask, step({ allowed_by: 'app_setting' }))).outcome, 'allowed', name + ': someone else');
    await end(card);
    assert.equal((await one(here, other, step())).outcome, 'allowed', 'after ' + name);
    assert.equal((await here.beat([other])).takeover_waiting, undefined, 'after ' + name);
  }
  assert.deepEqual(await pay(), { ok: true }, 'the approved payment was held, not used up');
});

void test('while a card waits a password or a code is not asked for: it is told so and no card opens', async (t) => {
  const here = await mac(t, 'alice');
  const [asking, other] = [await work(t, here), await work(t, here)];
  const card = await handOver(here, asking);
  const opened = async () => (await sql<{ n: number }>`select count(*)::int as n from approvals
    where task_id in (${asking}, ${other})`.execute(admin)).rows[0]?.n;
  const fill = (field: 'password' | 'totp') => step({ detail: 'fill_login item_id=1 field=' + field,
    computer_use: { app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: 'fill', target: field, text_preview: null,
      fill: { item_name: '假資料：採購帳號', field, site: shop } } });
  for (const taskId of [asking, other]) {
    for (const field of ['password', 'totp'] as const) assert.deepEqual(outcome(await one(here, taskId, fill(field))), held, field);
  }
  assert.equal(await opened(), 0);
  // After it the same step asks as usual, so it was the waiting card that held it back.
  assert.equal((await answer('alice', card.id, { result: 'cancel' })).status, 200);
  assert.equal((await one(here, other, fill('password'))).outcome, 'pending');
  assert.equal(await opened(), 1);
});

void test('in one batch the card stops the step after it', async (t) => {
  const here = await mac(t, 'alice');
  const id = await work(t, here);
  const [before, opened, after] = await events(here.token, id,
    [step({ allowed_by: 'app_setting' }), takeover, step({ allowed_by: 'app_setting' })]);
  assert.deepEqual([before.outcome, opened.outcome], ['allowed', 'pending']);
  assert.deepEqual(outcome(after), held);
});

void test('its own card past its time still stops a task until it is swept: that task is about to wait', async (t) => {
  const here = await mac(t, 'alice');
  const id = await work(t, here);
  await timeIsUp((await handOver(here, id)).id);
  assert.deepEqual(outcome(await one(here, id, step({ allowed_by: 'app_setting' }))), held);
});

void test('after a takeover, also one asked for again, every step needs its own card and proof', async (t) => {
  const here = await mac(t, 'alice');
  const id = await work(t, here);
  await done(here, await handOver(here, id));
  const first = await stepCard(here, id);
  await expectError(call('alice', '/approvals/' + first.id, { decision: 'approve' }), 400);
  await approve(here, first);
  assert.deepEqual((await here.beat([id])).approvals.map(({ decision, approval_id }) => [decision, approval_id]), [['approve', first.id]],
    'approved after the takeover: delivered as usual');

  await timeIsUp((await handOver(here, id)).id);
  const { items } = (await call('alice', '/takeovers')).json as { items: { id: string; task_id: string; state: string }[] };
  const expired = items.find((item) => item.task_id === id && item.state === 'expired');
  assert.ok(expired);
  assert.equal((await call('alice', '/takeovers/' + expired.id + '/reopen', {})).status, 200);
  assert.equal((await task('alice', id)).status, 'queued');
  assert.equal((await claim(here.token, id)).local, true);
  const second = await stepCard(here, id);
  assert.notEqual(second.id, first.id);
  await expectError(call('alice', '/approvals/' + second.id, { decision: 'approve' }), 400);
});

// ---- A step approved around a takeover ---------------------------------------------------------------------------------

for (const when of ['before it opened', 'while it waited'] as const) {
  void test('a step approved ' + when + ' stays here during the takeover and is void afterwards', async (t) => {
    const here = await mac(t, 'alice');
    const id = await work(t, here);
    const other = await work(t, here);
    const asked = await stepCard(here, other);
    if (when === 'before it opened') await approve(here, asked);
    const card = await handOver(here, id);
    if (when === 'while it waited') await approve(here, asked);
    assert.deepEqual((await here.beat([id, other])).approvals, [], 'the person is at the screen');
    assert.deepEqual(records('computer_use.step_voided', asked.id), []);
    await done(here, card);
    assert.deepEqual((await here.beat([id, other])).approvals,
      [{ task_id: other, decision: 'reject', approval_id: asked.id, reason: 'takeover' }], 'asked on another screen');
    assert.deepEqual(records('computer_use.step_voided', asked.id), [{ task_id: other }]);
    assert.deepEqual((await here.beat([id, other])).approvals, [], 'once');
    assert.notEqual((await stepCard(here, other)).id, asked.id, 'the run asks again');
  });
}

void test('a step approved for the whole conversation is void after a takeover, and its grant stays', async (t) => {
  const here = await mac(t, 'alice');
  const other = await work(t, here);
  const asked = await stepCard(here, other);
  await approve(here, asked, 'conversation_app');
  const card = await handOver(here, await work(t, here));
  assert.deepEqual(outcome(await one(here, other, step())), held, 'the grant lets nothing through while the person is at the screen');
  await done(here, card);
  assert.deepEqual((await here.beat([other])).approvals,
    [{ task_id: other, decision: 'reject', approval_id: asked.id, reason: 'takeover' }], 'the step itself is never done');
  assert.deepEqual(records('computer_use.step_voided', asked.id), [{ task_id: other }]);
  assert.equal((await one(here, other, step())).outcome, 'allowed', 'the next step needs no new card');
});


/** Asks for an MCP call, or another action that needs a card, and reads its card. */
async function actionCard(on: Mac, taskId: string, event: Event<'action_request'>) {
  const asked = await one(on, taskId, event);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  return (await sql<{ id: string; created_at: Date }>`select id, created_at from approvals where task_id = ${taskId} and status = 'pending'`
    .execute(admin)).rows[0];
}
async function approveAction(on: Mac, asked: { id: string; created_at: Date }) {
  const response = await call(on.who, '/approvals/' + asked.id, { decision: 'approve',
    desktop_proof: on.prove({ kind: 'approval', id: asked.id, answer: 'approve', issued_at: asked.created_at.toISOString() }) });
  assert.equal(response.status, 200, JSON.stringify(response.json));
}

const consumed = async (id: string) =>
  (await sql<{ used: boolean }>`select consumed_at is not null as used from approvals where id = ${id}`.execute(admin)).rows[0].used;

void test('while a card waits no MCP call of its person goes on, and other actions still ask', async (t) => {
  const here = await mac(t, 'alice');
  const mine = await work(t, here);
  const other = await work(t, here);
  // Approved for a Mac that went away: the same call from this one would go through without a new card.
  const kept = await actionCard(here, other, mcpCall());
  await approveAction(here, kept);
  await sql`update approvals set requested_by_bridge = null where id = ${kept.id}`.execute(admin);
  const card = await handOver(here, mine);
  for (const taskId of [mine, other]) {
    assert.deepEqual(outcome(await one(here, taskId, mcpCall())), held, 'an approval kept for it changes nothing');
    assert.deepEqual(outcome(await one(here, taskId, mcpCall({ level: 'A1' }))), { outcome: 'denied' }, 'whatever level it names');
    assert.deepEqual(outcome(await one(here, taskId, mcpCall({ action: 'MCP.' + notes + '.search' }))),
      { outcome: 'denied', reason: 'mcp_unknown_tool' }, 'in any case');
  }
  assert.deepEqual((await sql<{ consumed_at: Date | null }>`select consumed_at from approvals where id = ${kept.id}`.execute(admin)).rows,
    [{ consumed_at: null }], 'not used up');
  const bobs = await mac(t, 'bob');
  await actionCard(bobs, await work(t, bobs), mcpCall());
  await actionCard(here, await work(t, here), command('echo mcp.' + notes + '.search'));
  await done(here, card);
  await actionCard(here, other, mcpCall({ mcp: { server_key: notes, tool: 'search', schema_hash: 'a'.repeat(64), args_sha256: 'c'.repeat(64),
    args_json: '{"query":"假資料：接手之後","page_id":"page-1"}' } }));
});

for (const when of ['before it opened', 'while it waited'] as const) {
  void test('an MCP call approved ' + when + ' stays here during the takeover and is void afterwards', async (t) => {
    const here = await mac(t, 'alice');
    const id = await work(t, here);
    const other = await work(t, here);
    const plain = await work(t, here);
    const asked = await actionCard(here, other, mcpCall());
    const bash = await actionCard(here, plain, command('echo 假資料'));
    if (when === 'before it opened') await approveAction(here, asked);
    const card = await handOver(here, id);
    if (when === 'while it waited') await approveAction(here, asked);
    await approveAction(here, bash);
    const running = [id, other, plain];
    assert.deepEqual((await here.beat(running)).approvals, [{ task_id: plain, decision: 'approve', approval_id: bash.id }], 'only what is no MCP call');
    assert.deepEqual(records('mcp.call_voided', asked.id), []);
    await done(here, card);
    assert.deepEqual((await here.beat(running)).approvals,
      [{ task_id: other, decision: 'reject', approval_id: asked.id, reason: 'takeover' }], 'asked before the person took over');
    assert.deepEqual(records('mcp.call_voided', asked.id), [{ task_id: other }]);
    assert.deepEqual(records('computer_use.step_voided', asked.id), [], 'not told as a Computer Use step');
    assert.deepEqual((await here.beat(running)).approvals, [], 'once');
    assert.notEqual((await actionCard(here, other, mcpCall())).id, asked.id, 'the run asks again');
  });
}

void test('an MCP call approved for another Mac before a takeover asks again after it, the very same call', async (t) => {
  const here = await mac(t, 'alice');
  const mine = await work(t, here);
  const other = await work(t, here);
  // Approved for a Mac that went away, then asked again from this one.
  const kept = async () => {
    const asked = await actionCard(here, other, mcpCall());
    await approveAction(here, asked);
    await sql`update approvals set requested_by_bridge = null where id = ${asked.id}`.execute(admin);
    return asked.id;
  };
  await done(here, await handOver(here, mine));
  await kept();
  assert.equal((await one(here, other, mcpCall())).outcome, 'allowed', 'approved after the takeover: no new card');
  const before = await kept();
  await done(here, await handOver(here, mine));
  assert.notEqual((await actionCard(here, other, mcpCall())).id, before);
  assert.equal(await consumed(before), false, 'never used');
});

void test('a resubmitted MCP card approved before a takeover lets nothing through after it, the very same call', async (t) => {
  const here = await mac(t, 'alice');
  const mine = await work(t, here);
  /** A draft kept, its run ended, resubmitted and approved: the task is queued again. */
  const resubmitted = async (event: Event<'action_request'>) => {
    const id = await work(t, here);
    const asked = await actionCard(here, id, event);
    assert.equal((await call('alice', '/approvals/' + asked.id, { decision: 'keep_draft' })).status, 200);
    await here.beat([id]);
    const ended = await bridgeCall(here.token, '/tasks/' + id + '/complete',
      { ...completeOk, status: 'on_hold', text: '假資料：草稿', summary: '假資料：草稿' });
    assert.equal(ended.status, 204, JSON.stringify(ended.json));
    assert.equal((await call('alice', '/approvals/' + asked.id + '/resubmit', {})).status, 201);
    const again = (await sql<{ id: string; created_at: Date }>`select id, created_at from approvals where task_id = ${id}
      and status = 'pending'`.execute(admin)).rows[0];
    await approveAction(here, again);
    return { id, card: again.id };
  };
  const named = async (id: string) => ((await claim(here.token, id)).approved_actions ?? []).map((item) => item.approval_id);

  const fine = await resubmitted(mcpCall());
  assert.deepEqual(await named(fine.id), [fine.card]);
  assert.equal((await one(here, fine.id, mcpCall({ approval_id: fine.card }))).outcome, 'allowed', 'nobody took over');

  // Its new run already knows the card when the person takes over for another task.
  const known = await resubmitted(mcpCall());
  assert.deepEqual(await named(known.id), [known.card]);
  await done(here, await handOver(here, mine));
  assert.notEqual((await actionCard(here, known.id, mcpCall({ approval_id: known.card }))).id, known.card);
  assert.equal(await consumed(known.card), false, 'never used');

  const late = await resubmitted(mcpCall());
  await done(here, await handOver(here, mine));
  assert.deepEqual(await named(late.id), []);

  // What is no MCP call keeps its approval.
  const echo = command('echo 假資料');
  const plain = await resubmitted(echo);
  await done(here, await handOver(here, mine));
  assert.deepEqual(await named(plain.id), [plain.card]);
  assert.equal((await one(here, plain.id, { ...echo, approval_id: plain.card })).outcome, 'allowed');
});

void test('a rejected MCP call is told at once, also while a card waits', async (t) => {
  const here = await mac(t, 'alice');
  const other = await work(t, here);
  const asked = await actionCard(here, other, mcpCall());
  await handOver(here, await work(t, here));
  assert.equal((await call('alice', '/approvals/' + asked.id, { decision: 'reject' })).status, 200);
  assert.equal((await task('alice', other)).status, 'cancelled');
});

void test('a rejected step is told at once, also while a card waits', async (t) => {
  const here = await mac(t, 'alice');
  const other = await work(t, here);
  const asked = await stepCard(here, other);
  await handOver(here, await work(t, here));
  assert.equal((await call('alice', '/approvals/' + asked.id, { decision: 'reject' })).status, 200);
  assert.equal((await task('alice', other)).status, 'cancelled');
});

// ---- At the same moment ------------------------------------------------------------------------------------------------

const session = { tenantId, userId: people.alice.id };
const pidOf = async (tx: DbTransaction) => (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(tx)).rows[0].pid;
/** True once another connection waits for a lock that `pid` holds, within 5 s. */
async function someoneWaitsFor(pid: number) {
  for (let i = 0; i < 250; i++) {
    const { n } = (await sql<{ n: string }>`select count(*) as n from pg_stat_activity
      where ${pid}::int = any(pg_blocking_pids(pid))`.execute(admin)).rows[0];
    if (Number(n) > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

void test('a card that opens first is seen by everything of another task that arrives before it commits', async (t) => {
  const here = await mac(t, 'alice');
  const other = await work(t, here);
  const pay = await payment(here, other);
  const approved = await stepCard(here, other);
  await approve(here, approved);
  const paths: [string, () => Promise<unknown>, unknown][] = [
    ['a step', async () => outcome(await one(here, other, step({ allowed_by: 'app_setting' }))), held],
    ['an MCP call', async () => outcome(await one(here, other, mcpCall())), held],
    ['a payment asked for', async () => outcome(await one(here, other, checkout)), held],
    ['a payment about to go out', pay, { ok: false, reason: 'takeover_waiting' }],
    ['an approved step on its way', async () => (await here.beat([other])).approvals.filter((item) => item.approval_id === approved.id), []],
  ];
  for (const [name, start, expected] of paths) {
    const asking = await work(t, here);
    let result: Promise<unknown> | undefined;
    await withSession(db, session, async (tx) => {
      await lockTakeovers(tx, session, 'open');
      const row = await readTaskRow(tx, session, asking, true);
      assert.ok(row);
      await requestTakeover(orchestrator, recordingAudit, tx, session, row, takeover, here.id);
      result = start();
      assert.equal(await someoneWaitsFor(await pidOf(tx)), true, name + ' waits for the card');
    });
    assert.deepEqual(await result, expected, name);
    assert.equal((await answer('alice', (await cardOf('alice', asking)).id, { result: 'cancel' })).status, 200);
  }
});

void test('a card waits for a step or payment that came first', async (t) => {
  const here = await mac(t, 'alice');
  const asking = await work(t, here);
  let opened: ReturnType<typeof one> | undefined;
  await withSession(db, session, async (tx) => {
    await lockTakeovers(tx, session, 'read');
    opened = one(here, asking, takeover);
    assert.equal(await someoneWaitsFor(await pidOf(tx)), true);
    assert.equal((await sql`select 1 from takeovers where task_id = ${asking}`.execute(admin)).rows.length, 0);
  });
  assert.equal((await opened)?.outcome, 'pending');
});

/**
 * A tool of Alice's own, accepted now, and a call of it. `again`: the tool, or its server, accepted once more (as
 * turning it off and on does), so that no card made before counts.
 */
async function ownTool() {
  const mcp = { server_key: randomUUID().replaceAll('-', ''), tool: 'search', schema_hash: 'c'.repeat(64),
    args_sha256: 'd'.repeat(64), args_json: '{"query":"假資料","page_id":"page-1"}' };
  await acceptMcpTool(admin, { tenantId, userId: people.alice.id }, mcp);
  const event = mcpCall({ action: 'mcp.' + mcp.server_key + '.search', mcp });
  const again = async (what: 'tool' | 'server' = 'tool') => {
    await sql`update ${sql.table(what === 'tool' ? 'mcp_tools_accepted' : 'mcp_servers')} set accepted_at = now()
      where server_key = ${mcp.server_key}`.execute(admin);
  };
  return { event, again };
}
const statusOf = async (id: string) =>
  (await sql<{ status: string }>`select status from approvals where id = ${id}`.execute(admin)).rows[0].status;

void test('an MCP approval made before its tool was accepted again is used on no path', async (t) => {
  const here = await mac(t, 'alice');
  /** A running task with an approved card for a call of a new tool; the tool or its server accepted again after it. */
  const approved = async (late: 'tool' | 'server' | null) => {
    const tool = await ownTool();
    const id = await work(t, here);
    const card = await actionCard(here, id, tool.event);
    await approveAction(here, card);
    if (late) await tool.again(late);
    return { ...tool, id, card: card.id };
  };
  for (const late of [null, 'tool', 'server'] as const) {
    const what = late ? 'its ' + late + ' accepted again after the card' : 'control';
    // 1. The request names the card.
    const named = await approved(late);
    const used = await one(here, named.id, { ...named.event, approval_id: named.card });
    assert.equal(used.outcome, late ? 'pending' : 'allowed', 'named: ' + what);
    assert.equal(await consumed(named.card), late === null, 'named: ' + what);
    // 2. Another Mac asked for it and the run moved here.
    const moved = await approved(late);
    await sql`update approvals set requested_by_bridge = null where id = ${moved.card}`.execute(admin);
    assert.equal((await one(here, moved.id, moved.event)).outcome, late ? 'pending' : 'allowed', 'moved: ' + what);
    assert.equal(await consumed(moved.card), late === null, 'moved: ' + what);
    // 3. The answer handed to the Mac that asked: no, and the card stops, so the run ends as refused.
    const told = await approved(late);
    const heard = (await here.beat([told.id])).approvals.filter((entry) => entry.task_id === told.id);
    assert.deepEqual(heard, [late ? { task_id: told.id, decision: 'reject', approval_id: told.card, reason: 'mcp_stopped' }
      : { task_id: told.id, decision: 'approve', approval_id: told.card }], 'told: ' + what);
    assert.equal(await statusOf(told.card), late ? 'stopped' : 'approved', 'told: ' + what);
  }
  // The card's own arguments are checked, not only the text its match was made of.
  const other = await approved(null);
  await sql`update approvals set mcp_args_sha256 = ${'e'.repeat(64)} where id = ${other.card}`.execute(admin);
  assert.equal((await one(here, other.id, { ...other.event, approval_id: other.card })).outcome, 'pending', 'other arguments');
  // Past its time, the Mac that asked hears no.
  const old = await approved(null);
  await sql`update approvals set expires_at = clock_timestamp() - interval '1 second' where id = ${old.card}`.execute(admin);
  assert.deepEqual((await here.beat([old.id])).approvals.filter((entry) => entry.task_id === old.id),
    [{ task_id: old.id, decision: 'reject', approval_id: old.card, reason: 'mcp_stopped' }], 'past its time');
});

void test('a kept MCP card is sent again and handed on only while its tool is the one accepted', async (t) => {
  const here = await mac(t, 'alice');
  /** A draft kept and its run ended on hold. */
  const kept = async () => {
    const tool = await ownTool();
    const id = await work(t, here);
    const card = await actionCard(here, id, tool.event);
    assert.equal((await call('alice', '/approvals/' + card.id, { decision: 'keep_draft' })).status, 200);
    await here.beat([id]);
    const ended = await bridgeCall(here.token, '/tasks/' + id + '/complete',
      { ...completeOk, status: 'on_hold', text: '假資料：草稿', summary: '假資料：草稿' });
    assert.equal(ended.status, 204, JSON.stringify(ended.json));
    return { ...tool, id, card: card.id };
  };
  const resubmit = (id: string) => call('alice', '/approvals/' + id + '/resubmit', {});
  const identity = (id: string) => sql<Record<string, string | null>>`select mcp_server_key, mcp_tool, mcp_schema_hash,
    mcp_args_sha256 from approvals where id = ${id}`.execute(admin).then((result) => result.rows[0]);

  const late = await kept();
  await late.again();
  assert.equal((await resubmit(late.card)).status, 409, 'accepted again after the card');
  assert.equal(await statusOf(late.card), 'kept');

  /** Sent again and approved: the four columns are the old card's, and the new run is told of it unless `stale`. */
  for (const stale of [false, true]) {
    const sent = await kept();
    assert.equal((await resubmit(sent.card)).status, 201, 'control, the tool unchanged');
    const again = (await sql<{ id: string; created_at: Date }>`select id, created_at from approvals where task_id = ${sent.id}
      and status = 'pending'`.execute(admin)).rows[0];
    assert.deepEqual(await identity(again.id), await identity(sent.card), 'the call it is for is copied');
    await approveAction(here, again);
    if (stale) await sent.again();
    const named = ((await claim(here.token, sent.id)).approved_actions ?? []).map((item) => item.approval_id);
    assert.deepEqual(named, stale ? [] : [again.id], stale ? 'accepted again after it' : 'control');
    assert.equal(await statusOf(again.id), stale ? 'stopped' : 'approved');
  }
});
