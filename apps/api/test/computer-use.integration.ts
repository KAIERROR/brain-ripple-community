import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely';
import type { DatabaseConnection, KyselyPlugin } from 'kysely';
import { agentApiPaths, approvalRecord, computerUseGrantList, desktopProofNeeded } from '@brain-ripple/contracts/a2a';
import type { Approval } from '@brain-ripple/contracts/a2a';
import { bridgePairResult, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, levelRaiseList, raiseNeedsButton } from '@brain-ripple/contracts/dm';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { computerUseElsewhereText, desktopOnlyApproveText, desktopProofFields, desktopProofMessage } from '@brain-ripple/contracts/desktop';
import type { DesktopProofFields } from '@brain-ripple/contracts/desktop';
import { mcpServerKey } from '@brain-ripple/contracts/mcp-identity';
import { tierChangeList } from '@brain-ripple/contracts/members';
import type { McpCall } from '@brain-ripple/contracts/bridge';
import { makeGrant, makeMcpGrant, mcpGrantFor, notOwnAgentGrant, requireCardProof } from '../src/computer-use.ts';
import { ApiError } from '../src/http.ts';
import { mcpCallLevel } from '../src/mcp-accepted.ts';
import { mcpToolBridges } from '../src/mcp-calls.ts';
import { riskIndex } from '../src/mcp-risk-table.ts';
import { withSession } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { readTaskRow, toTask } from '../src/orchestration.ts';
import {
  admin, agent, api, audited, bridgeCall, call, card, claim, complete, completeOk, connect, db, events, expectError, fixtures,
  orchestrator, people, personal, scope, send, task, tenantId, unique, waitUntil,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { acceptMcpTool } from './mcp-accepted-world.ts';

type Step = Extract<BridgeEvent, { type: 'action_request' }>;
const notes = { bundle_id: 'com.example.notes', name: '備忘錄' };
const secretText = 'typed-text-' + randomUUID();
const step = (extra: Partial<Step> = {}, app = notes): Step => ({
  type: 'action_request', level: 'A1', action: 'anything', detail: 'computer_type target=標題',
  computer_use: {
    app, act: 'type', target: '標題', text_preview: secretText, text_length: secretText.length, text_plain: true, text_field: true,
  }, ...extra,
});

/** A Mac with the desktop app: paired with a key made here, its switch on unless told otherwise. */
async function mac(t: TestContext, who: Who, on = true) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const desktopKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const response = await call(who, '/bridges', { device_name: unique('Mac'), desktop_key: desktopKey });
  assert.equal(response.status, 201, JSON.stringify(response.json));
  const { bridge, token } = bridgePairResult.parse(response.json);
  const beat = async (running: string[] = [], extra: object = { computer_use_enabled: true }) => {
    const { status, json } = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: running, ...extra });
    assert.equal(status, 200, JSON.stringify(json));
    return heartbeatResponse.parse(json);
  };
  const prove = (fields: Pick<DesktopProofFields, 'kind' | 'id' | 'answer' | 'issued_at'> & Partial<DesktopProofFields>) =>
    sign(null, Buffer.from(desktopProofMessage({ scope: 'once', bridge_id: bridge.id, tenant_id: tenantId, user_id: people[who].id, ...fields })),
      privateKey).toString('base64url');
  const retire = async () => { await call(who, '/bridges/' + bridge.id, undefined, 'DELETE'); };
  t.after(retire);
  await beat([], on ? { computer_use_enabled: true } : {});
  return { id: bridge.id, token, beat, prove, retire };
}
type Mac = Awaited<ReturnType<typeof mac>>;

async function end(taskId: string) {
  await call('alice', '/tasks/' + taskId + '/cancel', {});
  await sql`update agent_tasks set computer_use_seen = false where id = ${taskId}`.execute(admin);
}

/** A local task of Alice's running on `on`, in her DM with `agentId`. */
async function work(t: TestContext, on: Mac, agentId = fixtures.alicesOwn.id, extra: object = {}) {
  const sent = await send('alice', agentId, unique('操作 App'), extra);
  const claimed = await claim(on.token, sent.task.id);
  assert.equal(claimed.local, true);
  t.after(() => end(sent.task.id));
  return { id: sent.task.id, conversation: claimed.conversation_id };
}
const one = async (on: Mac, taskId: string, event: BridgeEvent) => {
  const [result] = await events(on.token, taskId, [event]);
  return result;
};
/** Asks for a step or a tool that needs a card and returns that card, with the kind its Mac signs for it. */
async function cardFor(on: Mac, taskId: string, event = step()) {
  const result = await one(on, taskId, event);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.ok(result.approval_id && result.issued_at);
  const kind: DesktopProofFields['kind'] = event.computer_use ? 'computer_use_step' : 'approval';
  return { id: result.approval_id, issued_at: result.issued_at, kind };
}
const decide = (id: string, body: object) => call('alice', '/approvals/' + id, { decision: 'approve', ...body });
const approve = async (on: Mac, asked: Awaited<ReturnType<typeof cardFor>>, pick: DesktopProofFields['scope'] = 'once') => {
  const response = await decide(asked.id, { scope: pick, desktop_proof: on.prove({ ...asked, answer: 'approve', scope: pick }) });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  return approvalRecord.parse(response.json);
};
const pending = async (id: string) => (await sql<{ status: string }>`select status from approvals where id = ${id}`.execute(admin)).rows[0]?.status;
const grants = async (who: Who = 'alice') => computerUseGrantList.parse((await call(who, api(agentApiPaths.computerUseGrants))).json).items;
const grantRow = async (approvalId: string) => (await sql<{ id: string; end_reason: string | null; hours: number }>`select id, end_reason,
  extract(epoch from expires_at - created_at)::float8 / 3600 as hours from computer_use_grants where approval_id = ${approvalId}`
  .execute(admin)).rows.at(0);
const records = (action: string, objectId: string) => audited.filter((entry) => entry.action === action && entry.objectId === objectId)
  .map((entry) => entry.metadata);
/** A live grant for Notes in a new conversation, and its running task. */
async function granted(t: TestContext, on: Mac, agentId = fixtures.alicesOwn.id) {
  const running = await work(t, on, agentId, { conversation: 'new' });
  const asked = await cardFor(on, running.id);
  await approve(on, asked, 'conversation_app');
  const row = await grantRow(asked.id);
  assert.ok(row);
  assert.equal(row.end_reason, null);
  assert.equal((await one(on, running.id, step())).outcome, 'allowed');
  return { ...running, grant: row.id, approval: asked.id };
}

/**
 * What `read` finds while `on`, a Mac of Alice's, is revoked. Revoking is final, so it is rolled back here: after this the
 * Mac is paired as before. A list, so that a `read` that never ran is not taken for one that found nothing.
 */
async function whileRevoked<T>(connection: typeof db, on: Mac, read: (tx: DbTransaction) => Promise<T>) {
  const found: T[] = [];
  const undo = new Error('undo');
  await assert.rejects(withSession(connection, { tenantId, userId: people.alice.id }, async (tx) => {
    const { rows } = await sql`update bridges set revoked_at = now() where id = ${on.id} and revoked_at is null returning id`.execute(tx);
    assert.equal(rows.length, 1, 'it was paired');
    found.push(await read(tx));
    throw undo;
  }), undo);
  return found;
}

// ---- Steps and their card ------------------------------------------------------------------------------------------

void test('a step opens an A3 card only its own Mac approves; the approval, scope and proof reach that Mac once', async (t) => {
  const here = await mac(t, 'alice');
  const other = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asked = await cardFor(here, id);
  const shown = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
  const view = shown.items.find((item) => item.id === asked.id);
  assert.deepEqual([view?.kind, view?.bridge_id, view?.computer_use, view?.action, view?.created_at],
    ['computer_use', here.id, step().computer_use, 'computer_use.type', asked.issued_at]);

  const fields = { kind: 'computer_use_step', id: asked.id, answer: 'approve', issued_at: asked.issued_at } as const;
  await expectError(decide(asked.id, {}), 400, computerUseElsewhereText);
  await expectError(decide(asked.id, { desktop_proof: other.prove(fields) }), 400, computerUseElsewhereText);
  await expectError(decide(asked.id, { desktop_proof: here.prove({ ...fields, scope: 'conversation_app' }) }), 400, computerUseElsewhereText);
  await expectError(decide(asked.id, { scope: 'conversation_app', desktop_proof: here.prove(fields) }), 400, computerUseElsewhereText);
  for (const scope of ['once', 'conversation_app'] as const) {
    await expectError(decide(asked.id, { scope, desktop_proof: here.prove({ ...fields, kind: 'approval', scope }) }), 400, computerUseElsewhereText);
  }
  await expectError(call('alice', '/approvals/' + asked.id, { decision: 'keep_draft' }), 400);
  assert.equal(await pending(asked.id), 'pending', 'a refused approve leaves the card');

  await approve(here, asked);
  assert.deepEqual((await here.beat([id])).approvals, [{ task_id: id, decision: 'approve', approval_id: asked.id, scope: 'once',
    desktop_proof: here.prove(fields) }]);
  assert.deepEqual((await here.beat([id])).approvals, []);
  assert.equal((await decide(asked.id, { desktop_proof: here.prove(fields) })).status, 409, 'a proof is used once');
  assert.equal(await grantRow(asked.id), undefined, 'scope once makes no grant');
  await cardFor(here, id);
});

void test('a rejection needs no proof and ends the task', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asked = await cardFor(here, id);
  assert.equal((await call('alice', '/approvals/' + asked.id, { decision: 'reject' })).status, 200);
  assert.equal((await task('alice', id)).status, 'cancelled');
});

void test('an approved step never lets a plain action through, nor the other way round', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asked = await cardFor(here, id);
  await approve(here, asked);
  assert.equal((await one(here, id, step({ approval_id: asked.id }))).outcome, 'denied');
  assert.equal((await one(here, id, step({ approval_id: 'apr_' + randomUUID() }))).outcome, 'denied');
  const plain = { type: 'action_request', level: 'A3', action: 'computer_use.type', detail: step().detail } as const;
  assert.equal((await one(here, id, { ...plain, approval_id: asked.id })).outcome, 'pending');
});

void test('a step\'s approval never reaches another Mac that took the run over', async (t) => {
  const here = await mac(t, 'alice');
  const other = await mac(t, 'alice');
  const { id } = await work(t, here);
  await approve(here, await cardFor(here, id));
  await sql`update agent_tasks set claimed_by_bridge = ${other.id} where id = ${id}`.execute(admin);
  assert.deepEqual((await other.beat([id])).approvals, []);
  await cardFor(other, id);
});

void test('steps are denied unless a local task runs on a Mac with its key matching and its switch on', async (t) => {
  const here = await mac(t, 'alice');
  const paired = await call('alice', '/bridges', { device_name: unique('no desktop app') });
  const bare = bridgePairResult.parse(paired.json);
  t.after(() => call('alice', '/bridges/' + bare.bridge.id, undefined, 'DELETE'));
  const { id } = await work(t, here);
  await here.beat([id], {});
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'denied', 'switch off');
  await here.beat([id], { computer_use_enabled: true, desktop_key_mismatch: true });
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'denied', 'another key');
  await here.beat([id]);
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'allowed');
  await sql`update agent_tasks set claimed_local = false where id = ${id}`.execute(admin);
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'denied', 'not a local task');

  await here.retire();
  await bridgeCall(bare.token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true });
  const second = await send('alice', fixtures.alicesOwn.id, unique('無桌面 App'));
  t.after(() => end(second.task.id));
  for (;;) {
    const next = await bridgeCall(bare.token, '/claim', {});
    const taskId = (next.json as { task: { task_id: string } | null }).task?.task_id;
    if (taskId === second.task.id) break;
    if (taskId) await end(taskId);
  }
  assert.equal((await events(bare.token, second.task.id, [step({ allowed_by: 'app_setting' })]))[0].outcome, 'denied', 'no key');
});

const itemName = '公司採購帳號-' + randomUUID();
const filling = (field: 'username' | 'password' | 'totp', extra: Partial<Step> = {}) => step({ detail: 'fill_login item_id=1 field=' + field,
  computer_use: { app: notes, act: 'fill', target: field + ' p1n103', text_preview: null,
    fill: { item_name: itemName, field, site: 'https://shop.example.test' } }, ...extra });

void test('a password or a code gets its own card each time, whatever the Mac or a grant allows; a user name does not', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await granted(t, here);
  for (const field of ['password', 'totp'] as const) {
    for (const extra of [{}, { allowed_by: 'app_setting' as const }]) {
      const asked = await cardFor(here, id, filling(field, extra));
      // Approved for the conversation it would let the next one through: refused, and the card stays.
      await expectError(decide(asked.id, { scope: 'conversation_app',
        desktop_proof: here.prove({ kind: 'computer_use_step', id: asked.id, answer: 'approve', scope: 'conversation_app', issued_at: asked.issued_at }) }), 400);
      assert.equal(await pending(asked.id), 'pending');
      const view = await approve(here, asked);
      assert.deepEqual([view.action, view.computer_use?.fill], ['computer_use.fill', { item_name: itemName, field, site: 'https://shop.example.test' }]);
      assert.equal(await grantRow(asked.id), undefined);
    }
  }
  assert.equal((await one(here, id, filling('username'))).outcome, 'allowed', 'by the grant');
  assert.equal((await one(here, id, filling('username', { allowed_by: 'app_setting' }))).outcome, 'allowed');
  assert.deepEqual(records('computer_use.step_allowed', id).map((entry) => (entry as { act: string }).act), ['type', 'fill', 'fill']);
});

void test('the person\'s name for an item is on the card only, not in the audit log, the task\'s events or a message', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  await approve(here, await cardFor(here, id, filling('password')));
  assert.equal((await one(here, id, filling('username', { allowed_by: 'app_setting' }))).outcome, 'allowed');
  assert.ok(!JSON.stringify(audited).includes(itemName));
  const found = await sql`select 1 from task_events where task_id = ${id} and payload::text like ${'%' + itemName + '%'}`.execute(admin);
  assert.equal(found.rows.length, 0);
  const kept = (await sql<{ fill: object }>`select payload->'computer_use'->'fill' as fill from task_events
    where task_id = ${id} and type = 'action_request' order by id limit 1`.execute(admin)).rows;
  assert.deepEqual(kept.map((row) => row.fill), [{ field: 'password', site: 'https://shop.example.test' }]);
  const said = (await call('alice', api(dmApiPaths.messages(fixtures.alicesOwn.id)))).json;
  assert.ok(!JSON.stringify(said).includes(itemName));
});

void test('a schedule or webhook run never gets a password or a code filled; it is told nobody is there', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  await sql`update agent_tasks set origin = 'schedule' where id = ${id}`.execute(admin);
  for (const field of ['password', 'totp'] as const) {
    const result = await one(here, id, filling(field, { allowed_by: 'app_setting' }));
    assert.deepEqual([result.outcome, result.reason], ['denied', 'unattended']);
  }
  assert.equal((await sql`select 1 from approvals where task_id = ${id}`.execute(admin)).rows.length, 0);
});

/** Turns a running task into another Agent's request (a2a) or a staff plan (admin role): no route starts one here. */
async function reorigin(id: string, origin: 'a2a' | 'staff_plan') {
  if (origin === 'staff_plan') {
    await sql`update agent_tasks set origin = 'staff_plan' where id = ${id}`.execute(admin);
    return;
  }
  const channel = unique('ch');
  const message = unique('msg');
  await sql`insert into channels (id, tenant_id, name, visibility, created_by)
    values (${channel}, ${tenantId}, ${channel}, 'private', ${people.alice.id})`.execute(admin);
  // Every events batch asks again whether the asker, a person, may still ask in that channel (br_a2a_recheck).
  await sql`insert into channel_members (tenant_id, channel_id, user_id, role)
    values (${tenantId}, ${channel}, ${people.alice.id}, 'owner') on conflict do nothing`.execute(admin);
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
    values (${message}, ${tenantId}, ${channel}, 1, '空', '另一個 Agent 的請求（假資料）', ${people.alice.id}, 'user')`.execute(admin);
  await sql`update agent_tasks set origin = 'a2a', a2a_asker_id = ${people.alice.id}, a2a_message_id = ${message},
    a2a_data_ceiling = 'internal' where id = ${id}`.execute(admin);
}

void test('another Agent or a staff plan never gets a password or a code filled, and opens no card', async (t) => {
  const here = await mac(t, 'alice');
  for (const origin of ['a2a'] as const) {
    const { id } = await work(t, here);
    await reorigin(id, origin);
    for (const field of ['password', 'totp'] as const) {
      for (const extra of [{}, { allowed_by: 'app_setting' as const }]) {
        const result = await one(here, id, filling(field, extra));
        assert.deepEqual([result.outcome, result.reason], ['denied', 'unattended'], origin + ' ' + field);
      }
    }
    assert.equal((await sql`select 1 from approvals where task_id = ${id}`.execute(admin)).rows.length, 0, origin);
  }
  const { id } = await work(t, here);
  await reorigin(id, 'staff_plan');
  for (const field of ['password', 'totp'] as const) {
    for (const extra of [{}, { allowed_by: 'app_setting' as const }]) {
      await expectError(bridgeCall(here.token, '/tasks/' + id + '/events', { events: [filling(field, extra)] }), 400);
    }
  }
  assert.equal((await sql`select 1 from approvals where task_id = ${id}`.execute(admin)).rows.length, 0, 'staff_plan');
});

// ---- What an allowed App still asks for ------------------------------------------------------------------------------

type Doing = NonNullable<Step['computer_use']>;
const doing = (computer_use: Partial<Doing>, extra: Partial<Step> = {}): Step =>
  step({ detail: 'a step', computer_use: { app: notes, act: 'type', target: '標題', text_preview: null, ...computer_use }, ...extra });
const typing = { act: 'type', text_preview: secretText, text_length: secretText.length, text_plain: true, text_field: true } as const;
/** The two ways an App is allowed, and what the Bridge sends for a step of it. */
const allowedWays = [['with a grant', {}], ['with the setting on this Mac', { allowed_by: 'app_setting' }]] as const;
/** A running task whose App is allowed that way: a grant is made on a card, and the setting needs nothing here. */
async function allowedTask(t: TestContext, on: Mac, extra: Partial<Step>) {
  const { id } = await work(t, on, fixtures.alicesOwn.id, { conversation: 'new' });
  if (!extra.allowed_by) await approve(on, await cardFor(on, id), 'conversation_app');
  return id;
}

const asksAnyway: readonly (readonly [string, Partial<Doing>])[] = [
  ['a click', { act: 'click' }],
  ['a key', { act: 'key', target: 'Return' }],
  ['an address to open', { act: 'navigate', target: 'https://example.com/' }],
  ['an App to open', { act: 'launch', target: notes.bundle_id }],
  ['typing with a line break somewhere in it', { ...typing, text_plain: false }],
  ['typing that is not into a text field', { ...typing, text_field: false }],
  ['typing that an older Bridge says nothing about', { act: 'type', text_preview: secretText, text_length: secretText.length }],
];
for (const [what, computerUse] of asksAnyway) {
  for (const [way, extra] of allowedWays) {
    void test(`an allowed App, ${way}: ${what} still gets a card of its own`, async (t) => {
      const here = await mac(t, 'alice');
      const id = await allowedTask(t, here, extra);
      const asked = await one(here, id, doing(computerUse, extra));
      assert.equal(asked.outcome, 'pending', 'it is asked about');
      assert.ok(asked.approval_id);
      assert.equal(await pending(asked.approval_id), 'pending');
      assert.deepEqual(records('computer_use.step_allowed', id), []);
    });
  }
}

for (const [way, extra] of allowedWays) {
  void test(`an allowed App, ${way}: looking, scrolling and plain typing into a text field go without a card`, async (t) => {
    const here = await mac(t, 'alice');
    const id = await allowedTask(t, here, extra);
    for (const computerUse of [{ act: 'read' }, { act: 'scroll' }, typing] as const) {
      assert.equal((await one(here, id, doing(computerUse, extra))).outcome, 'allowed', computerUse.act);
    }
    assert.deepEqual(records('computer_use.step_allowed', id).map((entry) => (entry as { act: string }).act), ['read', 'scroll', 'type']);
  });
}

void test('every step let through is audited with what let it through; the typed text is only on the card', async (t) => {
  const here = await mac(t, 'alice');
  const { id, grant } = await granted(t, here);
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'allowed');
  assert.deepEqual(records('computer_use.step_allowed', id), [
    { act: 'type', bundle_id: notes.bundle_id, via: 'grant', grant_id: grant },
    { act: 'type', bundle_id: notes.bundle_id, via: 'app_setting' },
  ]);
  assert.ok(!JSON.stringify(audited).includes(secretText));
  const stored = await sql`select 1 from task_events where task_id = ${id} and payload::text like ${'%' + secretText + '%'}`.execute(admin);
  assert.equal(stored.rows.length, 0);
});

void test('an App allowed already lets a step through that was sent with only the start of its text, and opens no card', async (t) => {
  const here = await mac(t, 'alice');
  const cards = async (taskId: string) => (await sql`select 1 from approvals where task_id = ${taskId}`.execute(admin)).rows.length;
  const start = {
    app: notes, act: 'type', target: '標題', text_preview: '一段…', text_length: 4_001, text_plain: true, text_field: true,
  } as const;
  const { id } = await work(t, here);
  assert.equal((await one(here, id, step({ computer_use: start, allowed_by: 'app_setting' }))).outcome, 'allowed', 'by the setting of the Mac');
  assert.equal(await cards(id), 0);
  await end(id);
  const allowed = await granted(t, here);
  assert.equal((await one(here, allowed.id, step({ computer_use: start }))).outcome, 'allowed', 'by the grant');
  assert.equal(await cards(allowed.id), 1, 'only the card the grant was given on');
});

void test('a typed text of 4,000 characters is on the card of its step and nowhere else', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const part = 'long-text-' + randomUUID() + '。';
  const text = part.repeat(100).slice(0, 4_000);
  const asked = await cardFor(here, id, step({ computer_use: { app: notes, act: 'type', target: '標題', text_preview: text, text_length: text.length } }));
  const { rows: cards } = await sql`select computer_use->>'text_preview' as typed, detail from approvals where id = ${asked.id}`.execute(admin);
  assert.deepEqual(cards, [{ typed: text, detail: 'computer_type target=標題' }]);
  const { rows: said } = await sql<{ body: string }>`select body from staff_messages where task_id = ${id}`.execute(admin);
  assert.ok(said.some((message) => message.body.includes('computer_type target=標題')), 'the chat tells of the card');
  assert.ok(!said.some((message) => message.body.includes(part)), 'the chat');
  assert.ok(audited.some((entry) => entry.action === 'approval.requested' && entry.objectId === asked.id), 'the audit log tells of the card');
  assert.ok(!JSON.stringify(audited).includes(part), 'the audit log');
  const { rows: kept } = await sql<{ payload: string }>`select payload::text as payload from task_events
    where task_id = ${id} and type = 'action_request'`.execute(admin);
  assert.equal(kept.length, 1, 'the event of the step is kept');
  assert.ok(!kept.some((row) => row.payload.includes(part)), 'the events of the task');
});

// ---- Grants --------------------------------------------------------------------------------------------------------

void test('a grant covers its agent, conversation and app for 24 hours, is the owner\'s alone, and can be taken back', async (t) => {
  const here = await mac(t, 'alice');
  const { id, grant, approval, conversation } = await granted(t, here);
  const row = await grantRow(approval);
  assert.equal(row?.hours, 24);
  assert.deepEqual(records('computer_use.grant_made', grant), [{ approval_id: approval, bundle_id: notes.bundle_id }]);
  const [listed] = (await grants()).filter((item) => item.id === grant);
  assert.deepEqual([listed.agent_id, listed.app, listed.conversation_start_id], [fixtures.alicesOwn.id, notes, conversation]);
  assert.ok(!(await grants('bob')).some((item) => item.id === grant));
  await expectError(call('bob', api(agentApiPaths.computerUseGrant(grant)), undefined, 'DELETE'), 404);

  // The same conversation's next task is covered; another app, and another agent's conversation, are not.
  const next = await work(t, here);
  assert.equal((await one(here, next.id, step())).outcome, 'allowed');
  const otherApp = await cardFor(here, next.id, step({}, { bundle_id: 'com.example.mail', name: '郵件' }));
  assert.ok(otherApp.id);
  const second = await agent('alice', 'personal');
  const elsewhere = await work(t, here, second.id);
  await cardFor(here, elsewhere.id);

  assert.equal((await call('alice', api(agentApiPaths.computerUseGrant(grant)), undefined, 'DELETE')).status, 204);
  await expectError(call('alice', api(agentApiPaths.computerUseGrant(grant)), undefined, 'DELETE'), 404);
  assert.deepEqual(records('computer_use.grant_ended', grant), [{ end_reason: 'taken_back' }]);
  await cardFor(here, id);
});

void test('the API role reads its own grants only and cannot write one', async (t) => {
  const here = await mac(t, 'alice');
  const { grant } = await granted(t, here);
  const as = (who: Who, query: ReturnType<typeof sql>) => withSession(db, { tenantId, userId: people[who].id }, (tx) => query.execute(tx));
  assert.equal((await as('alice', sql`select 1 from computer_use_grants where id = ${grant}`)).rows.length, 1);
  assert.equal((await as('bob', sql`select 1 from computer_use_grants where id = ${grant}`)).rows.length, 0);
  for (const write of [
    sql`update computer_use_grants set expires_at = now() + interval '1 year' where id = ${grant}`,
    sql`delete from computer_use_grants where id = ${grant}`,
    sql`insert into computer_use_grants select * from computer_use_grants where id = ${grant}`,
  ]) await assert.rejects(as('alice', write), { code: '42501' });
  assert.equal((await as('bob', sql`select * from br_end_computer_use_grants('taken_back', ${grant}, null, false)`)).rows.length, 0);
});

void test('past 24 hours a grant lets nothing through and the next heartbeat ends it', async (t) => {
  const here = await mac(t, 'alice');
  const { id, grant, approval } = await granted(t, here);
  await sql`update computer_use_grants set expires_at = now() - interval '1 second' where id = ${grant}`.execute(admin);
  assert.ok(!(await grants()).some((item) => item.id === grant));
  await expectError(call('alice', api(agentApiPaths.computerUseGrant(grant)), undefined, 'DELETE'), 404);
  await cardFor(here, id);
  await here.beat([id]);
  assert.equal((await grantRow(approval))?.end_reason, 'expired');
  assert.deepEqual(records('computer_use.grant_ended', grant), [{ end_reason: 'expired' }]);
});

void test('a new conversation ends the grants of the one before, also for its run still going', async (t) => {
  const here = await mac(t, 'alice');
  const { id, approval } = await granted(t, here);
  const fresh = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  assert.equal((await grantRow(approval))?.end_reason, 'new_conversation');
  await cardFor(here, fresh.id);
  // The older run's card still approves its one step, but makes no grant: its conversation is over.
  const late = await cardFor(here, id);
  await approve(here, late, 'conversation_app');
  assert.equal(await grantRow(late.id), undefined);
});

void test('even a grant left open is refused once its conversation is not the current one', async (t) => {
  const here = await mac(t, 'alice');
  const { id, grant } = await granted(t, here);
  const fresh = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  await sql`update computer_use_grants set ended_at = null, end_reason = null where id = ${grant}`.execute(admin);
  await cardFor(here, id);
  // The same Mac, Agent and App in the conversation now current: the grant is held to the conversation it was made in.
  await cardFor(here, fresh.id);
});

for (const [reason, act] of [
  ['switch_off', (here: Mac, id: string) => here.beat([id], {})],
  ['key_mismatch', (here: Mac, id: string) => here.beat([id], { computer_use_enabled: true, desktop_key_mismatch: true })],
  ['bridge_revoked', (here: Mac) => here.retire()],
  ['new_pairing', async (_here: Mac, id: string, t: TestContext) => {
    await sql`update agent_tasks set status = 'succeeded', finished_at = now() where id = ${id}`.execute(admin);
    await mac(t, 'alice');
  }],
  ['emergency_stop', () => call('alice', '/stop', { scope: 'mine' })],
] as const) {
  void test('a grant ends on ' + reason, async (t) => {
    const here = await mac(t, 'alice');
    const { id, grant, approval } = await granted(t, here);
    await act(here, id, t);
    assert.equal((await grantRow(approval))?.end_reason, reason);
    assert.deepEqual(records('computer_use.grant_ended', grant), [{ end_reason: reason }]);
  });
}

void test('another core member\'s own stop leaves the grant; a company-wide stop ends it', async (t) => {
  const here = await mac(t, 'alice');
  const { approval } = await granted(t, here);
  assert.equal((await call('bob', '/stop', { scope: 'mine' })).status, 200);
  assert.equal((await grantRow(approval))?.end_reason, null);
  assert.equal((await call('bob', '/stop', { scope: 'tenant' })).status, 200);
  assert.equal((await grantRow(approval))?.end_reason, 'emergency_stop');
});

// ---- Every approve while Computer Use may run ----------------------------------------------------------------------

void test('while Computer Use may run, plain cards need a proof from any of the person\'s Macs, until the run ends', async (t) => {
  const here = await mac(t, 'alice');
  const other = await mac(t, 'alice', false);
  const { id } = await work(t, here);
  const ask = { type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄信' } as const;
  const first = await one(here, id, ask);
  const open = async () => {
    const list = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
    const found = list.items.find((item) => item.task_id === id);
    assert.ok(found && !found.kind && found.bridge_id === undefined);
    return found;
  };
  const plain = await open();
  assert.deepEqual(first, { index: 0, outcome: 'pending', approval_id: plain.id }, 'a plain card has its id, and no time to sign');
  const fields = { kind: 'approval', id: plain.id, answer: 'approve', issued_at: plain.created_at } as const;
  await expectError(decide(plain.id, {}), 400, desktopOnlyApproveText);
  await expectError(decide(plain.id, { scope: 'conversation_app', desktop_proof: here.prove({ ...fields, scope: 'conversation_app' }) }), 400);
  await here.beat([id], {});
  await expectError(decide(plain.id, {}), 400, desktopOnlyApproveText);
  await expectError(decide(plain.id, { desktop_proof: here.prove({ ...fields, user_id: people.bob.id }) }), 400, desktopOnlyApproveText);
  await expectError(decide(plain.id, { desktop_proof: here.prove({ ...fields, kind: 'computer_use_step' }) }), 400, desktopOnlyApproveText);
  assert.equal((await decide(plain.id, { desktop_proof: other.prove(fields) })).status, 200);
  assert.deepEqual((await here.beat([id], {})).approvals, [{ task_id: id, decision: 'approve', approval_id: plain.id }]);

  // The run ends, Computer Use off: the web approves as before.
  await complete(here.token, id, '好');
  const later = await work(t, here);
  await one(here, later.id, ask);
  const list = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
  const free = list.items.find((item) => item.task_id === later.id);
  assert.ok(free);
  assert.equal((await decide(free.id, {})).status, 200);
});

void test('the page is told that a proof is needed exactly while an approve without one is refused', async (t) => {
  const needed = async (who: Who = 'alice') => desktopProofNeeded.parse((await call(who, api(agentApiPaths.computerUseProofNeeded))).json).needed;
  const here = await mac(t, 'alice');
  const off = await mac(t, 'alice', false);
  const ask = { type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄信' } as const;
  const card = async (taskId: string) => {
    const list = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
    const found = list.items.find((item) => item.task_id === taskId);
    assert.ok(found);
    return found;
  };
  // A run on a Mac with Computer Use off asks; only the other run can make the proof needed.
  const quiet = await work(t, off);
  await one(off, quiet.id, ask);
  const plain = await card(quiet.id);
  const { id } = await work(t, here);
  assert.equal(await needed(), true);
  assert.equal(await needed('bob'), false, 'only for the person whose Computer Use may run');
  await expectError(decide(plain.id, {}), 400, desktopOnlyApproveText);
  await complete(here.token, id, '好');
  assert.equal(await needed(), false);
  assert.equal((await decide(plain.id, {})).status, 200);
});

void test('within 10 seconds after a run was stopped, another run\'s plain card still needs a proof; after them it does not', async (t) => {
  const here = await mac(t, 'alice');
  const off = await mac(t, 'alice', false);
  const { id } = await work(t, here);
  // The card is of a run on a Mac with Computer Use off, so only the stopped run can ask for the proof.
  const quiet = await work(t, off);
  await one(off, quiet.id, { type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄信' });
  const list = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
  const plain = list.items.find((item) => item.task_id === quiet.id);
  assert.ok(plain);
  assert.equal((await call('alice', '/tasks/' + id + '/cancel', {})).status, 200);
  const endedAgo = (seconds: number, status: string) => sql`update agent_tasks set status = ${status},
    finished_at = clock_timestamp() - make_interval(secs => ${seconds}) where id = ${id}`.execute(admin);
  for (const status of ['cancelled', 'stopped']) {
    await endedAgo(1, status);
    await expectError(decide(plain.id, {}), 400, desktopOnlyApproveText);
    assert.equal(await pending(plain.id), 'pending', 'a refused approve leaves the card');
  }
  await endedAgo(11, 'stopped');
  assert.equal((await decide(plain.id, {})).status, 200);
});

void test('while Computer Use may run, a level raise is approved only with a proof; a reaction cannot approve it', async (t) => {
  const here = await mac(t, 'alice');
  const other = await mac(t, 'alice', false);
  const { id } = await work(t, here);
  assert.deepEqual(await one(here, id, { type: 'level_raise_request', to_level: 'A2', reason: '要改檔' }), { index: 0, outcome: 'pending' });
  const raise = levelRaiseList.parse((await call('alice', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === id);
  assert.ok(raise);
  const decideRaise = (body: object) => call('alice', api(dmApiPaths.decideLevelRaise(raise.id)), { decision: 'approve', ...body });
  const fields = { kind: 'approval', id: raise.id, answer: 'approve', issued_at: raise.created_at } as const;
  await expectError(decideRaise({}), 400, desktopOnlyApproveText);
  await expectError(decideRaise({ via: 'reaction' }), 400, raiseNeedsButton);
  await expectError(decideRaise({ desktop_proof: here.prove({ ...fields, user_id: people.bob.id }) }), 400, desktopOnlyApproveText);
  assert.equal((await task('alice', id)).action_ceiling, 'A1', 'a refused approve raises nothing');
  assert.equal((await decideRaise({ desktop_proof: other.prove(fields) })).status, 200);
  assert.equal((await task('alice', id)).action_ceiling, 'A2');
  // Rejecting raises nothing, so it needs no proof; a reaction still decides nothing.
  const second = (await work(t, here)).id;
  assert.deepEqual(await one(here, second, { type: 'level_raise_request', to_level: 'A2', reason: '要改檔' }), { index: 0, outcome: 'pending' });
  const rejected = levelRaiseList.parse((await call('alice', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === second);
  assert.ok(rejected);
  await expectError(call('alice', api(dmApiPaths.decideLevelRaise(rejected.id)), { decision: 'reject', via: 'reaction' }), 400, raiseNeedsButton);
  const reject = await call('alice', api(dmApiPaths.decideLevelRaise(rejected.id)), { decision: 'reject' });
  assert.equal(reject.status, 200, JSON.stringify(reject.json));
  assert.equal((await task('alice', second)).action_ceiling, 'A1');
});

void test('the switch going on during a run counts; a run waiting for quota has ended', async (t) => {
  const here = await mac(t, 'alice', false);
  const { id } = await work(t, here);
  const seen = async () => (await sql<{ computer_use_seen: boolean }>`select computer_use_seen from agent_tasks where id = ${id}`.execute(admin))
    .rows[0].computer_use_seen;
  assert.equal(await seen(), false);
  await here.beat([id]);
  assert.equal(await seen(), true);
  await here.beat([id], {});
  assert.equal(await seen(), true, 'the switch going off does not clear it');
  const done = await bridgeCall(here.token, '/tasks/' + id + '/complete', { ...completeOk, status: 'waiting_quota', text: '', summary: '' });
  assert.equal(done.status, 204, JSON.stringify(done.json));
  assert.equal(await seen(), false);
});

/** What `who` reads about the task, in the list and alone; undefined when they do not get the task at all. */
async function read(who: Who, id: string) {
  const { items } = (await call(who, '/tasks?limit=100')).json as { items: Record<string, unknown>[] };
  const alone = await call(who, agentApiPaths.task(id).replace('/api', ''));
  return { listed: items.find((item) => item.id === id), alone: alone.status === 200 ? alone.json as Record<string, unknown> : undefined };
}
async function possible(id: string) {
  const { listed, alone } = await read('alice', id);
  assert.ok(listed && alone);
  assert.equal(listed.computer_use_possible, alone.computer_use_possible);
  return alone.computer_use_possible;
}

void test('the person who asked reads that a running task may control their Mac, and only while it runs', async (t) => {
  const here = await mac(t, 'alice', false);
  const waiting = await send('alice', fixtures.alicesOwn.id, unique('操作 App'));
  assert.equal(await possible(waiting.task.id), false, 'it has not started');
  await claim(here.token, waiting.task.id);
  t.after(() => call('alice', '/tasks/' + waiting.task.id + '/cancel', {}));
  assert.equal(await possible(waiting.task.id), false, 'the switch is off');
  await here.beat([waiting.task.id]);
  assert.equal(await possible(waiting.task.id), true);
  await complete(here.token, waiting.task.id, '好了');
  assert.equal(await possible(waiting.task.id), false, 'it has ended');
});

void test('a task that waits for an approval is not said to control the Mac', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  assert.equal(await possible(id), true);
  const asked = await cardFor(here, id);
  assert.equal(await possible(id), false, 'it waits for the answer');
  await approve(here, asked);
  assert.equal(await possible(id), true, 'it goes on');
});

void test('after an emergency stop the task is not said to control the Mac', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  assert.equal(await possible(id), true);
  assert.equal((await call('alice', '/stop', { scope: 'mine' })).status, 200);
  const seen = (await sql<{ computer_use_seen: boolean }>`select computer_use_seen from agent_tasks where id = ${id}`.execute(admin)).rows[0];
  assert.equal(seen.computer_use_seen, true, 'the Mac has not said that the run ended');
  assert.equal(await possible(id), false);
});

void test('nobody but the person who asked is told that a task may control a Mac', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  // Bob is an admin: he does not get the task, so not the field either.
  assert.deepEqual(await read('bob', id), { listed: undefined, alone: undefined });
  const alice = { tenantId, userId: people.alice.id };
  const row = await withSession(db, alice, (tx) => readTaskRow(tx, alice, id));
  assert.ok(row);
  assert.equal(toTask(row, alice).computer_use_possible, true);
  // Wherever the same task is shown to someone else, the field is absent, not false.
  assert.equal('computer_use_possible' in toTask(row, { userId: people.bob.id }), false);
});

void test('a run whose draft was kept counts until its Mac says it ended', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  await one(here, id, { type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄信' });
  const seen = async () => (await sql<{ computer_use_seen: boolean }>`select computer_use_seen from agent_tasks where id = ${id}`.execute(admin))
    .rows[0].computer_use_seen;
  const { items } = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
  const asked = items.find((item) => item.task_id === id);
  assert.ok(asked);
  assert.equal((await call('alice', '/approvals/' + asked.id, { decision: 'keep_draft' })).status, 200);
  assert.equal(await seen(), true);
  assert.deepEqual((await here.beat([id])).approvals, [{ task_id: id, decision: 'keep_draft' }]);
  await complete(here.token, id, '草稿');
  assert.equal(await seen(), false);
});

void test('decision cards and core-tier confirmations need the proof too', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  await one(here, id, { type: 'decision_request', question: '先做哪一個？', options: [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }],
    recommended: { option_id: 'a', reason: '比較快' } });
  const decisions = (await call('alice', api(agentApiPaths.decisionCards) + '?status=pending')).json as {
    items: { id: string; task_id: string; created_at: string }[] };
  const asked = decisions.items.find((item) => item.task_id === id);
  assert.ok(asked);
  const answer = (body: object) => call('alice', api(agentApiPaths.answerDecisionCard(asked.id)), { option_id: 'a', ...body });
  const fields = { kind: 'decision', id: asked.id, answer: 'a', issued_at: asked.created_at } as const;
  await expectError(answer({}), 400, desktopOnlyApproveText);
  await expectError(answer({ desktop_proof: here.prove({ ...fields, answer: 'b' }) }), 400, desktopOnlyApproveText);
  assert.equal((await answer({ desktop_proof: here.prove(fields) })).status, 200);

  // Bob asks for an inner company agent; Alice, the other core member, confirms it.
  const room = (await call('bob', '/channels', { name: unique('room'), visibility: 'public', member_ids: [] })).json as { id: string };
  const made = await call('bob', '/agents', { kind: 'team', name: unique('團隊').slice(0, 60), system_prompt: '測試', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope, capability: card, home_channel_id: room.id, position: 'inner' });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const change = tierChangeList.parse((await call('alice', '/tier-changes')).json).items
    .find((item) => item.target_id === (made.json as { id: string }).id);
  assert.ok(change);
  const confirm = (body?: object) => call('alice', '/tier-changes/' + change.id + '/confirm', body, 'POST');
  const tier = { kind: 'tier_change', id: change.id, answer: 'confirm', issued_at: change.created_at } as const;
  await expectError(confirm(), 400, desktopOnlyApproveText);
  await expectError(confirm({ desktop_proof: here.prove({ ...tier, kind: 'approval' }) }), 400, desktopOnlyApproveText);
  assert.equal((await confirm({ desktop_proof: here.prove(tier) })).status, 200);
});


interface Target { bundle_id: string | null; app_name: string | null; server_key: string | null; tool: string | null;
  schema_hash: string | null; accepted_id: string | null }
/** Which time the person turned a server on, as their Mac makes it. */
const acceptedId = () => randomBytes(24).toString('base64url');
const mcpTool = (tool = 'search_docs'): Target => ({ bundle_id: null, app_name: null,
  server_key: randomBytes(16).toString('hex'), tool, schema_hash: randomBytes(32).toString('hex'), accepted_id: acceptedId() });
/** Another card of the same conversation (a new task, a step in Mail), for a row that needs an approval of its own. */
async function anotherCard(t: TestContext, on: Mac) {
  const next = await work(t, on);
  return (await cardFor(on, next.id, step({}, { bundle_id: 'com.example.mail', name: '郵件' }))).id;
}
/** A grant row beside `grant` with these target columns, for `approvalId`. */
const beside = async (grant: string, approvalId: string, target: Target) => {
  const id = 'cug_' + randomUUID();
  await sql`insert into computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, bundle_id,
      app_name, server_key, tool, schema_hash, accepted_id, bridge_id, approval_id, created_at, expires_at)
    select ${id}, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, ${target.bundle_id}::text,
      ${target.app_name}::text, ${target.server_key}::text, ${target.tool}::text, ${target.schema_hash}::text,
      ${target.accepted_id}::text, bridge_id,
      ${approvalId}, clock_timestamp(), clock_timestamp() + interval '24 hours'
    from computer_use_grants where id = ${grant}`.execute(admin);
  return id;
};
const endReason = async (id: string) =>
  (await sql<{ end_reason: string | null }>`select end_reason from computer_use_grants where id = ${id}`.execute(admin)).rows[0]?.end_reason;
const refusedBy = (attempt: Promise<unknown>, code: string, what = code) =>
  assert.rejects(attempt, (error: { code?: string }) => error.code === code, what);

void test('an MCP grant in the same conversation lets no Computer Use step through', async (t) => {
  const here = await mac(t, 'alice');
  const { id, grant } = await granted(t, here);
  // Its tool named like the App, so only the kind tells them apart.
  await beside(grant, await anotherCard(t, here), { ...mcpTool(), tool: notes.bundle_id });
  await sql`update computer_use_grants set ended_at = clock_timestamp(), end_reason = 'taken_back' where id = ${grant}`.execute(admin);
  await cardFor(here, id);
});

void test('a grant is an App or an MCP tool, whole: never both, neither or part of one', async (t) => {
  const here = await mac(t, 'alice');
  const { grant } = await granted(t, here);
  const app = { bundle_id: 'com.example.app', app_name: 'App', server_key: null, tool: null, schema_hash: null, accepted_id: null };
  const tool = mcpTool();
  const wrong: [string, Target][] = [
    ['both', { ...tool, bundle_id: app.bundle_id, app_name: app.app_name }],
    ['neither', { ...app, bundle_id: null, app_name: null }],
    ['an App without its name', { ...app, app_name: null }],
    ['an App with a server', { ...app, server_key: tool.server_key }],
    ['an App with a tool', { ...app, tool: tool.tool }],
    ['a tool without its schema', { ...tool, schema_hash: null }],
    ['a tool without its accepted id', { ...tool, accepted_id: null }],
    ['an App with an accepted id', { ...app, accepted_id: tool.accepted_id }],
    ['a tool without its server', { ...tool, server_key: null }],
    ['a tool with an App name', { ...tool, app_name: 'App' }],
  ];
  for (const [what, target] of wrong) {
    await refusedBy(beside(grant, await anotherCard(t, here), target), '23514', what);
  }
  for (const target of [{ ...tool, server_key: tool.server_key?.toUpperCase() ?? null }, { ...tool, tool: 'mcp__x__y' },
    { ...tool, schema_hash: tool.schema_hash?.slice(1) ?? null }, { ...tool, accepted_id: 'too-short' }]) {
    await refusedBy(beside(grant, await anotherCard(t, here), target), '23514');
  }
  // The two whole kinds go in.
  assert.ok(await beside(grant, await anotherCard(t, here), tool));
});

void test('one live MCP grant per tool in a conversation', async (t) => {
  const here = await mac(t, 'alice');
  const { grant } = await granted(t, here);
  const tool = mcpTool();
  const first = await beside(grant, await anotherCard(t, here), tool);
  // A changed schema is the same tool: it must replace the grant, not sit beside it.
  await refusedBy(beside(grant, await anotherCard(t, here), { ...tool, schema_hash: randomBytes(32).toString('hex') }), '23505');
  assert.ok(await beside(grant, await anotherCard(t, here), mcpTool('another_tool')));
  await sql`update computer_use_grants set ended_at = clock_timestamp(), end_reason = 'taken_back' where id = ${first}`.execute(admin);
  assert.ok(await beside(grant, await anotherCard(t, here), tool));
});

void test('a new conversation ends MCP grants too', async (t) => {
  const here = await mac(t, 'alice');
  const { grant } = await granted(t, here);
  const mcp = await beside(grant, await anotherCard(t, here), mcpTool());
  await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  assert.deepEqual([await endReason(grant), await endReason(mcp)], ['new_conversation', 'new_conversation']);
});

void test('an emergency stop ends MCP grants too', async (t) => {
  const here = await mac(t, 'alice');
  const { grant } = await granted(t, here);
  const mcp = await beside(grant, await anotherCard(t, here), mcpTool());
  assert.equal((await call('alice', '/stop', { scope: 'mine' })).status, 200);
  assert.deepEqual([await endReason(grant), await endReason(mcp)], ['emergency_stop', 'emergency_stop']);
});


/** A running task of Alice's on `on` whose conversation allows one MCP tool, and what lets a call through. */
async function mcpGranted(t: TestContext, on: Mac, agentId?: string) {
  const running = await granted(t, on, agentId);
  const target = mcpTool();
  const tool = { server_key: target.server_key ?? '', tool: target.tool ?? '', schema_hash: target.schema_hash ?? '',
    accepted_id: target.accepted_id ?? '' };
  await acceptMcpTool(admin, { tenantId, userId: people.alice.id }, tool);
  const mcp = await beside(running.grant, await anotherCard(t, on), target);
  const letsThrough = (asked: Partial<Omit<McpCall, 'args_sha256' | 'args_json'>> = {}, who: Who = 'alice', taskId = running.id) =>
    withSession(db, { tenantId, userId: people[who].id }, (tx) => mcpGrantFor(tx, taskId, { ...tool, ...asked }));
  assert.equal(await letsThrough(), mcp, 'the same tool in the same conversation goes through');
  return { ...running, tool, mcp, letsThrough };
}
const grantLists = async (who: Who = 'alice') =>
  computerUseGrantList.parse((await call(who, api(agentApiPaths.computerUseGrants))).json);

void test('the grants list shows my MCP grants apart from the Apps, by server key and tool only', async (t) => {
  const here = await mac(t, 'alice');
  const { grant, mcp, tool } = await mcpGranted(t, here);
  const lists = await grantLists();
  assert.ok(lists.items.some((item) => item.id === grant));
  assert.ok(!lists.items.some((item) => item.id === mcp), 'an older app reads items and knows Apps only');
  assert.ok(!lists.mcp_items.some((item) => item.id === grant));
  // Read from the raw answer, so a field the contract would drop shows too.
  const raw = (await call('alice', api(agentApiPaths.computerUseGrants))).json as { mcp_items: { id: string; mcp: object }[] };
  const shown = raw.mcp_items.find((item) => item.id === mcp);
  assert.deepEqual(shown?.mcp, { server_key: tool.server_key, tool: tool.tool });
  assert.deepEqual(Object.keys(shown).sort(),
    ['agent_id', 'agent_name', 'conversation_start_id', 'created_at', 'expires_at', 'id', 'mcp']);
});

void test('an MCP grant taken back leaves the list and lets the next call through no more', async (t) => {
  const here = await mac(t, 'alice');
  const { grant, mcp, letsThrough } = await mcpGranted(t, here);
  const path = api(agentApiPaths.computerUseGrant(mcp));
  // Bob sees and takes back his own only.
  assert.ok(!(await grantLists('bob')).mcp_items.some((item) => item.id === mcp));
  await expectError(call('bob', path, undefined, 'DELETE'), 404);
  assert.equal(await letsThrough(), mcp);

  assert.equal((await call('alice', path, undefined, 'DELETE')).status, 204);
  assert.equal(await letsThrough(), null);
  const lists = await grantLists();
  assert.ok(!lists.mcp_items.some((item) => item.id === mcp));
  assert.ok(lists.items.some((item) => item.id === grant), 'the App grant beside it stays');
  assert.deepEqual(records('computer_use.grant_ended', mcp), [{ end_reason: 'taken_back' }]);
  await expectError(call('alice', path, undefined, 'DELETE'), 404);
});

void test('an MCP grant lets no other server, tool or schema through', async (t) => {
  const here = await mac(t, 'alice');
  const { letsThrough } = await mcpGranted(t, here);
  const other = mcpTool('another_tool');
  for (const [what, asked] of [['another server with a tool of the same name', { server_key: other.server_key ?? '' }],
    ['another tool of the same server', { tool: other.tool ?? '' }],
    ['the same tool after its schema changed', { schema_hash: other.schema_hash ?? '' }],
    ['the same server turned on another time (another account or other keys)', { accepted_id: acceptedId() }],
    ['a call that does not say which time', { accepted_id: undefined }]] as const) {
    assert.equal(await letsThrough(asked), null, what);
  }
});

void test('an MCP grant counts only for its person, Agent, conversation and Mac, within its time', async (t) => {
  const here = await mac(t, 'alice');
  const second = await mac(t, 'alice');
  // Alice's own Agents, so that each column below is the only thing that keeps the grant from counting.
  const mine = await agent('alice', 'personal');
  const other = await agent('alice', 'personal');
  const ownerSet = (owner: string) =>
    sql`update agents set owner_id = ${owner} where tenant_id = ${tenantId} and id = ${mine.id}`.execute(admin);
  t.after(async () => {
    await ownerSet(people.alice.id);
  });
  const { mcp, tool, letsThrough } = await mcpGranted(t, here, mine.id);
  // Bob accepted the same tool too, before the grant was made: then only whose grant it is tells his from hers.
  await acceptMcpTool(admin, { tenantId, userId: people.bob.id }, tool);
  await sql`update computer_use_grants set created_at = clock_timestamp() where id = ${mcp}`.execute(admin);
  assert.equal(await letsThrough(), mcp, 'made after both accepted it');
  const grantSet = (column: string, value: string) =>
    sql`update computer_use_grants set ${sql.ref(column)} = ${value} where id = ${mcp}`.execute(admin);
  // One column of the grant at a time is someone or something else's; put back, it counts again.
  const past = new Date(Date.now() - 1000).toISOString();
  // Another person's grant, on an Agent that person owns: only whose grant it is keeps it from Alice's task.
  await ownerSet(people.bob.id);
  await grantSet('user_id', people.bob.id);
  assert.equal(await letsThrough(), null, 'another person');
  await grantSet('user_id', people.alice.id);
  await ownerSet(people.alice.id);
  assert.equal(await letsThrough(), mcp, 'another person, put back');
  for (const [what, column, value] of [['another Agent', 'agent_id', other.id],
    ['a DM with another Agent', 'dm_agent_id', other.id], ['another conversation', 'conversation_start_id', 'dmm_other'],
    ['another Mac', 'bridge_id', second.id], ['past its time', 'expires_at', past]] as const) {
    const before = (await sql<{ value: string }>`select ${sql.ref(column)}::text as value from computer_use_grants where id = ${mcp}`
      .execute(admin)).rows[0]?.value ?? '';
    await grantSet(column, value);
    assert.equal(await letsThrough(), null, what);
    await grantSet(column, before);
    assert.equal(await letsThrough(), mcp, what + ', put back');
  }
  assert.equal(await letsThrough({}, 'bob'), null, 'Bob asks about a task of Alice\'s');
});

void test('an MCP grant needs its Mac paired with a matching key, not the Computer Use switch', async (t) => {
  const here = await mac(t, 'alice');
  const { id, tool, mcp, letsThrough } = await mcpGranted(t, here);
  const macSet = (change: ReturnType<typeof sql>) => sql`update bridges set ${change} where id = ${here.id}`.execute(admin);
  await macSet(sql`computer_use_enabled = false`);
  assert.equal(await letsThrough(), mcp, 'MCP is not Computer Use');
  assert.deepEqual(await whileRevoked(db, here, (tx) => mcpGrantFor(tx, id, tool)), [null], 'revoked');
  assert.equal(await letsThrough(), mcp, 'revoked, put back');
  for (const [what, wrong, right] of [['another key', sql`desktop_key_mismatch = true`, sql`desktop_key_mismatch = false`],
    ['another person\'s', sql`owner_id = ${people.bob.id}`, sql`owner_id = ${people.alice.id}`]] as const) {
    await macSet(wrong);
    assert.equal(await letsThrough(), null, what);
    await macSet(right);
    assert.equal(await letsThrough(), mcp, what + ', put back');
  }
  await macSet(sql`desktop_key = null`);
  assert.equal(await letsThrough(), null, 'no desktop key');
});

void test('an App grant in the same conversation lets no MCP call through', async (t) => {
  const here = await mac(t, 'alice');
  const { grant, mcp, letsThrough } = await mcpGranted(t, here);
  // The App grant made after the tool was accepted: then only what it was made for keeps it from counting.
  await sql`update computer_use_grants set created_at = clock_timestamp() where id = ${grant}`.execute(admin);
  await sql`update computer_use_grants set ended_at = clock_timestamp(), end_reason = 'replaced' where id = ${mcp}`.execute(admin);
  assert.equal(await endReason(grant), null);
  assert.equal(await letsThrough(), null);
});


type McpBlock = NonNullable<Step['mcp']>;
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
/** One call as the Bridge asks for it; a made-up server. `same`: what the call is for, kept between requests. */
const mcpCall = (same: Partial<McpBlock> = {}, extra: Partial<Step> = {}): Step => {
  const mcp = { server_key: hex(16), tool: 'search_docs', schema_hash: hex(32), args_sha256: hex(32), args_json: '{"query":"假資料","page_id":"page-1"}',
    ...same };
  return { type: 'action_request', level: 'A3', action: 'mcp.' + mcp.server_key + '.' + mcp.tool,
    detail: '{"server":"假資料","tool":"search_docs","args":{"query":"假資料"}}', mcp, ...extra };
};
/** The call, its tool accepted by `who` first: only an accepted tool may ask at all. */
const known = async (call: Step, who: Who = 'alice') => {
  if (call.mcp) await acceptMcpTool(admin, { tenantId, userId: people[who].id }, call.mcp);
  return call;
};
const cardsOf = async (taskId: string) =>
  Number((await sql<{ n: string }>`select count(*) as n from approvals where task_id = ${taskId}`.execute(admin)).rows[0]?.n);
const answered = ({ outcome, reason }: { outcome: string; reason?: string | undefined }) => ({ outcome, reason });

void test('an MCP call opens a card of its own, and its answer reaches the Mac under that card\'s id', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asked = await cardFor(here, id, await known(mcpCall()));
  await approve(here, asked);
  assert.deepEqual((await here.beat([id])).approvals, [{ task_id: id, decision: 'approve', approval_id: asked.id }]);
  // What is kept of the request does not tell its arguments.
  const kept = (await sql<{ payload: { mcp?: object } }>`select payload from task_events where task_id = ${id}
    and type = 'action_request'`.execute(admin)).rows;
  assert.deepEqual(kept.map((row) => Object.keys(row.payload.mcp ?? {}).sort()), [['schema_hash', 'server_key', 'tool']]);
});

void test('what looks like an MCP call without its exact identity is refused without a card', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  // Accepted, so that only the identity check stands between each of these and a card.
  const good = await known(mcpCall());
  const bare = { type: 'action_request', level: 'A3', detail: good.detail } as const;
  const unknown = { outcome: 'denied', reason: 'mcp_unknown_tool' };
  const { computer_use } = step();
  for (const [what, event] of [
    ['no identity', { ...bare, action: good.action }], ['in capitals', { ...bare, action: good.action.toUpperCase() }],
    ['under Claude\'s own name', { ...bare, action: 'claude.mcp__u1__search_docs' }],
    ['the name of another server', { ...good, action: mcpCall().action }],
    ['the name of another tool', { ...good, action: good.action + 's' }],
    ['another kind of action', { ...good, action: 'claude.Bash' }],
    ['a Computer Use step as well', { ...good, computer_use }],
    ['let through by the Mac', { ...good, allowed_by: 'app_setting' }],
  ] satisfies [string, Step][]) {
    assert.deepEqual(answered(await one(here, id, event)), unknown, what);
  }
  assert.deepEqual(answered(await one(here, id, { ...good, level: 'A0' })), { outcome: 'denied', reason: undefined },
    'a tool that says it only reads');
  // The server finds that one at A3 anyway. This one it finds at A0, by its person's mark on a read the risk table lists,
  // so only the level the Bridge says stands between this request and the call.
  const tool = 'notion-list-page-backlinks';
  const read = await known(mcpCall({ server_key: await mcpServerKey('http', 'https://mcp.notion.com:443/mcp'), tool,
    schema_hash: createHash('sha256').update('notion\n' + tool).digest('hex') }));
  await sql`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
    values (${'mtm_' + hex(8)}, ${tenantId}, ${people.alice.id}, ${read.mcp?.server_key ?? ''}, ${tool},
      ${read.mcp?.schema_hash ?? ''}) on conflict do nothing`.execute(admin);
  assert.deepEqual(answered(await one(here, id, { ...read, level: 'A0' })), { outcome: 'denied', reason: undefined },
    'a marked read that says it only reads');
  assert.equal((await one(here, id, read)).outcome, 'allowed', 'control, the same call at the level the Bridge must say');
  assert.equal(await cardsOf(id), 0);
});

void test('only a tool its person accepted, turned on and in the same format, may ask at all', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const unknown = { outcome: 'denied', reason: 'mcp_unknown_tool' };
  const tool = () => ({ server_key: hex(16), tool: 'search_docs', schema_hash: hex(32) });
  const mine = tool();
  const accepted = await known(mcpCall(mine));
  const [offServer, offTool, reserved] = [tool(), tool(), tool()];
  for (const each of [offServer, offTool, reserved]) await known(mcpCall(each));
  await sql`update mcp_servers set enabled = false where server_key = ${offServer.server_key}`.execute(admin);
  await sql`update mcp_tools_accepted set enabled = false where server_key = ${offTool.server_key}`.execute(admin);
  await sql`update mcp_servers set transport = 'stdio', target_norm = ${JSON.stringify(['/opt/bin/cua-driver', 'mcp'])}
    where server_key = ${reserved.server_key}`.execute(admin);
  for (const [what, event] of [
    ['never accepted', mcpCall()], ['accepted by someone else', await known(mcpCall(), 'bob')],
    ['in another format', mcpCall({ ...mine, schema_hash: hex(32) })], ['another tool of the server', mcpCall({ ...mine, tool: 'fetch' })],
    ['its server turned off', mcpCall(offServer)], ['the tool turned off', mcpCall(offTool)],
    ['a server kept for Computer Use', mcpCall(reserved)],
  ] satisfies [string, Step][]) {
    assert.deepEqual(answered(await one(here, id, event)), unknown, what);
  }
  assert.equal(await cardsOf(id), 0);
  assert.equal((await one(here, id, accepted)).outcome, 'pending', 'the accepted tool asks');
});

void test('a tool the risk table denies is refused, marked or not; one not in it stays A3 with a mark', async () => {
  const server = { transport: 'http' as const, target: 'https://mcp.example.test:443/mcp' };
  const table = riskIndex([{ server, tool: 'drop_all', level: 'deny', target: null, note: 'test row' },
    { server, tool: 'read_page', level: 'A0', target: null, note: 'test row' }]);
  const serverKey = await mcpServerKey('http', server.target);
  const alice = { tenantId, userId: people.alice.id };
  const levelOf = async (name: string) => {
    const call = { server_key: serverKey, tool: name, schema_hash: hex(32), args_sha256: hex(32), args_json: '{"query":"假資料","page_id":"page-1"}' };
    await acceptMcpTool(admin, alice, call);
    await sql`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
      values (${'mtm_' + hex(8)}, ${tenantId}, ${alice.userId}, ${serverKey}, ${name}, ${call.schema_hash})`.execute(admin);
    await sql`update mcp_tools_accepted set schema_hash = ${call.schema_hash}
      where user_id = ${alice.userId} and server_key = ${serverKey} and tool = ${name}`.execute(admin);
    return withSession(db, alice, (tx) => mcpCallLevel(tx, alice, call, table));
  };
  assert.deepEqual(await levelOf('drop_all'), { refused: { outcome: 'denied', reason: 'mcp_fixed_deny' } });
  assert.deepEqual(pick(await levelOf('read_page')), { level: 'A0', byMark: true });
  assert.deepEqual(pick(await levelOf('write_page')), { level: 'A3', byMark: false });
});

void test('a mark taken back, or one of another format, does not lower the level', async () => {
  const server = { transport: 'http' as const, target: 'https://mcp.example.test:443/marks' };
  const table = riskIndex([{ server, tool: 'list_pages', level: 'A1', target: null, note: 'test row' }]);
  const serverKey = await mcpServerKey('http', server.target);
  const alice = { tenantId, userId: people.alice.id };
  const call = { server_key: serverKey, tool: 'list_pages', schema_hash: hex(32), args_sha256: hex(32), args_json: '{"query":"假資料","page_id":"page-1"}' };
  await acceptMcpTool(admin, alice, call);
  const mark = async (schemaHash: string) => {
    const id = 'mtm_' + hex(8);
    await sql`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
      values (${id}, ${tenantId}, ${alice.userId}, ${serverKey}, ${call.tool}, ${schemaHash})`.execute(admin);
    return id;
  };
  const levelNow = async () => pick(await withSession(db, alice, (tx) => mcpCallLevel(tx, alice, call, table)));
  assert.deepEqual(await levelNow(), { level: 'A1', byMark: false }, 'no mark');
  const live = await mark(call.schema_hash);
  assert.deepEqual(await levelNow(), { level: 'A0', byMark: true }, 'control, a live mark of this format');
  await sql`update mcp_tool_marks set revoked_at = now() where id = ${live}`.execute(admin);
  assert.deepEqual(await levelNow(), { level: 'A1', byMark: false }, 'the mark taken back');
  await mark(hex(32));
  assert.deepEqual(await levelNow(), { level: 'A1', byMark: false }, 'a live mark of another format');
});
void test('a call that does not say what it acts on is refused, also of a tool marked read only', async () => {
  const server = { transport: 'http' as const, target: 'https://mcp.example.test:443/targets' };
  const table = riskIndex([{ server, tool: 'fetch_page', level: 'A0', target: { field: 'page', kind: 'url' }, note: 'test row' },
    { server, tool: 'list_pages', level: 'A1', target: null, note: 'test row' }]);
  const serverKey = await mcpServerKey('http', server.target);
  const alice = { tenantId, userId: people.alice.id };
  const noTarget = { refused: { outcome: 'denied', reason: 'mcp_no_target' } };
  for (const [tool, good, bad] of [['fetch_page', '{"page":"https://a.test/p-1"}', '{"page":"p-1","page_id":"p-1"}'],
    ['list_pages', '{"page_id":"p-1"}', '{"query":"假資料"}'], ['write_page', '{"url":"https://a.test/p"}', '{"url":"nope"}']]) {
    const call = { server_key: serverKey, tool, schema_hash: hex(32), args_sha256: hex(32), args_json: good };
    await acceptMcpTool(admin, alice, call);
    await sql`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
      values (${'mtm_' + hex(8)}, ${tenantId}, ${alice.userId}, ${serverKey}, ${tool}, ${call.schema_hash})`.execute(admin);
    const levelOf = (args_json: string) => withSession(db, alice, (tx) => mcpCallLevel(tx, alice, { ...call, args_json }, table));
    const found = await levelOf(good);
    assert.ok((found.target?.length ?? 0) > 0, tool + ': control, a target');
    assert.deepEqual(await levelOf(bad), noTarget, tool);
  }
});

void test('an MCP call with no target is refused before any card', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const before = await cardsOf(id);
  const asks = await known(mcpCall({ args_json: '{"query":"假資料"}' }));
  assert.deepEqual(answered(await one(here, id, asks)), { outcome: 'denied', reason: 'mcp_no_target' });
  assert.equal(await cardsOf(id), before);
  assert.equal((await one(here, id, { ...asks, mcp: { ...asks.mcp, args_json: '{"query":"假資料","page_id":"p-1"}' } as McpBlock })).outcome,
    'pending', 'control, the same call with a target asks');
});
const pick =(found: Awaited<ReturnType<typeof mcpCallLevel>>) =>
  'level' in found ? { level: found.level, byMark: found.byMark } : found;

void test('an MCP call of a task that is not local is refused without a card, also with a grant', async (t) => {
  const here = await mac(t, 'alice');
  const { id, tool } = await mcpGranted(t, here);
  await sql`update agent_tasks set claimed_local = false where id = ${id}`.execute(admin);
  const before = await cardsOf(id);
  for (const event of [mcpCall(), mcpCall(tool)]) {
    assert.deepEqual(answered(await one(here, id, event)), { outcome: 'denied', reason: undefined });
  }
  assert.equal(await cardsOf(id), before);
});

void test('an approval kept for an MCP call counts for the same arguments and the same tool only', async (t) => {
  const here = await mac(t, 'alice');
  const asks = await known(namedCall());
  for (const [what, change] of [['other arguments under the same text', { args_sha256: hex(32) }],
    ['another account or other keys', { accepted_id: acceptedId() }], ['it does not say which account', { accepted_id: undefined }],
    ['exactly the same call', {}]] as const) {
    const { id } = await work(t, here);
    const asked = await cardFor(here, id, asks);
    await approve(here, asked);
    await sql`update approvals set requested_by_bridge = null where id = ${asked.id}`.execute(admin);
    const next = await one(here, id, { ...asks, mcp: { ...asks.mcp, ...change } as McpBlock });
    assert.equal(next.outcome, Object.keys(change).length > 0 ? 'pending' : 'allowed', what);
  }
  // The server changed the tool since, and its person accepted it as it is now.
  const { id } = await work(t, here);
  const asked = await cardFor(here, id, asks);
  await approve(here, asked);
  await sql`update approvals set requested_by_bridge = null where id = ${asked.id}`.execute(admin);
  assert.ok(asks.mcp);
  const schema_hash = hex(32);
  await sql`update mcp_tools_accepted set schema_hash = ${schema_hash}, accepted_at = clock_timestamp()
    where tenant_id = ${tenantId} and user_id = ${people.alice.id} and server_key = ${asks.mcp.server_key} and tool = ${asks.mcp.tool}`.execute(admin);
  assert.equal((await one(here, id, { ...asks, mcp: { ...asks.mcp, schema_hash } })).outcome, 'pending', 'the tool changed');
});

void test('a live grant lets its own tool through without a card, and each call is audited', async (t) => {
  const here = await mac(t, 'alice');
  const { id, tool, mcp } = await mcpGranted(t, here);
  const before = await cardsOf(id);
  for (const asks of [mcpCall(tool), mcpCall(tool)]) assert.equal((await one(here, id, asks)).outcome, 'allowed');
  assert.equal(await cardsOf(id), before);
  const entry = { server_key: tool.server_key, tool: tool.tool, grant_id: mcp };
  assert.deepEqual(records('mcp.call_allowed', id), [entry, entry]);
  // The server changed the tool since: the grant is not for this one, and the tool is not the one accepted.
  assert.deepEqual(answered(await one(here, id, mcpCall({ ...tool, schema_hash: hex(32) }))),
    { outcome: 'denied', reason: 'mcp_unknown_tool' });
  assert.equal(records('mcp.call_allowed', id).length, 2);
});

/**
 * A tool of Notion's hosted server, as the shipped risk table lists it, accepted by Alice. One format hash per tool for
 * the whole file: the tool is accepted once (acceptMcpTool keeps the first), so a second call of the same tool must
 * come with the same hash, or it is a tool she never accepted.
 */
const notionTool = async (tool: string) => {
  const call = mcpCall({ server_key: await mcpServerKey('http', 'https://mcp.notion.com:443/mcp'), tool,
    schema_hash: createHash('sha256').update('notion\n' + tool).digest('hex') });
  return known(call);
};
/** What the person's chat with their staff said about a card. */
const said = async (approvalId: string | undefined) => (await sql<{ body: string }>`select body from staff_messages
  where approval_id = ${approvalId ?? ''}`.execute(admin)).rows.map((row) => row.body).join('\n');
/** Alice's mark on the tool; already marked (one live mark per tool, across the tests of this file), it stays as it is. */
const markTool = (call: Step) => sql`insert into mcp_tool_marks (id, tenant_id, user_id, server_key, tool, schema_hash)
  values (${'mtm_' + hex(8)}, ${tenantId}, ${people.alice.id}, ${call.mcp?.server_key ?? ''}, ${call.mcp?.tool ?? ''},
    ${call.mcp?.schema_hash ?? ''}) on conflict do nothing`.execute(admin);

void test('an MCP call goes at the level the risk table gives it, never the one the Bridge says', async (t) => {
  const here = await mac(t, 'alice');
  // A task that waits on a card refuses its next step, so each call that asks gets a task of its own.
  const asks = async (call: Step, what: string) => {
    const { id } = await work(t, here);
    const before = await cardsOf(id);
    const result = await one(here, id, call);
    assert.equal(result.outcome, 'pending', what);
    assert.equal(await cardsOf(id), before + 1, what + ': one card');
    assert.deepEqual(records('mcp.call_allowed_by_mark', id), [], what + ': not let through by a mark');
    return result;
  };
  // A read not measured yet is A1 in the table: it asks with a card until its person marks it.
  await asks(await notionTool('notion-list-pages'), 'a read the table lists as A1, not marked');
  const members = await notionTool('notion-get-users');
  await asks(members, 'the people list, not marked');
  // The table says it cannot be marked: a mark that got in anyway lowers nothing, and it asks each time.
  await markTool(members);
  await asks(members, 'the people list, marked');
  const write = await asks(await notionTool('notion-update-page'), 'a write the table lists as A3');
  assert.doesNotMatch(await said(write.approval_id), /只放行這一次/, 'a task that read nothing confidential');
  await asks(await notionTool('notion-new-tool'), 'a tool the table does not list');
});

void test('a call let through by its person\'s mark is audited each time', async (t) => {
  const here = await mac(t, 'alice');
  const marked = await notionTool('notion-fetch');
  const first = await work(t, here);
  assert.equal((await one(here, first.id, marked)).outcome, 'pending', 'control: A1 and not marked yet');
  await markTool(marked);
  const { id } = await work(t, here);
  for (let n = 0; n < 2; n += 1) assert.equal((await one(here, id, marked)).outcome, 'allowed', 'marked, it is A0');
  const entry = { server_key: marked.mcp?.server_key, tool: 'notion-fetch', via: 'mark' };
  assert.deepEqual(records('mcp.call_allowed_by_mark', id), [entry, entry]);
  // A mark on a tool the table does not list lowers nothing, so nothing is let through by it.
  const unlisted = await notionTool('notion-new-tool');
  await markTool(unlisted);
  assert.equal((await one(here, id, unlisted)).outcome, 'pending');
  assert.equal(records('mcp.call_allowed_by_mark', id).length, 2);
});

void test('a task that read confidential data or Drive asks for every MCP call, and no grant lets one through', async (t) => {
  const here = await mac(t, 'alice');
  const read = await notionTool('notion-list-pages');
  const marked = await notionTool('notion-fetch');
  await markTool(read);
  await markTool(marked);
  for (const [what, change] of [['confidential', sql`data_level = 'confidential'`], ['secret', sql`data_level = 'secret'`],
    ['a confidential document', sql`kb_level = 'confidential'`], ['Drive', sql`drive_touched = true`]] as const) {
    // A task that waits on a card refuses its next step, so the second marked tool is asked on a task of its own,
    // and each task starts its own conversation so the card before it does not hold it.
    const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
    assert.equal((await one(here, id, read)).outcome, 'allowed', what + ': control, a marked read before it read anything');
    await sql`update agent_tasks set ${change} where id = ${id}`.execute(admin);
    const before = await cardsOf(id);
    const asked = await one(here, id, read);
    assert.equal(asked.outcome, 'pending', what + ': a marked read');
    assert.match(await said(asked.approval_id), /碰過機密資料或 Drive.*核准只放行這一次/, what + ': the chat says why');
    assert.equal(await cardsOf(id), before + 1, what);
    assert.deepEqual(records('mcp.call_allowed_by_mark', id), [{ server_key: read.mcp?.server_key, tool: 'notion-list-pages',
      via: 'mark' }], what + ': only the control');
    const other = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
    await sql`update agent_tasks set ${change} where id = ${other.id}`.execute(admin);
    const otherBefore = await cardsOf(other.id);
    assert.equal((await one(here, other.id, marked)).outcome, 'pending', what + ': another marked tool');
    assert.equal(await cardsOf(other.id), otherBefore + 1, what);
    assert.deepEqual(records('mcp.call_allowed_by_mark', other.id), [], what);
  }
  const { id, tool } = await mcpGranted(t, here);
  assert.equal((await one(here, id, mcpCall(tool))).outcome, 'allowed', 'control, the grant lets it through');
  await sql`update agent_tasks set drive_touched = true where id = ${id}`.execute(admin);
  assert.equal((await one(here, id, mcpCall(tool))).outcome, 'pending', 'the grant no longer lets it through');
  assert.equal(records('mcp.call_allowed', id).length, 1);
});

/** The transaction as it is, except that br_use_mcp_grant names `grant` for any call: the database saying yes. */
const databaseSaysYes = (tx: DbTransaction, grant: string) => {
  const asked = new WeakSet<object>();
  const standIn: KyselyPlugin = {
    transformQuery: ({ node, queryId }) => {
      if (node.kind === 'RawNode' && node.sqlFragments.some((part) => part.includes('br_use_mcp_grant'))) asked.add(queryId);
      return node;
    },
    transformResult: ({ result, queryId }) => Promise.resolve(asked.has(queryId) ? { ...result, rows: [{ id: grant }] } : result),
  };
  return tx.withPlugin(standIn);
};

void test('the program asks for each MCP call of a task that read confidential data or Drive, even if the database names a grant', async (t) => {
  const here = await mac(t, 'alice');
  const asks = await known(mcpCall());
  const grant = 'standin_' + hex(8);
  // The database refuses such a task by itself, so only a stand-in for its answer shows what the program does.
  const real = orchestrator.actionRequest.bind(orchestrator);
  t.mock.method(orchestrator, 'actionRequest', (...[tx, ...rest]: Parameters<typeof real>) =>
    real(databaseSaysYes(tx, grant), ...rest));
  const control = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  assert.equal((await one(here, control.id, asks)).outcome, 'allowed', 'control: nothing but the stand-in lets this through');
  assert.deepEqual(records('mcp.call_allowed', control.id),
    [{ server_key: asks.mcp?.server_key, tool: asks.mcp?.tool, grant_id: grant }], 'control');
  for (const [what, change] of [['confidential', sql`data_level = 'confidential'`], ['secret', sql`data_level = 'secret'`],
    ['a confidential document', sql`kb_level = 'confidential'`], ['Drive', sql`drive_touched = true`]] as const) {
    const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
    await sql`update agent_tasks set ${change} where id = ${id}`.execute(admin);
    const asked = await one(here, id, asks);
    assert.equal(asked.outcome, 'pending', what);
    assert.deepEqual(records('mcp.call_allowed', id), [], what);
    assert.match(await said(asked.approval_id), /核准只放行這一次/, what + ': the chat says why');
  }
});

void test('an MCP card says what the server read from the call, never what the Bridge wrote', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const bridgeText = '只有 Bridge 寫的字 ' + hex(8);
  const asks = await known(mcpCall({}, { detail: bridgeText }));
  const asked = await cardFor(here, id, asks);
  const card = (await sql<{ detail: string }>`select detail from approvals where id = ${asked.id}`.execute(admin)).rows[0]?.detail ?? '';
  for (const [where, text] of [['the card', card], ['the chat', await said(asked.id)]] as const) {
    assert.ok(!text.includes(bridgeText), where + ': not the Bridge\'s text');
    for (const line of ['服務：Docs', '目標：page_id＝page-1', '工具：search_docs', '・query：假資料']) {
      assert.ok(text.includes(line), where + ': ' + line);
    }
  }
  // An approval is for these arguments of this tool: another text from the Bridge does not make it another call.
  await approve(here, asked);
  await sql`update approvals set requested_by_bridge = null where id = ${asked.id}`.execute(admin);
  assert.equal((await one(here, id, { ...asks, detail: '另一段 Bridge 寫的字' })).outcome, 'allowed');
  // Every argument is listed with its whole value, and the card says how many there are.
  const many = Object.fromEntries(Array.from({ length: 25 }, (_, n) => ['k' + String(n).padStart(2, '0'), 'v'.repeat(120)]));
  const wide = await cardFor(here, id, await known(mcpCall({ args_json: JSON.stringify({ page_id: 'page-1', ...many }) })));
  const listed = (await sql<{ detail: string }>`select detail from approvals where id = ${wide.id}`.execute(admin)).rows[0]?.detail ?? '';
  assert.deepEqual(listed.split('\n').slice(3), ['參數：26 個', '・page_id：page-1', ...Object.entries(many).map(([name, value]) => '・' + name + '：' + value)]);
});

/** A call that says which time its server was turned on, so its card may be allowed for the conversation (not accepted yet: known). */
const namedCall = (same: Partial<McpBlock> = {}) => mcpCall({ accepted_id: acceptedId(), ...same });
/** The same tool asked again with other arguments. */
const again = (asks: Step, change: Partial<McpBlock> = {}) => mcpCall({ ...asks.mcp, args_sha256: hex(32), ...change });
const pickTool = 'conversation_tool';
const allowTool = (on: Mac, asked: { id: string; issued_at: string }) => decide(asked.id, { scope: pickTool,
  desktop_proof: on.prove({ kind: 'approval', id: asked.id, answer: 'approve', scope: pickTool, issued_at: asked.issued_at }) });
/** A grant made the way people make it, and its still running task. */
async function toolAllowed(t: TestContext, on: Mac) {
  const asks = await known(namedCall());
  const { id, conversation } = await work(t, on, fixtures.alicesOwn.id, { conversation: 'new' });
  const asked = await cardFor(on, id, asks);
  await approve(on, asked, pickTool);
  const grant = await grantRow(asked.id);
  assert.ok(grant);
  assert.equal(grant.end_reason, null);
  return { id, conversation, asks, card: asked.id, grant: grant.id };
}

/** The grant the database would let this call through with, asked directly as the API role. */
const grantFor = (taskId: string, asks: Step) => withSession(db, { tenantId, userId: people.alice.id }, (tx) => {
  assert.ok(asks.mcp);
  return mcpGrantFor(tx, taskId, asks.mcp);
});

for (const on of [true, false]) {
  void test('a tool allowed for the conversation runs again without a card, Computer Use ' + (on ? 'on' : 'off'), async (t) => {
    const here = await mac(t, 'alice', on);
    const { id, conversation, asks, card: made, grant } = await toolAllowed(t, here);
    assert.ok(asks.mcp);
    const { server_key, tool } = asks.mcp;
    // The Mac gets a plain yes for this one call: it asks before the next one all the same, and the server says yes.
    assert.deepEqual((await here.beat([id], on ? undefined : {})).approvals, [{ task_id: id, decision: 'approve', approval_id: made }]);
    const { rows } = await sql<{ row: object }>`select to_jsonb(g) - 'created_at' - 'expires_at' - 'conversation_start_id' as row
      from computer_use_grants g where id = ${grant}`.execute(admin);
    assert.deepEqual(rows[0]?.row, { id: grant, tenant_id: tenantId, user_id: people.alice.id, agent_id: fixtures.alicesOwn.id,
      dm_agent_id: fixtures.alicesOwn.id, bundle_id: null, app_name: null, server_key, tool, schema_hash: asks.mcp.schema_hash,
      accepted_id: asks.mcp.accepted_id, bridge_id: here.id, approval_id: made, ended_at: null, end_reason: null });
    assert.equal(Math.round((await grantRow(made))?.hours ?? 0), 24);
    assert.ok(conversation);
    assert.deepEqual(records('mcp.grant_made', grant), [{ server_key, tool, grant_id: grant }]);
    assert.deepEqual(records('computer_use.grant_made', grant), []);
    assert.ok((await grantLists()).mcp_items.some((item) => item.id === grant));

    for (let call = 0; call < 2; call += 1) assert.equal((await one(here, id, again(asks))).outcome, 'allowed');
    assert.equal(await cardsOf(id), 1);
    await cardFor(here, id, await known(again(asks, { tool: 'delete_docs' })));
  });
}

void test('the conversation is allowed only with the proof of the Mac that asked, also with Computer Use off', async (t) => {
  const here = await mac(t, 'alice', false);
  const other = await mac(t, 'alice', false);
  const { id } = await work(t, here);
  const asked = await cardFor(here, id, await known(namedCall()));
  const grantsMade = () => audited.filter((entry) => entry.action === 'mcp.grant_made').length;
  const made = grantsMade();
  const fields = { kind: 'approval', id: asked.id, answer: 'approve', scope: pickTool, issued_at: asked.issued_at } as const;
  for (const [what, proof] of [['none', undefined], ['another Mac of theirs', other.prove(fields)],
    ['for one call', here.prove({ ...fields, scope: 'once' })], ['for an App', here.prove({ ...fields, scope: 'conversation_app' })],
    ['for another card', here.prove({ ...fields, id: 'apr_' + randomUUID() })],
    ['for a Computer Use step', here.prove({ ...fields, kind: 'computer_use_step' })]] as const) {
    await t.test(what, () => expectError(decide(asked.id, { scope: pickTool, desktop_proof: proof }), 400, computerUseElsewhereText));
  }
  // Nothing is left of the refused ones: no answer, no kept proof, no grant and no record of one.
  assert.deepEqual((await sql`select status, scope, desktop_proof, decided_by from approvals where id = ${asked.id}`.execute(admin)).rows,
    [{ status: 'pending', scope: null, desktop_proof: null, decided_by: null }]);
  assert.equal(await grantRow(asked.id), undefined);
  assert.equal(grantsMade(), made);
  // One call needs none while Computer Use is off, as before, and allows nothing more.
  assert.equal((await decide(asked.id, {})).status, 200);
  assert.equal(await grantRow(asked.id), undefined);
});

void test('each card is allowed for its own kind of thing only', async (t) => {
  // With no Computer Use at all, where a plain yes needs no signature, asking for a tool the card does not have is refused too.
  const off = await mac(t, 'alice', false);
  const plain = await cardFor(off, (await work(t, off)).id, await known(mcpCall()));
  await expectError(allowTool(off, plain), 400);
  assert.equal(await pending(plain.id), 'pending');
  assert.equal((await decide(plain.id, {})).status, 200, 'and once is fine');

  const here = await mac(t, 'alice');
  for (const [what, event, pick] of [
    ['an ordinary card has no tool', { type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄信' }, pickTool],
    ['a Computer Use card has no tool', step(), pickTool],
    ['an MCP card has no App', await known(namedCall()), 'conversation_app'],
  ] satisfies [string, Step, DesktopProofFields['scope']][]) {
    const { id } = await work(t, here);
    assert.equal((await one(here, id, event)).outcome, 'pending');
    const { rows: [asked] } = await sql<{ id: string; created_at: Date }>`select id, created_at from approvals where task_id = ${id}`.execute(admin);
    // Refused with a signature for exactly what the page sent too, of either kind, Computer Use on or off.
    for (const on of [true, false]) {
      await here.beat([id], on ? undefined : {});
      for (const kind of ['approval', 'computer_use_step'] as const) {
        const desktop_proof = here.prove({ kind, id: asked.id, answer: 'approve', scope: pick, issued_at: asked.created_at.toISOString() });
        await expectError(decide(asked.id, { scope: pick, desktop_proof }), 400);
        assert.equal(await pending(asked.id), 'pending', what + ', ' + kind);
        assert.equal(await grantRow(asked.id), undefined, what + ', ' + kind);
      }
    }
    await here.beat([id]);
  }
});

void test('a proof counts only for a kind and a scope that go together', async (t) => {
  const here = await mac(t, 'alice');
  const alice = { tenantId, userId: people.alice.id };
  const card = { id: 'apr_' + randomUUID(), requested_by_bridge: here.id, created_at: new Date() };
  const { kind: kinds, scope: scopes } = desktopProofFields.shape;
  const passed: string[] = [];
  // Each one signed for exactly what is asked, so nothing but the pair itself is wrong. The last two are no kind at all.
  for (const kind of [...kinds.options, undefined, 'conversation_tool'] as DesktopProofFields['kind'][]) {
    for (const scope of scopes.options) {
      const proof = here.prove({ kind, id: card.id, answer: 'approve', scope, issued_at: card.created_at.toISOString() });
      const checked = withSession(db, alice, (tx) => requireCardProof(tx, alice, card, kind, scope, proof));
      await checked.then(() => passed.push(kind + ' ' + scope),
        (error: unknown) => { assert.equal((error as Error).message, computerUseElsewhereText, kind + ' ' + scope); });
    }
  }
  assert.deepEqual(passed, ['approval conversation_tool', 'computer_use_step once', 'computer_use_step conversation_app']);
});

void test('with Computer Use turned off, a waiting step is refused and a waiting tool is not', async (t) => {
  const here = await mac(t, 'alice');
  const [first, second] = [await work(t, here), await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' })];
  const asked = await cardFor(here, first.id);
  const tool = await cardFor(here, second.id, await known(namedCall()));
  await here.beat([first.id, second.id], {});
  const desktop_proof = here.prove({ ...asked, answer: 'approve' });
  await expectError(decide(asked.id, { desktop_proof }), 400, computerUseElsewhereText);
  assert.equal(await pending(asked.id), 'pending');
  await approve(here, tool, pickTool);
  assert.ok(await grantRow(tool.id));
  assert.equal(await pending(asked.id), 'pending', 'the yes to the tool is none to the step');
  // Only the switch was in the way: the same signature is good once it is on again.
  await here.beat([first.id, second.id]);
  assert.equal((await decide(asked.id, { desktop_proof })).status, 200);
});

void test('two cards of one task each take only their own signature, once', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  // A waiting task asks for nothing more, so its status is set by hand: the check must hold without that rule too.
  const set = (status: string) => sql`update agent_tasks set status = ${status} where id = ${id}`.execute(admin);
  const asked = await cardFor(here, id);
  await set('running');
  const tool = await cardFor(here, id, await known(namedCall()));
  assert.deepEqual([await pending(asked.id), await pending(tool.id)], ['pending', 'pending']);

  const forStep = { desktop_proof: here.prove({ ...asked, answer: 'approve' }) };
  const forTool = { scope: pickTool, desktop_proof: here.prove({ ...tool, answer: 'approve', scope: pickTool }) };
  await expectError(decide(asked.id, { desktop_proof: forTool.desktop_proof }), 400, computerUseElsewhereText);
  await expectError(decide(tool.id, { scope: pickTool, desktop_proof: forStep.desktop_proof }), 400, computerUseElsewhereText);
  assert.deepEqual([await pending(asked.id), await pending(tool.id)], ['pending', 'pending']);

  assert.equal((await decide(asked.id, forStep)).status, 200);
  assert.deepEqual([await pending(asked.id), await pending(tool.id)], ['approved', 'pending']);
  await set('awaiting_approval');
  await expectError(decide(asked.id, forStep), 409);
  assert.equal((await decide(tool.id, forTool)).status, 200);
  const grant = await grantRow(tool.id);
  assert.ok(grant);
  await set('awaiting_approval');
  await expectError(decide(tool.id, forTool), 409);
  assert.equal(records('mcp.grant_made', grant.id).length, 1);
});

void test('a call that does not say which time its server was turned on is allowed once only', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asks = await known(mcpCall());
  const asked = await cardFor(here, id, asks);
  await expectError(allowTool(here, asked), 400);
  assert.equal(await pending(asked.id), 'pending');
  await approve(here, asked);
  assert.equal(await grantRow(asked.id), undefined);
  await cardFor(here, id, again(asks));
});

void test('a task that touched confidential data or Drive asks every time, with and without a grant', async (t) => {
  const here = await mac(t, 'alice');
  for (const [what, change] of [['confidential', sql`data_level = 'confidential'`], ['secret', sql`data_level = 'secret'`],
    ['a confidential document', sql`kb_level = 'confidential'`], ['a secret document', sql`kb_level = 'secret'`],
    ['Drive', sql`drive_touched = true`]] as const) {
    const { id, asks, grant } = await toolAllowed(t, here);
    assert.equal((await one(here, id, again(asks))).outcome, 'allowed', what + ': control');
    assert.equal(await grantFor(id, asks), grant, what + ': control, the database');
    await sql`update agent_tasks set ${change} where id = ${id}`.execute(admin);
    assert.equal(await grantFor(id, asks), null, what + ': the database says no by itself too');
    const asked = await cardFor(here, id, again(asks));
    assert.equal(await endReason(grant), null, what + ': the grant stays for the other tasks');
    await expectError(allowTool(here, asked), 400);
    assert.equal(await pending(asked.id), 'pending', what);
    await approve(here, asked);
    assert.equal(await grantRow(asked.id), undefined, what);
  }
});

void test('a tool or server turned off, or off and on again, asks again: the grant from before is not for it', async (t) => {
  const here = await mac(t, 'alice');
  for (const table of ['mcp_tools_accepted', 'mcp_servers']) {
    const { id, asks, grant } = await toolAllowed(t, here);
    assert.ok(asks.mcp);
    const { server_key } = asks.mcp;
    const set = (change: ReturnType<typeof sql>) => sql`update ${sql.table(table)} set ${change} where tenant_id = ${tenantId}
      and user_id = ${people.alice.id} and server_key = ${server_key}`.execute(admin);
    assert.equal(await grantFor(id, asks), grant, table + ': control');
    await set(sql`enabled = false`);
    assert.equal(await grantFor(id, asks), null, table + ': off');
    assert.deepEqual(answered(await one(here, id, again(asks))), { outcome: 'denied', reason: 'mcp_unknown_tool' }, table);
    await set(sql`enabled = true, accepted_at = clock_timestamp()`);
    assert.equal(await grantFor(id, asks), null, table + ': on again');
    const asked = await cardFor(here, id, again(asks));
    // The same for the card: with the tool off, or accepted again after the card was made, it makes no grant.
    for (const change of [sql`enabled = false`, sql`enabled = true, accepted_at = clock_timestamp()`]) {
      await set(change);
      await expectError(allowTool(here, asked), 400);
      assert.equal(await pending(asked.id), 'pending', table);
      assert.equal(await grantRow(asked.id), undefined, table);
    }
  }
});

void test('a yes for one account of a server never counts for another, nor for other keys', async (t) => {
  const here = await mac(t, 'alice');
  // Two entries of one server: the Mac gives each its own id, also when one is turned off and the other on, and a new
  // id when the keys of one are changed. The server and the tool are the same each time.
  for (const what of ['both on at once', 'one off, the other on', 'the same entry with other keys']) {
    const { id, asks, grant } = await toolAllowed(t, here);
    assert.equal((await one(here, id, again(asks))).outcome, 'allowed', what + ': control');
    const asked = await cardFor(here, id, again(asks, { accepted_id: acceptedId() }));
    assert.equal(await endReason(grant), null);
    // Allowing the second replaces the first: one live grant for a tool, so the first asks again.
    await approve(here, asked, pickTool);
    assert.equal(await endReason(grant), 'replaced', what);
    assert.deepEqual(records('computer_use.grant_ended', grant), [{ end_reason: 'replaced' }]);
    await cardFor(here, id, again(asks));
  }
  const { id, asks } = await toolAllowed(t, here);
  await cardFor(here, id, again(asks, { accepted_id: undefined }));
});

void test('allowing one tool takes no other back: another tool, or the same one of another server', async (t) => {
  const here = await mac(t, 'alice');
  const first = await toolAllowed(t, here);
  const others = [again(first.asks, { tool: 'delete_docs' }), again(first.asks, { server_key: hex(16) })];
  for (const asks of others) await approve(here, await cardFor(here, first.id, await known(asks)), pickTool);
  assert.equal(await endReason(first.grant), null);
  for (const asks of [first.asks, ...others]) assert.equal((await one(here, first.id, again(asks))).outcome, 'allowed');
});

void test('a card from a conversation that has ended is not allowed for the new one', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asked = await cardFor(here, id, await known(namedCall()));
  await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  await expectError(allowTool(here, asked), 400);
  assert.equal(await pending(asked.id), 'pending');
  assert.equal(await grantRow(asked.id), undefined);
});

void test('a kept draft sent again is for the same call, and for one call only', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asks = await known(namedCall());
  const kept = await cardFor(here, id, asks);
  assert.equal((await call('alice', '/approvals/' + kept.id, { decision: 'keep_draft' })).status, 200);
  await here.beat([id]);
  await complete(here.token, id, '草稿');
  const sent = await call('alice', api(agentApiPaths.resubmitApproval(kept.id)), {});
  assert.equal(sent.status, 201, JSON.stringify(sent.json));
  const next = approvalRecord.parse(sent.json);
  const identity = async (card: string) => (await sql<object>`select mcp_server_key as server_key, mcp_tool as tool,
    mcp_schema_hash as schema_hash, mcp_args_sha256 as args_sha256, mcp_accepted_id as accepted_id
    from approvals where id = ${card}`.execute(admin)).rows[0];
  assert.ok(asks.mcp);
  const { server_key, tool, schema_hash, args_sha256, accepted_id } = asks.mcp;
  const named = { server_key, tool, schema_hash, args_sha256, accepted_id };
  assert.deepEqual(await identity(kept.id), named);
  assert.deepEqual(await identity(next.id), named);
  assert.equal('allow_tool_bridge_id' in next, false, 'the answer offers no Mac');
  assert.equal('allow_tool_bridge_id' in await listedCard(next.id), false, 'nor does the list');
  // No Mac asked for it, so none can prove the answer.
  await expectError(allowTool(here, { id: next.id, issued_at: next.created_at }), 400, computerUseElsewhereText);
  assert.equal(await pending(next.id), 'pending');
});

/** A card in its asker's list, as it was sent. */
async function listedCard(id: string) {
  const { items } = (await call('alice', '/approvals')).json as { items: Approval[] };
  const found = items.find((item) => item.id === id);
  assert.ok(found);
  return found;
}

void test('only the asker\'s own list names the Mac that may allow a card\'s tool, until the card is answered', async (t) => {
  const here = await mac(t, 'alice');
  const asker = connect('alice');
  t.after(() => { asker.socket.close(); });
  await asker.ready;
  const { id } = await work(t, here);
  const asked = await cardFor(here, id, await known(namedCall()));
  const shown = await listedCard(asked.id);
  assert.equal(shown.allow_tool_bridge_id, here.id);
  const told = ['mcp_server_key', 'mcp_tool', 'mcp_accepted_id', 'requested_by_bridge', 'kb_level', 'drive_touched', 'transport', 'target_norm'];
  assert.deepEqual(Object.keys(shown).filter((key) => told.includes(key)), [], 'what it was decided from is not sent');
  const pushed = (type: 'approval.requested' | 'approval.decided') => waitUntil(() => asker.frames.find((frame) =>
    (frame.type === 'approval.requested' || frame.type === 'approval.decided') && frame.type === type && frame.approval.id === asked.id), 5000, type);
  assert.equal(JSON.stringify(await pushed('approval.requested')).includes('allow_tool_bridge_id'), false, 'the pushed card');
  assert.equal('allow_tool_bridge_id' in await approve(here, asked, pickTool), false, 'the answer');
  assert.equal(JSON.stringify(await pushed('approval.decided')).includes('allow_tool_bridge_id'), false, 'the pushed answer');
  assert.equal('allow_tool_bridge_id' in await listedCard(asked.id), false, 'the answered card in the list');
  const kept = JSON.stringify([await said(asked.id), audited.filter((entry) => entry.objectId === asked.id)]);
  assert.equal(kept.includes('allow_tool_bridge_id'), false, 'the chat and the audit');
});

void test('the list names no Mac once the card\'s task read confidential data or Drive', async (t) => {
  const here = await mac(t, 'alice');
  for (const [what, change] of [['confidential', sql`data_level = 'confidential'`], ['secret', sql`data_level = 'secret'`],
    ['a confidential document', sql`kb_level = 'confidential'`], ['a secret document', sql`kb_level = 'secret'`],
    ['Drive', sql`drive_touched = true`]] as const) {
    // A new conversation each time: a task takes over what the turns before it in its conversation read.
    const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
    const asked = await cardFor(here, id, await known(namedCall()));
    await sql`update agent_tasks set kb_level = 'internal' where id = ${id}`.execute(admin);
    assert.equal((await listedCard(asked.id)).allow_tool_bridge_id, here.id, what + ': control');
    await sql`update agent_tasks set ${change} where id = ${id}`.execute(admin);
    assert.equal('allow_tool_bridge_id' in await listedCard(asked.id), false, what);
  }
});

void test('the list names no Mac on a card of an Agent its reader may not see', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  const asked = await cardFor(here, id, await known(namedCall()));
  assert.equal((await listedCard(asked.id)).allow_tool_bridge_id, here.id, 'control');
  await sql`update approvals set agent_id = ${fixtures.carolsOwn.id} where id = ${asked.id}`.execute(admin);
  const shown = await listedCard(asked.id);
  assert.deepEqual([shown.hidden, 'allow_tool_bridge_id' in shown], [true, false]);
});

/** Says what the accepted server of this call is, as its Mac told the API; when it was accepted stays the same. */
const serverIs = (asks: Step, transport: string, target: string) => sql`update mcp_servers
  set transport = ${transport}, target_norm = ${target} where tenant_id = ${tenantId} and user_id = ${people.alice.id}
    and server_key = ${asks.mcp?.server_key ?? ''}`.execute(admin);
const remote = ['http', 'https://mcp.example.test:443/mcp'] as const;

void test('each thing that keeps a tool from being allowed takes the Mac off its card', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  // Answered first: while a card waits, its task asks for nothing more.
  const other = await cardFor(here, id, await known(namedCall()));
  await approve(here, other);
  const asks = await known(namedCall());
  const asked = await cardFor(here, id, asks);
  assert.ok(asks.mcp);
  const { server_key, accepted_id } = asks.mcp;
  // Asked with the admin connection, which reads every row: no condition here rests on what the API role may read.
  // Who asks is checked twice, by the query and by br_task_conversation.
  const names = (who: Who = 'alice') => {
    const session = { tenantId, userId: people[who].id };
    return withSession(admin, session, async (tx) => (await mcpToolBridges(tx, session)).get(asked.id));
  };
  assert.equal(await names(), here.id, 'control');
  assert.equal(await names('bob'), undefined, 'somebody else');
  const cardIs = (change: ReturnType<typeof sql>) => sql`update approvals set ${change} where id = ${asked.id}`.execute(admin);
  const macIs = (change: ReturnType<typeof sql>) => sql`update bridges set ${change} where id = ${here.id}`.execute(admin);
  const taskIs = (local: boolean) => sql`update agent_tasks set claimed_local = ${local} where id = ${id}`.execute(admin);
  const on = (table: string, enabled: boolean) => sql`update ${sql.table(table)} set enabled = ${enabled} where tenant_id = ${tenantId}
    and user_id = ${people.alice.id} and server_key = ${server_key}`.execute(admin);
  for (const [what, wrong, right] of [
    ['kept', () => cardIs(sql`status = 'kept'`), () => cardIs(sql`status = 'pending'`)],
    ['no accepted id', () => cardIs(sql`mcp_accepted_id = null`), () => cardIs(sql`mcp_accepted_id = ${accepted_id}`)],
    ['sent again', () => cardIs(sql`resubmitted_from = ${other.id}`), () => cardIs(sql`resubmitted_from = null`)],
    ['past its time', () => cardIs(sql`expires_at = clock_timestamp() - interval '1 minute'`),
      () => cardIs(sql`expires_at = clock_timestamp() + interval '1 hour'`)],
    ['made before the tool was accepted', () => cardIs(sql`created_at = created_at - interval '24 hours'`),
      () => cardIs(sql`created_at = created_at + interval '24 hours'`)],
    ['the tool is off', () => on('mcp_tools_accepted', false), () => on('mcp_tools_accepted', true)],
    ['the server is off', () => on('mcp_servers', false), () => on('mcp_servers', true)],
    ['the task is in no conversation of theirs on a Mac', () => taskIs(false), () => taskIs(true)],
    ['no Mac asked', () => cardIs(sql`requested_by_bridge = null`), () => cardIs(sql`requested_by_bridge = ${here.id}`)],
    ['the Mac of somebody else', () => macIs(sql`owner_id = ${people.bob.id}`), () => macIs(sql`owner_id = ${people.alice.id}`)],
    ['the Mac has another key', () => macIs(sql`desktop_key_mismatch = true`), () => macIs(sql`desktop_key_mismatch = false`)],
  ] as const) {
    await wrong();
    assert.equal(await names(), undefined, what);
    await right();
    assert.equal(await names(), here.id, what + ', put back');
  }
  const asAlice = { tenantId, userId: people.alice.id };
  assert.deepEqual(await whileRevoked(admin, here, async (tx) => (await mcpToolBridges(tx, asAlice)).get(asked.id)), [undefined],
    'the Mac is gone');
  assert.equal(await names(), here.id, 'the Mac is gone, put back');
  await macIs(sql`desktop_key = null`);
  assert.equal(await names(), undefined, 'the Mac has no key');
});

void test('a tool may be allowed for the conversation on a remote https server only', async (t) => {
  const { rows } = await sql<{ transport: string; target: string; remote: boolean | null }>`select transport, target,
    br_mcp_remote(transport, target) as remote from (values
      ('http', 'https://mcp.example.test:443/mcp'), ('http', 'https://example.test:8443/'), ('http', 'https://a-1.b_2.example.xn--p1ai:443/'),
      ('http', 'https://mylocal:443/'), ('http', 'https://example.test/'),
      ('http', 'https://user@example.test:443/'), ('http', 'https://example.test./'), ('http', 'https://example.test.:443/'),
      ('http', 'https://localhost.:443/'), ('http', 'https://nas.local.:443/'), ('http', 'https://EXAMPLE.test:443/'),
      ('http', 'https://2130706433:443/'), ('http', 'https://0x7f.0.0.1:443/'), ('http', 'https://127.1:443/'),
      ('http', 'https://[::ffff:7f00:1]:443/'), ('http', 'https://[fe80::1]:443/'), ('http', ' https://example.test:443/'),
      ('http', 'http://localhost:80/https://example.test:443/'), ('http', E'http://localhost:80/\nhttps://example.test:443/'),
      ('HTTP', 'https://example.test:443/'), ('other', 'https://example.test:443/'),
      ('http', null), (null, 'https://example.test:443/')) as given(transport, target)`.execute(db);
  assert.deepEqual(rows.map((row) => row.remote === true), rows.map((_, n) => n < 3), JSON.stringify(rows));

  const here = await mac(t, 'alice');
  const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  for (const [transport, target] of [['stdio', '["npx","docs"]'], ['stdio', 'https://mcp.example.test:443/mcp'],
    ['http', 'http://127.0.0.1:3000/mcp'], ['http', 'http://localhost:3000/mcp'], ['http', 'http://mcp.example.test:80/mcp'],
    ['http', 'https://localhost:443/mcp'], ['http', 'https://docs.localhost:443/mcp'], ['http', 'https://[::1]:443/mcp'],
    ['http', 'https://127.0.0.1:443/mcp'], ['http', 'https://192.168.1.20:443/mcp'], ['http', 'https://203.0.113.7:443/mcp'],
    ['http', 'https://nas.local:443/mcp'], ['http', 'https://intranet:443/mcp'], ['sse', 'https://mcp.example.test:443/mcp']] as const) {
    const what = transport + ' ' + target;
    const asks = await known(namedCall());
    await serverIs(asks, transport, target);
    const asked = await cardFor(here, id, asks);
    assert.equal('allow_tool_bridge_id' in await listedCard(asked.id), false, what);
    await expectError(allowTool(here, asked), 400);
    // Nothing was decided: the card still waits, and one call may be allowed as before.
    assert.equal(await pending(asked.id), 'pending', what);
    assert.equal(await grantRow(asked.id), undefined, what);
    await approve(here, asked);
    assert.equal(await grantRow(asked.id), undefined, what + ', for one call');
    // Answered too, so the next round may ask.
    await approve(here, await cardFor(here, id, again(asks)));
  }
  const asks = await known(namedCall());
  await serverIs(asks, ...remote);
  const asked = await cardFor(here, id, asks);
  assert.equal((await listedCard(asked.id)).allow_tool_bridge_id, here.id, 'control');
  await approve(here, asked, pickTool);
  assert.ok(await grantRow(asked.id), 'control');
});

void test('a grant for a server that is not remote lets no call through', async (t) => {
  const here = await mac(t, 'alice');
  const { id, grant } = await toolAllowed(t, here);
  for (const [transport, target] of [['stdio', '["npx","docs"]'], ['http', 'http://127.0.0.1:3000/mcp'],
    ['sse', 'https://mcp.example.test:443/mcp']] as const) {
    const asks = await known(namedCall());
    assert.ok(asks.mcp);
    const { server_key, tool, schema_hash, accepted_id = null } = asks.mcp;
    await serverIs(asks, transport, target);
    const old = await beside(grant, await anotherCard(t, here), { bundle_id: null, app_name: null, server_key, tool, schema_hash, accepted_id });
    assert.equal(await grantFor(id, asks), null, transport + ' ' + target);
    await approve(here, await cardFor(here, id, again(asks)));
    await serverIs(asks, ...remote);
    assert.equal(await grantFor(id, asks), old, transport + ': control');
  }
});

void test('what somebody else\'s server is counts for nobody but them', async (t) => {
  const here = await mac(t, 'alice');
  // Bob has a remote server under the same key, accepted before anything below; Alice's own row then says hers is not.
  const asks = await known(await known(namedCall(), 'bob'));
  const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  const first = await cardFor(here, id, asks);
  await approve(here, first, pickTool);
  const grant = (await grantRow(first.id))?.id;
  assert.ok(grant);
  assert.equal(await grantFor(id, asks), grant, 'control');
  await serverIs(asks, 'http', 'http://localhost:3000/mcp');
  assert.equal(await grantFor(id, asks), null);
  const asked = await cardFor(here, id, again(asks));
  const session = { tenantId, userId: people.alice.id };
  const names = () => withSession(admin, session, async (tx) => (await mcpToolBridges(tx, session)).get(asked.id));
  assert.equal(await names(), undefined);
  await expectError(allowTool(here, asked), 400);
  assert.equal(await pending(asked.id), 'pending');
  await serverIs(asks, ...remote);
  assert.equal(await names(), here.id, 'control');
  assert.equal(await grantFor(id, asks), grant, 'control, put back');
});

/** An MCP card answered 「都允許」 in the database only, so br_make_mcp_grant can be asked directly as the API role. */
async function answeredCard(t: TestContext, on: Mac) {
  const { id } = await work(t, on);
  // Bob accepted the same tool too, before the card: then only whose card it is tells his card from hers.
  const asks = await known(await known(namedCall()), 'bob');
  const asked = await cardFor(on, id, asks);
  await sql`update approvals set status = 'approved', decided_by = ${people.alice.id}, decided_at = now(), scope = ${pickTool},
    desktop_proof = ${'A'.repeat(86)} where id = ${asked.id}`.execute(admin);
  // Rolled back each time: the control below can then make the same grant.
  const undo = new Error('undo');
  const makes = async (who: Who = 'alice') => {
    let rows = -1;
    await assert.rejects(withSession(db, { tenantId, userId: people[who].id }, async (tx) => {
      rows = (await sql`select * from br_make_mcp_grant(${asked.id})`.execute(tx)).rows.length;
      throw undo;
    }), undo);
    return rows;
  };
  return { id, card: asked.id, makes };
}

void test('the database makes a grant only from the person\'s own approved card, for their own paired Mac', async (t) => {
  const here = await mac(t, 'alice');
  const { card: asked, makes } = await answeredCard(t, here);
  assert.equal(await makes(), 1, 'control');
  assert.equal(await makes('bob'), 0, 'somebody else\'s session');
  for (const [what, table, key, wrong, right] of [
    ['somebody else\'s card', 'approvals', asked, sql`origin_user_id = ${people.bob.id}`, sql`origin_user_id = ${people.alice.id}`],
    ['answered by somebody else', 'approvals', asked, sql`decided_by = ${people.bob.id}`, sql`decided_by = ${people.alice.id}`],
    ['stopped', 'approvals', asked, sql`status = 'stopped'`, sql`status = 'approved'`],
    ['for one call', 'approvals', asked, sql`scope = 'once'`, sql`scope = ${pickTool}`],
    ['the Mac of somebody else', 'bridges', here.id, sql`owner_id = ${people.bob.id}`, sql`owner_id = ${people.alice.id}`],
    ['the Mac has another key', 'bridges', here.id, sql`desktop_key_mismatch = true`, sql`desktop_key_mismatch = false`],
  ] as const) {
    const set = (change: ReturnType<typeof sql>) => sql`update ${sql.table(table)} set ${change} where id = ${key}`.execute(admin);
    await set(wrong);
    assert.equal(await makes(), 0, what);
    await set(right);
    assert.equal(await makes(), 1, what + ', put back');
  }
  assert.deepEqual(await whileRevoked(db, here, async (tx) =>
    (await sql`select * from br_make_mcp_grant(${asked})`.execute(tx)).rows.length), [0], 'the Mac is gone');
  assert.equal(await makes(), 1, 'the Mac is gone, put back');
  await sql`update bridges set desktop_key = null where id = ${here.id}`.execute(admin);
  assert.equal(await makes(), 0, 'the Mac has no key');
});

void test('one MCP card makes one grant, also after that grant is taken back', async (t) => {
  const here = await mac(t, 'alice');
  const { card: asked } = await answeredCard(t, here);
  const make = () => withSession(db, { tenantId, userId: people.alice.id }, (tx) =>
    sql<{ grant_id: string }>`select * from br_make_mcp_grant(${asked})`.execute(tx));
  const made = (await make()).rows[0];
  assert.ok(made, 'control');
  await refusedBy(make(), '23505', 'while the first is open');
  assert.equal((await withSession(db, { tenantId, userId: people.alice.id }, (tx) =>
    sql`select * from br_end_computer_use_grants('taken_back', ${made.grant_id}, null, false)`.execute(tx))).rows.length, 1);
  await refusedBy(make(), '23505', 'after it is taken back');
  const left = (await sql<{ id: string; end_reason: string | null }>`select id, end_reason from computer_use_grants
    where approval_id = ${asked}`.execute(admin)).rows;
  assert.deepEqual(left, [{ id: made.grant_id, end_reason: 'taken_back' }]);
});

void test('the database keeps what an MCP card is for whole, and 「都允許」 off a card without a proof', async (t) => {
  const here = await mac(t, 'alice');
  const { card: asked } = await answeredCard(t, here);
  const set = (change: ReturnType<typeof sql>, id = asked) => sql`update approvals set ${change} where id = ${id}`.execute(admin);
  const none = sql`mcp_server_key = null, mcp_tool = null, mcp_schema_hash = null, mcp_args_sha256 = null, mcp_accepted_id = null`;
  for (const [what, change] of [['no identity', sql`scope = 'once', ${none}`], ['no tool', sql`mcp_tool = null`],
    ['no schema', sql`mcp_schema_hash = null`], ['no arguments', sql`mcp_args_sha256 = null`],
    ['no proof', sql`desktop_proof = null`], ['no Mac', sql`requested_by_bridge = null`], ['no accepted id', sql`mcp_accepted_id = null`],
    ['another scope', sql`scope = 'always'`]] as const) {
    await refusedBy(set(change), '23514', what);
  }
  // An ordinary card may name no call at all, and has no tool to allow.
  await set(sql`action = 'mail.send', scope = 'once', ${none}`);
  await refusedBy(set(sql`scope = ${pickTool}`), '23514', 'an ordinary card');
  await refusedBy(set(sql`mcp_tool = 'search_docs'`), '23514', 'an ordinary card with a part of a call');
  // The API role may answer a card, not say what it is for.
  for (const column of ['mcp_server_key', 'mcp_tool', 'mcp_schema_hash', 'mcp_args_sha256', 'mcp_accepted_id']) {
    await refusedBy(withSession(db, { tenantId, userId: people.alice.id }, (tx) =>
      sql`update approvals set ${sql.ref(column)} = null where id = ${asked}`.execute(tx)), '42501', column);
  }
});

// ---- A grant for the conversation only with one's own 幕僚 or personal Agent ------------------------------------------

/** Makes Alice's own `agentId` a team Agent (`team` true) or her personal one again, keeping its id. */
const teamOrNot = (agentId: string, team: boolean) => sql`update agents set kind = ${team ? 'team' : 'personal'},
    home_channel_id = ${team ? fixtures.team.home_channel_id : null}, position_tier = null, channel_scope_id = null
  where tenant_id = ${tenantId} and id = ${agentId}`.execute(admin);
/** Makes the grant of an approved card the way the API does, as Alice, straight in the database. */
const makeAsAlice = (approvalId: string, call: Step) => withSession(db, { tenantId, userId: people.alice.id }, async (tx) =>
  (await (call.mcp ? sql<{ grant_id: string }>`select * from br_make_mcp_grant(${approvalId})`
    : sql<{ grant_id: string }>`select * from br_make_computer_use_grant(${approvalId})`).execute(tx)).rows.at(0));
const usedAsAlice = (taskId: string, call: Step) => withSession(db, { tenantId, userId: people.alice.id }, async (tx) => {
  if (call.mcp) return mcpGrantFor(tx, taskId, call.mcp);
  return (await sql<{ id: string | null }>`select br_use_computer_use_grant(${taskId}, ${notes.bundle_id}) as id`.execute(tx))
    .rows[0]?.id ?? null;
});
const notOwnRefusal = (error: { code?: string; message?: string }) => error.code === '42501' && error.message === notOwnAgentGrant;

void test('an App or a tool is not allowed for the conversation of a team Agent: 403, the card waits, once still works', async (t) => {
  const here = await mac(t, 'alice');
  for (const asks of [step(), await known(namedCall())]) {
    const pick = asks.computer_use ? 'conversation_app' : pickTool;
    const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
    const asked = await cardFor(here, id, asks);
    await sql`update approvals set agent_id = ${fixtures.team.id} where id = ${asked.id}`.execute(admin);
    const forConversation = here.prove({ ...asked, answer: 'approve', scope: pick });
    const refused = await decide(asked.id, { scope: pick, desktop_proof: forConversation });
    assert.equal(refused.status, 403, pick + ': ' + JSON.stringify(refused.json));
    assert.equal(JSON.stringify(refused.json).includes(fixtures.team.id), false, 'it names no Agent');
    assert.equal(await pending(asked.id), 'pending', pick + ': the whole decision is undone');
    assert.equal(await grantRow(asked.id), undefined, pick + ': no grant');
    // The proof says "for the conversation"; it does not allow the card once.
    await expectError(decide(asked.id, { scope: 'once', desktop_proof: forConversation }), 400);
    await approve(here, asked, 'once');
    assert.equal(await pending(asked.id), 'approved', pick + ': once');
    assert.equal(await grantRow(asked.id), undefined, pick + ': still no grant');
  }
});

void test('one\'s own 幕僚 at work may have the App allowed for the conversation', async (t) => {
  const here = await mac(t, 'alice');
  const staff = (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId} and owner_id = ${people.alice.id}
    and kind = 'staff'`.execute(admin)).rows.at(0)?.id;
  assert.ok(staff, 'Alice has a 幕僚');
  const { id } = await work(t, here, fixtures.alicesOwn.id, { conversation: 'new' });
  const asked = await cardFor(here, id);
  await sql`update approvals set agent_id = ${staff} where id = ${asked.id}`.execute(admin);
  await approve(here, asked, 'conversation_app');
  const made = (await sql<{ agent_id: string; dm_agent_id: string }>`select agent_id, dm_agent_id from computer_use_grants
    where approval_id = ${asked.id}`.execute(admin)).rows;
  assert.deepEqual(made, [{ agent_id: staff, dm_agent_id: fixtures.alicesOwn.id }]);
});

void test('the database makes no conversation grant for another person\'s Agent, nor in a DM with a team Agent', async (t) => {
  const here = await mac(t, 'alice');
  const mine = await agent('alice', 'personal');
  for (const tool of [false, true]) for (const change of ['another person\'s Agent at work', 'a team Agent\'s DM'] as const) {
    const asks = tool ? await known(namedCall()) : step();
    const what = (tool ? 'tool, ' : 'App, ') + change;
    const { id } = await work(t, here, mine.id, { conversation: 'new' });
    const asked = await cardFor(here, id, asks);
    await approve(here, asked, tool ? pickTool : 'conversation_app');
    assert.ok(await grantRow(asked.id), what + ': control, the same card made one through the API');
    if (change === 'a team Agent\'s DM') {
      // Its DM moved to the team Agent: the request's messages and the task's entry, so the conversation is the team Agent's.
      await sql`update handoffs set body = jsonb_set(body, '{entry,agent_id}', to_jsonb(${fixtures.team.id}::text))
        where id = (select handoff_id from agent_tasks where id = ${id})`.execute(admin);
      await sql`update staff_messages set agent_id = ${fixtures.team.id} where owner_id = ${people.alice.id} and agent_id = ${mine.id}
        and request_id = (select request_id from agent_tasks where id = ${id})`.execute(admin);
    } else {
      await sql`update approvals set agent_id = ${fixtures.carolsOwn.id} where id = ${asked.id}`.execute(admin);
    }
    await assert.rejects(makeAsAlice(asked.id, asks), notOwnRefusal, what);
  }
});

void test('a grant stops counting while its Agent is a team Agent or another person\'s, and counts again after', async (t) => {
  const here = await mac(t, 'alice');
  const mine = await agent('alice', 'personal');
  const worker = await agent('alice', 'personal');
  t.after(async () => {
    await teamOrNot(mine.id, false);
    await teamOrNot(worker.id, false);
    await sql`update agents set owner_id = ${people.alice.id} where id = ${mine.id}`.execute(admin);
  });
  for (const asks of [step(), await known(namedCall())]) {
    const what = asks.computer_use ? 'App' : 'tool';
    const { id } = await work(t, here, mine.id, { conversation: 'new' });
    const asked = await cardFor(here, id, asks);
    await approve(here, asked, asks.computer_use ? 'conversation_app' : pickTool);
    const grant = (await grantRow(asked.id))?.id;
    assert.ok(grant);
    assert.equal(await usedAsAlice(id, asks), grant, what + ': control');
    // The grant's Agent becomes a team Agent.
    await teamOrNot(mine.id, true);
    assert.equal(await usedAsAlice(id, asks), null, what + ': a team Agent');
    await teamOrNot(mine.id, false);
    assert.equal(await usedAsAlice(id, asks), grant, what + ': the kind was why, the grant was not ended');
    await sql`update agents set owner_id = ${people.carol.id} where id = ${mine.id}`.execute(admin);
    assert.equal(await usedAsAlice(id, asks), null, what + ': another person\'s');
    await sql`update agents set owner_id = ${people.alice.id} where id = ${mine.id}`.execute(admin);
    // Another of her Agents at work, hers still in the DM: each of the two counts on its own.
    await sql`update computer_use_grants set agent_id = ${worker.id} where id = ${grant}`.execute(admin);
    await sql`update agent_tasks set agent_id = ${worker.id} where id = ${id}`.execute(admin);
    assert.equal(await usedAsAlice(id, asks), grant, what + ': control, two of her own Agents');
    for (const [half, which] of [['the one at work', worker.id], ['the one of the DM', mine.id]] as const) {
      await teamOrNot(which, true);
      assert.equal(await usedAsAlice(id, asks), null, what + ': only ' + half + ' is a team Agent');
      await teamOrNot(which, false);
      assert.equal(await usedAsAlice(id, asks), grant, what + ': ' + half + ' is hers again');
    }
    assert.equal(await endReason(grant), null, what + ': never ended');
  }
});

/** A stand-in transaction whose every query fails with `error`. */
const failing = (error: Error) => new Kysely({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new (class extends DummyDriver {
    override acquireConnection(): Promise<DatabaseConnection> {
      return Promise.resolve({ executeQuery: () => Promise.reject(error), streamQuery: () => { throw new Error('not used'); } });
    }
  })(),
  createIntrospector: (inner) => new PostgresIntrospector(inner),
  createQueryCompiler: () => new PostgresQueryCompiler(),
} }) as unknown as DbTransaction;

void test('only that refusal becomes 403; another 42501, or that text with another code, stays as it was', async () => {
  const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
  for (const make of [makeGrant, makeMcpGrant]) {
    await assert.rejects(make(failing(coded(notOwnAgentGrant, '42501')), 'apr_fake'),
      (error) => error instanceof ApiError && error.code === 'FORBIDDEN' && !error.message.includes('agent'));
    for (const other of [coded('permission denied for function br_make_computer_use_grant', '42501'), coded(notOwnAgentGrant, '23514')]) {
      await assert.rejects(make(failing(other), 'apr_fake'),
        (error: { code?: string; message?: string }) => !(error instanceof ApiError) && error.code === other.code);
    }
  }
});

void test('an MCP card keeps a value as the Agent wrote it: tokens, an address, a line break and two spaces', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const written = '先看 [[kb:kbd_a#一|週報]]，再看 [[drive:1AbC|預算]]，交給 @[小明](usr_bob)\n網址 https://example.test/a  b';
  const asked = await cardFor(here, id, await known(mcpCall({ args_json: JSON.stringify({ page_id: 'page-1', note: written }) })));
  const card = (await sql<{ detail: string }>`select detail from approvals where id = ${asked.id}`.execute(admin)).rows[0]?.detail ?? '';
  // The last argument, so the card ends with it: a word added after it would show too.
  const [first, second] = written.split('\n');
  assert.ok(card.endsWith('\n・note：\n　│ ' + first + '\n　│ ' + second), card);
});
