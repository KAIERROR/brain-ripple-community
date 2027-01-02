// A batch of task events sent again under the same number (header Bridge-Batch), for what the Bridge does on the Mac: a
// Computer Use step or an MCP call that was allowed the first time is denied the second time, because the Bridge asks
// for it again as a new step. A card that waits is the same card. The rest: resent-event-batches.integration.ts.
// Shared world: dm-world.ts. Fake data.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { desktopProofMessage } from '@brain-ripple/contracts/desktop';
import type { DesktopProofFields } from '@brain-ripple/contracts/desktop';
import { takeoverCard } from '@brain-ripple/contracts/takeover-payment';
import {
  admin, agent, api, audited, bridgeCall, call, claim, events, people, personal, send, tenantId, unique,
} from './dm-world.ts';
import { acceptMcpTool } from './mcp-accepted-world.ts';
import { approvalsOf, endAll, numbered } from './numbered-batch.ts';

type Action = Extract<BridgeEvent, { type: 'action_request' }>;
const hex = (bytes: number) => randomBytes(bytes).toString('hex');

/** One kind of thing the Bridge does on the Mac: how it asks, what its card is signed as and how far one yes may go. */
interface Kind {
  ask: () => Promise<Action>;
  proof: DesktopProofFields['kind'];
  scope: NonNullable<DesktopProofFields['scope']>;
  record: string;
}
const computerUse: Kind = {
  // To look: a step that one yes for the conversation lets through (goesWithoutAsking). A click is asked for every time.
  ask: () => Promise.resolve({
    type: 'action_request', level: 'A1', action: 'anything', detail: 'computer_read target=好',
    computer_use: { app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: 'read', target: '好', text_preview: null },
  }),
  proof: 'computer_use_step', scope: 'conversation_app', record: 'computer_use.step_allowed',
};
const mcp: Kind = {
  // A made-up server and a tool that Alice accepted: any other is refused before a card.
  ask: async () => {
    const tool = { server_key: hex(16), tool: 'search_docs', schema_hash: hex(32) };
    await acceptMcpTool(admin, { tenantId, userId: people.alice.id }, tool);
    return { type: 'action_request', level: 'A3', action: 'mcp.' + tool.server_key + '.' + tool.tool, detail: '{"query":"假資料"}',
      mcp: { ...tool, args_sha256: hex(32), args_json: '{"query":"假資料","page_id":"page-1"}',
        accepted_id: randomBytes(24).toString('base64url') } };
  },
  proof: 'approval', scope: 'conversation_tool', record: 'mcp.call_allowed',
};

/** A paired Mac of Alice's with the desktop app and a key made here, Computer Use on. */
async function mac(t: TestContext) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const response = await call('alice', '/bridges', { device_name: unique('Mac'), desktop_key: key });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  const { bridge, token } = bridgePairResult.parse(response.json);
  t.after(async () => {
    await endAll('alice');
    await call('alice', '/bridges/' + bridge.id, undefined, 'DELETE');
  });
  const beat = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));
  const prove = (fields: Pick<DesktopProofFields, 'kind' | 'id' | 'answer' | 'issued_at'> & Partial<DesktopProofFields>) =>
    sign(null, Buffer.from(desktopProofMessage({ scope: 'once', bridge_id: bridge.id, tenant_id: tenantId, user_id: people.alice.id,
      ...fields })), privateKey).toString('base64url');
  return { token, prove };
}
type Mac = Awaited<ReturnType<typeof mac>>;

/** A local task running on this Mac, in Alice's messages with an Agent of its own. */
async function work(on: Mac) {
  const sent = await send('alice', (await agent('alice', 'personal')).id, unique('操作 App'));
  assert.equal((await claim(on.token, sent.task.id)).local, true);
  return { token: on.token, id: sent.task.id };
}

/** Alice allowed this for the whole conversation, and one batch was let through with it. */
async function letThrough(t: TestContext, kind: Kind) {
  const here = await mac(t);
  const on = await work(here);
  const event = await kind.ask();
  const [asked] = await events(on.token, on.id, [event]);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  assert.ok(asked.approval_id && asked.issued_at);
  const yes = await call('alice', '/approvals/' + asked.approval_id, { decision: 'approve', scope: kind.scope,
    desktop_proof: here.prove({ kind: kind.proof, id: asked.approval_id, answer: 'approve', scope: kind.scope, issued_at: asked.issued_at }) });
  assert.equal(yes.status, 200, JSON.stringify(yes.json));
  const number = randomUUID();
  assert.deepEqual(await numbered(on, number, [event]), [{ index: 0, outcome: 'allowed' }]);
  return { here, on, event, number, approval: asked.approval_id };
}
const letThroughCount = (kind: Kind, taskId: string) =>
  audited.filter((entry) => entry.action === kind.record && entry.objectId === taskId).length;

/** Another task of Alice's asks her to take over the browser; her card waits. */
async function handOver(here: Mac) {
  const other = await work(here);
  const [asked] = await events(other.token, other.id, [{ type: 'takeover_request', reason: 'sign_in',
    site_origin: 'https://shop.example.test', note: '假資料：要登入' }]);
  assert.equal(asked.outcome, 'pending', JSON.stringify(asked));
  const { items } = (await call('alice', '/takeovers')).json as { items: unknown[] };
  const card = items.map((item) => takeoverCard.parse(item)).find((item) => item.task_id === other.id && item.state === 'waiting');
  assert.ok(card, 'the card waits');
  return card;
}

/** The second try while Alice has the browser, and after she gave it back: never the kept yes. */
async function duringTakeover(t: TestContext, kind: Kind) {
  const { here, on, event, number } = await letThrough(t, kind);
  await handOver(here);
  assert.deepEqual(await numbered(on, number, [event]), [{ index: 0, outcome: 'denied', reason: 'takeover_waiting' }]);
}
async function afterTakeover(t: TestContext, kind: Kind) {
  const { here, on, event, number } = await letThrough(t, kind);
  const card = await handOver(here);
  const done = await call('alice', '/takeovers/' + card.id, { result: 'done',
    desktop_proof: here.prove({ kind: 'takeover', id: card.id, answer: 'done', issued_at: card.created_at }) });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.deepEqual(await numbered(on, number, [event]), [{ index: 0, outcome: 'denied' }]);
}
/** The second try after Alice took the permission back: denied, with no new card and no other record of a yes. */
async function afterWithdrawal(t: TestContext, kind: Kind) {
  const { on, event, number, approval } = await letThrough(t, kind);
  const { rows: [grant] } = await sql<{ id: string }>`select id from computer_use_grants where tenant_id = ${tenantId}
    and approval_id = ${approval}`.execute(admin);
  const ended = await call('alice', api(agentApiPaths.computerUseGrant(grant.id)), undefined, 'DELETE');
  assert.equal(ended.status, 204, JSON.stringify(ended.json));
  const [cards, records] = [await approvalsOf(on.id), letThroughCount(kind, on.id)];
  assert.ok(records > 0, 'the first try is on record');
  assert.deepEqual(await numbered(on, number, [event]), [{ index: 0, outcome: 'denied' }]);
  assert.deepEqual([await approvalsOf(on.id), letThroughCount(kind, on.id)], [cards, records]);
}

/** The card of the first try still waits: the second gets the same one, with all the Bridge needs to show it. */
async function sameCard(t: TestContext, event: Action) {
  const on = await work(await mac(t));
  const number = randomUUID();
  const first = await numbered(on, number, [event]);
  assert.equal(first[0].outcome, 'pending', JSON.stringify(first));
  const again = await numbered(on, number, [event]);
  assert.equal(await approvalsOf(on.id), 1);
  assert.deepEqual(again, first);
  return first[0];
}

void test('a command that waits for approval keeps its one card when its batch is sent again', async (t) => {
  const card = await sameCard(t, { type: 'action_request', level: 'A3', action: 'claude.Bash', detail: '假資料：ls' });
  assert.ok(card.approval_id);
});
void test('a Computer Use step that waits for approval keeps its card and its time when its batch is sent again', async (t) => {
  const card = await sameCard(t, await computerUse.ask());
  assert.ok(card.approval_id && card.issued_at);
});

void test('an allowed Computer Use step sent again is held while its person has the browser', (t) => duringTakeover(t, computerUse));
void test('an allowed MCP call sent again is held while its person has the browser', (t) => duringTakeover(t, mcp));
void test('an allowed Computer Use step sent again is denied after a takeover ended', (t) => afterTakeover(t, computerUse));
void test('an allowed MCP call sent again is denied after a takeover ended', (t) => afterTakeover(t, mcp));
void test('an allowed Computer Use step sent again is denied after its permission was taken back', (t) => afterWithdrawal(t, computerUse));
void test('an allowed MCP call sent again is denied after its permission was taken back', (t) => afterWithdrawal(t, mcp));
