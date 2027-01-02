import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { sql } from 'kysely';
import { maskedText } from '@brain-ripple/audit';
import {
  bridgeNotMemberError, bridgePairResult, bridgePaths, claimResponse, eventsResponse, heartbeatRequest, heartbeatResponse,
} from '@brain-ripple/contracts/bridge';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { channelRecord, chatApiError } from '@brain-ripple/contracts/chat';
import { dmApiPaths, instructionResult, levelRaiseList } from '@brain-ripple/contracts/dm';
import { kbSearchResult } from '@brain-ripple/contracts/kb';
import { scheduleApiPaths, scheduleRecord, scheduleRun, webhookTokenResult } from '@brain-ripple/contracts/schedules';
import { tableDetail, tableQaPage } from '@brain-ripple/contracts/tables';
import { createApp } from '../src/app.ts';
import type { AuditInput } from '../src/audit-port.ts';
import { withSession, withSystemTenant } from '../src/db.ts';
import { ExtractorRegistry, kbExtractor, urlExtractor } from '../src/extractors.ts';
import { KbAnswer } from '../src/kb-answer.ts';
import type { KbHit } from '../src/kb-answer.ts';
import { heartbeatLocalKey, localKey } from '../src/local-scope.ts';
import { kbPendingNotice, readTaskRow, toTask } from '../src/orchestration.ts';
import { summaryOnCard } from '../src/takeover-lines.ts';
import {
  db, admin, tenantId, run, people, audited, orchestrator, api, call, bridgeCall, expectError, waitUntil, agent,
  base, send, task, settle, personal, both, rawBridge, claim, events, heartbeat, completeOk, complete, mockBridge,
  fixtures, access, auditFor, card, recordingAudit, relaxed, resolveSession, scope, sync, unique,
} from './dm-world.ts';
import { settled } from './fga-test.ts';
import { openSpaces } from './kb-space-fixture.ts';

void test('a private request and its dispatch candidates go only to the Bridge paired by the asker', async (t) => {
  const owner = await rawBridge('carol');
  t.after(() => owner.retire());
  const other = await rawBridge('alice');
  t.after(() => other.retire());
  const candidate = await agent('carol', 'personal');
  const body = unique('private request');
  const sent = await send('carol', fixtures.carolsOwn.id, body);
  const otherClaim = await bridgeCall(other.token, '/claim', {});
  assert.equal(otherClaim.status, 200);
  assert.deepEqual(otherClaim.json, { task: null });

  const given = await claim(owner.token, sent.task.id);
  assert.ok(given.prompt.includes(body));
  const targets = given.dispatch_targets;
  assert.ok(targets);
  const candidates = targets.items.map((item) => item.id);
  assert.ok(candidates.includes(candidate.id));
  assert.ok(!candidates.includes(fixtures.alicesOwn.id));
  await complete(owner.token, sent.task.id, 'Done');
});

void test('a key kept in a private request reaches the asker\'s own Bridge masked, with the words around it', async (t) => {
  const bridge = await rawBridge('carol');
  t.after(() => bridge.retire());
  const sent = await send('carol', fixtures.carolsOwn.id, unique('settings'));
  // Made up, and built here so no file holds a whole key.
  const key = 'AKIA' + 'Q7'.repeat(8);
  await sql`update handoffs h set body = jsonb_set(h.body, '{task,instructions}', to_jsonb(${'前面 ' + key + ' 後面'}::text)) from agent_tasks t
    where h.tenant_id = ${tenantId} and t.tenant_id = h.tenant_id and t.handoff_id = h.id and t.id = ${sent.task.id}`.execute(admin);

  const given = await claim(bridge.token, sent.task.id);
  assert.ok(!given.prompt.includes(key), 'the key was handed over');
  assert.ok(given.prompt.includes('前面 ' + maskedText + ' 後面'), given.prompt);
  await complete(bridge.token, sent.task.id, 'Done');
});

// ---- 停止、補充指示 -------------------------------------------------------------------------------

void test('stop ends a running DM task within 1 s; a 補充指示 reaches a running Claude task in the same run', async (t) => {
  const agentId = fixtures.carolsOwn.id;
  // What the Bridge is told and what it reports, so the 1 s bound times the Bridge and not a loaded machine. Watched
  // from before the Bridge starts: a heartbeat sent before the stop may be the one answered with the cancel.
  let watched = '';
  const seen = { stopAnswered: false, beatsWithoutCancel: 0, toldAt: 0, reportedAt: 0, reported: '' };
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (watched && url.endsWith(bridgePaths.complete(watched))) {
      seen.reportedAt = performance.now();
      seen.reported = (JSON.parse(init?.body as string) as { status: string }).status;
    }
    const sentAfterStop = seen.stopAnswered;
    const response = await realFetch(input, init);
    if (url.endsWith(bridgePaths.heartbeat) && response.ok) {
      const holds = heartbeatRequest.parse(JSON.parse(init?.body as string)).running_task_ids.includes(watched);
      if (heartbeatResponse.parse(await response.clone().json()).cancel_task_ids.includes(watched)) seen.toldAt ||= performance.now();
      else if (holds && sentAfterStop) seen.beatsWithoutCancel += 1;
    }
    return response;
  });
  // One step of 60 s: within this test only the cancel can end the run.
  const held = await mockBridge('carol', { slowSteps: 1, slowStepMs: 60_000 });
  // A Bridge left running by a failure here would claim the next tests' tasks.
  t.after(() => held.runtime.stop());
  const slow = await send('carol', agentId, '[慢] 整理一年的資料');
  watched = slow.task.id;
  await waitUntil(async () => (await task('carol', slow.task.id)).progress?.startsWith('假 Bridge 開始') ? true : undefined, 30_000, 'first step');

  const stopped = await call('carol', api(dmApiPaths.stop(slow.task.id)), {});
  seen.stopAnswered = true;
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  // The service ends the task in the stop request itself.
  assert.ok(['cancelled', 'stopped'].includes((await task('carol', slow.task.id)).status));
  await waitUntil(() => seen.reportedAt && !held.runtime.runningTaskIds().includes(slow.task.id) ? true : undefined, 30_000, 'Bridge stopped');
  assert.equal(seen.reported, 'stopped');
  assert.equal(seen.beatsWithoutCancel, 0, 'every heartbeat after the stop names the task');
  // 「停止後 1 秒內結束」: from the Bridge being told to its report.
  const took = seen.reportedAt - seen.toldAt;
  assert.ok(seen.toldAt, 'a heartbeat told the Bridge to cancel');
  assert.ok(took < 1000, 'reported ' + String(Math.round(took)) + ' ms after the cancel');
  await held.retire();

  const mock = await mockBridge('carol', { slowSteps: 40, slowStepMs: 100 });
  t.after(() => mock.runtime.stop());
  const work = await send('carol', agentId, '[慢] 寫週報');
  await waitUntil(async () => (await task('carol', work.task.id)).progress?.startsWith('慢工作') ? true : undefined, 30_000, 'steps');
  const added = await call('carol', api(dmApiPaths.instructions(work.task.id)), { body: '也列出預算' });
  assert.equal(added.status, 202, JSON.stringify(added.json));
  assert.equal(instructionResult.parse(added.json).delivery, 'live');
  // Only the asker may add one.
  await expectError(call('alice', api(dmApiPaths.instructions(work.task.id)), { body: '偷加' }), 404);
  const done = await settle('carol', work.task.id, ['succeeded'], 60_000);
  assert.ok(done.result?.includes('已收到補充指示：也列出預算'), done.result ?? '');
  await expectError(call('carol', api(dmApiPaths.instructions(work.task.id)), { body: '太晚了' }), 409);
  await mock.retire();
});

void test('Codex cannot take a 補充指示 mid-run: the run stops and starts again with it, and the thread says so', async () => {
  const agentId = fixtures.carolsOwn.id;
  const bridge = await rawBridge('carol', both);
  const sent = await send('carol', agentId, '整理需求');
  await claim(bridge.token, sent.task.id);
  // The runner names its first engine (silently; only a real switch is announced).
  await events(bridge.token, sent.task.id, [{ type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' }]);
  const added = instructionResult.parse((await call('carol', api(dmApiPaths.instructions(sent.task.id)), { body: '加上時程' })).json);
  assert.equal(added.delivery, 'restart');
  assert.ok(['queued', 'waiting_bridge'].includes(added.task.status), added.task.status);
  // The old run is told to stop; the same Bridge may claim again only once that run is gone.
  assert.ok((await heartbeat(bridge.token, [sent.task.id], both)).cancel_task_ids.includes(sent.task.id));
  assert.equal(claimResponse.parse((await bridgeCall(bridge.token, '/claim', {})).json).task, null);
  await heartbeat(bridge.token, [], both);
  const again = await claim(bridge.token, sent.task.id);
  assert.ok(again.prompt.includes('提問人在工作開始後的補充指示（依序）：\n1. 加上時程'), again.prompt);
  const thread = (await call('carol', api(dmApiPaths.messages(agentId)) + '?limit=20')).json as { items: { body: string }[] };
  assert.ok(thread.items.some((item) => item.body.includes('Codex 不能在執行中接收補充指示')));
  await complete(bridge.token, sent.task.id, '含時程');
  await bridge.retire();
});

void test('in a DM the asker reads that their running task may control their Mac; nobody else gets the field', async (t) => {
  // A Mac with the desktop app: it paired with a key, and its Computer Use switch is on.
  const paired = await call('carol', '/bridges', { device_name: '測試筆電 ' + run, desktop_key: randomBytes(32).toString('base64url') });
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const { bridge, token } = bridgePairResult.parse(paired.json);
  t.after(() => call('carol', '/bridges/' + bridge.id, undefined, 'DELETE'));
  const beat = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));

  const sent = await send('carol', fixtures.carolsOwn.id, '整理備忘錄');
  t.after(async () => {
    await call('carol', api(dmApiPaths.stop(sent.task.id)), {});
    // A stopped run holds up a new pairing for 10 more seconds; the tests after this one pair at once.
    await sql`update agent_tasks set finished_at = finished_at - interval '11 seconds' where id = ${sent.task.id}`.execute(admin);
  });
  assert.equal(sent.task.computer_use_possible, false, 'the answer to the message: it has not started');
  await claim(token, sent.task.id);
  assert.equal((await task('carol', sent.task.id)).computer_use_possible, true);
  const added = await call('carol', api(dmApiPaths.instructions(sent.task.id)), { body: '也列出日期' });
  assert.equal(added.status, 202, JSON.stringify(added.json));
  assert.equal(instructionResult.parse(added.json).task.computer_use_possible, true, 'the answer to a follow-up');

  // Bob is an admin: the task of someone else's DM is not his to read, and shown to him it would not have the field.
  await expectError(call('bob', '/tasks/' + sent.task.id), 404);
  const carol = { tenantId, userId: people.carol.id };
  const row = await withSession(db, carol, (tx) => readTaskRow(tx, carol, sent.task.id));
  assert.ok(row);
  assert.equal('computer_use_possible' in toTask(row, { userId: people.bob.id }), false);
});

void test('in a DM a takeover request opens a card for the asker; in work another Agent gave, it is refused and none opens', async (t) => {
  const paired = await call('carol', '/bridges', { device_name: unique('Mac'), desktop_key: randomBytes(32).toString('base64url') });
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const { bridge, token } = bridgePairResult.parse(paired.json);
  t.after(() => call('carol', '/bridges/' + bridge.id, undefined, 'DELETE'));
  const beat = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [], computer_use_enabled: true });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));
  const takeover = { type: 'takeover_request', reason: 'sign_in', site_origin: 'https://shop.example.test', note: '假資料：要登入' } as const;
  const workOf = async (id: string) =>
    (await sql<{ work_origin: string }>`select work_origin from agent_tasks where id = ${id}`.execute(admin)).rows[0]?.work_origin;
  const takeovers = async (id: string) =>
    (await sql<{ n: number }>`select count(*)::int as n from takeovers where task_id = ${id}`.execute(admin)).rows[0]?.n;

  for (const [work, outcome, reason, made] of [['agent_dm', 'pending', undefined, 1], ['a2a', 'denied', 'unattended', 0]] as const) {
    const { id } = (await send('carol', fixtures.carolsOwn.id, unique('幫我登入'))).task;
    await claim(token, id);
    if (work !== 'agent_dm') await sql`update agent_tasks set work_origin = ${work} where id = ${id}`.execute(admin);
    assert.equal(await workOf(id), work);
    const [result] = await events(token, id, [takeover]);
    assert.deepEqual([result.outcome, result.reason, 'takeover_id' in result], [outcome, reason, made === 1], work);
    assert.equal(await takeovers(id), made, work);
    assert.equal((await call('carol', '/tasks/' + id + '/cancel', {})).status, 200);
    // A cancelled run holds up a new pairing for 10 more seconds; the tests after this one pair at once.
    await sql`update agent_tasks set finished_at = finished_at - interval '11 seconds' where id = ${id}`.execute(admin);
  }
});


const pepper = 'test-pepper-' + run;
const taskFlags = async (id: string) => (await sql<{ claimed_local: boolean; local_touched: boolean }>`select claimed_local,
  local_touched from agent_tasks where id = ${id}`.execute(admin)).rows[0];
const localRefusals = (taskId: string) => audited.filter((entry) => entry.action === 'task.local_refused' && entry.objectId === taskId)
  .map((entry) => entry.metadata);

void test('a private request to an own Agent is not offered the tools that prepare changes to people, also where they are on', async (t) => {
  const withTools = createApp(db, resolveSession, recordingAudit, { agentAccess: access, rateLimits: relaxed(), orchestrator,
    bridgeTokenPepper: pepper, claimWaitMs: 500, staffChangeDrafts: true });
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  t.after(() => bridge.retire());
  const sent = await send('frank', own.id, unique('make somebody an admin'));
  const given = await waitUntil(async () => {
    const response = await withTools.request('/api/bridge/claim', { method: 'POST',
      headers: { authorization: 'Bearer ' + bridge.token, 'content-type': 'application/json' }, body: '{}' });
    const { task: claimed } = claimResponse.parse(await response.json());
    return claimed?.task_id === sent.task.id ? claimed : undefined;
  }, 10_000, 'claim ' + sent.task.id);
  assert.equal(given.change_drafts, undefined);
  await complete(bridge.token, sent.task.id, 'Done');
});

void test('K-2: local only for the asker\'s own agent in a DM on their own Bridge; schedules and channels never', async () => {
  const bridge = await rawBridge('carol');
  const mine = await send('carol', fixtures.carolsOwn.id, '整理我的資料夾');
  const claimed = await claim(bridge.token, mine.task.id);
  assert.equal(claimed.local, true);
  assert.equal(claimed.local_key, localKey(pepper, tenantId, people.carol.id));
  assert.match(claimed.local_key ?? '', /^lk_[0-9a-f]{32}$/);
  assert.notEqual(claimed.local_key, localKey(pepper, 'tnt_other', people.carol.id), 'keyed by user + workspace');
  assert.equal(claimed.attachment_retention_days, 365);
  assert.equal(claimed.local_agent, 'personal', 'S5d-02: folders marked 只給幕僚 are not for the personal agent');
  // The conversation: the latest 「＋ 新對話」 of this DM up to this request, else the agent.
  const start = (await sql<{ id: string }>`select id from staff_messages where owner_id = ${people.carol.id}
    and agent_id = ${fixtures.carolsOwn.id} and role = 'user' and context_start order by created_at desc, id desc limit 1`
    .execute(admin)).rows.at(0)?.id;
  assert.equal(claimed.conversation_id, start ?? fixtures.carolsOwn.id);
  assert.deepEqual(await taskFlags(mine.task.id), { claimed_local: true, local_touched: true },
    'sent local: true, so local_touched from now on (review #231 M-3)');
  await complete(bridge.token, mine.task.id, '好');
  const fresh = await send('carol', fixtures.carolsOwn.id, '重新開始', { conversation: 'new' });
  const freshClaim = await claim(bridge.token, fresh.task.id);
  assert.equal(freshClaim.conversation_id, fresh.message.id, '「＋ 新對話」 starts a new conversation');
  await complete(bridge.token, fresh.task.id, '好');

  // A company agent in the same DM screen: not local, no key.
  const company = await send('carol', fixtures.team.id, '公司的問題');
  const companyClaim = await claim(bridge.token, company.task.id);
  assert.equal(companyClaim.local, false);
  assert.equal(companyClaim.local_key, undefined);
  assert.equal(companyClaim.conversation_id, undefined);
  assert.equal(companyClaim.local_agent, undefined);
  assert.deepEqual(await taskFlags(company.task.id), { claimed_local: false, local_touched: false });
  await complete(bridge.token, company.task.id, '好');

  // A channel task on her own personal agent: not local.
  const session = { tenantId, userId: people.carol.id };
  const channelTask = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId: fixtures.carolsOwn.id, body: '頻道裡的工作', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: 'chn_s5d01a_' + run, topic: '測試', message_id: 'msg_s5d01a_' + run }, workOrigin: 'channel',
    context: { message_ids: [], source_ids: [] },
  }));
  assert.equal((await claim(bridge.token, channelTask.id)).local, false);
  await complete(bridge.token, channelTask.id, '好');

  // A scheduled run, even of her own personal agent on her own Bridge: not local (a company one even less).
  const schedule = async () => {
    const created = await call('carol', '/schedules', { agent_id: fixtures.carolsOwn.id, title: '測試排程', instructions: '做事',
      trigger: { kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return scheduleRecord.parse(created.json).id;
  };
  const testRun = async (scheduleId: string) => {
    const fired = await call('carol', '/schedules/' + scheduleId + '/test-run', {});
    assert.equal(fired.status, 202, JSON.stringify(fired.json));
    const taskId = scheduleRun.parse(fired.json).task_id;
    assert.ok(taskId);
    return taskId;
  };
  const scheduleId = await schedule();
  const scheduled = await testRun(scheduleId);
  assert.equal((await claim(bridge.token, scheduled)).local, false);
  assert.deepEqual(await taskFlags(scheduled), { claimed_local: false, local_touched: false });
  await complete(bridge.token, scheduled, '好');
  const waitingRun = await testRun(scheduleId);
  assert.equal((await call('carol', '/schedules/' + scheduleId, undefined, 'DELETE')).status, 204);
  assert.equal((await task('carol', waitingRun)).status, 'cancelled');
  const otherSchedule = await schedule();
  const orphan = await testRun(otherSchedule);
  await sql`delete from schedules where id = ${otherSchedule}`.execute(admin);
  assert.equal(Number((await sql<{ n: string }>`select count(*) as n from schedule_runs where schedule_id = ${otherSchedule}`
    .execute(admin)).rows[0]?.n), 0, 'its runs went with it');
  assert.equal((await claim(bridge.token, orphan)).local, false);
  await complete(bridge.token, orphan, '好');

  // Someone else's Bridge never gets her task at all.
  const other = await rawBridge('alice');
  const waiting = await send('carol', fixtures.carolsOwn.id, '只有我的 Bridge 能做');
  assert.deepEqual(claimResponse.parse((await bridgeCall(other.token, '/claim', {})).json).task, null);
  assert.equal((await claim(bridge.token, waiting.task.id)).local, true);
  await complete(bridge.token, waiting.task.id, '好');
  await other.retire();
  await bridge.retire();
});

void test('K-2: a scheduled run stays not local after its owner adds an instruction to it; their own message stays local', async (t) => {
  const bridge = await rawBridge('carol', both);
  t.after(() => bridge.retire());
  const agentId = fixtures.carolsOwn.id;
  const schedule = async (trigger: object) => {
    const created = await call('carol', '/schedules', { agent_id: agentId, title: unique('schedule'), instructions: '做事', trigger });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return scheduleRecord.parse(created.json).id;
  };
  const testRun = async () => {
    const id = await schedule({ kind: 'cron', cron: '0 9 * * 1', timezone: 'Asia/Taipei' });
    const fired = await call('carol', '/schedules/' + id + '/test-run', {});
    assert.equal(fired.status, 202, JSON.stringify(fired.json));
    return scheduleRun.parse(fired.json).task_id;
  };
  const webhookRun = async () => {
    const id = await schedule({ kind: 'webhook' });
    const issued = await call('carol', '/schedules/' + id + '/webhook-token', {});
    assert.equal(issued.status, 201);
    const fired = await fetch('http://' + base + scheduleApiPaths.hook(id), {
      method: 'POST', body: JSON.stringify({ note: '假資料' }),
      headers: { authorization: 'Bearer ' + webhookTokenResult.parse(issued.json).token, 'content-type': 'application/json' },
    });
    assert.equal(fired.status, 202);
    return (await sql<{ task_id: string }>`select task_id from schedule_runs where schedule_id = ${id}`.execute(admin)).rows[0]?.task_id;
  };
  const server = '7988408d7450371ae6708d6412e74bfd';
  // The added instruction is the owner's own message in this DM, under the run's request. A run on Codex starts again
  // with it, so the task is claimed a second time. Then the run asks for a call of an MCP tool nobody accepted.
  const claimedAgain = async (taskId: string, local: boolean) => {
    assert.equal((await claim(bridge.token, taskId)).local, local, 'before the instruction');
    await events(bridge.token, taskId, [{ type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' }]);
    const added = await call('carol', api(dmApiPaths.instructions(taskId)), { body: '也列出日期' });
    assert.equal(added.status, 202, JSON.stringify(added.json));
    assert.equal(instructionResult.parse(added.json).delivery, 'restart');
    const said = (await sql<{ n: number }>`select count(*)::int as n from staff_messages m join agent_tasks k
      on k.tenant_id = m.tenant_id and k.request_id = m.request_id where k.id = ${taskId} and m.role = 'user'
      and m.owner_id = ${people.carol.id} and m.agent_id = ${agentId} and m.body like '補充指示：%'`.execute(admin)).rows[0]?.n;
    assert.equal(said, 1, 'the instruction is a message of hers under the same request');
    await heartbeat(bridge.token, [], both);
    const again = await claim(bridge.token, taskId);
    const flags = await taskFlags(taskId);
    const [asked] = await events(bridge.token, taskId, [{
      type: 'action_request', level: 'A3', action: 'mcp.' + server + '.search', detail: '假資料',
      mcp: { server_key: server, tool: 'search', schema_hash: 'a'.repeat(64), args_sha256: 'b'.repeat(64), args_json: '{"query":"假資料"}' },
    }]);
    await complete(bridge.token, taskId, '好');
    return { local: again.local, key: again.local_key !== undefined, flags, outcome: asked.outcome, reason: asked.reason };
  };
  const scheduled: Record<string, Awaited<ReturnType<typeof claimedAgain>>> = {};
  for (const [name, start] of [['test run', testRun], ['webhook', webhookRun]] as const) {
    const taskId = await start();
    assert.ok(taskId, name);
    scheduled[name] = await claimedAgain(taskId, false);
  }
  // No reason: it is refused for not being local, before anything looks at the tool.
  const refused = { local: false, key: false, flags: { claimed_local: false, local_touched: false }, outcome: 'denied', reason: undefined };
  assert.deepEqual(scheduled, { 'test run': refused, webhook: refused });

  // The same steps on her own message: local, and the call is refused only because she never accepted the tool.
  const own = await send('carol', agentId, unique('my own question'));
  assert.deepEqual(await claimedAgain(own.task.id, true), { local: true, key: true,
    flags: { claimed_local: true, local_touched: true }, outcome: 'denied', reason: 'mcp_unknown_tool' });
});

void test('K-2: local_touched only on a local task; children inherit it; it goes to the asker\'s own agents only', async () => {
  const bridge = await rawBridge('carol');
  // Not claimed local (a company agent): local_touched is refused.
  const company = await send('carol', fixtures.team.id, '公司的工作');
  await claim(bridge.token, company.task.id);
  const step = { type: 'step', label: '讀資料夾' } as const;
  assert.equal((await bridgeCall(bridge.token, '/tasks/' + company.task.id + '/events', { events: [step], local_touched: true })).status, 400);
  assert.equal((await bridgeCall(bridge.token, '/tasks/' + company.task.id + '/complete',
    { ...completeOk, text: '好', summary: '好', local_touched: true })).status, 400);
  assert.equal((await taskFlags(company.task.id)).local_touched, false);
  await events(bridge.token, company.task.id, Array.from({ length: 50 }, () => ({ type: 'text', text: '字'.repeat(20_000) }) as const));
  await complete(bridge.token, company.task.id, '好');

  const second = await agent('carol', 'personal');
  const mine = await send('carol', fixtures.carolsOwn.id, '讀我的資料夾再交給別人');
  assert.equal((await claim(bridge.token, mine.task.id)).local, true);
  const handoff = (to: string) => ({ type: 'handoff_request', to_agent_id: to, title: '幫忙', instructions: '接著做', action_level: 'A0' });
  assert.equal((await taskFlags(mine.task.id)).local_touched, true);
  const marked = await bridgeCall(bridge.token, '/tasks/' + mine.task.id + '/events', {
    events: [handoff(fixtures.team.id), handoff(second.id)],
  });
  assert.equal(marked.status, 200, JSON.stringify(marked.json));
  const [toCompany, toOwn] = eventsResponse.parse(marked.json).results;
  assert.deepEqual([toCompany.outcome, toCompany.error_kind], ['denied', 'permission'], 'not to a company agent');
  assert.equal(toOwn.outcome, 'allowed', 'to her own personal agent');
  assert.equal((await taskFlags(mine.task.id)).local_touched, true);
  assert.equal((await taskFlags(toOwn.task_id ?? '')).local_touched, true, 'the child inherits it');
  assert.deepEqual(localRefusals(mine.task.id), [{ reason: 'handoff_other_agent' }], 'the refusal is audited: task id and reason only');
  // The Bridge may still report it (it can only set it); a later batch without the field keeps it.
  assert.equal((await bridgeCall(bridge.token, '/tasks/' + mine.task.id + '/events', { events: [step], local_touched: true })).status, 200);
  await events(bridge.token, mine.task.id, [step]);
  assert.equal((await taskFlags(mine.task.id)).local_touched, true);
  await complete(bridge.token, mine.task.id, '好');

  // Nothing of a local_touched task goes to a channel: the summary is refused and audited.
  const session = { tenantId, userId: people.carol.id };
  const channelTask = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
    agentId: fixtures.carolsOwn.id, body: '頻道裡的工作', requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
    entry: { kind: 'channel', channel_id: 'chn_s5d01a_' + run, topic: '測試', message_id: 'msg_s5d01a_b_' + run }, workOrigin: 'channel',
    context: { message_ids: [], source_ids: [] },
  }));
  await sql`update agent_tasks set local_touched = true where id = ${channelTask.id}`.execute(admin);
  const posted = async () => Number((await sql<{ n: string }>`select count(*) as n from messages where channel_id = ${'chn_s5d01a_' + run}`
    .execute(admin)).rows[0]?.n);
  await withSession(db, session, async (tx) => {
    const row = await readTaskRow(tx, session, channelTask.id);
    assert.ok(row);
    await orchestrator.channelSummary(tx, session, row, 'result');
    await orchestrator.runnerNotice(tx, session, row, '本機 AI 額度用完，工作等待額度。');
  });
  assert.equal(await posted(), 0);
  assert.deepEqual(localRefusals(channelTask.id), [{ reason: 'channel' }, { reason: 'channel' }]);
  await withSession(db, session, (tx) => sql`update agent_tasks set status = 'cancelled' where id = ${channelTask.id}`.execute(tx));
  await bridge.retire();
});

void test('a channel shows work given words of a run on local files only in fixed lines, and nothing of work that used local files', async () => {
  const bridge = await rawBridge('carol', both);
  const session = { tenantId, userId: people.carol.id };
  const asked = '整理丙家的報價';
  const result = '丙家的報價比上次高';
  /** Work asked in a public channel of its own runs at Carol's Bridge with `mark`, changes engine and ends: its lines there. */
  const lines = async (mark?: 'local_touched' | 'local_notes_read') => {
    const room = await call('alice', '/channels', { name: unique('報價'), visibility: 'public', member_ids: [people.carol.id] });
    assert.equal(room.status, 201, JSON.stringify(room.json));
    const channelId = channelRecord.parse(room.json).id;
    const work = await withSession(db, session, (tx) => orchestrator.dispatchDirect(tx, session, {
      agentId: fixtures.carolsOwn.id, body: asked, requestId: 'req_' + randomUUID(), actionLevel: 'A0', dataLevel: 'internal',
      entry: { kind: 'channel', channel_id: channelId, topic: '報價', message_id: 'msg_' + randomUUID() }, workOrigin: 'channel',
      context: { message_ids: [], source_ids: [] },
    }));
    await claim(bridge.token, work.id);
    if (mark) await sql`update agent_tasks set ${sql.ref(mark)} = true where id = ${work.id}`.execute(admin);
    await events(bridge.token, work.id, [{ type: 'engine_changed', engine: 'claude', account: 'personal', model: 'sonnet' },
      { type: 'engine_changed', engine: 'codex', account: 'personal', model: 'gpt-5.6-sol' }]);
    await complete(bridge.token, work.id, result);
    const { rows } = await sql<{ body: string; detail: string | null }>`select m.body, s.body as detail from messages m
      left join agent_summary_details s on s.tenant_id = m.tenant_id and s.message_id = m.id
      where m.tenant_id = ${tenantId} and m.channel_id = ${channelId} and m.kind = 'agent_summary' order by m.seq`.execute(admin);
    return { bodies: rows.map((row) => row.body), details: rows.map((row) => row.detail), refused: localRefusals(work.id) };
  };
  const notes = await lines('local_notes_read');
  assert.equal(notes.bodies.length, 2, JSON.stringify(notes.bodies));
  assert.equal(notes.bodies[0], '已改用 Codex。', 'the line of the engine change has fixed words');
  assert.ok(notes.bodies[1].endsWith(summaryOnCard), 'the result line says only where to look: ' + notes.bodies[1]);
  assert.deepEqual(notes.details, [null, null], 'no title or result under a line');
  assert.ok(notes.bodies.every((body) => !body.includes(asked) && !body.includes(result)));
  assert.deepEqual(notes.refused, []);
  const local = await lines('local_touched');
  assert.deepEqual(local, { bodies: [], details: [], refused: [{ reason: 'channel' }, { reason: 'channel' }] });
  const open = await lines();
  assert.equal(open.bodies.length, 2, JSON.stringify(open.bodies));
  assert.ok(open.details.some((detail) => detail?.includes(asked) && detail.includes(result)),
    'control: without a mark the result line has the title and the result');
  assert.ok(open.bodies.every((body) => !body.endsWith(summaryOnCard)));
  await bridge.retire();
});

void test('table_insert in a DM: a task claimed as local adds rows to a personal table of its asker only', async (t) => {
  const bridge = await rawBridge('carol');
  // Both tables are Carol's and at the level of her tasks, so she may add rows to either herself.
  const tableOf = async (scope: 'tenant' | 'personal') => {
    const made = await call('carol', '/tables', { name: unique('共用表'), data_level: 'internal', scope,
      columns: [{ name: '備註', kind: 'text', position: 0 }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const table = tableDetail.parse(made.json);
    t.after(() => call('carol', '/tables/' + table.id, { archived: true }, 'PATCH'));
    const row = { [table.columns[0]?.id ?? '']: '假資料' };
    const stored = async () => (await sql<{ cells: unknown }>`select cells from data_table_rows
      where tenant_id = ${tenantId} and table_id = ${table.id}`.execute(admin)).rows.map((found) => found.cells);
    return { id: table.id, row, stored };
  };
  type Table = Awaited<ReturnType<typeof tableOf>>;
  /** Carol asks this agent in a DM, her Bridge claims the task, and she approves A2 for it, which a write needs. */
  const taskOf = async (agentId: string) => {
    const { id } = (await send('carol', agentId, '整理共用表', { conversation: 'new' })).task;
    const claimed = await claim(bridge.token, id);
    assert.equal(claimed.data_level, 'internal');
    assert.deepEqual(await events(bridge.token, id, [{ type: 'level_raise_request', to_level: 'A2', reason: '要寫入資料表' }]),
      [{ index: 0, outcome: 'pending' }]);
    const raise = levelRaiseList.parse((await call('carol', api(dmApiPaths.levelRaises) + '?status=pending')).json).items
      .find((item) => item.task_id === id);
    assert.ok(raise, 'the card for A2');
    const decided = await call('carol', api(dmApiPaths.decideLevelRaise(raise.id)), { decision: 'approve' });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    const marks = (await sql<{ local_touched: boolean; limited_touched: boolean }>`select local_touched, limited_touched
      from agent_tasks where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows[0];
    const insert = (table: Table) => bridgeCall(bridge.token, '/tasks/' + id + '/tables/' + table.id + '/rows', { rows: [table.row] });
    return { id, local: claimed.local, marks, insert };
  };
  const company = await tableOf('tenant');
  const own = await tableOf('personal');

  const mine = await taskOf((await agent('carol', 'personal')).id);
  assert.equal(mine.local, true);
  assert.deepEqual(mine.marks, { local_touched: true, limited_touched: false }, 'the claim marked it; the test sets no mark');
  const refused = await mine.insert(company);
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal((refused.json as { error: { code: string } }).error.code, 'personal_only');
  assert.deepEqual(await company.stored(), [], 'no row in the company-wide table');
  const added = await mine.insert(own);
  assert.equal(added.status, 201, JSON.stringify(added.json));
  assert.deepEqual(await own.stored(), [own.row]);
  await complete(bridge.token, mine.id, '整理好了');

  // Control: the same question, table and row in a task that was not claimed as local.
  const control = await taskOf(fixtures.team.id);
  assert.equal(control.local, false);
  assert.deepEqual(control.marks, { local_touched: false, limited_touched: false });
  const allowed = await control.insert(company);
  assert.equal(allowed.status, 201, JSON.stringify(allowed.json));
  assert.deepEqual(await company.stored(), [company.row]);
  await complete(bridge.token, control.id, '整理好了');
  await bridge.retire();
});

void test('a task below what its conversation read gets a new session', async () => {
  const bridge = await rawBridge('frank');
  const own = await agent('frank', 'personal');
  const say = async (body: string, extra: object = {}, level?: 'confidential') => {
    const sent = await send('frank', own.id, body, extra);
    // A confidential turn (as if it read a confidential source): the level the claim and later turns see.
    if (level) await sql`update agent_tasks set data_level = ${level} where id = ${sent.task.id}`.execute(admin);
    const claimed = await claim(bridge.token, sent.task.id);
    assert.equal(claimed.local, true);
    await complete(bridge.token, sent.task.id, '好');
    return { message: sent.message.id, conversation: claimed.conversation_id };
  };
  // Frank (inner) talks at confidential, then asks at a lower level: the session that read confidential is not resumed.
  const high = await say('機密的討論', { conversation: 'new' }, 'confidential');
  assert.equal(high.conversation, high.message);
  const same = await say('接著說');
  assert.equal(same.conversation, high.message, 'the same level continues the conversation');
  const low = await say('換個公開的問題', { advanced: { data_level: 'public' } });
  assert.equal(low.conversation, low.message, 'a lower level gets a session of its own');
  // Demoted to outer (reads up to internal): the confidential conversation is not resumed either.
  const demote = await call('alice', '/members/' + people.frank.id + '/tier', { tier: 'outer' }, 'PUT');
  assert.equal(demote.status, 200, JSON.stringify(demote.json));
  try {
    const after = await say('降級後再問');
    assert.equal(after.conversation, after.message);
  } finally {
    const restore = await call('alice', '/members/' + people.frank.id + '/tier', { tier: 'inner' }, 'PUT');
    assert.equal(restore.status, 200, JSON.stringify(restore.json));
  }
  // A new conversation at a level the asker may read continues as usual.
  const again = await say('重新開始', { conversation: 'new' });
  assert.equal(again.conversation, again.message);
  assert.equal((await say('繼續')).conversation, again.message);
  await bridge.retire();
});

void test('an Agent DM task never posts an Agent message in a channel', async () => {
  const bridge = await rawBridge('carol');
  try {
    const sent = await send('carol', fixtures.carolsOwn.id, '幫我問問 Alice 的 Agent');
    await claim(bridge.token, sent.task.id);
    assert.deepEqual(await events(bridge.token, sent.task.id, [{ type: 'agent_message', to_agent_ids: [fixtures.alicesOwn.id],
      body: '問題' }]), [{ index: 0, outcome: 'denied', error_kind: 'permission' }]);
    const posted = (await sql<{ id: string }>`select id from messages where task_id = ${sent.task.id}
      and kind = 'agent_message'`.execute(admin)).rows;
    assert.deepEqual(posted, []);
    await complete(bridge.token, sent.task.id, '好');
  } finally {
    await bridge.retire();
  }
});

void test('a heartbeat carries local_key for a local tier and only local_key_off for a guest', async () => {
  const bridge = await rawBridge('carol');
  const key = localKey(pepper, tenantId, people.carol.id);
  const keys = async () => {
    const { local_key, local_key_off } = await heartbeat(bridge.token, []);
    return { local_key, local_key_off };
  };
  const tier = (value: string) => sql`update member_tiers set tier = ${value}
    where tenant_id = ${tenantId} and user_id = ${people.carol.id}`.execute(admin);
  try {
    assert.deepEqual(await keys(), { local_key: key, local_key_off: undefined }, 'outer');
    await tier('guest');
    assert.deepEqual(await keys(), { local_key: undefined, local_key_off: key }, 'guest');
    await tier('inner');
    assert.deepEqual(await keys(), { local_key: key, local_key_off: undefined }, 'inner');
  } finally {
    await tier('outer');
    await bridge.retire();
  }
});

void test('K-3: the tier right now decides; a member who left gets BRIDGE_NOT_MEMBER with the key to forget', async () => {
  const bridge = await rawBridge('carol');
  // Outer → guest: the next claim is not local, so the Bridge does not resume.
  await sql`update member_tiers set tier = 'guest' where tenant_id = ${tenantId} and user_id = ${people.carol.id}`.execute(admin);
  try {
    const demoted = await send('carol', fixtures.carolsOwn.id, '降級後');
    const claimed = await claim(bridge.token, demoted.task.id);
    assert.equal(claimed.local, false);
    assert.equal(claimed.local_key, undefined);
    assert.equal((await heartbeat(bridge.token, [demoted.task.id])).local_key, undefined, 'guest heartbeat: no local_key');
    await complete(bridge.token, demoted.task.id, '好');
  } finally {
    await sql`update member_tiers set tier = 'outer' where tenant_id = ${tenantId} and user_id = ${people.carol.id}`.execute(admin);
  }
  const back = await send('carol', fixtures.carolsOwn.id, '回到外圈');
  const backClaim = await claim(bridge.token, back.task.id);
  assert.equal(backClaim.local, true);
  const beat = await heartbeat(bridge.token, [back.task.id]);
  assert.equal(beat.local_key, backClaim.local_key, 'member heartbeat: the same key as the local claim');
  assert.equal(beat.local_key, localKey(pepper, tenantId, people.carol.id), 'member heartbeat: keyed to the owner');
  await complete(bridge.token, back.task.id, '好');

  // Hank pairs a Bridge, then leaves the workspace (br_remove_member revokes his Bridges).
  const hanks = await rawBridge('hank');
  await withSession(db, { tenantId, userId: people.alice.id }, (tx) => sql`select * from br_remove_member(${people.hank.id})`.execute(tx));
  const gone = await bridgeCall(hanks.token, '/heartbeat', { accounts: personal, running_task_ids: [] });
  assert.equal(gone.status, 401);
  assert.deepEqual(bridgeNotMemberError.parse(gone.json).local_key, localKey(pepper, tenantId, people.hank.id));
  // Removed between the token check and the tier read: the heartbeat itself names neither key.
  const hank = { tenantId, userId: people.hank.id };
  assert.deepEqual(await withSession(db, hank, (tx) => heartbeatLocalKey(tx, hank, pepper)), {}, 'removed: neither key');
  const ivans = await rawBridge('ivan');
  await withSession(db, { tenantId, userId: people.ivan.id }, (tx) => sql`select * from br_leave_workspace()`.execute(tx));
  for (const path of ['/heartbeat', '/claim'] as const) {
    const left = await bridgeCall(ivans.token, path, path === '/heartbeat' ? { accounts: personal, running_task_ids: [] } : {});
    assert.equal(left.status, 401, path);
    assert.deepEqual(bridgeNotMemberError.parse(left.json).local_key, localKey(pepper, tenantId, people.ivan.id), path);
  }
  // A Bridge its owner removed, or a token nobody has: the plain 401, no key.
  await bridge.retire();
  const revoked = await bridgeCall(bridge.token, '/heartbeat', { accounts: personal, running_task_ids: [] });
  assert.equal(revoked.status, 401);
  assert.deepEqual(revoked.json, { error: { code: 'UNAUTHORIZED', message: '請先登入。', retryable: false } });
  const unknown = await bridgeCall('x'.repeat(43), '/heartbeat', { accounts: personal, running_task_ids: [] });
  assert.deepEqual(unknown.json, revoked.json);
});

// ---- Knowledge passages handed to an Agent ----------------------------------------------------------------------

const hex = () => randomUUID().replaceAll('-', '').slice(0, 24);
/** Eight random Chinese characters, each one of 4,096: no other document has two of them side by side. */
const rareWords = () => (hex().match(/.{3}/g) ?? []).map((digits) => String.fromCodePoint(0x5000 + Number.parseInt(digits, 16))).join('');

let companySpace: Promise<{ source: string; space: string }> | undefined;
/** A company document everyone with the clearance may read; its title and its text both have `words`, its file name starts with `file`. */
async function kbDoc(words: string, level: 'public' | 'internal' | 'confidential', file = '',
  { title = '假標題' + words, text = '假資料內文' + words } = {}) {
  const { source, space } = await (companySpace ??= (async () => {
    const made = { source: 'kbs_' + hex(), space: 'ksp_' + hex() };
    await sql`insert into kb_sources (id, tenant_id, name, repo, branch, sync_user_id, interval_minutes, created_by)
      values (${made.source}, ${tenantId}, ${'Delivered passages ' + run}, 'fixture/vault', 'main', ${people.alice.id}, 60, ${people.alice.id})`.execute(admin);
    await sql`insert into kb_spaces (id, tenant_id, source_id, folder, kind, awaiting_setup)
      values (${made.space}, ${tenantId}, ${made.source}, '公司', 'tenant', true)`.execute(admin);
    await openSpaces(admin, tenantId, [made.space]);
    await sync.markPendingCommitted(tenantId, { type: 'kb_space', id: made.space });
    assert.equal(await sync.flush(tenantId, [{ type: 'kb_space', id: made.space }]), true);
    return made;
  })());
  const doc = { id: 'kbd_' + hex(), title, text, data_level: level, source };
  await sql`insert into kb_docs (id, tenant_id, source_id, space_id, path, title, body, declared_level, data_level, commit)
    values (${doc.id}, ${tenantId}, ${source}, ${space}, ${'p/' + file + doc.id + '.md'}, ${doc.title}, ${doc.text}, ${level}, ${level},
      ${'a'.repeat(40)})`.execute(admin);
  await sync.markPendingCommitted(tenantId, { type: 'kb_doc', id: doc.id });
  assert.equal(await sync.flush(tenantId, [{ type: 'kb_doc', id: doc.id }]), true);
  return doc;
}

/** The claim-time lookup, which this world has not: the real one, with what it found kept and `change` applied. */
class Lookup extends KbAnswer {
  found: KbHit[] = [];
  change = (hits: KbHit[]) => hits;
  override async retrieve(...input: Parameters<KbAnswer['retrieve']>) {
    this.found = this.change(await super.retrieve(...input));
    return this.found;
  }
}
function withLookup(t: TestContext) {
  const lookup = new Lookup(sync.authz);
  Object.assign(orchestrator, { knowledge: lookup });
  t.after(() => { Object.assign(orchestrator, { knowledge: undefined }); });
  return lookup;
}

interface Delivery { object_id: string; actor_id: string | null; metadata: unknown }
/** The stored records of these documents, or of everything this task was given. */
const deliveries = async (of: { docs: { id: string }[] } | { task: string }) => (await sql<Delivery>`select object_id, actor_id, metadata
  from audit_records where tenant_id = ${tenantId} and action = 'kb.passages_delivered'
    and ${'task' in of ? sql`metadata->>'task_id' = ${of.task}` : sql`object_id = any(${of.docs.map((doc) => doc.id)}::text[])`}
  order by seq`.execute(admin)).rows;
const byDoc = (rows: Delivery[]) => [...rows].sort((left, right) => left.object_id.localeCompare(right.object_id));
/** The whole record: the actor is who asked, and the metadata has these four keys and no other. */
const delivered = (doc: { id: string; data_level: string }, via: 'claim' | 'search', taskId: string, agentId: string): Delivery => ({
  object_id: doc.id, actor_id: people.frank.id, metadata: { data_level: doc.data_level, via, task_id: taskId, agent_id: agentId } });

const searchKb = async (token: string, taskId: string, query: string) => {
  const { status, json } = await bridgeCall(token, '/tasks/' + taskId + '/kb/search', { query });
  assert.equal(status, 200, JSON.stringify(json));
  return kbSearchResult.parse(json).items.map((hit) => hit.doc.id).sort();
};
const ids = (docs: { id: string }[]) => docs.map((doc) => doc.id).sort();

/** Two documents that differ in their file name only: `hidden` has one the AI never reads (the fixed rule *密碼*). */
async function besideExcluded(words: string) {
  const shown = await kbDoc(words, 'internal');
  const hidden = await kbDoc(words, 'internal', '密碼-');
  const own = kbSearchResult.parse((await call('frank', '/kb/search?q=' + encodeURIComponent(words))).json).items;
  assert.deepEqual(own.map((hit) => hit.doc.id).sort(), ids([shown, hidden]), 'control: Frank himself finds both');
  assert.deepEqual(own.filter((hit) => hit.doc.ai_excluded).map((hit) => hit.doc.id), [hidden.id], 'control: one is kept from the AI');
  return { shown, hidden };
}

/** The same service with an audit store that cannot keep the new record. */
function withoutDeliveryRecords() {
  const state = { refused: 0 };
  const broken = createApp(db, resolveSession, { record: (tx: Parameters<typeof recordingAudit.record>[0], input: AuditInput) => {
    if (input.action !== 'kb.passages_delivered') return recordingAudit.record(tx, input);
    state.refused += 1;
    return Promise.reject(new Error('audit store down'));
  } }, { agentAccess: access, rateLimits: relaxed(), orchestrator, bridgeTokenPepper: pepper, claimWaitMs: 500 });
  return { state, async call(token: string, path: string, body: object) {
    const response = await broken.request('/api/bridge' + path, { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  } };
}

void test('a claim records each document it hands passages of once, and every claim again', async (t) => {
  const words = rareWords();
  const docs = [await kbDoc(words, 'internal'), await kbDoc(words, 'public')] as const;
  // The lookup picks one section a document today; a second one of the first document is still one record.
  withLookup(t).change = (hits) => [...hits, ...hits.filter((hit) => hit.ref.doc_id === docs[0].id)
    .map((hit) => ({ ref: { ...hit.ref, n: hits.length + 1, section: '第二段', anchor: '第二段' }, excerpt: '第二段 ' + hit.excerpt }))];
  const own = await agent('frank', 'personal');
  const first = await rawBridge('frank');
  const next = await rawBridge('frank');
  const sent = await send('frank', own.id, words, { conversation: 'new' });
  const claimed = await claim(first.token, sent.task.id);
  assert.deepEqual(claimed.context.map((item) => item.ref).filter((ref) => ref.startsWith('kb:')).sort(),
    ids([docs[0], ...docs]).map((id) => 'kb:' + id), 'two sections of the first document, one of the second');
  const once = byDoc(docs.map((doc) => delivered(doc, 'claim', sent.task.id, own.id)));
  assert.deepEqual(byDoc(await deliveries({ docs: [...docs] })), once);

  // The first Bridge goes away and the next one claims the same work: the passages are handed over again.
  await withSystemTenant(admin, tenantId, async (tx) => {
    await sql`update bridges set last_seen_at = now() - interval '20 seconds'
      where id = (select claimed_by_bridge from agent_tasks where id = ${sent.task.id})`.execute(tx);
    await sql`update agent_tasks set lease_until = now() - interval '1 second' where id = ${sent.task.id}`.execute(tx);
  });
  await claim(next.token, sent.task.id);
  assert.deepEqual(byDoc(await deliveries({ docs: [...docs] })), byDoc([...once, ...once]));
  await complete(next.token, sent.task.id, '好');
  await first.retire();
  await next.retire();
});

void test('a search records each document it returns, and the same search again records them again', async () => {
  const words = rareWords();
  const docs = [await kbDoc(words, 'internal'), await kbDoc(words, 'public')];
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const sent = await send('frank', own.id, '幫我找資料', { conversation: 'new' });
  await claim(bridge.token, sent.task.id);
  const once = docs.map((doc) => delivered(doc, 'search', sent.task.id, own.id));
  assert.deepEqual(await searchKb(bridge.token, sent.task.id, words), ids(docs));
  assert.deepEqual(byDoc(await deliveries({ docs })), byDoc(once));
  assert.deepEqual(await searchKb(bridge.token, sent.task.id, words), ids(docs));
  assert.deepEqual(byDoc(await deliveries({ docs })), byDoc([...once, ...once]));
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('a document the channel audience filters out of a search has no record', async () => {
  const words = rareWords();
  const shown = await kbDoc(words, 'public');
  const hidden = await kbDoc(words, 'internal');
  // Gina (guest) is in the channel, so an answer for it uses public documents only.
  const room = await call('alice', '/channels', { name: unique('訪客頻道'), visibility: 'private', member_ids: [people.frank.id, people.gina.id] });
  assert.equal(room.status, 201, JSON.stringify(room.json));
  const channelId = channelRecord.parse(room.json).id;
  const made = await call('alice', '/agents', { kind: 'team', name: unique('頻道助理'), system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope, capability: card, home_channel_id: channelId, position: 'outer',
    grants: [{ subject: 'user', user_id: people.frank.id, level: 'assign' }] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const helper = agentDetail.parse(made.json);
  await settled(admin, tenantId);
  const bridge = await rawBridge('frank');
  const posted = await call('frank', '/channels/' + channelId + '/messages',
    { topic: '一般', body: '@[' + helper.name + '](' + helper.id + ') 幫我找資料' });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const taskId = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId} and agent_id = ${helper.id}`
    .execute(admin)).rows.at(0)?.id;
  assert.ok(taskId);
  await claim(bridge.token, taskId);
  const own = kbSearchResult.parse((await call('frank', '/kb/search?q=' + encodeURIComponent(words))).json);
  assert.deepEqual(own.items.map((hit) => hit.doc.id).sort(), ids([shown, hidden]), 'control: Frank himself finds both');
  assert.deepEqual(await searchKb(bridge.token, taskId, words), [shown.id]);
  assert.deepEqual(await deliveries({ docs: [shown, hidden] }), [delivered(shown, 'search', taskId, helper.id)]);
  await complete(bridge.token, taskId, '好');
  await bridge.retire();
});

void test('while a group change waits for its confirmation a DM keeps its documents and a channel gets none', async (t) => {
  const words = rareWords();
  const doc = await kbDoc(words, 'internal');
  withLookup(t);
  const own = await agent('frank', 'personal');
  const room = await call('alice', '/channels', { name: unique('等待確認'), visibility: 'private', member_ids: [people.frank.id] });
  assert.equal(room.status, 201, JSON.stringify(room.json));
  const channelId = channelRecord.parse(room.json).id;
  const made = await call('alice', '/agents', { kind: 'team', name: unique('等待助理'), system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope, capability: card, home_channel_id: channelId, position: 'outer',
    grants: [{ subject: 'user', user_id: people.frank.id, level: 'assign' }] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const helper = agentDetail.parse(made.json);
  const grouped = await call('alice', '/groups', { name: unique('等待群組'), member_ids: [people.frank.id] });
  assert.equal(grouped.status, 201, JSON.stringify(grouped.json));
  const group = { type: 'group', id: (grouped.json as { id: string }).id } as const;
  const bridge = await rawBridge('frank');
  await settled(admin, tenantId);
  const passages = (claimed: Awaited<ReturnType<typeof claim>>) => claimed.context.map((item) => item.ref).filter((ref) => ref.startsWith('kb:'));
  await sync.withRetryPaused(async () => {
    await sync.markPendingCommitted(tenantId, group);
    // Only Frank reads his DM, with his own rights: a change of some group does not hold it up.
    const sent = await send('frank', own.id, words, { conversation: 'new' });
    const direct = await claim(bridge.token, sent.task.id);
    assert.deepEqual(passages(direct), ['kb:' + doc.id], 'the DM has its passage');
    assert.ok(!direct.prompt.includes(kbPendingNotice), 'nothing for the DM to wait for');
    assert.deepEqual(await searchKb(bridge.token, sent.task.id, words), [doc.id], 'and its search');
    await complete(bridge.token, sent.task.id, '好');

    const posted = await call('frank', '/channels/' + channelId + '/messages',
      { topic: '一般', body: '@[' + helper.name + '](' + helper.id + ') ' + words });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    const taskId = (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId} and agent_id = ${helper.id}`
      .execute(admin)).rows.at(0)?.id;
    assert.ok(taskId);
    const shared = await claim(bridge.token, taskId);
    assert.deepEqual(passages(shared), [], 'the channel has no passage');
    assert.ok(shared.prompt.includes(kbPendingNotice), shared.prompt);
    const refused = await bridgeCall(bridge.token, '/tasks/' + taskId + '/kb/search', { query: words });
    assert.deepEqual([refused.status, chatApiError.parse(refused.json).error.code], [503, 'UNAVAILABLE']);
    assert.deepEqual(await deliveries({ task: taskId }), [], 'and no record of one');

    assert.equal(await sync.flush(tenantId, [group]), true);
    assert.deepEqual(await searchKb(bridge.token, taskId, words), [doc.id], 'control: once confirmed the same search finds it');
    await complete(bridge.token, taskId, '好');
  });
  await bridge.retire();
});

void test('a search neither hands over nor records a document the AI must not read', async () => {
  const words = rareWords();
  const { shown, hidden } = await besideExcluded(words);
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const sent = await send('frank', own.id, '幫我找資料', { conversation: 'new' });
  await claim(bridge.token, sent.task.id);
  assert.deepEqual(await searchKb(bridge.token, sent.task.id, words), [shown.id]);
  assert.deepEqual(await deliveries({ docs: [shown, hidden] }), [delivered(shown, 'search', sent.task.id, own.id)]);
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('a passage handed over by a claim neither starts nor ends in the token its Bridge claims with, nor does its title', async (t) => {
  const words = rareWords();
  const bridge = await rawBridge('frank');
  // A passage is 1200 characters from 300 before the words on, and a title is cut at 79. The token starts 10 characters
  // before each of these, so the passage starts behind the first one and ends in front of the second.
  const rest = bridge.token.length - 10;
  const passage = '文'.repeat(300 - rest) + words + '文'.repeat(1200 - 10 - (300 - rest) - words.length);
  const title = words.padEnd(69, '題');
  const doc = await kbDoc(words, 'internal', '', { title: title + bridge.token + '題'.repeat(20),
    text: '文'.repeat(50) + bridge.token + passage + bridge.token + '文'.repeat(50) });
  withLookup(t);
  const own = await agent('frank', 'personal');
  const sent = await send('frank', own.id, words, { conversation: 'new' });
  const given = (await claim(bridge.token, sent.task.id)).context.filter((item) => item.ref.startsWith('kb:'));
  assert.deepEqual(given.map((item) => item.ref), ['kb:' + doc.id]);
  assert.deepEqual(given[0].text.split('\n').slice(1), ['[K1] ' + title + '…', '…' + passage + '…', '</data>']);
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('a claim neither hands over nor records a document the AI must not read', async (t) => {
  const words = rareWords();
  const { shown, hidden } = await besideExcluded(words);
  withLookup(t);
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const sent = await send('frank', own.id, words, { conversation: 'new' });
  const claimed = await claim(bridge.token, sent.task.id);
  assert.deepEqual(claimed.context.map((item) => item.ref).filter((ref) => ref.startsWith('kb:')), ['kb:' + shown.id]);
  assert.ok(!JSON.stringify(claimed).includes(hidden.id));
  assert.deepEqual(await deliveries({ docs: [shown, hidden] }), [delivered(shown, 'claim', sent.task.id, own.id)]);
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('a claim and a search that find nothing leave no record and no refusal', async (t) => {
  const words = rareWords();
  const lookup = withLookup(t);
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const sent = await send('frank', own.id, words, { conversation: 'new' });
  const before = audited.length;
  const claimed = await claim(bridge.token, sent.task.id);
  assert.deepEqual([lookup.found, claimed.context.filter((item) => item.ref.startsWith('kb:'))], [[], []]);
  assert.deepEqual(await searchKb(bridge.token, sent.task.id, words), []);
  assert.deepEqual(await deliveries({ task: sent.task.id }), []);
  assert.deepEqual(audited.slice(before).filter((entry) => entry.action === 'access.denied'), []);
  // Control: the same search records once there is something to find.
  const doc = await kbDoc(words, 'internal');
  assert.deepEqual(await searchKb(bridge.token, sent.task.id, words), [doc.id]);
  assert.deepEqual(await deliveries({ task: sent.task.id }), [delivered(doc, 'search', sent.task.id, own.id)]);
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('a claim refused by chain_reach after the lookup leaves no record', async (t) => {
  const words = rareWords();
  const doc = await kbDoc(words, 'internal');
  const own = await agent('frank', 'personal');
  // The chain's ceiling drops between the lookup and the claim's last check of it.
  let lowered = false;
  const ceiling = orchestrator.chainCeiling.bind(orchestrator);
  t.mock.method(orchestrator, 'chainCeiling', (...input: Parameters<typeof ceiling>) => lowered ? Promise.resolve('public' as const) : ceiling(...input));
  const lookup = withLookup(t);
  lookup.change = (hits) => { lowered = true; return hits; };
  const bridge = await rawBridge('frank');
  // The message is public and the document is internal.
  const sent = await send('frank', own.id, words, { conversation: 'new', advanced: { data_level: 'public' } });
  const answer = await bridgeCall(bridge.token, '/claim', {});
  assert.deepEqual(claimResponse.parse(answer.json), { task: null });
  assert.deepEqual(lookup.found.map((hit) => hit.ref.doc_id), [doc.id], 'control: the lookup had found the document');
  const refused = await task('frank', sent.task.id);
  assert.deepEqual([refused.status, refused.error_kind, refused.error_message], ['failed', 'permission', '權限已變更，工作未執行。']);
  assert.deepEqual(auditFor(own.id).filter((entry) => entry.action === 'authz.agent_refused').map((entry) => entry.metadata),
    [{ agent_id: own.id, stage: 'claim', reason: 'chain_reach' }], 'the refusal itself is kept');
  assert.deepEqual(await deliveries({ docs: [doc] }), []);
  await bridge.retire();
});

void test('passages that cannot be recorded are not handed out, by a search or by a claim', async (t) => {
  const words = rareWords();
  const doc = await kbDoc(words, 'internal');
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const broken = withoutDeliveryRecords();
  const nothingGiven = (answer: { status: number; text: string }) => {
    assert.equal(answer.status, 500, answer.text);
    assert.equal(chatApiError.parse(JSON.parse(answer.text)).error.code, 'INTERNAL');
    assert.ok(!answer.text.includes(words) && !answer.text.includes(doc.id));
  };

  // A search: 500 without a passage, and the level raise in the same transaction is undone.
  const asked = await send('frank', own.id, '幫我找資料', { conversation: 'new', advanced: { data_level: 'public' } });
  await claim(bridge.token, asked.task.id);
  nothingGiven(await broken.call(bridge.token, '/tasks/' + asked.task.id + '/kb/search', { query: words }));
  assert.equal(broken.state.refused, 1);
  const level = async () => (await sql<{ data_level: string }>`select data_level from agent_tasks where id = ${asked.task.id}`.execute(admin)).rows;
  assert.deepEqual(await level(), [{ data_level: 'public' }]);
  assert.deepEqual(await deliveries({ docs: [doc] }), []);
  // With the audit store back, the same search answers, raises and records.
  assert.deepEqual(await searchKb(bridge.token, asked.task.id, words), [doc.id]);
  assert.deepEqual(await level(), [{ data_level: 'internal' }]);
  assert.deepEqual(await deliveries({ docs: [doc] }), [delivered(doc, 'search', asked.task.id, own.id)]);
  await complete(bridge.token, asked.task.id, '好');

  // A claim: no work is handed out, and it is as it was sent, held by no Bridge.
  withLookup(t);
  const sent = await send('frank', own.id, words, { conversation: 'new' });
  nothingGiven(await broken.call(bridge.token, '/claim', {}));
  assert.equal(broken.state.refused, 2);
  assert.ok(['queued', 'waiting_bridge'].includes(sent.task.status), sent.task.status);
  assert.equal((await task('frank', sent.task.id)).status, sent.task.status, 'still waiting to be claimed');
  assert.deepEqual((await sql<{ claimed_by_bridge: string | null }>`select claimed_by_bridge from agent_tasks
    where id = ${sent.task.id}`.execute(admin)).rows, [{ claimed_by_bridge: null }]);
  assert.deepEqual(await deliveries({ task: sent.task.id }), []);
  const claimed = await claim(bridge.token, sent.task.id);
  assert.ok(claimed.context.some((item) => item.ref === 'kb:' + doc.id));
  assert.deepEqual(await deliveries({ task: sent.task.id }), [delivered(doc, 'claim', sent.task.id, own.id)]);
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('reading a whole document stays one kb.doc_opened', async () => {
  const doc = await kbDoc(rareWords(), 'internal');
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const sent = await send('frank', own.id, '幫我讀文件', { conversation: 'new' });
  await claim(bridge.token, sent.task.id);
  const read = await bridgeCall(bridge.token, '/tasks/' + sent.task.id + '/kb/docs/' + doc.id, {});
  assert.equal(read.status, 200, JSON.stringify(read.json));
  assert.deepEqual(auditFor(doc.id).map((entry) => [entry.action, entry.metadata?.via]), [['kb.doc_opened', 'agent']]);
  assert.deepEqual(await deliveries({ task: sent.task.id }), []);
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('a direct message with a source has the level of its claim context', async (t) => {
  const extractors = new ExtractorRegistry(urlExtractor());
  extractors.register(kbExtractor(sync.authz));
  Object.assign(orchestrator, { extractors });
  t.after(() => { Object.assign(orchestrator, { extractors: undefined }); });
  const words = rareWords();
  const doc = await kbDoc(words, 'confidential');
  // The knowledge base as a source.
  const source = 'src_' + hex();
  await sql`insert into sources (id, tenant_id, kind, uri, title, created_by, data_level)
    values (${source}, ${tenantId}, 'kb', ${doc.source}, '附上的來源', ${people.frank.id}, 'public')`.execute(admin);
  const ask = (agentId: string) => send('frank', agentId, '整理一下附上的資料', { conversation: 'new',
    advanced: { data_level: 'internal', context: { message_ids: [], source_ids: [source] } } });
  const opened = (taskId: string) => auditFor(doc.id).filter((entry) => entry.metadata?.task_id === taskId)
    .map((entry) => [entry.action, entry.actorId, entry.metadata]);
  const bridge = await rawBridge('frank');

  // An outer team Agent.
  const room = await call('alice', '/channels', { name: unique('room'), visibility: 'public', member_ids: [people.frank.id] });
  assert.equal(room.status, 201, JSON.stringify(room.json));
  const made = await call('alice', '/agents', { kind: 'team', name: unique('外圈助理'), system_prompt: '你是測試 Agent。', runtime: 'bridge',
    model: { engine: 'claude', model: '' }, scope, capability: card, home_channel_id: channelRecord.parse(room.json).id, position: 'outer',
    grants: [{ subject: 'user', user_id: people.frank.id, level: 'assign' }] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  await settled(admin, tenantId);
  const refused = await ask(agentDetail.parse(made.json).id);
  const answer = await bridgeCall(bridge.token, '/claim', {});
  assert.deepEqual([answer.status, claimResponse.parse(answer.json)], [200, { task: null }]);
  const failed = await task('frank', refused.task.id);
  assert.deepEqual([failed.status, failed.error_kind, failed.error_message],
    ['failed', 'permission', '附上的來源裡有這個 Agent 不能看的內容，工作未執行。請改用別的 Agent，或拿掉來源再試。']);
  assert.deepEqual(opened(refused.task.id), []);

  // Frank's own Agent.
  const own = await agent('frank', 'personal');
  const given = await ask(own.id);
  const claimed = await claim(bridge.token, given.task.id);
  assert.deepEqual([claimed.data_level, JSON.stringify(claimed).includes(words)], ['confidential', true]);
  assert.deepEqual(opened(given.task.id), [['kb.doc_opened', people.frank.id,
    { data_level: 'confidential', via: 'agent', task_id: given.task.id, agent_id: own.id }]]);
  await complete(bridge.token, given.task.id, '好');
  await bridge.retire();
});

void test('no record has a title, a passage or the search words', async (t) => {
  const words = rareWords();
  const doc = await kbDoc(words, 'internal');
  withLookup(t);
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const sent = await send('frank', own.id, words, { conversation: 'new' });
  const claimed = await claim(bridge.token, sent.task.id);
  const given = claimed.context.find((item) => item.ref === 'kb:' + doc.id)?.text ?? '';
  assert.ok(given.includes(doc.title) && given.includes(doc.text), 'control: the claim gave the title and the text');
  assert.deepEqual(await searchKb(bridge.token, sent.task.id, words), [doc.id]);
  const rows = (await sql<{ record: string }>`select to_jsonb(r)::text as record from audit_records r
    where tenant_id = ${tenantId} and action = 'kb.passages_delivered' and object_id = ${doc.id} order by seq`.execute(admin)).rows;
  assert.equal(rows.length, 2);
  for (const { record } of rows) {
    for (const secret of [words, '假標題', '假資料內文']) assert.ok(!record.includes(secret), secret + ' in ' + record);
  }
  await complete(bridge.token, sent.task.id, '好');
  await bridge.retire();
});

void test('whether the knowledge base was read goes on from any turn a message carries, and not into a 「＋ 新對話」', async () => {
  const words = rareWords();
  const doc = await kbDoc(words, 'internal');
  const made = await call('alice', '/tables', { name: unique('共用表'), data_level: 'internal', scope: 'tenant',
    columns: [{ name: '備註', kind: 'text', position: 0 }] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const table = tableDetail.parse(made.json);
  const row = await call('alice', '/tables/' + table.id + '/rows', { rows: [{ [table.columns[0]?.id ?? '']: '假資料' }] });
  assert.equal(row.status, 201, JSON.stringify(row.json));
  const own = await agent('frank', 'personal');
  const bridge = await rawBridge('frank');
  const say = async (body: string, extra: object = {}) => (await send('frank', own.id, body, extra)).task.id;
  const marks = async (id: string) => (await sql<{ kb_level: string | null; kb_read: boolean }>`select kb_level, kb_read
    from agent_tasks where tenant_id = ${tenantId} and id = ${id}`.execute(admin)).rows.at(0);
  // Not run: the question still counts as a turn.
  const cancel = async (id: string) => { assert.equal((await call('frank', '/tasks/' + id + '/cancel', {})).status, 200); };
  const readTable = async (id: string) => {
    const page = await bridgeCall(bridge.token, '/tasks/' + id + '/tables/' + table.id + '/query', {});
    assert.equal(page.status, 200, JSON.stringify(page.json));
    assert.equal(tableQaPage.parse(page.json).items.length, 1);
  };
  const nothing = { kb_level: null, kb_read: false };
  const tableOnly = { kb_level: 'internal', kb_read: false };
  const knowledge = { kb_level: 'internal', kb_read: true };

  const first = await say('整理共用表', { conversation: 'new' });
  await claim(bridge.token, first);
  await readTable(first);
  await complete(bridge.token, first, '整理好了');
  const second = await say('再找資料');
  assert.deepEqual(await marks(second), tableOnly, 'after a turn that read a shared table only');

  // The third message is sent while the second turn runs, before that turn reads the knowledge base.
  await claim(bridge.token, second);
  const third = await say('順便列重點');
  assert.deepEqual(await searchKb(bridge.token, second, words), [doc.id]);
  assert.deepEqual([await marks(second), await marks(third)], [knowledge, tableOnly]);
  await complete(bridge.token, second, '找到了');
  await cancel(third);
  const fourth = await say('接著說明');
  assert.deepEqual(await marks(fourth), knowledge, 'the turn that read it is not the latest one');
  await cancel(fourth);

  // A message below the level of those turns carries none of them.
  const low = await say('換個公開的問題', { advanced: { data_level: 'public' } });
  assert.deepEqual(await marks(low), nothing, 'below the level of the turns');
  await cancel(low);

  const fresh = await say('重新開始', { conversation: 'new' });
  assert.deepEqual(await marks(fresh), nothing, '「＋ 新對話」');
  await claim(bridge.token, fresh);
  await readTable(fresh);
  await complete(bridge.token, fresh, '好');
  const next = await say('接著聊');
  assert.deepEqual(await marks(next), tableOnly, 'the new conversation goes on from its own turns only');
  await cancel(next);
  await bridge.retire();
});

void test('wrong Bridge tokens from one address hold up no DM there, and a member who leaves still gets the key', async () => {
  // Everybody in this test comes from one address, as Caddy passes it on; dm-world keeps the production limit for it.
  const from = async (token: string, path: string, body: object) => {
    const response = await fetch('http://' + base + '/api/bridge' + path, { method: 'POST', body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.81' } });
    const json: unknown = response.status === 204 ? null : await response.json();
    return { status: response.status, json };
  };
  const wrong = () => from('wrong-' + randomUUID(), '/claim', {});
  const bridge = await rawBridge('carol');
  const leaving = await rawBridge('judy');
  for (let n = 0; n < 30; n += 1) assert.equal((await wrong()).status, 401, 'wrong token ' + String(n + 1));
  assert.equal((await wrong()).status, 429);

  const sent = await send('carol', fixtures.carolsOwn.id, '旁邊有人一直送錯的通行碼');
  await waitUntil(async () => {
    const [bad, good] = await Promise.all([wrong(), from(bridge.token, '/claim', {})]);
    assert.equal(bad.status, 429);
    assert.equal(good.status, 200, JSON.stringify(good.json));
    return claimResponse.parse(good.json).task?.task_id === sent.task.id ? true : undefined;
  }, 10_000, 'claim ' + sent.task.id);
  const done = await from(bridge.token, '/tasks/' + sent.task.id + '/complete',
    { ...completeOk, text: '照樣回覆', summary: '照樣回覆' });
  assert.equal(done.status, 204, JSON.stringify(done.json));
  assert.equal((await settle('carol', sent.task.id, ['succeeded'])).result, '照樣回覆');

  await withSession(db, { tenantId, userId: people.judy.id }, (tx) => sql`select * from br_leave_workspace()`.execute(tx));
  const left = await from(leaving.token, '/heartbeat', { accounts: personal, running_task_ids: [] });
  assert.equal(left.status, 401);
  assert.equal(bridgeNotMemberError.parse(left.json).local_key, localKey(pepper, tenantId, people.judy.id));
  await bridge.retire();
});
