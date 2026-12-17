import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { agentApiPaths, approvalRecord, computerUseGrantList } from '@brain-ripple/contracts/a2a';
import type { Approval } from '@brain-ripple/contracts/a2a';
import { bridgePairResult, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, levelRaiseList } from '@brain-ripple/contracts/dm';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { computerUseElsewhereText, desktopOnlyApproveText, desktopProofMessage } from '@brain-ripple/contracts/desktop';
import type { DesktopProofFields } from '@brain-ripple/contracts/desktop';
import { mcpServerKey } from '@brain-ripple/contracts/mcp-identity';
import { tierChangeList } from '@brain-ripple/contracts/members';
import { mcpGrantFor } from '../src/computer-use.ts';
import { mcpCallLevel } from '../src/mcp-accepted.ts';
import { riskIndex } from '../src/mcp-risk-table.ts';
import { withSession } from '../src/db.ts';
import { readTaskRow, toTask } from '../src/orchestration.ts';
import {
  admin, agent, api, audited, bridgeCall, call, card, claim, complete, completeOk, db, events, expectError, fixtures, people, personal,
  scope, send, task, tenantId, unique,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { acceptMcpTool } from './mcp-accepted-world.ts';

type Step = Extract<BridgeEvent, { type: 'action_request' }>;
const notes = { bundle_id: 'com.example.notes', name: '備忘錄' };
const secretText = 'typed-text-' + randomUUID();
const step = (extra: Partial<Step> = {}, app = notes): Step => ({
  type: 'action_request', level: 'A1', action: 'anything', detail: 'computer_type target=標題',
  computer_use: { app, act: 'type', target: '標題', text_preview: secretText }, ...extra,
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

/** A local task of Alice's running on `on`, in her DM with `agentId`. */
async function work(t: TestContext, on: Mac, agentId = fixtures.alicesOwn.id, extra: object = {}) {
  const sent = await send('alice', agentId, unique('操作 App'), extra);
  const claimed = await claim(on.token, sent.task.id);
  assert.equal(claimed.local, true);
  t.after(() => call('alice', '/tasks/' + sent.task.id + '/cancel', {}));
  return { id: sent.task.id, conversation: claimed.conversation_id };
}
const one = async (on: Mac, taskId: string, event: BridgeEvent) => {
  const [result] = await events(on.token, taskId, [event]);
  return result;
};
/** Asks for a step that needs a card and returns that card. */
async function cardFor(on: Mac, taskId: string, event = step()) {
  const result = await one(on, taskId, event);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.ok(result.approval_id && result.issued_at);
  return { id: result.approval_id, issued_at: result.issued_at };
}
const decide = (id: string, body: object) => call('alice', '/approvals/' + id, { decision: 'approve', ...body });
const approve = async (on: Mac, asked: { id: string; issued_at: string }, pick: 'once' | 'conversation_app' = 'once') => {
  const response = await decide(asked.id, { scope: pick,
    desktop_proof: on.prove({ kind: 'approval', id: asked.id, answer: 'approve', scope: pick, issued_at: asked.issued_at }) });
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
async function granted(t: TestContext, on: Mac) {
  const running = await work(t, on, fixtures.alicesOwn.id, { conversation: 'new' });
  const asked = await cardFor(on, running.id);
  await approve(on, asked, 'conversation_app');
  const row = await grantRow(asked.id);
  assert.ok(row);
  assert.equal(row.end_reason, null);
  assert.equal((await one(on, running.id, step())).outcome, 'allowed');
  return { ...running, grant: row.id, approval: asked.id };
}

// ---- Steps and their card ------------------------------------------------------------------------------------------

void test('a step opens an A3 card only its own Mac approves; the approval, scope and proof reach that Mac once', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const asked = await cardFor(here, id);
  const shown = (await call('alice', '/approvals?status=pending')).json as { items: Approval[] };
  const view = shown.items.find((item) => item.id === asked.id);
  assert.deepEqual([view?.kind, view?.bridge_id, view?.computer_use, view?.action, view?.created_at],
    ['computer_use', here.id, step().computer_use, 'computer_use.type', asked.issued_at]);

  const other = await mac(t, 'alice');
  const fields = { kind: 'approval', id: asked.id, answer: 'approve', issued_at: asked.issued_at } as const;
  await expectError(decide(asked.id, {}), 400, computerUseElsewhereText);
  await expectError(decide(asked.id, { desktop_proof: other.prove(fields) }), 400, computerUseElsewhereText);
  await expectError(decide(asked.id, { desktop_proof: here.prove({ ...fields, scope: 'conversation_app' }) }), 400, computerUseElsewhereText);
  await expectError(decide(asked.id, { scope: 'conversation_app', desktop_proof: here.prove(fields) }), 400, computerUseElsewhereText);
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
  const { id } = await work(t, here);
  await here.beat([id], {});
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'denied', 'switch off');
  await here.beat([id], { computer_use_enabled: true, desktop_key_mismatch: true });
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'denied', 'another key');
  await here.beat([id]);
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'allowed');
  await sql`update agent_tasks set claimed_local = false where id = ${id}`.execute(admin);
  assert.equal((await one(here, id, step({ allowed_by: 'app_setting' }))).outcome, 'denied', 'not a local task');

  const paired = await call('alice', '/bridges', { device_name: unique('no desktop app') });
  const bare = bridgePairResult.parse(paired.json);
  t.after(() => call('alice', '/bridges/' + bare.bridge.id, undefined, 'DELETE'));
  await here.retire();
  await bridgeCall(bare.token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true });
  const second = await send('alice', fixtures.alicesOwn.id, unique('無桌面 App'));
  t.after(() => call('alice', '/tasks/' + second.task.id + '/cancel', {}));
  for (;;) {
    const next = await bridgeCall(bare.token, '/claim', {});
    const taskId = (next.json as { task: { task_id: string } | null }).task?.task_id;
    if (taskId === second.task.id) break;
    if (taskId) await call('alice', '/tasks/' + taskId + '/cancel', {});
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
        desktop_proof: here.prove({ kind: 'approval', id: asked.id, answer: 'approve', scope: 'conversation_app', issued_at: asked.issued_at }) }), 400);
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
  await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind)
    values (${message}, ${tenantId}, ${channel}, 1, '空', '另一個 Agent 的請求（假資料）', ${people.alice.id}, 'user')`.execute(admin);
  await sql`update agent_tasks set origin = 'a2a', a2a_asker_id = ${fixtures.alicesOwn.id}, a2a_message_id = ${message},
    a2a_data_ceiling = 'secret' where id = ${id}`.execute(admin);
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
  ['new_pairing', (_here: Mac, _id: string, t: TestContext) => mac(t, 'alice')],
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
  await expectError(decideRaise({ via: 'reaction' }), 400, desktopOnlyApproveText);
  await expectError(decideRaise({ desktop_proof: here.prove({ ...fields, user_id: people.bob.id }) }), 400, desktopOnlyApproveText);
  assert.equal((await task('alice', id)).action_ceiling, 'A1', 'a refused approve raises nothing');
  assert.equal((await decideRaise({ desktop_proof: other.prove(fields) })).status, 200);
  assert.equal((await task('alice', id)).action_ceiling, 'A2');
  // Rejecting raises nothing, so it needs no proof, also by a reaction.
  const second = (await work(t, here)).id;
  assert.deepEqual(await one(here, second, { type: 'level_raise_request', to_level: 'A2', reason: '要改檔' }), { index: 0, outcome: 'pending' });
  const rejected = levelRaiseList.parse((await call('alice', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === second);
  assert.ok(rejected);
  const reject = await call('alice', api(dmApiPaths.decideLevelRaise(rejected.id)), { decision: 'reject', via: 'reaction' });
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
  schema_hash: string | null }
const mcpTool = (tool = 'search_docs'): Target => ({ bundle_id: null, app_name: null,
  server_key: randomBytes(16).toString('hex'), tool, schema_hash: randomBytes(32).toString('hex') });
/** Another card of the same conversation (a new task, a step in Mail), for a row that needs an approval of its own. */
async function anotherCard(t: TestContext, on: Mac) {
  const next = await work(t, on);
  return (await cardFor(on, next.id, step({}, { bundle_id: 'com.example.mail', name: '郵件' }))).id;
}
/** A grant row beside `grant` with these target columns, for `approvalId`. */
const beside = async (grant: string, approvalId: string, target: Target) => {
  const id = 'cug_' + randomUUID();
  await sql`insert into computer_use_grants (id, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, bundle_id,
      app_name, server_key, tool, schema_hash, bridge_id, approval_id, created_at, expires_at)
    select ${id}, tenant_id, user_id, agent_id, dm_agent_id, conversation_start_id, ${target.bundle_id}::text,
      ${target.app_name}::text, ${target.server_key}::text, ${target.tool}::text, ${target.schema_hash}::text, bridge_id,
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
  const app = { bundle_id: 'com.example.app', app_name: 'App', server_key: null, tool: null, schema_hash: null };
  const tool = mcpTool();
  const wrong: [string, Target][] = [
    ['both', { ...tool, bundle_id: app.bundle_id, app_name: app.app_name }],
    ['neither', { ...app, bundle_id: null, app_name: null }],
    ['an App without its name', { ...app, app_name: null }],
    ['an App with a server', { ...app, server_key: tool.server_key }],
    ['an App with a tool', { ...app, tool: tool.tool }],
    ['a tool without its schema', { ...tool, schema_hash: null }],
    ['a tool without its server', { ...tool, server_key: null }],
    ['a tool with an App name', { ...tool, app_name: 'App' }],
  ];
  for (const [what, target] of wrong) {
    await refusedBy(beside(grant, await anotherCard(t, here), target), '23514', what);
  }
  for (const target of [{ ...tool, server_key: tool.server_key?.toUpperCase() ?? null }, { ...tool, tool: 'mcp__x__y' },
    { ...tool, schema_hash: tool.schema_hash?.slice(1) ?? null }]) {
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
async function mcpGranted(t: TestContext, on: Mac) {
  const running = await granted(t, on);
  const target = mcpTool();
  const tool = { server_key: target.server_key ?? '', tool: target.tool ?? '', schema_hash: target.schema_hash ?? '' };
  const mcp = await beside(running.grant, await anotherCard(t, on), target);
  const letsThrough = (asked: Partial<typeof tool> = {}, who: Who = 'alice', taskId = running.id) =>
    withSession(db, { tenantId, userId: people[who].id }, (tx) => mcpGrantFor(tx, taskId, { ...tool, ...asked }));
  assert.equal(await letsThrough(), mcp, 'the same tool in the same conversation goes through');
  await acceptMcpTool(admin, { tenantId, userId: people.alice.id }, tool);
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
    ['the same tool after its schema changed', { schema_hash: other.schema_hash ?? '' }]] as const) {
    assert.equal(await letsThrough(asked), null, what);
  }
});

void test('an MCP grant counts only for its person, Agent, conversation and Mac, within its time', async (t) => {
  const here = await mac(t, 'alice');
  const second = await mac(t, 'alice');
  const { mcp, letsThrough } = await mcpGranted(t, here);
  const grantSet = (column: string, value: string) =>
    sql`update computer_use_grants set ${sql.ref(column)} = ${value} where id = ${mcp}`.execute(admin);
  // One column of the grant at a time is someone or something else's; put back, it counts again.
  const past = new Date(Date.now() - 1000).toISOString();
  for (const [what, column, value] of [['another person', 'user_id', people.bob.id], ['another Agent', 'agent_id', 'agt_other'],
    ['a DM with another Agent', 'dm_agent_id', 'agt_other'], ['another conversation', 'conversation_start_id', 'dmm_other'],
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
  const { mcp, letsThrough } = await mcpGranted(t, here);
  const macSet = (change: ReturnType<typeof sql>) => sql`update bridges set ${change} where id = ${here.id}`.execute(admin);
  await macSet(sql`computer_use_enabled = false`);
  assert.equal(await letsThrough(), mcp, 'MCP is not Computer Use');
  for (const [what, wrong, right] of [['revoked', sql`revoked_at = now()`, sql`revoked_at = null`],
    ['another key', sql`desktop_key_mismatch = true`, sql`desktop_key_mismatch = false`],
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
  const asks = await known(mcpCall());
  for (const [what, change] of [['other arguments under the same text', { args_sha256: hex(32) }],
    ['exactly the same call', {}]] as const) {
    const { id } = await work(t, here);
    const asked = await cardFor(here, id, asks);
    await approve(here, asked);
    await sql`update approvals set requested_by_bridge = null where id = ${asked.id}`.execute(admin);
    const next = await one(here, id, { ...asks, mcp: { ...asks.mcp, ...change } as McpBlock });
    assert.equal(next.outcome, Object.keys(change).length > 0 ? 'pending' : 'allowed', what);
  }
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

void test('an MCP card says what the server read from the call, never what the Bridge wrote', async (t) => {
  const here = await mac(t, 'alice');
  const { id } = await work(t, here);
  const bridgeText = '只有 Bridge 寫的字 ' + hex(8);
  const asks = await known(mcpCall({}, { detail: bridgeText }));
  const asked = await cardFor(here, id, asks);
  const card = (await sql<{ detail: string }>`select detail from approvals where id = ${asked.id}`.execute(admin)).rows[0]?.detail ?? '';
  for (const [where, text] of [['the card', card], ['the chat', await said(asked.id)]] as const) {
    assert.ok(!text.includes(bridgeText), where + ': not the Bridge\'s text');
    for (const line of ['服務：Docs', '目標：page_id＝page-1', '工具：search_docs', 'query：假資料']) {
      assert.ok(text.includes(line), where + ': ' + line);
    }
  }
  // An approval is for these arguments of this tool: another text from the Bridge does not make it another call.
  await approve(here, asked);
  await sql`update approvals set requested_by_bridge = null where id = ${asked.id}`.execute(admin);
  assert.equal((await one(here, id, { ...asks, detail: '另一段 Bridge 寫的字' })).outcome, 'allowed');
  // At most 20 arguments are listed, each cut, and the card says how many were left out.
  const many = Object.fromEntries(Array.from({ length: 25 }, (_, n) => ['k' + String(n).padStart(2, '0'), 'v'.repeat(120)]));
  const wide = await cardFor(here, id, await known(mcpCall({ args_json: JSON.stringify({ page_id: 'page-1', ...many }) })));
  const listed = (await sql<{ detail: string }>`select detail from approvals where id = ${wide.id}`.execute(admin)).rows[0]?.detail ?? '';
  assert.ok(listed.includes('k18：') && !listed.includes('k19：'), 'the first 20 arguments, page_id first');
  assert.ok(listed.includes('另有 6 個參數沒有列出'));
});
