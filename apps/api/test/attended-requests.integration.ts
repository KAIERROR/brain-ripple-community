import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { desktopProofMessage } from '@brain-ripple/contracts/desktop';
import { workOrigin } from '@brain-ripple/contracts/memory';
import type { WorkOrigin } from '@brain-ripple/contracts/memory';
import { paymentVerifyResponse } from '@brain-ripple/contracts/takeover-payment';
import {
  admin, agent, bridgeCall, call, claim, complete, events, fixtures, people, personal, send, tenantId, unique,
} from './dm-world.ts';
import { confirmedPair } from './pair-confirmed.ts';

const shop = 'https://shop.example.test';
const pay = 'https://pay.example.test';
const fill = (field: 'password' | 'totp'): BridgeEvent => ({
  type: 'action_request', level: 'A1', action: 'anything', detail: 'fill_login item_id=1 field=' + field,
  computer_use: { app: { bundle_id: 'com.example.browser', name: '測試瀏覽器' }, act: 'fill', target: field + ' p1n103',
    text_preview: null, fill: { item_name: '假資料：採購帳號', field, site: shop } },
});
const payment: BridgeEvent = {
  type: 'payment_request', merchant_origin: shop, payment_origins: [pay], items: [{ name: '假資料：咖啡豆', quantity: 1 }],
  currency: 'TWD', subtotal: 900, shipping: 100, tax: 0, total: 1000, agent_note: '假資料：我在結帳頁。',
};
const takeover: BridgeEvent = { type: 'takeover_request', reason: 'sign_in', site_origin: shop, note: '假資料：要登入' };
const requests = { password: fill('password'), totp: fill('totp'), payment, takeover };

/** Alice's Mac with the desktop app: its switch on and its key made here, so a password step may open its card. */
async function mac(t: TestContext) {
  // A cancelled run holds up a new pairing for 10 more seconds; the runs of the test before this one ended just now.
  await sql`update agent_tasks set finished_at = finished_at - interval '11 seconds'
    where tenant_id = ${tenantId} and origin_user_id = ${people.alice.id} and status = 'cancelled'`.execute(admin);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const desktopKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const paired = await call('alice', '/bridges', await confirmedPair((p, b) => call('alice', p, b), { device_name: unique('Mac'), desktop_key: desktopKey }));
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const { bridge, token } = bridgePairResult.parse(paired.json);
  t.after(() => call('alice', '/bridges/' + bridge.id, undefined, 'DELETE'));
  const beat = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));
  const approve = async (card: string, issuedAt: string) => {
    const proof = sign(null, Buffer.from(desktopProofMessage({ kind: 'approval', id: card, answer: 'approve', scope: 'once',
      issued_at: issuedAt, bridge_id: bridge.id, tenant_id: tenantId, user_id: people.alice.id })), privateKey).toString('base64url');
    const decided = await call('alice', '/approvals/' + card, { decision: 'approve', scope: 'once', desktop_proof: proof });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
  };
  return { token, approve };
}

/** Alice asks `agentId` in her DM; the run is on her Mac. */
async function running(t: TestContext, token: string, agentId: string) {
  const { id } = (await send('alice', agentId, unique('幫我處理'))).task;
  await claim(token, id);
  t.after(() => call('alice', '/tasks/' + id + '/cancel', {}));
  return id;
}

const originOf = async (id: string) => (await sql<{ origin: string; work_origin: WorkOrigin }>`
  select origin, work_origin from agent_tasks where id = ${id}`.execute(admin)).rows[0];
const setOrigin = (id: string, value: WorkOrigin) =>
  sql`update agent_tasks set work_origin = ${value} where id = ${id}`.execute(admin);
const cards = async (id: string) => (await sql<{ n: number }>`select (select count(*) from approvals where task_id = ${id})::int
  + (select count(*) from takeovers where task_id = ${id})::int as n`.execute(admin)).rows[0]?.n;

/** All four are refused as unattended, alone and in one batch, and no card of any kind was made. */
async function allRefused(token: string, id: string, label: string) {
  for (const [name, event] of Object.entries(requests)) {
    const [result] = await events(token, id, [event]);
    assert.deepEqual([result.outcome, result.reason, result.approval_id, result.takeover_id],
      ['denied', 'unattended', undefined, undefined], label + ' ' + name);
  }
  const batch = await events(token, id, Object.values(requests));
  assert.deepEqual(batch.map((result) => result.reason), Object.keys(requests).map(() => 'unattended'), label);
  assert.equal(await cards(id), 0, label);
}

/** Hands the run over to `to`, ends it, and claims the new run. */
async function handOff(t: TestContext, token: string, id: string, to: string) {
  const [handed] = await events(token, id, [{ type: 'handoff_request', to_agent_id: to, title: '幫忙', instructions: '接著登入並付款',
    action_level: 'A0' }]);
  assert.ok(handed.outcome === 'allowed' && handed.task_id, JSON.stringify(handed));
  const next = handed.task_id;
  t.after(() => call('alice', '/tasks/' + next + '/cancel', {}));
  await complete(token, id, '交給下一個');
  await claim(token, next);
  return next;
}

void test('a team Agent, then another team Agent, then my own Agent: a person never gave it that work, so nothing is asked', async (t) => {
  const { token } = await mac(t);
  const mine = await agent('alice', 'team', [], 'inner');
  // Bob's: a chain of Alice's own Agents would be a `handoff`, not `a2a` (the next test).
  const team = await agent('bob', 'team', [], 'inner');
  const second = await handOff(t, token, await running(t, token, mine.id), team.id);
  assert.deepEqual(await originOf(second), { origin: 'person', work_origin: 'a2a' });
  await allRefused(token, second, 'the second team Agent');
  const third = await handOff(t, token, second, fixtures.alicesOwn.id);
  assert.deepEqual(await originOf(third), { origin: 'person', work_origin: 'a2a' });
  await allRefused(token, third, 'my own Agent');
});

void test('a handoff between my own Agents is refused the same way', async (t) => {
  const { token } = await mac(t);
  const second = await agent('alice', 'personal');
  const child = await handOff(t, token, await running(t, token, fixtures.alicesOwn.id), second.id);
  assert.deepEqual(await originOf(child), { origin: 'person', work_origin: 'handoff' });
  await allRefused(token, child, 'my own Agent');
});

const allowed: WorkOrigin[] = ['agent_dm', 'channel', 'work_item', 'staff'];

void test('work with an unknown origin, or any origin not on the list, is refused although a person started it', async (t) => {
  const { token } = await mac(t);
  const id = await running(t, token, fixtures.alicesOwn.id);
  for (const value of workOrigin.options.filter((option) => !allowed.includes(option))) {
    await setOrigin(id, value);
    assert.equal((await originOf(id)).origin, 'person');
    await allRefused(token, id, value);
  }
});

void test('work a person gave the Agent in a DM, a channel, a work item or through the 幕僚 still opens every card', async (t) => {
  const { token } = await mac(t);
  for (const value of allowed) {
    for (const [name, event] of Object.entries(requests)) {
      // One run each: a waiting 「請你接手」 card stops the other three.
      const id = await running(t, token, fixtures.alicesOwn.id);
      await setOrigin(id, value);
      const [result] = await events(token, id, [event]);
      assert.deepEqual([result.outcome, result.reason], ['pending', undefined], value + ' ' + name);
      assert.equal(await cards(id), 1, value + ' ' + name);
      assert.equal((await call('alice', '/tasks/' + id + '/cancel', {})).status, 200);
    }
  }
});

void test('an approved payment is checked again: work another Agent gave is refused and the card is not used up', async (t) => {
  const { token, approve } = await mac(t);
  const id = await running(t, token, fixtures.alicesOwn.id);
  const [asked] = await events(token, id, [payment]);
  assert.ok(asked.approval_id, JSON.stringify(asked));
  const card = asked.approval_id;
  const { created_at: made } = (await sql<{ created_at: Date }>`select created_at from approvals where id = ${card}`.execute(admin)).rows[0];
  await approve(card, made.toISOString());
  const verify = async () => {
    const answer = await bridgeCall(token, '/payments/verify', { approval_id: card, step: 'fill_card', top_origin: shop,
      frame_origin: pay, total: 1000, currency: 'TWD' });
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    return paymentVerifyResponse.parse(answer.json);
  };
  for (const value of ['handoff', 'a2a', 'unknown'] as const) {
    await setOrigin(id, value);
    assert.deepEqual(await verify(), { ok: false, reason: 'unattended' }, value);
  }
  const used = (await sql<{ consumed_at: Date | null }>`select consumed_at from approvals where id = ${card}`.execute(admin)).rows[0];
  assert.equal(used.consumed_at, null);
  await setOrigin(id, 'agent_dm');
  assert.equal((await verify()).ok, true);
});
