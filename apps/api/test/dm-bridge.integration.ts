import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { sql } from 'kysely';
import {
  bridgeNotMemberError, bridgePairResult, bridgePaths, claimResponse, eventsResponse, heartbeatRequest, heartbeatResponse,
} from '@brain-ripple/contracts/bridge';
import { dmApiPaths, instructionResult } from '@brain-ripple/contracts/dm';
import { scheduleRecord, scheduleRun } from '@brain-ripple/contracts/schedules';
import { withSession } from '../src/db.ts';
import { localKey } from '../src/local-scope.ts';
import { readTaskRow, toTask } from '../src/orchestration.ts';
import {
  db, admin, tenantId, run, people, audited, orchestrator, api, call, bridgeCall, expectError, waitUntil, agent,
  base, send, task, settle, personal, both, rawBridge, claim, events, heartbeat, completeOk, complete, mockBridge,
  fixtures,
} from './dm-world.ts';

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
  t.after(() => call('carol', api(dmApiPaths.stop(sent.task.id)), {}));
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


const pepper = 'test-pepper-' + run;
const taskFlags = async (id: string) => (await sql<{ claimed_local: boolean; local_touched: boolean }>`select claimed_local,
  local_touched from agent_tasks where id = ${id}`.execute(admin)).rows[0];
const localRefusals = (taskId: string) => audited.filter((entry) => entry.action === 'task.local_refused' && entry.objectId === taskId)
  .map((entry) => entry.metadata);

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
