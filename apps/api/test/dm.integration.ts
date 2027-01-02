import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import { verifyAudit } from '@brain-ripple/audit';
import type { audit } from '@brain-ripple/audit';
import { staffRequestResult } from '@brain-ripple/contracts/a2a';
import { channelRecord, chatApiError, messageRecord, messageRemovalRecord } from '@brain-ripple/contracts/chat';
import {
  attachmentMaxBytes, attachmentRecord, attachmentRetention, dmApiPaths, dmLimits, dmRefusalMessages, levelRaiseList, levelRaiseRecord, raiseNeedsButton, taskStreamPage,
} from '@brain-ripple/contracts/dm';
import { skillApiPaths, skillRecord } from '@brain-ripple/contracts/skills';
import {
  agentConversationList, agentConversationPreviewMax, agentConversationRecord, agentConversationUnreadMax, sidebarApiPaths,
  type AgentConversation,
} from '@brain-ripple/contracts/sidebar';
import { createApp } from '../src/app.ts';
import { AttachmentRetention, attachmentRetentionDays, purgeMemberAttachments } from '../src/attachment-retention.ts';
import { conversationPreview } from '../src/agent-conversations.ts';
import { hiddenAgentMention } from '../src/agents.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { dmHistoryChars, dmHistoryTurns, dmSkillRefusal } from '../src/dm.ts';
import { withSession, withSystemTenant } from '../src/db.ts';
import { localKey } from '../src/local-scope.ts';
import { readTaskRow } from '../src/orchestration.ts';
import { slidingWindowLimiter } from '../src/rate-limit.ts';
import {
  db, admin, tenantId, run, people, type Who, access, agent, audited, recordingAudit, relaxed, resolveSession, orchestrator,
  base, api, call, bridgeCall, expectError, unique, sleep, waitUntil, send, task, settle, rawBridge, claim, events,
  heartbeat, completeOk, complete, mockBridge, connect, upload, auditFor, fixtures, serverSecret, sync,
} from './dm-world.ts';
import { settled } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

const mention = (target: { name: string; id: string }) => '@[' + target.name + '](' + target.id + ')';

void test('the Agent DM thread shows an Agent the asker cannot use as @Agent, like the 幕僚 list', async () => {
  const tag = 'MASK-' + run;
  // Carol's own Agent says it handed over to Alice's personal Agent, which Carol cannot use.
  const body = (target: { name: string; id: string }) => '交接給 ' + mention(target) + '，' + mention(fixtures.carolsOwn) + ' 繼續 ' + tag;
  await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, agent_id)
    values (${'stm_' + tag}, ${tenantId}, ${people.carol.id}, 'staff', ${body(fixtures.alicesOwn)}, ${fixtures.carolsOwn.id})`.execute(admin);
  const page = (await call('carol', api(dmApiPaths.messages(fixtures.carolsOwn.id)) + '?limit=50')).json as { items: { body: string }[] };
  const shown = page.items.find((item) => item.body.includes(tag));
  assert.ok(shown, JSON.stringify(page));
  assert.equal(shown.body, '交接給 ' + hiddenAgentMention + '，' + mention(fixtures.carolsOwn) + ' 繼續 ' + tag);
  assert.ok(!JSON.stringify(page).includes(fixtures.alicesOwn.id) && !JSON.stringify(page).includes(fixtures.alicesOwn.name));
});

// ---- 自動判斷等級 ----------------------------------------------------------------------------

void test('typing and sending makes a task; outer and guest default limits come from the server', async () => {
  const { team } = fixtures;
  const limits = async (who: Who) => {
    const { status, json } = await call(who, api(dmApiPaths.limits(team.id)));
    assert.equal(status, 200, JSON.stringify(json));
    return dmLimits.parse(json);
  };
  // Outer with an assign exception: A1, internal, may ask for A2.
  assert.deepEqual(await limits('carol'), {
    mode: 'assign', my_use: 'assign', action_level: 'A1', max_data_level: 'internal', data_level: 'internal', can_raise: true,
  });
  // Outer without a grant on an inner agent: ask only (A0), no raise.
  assert.deepEqual(await limits('erin'), {
    mode: 'ask', my_use: 'ask', action_level: 'A0', max_data_level: 'internal', data_level: 'internal', can_raise: false,
  });
  // Guest with an ask exception: ask only, and only what a guest may read (public; authz read_public).
  assert.deepEqual(await limits('gina'), {
    mode: 'ask', my_use: 'ask', action_level: 'A0', max_data_level: 'public', data_level: 'public', can_raise: false,
  });
  const guestTask = await send('gina', team.id, '活動在哪裡？');
  assert.deepEqual([guestTask.task.action_ceiling, guestTask.task.handoff.data_level], ['A0', 'public']);

  const typed = await send('carol', team.id, '幫我整理第三季活動');
  assert.equal(typed.task.action_ceiling, 'A1');
  assert.equal(typed.task.handoff.data_level, 'internal');
  assert.equal(typed.message.agent_id, team.id);
  const rowOf = async () => (await conversationsOf('erin')).find((entry) => entry.agent_id === team.id);
  const unreadBefore = (await rowOf())?.unread;
  const asked = await send('erin', team.id, '第三季有幾場活動？');
  assert.equal(asked.task.action_ceiling, 'A0');
  const row = await rowOf();
  assert.deepEqual([row?.last_message?.id, row?.last_message?.preview, row?.unread],
    [asked.message.id, '第三季有幾場活動？', unreadBefore]);
  // 「進階」 only lowers: above the automatic level is refused before any task exists.
  await expectError(call('carol', api(dmApiPaths.messages(team.id)), { body: 'x', advanced: { action_level: 'A2' } }), 400,
    dmRefusalMessages.override_raises);
  // Someone without access never sees the agent (another person's personal agent).
  await expectError(call('carol', api(dmApiPaths.messages(fixtures.alicesOwn.id)), { body: 'x' }), 404);
  await expectError(call('carol', api(dmApiPaths.limits(fixtures.alicesOwn.id))), 404);
  for (const [who, id] of [['carol', typed.task.id], ['erin', asked.task.id], ['gina', guestTask.task.id]] as const) {
    assert.equal((await call(who, '/tasks/' + id + '/cancel', {})).status, 200);
  }
});

// ---- 執行中放寬 ---------------------------------------------------------------------------

void test('level raise: above A2 is refused; only the asker decides, with the card buttons only (a reaction decides nothing); others get 404 and nothing is audited', async () => {
  const { team } = fixtures;
  const bridge = await rawBridge('carol');
  const sent = await send('carol', team.id, '[放寬] 幫我改檔案');
  const claimed = await claim(bridge.token, sent.task.id);
  assert.equal(claimed.action_level, 'A1');
  assert.equal(claimed.stream, true);

  // Above A2, or not above the current limit: denied, no card.
  assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'level_raise_request', to_level: 'A3', reason: '寄信' }]),
    [{ index: 0, outcome: 'denied' }]);
  assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'level_raise_request', to_level: 'A1', reason: '同級' }]),
    [{ index: 0, outcome: 'denied' }]);
  // An A2 action before the raise is denied.
  assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'action_request', level: 'A2', action: 'file.write', detail: 'a.md' }]),
    [{ index: 0, outcome: 'denied' }]);

  const asker = connect('carol');
  const owner = connect('alice');
  await Promise.all([asker.ready, owner.ready]);
  assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改檔案' }]),
    [{ index: 0, outcome: 'pending' }]);
  const pending = levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === sent.task.id);
  assert.ok(pending, 'the asker sees the card');
  assert.equal(pending.to_level, 'A2');
  await waitUntil(() => asker.frames.find((frame) => frame.type === 'task.level_raise_requested' && frame.task_id === sent.task.id),
    5000, 'card pushed to the asker');
  // The agent owner and everyone else: no card, no decision.
  assert.ok(!levelRaiseList.parse((await call('alice', api(dmApiPaths.levelRaises))).json).items.some((item) => item.id === pending.id));
  const before = auditFor(pending.id).length;
  for (const [who, body] of [['alice', { decision: 'approve', via: 'reaction' }], ['frank', { decision: 'approve' }],
    ['erin', { decision: 'reject', via: 'reaction' }]] as const) {
    await expectError(call(who, api(dmApiPaths.decideLevelRaise(pending.id)), body), 404);
  }
  assert.equal(auditFor(pending.id).length, before, 'nothing audited for refused decisions');
  assert.ok(!owner.frames.some((frame) => frame.type === 'task.level_raise_requested'), 'the owner gets no card');
  await expectError(call('carol', api(dmApiPaths.decideLevelRaise(pending.id)), { decision: 'approve', via: 'thumbs' }), 400);

  // A reaction from the asker decides nothing, approve or reject: the card stays pending and nothing is audited.
  for (const decision of ['approve', 'reject'] as const) {
    await expectError(call('carol', api(dmApiPaths.decideLevelRaise(pending.id)), { decision, via: 'reaction' }), 400, raiseNeedsButton);
  }
  assert.equal(auditFor(pending.id).length, before, 'nothing audited for a reaction');
  assert.ok(levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .some((item) => item.id === pending.id), 'still pending after a reaction');
  assert.equal((await task('carol', sent.task.id)).action_ceiling, 'A1', 'a reaction raises nothing');

  // The asker approves with the card's button.
  const decided = await call('carol', api(dmApiPaths.decideLevelRaise(pending.id)), { decision: 'approve' });
  assert.equal(decided.status, 200, JSON.stringify(decided.json));
  assert.equal(levelRaiseRecord.parse(decided.json).status, 'approved');
  assert.deepEqual(auditFor(pending.id).find((entry) => entry.action === 'level_raise.decided')?.metadata,
    { task_id: sent.task.id, from_level: 'A1', to_level: 'A2', status: 'approved', via: 'button' });
  await expectError(call('carol', api(dmApiPaths.decideLevelRaise(pending.id)), { decision: 'approve' }), 409);
  const beat = await heartbeat(bridge.token, [sent.task.id]);
  assert.deepEqual(beat.level_raises, [{ task_id: sent.task.id, decision: 'approve', action_ceiling: 'A2' }]);
  assert.equal((await heartbeat(bridge.token, [sent.task.id])).level_raises, undefined, 'delivered once');
  assert.equal((await task('carol', sent.task.id)).action_ceiling, 'A2');
  assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'action_request', level: 'A2', action: 'file.write', detail: 'a.md' }]),
    [{ index: 0, outcome: 'allowed' }]);
  // The raise is this task's only: a new message starts at A1 again.
  const next = await send('carol', team.id, '下一件');
  assert.equal(next.task.action_ceiling, 'A1');
  await complete(bridge.token, sent.task.id, '改好了');
  assert.equal((await call('carol', '/tasks/' + next.task.id + '/cancel', {})).status, 200);

  // A button rejection keeps the limit; the Bridge hears "reject".
  const second = await send('carol', team.id, '[放寬] 再改一次');
  await claim(bridge.token, second.task.id);
  await events(bridge.token, second.task.id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改檔案' }]);
  const card2 = levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === second.task.id);
  assert.ok(card2);
  const rejected = await call('carol', api(dmApiPaths.decideLevelRaise(card2.id)), { decision: 'reject' });
  assert.equal(levelRaiseRecord.parse(rejected.json).status, 'rejected');
  assert.equal(auditFor(card2.id).find((entry) => entry.action === 'level_raise.decided')?.metadata?.via, 'button');
  assert.deepEqual((await heartbeat(bridge.token, [second.task.id])).level_raises,
    [{ task_id: second.task.id, decision: 'reject', action_ceiling: 'A1' }]);
  await complete(bridge.token, second.task.id, '照原上限完成');

  const third = await send('carol', team.id, '[放寬] 第三次');
  await claim(bridge.token, third.task.id);
  await events(bridge.token, third.task.id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改檔案' }]);
  const card3 = levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === third.task.id);
  assert.ok(card3);
  const paused = await bridgeCall(bridge.token, '/tasks/' + third.task.id + '/complete',
    { ...completeOk, status: 'waiting_quota', text: '額度用完', summary: '' });
  assert.equal(paused.status, 204, JSON.stringify(paused.json));
  const expired = levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=expired')).json).items
    .find((item) => item.id === card3.id);
  assert.ok(expired, 'the card expired with its run');
  await expectError(call('carol', api(dmApiPaths.decideLevelRaise(card3.id)), { decision: 'approve' }), 409);
  assert.equal((await task('carol', third.task.id)).action_ceiling, 'A1');
  assert.equal((await call('carol', '/tasks/' + third.task.id + '/cancel', {})).status, 200);
  await bridge.retire();
});

void test('an asker excluded while a level raise card waits: the task fails and the card ends with it', async () => {
  const { team } = fixtures;
  const bridge = await rawBridge('carol');
  const sent = await send('carol', team.id, '[放寬] 幫我改檔案 S6p-60');
  await claim(bridge.token, sent.task.id);
  assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改檔案' }]),
    [{ index: 0, outcome: 'pending' }]);
  const card = levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
    .find((item) => item.task_id === sent.task.id);
  assert.ok(card);
  const excluded = await call('alice', '/agents/' + team.id, { excluded: [{ subject: 'user', user_id: people.carol.id }] }, 'PATCH');
  assert.equal(excluded.status, 200, JSON.stringify(excluded.json));
  try {
    assert.ok((await heartbeat(bridge.token, [sent.task.id])).cancel_task_ids.includes(sent.task.id));
    const row = (await sql<{ status: string; error_kind: string | null }>`select status, error_kind from agent_tasks
      where id = ${sent.task.id}`.execute(admin)).rows.at(0);
    assert.deepEqual(row, { status: 'failed', error_kind: 'permission' });
    const ended = (await sql<{ status: string }>`select status from level_raises where id = ${card.id}`.execute(admin)).rows.at(0);
    assert.equal(ended?.status, 'expired');
    assert.deepEqual(auditFor(card.id).filter((entry) => entry.action === 'level_raise.decided').map((entry) => entry.metadata),
      [{ task_id: sent.task.id, from_level: 'A1', to_level: 'A2', status: 'expired' }]);
  } finally {
    const lifted = await call('alice', '/agents/' + team.id, { excluded: [] }, 'PATCH');
    assert.equal(lifted.status, 200, JSON.stringify(lifted.json));
    await bridge.retire();
  }
});

void test('an ask-only asker cannot raise; an A1 DM task asks for A3 with a card and waits for the asker', async () => {
  const bridge = await rawBridge('erin');
  const asked = await send('erin', fixtures.team.id, '第三季有幾場活動？');
  await claim(bridge.token, asked.task.id);
  assert.deepEqual(await events(bridge.token, asked.task.id, [{ type: 'level_raise_request', to_level: 'A1', reason: '要讀檔' }]),
    [{ index: 0, outcome: 'denied' }]);
  await complete(bridge.token, asked.task.id, '三場');
  await bridge.retire();

  const own = await rawBridge('alice');
  const sent = await send('alice', fixtures.alicesOwn.id, '[A3] 寄出週報');
  assert.equal(sent.task.action_ceiling, 'A1');
  await claim(own.token, sent.task.id);
  const raised = await events(own.token, sent.task.id, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '週報' }]);
  const approval = await waitUntil(async () => {
    const list = (await call('alice', '/approvals?status=pending')).json as { items: { id: string; task_id: string }[] };
    return list.items.find((item) => item.task_id === sent.task.id);
  }, 5000, 'A3 card');
  assert.deepEqual(raised, [{ index: 0, outcome: 'pending', approval_id: approval.id }]);
  assert.equal((await call('alice', '/approvals/' + approval.id, { decision: 'approve' })).status, 200);
  assert.deepEqual((await heartbeat(own.token, [sent.task.id])).approvals,
    [{ task_id: sent.task.id, decision: 'approve', approval_id: approval.id }]);
  await complete(own.token, sent.task.id, '寄出了');
  await own.retire();
});

// ---- 多輪上下文 -----------------------------------------------------------------------------

void test('the second turn carries the first (「那上一題的預算呢」); 「＋ 新對話」 starts clean', async (t) => {
  const agentId = fixtures.carolsOwn.id;
  const bridge = await rawBridge('carol');
  const first = await send('carol', agentId, '第三季行銷活動的預算是多少？', { conversation: 'new' });
  const firstClaim = await claim(bridge.token, first.task.id);
  assert.equal(firstClaim.history, undefined);
  await complete(bridge.token, first.task.id, '第三季行銷預算 120 萬。');

  const second = await send('carol', agentId, '那上一題的預算呢');
  const secondClaim = await claim(bridge.token, second.task.id);
  assert.deepEqual(secondClaim.history, [
    { role: 'user', text: '第三季行銷活動的預算是多少？' }, { role: 'agent', text: '第三季行銷預算 120 萬。' },
  ]);
  await complete(bridge.token, second.task.id, '上一題的預算是 120 萬。');

  const fresh = await send('carol', agentId, '新的問題', { conversation: 'new' });
  assert.equal(fresh.message.context_start, true);
  // Read back later, the thread still says which messages started a conversation: the page cannot tell otherwise.
  const thread = (await call('carol', api(dmApiPaths.messages(agentId)) + '?limit=50')).json as { items: { id: string; context_start?: boolean }[] };
  assert.deepEqual([first, second, fresh].map(({ message }) => thread.items.find((item) => item.id === message.id)?.context_start),
    [true, undefined, true]);
  assert.equal((await claim(bridge.token, fresh.task.id)).history, undefined);
  await complete(bridge.token, fresh.task.id, '好');
  await bridge.retire();

  // End to end on the mock Bridge: the answer names the earlier question.
  const mock = await mockBridge('carol');
  t.after(() => mock.runtime.stop());
  const turn = await send('carol', agentId, '那上一題的預算呢');
  const done = await settle('carol', turn.task.id, ['succeeded']);
  assert.ok(done.result?.includes('上一輪提問：「新的問題」'), done.result ?? '');
  await mock.retire();
});

// ---- 串流 -----------------------------------------------------------------------------------

void test('limits.history_data_level is the level the next 「接著聊」 message goes out with (past 50 messages, 20 turns, 20,000 characters)', async () => {
  const own = await agent('frank', 'personal');
  const limits = async () => {
    const { status, json } = await call('frank', api(dmApiPaths.limits(own.id)));
    assert.equal(status, 200, JSON.stringify(json));
    return dmLimits.parse(json);
  };
  // Each turn is cancelled right away: the question still counts as a turn, and no Bridge is needed.
  const say = async (body: string, extra: object = {}) => {
    const sent = await send('frank', own.id, body, extra);
    assert.equal((await call('frank', '/tasks/' + sent.task.id + '/cancel', {})).status, 200);
    return sent.task;
  };
  // A turn turns out confidential (as if it read a confidential source) after later turns were sent, so only the
  // server knows; the web may not have it loaded at all.
  const confidential = (id: string) => sql`update agent_tasks set data_level = 'confidential' where id = ${id}`.execute(admin);
  // The next 「接著聊」 goes out at exactly the level limits reported.
  const next = async (body: string) => {
    const reported = (await limits()).history_data_level;
    const sent = await say(body);
    assert.equal(sent.handoff.data_level, reported ?? 'internal', body);
    return reported;
  };

  // Nothing said yet: no earlier turns, no field.
  assert.equal((await limits()).history_data_level, undefined);
  // 61 turns: past the 50 messages the web loads.
  const turns = [await say('第一輪', { conversation: 'new' })];
  for (let index = 0; index < 60; index += 1) turns.push(await say('第 ' + String(index + 2) + ' 輪'));
  assert.equal(await next('都在 internal'), 'internal');
  // The 21st newest is outside the 20-turn window: not carried, not reported.
  assert.equal(turns.length + 1, 62);
  await confidential(turns.at(-dmHistoryTurns)?.id ?? '');
  assert.equal(await next('超過 20 輪的機密不算'), 'internal');
  // One more turn since: the 20th newest is inside the window.
  await confidential(turns.at(-(dmHistoryTurns - 2))?.id ?? '');
  const inside = await limits();
  assert.equal(inside.history_data_level, 'confidential');
  assert.equal(inside.data_level, 'internal', 'the automatic level without the conversation stays as it was');
  assert.equal(await next('20 輪內的機密要算'), 'confidential');

  // 「＋ 新對話」 carries nothing from before it.
  const start = await say('新對話', { conversation: 'new' });
  assert.equal(start.handoff.data_level, 'internal');
  assert.equal(await next('新對話裡接著聊'), 'internal');
  // Past the 20,000-character budget: three long turns after a confidential one push it out.
  const long = (label: string) => label + '：' + '長'.repeat(Math.floor(dmHistoryChars / 3));
  for (const label of ['甲', '乙', '丙']) await say(long(label));
  await confidential(start.id);
  assert.equal(await next('字數之外的機密不算'), 'internal');
});

void test('another person\'s turns with the same company Agent never count in my history_data_level', async () => {
  const shared = await agent('alice', 'team', [], 'inner');
  const limits = async (who: Who) => {
    const { status, json } = await call(who, api(dmApiPaths.limits(shared.id)));
    assert.equal(status, 200, JSON.stringify(json));
    return dmLimits.parse(json);
  };
  const cancel = async (who: Who, id: string) => { assert.equal((await call(who, '/tasks/' + id + '/cancel', {})).status, 200); };
  const alices = await send('alice', shared.id, 'Alice 的機密討論', { conversation: 'new' });
  await sql`update agent_tasks set data_level = 'confidential' where id = ${alices.task.id}`.execute(admin);
  await cancel('alice', alices.task.id);
  assert.equal((await limits('alice')).history_data_level, 'confidential');
  // Bob talks to the same Agent: Alice's turn is not his, so it is neither reported nor carried.
  assert.equal((await limits('bob')).history_data_level, undefined);
  const bobs = await send('bob', shared.id, 'Bob 的問題');
  assert.equal(bobs.task.handoff.data_level, 'internal');
  await cancel('bob', bobs.task.id);
  assert.equal((await limits('bob')).history_data_level, 'internal');
  assert.equal((await limits('alice')).history_data_level, 'confidential');
});

void test('the mark of a limited document stays in the DM with the Agent that read it', async (t) => {
  // A document in Hank's personal space. Its words are in none of the messages, so only opening it can mark a task.
  const ids = { source: 'kbs_dmmark_' + run, space: 'ksp_' + randomUUID().replaceAll('-', '').slice(0, 24), doc: 'kbd_dmmark_' + run };
  const folder = 'dmmark-' + run;
  t.after(async () => {
    await sql`delete from kb_docs where tenant_id = ${tenantId} and source_id = ${ids.source}`.execute(admin);
    await sql`delete from kb_sources where tenant_id = ${tenantId} and id = ${ids.source}`.execute(admin);
  });
  await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
    values (${ids.source}, ${tenantId}, 'FAKE', ${'fixture/' + folder}, 'main', ${people.hank.id}, 60, ${people.hank.id})`.execute(admin);
  await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, owner_id, awaiting_setup)
    values (${ids.space}, ${tenantId}, ${ids.source}, ${folder}, 'personal', ${people.hank.id}, true)`.execute(admin);
  await openSpaces(admin, tenantId, [ids.space]);
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    values (${ids.doc}, ${tenantId}, ${ids.source}, ${ids.space}, ${folder + '/note.md'}, 'FAKE note', 'FAKE body', 'internal', 'internal',
      ${'a'.repeat(40)})`.execute(admin);
  for (const object of [{ type: 'kb_space', id: ids.space }, { type: 'kb_doc', id: ids.doc }] as const) {
    await sync.markPendingCommitted(tenantId, object);
  }
  await settled(admin, tenantId);

  const reader = await agent('hank', 'personal');
  const other = await agent('hank', 'personal');
  const bridge = await rawBridge('hank');
  const marked = async (id: string) => (await sql<{ limited_touched: boolean }>`select limited_touched from agent_tasks
    where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0].limited_touched;
  /** One message to this Agent and its answer: the mark of its task when sent, when taken by the Bridge and when ended. */
  const turn = async (agentId: string, body: string, opens?: string) => {
    const { id } = (await send('hank', agentId, body)).task;
    const marks = [await marked(id)];
    const { history = [] } = await claim(bridge.token, id);
    marks.push(await marked(id));
    if (opens) {
      const opened = await bridgeCall(bridge.token, '/tasks/' + id + '/kb/docs/' + opens, {});
      assert.equal(opened.status, 200, JSON.stringify(opened.json));
    }
    await complete(bridge.token, id, '好');
    return { marks: [...marks, await marked(id)], history: history.length };
  };
  assert.deepEqual(await turn(reader.id, '早安'), { marks: [false, false, false], history: 0 });
  assert.deepEqual(await turn(other.id, '早安'), { marks: [false, false, false], history: 0 });
  assert.deepEqual(await turn(reader.id, '看一下', ids.doc), { marks: [false, false, true], history: 2 });
  // Both threads go on from an ended turn; only one of them has the document behind it.
  assert.deepEqual(await turn(other.id, '接著說'), { marks: [false, false, false], history: 2 }, 'the other Agent');
  assert.deepEqual(await turn(reader.id, '接著說'), { marks: [true, true, true], history: 4 }, 'the Agent that read it');
  await bridge.retire();
});

void test('steps and text pieces go to the asker only, in seq order, with catch-up after reconnect', async () => {
  const { team } = fixtures;
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  const owner = connect('alice');
  const other = connect('erin');
  await Promise.all([asker.ready, owner.ready, other.ready]);
  const sent = await send('carol', team.id, '寫一段介紹');
  await claim(bridge.token, sent.task.id);
  await events(bridge.token, sent.task.id, [
    { type: 'step', label: '讀取檔案' }, { type: 'text_delta', text: '第一段' }, { type: 'text_delta', text: '第二段' },
  ]);
  await waitUntil(() => asker.frames.filter((frame) => frame.type === 'task.text_delta' && frame.task_id === sent.task.id).length >= 2
    ? true : undefined, 5000, 'pieces');
  const mine = asker.frames.filter((frame) => (frame.type === 'task.step' || frame.type === 'task.text_delta') && frame.task_id === sent.task.id);
  assert.deepEqual(mine.map((frame) => frame.type === 'task.step' ? [frame.seq, frame.label] : frame.type === 'task.text_delta' ? [frame.seq, frame.text] : []),
    [[1, '讀取檔案'], [2, '第一段'], [3, '第二段']]);
  await sleep(300);
  for (const watcher of [owner, other]) {
    assert.ok(!watcher.frames.some((frame) => frame.type === 'task.step' || frame.type === 'task.text_delta'), 'nobody else gets the stream');
  }
  const page = taskStreamPage.parse((await call('carol', api(dmApiPaths.events(sent.task.id)) + '?after=1')).json);
  assert.deepEqual(page.items.map((item) => item.seq), [2, 3]);
  await expectError(call('alice', api(dmApiPaths.events(sent.task.id))), 404);
  await complete(bridge.token, sent.task.id, '第一段第二段');
  await bridge.retire();
});

void test('keys in steps, text pieces, events and the result are masked before they are stored or pushed', async () => {
  const { team } = fixtures;
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  await asker.ready;
  const fake = {
    sk: 'sk-' + 'FAKEa1B2c3D4e5F6'.repeat(2), jwt: 'eyJ' + 'hbGciOiJIUzI1NiJ9' + '.eyJ' + 'zdWIiOiJmYWtlIn0' + '.' + 'c2lnbmF0dXJlZmFrZQ',
    ghp: 'ghp_' + 'FAKE0123456789abcdef'.repeat(2), google: 'AIza' + 'FAKE_0123456789abcdef-ABCDEFGHIJKLM',
    localKey: localKey('FAKE-pepper', tenantId, people.carol.id),
  };
  const secrets = [...Object.values(fake), bridge.token, serverSecret];
  const sent = await send('carol', team.id, '整理部署設定');
  await claim(bridge.token, sent.task.id);
  const before = auditFor(sent.task.id).length;
  assert.deepEqual(await events(bridge.token, sent.task.id, [
    { type: 'step', label: '讀取 ' + fake.sk },
    { type: 'text_delta', text: '權杖 ' + bridge.token + ' 和伺服器密鑰 ' + serverSecret + '。' },
    { type: 'action_request', level: 'A1', action: 'file.read', detail: 'Authorization: ' + fake.jwt },
  ]), [{ index: 2, outcome: 'allowed' }]);

  // Pushes: the step, the text piece and the task's progress arrive masked.
  await waitUntil(() => asker.frames.some((frame) => frame.type === 'task.text_delta' && frame.task_id === sent.task.id) ? true : undefined,
    5000, 'text piece pushed');
  await waitUntil(() => asker.frames.some((frame) => frame.type === 'task.updated' && frame.task.id === sent.task.id
    && frame.task.progress !== null) ? true : undefined, 5000, 'progress pushed');
  const pushed = asker.frames.filter((frame) => ('task_id' in frame && frame.task_id === sent.task.id)
    || (frame.type === 'task.updated' && frame.task.id === sent.task.id));
  assert.deepEqual(pushed.flatMap((frame) => frame.type === 'task.step' ? [frame.label] : frame.type === 'task.text_delta' ? [frame.text] : []),
    ['讀取 [已遮蔽]', '權杖 [已遮蔽] 和伺服器密鑰 [已遮蔽]。']);
  assert.ok(pushed.some((frame) => frame.type === 'task.updated' && frame.task.progress === '讀取 [已遮蔽]'));
  // The stream page reads the stored (masked) text.
  const page = taskStreamPage.parse((await call('carol', api(dmApiPaths.events(sent.task.id)))).json);
  assert.deepEqual(page.items.map((item) => item.type === 'step' ? item.label : item.text),
    ['讀取 [已遮蔽]', '權杖 [已遮蔽] 和伺服器密鑰 [已遮蔽]。']);

  // The result and summary.
  const done = await bridgeCall(bridge.token, '/tasks/' + sent.task.id + '/complete', {
    ...completeOk, text: '完成。金鑰 ' + fake.ghp + '，本機 ' + fake.localKey, summary: '用了 ' + fake.google,
  });
  assert.equal(done.status, 204, JSON.stringify(done.json));
  const finished = await task('carol', sent.task.id);
  assert.ok(finished.result?.startsWith('完成。金鑰 [已遮蔽]，本機 [已遮蔽]'), finished.result ?? '');
  assert.ok(finished.summary?.startsWith('用了 [已遮蔽]'), finished.summary ?? '');

  // Nothing of any key anywhere in the database rows of this task, the pushes or the audit records.
  const stored = JSON.stringify([
    (await sql`select type, payload from task_events where task_id = ${sent.task.id} order by id`.execute(admin)).rows,
    (await sql`select progress, result, summary, error_message from agent_tasks where id = ${sent.task.id}`.execute(admin)).rows,
    (await sql`select summary, result from run_records where task_id = ${sent.task.id}`.execute(admin)).rows,
    (await sql`select detail from approvals where task_id = ${sent.task.id}`.execute(admin)).rows,
    (await sql`select body from staff_messages where task_id = ${sent.task.id}`.execute(admin)).rows,
    pushed, auditFor(sent.task.id),
  ]);
  for (const secret of secrets) assert.ok(!stored.includes(secret), 'a key was stored or pushed: ' + secret.slice(0, 4));
  assert.ok(stored.includes('[已遮蔽]'));

  // The audit record: where and rule codes with counts only.
  assert.deepEqual(auditFor(sent.task.id).slice(before).filter((entry) => entry.action === 'task.secret_masked')
    .map((entry) => entry.metadata), [
    { source: 'bridge_events', masked: [{ rule: 'bridge_token', count: 1 }, { rule: 'jwt', count: 1 },
      { rule: 'server_secret', count: 1 }, { rule: 'sk', count: 1 }] },
    { source: 'bridge_complete', masked: [{ rule: 'github', count: 1 }, { rule: 'google', count: 1 }, { rule: 'local_key', count: 1 }] },
  ]);
  // Nothing to mask: no record.
  const plain = await send('carol', team.id, '沒有金鑰的工作');
  await claim(bridge.token, plain.task.id);
  await events(bridge.token, plain.task.id, [{ type: 'step', label: '讀取檔案' }]);
  await complete(bridge.token, plain.task.id, '好了');
  assert.ok(!auditFor(plain.task.id).some((entry) => entry.action === 'task.secret_masked'));
  await bridge.retire();
});

void test('a failed answer\'s error message is cut at 500 characters without splitting a character', async () => {
  const { team } = fixtures;
  const bridge = await rawBridge('carol');
  const sent = await send('carol', team.id, '寫一段很長的說明');
  await claim(bridge.token, sent.task.id);
  const done = await bridgeCall(bridge.token, '/tasks/' + sent.task.id + '/complete', {
    ...completeOk, status: 'failed', error_kind: 'other', text: '字'.repeat(499) + '😀' + '尾'.repeat(10), summary: '沒有完成',
  });
  assert.equal(done.status, 204, JSON.stringify(done.json));
  const stored = (await sql<{ error_message: string | null }>`select error_message from agent_tasks
    where id = ${sent.task.id}`.execute(admin)).rows.at(0)?.error_message;
  assert.equal(stored, '字'.repeat(499));
  await bridge.retire();
});

void test('a key cut between two stream batches at any position is never stored, pushed or read back', async () => {
  const bridge = await rawBridge('carol');
  const asker = connect('carol');
  await asker.ready;
  const fakeKeys: Record<string, string> = {
    'sk-proj': 'sk-proj-' + 'FAKEa1B2c3D4e5F6_-'.repeat(4),
    PEM: '-----BEGIN PRIVATE KEY-----\nMIIEFAKE' + 'pemBody0123+/'.repeat(4) + '\n-----END PRIVATE KEY-----',
    'Bridge token': bridge.token,
    'server secret': serverSecret,
  };
  try {
    for (const [name, key] of Object.entries(fakeKeys)) {
      const sent = await send('carol', fixtures.carolsOwn.id, '#370 串流切點 ' + name);
      await claim(bridge.token, sent.task.id);
      const text = '設定：' + key + '\n好了。';
      for (let cut = 1; cut < text.length; cut += 1) {
        await events(bridge.token, sent.task.id, [{ type: 'text_delta', text: text.slice(0, cut) }]);
        await events(bridge.token, sent.task.id, [{ type: 'text_delta', text: text.slice(cut) }]);
      }
      await complete(bridge.token, sent.task.id, '完成');
      const body = name === 'PEM' ? key.slice('-----BEGIN PRIVATE KEY-----'.length + 1, key.indexOf('\n-----END')) : key;
      const fragments = new Set<string>();
      for (let start = 0; start + 12 <= body.length; start += 1) fragments.add(body.slice(start, start + 12));
      const leaks = (texts: string[]) => texts.filter((piece) => [...fragments].some((fragment) => piece.includes(fragment)));
      const stored = (await sql<{ text: string }>`select payload->>'text' as text from task_events
        where task_id = ${sent.task.id} and type = 'text_delta' order by seq`.execute(admin)).rows.map((row) => row.text);
      const read: string[] = [];
      for (let after = 0; ;) {
        const page = taskStreamPage.parse((await call('carol', api(dmApiPaths.events(sent.task.id)) + '?after=' + String(after))).json);
        for (const item of page.items) if (item.type === 'text_delta') read.push(item.text);
        if (!page.has_more || page.items.length === 0) break;
        after = page.items.at(-1)?.seq ?? after;
      }
      await waitUntil(() => asker.frames.filter((frame) => frame.type === 'task.text_delta' && frame.task_id === sent.task.id)
        .length >= stored.length ? true : undefined, 10_000, 'pushes of ' + name);
      const pushed = asker.frames.flatMap((frame) => frame.type === 'task.text_delta' && frame.task_id === sent.task.id ? [frame.text] : []);
      assert.deepEqual([leaks(stored), leaks(read), leaks(pushed)], [[], [], []], name);
      assert.deepEqual(read, stored, name + ': the stream page reads what was stored');
      // Joined, every cut reads the same sentence with the key masked.
      assert.equal(stored.join(''), ('設定：[已遮蔽]\n好了。').repeat(text.length - 1), name);
    }
  } finally {
    await bridge.retire();
  }
});

void test('the next batch of a stream waits while the one before it is redone, and its text comes after', async () => {
  const bridge = await rawBridge('carol');
  const { streams } = orchestrator;
  const serial = streams.serial.bind(streams);
  const runs = orchestrator.run.bind(orchestrator);
  const half = 'FAKEa1B2c3D4e5F6';
  try {
    const sent = await send('carol', fixtures.carolsOwn.id, unique('串流順序'));
    await claim(bridge.token, sent.task.id);
    const stream = (text: string) => events(bridge.token, sent.task.id, [{ type: 'text_delta', text }]);
    const next: ReturnType<typeof stream>[] = [];
    orchestrator.run = async (session, operation) => {
      if (session.userId !== people.carol.id || next.length > 0) return runs(session, operation);
      try {
        // 1. The first batch is written and then ended with the error that asks for a redo.
        return await runs(session, async (tx) => {
          await operation(tx);
          throw Object.assign(new Error('ended by the test'), { code: '40P01' });
        });
      } catch (error) {
        // 2. Before it is redone, the next batch asks for its turn.
        await new Promise<void>((resolve, reject) => {
          streams.serial = (taskId, work) => {
            const turn = serial(taskId, work);
            resolve();
            return turn;
          };
          const batch = stream(half + '，請換掉。');
          next.push(batch);
          batch.catch(reject);
        });
        throw error;
      }
    };
    await stream('金鑰是 sk-' + half);
    assert.equal(next.length, 1, 'the next batch was sent before the redo');
    await next[0];
    const stored = await sql<{ text: string }>`select payload->>'text' as text from task_events
      where task_id = ${sent.task.id} and type = 'text_delta' order by seq`.execute(admin);
    assert.deepEqual(stored.rows.map((row) => row.text), ['金鑰是 ', '[已遮蔽]，請換掉。']);
    await complete(bridge.token, sent.task.id, '完成');
  } finally {
    Reflect.deleteProperty(orchestrator, 'run');
    Reflect.deleteProperty(streams, 'serial');
    await bridge.retire();
  }
});

// ---- 附檔 -----------------------------------------------------------------------------------

void test('attachments: whitelist and size limit; text inline, PDF by id for the running task only', async () => {
  const agentId = fixtures.carolsOwn.id;
  const encoder = new TextEncoder();
  const markdown = await upload('carol', agentId, '會議記錄 2026.12.05', 'text/x-markdown', encoder.encode('# 會議\n預算 120 萬'));
  assert.equal(markdown.status, 201, JSON.stringify(markdown.json));
  const md = attachmentRecord.parse(markdown.json);
  assert.equal(md.status, 'ready');
  assert.equal(md.mime_type, 'text/markdown');
  const pdfBytes = encoder.encode('%PDF-1.4\n%測試\n');
  const pdf = attachmentRecord.parse((await upload('carol', agentId, '報價.pdf', 'application/pdf', pdfBytes)).json);
  assert.equal(pdf.status, 'ready');
  const webDownload = await fetch('http://' + base + dmApiPaths.attachment(pdf.id), { headers: { cookie: 'dm_user=' + people.carol.id } });
  assert.equal(webDownload.status, 200);
  assert.deepEqual(new Uint8Array(await webDownload.arrayBuffer()), pdfBytes);
  assert.deepEqual(audited.filter(entry => entry.objectId === pdf.id && entry.action === 'attachment.downloaded')
    .map(entry => [entry.actorId, entry.metadata]), [[people.carol.id, { data_level: pdf.data_level, via: 'web' }]]);

  const script = attachmentRecord.parse((await upload('carol', agentId, 'run.sh', 'application/x-sh', encoder.encode('#!/bin/sh\nrm -rf /\n'))).json);
  assert.deepEqual([script.status, script.rejection], ['rejected', 'type']);
  const big = attachmentRecord.parse((await upload('carol', agentId, '大.txt', 'text/plain', new Uint8Array(attachmentMaxBytes + 1).fill(97))).json);
  assert.deepEqual([big.status, big.rejection], ['rejected', 'too_large']);
  const empty = attachmentRecord.parse((await upload('carol', agentId, '空.txt', 'text/plain', new Uint8Array())).json);
  assert.deepEqual([empty.status, empty.rejection], ['rejected', 'empty']);
  // A rejected one is never stored, so it cannot be sent.
  await expectError(call('carol', api(dmApiPaths.messages(agentId)), { body: 'x', attachment_ids: [script.id] }), 400,
    dmRefusalMessages.attachment_not_ready);
  // Someone else's attachment cannot be read or sent.
  await expectError(call('erin', api(dmApiPaths.attachment(pdf.id))), 404);
  assert.deepEqual(audited.filter(entry => entry.objectId === pdf.id && entry.action === 'access.denied')
    .map(entry => [entry.actorId, entry.metadata]), [[people.erin.id, { kind: 'attachment', result: 'not_accessible' }]]);

  const bridge = await rawBridge('carol');
  const sent = await send('carol', agentId, '看一下附檔', { attachment_ids: [md.id, pdf.id] });
  assert.deepEqual(sent.message.attachments?.map((file) => file.id), [md.id, pdf.id]);
  const claimed = await claim(bridge.token, sent.task.id);
  assert.deepEqual(claimed.attachments?.map((file) => [file.id, file.mime_type, file.text ?? null]), [
    [md.id, 'text/markdown', '# 會議\n預算 120 萬'], [pdf.id, 'application/pdf', null],
  ]);
  const download = await fetch('http://' + base + '/api/bridge/tasks/' + sent.task.id + '/attachments/' + pdf.id,
    { headers: { authorization: 'Bearer ' + bridge.token } });
  assert.equal(download.status, 200);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), pdfBytes);
  assert.deepEqual(audited.filter(entry => entry.objectId === pdf.id && entry.action === 'attachment.downloaded').at(-1)?.metadata,
    { data_level: pdf.data_level, via: 'bridge', task_id: sent.task.id, agent_id: agentId });
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  // Once sent, an attachment belongs to that task: no reuse, no delete.
  await expectError(call('carol', api(dmApiPaths.messages(agentId)), { body: 'x', attachment_ids: [pdf.id] }), 400);
  await expectError(call('carol', api(dmApiPaths.attachment(pdf.id)), undefined, 'DELETE'), 409);
  await complete(bridge.token, sent.task.id, '看完了');
  const after = await fetch('http://' + base + '/api/bridge/tasks/' + sent.task.id + '/attachments/' + pdf.id,
    { headers: { authorization: 'Bearer ' + bridge.token } });
  assert.equal(after.status, 404, 'not after the task ended');
  await after.body?.cancel();
  await bridge.retire();
});

void test('the Bridge that holds a task gets its attachment until the task is a 幕僚 plan: then 404, nothing recorded as read', async () => {
  const agentId = fixtures.carolsOwn.id;
  const bytes = new TextEncoder().encode('%PDF-1.4\n%plan-' + run + '\n');
  const pdf = attachmentRecord.parse((await upload('carol', agentId, '攤位.pdf', 'application/pdf', bytes)).json);
  const bridge = await rawBridge('carol');
  const sent = await send('carol', agentId, '看一下附檔', { attachment_ids: [pdf.id] });
  await claim(bridge.token, sent.task.id);
  const download = async () => {
    const response = await fetch('http://' + base + '/api/bridge/tasks/' + sent.task.id + '/attachments/' + pdf.id,
      { headers: { authorization: 'Bearer ' + bridge.token } });
    return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
  };
  const reads = () => audited.filter((entry) => entry.objectId === pdf.id && entry.action === 'attachment.downloaded').length;
  assert.deepEqual(await download(), { status: 200, bytes });
  const before = reads();
  await sql`update agent_tasks set origin = 'staff_plan' where tenant_id = ${tenantId} and id = ${sent.task.id}`.execute(admin);
  const refused = await download();
  assert.equal(refused.status, 404);
  assert.ok(!new TextDecoder().decode(refused.bytes).includes('%PDF'));
  assert.equal(reads(), before, 'a refused call is not a read');
  await sql`update agent_tasks set origin = 'person' where tenant_id = ${tenantId} and id = ${sent.task.id}`.execute(admin);
  await complete(bridge.token, sent.task.id, '看完了');
  await bridge.retire();
});

void test('an attachment whose download cannot be recorded is not given: 500 and no bytes, web and Bridge', async () => {
  const agentId = fixtures.carolsOwn.id;
  const secret = '%PDF-1.4\n%unrecorded-' + run + '\n';
  const pdf = attachmentRecord.parse((await upload('carol', agentId, '未記錄.pdf', 'application/pdf', new TextEncoder().encode(secret))).json);
  assert.equal(pdf.status, 'ready');
  const bridge = await rawBridge('carol');
  const sent = await send('carol', agentId, '看一下附檔', { attachment_ids: [pdf.id] });
  await claim(bridge.token, sent.task.id);
  // The audit store refuses the download record only; everything before it works.
  let refused = 0;
  const brokenAudit = { record: (tx: Parameters<typeof recordingAudit.record>[0], input: AuditInput) => {
    if (input.action !== 'attachment.downloaded') return recordingAudit.record(tx, input);
    refused += 1;
    return Promise.reject(new Error('audit store down'));
  } };
  const broken = createApp(db, resolveSession, brokenAudit, {
    agentAccess: access, rateLimits: relaxed(), orchestrator, bridgeTokenPepper: 'test-pepper-' + run, claimWaitMs: 500,
  });
  const reads: [string, Record<string, string>][] = [
    [api(dmApiPaths.attachment(pdf.id)), { cookie: 'dm_user=' + people.carol.id }],
    ['/bridge/tasks/' + sent.task.id + '/attachments/' + pdf.id, { authorization: 'Bearer ' + bridge.token }],
  ];
  const before = audited.length;
  for (const [index, [path, headers]] of reads.entries()) {
    const response = await broken.request('/api' + path, { headers });
    const body = await response.text();
    assert.equal(response.status, 500, path + ' ' + body);
    assert.equal(chatApiError.parse(JSON.parse(body)).error.code, 'INTERNAL');
    assert.ok(!body.includes('unrecorded-' + run));
    assert.equal(response.headers.get('content-disposition'), null);
    assert.equal(refused, index + 1, path);
  }
  assert.equal(audited.length, before, 'a failure is not recorded as a denial');
  // The same reads with a working audit store: the failures above were the record, not the file.
  for (const [path, headers] of reads) {
    const response = await fetch('http://' + base + '/api' + path, { headers });
    assert.equal(await response.text(), secret, path);
  }
  await complete(bridge.token, sent.task.id, '看完了');
  await bridge.retire();
});

void test('text handed over with a claim is recorded at every claim; a file given by name only is not', async () => {
  const agentId = fixtures.carolsOwn.id;
  const encoder = new TextEncoder();
  const text = attachmentRecord.parse((await upload('carol', agentId, '交出內文.txt', 'text/plain', encoder.encode('測試內文 ' + run))).json);
  const pdf = attachmentRecord.parse((await upload('carol', agentId, '只給檔名.pdf', 'application/pdf', encoder.encode('%PDF-1.4\n%測試\n'))).json);
  const records = (id: string) => audited.filter((entry) => entry.objectId === id && entry.action === 'attachment.downloaded');
  const first = await rawBridge('carol');
  const next = await rawBridge('carol');
  const sent = await send('carol', agentId, '看一下附檔', { attachment_ids: [text.id, pdf.id] });
  const claimed = await claim(first.token, sent.task.id);
  assert.deepEqual(claimed.attachments?.map((file) => [file.id, file.text ?? null]), [[text.id, '測試內文 ' + run], [pdf.id, null]]);
  const expected = { tenantId, actorId: people.carol.id, action: 'attachment.downloaded', objectId: text.id,
    metadata: { data_level: text.data_level, via: 'bridge', task_id: sent.task.id, agent_id: agentId } };
  // The whole entry, so a file name (or anything else) added to it fails here.
  assert.deepEqual(records(text.id), [expected]);
  assert.deepEqual(records(pdf.id), []);

  // The first Bridge goes away and the next one claims the same work: the text is handed over again.
  await withSystemTenant(admin, tenantId, async (tx) => {
    await sql`update bridges set last_seen_at = now() - interval '20 seconds'
      where id = (select claimed_by_bridge from agent_tasks where id = ${sent.task.id})`.execute(tx);
    await sql`update agent_tasks set lease_until = now() - interval '1 second' where id = ${sent.task.id}`.execute(tx);
  });
  await claim(next.token, sent.task.id);
  assert.deepEqual(records(text.id), [expected, expected]);
  assert.deepEqual(records(pdf.id), []);
  await complete(next.token, sent.task.id, '看完了');
  await first.retire();
  await next.retire();
});

void test('a claim whose attachment text cannot be recorded hands out no work, and the work stays claimable', async () => {
  const agentId = fixtures.carolsOwn.id;
  const secret = 'unrecorded-claim-' + run;
  const text = attachmentRecord.parse((await upload('carol', agentId, '未記錄.txt', 'text/plain', new TextEncoder().encode(secret))).json);
  const bridge = await rawBridge('carol');
  const sent = await send('carol', agentId, '看一下附檔', { attachment_ids: [text.id] });
  let refused = 0;
  const broken = createApp(db, resolveSession, { record: (tx: Parameters<typeof recordingAudit.record>[0], input: AuditInput) => {
    if (input.action !== 'attachment.downloaded') return recordingAudit.record(tx, input);
    refused += 1;
    return Promise.reject(new Error('audit store down'));
  } }, { agentAccess: access, rateLimits: relaxed(), orchestrator, bridgeTokenPepper: 'test-pepper-' + run, claimWaitMs: 500 });
  const response = await broken.request('/api/bridge/claim', { method: 'POST',
    headers: { authorization: 'Bearer ' + bridge.token, 'content-type': 'application/json' }, body: '{}' });
  const body = await response.text();
  assert.equal(response.status, 500, body);
  assert.equal(chatApiError.parse(JSON.parse(body)).error.code, 'INTERNAL');
  assert.ok(!body.includes(secret));
  assert.equal(refused, 1);
  // The whole claim is undone: the work is as it was sent, held by no Bridge.
  assert.equal((await task('carol', sent.task.id)).status, sent.task.status);
  const held = (await sql<{ claimed_by_bridge: string | null }>`select claimed_by_bridge from agent_tasks
    where id = ${sent.task.id}`.execute(admin)).rows;
  assert.deepEqual(held, [{ claimed_by_bridge: null }]);
  // With the audit store back, the same Bridge claims it and gets the text.
  assert.equal((await claim(bridge.token, sent.task.id)).attachments?.[0]?.text, secret);
  await complete(bridge.token, sent.task.id, '看完了');
  await bridge.retire();
});

void test('a claim ends a long text attachment in front of a key that crosses its 200 000 characters, and masks one that just fits', async () => {
  const agentId = fixtures.carolsOwn.id;
  const bridge = await rawBridge('carol');
  const key = 'AKIA' + 'ABCDEFGHIJ012345';
  const limit = 200_000;
  const files = [
    { name: '金鑰.txt', secret: key, from: limit - 10, masked: '' },
    { name: '電腦.txt', secret: bridge.token, from: limit - 10, masked: '' },
    { name: '伺服器.txt', secret: serverSecret, from: limit - 10, masked: '' },
    { name: '剛好.txt', secret: key, from: limit - key.length, masked: '[已遮蔽]' },
  ];
  const ids: string[] = [];
  for (const { name, secret, from } of files) {
    const text = '字'.repeat(from) + secret + '字'.repeat(50);
    ids.push(attachmentRecord.parse((await upload('carol', agentId, name, 'text/plain', new TextEncoder().encode(text))).json).id);
  }
  const sent = await send('carol', agentId, '看一下附檔', { attachment_ids: ids });
  const before = auditFor(sent.task.id).length;
  const claimed = await claim(bridge.token, sent.task.id);
  // The lengths first: a text that is not as expected would otherwise be printed whole.
  const given = files.map(({ name }) => claimed.attachments?.find((file) => file.name === name)?.text ?? '');
  assert.deepEqual(given.map((text) => text.length), files.map(({ from, masked }) => from + masked.length));
  for (const [index, { name, from, masked }] of files.entries()) assert.ok(given[index] === '字'.repeat(from) + masked, name);
  // Only the key that was there whole was masked; the others were never handed out.
  assert.deepEqual(auditFor(sent.task.id).slice(before).filter((entry) => entry.action === 'task.secret_masked')
    .map((entry) => entry.metadata), [{ source: 'bridge_handover', masked: [{ rule: 'akia', count: 1 }] }]);
  await complete(bridge.token, sent.task.id, '看完了');
  await bridge.retire();
});

void test('someone else\'s attachment and a missing one answer alike; downloads share the read limit', async () => {
  const pdf = attachmentRecord.parse((await upload('carol', fixtures.carolsOwn.id, '別人的.pdf', 'application/pdf',
    new TextEncoder().encode('%PDF-1.4\n%測試\n'))).json);
  const blocked = await call('erin', api(dmApiPaths.attachment(pdf.id)));
  assert.equal(blocked.status, 404);
  assert.deepEqual(blocked, await call('erin', api(dmApiPaths.attachment('att_missing_' + run))));
  const strict = createApp(db, resolveSession, recordingAudit, {
    agentAccess: access, rateLimits: { ...relaxed(), read: slidingWindowLimiter(1, 60_000) }, orchestrator,
    bridgeTokenPepper: 'test-pepper-' + run, claimWaitMs: 500,
  });
  const read = async (who: Who) =>
    (await strict.request(dmApiPaths.attachment(pdf.id), { headers: { cookie: 'dm_user=' + people[who].id } })).status;
  assert.equal(await read('carol'), 200);
  assert.equal(await read('carol'), 429);
  assert.equal(await read('erin'), 404, 'the limit is per person');
});

void test('a DM attachment name is limited to 200 UTF-8 bytes, not 200 characters', async () => {
  const agentId = fixtures.carolsOwn.id;
  const body = new TextEncoder().encode('內容');
  // 2, 3 and 4 bytes a character. The count is shared with the Drive reader (contracts text.ts), so it is checked here too.
  for (const [character, times] of [['é', 98], ['中', 65], ['😀', 49]] as const) {
    const stem = character.repeat(times);
    const fits = stem + 'a'.repeat(200 - 3 - Buffer.byteLength(stem)) + '.md';
    assert.equal(Buffer.byteLength(fits), 200);
    const kept = await upload('carol', agentId, fits, 'text/markdown', body);
    assert.equal(kept.status, 201, JSON.stringify(kept.json));
    assert.equal(attachmentRecord.parse(kept.json).name, fits);
    const refused = await upload('carol', agentId, 'a' + fits, 'text/markdown', body);
    assert.equal(refused.status, 400, `${character}: 201 bytes in ${String(fits.length + 1)} characters`);
  }
});

void test('the content decides the type, and what the uploader downloads is never run in the page', async () => {
  const agentId = fixtures.carolsOwn.id;
  const encoder = new TextEncoder();
  const script = encoder.encode('<html><script>alert(document.cookie)</script></html>');
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  for (const [name, type, bytes] of [['圖.png', 'image/png', script], ['圖.png', '', script], ['圖', 'image/png', script],
    ['記事.txt', 'text/plain', png], ['頁.txt', 'text/plain', script], ['頁', '', script]] as const) {
    const record = attachmentRecord.parse((await upload('carol', agentId, name, type, bytes)).json);
    assert.deepEqual([record.status, record.rejection], ['rejected', 'type'], name + ' ' + type);
  }
  // Control: real bytes are taken, and the type comes from them even when none is claimed.
  const real = attachmentRecord.parse((await upload('carol', agentId, '圖.png', '', png)).json);
  assert.deepEqual([real.status, real.mime_type], ['ready', 'image/png']);
  // Markup further down a text file is only ever text, and downloads as a file.
  const note = encoder.encode('說明\n<script>alert(document.cookie)</script>');
  const text = attachmentRecord.parse((await upload('carol', agentId, '頁.txt', 'text/plain', note)).json);
  assert.deepEqual([text.status, text.mime_type], ['ready', 'text/plain']);
  const download = await fetch('http://' + base + dmApiPaths.attachment(text.id), { headers: { cookie: 'dm_user=' + people.carol.id } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'text/plain');
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(download.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'; sandbox");
  assert.ok(download.headers.get('content-disposition')?.startsWith('attachment;'));
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), note);
});

// ---- 停止、補充指示 -------------------------------------------------------------------------------

void test('deciding a level raise card is rate limited like sending', async () => {
  const strict = createApp(db, resolveSession, recordingAudit, {
    agentAccess: access, rateLimits: { ...relaxed(), post: slidingWindowLimiter(1, 60_000) }, orchestrator,
    bridgeTokenPepper: 'test-pepper-' + run, claimWaitMs: 500,
  });
  const decide = () => strict.request(dmApiPaths.decideLevelRaise('lvr_missing_' + run), {
    method: 'POST', headers: { cookie: 'dm_user=' + people.carol.id, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal((await decide()).status, 404);
  assert.equal((await decide()).status, 429);
});

// ---- /skill ---------------------------------------------------------------------------------

void test('skill_id: someone else\'s or not installed → 400; an installed one is named in the claimed prompt', async () => {
  const agentId = fixtures.carolsOwn.id;
  const createSkill = async (who: Who, name: string) => {
    const { status, json } = await call(who, api(skillApiPaths.list), {
      skill_md: '---\nname: ' + name + '\ndescription: 測試用技能\n---\n\n用條列整理會議重點。\n',
    });
    assert.equal(status, 201, JSON.stringify(json));
    return skillRecord.parse(json);
  };
  const alices = await createSkill('alice', unique('週報'));
  const carols = await createSkill('carol', unique('會議重點'));
  await expectError(call('carol', api(dmApiPaths.messages(agentId)), { body: '整理', skill_id: alices.id }), 400, dmSkillRefusal);
  await expectError(call('carol', api(dmApiPaths.messages(agentId)), { body: '整理', skill_id: carols.id }), 400, dmSkillRefusal);
  assert.equal((await call('carol', api(skillApiPaths.install(carols.id)), { agent_ids: [agentId] }, 'PUT')).status, 200);
  // Installed on another agent of hers only → still refused for the company agent.
  await expectError(call('carol', api(dmApiPaths.messages(fixtures.team.id)), { body: '整理', skill_id: carols.id }), 400, dmSkillRefusal);

  const bridge = await rawBridge('carol');
  const sent = await send('carol', agentId, '整理今天的會議', { skill_id: carols.id });
  const claimed = await claim(bridge.token, sent.task.id);
  assert.ok(claimed.agent.system_prompt.includes('<user_skills>'), 'the skill text rides in <user_skills>');
  assert.ok(claimed.agent.system_prompt.includes('<requested_skill>') && claimed.agent.system_prompt.includes(carols.name));
  await complete(bridge.token, sent.task.id, '整理好了');
  const plain = await send('carol', agentId, '不用技能');
  assert.ok(!(await claim(bridge.token, plain.task.id)).agent.system_prompt.includes('<requested_skill>'));
  await complete(bridge.token, plain.task.id, '好');
  await bridge.retire();
});

void test('the answer to a message and the task read later name the same skill', async () => {
  const agentId = fixtures.carolsOwn.id;
  const made = await call('carol', api(skillApiPaths.list), {
    skill_md: '---\nname: ' + unique('待辦清單') + '\ndescription: 測試用技能\n---\n\n列出待辦。\n',
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const skill = skillRecord.parse(made.json);
  assert.equal((await call('carol', api(skillApiPaths.install(skill.id)), { agent_ids: [agentId] }, 'PUT')).status, 200);
  const sent = (await send('carol', agentId, '列出今天的待辦', { skill_id: skill.id })).task;
  assert.equal(sent.skill_id, skill.id, 'the answer to the message');
  assert.equal((await task('carol', sent.id)).skill_id, skill.id, 'the task read later');
  assert.equal((await call('carol', '/tasks/' + sent.id + '/cancel', {})).status, 200);
});

/** The user's download route: 200 with the bytes, or the error status. */
async function download(who: Who, attachmentId: string) {
  const response = await fetch('http://' + base + dmApiPaths.attachment(attachmentId), {
    headers: { cookie: 'dm_user=' + people[who].id },
  });
  await response.body?.cancel();
  return response.status;
}

const storedFiles = async (ids: string[]) => Number((await sql<{ n: string }>`select count(*) as n from attachments
  where id = any(${ids}::text[])`.execute(admin)).rows[0]?.n);
const purged = (who: Who) => audited.filter((entry) => entry.action === 'attachment.purged' && entry.objectId === people[who].id)
  .map((entry) => ({ actor: entry.actorId, metadata: entry.metadata }));

void test('the sweep runs hourly on pg-boss; ATTACHMENT_RETENTION_DAYS defaults to 365, 1 to 3650 days', async () => {
  const registered: string[] = [];
  let handler: (() => Promise<unknown>) | undefined;
  await new AttachmentRetention(db, recordingAudit, { retentionDays: 365, log: () => undefined }).start({
    work(queue, run) { registered.push('work ' + queue); handler = run; return Promise.resolve(); },
    schedule(queue, cron, _data, key) { registered.push('schedule ' + queue + ' ' + cron + ' ' + key); return Promise.resolve(); },
  });
  assert.deepEqual(registered, ['work attachment-sweep', 'schedule attachment-sweep 17 * * * * sweep',
    'work departed-dm-files', 'schedule departed-dm-files 41 3 * * * sweep']);
  await handler?.();
  assert.equal(attachmentRetentionDays(undefined), 365);
  assert.equal(attachmentRetentionDays(' '), 365);
  assert.equal(attachmentRetentionDays('90'), 90);
  assert.equal(attachmentRetentionDays('3650'), 3650);
  // The settings page and the upload area read the retention from the API (any member).
  for (const who of ['carol', 'gina'] as const) {
    const shown = await call(who, api(dmApiPaths.attachmentRetention));
    assert.equal(shown.status, 200);
    assert.deepEqual(attachmentRetention.parse(shown.json), { sent_days: 365, unsent_hours: 24 });
  }
  for (const bad of ['0', '-1', '1.5', '90d', '3651']) assert.throws(() => attachmentRetentionDays(bad), /ATTACHMENT_RETENTION_DAYS/);
});

void test('unsent files go after 24 hours; sent files stay until the retention passes after their task ended', async () => {
  const agentId = fixtures.carolsOwn.id;
  const encoder = new TextEncoder();
  const file = async (name: string) => attachmentRecord.parse((await upload('carol', agentId, name, 'text/plain', encoder.encode(name))).json);
  const old = await file('舊草稿.txt');
  const fresh = await file('新草稿.txt');
  const sentFile = await file('已送出.txt');
  await sql`update attachments set created_at = now() - interval '25 hours' where id = ${old.id}`.execute(admin);
  // Uploaded 25 hours ago but sent: the 24-hour rule is for unsent files only.
  await sql`update attachments set created_at = now() - interval '25 hours' where id = ${sentFile.id}`.execute(admin);
  const bridge = await rawBridge('carol');
  const sent = await send('carol', agentId, '看附檔', { attachment_ids: [sentFile.id] });
  await claim(bridge.token, sent.task.id);
  await complete(bridge.token, sent.task.id, '看完了');
  await bridge.retire();

  const year = new AttachmentRetention(db, recordingAudit, { retentionDays: 365, log: () => undefined });
  const first = await year.sweep();
  assert.ok(first.unsent >= 1 && first.retention === 0, JSON.stringify(first));
  assert.equal(await download('carol', old.id), 404, 'the unsent file older than 24 hours is gone');
  assert.equal(await storedFiles([old.id]), 0, 'and not in the database');
  assert.equal(await download('carol', fresh.id), 200, 'a fresh unsent file stays');
  assert.equal(await download('carol', sentFile.id), 200, 'a sent file stays: its task just ended');
  assert.deepEqual(purged('carol'), [{ actor: null, metadata: { reason: 'unsent_expired', files: 1 } }]);

  // A retention of 30 days: the task ended just now, so the file stays; 31 days later it goes.
  const thirty = new AttachmentRetention(db, recordingAudit, { retentionDays: 30, log: () => undefined });
  await thirty.sweep();
  assert.equal(await download('carol', sentFile.id), 200);
  await sql`update agent_tasks set finished_at = now() - interval '31 days' where id = ${sent.task.id}`.execute(admin);
  await year.sweep();
  assert.equal(await download('carol', sentFile.id), 200, 'within the year: kept');
  const second = await thirty.sweep();
  assert.ok(second.retention >= 1, JSON.stringify(second));
  assert.equal(await download('carol', sentFile.id), 404);
  assert.equal(await storedFiles([sentFile.id]), 0);
  assert.deepEqual(purged('carol').at(-1), { actor: null, metadata: { reason: 'retention', files: 1 } });
  assert.equal(await download('carol', fresh.id), 200, 'the fresh unsent file is still there');

  const stuckTask = async (name: string) => {
    const attached = await file(name);
    const task = (await send('carol', agentId, '這件不會結束', { attachment_ids: [attached.id] })).task;
    assert.equal((await sql<{ finished_at: Date | null }>`select finished_at from agent_tasks where id = ${task.id}`
      .execute(admin)).rows[0]?.finished_at, null);
    const age = (created: string, active: string) => sql`update agent_tasks set created_at = now() - ${created}::interval,
      updated_at = now() - ${active}::interval where id = ${task.id}`.execute(admin);
    const stop = async () => { assert.equal((await call('carol', api(dmApiPaths.stop(task.id)), {})).status, 200); };
    return { attached, age, stop };
  };
  const stuck = await stuckTask('卡住的工作.txt');
  await stuck.age('20 days', '1 day');
  await thirty.sweep();
  assert.equal(await download('carol', stuck.attached.id), 200, 'active yesterday: kept');
  await stuck.age('400 days', '31 days');
  await year.sweep();
  assert.equal(await download('carol', stuck.attached.id), 200, 'last active within the year, created within two: kept');
  await stuck.age('400 days', '366 days');
  await year.sweep();
  assert.equal(await download('carol', stuck.attached.id), 404, 'a year past its last activity: gone');
  assert.equal(await storedFiles([stuck.attached.id]), 0);
  await stuck.stop();
  // Kept busy for ever (e.g. stuck in waiting_quota): still gone once creation + twice the retention has passed.
  const busy = await stuckTask('一直在等額度.txt');
  await busy.age('729 days', '1 hour');
  await year.sweep();
  assert.equal(await download('carol', busy.attached.id), 200, 'within twice the retention of creation: kept');
  await busy.age('731 days', '1 hour');
  await year.sweep();
  assert.equal(await download('carol', busy.attached.id), 404, 'active an hour ago, but created over 2 years ago: gone');
  assert.equal(await storedFiles([busy.attached.id]), 0);
  await busy.stop();

  // The app role cannot ask for a shorter window: the 24 hours are fixed in SQL, and a retention under a day is refused.
  await assert.rejects(withSystemTenant(db, tenantId, (tx) => sql`select * from br_purge_attachments(0)`.execute(tx)),
    (error: unknown) => (error as { code?: string }).code === '22023');
  const cascade = (await sql<{ deltype: string }>`select confdeltype as deltype from pg_constraint
    where conname = 'attachments_tenant_id_task_id_fkey'`.execute(admin)).rows;
  assert.deepEqual(cascade, [{ deltype: 'c' }]);
});

void test('a core member deletes only the unsent files of a member who left or asked; sent ones stay; audit counts only', async () => {
  const encoder = new TextEncoder();
  const carols = async (name: string) => attachmentRecord.parse((await upload('carol', fixtures.carolsOwn.id, name, 'text/plain',
    encoder.encode(name))).json);
  const unsent = await carols('離職前的草稿.txt');
  const toSend = await carols('離職前送出的.txt');
  const bridge = await rawBridge('carol');
  const sent = await send('carol', fixtures.carolsOwn.id, '最後一件', { attachment_ids: [toSend.id] });
  await claim(bridge.token, sent.task.id);
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
  const alicesFile = attachmentRecord.parse((await upload('alice', fixtures.alicesOwn.id, '核心圈的.txt', 'text/plain',
    encoder.encode('留著'))).json);
  const carolIds = async (sent: boolean) => (await sql<{ id: string }>`select id from attachments where tenant_id = ${tenantId}
    and owner_id = ${people.carol.id} and (task_id is not null) = ${sent}`.execute(admin)).rows.map((row) => row.id);
  const carolsUnsent = await carolIds(false);
  const carolsSent = await carolIds(true);
  assert.ok(carolsUnsent.includes(unsent.id) && carolsSent.includes(toSend.id));
  const before = audited.length;

  // Not core: refused by the database, nothing deleted.
  await assert.rejects(purgeMemberAttachments(db, recordingAudit, { tenantId, userId: people.erin.id }, people.carol.id,
    'member_request', true), (error: unknown) => (error as { code?: string }).code === '42501');
  await assert.rejects(purgeMemberAttachments(db, recordingAudit, { tenantId, userId: people.frank.id }, people.carol.id,
    'member_left', true), (error: unknown) => (error as { code?: string }).code === '42501');
  // Dry run: the count, and nothing changes.
  const dry = await purgeMemberAttachments(db, recordingAudit, { tenantId, userId: people.alice.id }, people.carol.id,
    'member_request', false);
  assert.deepEqual(dry, { files: carolsUnsent.length, kept: carolsSent.length, applied: false });
  assert.equal(await storedFiles([...carolsUnsent, ...carolsSent]), carolsUnsent.length + carolsSent.length);
  assert.equal(audited.length, before, 'a refusal or a dry run writes no audit record');

  const done = await purgeMemberAttachments(db, recordingAudit, { tenantId, userId: people.alice.id }, people.carol.id,
    'member_request', true);
  assert.deepEqual(done, { files: carolsUnsent.length, kept: carolsSent.length, applied: true });
  assert.equal(await download('carol', unsent.id), 404, 'the unsent upload is gone');
  assert.equal(await storedFiles(carolsUnsent), 0, 'none of her unsent files is left in the database');
  assert.equal(await download('carol', toSend.id), 200, 'the sent file belongs to the company and stays');
  assert.equal(await storedFiles(carolsSent), carolsSent.length, 'every sent file stays, for the normal retention');
  assert.equal(await download('alice', alicesFile.id), 200, 'other people\'s files stay');
  assert.deepEqual(purged('carol').at(-1), { actor: people.alice.id,
    metadata: { reason: 'member_request', files: carolsUnsent.length, kept_sent: carolsSent.length } });
  // Purging again finds nothing unsent; the sent ones are still only counted.
  assert.deepEqual(await purgeMemberAttachments(db, recordingAudit, { tenantId, userId: people.alice.id }, people.carol.id,
    'member_left', false), { files: 0, kept: carolsSent.length, applied: false });
  // Who, when (the record time) and how many; no file name anywhere in what was audited.
  const written = JSON.stringify(audited.filter((entry) => entry.action === 'attachment.purged'));
  for (const name of ['草稿', '送出', '舊', '.txt', 'text/plain']) assert.ok(!written.includes(name), name);
  assert.equal((await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId))).firstBreak, null, 'the audit chain verifies');
});

void test('the sweep and the member purge of one workspace never touch another', async () => {
  // A second workspace where Carol (the same user id) also uploaded files: one unsent for 25 hours, one fresh.
  const other = 'tnt_s6p12_' + run;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${other}, 'S6p-12 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${other}, 'S6p-12 fixture', ${other}, now())`
      .execute(tx);
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: other, userId: people.carol.id, role: 'member',
      createdAt: new Date() }).execute();
    await sql`select set_config('app.tenant_id', ${other}, true), set_config('app.user_id', ${people.carol.id}, true)`.execute(tx);
    await sql`select br_create_staff(${other}, ${people.carol.id})`.execute(tx);
  });
  const staffId = (await sql<{ id: string }>`select id from agents where tenant_id = ${other} and owner_id = ${people.carol.id}`
    .execute(admin)).rows[0]?.id;
  assert.ok(staffId);
  const ids = ['att_s6p12_old_' + run, 'att_s6p12_new_' + run];
  for (const [index, id] of ids.entries()) {
    await sql`insert into attachments (id, tenant_id, owner_id, agent_id, name, mime_type, size, data_level, content, created_at)
      values (${id}, ${other}, ${people.carol.id}, ${staffId}, '另一家.txt', 'text/plain', 3, 'internal', ${Buffer.from('abc')},
        now() - ${index === 0 ? '25 hours' : '0 hours'}::interval)`.execute(admin);
  }
  // Workspace A's sweep, and A's core member purging Carol: B's files stay.
  await withSystemTenant(db, tenantId, (tx) => sql`select * from br_purge_attachments(30)`.execute(tx));
  const purgedInA = await purgeMemberAttachments(db, recordingAudit, { tenantId, userId: people.alice.id }, people.carol.id,
    'member_left', true);
  assert.equal(purgedInA.files, 0, 'Carol has nothing left in A; B is not counted');
  assert.equal(await storedFiles(ids), 2, 'nothing of the other workspace is deleted');
  // Alice is not a member of B: purging there is refused.
  await assert.rejects(purgeMemberAttachments(db, recordingAudit, { tenantId: other, userId: people.alice.id }, people.carol.id,
    'member_left', true), (error: unknown) => (error as { code?: string }).code === '42501');
  // B's own sweep takes B's old unsent file only.
  await withSystemTenant(db, other, (tx) => sql`select * from br_purge_attachments(null)`.execute(tx));
  assert.equal(await storedFiles(ids), 1);
  assert.equal(await storedFiles([ids[1]]), 1);
});

void test('an Agent attachment sweep that fails in one workspace still sweeps the others, and the job fails', async () => {
  // Whatever earlier tests left behind is swept first, so the counts below are this test's files only.
  await new AttachmentRetention(db, recordingAudit, { retentionDays: 365, log: () => undefined }).sweep();
  const [broken, fine] = ['tnt_s1a_' + run, 'tnt_s1b_' + run];
  const files: Record<string, string[]> = {};
  for (const other of [broken, fine]) {
    // Two uploaders in the failing workspace: two audit records, the first one written before the second fails.
    const owners = other === broken ? [people.carol.id, people.alice.id] : [people.carol.id];
    files[other] = [];
    for (const owner of owners) {
      await admin.transaction().execute(async (tx) => {
        if (owner === owners[0]) {
          await sql`insert into tenants (id, name) values (${other}, 'S-1 fixture')`.execute(tx);
          await sql`insert into "organization" (id, name, slug, "createdAt") values (${other}, 'S-1 fixture', ${other}, now())`.execute(tx);
        }
        await tx.insertInto('member').values({ id: randomUUID(), organizationId: other, userId: owner, role: 'member',
          createdAt: new Date() }).execute();
        await sql`select set_config('app.tenant_id', ${other}, true), set_config('app.user_id', ${owner}, true)`.execute(tx);
        await sql`select br_create_staff(${other}, ${owner})`.execute(tx);
      });
      const staffId = (await sql<{ id: string }>`select id from agents where tenant_id = ${other} and owner_id = ${owner}`
        .execute(admin)).rows[0]?.id;
      assert.ok(staffId);
      const id = 'att_s1_' + other.slice(4, 7) + '_' + String(owners.indexOf(owner)) + '_' + run;
      await sql`insert into attachments (id, tenant_id, owner_id, agent_id, name, mime_type, size, data_level, content, created_at)
        values (${id}, ${other}, ${owner}, ${staffId}, '沒送出.txt', 'text/plain', 3, 'internal', ${Buffer.from('abc')},
          now() - interval '25 hours')`.execute(admin);
      files[other].push(id);
    }
  }
  // The audit store takes the failing workspace's first record and refuses the second, in every run: its transaction
  // rolls back after one uploader's files were deleted and counted inside it.
  const lines: string[] = [];
  let brokenRecords = 0;
  const failsInOne = { record: (tx: Parameters<typeof audit.record>[0], input: AuditInput) => {
    if (input.tenantId === broken && (brokenRecords += 1) % 2 === 0) {
      return Promise.reject(Object.assign(new Error('audit store down'), { code: '57014' }));
    }
    return recordingAudit.record(tx, input);
  } };
  const sweep = new AttachmentRetention(db, failsInOne, { retentionDays: 365, log: (line) => { lines.push(line); } });
  const result = await sweep.sweep();
  assert.equal(brokenRecords, 2, 'the failing workspace wrote one record before the second failed');
  assert.equal(result.failed, 1, JSON.stringify(result));
  assert.equal(await storedFiles(files[broken] ?? []), 2, 'the failed workspace keeps both files for the next run');
  assert.equal(await storedFiles(files[fine] ?? []), 0, 'the other workspace is swept anyway');
  assert.deepEqual({ unsent: result.unsent, retention: result.retention }, { unsent: 1, retention: 0 }, JSON.stringify(result));
  assert.ok(lines.some((line) => line.includes('Agent attachment sweep failed in ' + broken + ' (57014)')), lines.join(' | '));
  assert.ok(lines.every((line) => !line.includes('audit store down')), 'codes only');
  // The hourly job ends as failed, so pg-boss shows it.
  const handlers = new Map<string, () => Promise<unknown>>();
  await sweep.start({ work: (queue, handler) => { handlers.set(queue, handler); return Promise.resolve(); },
    schedule: () => Promise.resolve() });
  await assert.rejects(handlers.get('attachment-sweep')?.() ?? Promise.resolve(), /Agent attachment sweep failed in 1 workspace/);
});


/** A staff request (the 幕僚) that names `target`: a root task with no entry, as the direct API makes too. */
async function askStaff04c(who: 'carol' | 'alice', target: { name: string; id: string }, body: string, extra: object = {}) {
  const { status, json } = await call(who, '/staff/requests', { body: mention(target) + ' ' + body, ...extra });
  assert.equal(status, 201, JSON.stringify(json));
  const result = staffRequestResult.parse(json);
  assert.ok(result.task, JSON.stringify(json));
  return result.task;
}

const pendingRaiseCard04c = async (taskId: string) => waitUntil(async () => levelRaiseList
  .parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
  .find((item) => item.task_id === taskId), 5000, 'card for ' + taskId);

const raiseCardsOf04c = async (taskId: string) => (await sql<{ id: string }>`select id from level_raises
  where tenant_id = ${tenantId} and task_id = ${taskId}`.execute(admin)).rows;

void test('24, 25: a staff request starts at its row (A1 for an assigner) and may raise to A2; only the asker sees and decides the card', async () => {
  const { team } = fixtures;
  const bridge = await rawBridge('carol');
  try {
    const asked = await askStaff04c('carol', team, '[04c] 幫我改檔案 ' + run);
    assert.equal(asked.handoff.entry, undefined);
    const claimed = await claim(bridge.token, asked.id);
    assert.equal(claimed.action_level, 'A1', 'a staff request without a level starts at entryCeiling(staff, assign)');

    // Never above A2; the A2 action before the card is refused.
    assert.deepEqual(await events(bridge.token, asked.id, [{ type: 'level_raise_request', to_level: 'A3', reason: '寄信' }]),
      [{ index: 0, outcome: 'denied' }]);
    assert.deepEqual(await events(bridge.token, asked.id, [{ type: 'action_request', level: 'A2', action: 'file.write', detail: 'a.md' }]),
      [{ index: 0, outcome: 'denied' }]);
    assert.deepEqual(await events(bridge.token, asked.id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改檔案' }]),
      [{ index: 0, outcome: 'pending' }]);
    const card = await pendingRaiseCard04c(asked.id);
    assert.equal(card.from_level, 'A1');
    assert.equal(card.to_level, 'A2');
    assert.deepEqual(auditFor(card.id).find((entry) => entry.action === 'level_raise.requested')?.metadata,
      { task_id: asked.id, from_level: 'A1', to_level: 'A2' });

    // The agent owner and everyone else: no card, no decision, nothing audited.
    assert.ok(!levelRaiseList.parse((await call('alice', api(dmApiPaths.levelRaises))).json).items.some((item) => item.id === card.id));
    const before = auditFor(card.id).length;
    for (const who of ['alice', 'erin', 'frank'] as const) {
      await expectError(call(who, api(dmApiPaths.decideLevelRaise(card.id)), { decision: 'approve' }), 404);
    }
    assert.equal(auditFor(card.id).length, before);

    const decided = await call('carol', api(dmApiPaths.decideLevelRaise(card.id)), { decision: 'approve' });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    assert.equal(levelRaiseRecord.parse(decided.json).status, 'approved');
    assert.deepEqual((await heartbeat(bridge.token, [asked.id])).level_raises,
      [{ task_id: asked.id, decision: 'approve', action_ceiling: 'A2' }]);
    assert.deepEqual(await events(bridge.token, asked.id, [{ type: 'action_request', level: 'A2', action: 'file.write', detail: 'a.md' }]),
      [{ index: 0, outcome: 'allowed' }]);

    assert.deepEqual(await events(bridge.token, asked.id, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '週報' }]),
      [{ index: 0, outcome: 'denied' }]);
    await complete(bridge.token, asked.id, '改好了');
  } finally {
    await bridge.retire();
  }
});

void test('24: a staff request that names A0 stays at A0; the staff row never lifts a given level', async () => {
  const bridge = await rawBridge('carol');
  try {
    // Carol may assign the team agent, so a request without a level would start at A1; she asks for A0 on purpose.
    const asked = await askStaff04c('carol', fixtures.team, '[04c A0] 只看不改 ' + run, { action_level: 'A0' });
    assert.equal(asked.handoff.action_level, 'A0');
    assert.equal((await claim(bridge.token, asked.id)).action_level, 'A0', 'a given A0 is used as given, not the default A1');
    await complete(bridge.token, asked.id, '看過了');
  } finally {
    await bridge.retire();
  }
});

void test('27: a direct request at A3 still waits for an approval card before each A3 action', async () => {
  const bridge = await rawBridge('alice');
  try {
    const asked = await askStaff04c('alice', fixtures.alicesOwn, '[04c A3] 寄出週報 ' + run, { action_level: 'A3' });
    assert.equal((await claim(bridge.token, asked.id)).action_level, 'A3');
    const answered = await events(bridge.token, asked.id, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '週報' }]);
    const approval = await waitUntil(async () => {
      const list = (await call('alice', '/approvals?status=pending')).json as { items: { id: string; task_id: string }[] };
      return list.items.find((item) => item.task_id === asked.id);
    }, 5000, 'A3 card');
    assert.deepEqual(answered, [{ index: 0, outcome: 'pending', approval_id: approval.id }]);
    assert.equal((await call('alice', '/approvals/' + approval.id, { decision: 'reject' })).status, 200);
  } finally {
    await bridge.retire();
  }
});

void test('26: a channel @, a schedule run and a handoff child cannot ask to raise', async () => {
  const { team } = fixtures;
  const bridge = await rawBridge('carol');
  try {
    // Each case is a task that would get a card if it were a person's root task (the staff case above), changed
    // before the claim into the entry under test. One at a time: a claim takes the oldest queued task.
    const tried = async (label: string, id: string) => {
      await claim(bridge.token, id);
      assert.deepEqual(await events(bridge.token, id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改檔案' }]),
        [{ index: 0, outcome: 'denied' }], label);
      assert.deepEqual(await raiseCardsOf04c(id), [], label + ': no card');
      await complete(bridge.token, id, '好');
    };

    const channel = await askStaff04c('carol', team, '[04c 頻道] ' + run);
    const entry = { kind: 'channel', channel_id: 'chn_' + randomUUID(), topic: 'general', message_id: 'msg_' + randomUUID() };
    await sql`update handoffs set body = jsonb_set(body, '{entry}', ${JSON.stringify(entry)}::jsonb)
      where tenant_id = ${tenantId} and id = (select handoff_id from agent_tasks where id = ${channel.id})`.execute(admin);
    await tried('channel', channel.id);

    // A schedule run carries an agent_dm entry; only its origin tells it apart.
    const scheduled = await send('carol', team.id, '[04c 排程] ' + run);
    await sql`update agent_tasks set origin = 'schedule' where tenant_id = ${tenantId} and id = ${scheduled.task.id}`.execute(admin);
    await tried('schedule', scheduled.task.id);

    const parent = await askStaff04c('carol', team, '[04c 上層] ' + run);
    await claim(bridge.token, parent.id);
    await complete(bridge.token, parent.id, '好');
    const child = await askStaff04c('carol', team, '[04c 子工作] ' + run);
    await sql`update handoffs set parent_task_id = ${parent.id}, body = jsonb_set(body, '{parent_task_id}', to_jsonb(${parent.id}::text))
      where tenant_id = ${tenantId} and id = (select handoff_id from agent_tasks where id = ${child.id})`.execute(admin);
    await tried('child', child.id);
  } finally {
    await bridge.retire();
  }
});

void test('a direct message keeps the documents its asker may read; the same task in a public channel is limited', async () => {
  const bridge = await rawBridge('carol');
  try {
    const room = await call('alice', '/channels', { name: unique('room'), visibility: 'public', member_ids: [] });
    assert.equal(room.status, 201, JSON.stringify(room.json));
    const channelId = channelRecord.parse(room.json).id;
    const sent = await send('carol', fixtures.team.id, '[dm documents] ' + run);
    const session = { tenantId, userId: people.carol.id };
    await withSession(db, session, async (tx) => {
      const row = await readTaskRow(tx, session, sent.task.id);
      assert.ok(row);
      assert.equal(await orchestrator.channelAudience(tx, session, row), null, 'only the asker reads the answer');
      assert.equal((await orchestrator.kbAudience(tx, session, row))?.docs ?? null, null, 'no list of documents to keep to');
      const entry = { kind: 'channel' as const, channel_id: channelId, topic: 'general', message_id: 'msg_' + randomUUID() };
      const inChannel = { ...row, handoff: { ...row.handoff, entry } };
      assert.ok((await orchestrator.channelAudience(tx, session, inChannel))?.docs instanceof Set, 'the whole company reads the answer');
      assert.ok((await orchestrator.kbAudience(tx, session, inChannel))?.docs instanceof Set);
    });
    await claim(bridge.token, sent.task.id);
    await complete(bridge.token, sent.task.id, '好');
  } finally {
    await bridge.retire();
  }
});

void test('28: a raise approved before the asker lost assign does not let A2 run', async () => {
  const shared = fixtures.team;
  const grants = (carol: 'assign' | 'ask') => ({ grants: [
    { subject: 'user', user_id: people.carol.id, level: carol }, { subject: 'user', user_id: people.gina.id, level: 'ask' },
  ] });
  const bridge = await rawBridge('carol');
  try {
    const asked = await askStaff04c('carol', shared, '[04c 降級] ' + run, { action_level: 'A0' });
    await claim(bridge.token, asked.id);
    assert.deepEqual(await events(bridge.token, asked.id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改檔案' }]),
      [{ index: 0, outcome: 'pending' }]);
    const card = await pendingRaiseCard04c(asked.id);
    assert.equal((await call('carol', api(dmApiPaths.decideLevelRaise(card.id)), { decision: 'approve' })).status, 200);
    assert.deepEqual((await heartbeat(bridge.token, [asked.id])).level_raises,
      [{ task_id: asked.id, decision: 'approve', action_ceiling: 'A2' }]);

    const lowered = await call('alice', '/agents/' + shared.id, grants('ask'), 'PATCH');
    assert.equal(lowered.status, 200, JSON.stringify(lowered.json));
    await settled(admin, tenantId);
    assert.deepEqual(await events(bridge.token, asked.id, [{ type: 'action_request', level: 'A2', action: 'file.write', detail: 'a.md' }]),
      [{ index: 0, outcome: 'denied' }]);
  } finally {
    const restored = await call('alice', '/agents/' + shared.id, grants('assign'), 'PATCH');
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    await settled(admin, tenantId);
    await bridge.retire();
  }
});

void test('28: a staff task at the automatic A1 is taken from the Bridge once the asker may only ask', async () => {
  const shared = fixtures.team;
  const grants = (carol: 'assign' | 'ask') => ({ grants: [
    { subject: 'user', user_id: people.carol.id, level: carol }, { subject: 'user', user_id: people.gina.id, level: 'ask' },
  ] });
  const bridge = await rawBridge('carol');
  try {
    const asked = await askStaff04c('carol', shared, '[04c 自動降級] ' + run);
    assert.equal((await claim(bridge.token, asked.id)).action_level, 'A1');
    assert.equal((await call('alice', '/agents/' + shared.id, grants('ask'), 'PATCH')).status, 200);
    await settled(admin, tenantId);
    const refused = await bridgeCall(bridge.token, '/tasks/' + asked.id + '/events',
      { events: [{ type: 'action_request', level: 'A1', action: 'note.write', detail: 'a' }] });
    assert.equal(refused.status, 403, JSON.stringify(refused.json));
  } finally {
    const restored = await call('alice', '/agents/' + shared.id, grants('assign'), 'PATCH');
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    await settled(admin, tenantId);
    await bridge.retire();
  }
});


const conversationsOf = async (who: Who) => {
  const { status, json } = await call(who, api(sidebarApiPaths.conversations));
  assert.equal(status, 200, JSON.stringify(json));
  return agentConversationList.parse(json).items;
};
const readTo = (who: Who, agentId: string, messageId?: string) =>
  call(who, api(sidebarApiPaths.conversationRead(agentId)), messageId ? { message_id: messageId } : {});
const staffIdOf = async (who: Who) => (await sql<{ id: string }>`select id from agents where tenant_id = ${tenantId}
  and owner_id = ${people[who].id} and kind = 'staff'`.execute(admin)).rows[0]?.id ?? '';
const say = (who: Who, id: string, role: 'user' | 'staff', body: string, agentId: string | null) =>
  sql`insert into staff_messages (id, tenant_id, owner_id, role, body, agent_id)
    values (${id}, ${tenantId}, ${people[who].id}, ${role}, ${body}, ${agentId})`.execute(admin);

void test('the Agent list has a masked preview and the unread replies of each usable thread; reading moves forward only', async () => {
  const tag = 'CONV-' + run;
  const own = await agent('erin', 'personal');
  const staffId = await staffIdOf('erin');
  // A reply naming an Agent erin cannot use, long enough to be cut.
  const long = '交接給 ' + mention(fixtures.alicesOwn) + '，\n\n' + mention(own) + ' 繼續 ' + tag + ' ' + '很長的回覆'.repeat(30);
  await say('erin', 'stm_c1_' + run, 'user', '問一下 ' + tag, own.id);
  await say('erin', 'stm_c2_' + run, 'staff', '第一則回覆 ' + tag, own.id);
  await say('erin', 'stm_c3_' + run, 'staff', long, own.id);
  await say('erin', 'stm_c4_' + run, 'user', '我的追問 ' + tag, own.id);
  // History with an Agent erin cannot use (alice's personal one): no entry, no number, no text.
  await say('erin', 'stm_c5_' + run, 'staff', 'HIDDEN-' + tag, fixtures.alicesOwn.id);

  const list = await conversationsOf('erin');
  assert.equal(list[0]?.agent_id, staffId, 'the 幕僚 first');
  assert.equal(list[0]?.staff, true);
  assert.ok(list.slice(1).every((entry) => !entry.staff));
  const entry = list.find((item) => item.agent_id === own.id);
  assert.ok(entry, JSON.stringify(list));
  // The last message is erin's own follow-up; her own messages never count as unread.
  assert.deepEqual([entry.last_message?.id, entry.last_message?.role, entry.unread, entry.unread_more],
    ['stm_c4_' + run, 'user', 2, false]);
  const text = JSON.stringify(list);
  assert.ok(!text.includes(fixtures.alicesOwn.id) && !text.includes(fixtures.alicesOwn.name) && !text.includes('HIDDEN-' + tag), text);
  assert.ok(!list.some((item) => item.agent_id === fixtures.alicesOwn.id));

  // Read up to the long reply: its preview is the DM history's masked text, folded and cut at 80 characters.
  const read = await readTo('erin', own.id, 'stm_c3_' + run);
  assert.equal(read.status, 200, JSON.stringify(read.json));
  assert.equal(agentConversationRecord.parse(read.json).unread, 0);
  const shown = ((await call('erin', api(dmApiPaths.messages(own.id)) + '?limit=50')).json as { items: { id: string; body: string }[] })
    .items.find((item) => item.id === 'stm_c3_' + run);
  assert.ok(shown);
  assert.ok(shown.body.includes(hiddenAgentMention) && !shown.body.includes(fixtures.alicesOwn.id));
  await say('erin', 'stm_c6_' + run, 'staff', long, own.id);
  const after = (await conversationsOf('erin')).find((item) => item.agent_id === own.id);
  assert.equal(after?.last_message?.preview, conversationPreview(shown.body));
  assert.ok(after.last_message.preview.startsWith('交接給 ' + hiddenAgentMention + '， @' + own.name + ' 繼續'), after.last_message.preview);
  assert.equal(after.last_message.preview.length, agentConversationPreviewMax + 1);
  // Emoji count by string length, as the contract does, and are never cut in half.
  const family = '👩‍👩‍👧';
  assert.equal(conversationPreview(family.repeat(50)), family.repeat(Math.floor(agentConversationPreviewMax / family.length)) + '…');
  assert.equal(after.unread, 1);

  // Backwards changes nothing; without an id, everything is read.
  assert.equal(agentConversationRecord.parse((await readTo('erin', own.id, 'stm_c2_' + run)).json).unread, 1);
  assert.equal(agentConversationRecord.parse((await readTo('erin', own.id)).json).unread, 0);
  assert.equal(agentConversationRecord.parse((await readTo('erin', own.id, 'stm_c2_' + run)).json).unread, 0, 'never back');

  // A message of another thread or another person, a hidden or missing Agent, another person's 幕僚: the same 404, nothing written.
  const before = (await sql`select agent_id, last_read_seq from agent_read_positions where tenant_id = ${tenantId}
    and user_id = ${people.erin.id} order by agent_id`.execute(admin)).rows;
  await say('erin', 'stm_c7_' + run, 'staff', '幕僚說 ' + tag, null);
  await say('carol', 'stm_c8_' + run, 'staff', '卡蘿的 ' + tag, fixtures.carolsOwn.id);
  for (const [agentId, messageId] of [[own.id, 'stm_c7_' + run], [own.id, 'stm_c5_' + run], [own.id, 'stm_c8_' + run],
    [fixtures.alicesOwn.id, undefined], [fixtures.alicesOwn.id, 'stm_c5_' + run], ['agt_missing_' + run, undefined],
    [await staffIdOf('carol'), undefined], [staffId, 'stm_c2_' + run]] as const) {
    await expectError(readTo('erin', agentId, messageId), 404);
  }
  await expectError(readTo('erin', own.id, 'not-a-message'), 400);
  assert.deepEqual((await sql`select agent_id, last_read_seq from agent_read_positions where tenant_id = ${tenantId}
    and user_id = ${people.erin.id} order by agent_id`.execute(admin)).rows, before);

  // Over 99 unread replies: 99 and 「more」.
  await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, agent_id)
    select 'stm_c9_' || ${run} || '_' || n, ${tenantId}, ${people.erin.id}, 'staff', '多 ' || n, ${own.id}
    from generate_series(1, 100) n`.execute(admin);
  const many = (await conversationsOf('erin')).find((item) => item.agent_id === own.id);
  assert.deepEqual([many?.unread, many?.unread_more], [agentConversationUnreadMax, true]);
  // The 幕僚 thread counts its own replies (stm_c7) and moves its own position.
  const staffEntry = agentConversationRecord.parse((await readTo('erin', staffId, 'stm_c7_' + run)).json);
  assert.deepEqual([staffEntry.agent_id, staffEntry.staff, staffEntry.unread, staffEntry.last_message?.id], [staffId, true, 0, 'stm_c7_' + run]);
});

void test('list changes reach only sockets of the reader, and a reply still streaming is never the preview', async () => {
  const tag = 'LIVE-' + run;
  const own = await agent('erin', 'personal');
  const bridge = await rawBridge('erin');
  const mine = connect('erin');
  const second = connect('erin');
  const other = connect('carol');
  await Promise.all([mine.ready, second.ready, other.ready]);
  const changed = (frames: typeof mine.frames, check: (entry: AgentConversation) => boolean) =>
    frames.some((frame) => frame.type === 'agent_conversation.changed' && frame.conversation.agent_id === own.id && check(frame.conversation));
  try {
    const sent = await send('erin', own.id, '請整理 ' + tag);
    await claim(bridge.token, sent.task.id);
    await events(bridge.token, sent.task.id, [{ type: 'text_delta', text: 'PARTIAL-' + tag + '。' }]);
    await waitUntil(() => mine.frames.some((frame) => frame.type === 'task.text_delta' && frame.task_id === sent.task.id) ? true : undefined,
      5000, 'piece pushed');
    const streaming = JSON.stringify(await conversationsOf('erin'));
    assert.ok(!streaming.includes('PARTIAL-' + tag), streaming);

    // The finished reply: one entry change on each of erin's sockets, unread 1, the reply as preview.
    await complete(bridge.token, sent.task.id, 'DONE-' + tag);
    for (const socket of [mine, second]) {
      await waitUntil(() => changed(socket.frames, (entry) => entry.last_message?.preview === 'DONE-' + tag && entry.unread >= 1)
        ? true : undefined, 5000, 'reply entry pushed');
    }
    const done = (await conversationsOf('erin')).find((item) => item.agent_id === own.id);
    assert.equal(done?.last_message?.preview, 'DONE-' + tag);

    // Reading on one device moves the other one too.
    assert.equal((await readTo('erin', own.id)).status, 200);
    await waitUntil(() => changed(second.frames, (entry) => entry.unread === 0) ? true : undefined, 5000, 'read pushed');
    await sleep(300);
    assert.ok(!other.frames.some((frame) => frame.type === 'agent_conversation.changed'), 'carol gets nothing of erin\'s');
    assert.ok(!JSON.stringify(other.frames).includes(tag));
  } finally {
    await bridge.retire();
  }
});

void test('a removal replaces the preview on open Agent lists of the asker, and tells nobody else', async () => {
  const tag = 'REMOVED-' + run;
  const own = await agent('erin', 'personal');
  const staffId = await staffIdOf('erin');
  const made = await call('alice', '/channels', { name: unique('s6p-205-removal'), visibility: 'public', member_ids: [people.erin.id] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const room = channelRecord.parse(made.json);
  const posted = await call('erin', '/channels/' + room.id + '/messages', { topic: 'general', body: tag });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const message = messageRecord.parse(posted.json);
  // A finished task the message started, as channel dispatch writes it, with a notice quoting its title last in the
  // 幕僚 thread and in one Agent thread. Finished: the removal leaves no new notice, so nothing else is pushed.
  const taskId = 'tsk_rm_' + run;
  await admin.transaction().execute(async (tx) => {
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_rm_' + run}, ${tenantId}, ${people.erin.id}, ${staffId}, 1, ${JSON.stringify({
        task: { title: tag, instructions: tag, expected_output: '' },
        entry: { kind: 'channel', channel_id: room.id, topic: 'general', message_id: message.id },
        context: { message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id)
      values (${taskId}, ${tenantId}, ${'hnd_rm_' + run}, ${staffId}, ${people.erin.id}, 'succeeded', 'bridge', 'internal', ${'req_rm_' + run})`.execute(tx);
    for (const agentId of [null, own.id]) {
      await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, task_id, agent_id)
        values (${'stm_rm_' + (agentId ? 'own_' : 'staff_') + run}, ${tenantId}, ${people.erin.id}, 'staff',
          ${'Agent 完成了「' + tag + '」。'}, ${taskId}, ${agentId})`.execute(tx);
    }
  });
  const before = await conversationsOf('erin');
  for (const id of [staffId, own.id]) {
    assert.equal(before.find((item) => item.agent_id === id)?.last_message?.preview, 'Agent 完成了「' + tag + '」。');
  }
  const mine = connect('erin');
  // Alice asks for the removal and Bob confirms it; Frank is a bystander (Carol is at her socket limit by now).
  const others = [connect('frank'), connect('alice'), connect('bob')];
  await Promise.all([mine, ...others].map((socket) => socket.ready));
  const entries = (frames: typeof mine.frames) => frames.flatMap((frame) => frame.type === 'agent_conversation.changed' ? [frame.conversation] : []);

  const request = messageRemovalRecord.parse((await call('alice', '/messages/' + message.id + '/removal', { reason: 'credential' })).json);
  assert.equal(request.status, 'pending');
  const decided = messageRemovalRecord.parse((await call('bob', '/message-removals/' + request.id + '/decision', { decision: 'confirm' })).json);
  assert.equal(decided.status, 'removed');
  for (const id of [staffId, own.id]) {
    const entry = await waitUntil(() => entries(mine.frames).find((item) => item.agent_id === id), 5000, 'rewritten entry pushed');
    assert.equal(entry.last_message?.preview, 'Agent 完成了「已由管理員移除」。');
    assert.deepEqual(entry, (await conversationsOf('erin')).find((item) => item.agent_id === id));
  }
  await sleep(300);
  assert.ok(!JSON.stringify(entries(mine.frames)).includes(tag));
  for (const socket of others) {
    assert.ok(!entries(socket.frames).some((item) => item.agent_id === staffId || item.agent_id === own.id));
  }
});

void test('a removed output replaces the preview on open Agent lists of the asker, and tells nobody else', async () => {
  const tag = 'OUTPUT-' + run;
  const own = await agent('erin', 'personal');
  const taskId = 'tsk_out_' + run;
  // A finished 1:1 task, as dispatch writes it, with its answer last in the Agent's thread.
  await admin.transaction().execute(async (tx) => {
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
      values (${'hnd_out_' + run}, ${tenantId}, ${people.erin.id}, ${own.id}, 1, ${JSON.stringify({
        task: { title: '整理', instructions: '整理', expected_output: '' }, entry: { kind: 'dm' },
        context: { message_ids: [], source_ids: [] },
      })}::jsonb)`.execute(tx);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level, request_id, summary, result)
      values (${taskId}, ${tenantId}, ${'hnd_out_' + run}, ${own.id}, ${people.erin.id}, 'succeeded', 'bridge', 'internal',
        ${'req_out_' + run}, ${tag}, ${tag})`.execute(tx);
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, task_id, agent_id)
      values (${'stm_out_' + run}, ${tenantId}, ${people.erin.id}, 'staff', ${tag}, ${taskId}, ${own.id})`.execute(tx);
  });
  assert.equal((await conversationsOf('erin')).find((item) => item.agent_id === own.id)?.last_message?.preview, tag);
  const mine = connect('erin');
  // Alice is the core member who removes it; Frank is a bystander.
  const others = [connect('frank'), connect('alice')];
  await Promise.all([mine, ...others].map((socket) => socket.ready));
  const entries = (frames: typeof mine.frames) => frames.flatMap((frame) => frame.type === 'agent_conversation.changed' ? [frame.conversation] : []);

  const removed = await call('alice', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
  assert.ok(removed.status < 300, JSON.stringify(removed.json));
  const entry = await waitUntil(() => entries(mine.frames).find((item) => item.agent_id === own.id), 5000, 'rewritten entry pushed');
  assert.equal(entry.last_message?.preview, '已由管理員移除');
  await sleep(300);
  assert.ok(!JSON.stringify(entries(mine.frames)).includes(tag));
  for (const socket of others) assert.ok(!entries(socket.frames).some((item) => item.agent_id === own.id));
});
