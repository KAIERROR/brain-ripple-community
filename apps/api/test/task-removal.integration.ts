import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit, verifyAudit } from '@brain-ripple/audit';
import { agentApiPaths, approvalDetailMax, approvalList, decisionCardList, taskList, taskRecord } from '@brain-ripple/contracts/a2a';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, claimResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { channelRecord, chatApiError } from '@brain-ripple/contracts/chat';
import { defaultTierLabels } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import {
  attachmentRecord, dmApiPaths, dmCutNotice, dmReplyMax, dmSendResult, dmThreadPage, levelRaiseList, taskRemovalRecord,
  taskRemovedAttachmentSentNotice, taskRemovedHandoffSentNotice, taskRemovedLabel,
} from '@brain-ripple/contracts/dm';
import { takeoverList, takeoverPaths } from '@brain-ripple/contracts/takeover-payment';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { AuthzSync } from '../src/authz-sync.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { attachmentRemovedNotice, outputRemovedNotice, taskRemovedMemoriesNotice } from '../src/task-removal.ts';
import { clearAlreadyRemoved, removeAsBefore, rolledBack, tablesWith } from './removed-text.ts';

const { core } = defaultTierLabels;

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new AuthzSync(db, memoryAuthz());
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync), { log: () => undefined });

after(async () => {
  orchestrator.cloud.abort(orchestrator.cloud.activeIds());
  await orchestrator.cloud.idle();
  await db.destroy();
  await admin.destroy();
});

// The audit's counts for an output without cards or handed-off work.
const noCards = { card_count: 0, memory_count: 0, handoff_count: 0, sent_to_open_task: false };
// A fake secret that looks like nothing real.
const secret = (label: string) => 'FAKE-PII-' + label + '-' + randomUUID().slice(0, 8);
const accounts = [{ engine: 'claude', account: 'personal', models: ['sonnet'] }] as const;

async function fixture(tiers: Record<string, Tier>) {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p23_' + suffix;
  const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s6p23_' + name + '_' + suffix]));
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-23 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-23 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({
        id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date(),
      }).execute();
      await sql`update member_tiers set tier = ${tier} where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  const app = createApp(db, (request) => {
    const userId = ids[request.headers.get('cookie') ?? ''];
    return Promise.resolve(userId ? { tenantId, userId } : null);
  }, audit, { authzSync: sync, orchestrator, bridgeTokenPepper: 'test-pepper-' + suffix, claimWaitMs: 200 });
  async function call(who: string, resource: string, body?: object, method = body ? 'POST' : 'GET') {
    const response = await app.request('/api' + resource.replace(/^\/api/, ''), {
      method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    const json = text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) as unknown : null;
    return { status: response.status, json, text };
  }
  async function expectError(promise: ReturnType<typeof call>, status: number, code: string) {
    const { status: actual, json } = await promise;
    assert.equal(actual, status, JSON.stringify(json));
    assert.equal(chatApiError.parse(json).error.code, code);
  }
  async function bridge(who: string) {
    const paired = await call(who, '/bridges', { device_name: '測試筆電' });
    assert.equal(paired.status, 201, paired.text);
    const token = bridgePairResult.parse(paired.json).token;
    const send = async (path: string, body?: object) => {
      const response = await app.request('/api/bridge' + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await response.text();
      return { status: response.status, text, json: text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) as unknown : null };
    };
    assert.equal((await send('/heartbeat', { accounts, running_task_ids: [] })).status, 200);
    return {
      send,
      async claim(taskId: string) {
        for (let i = 0; i < 50; i++) {
          const claimed = claimResponse.parse((await send('/claim', {})).json).task;
          if (claimed?.task_id === taskId) return claimed;
        }
        throw new Error('not claimed: ' + taskId);
      },
      async events(taskId: string, events: BridgeEvent[]) {
        const sent = await send('/tasks/' + taskId + '/events', { events });
        assert.equal(sent.status, 200, sent.text);
      },
      async complete(taskId: string, text: string, summary: string) {
        const done = await send('/tasks/' + taskId + '/complete', {
          status: 'succeeded', engine: 'claude', account: 'personal', model_used: 'sonnet', text, summary,
        });
        assert.equal(done.status, 204, done.text);
      },
      async fail(taskId: string, text: string) {
        const done = await send('/tasks/' + taskId + '/complete', {
          status: 'failed', engine: 'claude', account: 'personal', model_used: 'sonnet', text, summary: '', error_kind: 'other',
        });
        assert.equal(done.status, 204, done.text);
      },
    };
  }
  async function personalAgent(who: string) {
    const created = await call(who, '/agents', {
      kind: 'personal', name: '個人 ' + suffix, system_prompt: '你是測試 Agent。', runtime: 'bridge',
      model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
      capability: { summary: '測試用', skills: [], examples: [] },
    });
    assert.equal(created.status, 201, created.text);
    return agentDetail.parse(created.json);
  }
  async function upload(who: string, agentId: string, name: string, text: string) {
    const form = new FormData();
    form.set('file', new File([Buffer.from(text)], name, { type: 'text/plain' }));
    // The route needs content-length, which a FormData body given to app.request does not get by itself.
    const encoded = new Request('http://localhost/', { method: 'POST', body: form });
    const bytes = await encoded.arrayBuffer();
    const response = await app.request(dmApiPaths.attachments(agentId), {
      method: 'POST', body: bytes,
      headers: { cookie: who, 'content-type': encoded.headers.get('content-type') ?? '', 'content-length': String(bytes.byteLength) },
    });
    assert.equal(response.status, 201, await response.clone().text());
    return attachmentRecord.parse(await response.json());
  }
  async function send(who: string, agentId: string, body: string, attachmentIds: string[] = []) {
    const sent = await call(who, dmApiPaths.messages(agentId), { body, attachment_ids: attachmentIds });
    assert.equal(sent.status, 201, sent.text);
    return dmSendResult.parse(sent.json);
  }
  async function auditRows() {
    const chain = await withSystemTenant(admin, tenantId, (tx) => verifyAudit(tx, tenantId));
    assert.equal(chain.firstBreak, null);
    return (await sql<{ action: string; actor_id: string | null; object_id: string | null; metadata: unknown }>`select action,
      actor_id, object_id, metadata from audit_records where tenant_id = ${tenantId} order by seq`.execute(admin)).rows;
  }
  /** Every table the app reads that held task output or attachment text, as raw text, for one tenant. */
  async function stored() {
    return JSON.stringify((await sql<{ t: string }>`select concat_ws(' ',
        (select string_agg(concat_ws(' ', summary, result, error_message), ' ') from agent_tasks where tenant_id = ${tenantId}),
        (select string_agg(body, ' ') from staff_messages where tenant_id = ${tenantId}),
        (select string_agg(payload::text, ' ') from task_events where tenant_id = ${tenantId}),
        (select string_agg(body, ' ') from agent_summary_details where tenant_id = ${tenantId}),
        (select string_agg(name || ' ' || convert_from(content, 'UTF8'), ' ') from attachments where tenant_id = ${tenantId})
      ) as t`.execute(admin)).rows.at(0)?.t ?? '');
  }
  /** The tables with a row of this tenant that has the text, whatever the table (a new copy somewhere is found too). */
  async function tablesWith(text: string) {
    const tables = (await sql<{ name: string }>`select table_name as name from information_schema.columns
      where table_schema = 'public' and column_name = 'tenant_id' order by 1`.execute(admin)).rows;
    assert.ok(tables.length > 30, 'the scan sees the tables');
    const found = [];
    for (const { name } of tables) {
      const hit = (await sql<{ hit: boolean }>`select exists (select from ${sql.table(name)} t
        where t.tenant_id = ${tenantId} and strpos(t::text, ${text}) > 0) as hit`.execute(admin)).rows.at(0)?.hit;
      if (hit) found.push(name);
    }
    return found;
  }
  /** The 幕僚 rows of one task in the Agent DM, oldest first. */
  async function dmRows(taskId: string) {
    return (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${tenantId} and task_id = ${taskId}
      and agent_id is not null and role = 'staff' order by created_at, id`.execute(admin)).rows.map((row) => row.body);
  }
  return { tenantId, ids, call, expectError, bridge, personalAgent, upload, send, auditRows, stored, tablesWith, dmRows };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

// dm.ts: the row an Agent DM gets when a task starts; nothing of the answer.
const receipt = '已收到一項 Agent 私訊工作。';

/** Every read path the asker has, as one string. */
async function readPaths(f: Fixture, who: string, agentId: string, taskId: string) {
  const reads = ['/tasks/' + taskId, '/tasks', '/tasks/' + taskId + '/events', '/tasks/' + taskId + '/timeline',
    dmApiPaths.messages(agentId), '/staff/messages'];
  const pages = [];
  for (const path of reads) {
    const read = await f.call(who, path);
    assert.equal(read.status, 200, path + ' ' + read.text);
    pages.push(read.text);
  }
  return pages.join('\n');
}

void test('output: one core member removes it; every read path shows the label; others get 403; audited', async () => {
  const f = await fixture({ core: 'core', asker: 'inner', other: 'outer' });
  const agent = await f.personalAgent('asker');
  const bridge = await f.bridge('asker');
  const output = secret('output');
  const sent = await f.send('asker', agent.id, '幫我整理客戶名單');
  const taskId = sent.task.id;
  await bridge.claim(taskId);
  // A progress line, the streamed answer and a runner text event, then the result and its summary.
  await bridge.events(taskId, [{ type: 'step', label: '整理 ' + output }, { type: 'text_delta', text: '名單：' + output },
    { type: 'text', text: '整理好了 ' + output }]);
  await bridge.complete(taskId, '完整名單：' + output + '，共 3 筆。', '摘要：' + output);
  assert.ok((await readPaths(f, 'asker', agent.id, taskId)).includes(output), 'the fixture has the output first');
  const before = taskRecord.parse((await f.call('asker', '/tasks/' + taskId)).json);
  assert.ok(before.started_at && before.last_step_at);

  // Not core: 403, and nothing changes. The asker is not core either.
  await f.expectError(f.call('other', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' }), 403, 'FORBIDDEN');
  await f.expectError(f.call('asker', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' }), 403, 'FORBIDDEN');
  await f.expectError(f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'nope' }), 400, 'BAD_REQUEST');
  assert.ok((await f.stored()).includes(output));
  // The stream may flush a held-back tail on complete, so count what is stored rather than what was sent.
  const textEvents = Number((await sql<{ n: string }>`select count(*) as n from task_events
    where task_id = ${taskId} and type in ('text', 'text_delta', 'step')`.execute(admin)).rows[0]?.n);
  assert.ok(textEvents >= 3, 'the fixture has the streamed text first');

  const removed = await f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, removed.text);
  const record = taskRemovalRecord.parse(removed.json);
  assert.deepEqual([record.target, record.task_id, record.attachment_id, record.removed_by, record.sent_to_open_task],
    ['output', taskId, null, f.ids.core, false]);

  // Every read path the asker has: no output; the task says the label.
  assert.ok(!(await readPaths(f, 'asker', agent.id, taskId)).includes(output));
  const task = taskRecord.parse((await f.call('asker', '/tasks/' + taskId)).json);
  assert.deepEqual([task.summary, task.result, task.output_removed, task.status], [taskRemovedLabel, taskRemovedLabel, true, 'succeeded']);
  // The steps went with the output, so there is no time of the last one; the start stays.
  assert.deepEqual([task.started_at, task.last_step_at], [before.started_at, null]);
  assert.ok(taskList.parse((await f.call('asker', '/tasks')).json).items.some((item) => item.id === taskId && item.output_removed));
  // Nor in any table the app reads. The receipt in the Agent DM stays.
  assert.deepEqual(await f.tablesWith(output), []);
  assert.deepEqual((await f.dmRows(taskId)).sort(), [receipt, taskRemovedLabel].sort());
  // The asker hears it from their 幕僚, with the reason and no text.
  assert.ok((await f.call('asker', '/staff/messages')).text.includes(outputRemovedNotice('personal_data', core)));

  // Once only; an unknown task is 404, as is another workspace's.
  await f.expectError(f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' }), 409, 'CONFLICT');
  await f.expectError(f.call('core', '/tasks/tsk_nothing_here/output-removal', { reason: 'other' }), 404, 'NOT_FOUND');
  const elsewhere = await fixture({ core: 'core' });
  await f.expectError(elsewhere.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'other' }), 404, 'NOT_FOUND');

  // Audit: who (one person, single_actor), which task, the reason code and counts; never the text. Chain verifies.
  const rows = (await f.auditRows()).filter((row) => row.action === 'task.output_removed');
  assert.deepEqual(rows, [{
    action: 'task.output_removed', actor_id: f.ids.core, object_id: taskId,
    metadata: { task_id: taskId, reason: 'personal_data', single_actor: true, staff_message_count: 2, summary_count: 0, event_count: textEvents,
      ...noCards },
  }]);
  assert.ok(!JSON.stringify(await f.auditRows()).includes(output));
});

void test('output of a task still running: 409; a removed output is not written back', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const agent = await f.personalAgent('asker');
  const bridge = await f.bridge('asker');
  const sent = await f.send('asker', agent.id, '慢慢做');
  await bridge.claim(sent.task.id);
  await f.expectError(f.call('core', '/tasks/' + sent.task.id + '/output-removal', { reason: 'other' }), 409, 'CONFLICT');
  await bridge.complete(sent.task.id, 'done ' + secret('late'), 'done');
  assert.equal((await f.call('core', '/tasks/' + sent.task.id + '/output-removal', { reason: 'other' })).status, 200);
  // The trigger keeps the label even if something tries to write the output again.
  await sql`update agent_tasks set result = 'written back', summary = 'written back', output_removed_at = null
    where id = ${sent.task.id}`.execute(admin);
  const row = (await sql<{ result: string; summary: string; removed: boolean }>`select result, summary,
    output_removed_at is not null as removed from agent_tasks where id = ${sent.task.id}`.execute(admin)).rows.at(0);
  assert.deepEqual(row, { result: taskRemovedLabel, summary: taskRemovedLabel, removed: true });
});

void test('a long answer, cut in the Agent DM with a notice, is removed there too; fixed notices stay', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const agent = await f.personalAgent('asker');
  const bridge = await f.bridge('asker');
  const output = secret('long');
  const taskId = (await f.send('asker', agent.id, '寫長一點')).task.id;
  await bridge.claim(taskId);
  // Emoji: JavaScript counts two for one, PostgreSQL counts one.
  await bridge.complete(taskId, output + '😀字'.repeat(4000), '摘要');
  const before = await f.dmRows(taskId);
  const answer = before.find((body) => body.startsWith(output));
  assert.ok(answer?.endsWith(dmCutNotice) && answer.length <= dmReplyMax, 'the fixture has the cut answer');
  // Notices without the answer: the level raise, and a quota notice that is also in the 幕僚 conversation.
  const level = '這件工作想把動作上限從 A1 放寬到 A2，請在卡片上決定。';
  const quota = '本機 AI 額度用完，工作等待額度。';
  for (const [body, agentId] of [[level, agent.id], [quota, agent.id], [quota, null]]) {
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, task_id, agent_id)
      values (${'stm_' + randomUUID()}, ${f.tenantId}, ${f.ids.asker}, 'staff', ${body}, ${taskId}, ${agentId})`.execute(admin);
  }
  const removed = await f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(await f.tablesWith(output), []);
  assert.deepEqual((await f.dmRows(taskId)).sort(), [receipt, taskRemovedLabel, level, quota].sort());
});

void test('a handed-off answer or failure text, named by its Agent in the first Agent DM, is removed there', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const first = await f.personalAgent('asker');
  const second = await f.personalAgent('asker');
  const bridge = await f.bridge('asker');
  const handOff = async () => {
    const parent = (await f.send('asker', first.id, '請交接')).task.id;
    await bridge.claim(parent);
    const handed = await bridge.send('/tasks/' + parent + '/events', { events: [
      { type: 'handoff_request', to_agent_id: second.id, title: '幫忙', instructions: '接手', action_level: 'A0' }] });
    assert.equal(handed.status, 200, handed.text);
    const child = (handed.json as { results: { task_id?: string }[] }).results.at(0)?.task_id;
    assert.ok(child, handed.text);
    await bridge.complete(parent, '第一棒完成', '完成');
    await bridge.claim(child);
    return { parent, child };
  };
  const answered = secret('handed-answer');
  const failure = secret('handed-failure');
  const a = await handOff();
  await bridge.complete(a.child, answered + '，共 3 筆。', '摘要：' + answered);
  const b = await handOff();
  // Over 500 characters: the task keeps the start, the Agent DM the whole text.
  await bridge.fail(b.child, '失敗'.repeat(300) + failure);
  for (const [task, text] of [[a.child, answered], [b.child, failure]]) {
    assert.ok((await f.dmRows(task)).some((body) => body.includes(' 回答：\n\n') && body.includes(text)), 'the fixture has the named row');
    const removed = await f.call('core', '/tasks/' + task + '/output-removal', { reason: 'personal_data' });
    assert.equal(removed.status, 200, removed.text);
    assert.deepEqual(await f.tablesWith(text), []);
    assert.deepEqual(await f.dmRows(task), [taskRemovedLabel]);
  }
  // The first Agent's own answer is another task: unchanged.
  for (const { parent } of [a, b]) assert.ok((await f.dmRows(parent)).includes('第一棒完成'));
});

void test('what the Agent handed to other Agents goes with its output; one still running is told to the asker', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const first = await f.personalAgent('asker');
  const second = await f.personalAgent('asker');
  const bridge = await f.bridge('asker');
  const pii = secret('handed');
  const title = '通知 ' + pii;
  const handOff = async (count: number) => {
    const parent = (await f.send('asker', first.id, '請交接')).task.id;
    await bridge.claim(parent);
    const handed = await bridge.send('/tasks/' + parent + '/events', { events: Array.from({ length: count }, () => (
      { type: 'handoff_request', to_agent_id: second.id, title, instructions: '寄給 ' + pii, action_level: 'A0' })) });
    assert.equal(handed.status, 200, handed.text);
    const children = (handed.json as { results: { task_id?: string }[] }).results.flatMap((result) => result.task_id ?? []);
    assert.equal(children.length, count, handed.text);
    await bridge.complete(parent, '第一棒完成', '完成');
    return { parent, children };
  };
  const remove = async (taskId: string) => {
    const removed = await f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
    assert.equal(removed.status, 200, removed.text);
    return taskRemovalRecord.parse(removed.json);
  };

  // Finished: the other Agent's answer is its own task's output and stays; the title it was given goes from its notice.
  const done = await handOff(1);
  const finished = done.children[0];
  await bridge.claim(finished);
  await bridge.complete(finished, '第二棒的回答，跟通知有關', '第二棒完成');
  assert.ok((await f.stored()).includes('「' + title + '」'), 'the fixture has the title in a notice');
  assert.equal((await remove(done.parent)).sent_to_open_task, false);
  assert.deepEqual(await f.tablesWith(pii), []);
  assert.ok((await f.dmRows(finished)).some((body) => body.endsWith('第二棒的回答，跟通知有關')));
  assert.ok((await f.stored()).includes('「' + taskRemovedLabel + '」。\\n\\n第二棒完成'), 'the notice keeps the rest');

  // One with a runner, one not claimed yet.
  const open = await handOff(2);
  // Both were made in one transaction, so either can be the first.
  const taken = claimResponse.parse((await bridge.send('/claim', {})).json).task;
  const running = open.children.find((id) => id === taken?.task_id);
  const waiting = open.children.find((id) => id !== running);
  assert.ok(running && waiting);
  assert.ok(JSON.stringify(taken).includes(pii), 'the runner has the instructions');
  assert.equal((await remove(open.parent)).sent_to_open_task, true);
  assert.deepEqual(await f.tablesWith(pii), []);
  for (const id of open.children) {
    const task = taskRecord.parse((await f.call('asker', '/tasks/' + id)).json);
    assert.deepEqual([task.handoff.task.title, task.handoff.task.instructions], [taskRemovedLabel, taskRemovedLabel]);
  }
  // Not cancelled; the asker is told once. The one claimed later gets the label, not the text.
  assert.equal(taskRecord.parse((await f.call('asker', '/tasks/' + running)).json).status, 'running');
  const told = dmThreadPage.parse((await f.call('asker', '/staff/messages')).json).items.map((item) => item.body);
  assert.equal(told.filter((body) => body === outputRemovedNotice('personal_data', core) + taskRemovedHandoffSentNotice(core)).length, 1);
  assert.equal(told.filter((body) => body === outputRemovedNotice('personal_data', core)).length, 1);
  await bridge.complete(running, '完成', '完成');
  const later = await bridge.claim(waiting);
  assert.ok(!JSON.stringify(later).includes(pii));
  assert.ok(JSON.stringify(later).includes(taskRemovedLabel));

  const rows = (await f.auditRows()).filter((row) => row.action === 'task.output_removed').map((row) => row.metadata as Record<string, unknown>);
  assert.deepEqual(rows.map((row) => [row.handoff_count, row.sent_to_open_task]), [[1, false], [2, true]]);
});

void test('the text of its approval, decision and level raise cards goes; who decided what and when stays', async () => {
  const f = await fixture({ core: 'core' });
  const agent = await f.personalAgent('core');
  const bridge = await f.bridge('core');
  const pii = secret('cards');
  const optionId = pii.toLowerCase(); // option ids are the Agent's too
  const draft = '報價是 ' + secret('draft');
  const taskId = (await f.send('core', agent.id, '整理並寄出')).task.id;
  await bridge.claim(taskId);
  const open = async () => ({
    approvals: approvalList.parse((await f.call('core', agentApiPaths.approvals)).json).items,
    decisions: decisionCardList.parse((await f.call('core', agentApiPaths.decisionCards)).json).items,
    raises: levelRaiseList.parse((await f.call('core', dmApiPaths.levelRaises)).json).items,
  });
  const takeovers = async () => takeoverList.parse((await f.call('core', takeoverPaths.list)).json).items;
  const decide = async (path: string, body: object) => {
    const decided = await f.call('core', path, body);
    assert.equal(decided.status, 200, decided.text);
  };
  await bridge.events(taskId, [{ type: 'level_raise_request', to_level: 'A2', reason: '要改 ' + pii }]);
  await decide(dmApiPaths.decideLevelRaise((await open()).raises[0].id), { decision: 'approve' });
  // What the Agent said on its own, and an event with no words in it.
  await bridge.events(taskId, [{ type: 'agent_message', to_agent_ids: [], body: '客戶是 ' + pii }, { type: 'usage', tokens: 12 }]);
  for (const action of ['mail.send', '寄信給 ' + pii, pii, 'sms.0912345678.' + optionId]) {
    await bridge.events(taskId, [{ type: 'action_request', level: 'A3', action, detail: '收件人 ' + pii + '，NT$ 100' }]);
    const card = (await open()).approvals.find((item) => item.status === 'pending');
    assert.ok(card);
    await decide(agentApiPaths.decideApproval(card.id), { decision: 'approve', note: '我看過了' });
  }
  // a payment card (the items and the Agent's note hold the text; payment_bindings has fields only) and a
  // 「請你接手」 card.
  await bridge.events(taskId, [{ type: 'payment_request', merchant_origin: 'https://shop.example.test', payment_origins: [],
    items: [{ name: '假資料 ' + pii, quantity: 1 }], currency: 'TWD', subtotal: 100, shipping: 0, tax: 0, total: 100, agent_note: pii }]);
  const payment = (await open()).approvals.find((item) => item.status === 'pending');
  assert.ok(payment);
  await decide(agentApiPaths.decideApproval(payment.id), { decision: 'approve', note: '我看過了' });
  await bridge.events(taskId, [{ type: 'takeover_request', reason: 'sign_in', site_origin: 'https://shop.example.test', note: '帳號是 ' + pii }]);
  const takeover = (await takeovers())[0];
  await decide(takeoverPaths.resolve(takeover.id), { result: 'done' });
  await bridge.events(taskId, [{ type: 'decision_request', question: '要寄給 ' + pii + ' 嗎？', risk: '外流 ' + pii,
    options: [{ id: 'no', label: '不寄' }, { id: optionId, label: '寄給 ' + pii, detail: pii }], recommended: { option_id: optionId, reason: pii } }]);
  await decide(agentApiPaths.answerDecisionCard((await open()).decisions[0].id), { option_id: optionId, note: '快一點' });
  // The answered card has a draft as well.
  await sql`update decision_cards set answer = jsonb_set(answer, '{option_id}', '"no"'), speech_draft = ${draft}
    where tenant_id = ${f.tenantId} and task_id = ${taskId}`.execute(admin);
  // A task that did not start in an Agent DM says the question in the 幕僚 conversation (decisions.ts).
  await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, task_id)
    values (${'stm_' + randomUUID()}, ${f.tenantId}, ${f.ids.core}, 'staff', ${'這件工作需要你做個決定：' + pii + '\n請在決定卡上選擇。'}, ${taskId})`.execute(admin);
  // The longest text a card holds, with the personal data at its end.
  const typed = pii.padStart(approvalDetailMax, '字');
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, requested_by_bridge, kind,
      computer_use, status, decided_by, decided_at)
    select ${'apr_' + randomUUID()}, t.tenant_id, t.id, t.agent_id, t.origin_user_id, 'computer_use.type', ${'輸入 ' + pii},
      t.claimed_by_bridge, 'computer_use', ${JSON.stringify({ app: { bundle_id: 'com.apple.mail', name: '郵件' }, act: 'type',
        target: '收件人 ' + pii, text_preview: typed, text_length: typed.length })}::jsonb, 'rejected', t.origin_user_id, now()
    from agent_tasks t where t.id = ${taskId}`.execute(admin);
  // a vault fill also carries the vault item's name, which is often a login name.
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, requested_by_bridge, kind,
      computer_use, status, decided_by, decided_at)
    select ${'apr_' + randomUUID()}, t.tenant_id, t.id, t.agent_id, t.origin_user_id, 'computer_use.fill', ${'填入 ' + pii},
      t.claimed_by_bridge, 'computer_use', ${JSON.stringify({ app: { bundle_id: 'com.apple.Safari', name: 'Safari' }, act: 'fill',
        target: '帳號欄 ' + pii, text_preview: null,
        fill: { item_name: pii, field: 'username', site: 'https://shop.example.test' } })}::jsonb, 'rejected', t.origin_user_id, now()
    from agent_tasks t where t.id = ${taskId}`.execute(admin);
  // A card keeps all four parts of its MCP call or none of them.
  await sql`update approvals set mcp_server_key = ${'b'.repeat(32)}, mcp_tool = 'send', mcp_schema_hash = ${'c'.repeat(64)},
    mcp_args_sha256 = ${'a'.repeat(64)} where id = ${payment.id}`.execute(admin);
  const otherNote = 'mem_other_' + randomUUID().slice(0, 8);
  for (const [id, body, source] of [['mem_task_' + randomUUID().slice(0, 8), '客戶是 ' + pii, taskId], [otherNote, '喜歡簡短', 'tsk_other']] as const) {
    await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, written_by, data_level, source_task_id)
      values (${id}, ${f.tenantId}, ${agent.id}, ${f.ids.core}, ${body}, 'agent', 'internal', ${source})`.execute(admin);
  }
  await bridge.complete(taskId, '寄出了', '寄出了');
  const before = await open();
  const handedOver = await takeovers();
  const outcomes = async () => (await sql<{ status: string }>`select status, outcome, answered_at, delivered_at, due_at, created_at
    from decision_cards where tenant_id = ${f.tenantId} and task_id = ${taskId}`.execute(admin)).rows;
  const decisionBefore = await outcomes();
  assert.deepEqual(decisionBefore.map((card) => card.status), ['answered']);
  assert.deepEqual(await f.tablesWith(draft), ['decision_cards']);
  assert.deepEqual(before.decisions.map((card) => card.speech_draft), [draft], 'its asker reads the draft first');
  const found = await f.tablesWith(pii);
  assert.deepEqual(found, ['agent_memories', 'approvals', 'decision_cards', 'level_raises', 'staff_messages', 'takeovers', 'task_events'], 'the fixture has the text first');

  const removed = await f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(await f.tablesWith(pii), []);
  assert.deepEqual(await f.tablesWith(optionId), []);
  assert.deepEqual(await f.tablesWith(draft), []);
  // Every card still reads by its contract, with the label and the same decision.
  const after = await open();
  assert.deepEqual(after.approvals, before.approvals.map((card) => ({
    ...card, action: ['mail.send', 'payment.checkout', 'computer_use.type', 'computer_use.fill'].includes(card.action) ? card.action : taskRemovedLabel,
    detail: taskRemovedLabel,
    ...(card.computer_use && { computer_use: { ...card.computer_use, target: taskRemovedLabel,
      text_preview: card.computer_use.text_preview && taskRemovedLabel,
      ...(card.computer_use.fill && { fill: { ...card.computer_use.fill, item_name: taskRemovedLabel } }) } }),
  })));
  assert.deepEqual(await takeovers(), handedOver.map((card) => ({ ...card, note: taskRemovedLabel })));
  assert.deepEqual(after.raises, before.raises.map((card) => ({ ...card, reason: taskRemovedLabel })));
  assert.deepEqual(after.decisions, before.decisions.map((card) => ({
    ...card, question: taskRemovedLabel, risk: taskRemovedLabel, speech_draft: taskRemovedLabel,
    options: ['option_1', 'option_2'].map((id) => ({ id, label: taskRemovedLabel, detail: '' })),
    recommended: { option_id: 'option_2', reason: taskRemovedLabel }, answer: { option_id: 'option_1', note: '快一點' },
  })));
  assert.deepEqual(await outcomes(), decisionBefore, 'the same status, outcome and times');
  const bodies = (await sql<{ body: string }>`select body from staff_messages where tenant_id = ${f.tenantId}
    and task_id = ${taskId}`.execute(admin)).rows.map((row) => row.body);
  assert.ok(bodies.includes('決定：' + taskRemovedLabel + '\n快一點'), 'the asker keeps their own note');
  assert.ok(bodies.includes('這件工作需要你做個決定：' + taskRemovedLabel));
  assert.ok(bodies.some((body) => body.endsWith('（A3）：mail.send\n' + taskRemovedLabel)));
  assert.ok(bodies.some((body) => body.endsWith('（A3）：' + taskRemovedLabel)));
  assert.ok(bodies.includes(outputRemovedNotice('personal_data', core) + taskRemovedMemoriesNotice), 'the asker hears that the notes went too');
  // The fingerprint of the action and detail goes too; every event with words keeps its type and Bridge (a late
  // report), and the token count stays.
  const left = (await sql<{ prints: string; keys: string[]; kinds: string[]; tokens: number }>`select
    (select count(match_hmac) from approvals where task_id = ${taskId}) as prints,
    (select array_agg(distinct k order by k) from task_events e, jsonb_object_keys(e.payload) k where e.task_id = ${taskId}
      and e.type not in ('usage', 'engine_changed')) as keys,
    (select array_agg(distinct type order by type) from task_events where task_id = ${taskId}) as kinds,
    (select (payload->>'tokens')::int from task_events where task_id = ${taskId} and type = 'usage') as tokens`.execute(admin)).rows[0];
  assert.deepEqual(left, { prints: '0', keys: ['bridge_id', 'type'], tokens: 12, kinds: ['action_request', 'agent_message',
    'decision_request', 'level_raise_request', 'payment_request', 'takeover_request', 'usage'] });
  assert.deepEqual((await sql`select id, mcp_args_sha256 from approvals where task_id = ${taskId} and mcp_args_sha256 is not null`
    .execute(admin)).rows, [{ id: payment.id, mcp_args_sha256: '0'.repeat(64) }]);
  const audited = (await f.auditRows()).find((row) => row.action === 'task.output_removed')?.metadata as Record<string, unknown>;
  assert.deepEqual((await sql<{ id: string }>`select id from agent_memories where tenant_id = ${f.tenantId}`.execute(admin)).rows,
    [{ id: otherNote }], 'only the note from this task goes');
  assert.equal(audited.memory_count, 1);
  assert.equal(audited.card_count, 10, 'seven approvals, the takeover, the decision and the level raise');
});

/** A finished task with a card that has a draft; its asker answered the card, or never did. */
async function heldDraft(f: Fixture, bridge: Awaited<ReturnType<Fixture['bridge']>>, agentId: string, status: 'pending' | 'answered') {
  const taskId = (await f.send('core', agentId, '回覆頻道')).task.id;
  await bridge.claim(taskId);
  await bridge.complete(taskId, '整理好了', '整理好了');
  const [cardId, draft] = ['dcc_' + randomUUID(), '報價是 ' + secret('draft')];
  await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, speech_draft, due_at,
      status, answer, outcome, answered_at, delivered_at)
    select ${cardId}, t.tenant_id, t.id, t.agent_id, t.origin_user_id, '這則 Agent 草稿涉及金額，你希望怎麼處理？',
      ${JSON.stringify([{ id: 'revise', label: '請 Agent 改寫' }, { id: 'discard', label: '放棄這則發言' }])}::jsonb, ${draft},
      now() + interval '1 hour', ${status}, a.answer, a.outcome, a.answered_at, a.delivered_at
    from agent_tasks t left join (select '{"option_id":"discard","note":"先不要發"}'::jsonb as answer, 'answered' as outcome,
      now() - interval '2 minutes' as answered_at, now() - interval '1 minute' as delivered_at) a on ${status} = 'answered'
    where t.tenant_id = ${f.tenantId} and t.id = ${taskId}`.execute(admin);
  return { taskId, cardId, draft };
}

void test('a draft on a decision card becomes the label with the output, in the database and the API; that of another task stays', async () => {
  const f = await fixture({ core: 'core', other: 'core' });
  const agent = await f.personalAgent('core');
  const bridge = await f.bridge('core');
  // The asker never answered the first one.
  const gone = await heldDraft(f, bridge, agent.id, 'pending');
  const kept = await heldDraft(f, bridge, agent.id, 'answered');
  const plain = 'dcc_' + randomUUID();
  await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, status, due_at)
    select ${plain}, tenant_id, task_id, agent_id, origin_user_id, question, options, 'stopped', due_at
    from decision_cards where id = ${gone.cardId}`.execute(admin);
  const cards = async (who: string) => {
    const { text, json } = await f.call(who, agentApiPaths.decisionCards);
    return { text, drafts: Object.fromEntries(decisionCardList.parse(json).items.map((card) => [card.id, card.speech_draft])) };
  };
  assert.deepEqual((await cards('core')).drafts, { [gone.cardId]: gone.draft, [kept.cardId]: kept.draft, [plain]: undefined },
    'the asker reads both first');
  assert.deepEqual(await f.tablesWith(gone.draft), ['decision_cards']);

  const removed = await f.call('core', '/tasks/' + gone.taskId + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(await f.tablesWith(gone.draft), []);
  assert.deepEqual(await f.tablesWith(kept.draft), ['decision_cards']);
  const after = await cards('core');
  assert.ok(!after.text.includes(gone.draft));
  assert.deepEqual(after.drafts, { [gone.cardId]: taskRemovedLabel, [kept.cardId]: kept.draft, [plain]: undefined });
  // The card is still its asker's alone, and an answer that comes late does nothing.
  assert.deepEqual((await cards('other')).drafts, {});
  await f.expectError(f.call('core', agentApiPaths.answerDecisionCard(gone.cardId), { option_id: 'option_1' }), 409, 'CONFLICT');
});

void test('migration 183: drafts of outputs removed before it become the label in every company; a task not removed keeps its own', async () => {
  const held = async () => {
    const f = await fixture({ core: 'core' });
    const agent = await f.personalAgent('core');
    const bridge = await f.bridge('core');
    const [answered, waiting] = [await heldDraft(f, bridge, agent.id, 'answered'), await heldDraft(f, bridge, agent.id, 'pending')];
    return { f, removed: [answered, waiting], kept: await heldDraft(f, bridge, agent.id, 'answered') };
  };
  const companies = [await held(), await held()];
  await rolledBack(admin, async (tx) => {
    for (const { f, removed } of companies) {
      for (const card of removed) await removeAsBefore(tx, { tenantId: f.tenantId, userId: f.ids.core }, card.taskId);
    }
    const others = async () => (await sql`select to_jsonb(d) - 'speech_draft' as card from decision_cards d
      where d.tenant_id in (${companies[0].f.tenantId}, ${companies[1].f.tenantId}) order by d.id`.execute(tx)).rows;
    const before = await others();
    for (const { f, removed } of companies) {
      for (const card of removed) {
        assert.deepEqual(await tablesWith(tx, f.tenantId, card.draft), ['decision_cards'], 'the fixture has the draft first');
      }
    }
    await clearAlreadyRemoved(tx, '183-task-removal-cards.sql');
    for (const { f, removed, kept } of companies) {
      for (const card of removed) assert.deepEqual(await tablesWith(tx, f.tenantId, card.draft), []);
      assert.deepEqual(await tablesWith(tx, f.tenantId, kept.draft), ['decision_cards']);
    }
    assert.deepEqual(await others(), before, 'nothing else on a card changes: not its status, answer or times');
    // ctid is where the row is stored: an update moves it, even one that writes the same values.
    const stored = async () => (await sql<{ at: string; id: string; speech_draft: string }>`select d.ctid::text as at, d.id, d.speech_draft
      from decision_cards d where d.tenant_id in (${companies[0].f.tenantId}, ${companies[1].f.tenantId}) order by d.id`.execute(tx)).rows;
    const once = await stored();
    for (const card of companies.flatMap(({ removed }) => removed)) {
      assert.equal(once.find((row) => row.id === card.cardId)?.speech_draft, taskRemovedLabel);
    }
    await clearAlreadyRemoved(tx, '183-task-removal-cards.sql');
    assert.deepEqual(await stored(), once, 'a second run changes no row');
  });
});

void test('every kind of event loses its words, the dispatch ones too; only the token count and the engine stay whole', async () => {
  const f = await fixture({ core: 'core' });
  const agent = await f.personalAgent('core');
  const bridge = await f.bridge('core');
  const pii = secret('events');
  const taskId = (await f.send('core', agent.id, '整理名單')).task.id;
  await bridge.claim(taskId);
  // The kinds come from the database, so one that a later migration adds is tested here too.
  const { def } = (await sql<{ def: string }>`select pg_get_constraintdef(oid) as def from pg_constraint
    where conrelid = 'task_events'::regclass and conname = 'task_events_type_check'`.execute(admin)).rows[0];
  const kinds = [...def.matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1]);
  for (const kind of ['request', 'accept', 'return', 'transfer', 'submit', 'redispatch', 'review', 'rollup_note', 'update']) {
    assert.ok(kinds.includes('dispatch_' + kind), kind);
  }
  const whole = ['usage', 'engine_changed'];
  const worded = kinds.filter((kind) => !whole.includes(kind));
  for (const kind of worded) {
    await sql`insert into task_events (tenant_id, task_id, type, payload) values (${f.tenantId}, ${taskId}, ${kind},
      ${JSON.stringify({ type: kind, bridge_id: 'brg_x', title: pii, reason: pii, summary: pii, note: pii })})`.execute(admin);
  }
  await bridge.complete(taskId, '整理好了', '整理好了');
  assert.deepEqual(await f.tablesWith(pii), ['task_events'], 'the fixture has the text first');

  const removed = await f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(await f.tablesWith(pii), []);
  const left = (await sql<{ type: string; payload: object }>`select distinct type, payload from task_events
    where task_id = ${taskId} and payload->>'bridge_id' = 'brg_x'`.execute(admin)).rows;
  const deleted = ['text', 'text_delta', 'step'];
  assert.deepEqual(left.sort((a, b) => a.type < b.type ? -1 : 1), worded.filter((kind) => !deleted.includes(kind)).sort()
    .map((kind) => ({ type: kind, payload: { type: kind, bridge_id: 'brg_x' } })));
});

void test('a database migrated from scratch, where 132 runs before 140 makes takeovers, removes a task with a takeover card', async () => {
  // The order this database was made in: br_remove_task_output (132) names a table that did not exist yet.
  const made = (await sql<{ first: boolean }>`select (select min(oid::bigint) from pg_proc where proname = 'br_remove_task_output')
    < 'takeovers'::regclass::oid::bigint as first`.execute(admin)).rows[0];
  assert.equal(made.first, true);
  const f = await fixture({ core: 'core' });
  const agent = await f.personalAgent('core');
  const bridge = await f.bridge('core');
  const pii = secret('handover');
  const taskId = (await f.send('core', agent.id, '登入後整理')).task.id;
  await bridge.claim(taskId);
  await bridge.events(taskId, [{ type: 'takeover_request', reason: 'passkey', site_origin: 'https://shop.example.test', note: '帳號是 ' + pii }]);
  const cards = async () => takeoverList.parse((await f.call('core', takeoverPaths.list)).json).items;
  const [card] = await cards();
  assert.equal((await f.call('core', takeoverPaths.resolve(card.id), { result: 'done' })).status, 200);
  await bridge.complete(taskId, '完成', '完成');
  const [answered] = await cards();
  assert.deepEqual((await f.tablesWith(pii)).sort(), ['task_events', 'takeovers'].sort(), 'the fixture has the text first');
  const removed = await f.call('core', '/tasks/' + taskId + '/output-removal', { reason: 'personal_data' });
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(await f.tablesWith(pii), []);
  assert.deepEqual(await cards(), [{ ...answered, note: taskRemovedLabel }]);
});

void test('attachment: tombstone, download 404, listed as removed; unsent files are not covered; audited', async () => {
  const f = await fixture({ core: 'core', asker: 'inner', other: 'outer' });
  const agent = await f.personalAgent('asker');
  const bridge = await f.bridge('asker');
  const pasted = secret('file');
  const file = await f.upload('asker', agent.id, '名單-' + pasted + '.txt', '身分證字號 ' + pasted);
  const sent = await f.send('asker', agent.id, '看附檔', [file.id]);
  const claimed = await bridge.claim(sent.task.id);
  assert.ok(JSON.stringify(claimed).includes(pasted), 'the runner got the file');
  await bridge.complete(sent.task.id, '看完了', '看完了');
  assert.equal((await f.call('asker', dmApiPaths.attachment(file.id))).status, 200);

  await f.expectError(f.call('other', dmApiPaths.removeAttachment(file.id), { reason: 'personal_data' }), 403, 'FORBIDDEN');
  const removed = await f.call('core', dmApiPaths.removeAttachment(file.id), { reason: 'personal_data' });
  assert.equal(removed.status, 200, removed.text);
  const record = taskRemovalRecord.parse(removed.json);
  assert.deepEqual([record.target, record.task_id, record.attachment_id, record.sent_to_open_task],
    ['attachment', sent.task.id, file.id, false]);

  // Download 404 (the asker's own route); the thread lists it as removed with the label; no bytes, no name left.
  await f.expectError(f.call('asker', dmApiPaths.attachment(file.id)), 404, 'NOT_FOUND');
  const thread = dmThreadPage.parse((await f.call('asker', dmApiPaths.messages(agent.id))).json);
  const listed = thread.items.flatMap((item) => item.attachments ?? []).find((item) => item.id === file.id);
  assert.deepEqual([listed?.status, listed?.name, listed?.size], ['removed', taskRemovedLabel, 0]);
  assert.ok(!(await readPaths(f, 'asker', agent.id, sent.task.id)).includes(pasted));
  assert.ok(!(await f.stored()).includes(pasted));
  const size = (await sql<{ n: number }>`select octet_length(content) as n from attachments where id = ${file.id}`.execute(admin)).rows.at(0);
  assert.equal(size?.n, 0);
  assert.ok((await f.call('asker', '/staff/messages')).text.includes(attachmentRemovedNotice('personal_data', core)));

  await f.expectError(f.call('core', dmApiPaths.removeAttachment(file.id), { reason: 'personal_data' }), 409, 'CONFLICT');
  // The app role may update task_id only: it cannot move the tombstone to another task.
  const other = await f.send('asker', agent.id, '別的工作');
  await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.asker }, (tx) =>
    sql`update attachments set task_id = ${other.task.id} where id = ${file.id}`.execute(tx)), /a removed attachment cannot change/);
  // Not sent yet: the uploader's own (they delete it), not a task attachment.
  const unsent = await f.upload('asker', agent.id, 'draft.txt', 'draft');
  await f.expectError(f.call('core', dmApiPaths.removeAttachment(unsent.id), { reason: 'other' }), 404, 'NOT_FOUND');

  const rows = (await f.auditRows()).filter((row) => row.action === 'task.attachment_removed');
  assert.deepEqual(rows, [{
    action: 'task.attachment_removed', actor_id: f.ids.core, object_id: file.id,
    metadata: { task_id: sent.task.id, reason: 'personal_data', single_actor: true, sent_to_open_task: false },
  }]);
  assert.ok(!JSON.stringify(await f.auditRows()).includes(pasted));
});

void test('attachment of a running task: not cancelled, the runner cannot fetch it any more, the asker is told', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const agent = await f.personalAgent('asker');
  const bridge = await f.bridge('asker');
  const file = await f.upload('asker', agent.id, 'scan.txt', secret('running'));
  const sent = await f.send('asker', agent.id, '處理附檔', [file.id]);
  await bridge.claim(sent.task.id);
  assert.equal((await bridge.send('/tasks/' + sent.task.id + '/attachments/' + file.id)).status, 200);

  const removed = await f.call('core', dmApiPaths.removeAttachment(file.id), { reason: 'credential' });
  assert.equal(removed.status, 200, removed.text);
  assert.equal(taskRemovalRecord.parse(removed.json).sent_to_open_task, true);
  assert.equal((await bridge.send('/tasks/' + sent.task.id + '/attachments/' + file.id)).status, 404);
  assert.equal(taskRecord.parse((await f.call('asker', '/tasks/' + sent.task.id)).json).status, 'running');
  assert.ok((await f.call('asker', '/staff/messages')).text.includes(taskRemovedAttachmentSentNotice(core)));
  // A later claim (lease expiry, restart) no longer lists it.
  await sql`update agent_tasks set claimed_by_bridge = null, status = 'queued' where id = ${sent.task.id}`.execute(admin);
  const again = await bridge.claim(sent.task.id);
  assert.ok(!JSON.stringify(again).includes(file.id));
  const audited = (await f.auditRows()).filter((row) => row.action === 'task.attachment_removed');
  assert.deepEqual(audited.map((row) => row.metadata), [
    { task_id: sent.task.id, reason: 'credential', single_actor: true, sent_to_open_task: true },
  ]);
});

/** Fake finished tasks with the copies finish(), summarizeRequest and channelSummary write (as the admin role). */
async function fakeTask(f: Fixture, tx: DbTransaction, who: string, values: {
  status: string; summary: string | null; result: string | null; errorKind?: string | null; errorMessage?: string | null;
  requestId: string;
}) {
  const agent = (await sql<{ id: string }>`select id from agents where tenant_id = ${f.tenantId} and owner_id = ${f.ids[who]}
    and kind = 'staff'`.execute(tx)).rows.at(0)?.id;
  assert.ok(agent);
  const id = 'tsk_f_' + randomUUID().slice(0, 12);
  const handoff = 'hnd_' + id.slice(4);
  await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, body)
    values (${handoff}, ${f.tenantId}, ${f.ids[who]}, ${agent}, 1, ${JSON.stringify({
      task: { title: '整理名單', instructions: '整理名單', expected_output: '' }, context: { message_ids: [], source_ids: [] },
    })}::jsonb)`.execute(tx);
  await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
      request_id, summary, result, error_kind, error_message, created_at)
    values (${id}, ${f.tenantId}, ${handoff}, ${agent}, ${f.ids[who]}, ${values.status}, 'bridge', 'internal', ${values.requestId},
      ${values.summary}, ${values.result}, ${values.errorKind ?? null}, ${values.errorMessage ?? null}, now() - interval '1 hour')`.execute(tx);
  return { id, agent };
}

void test('copies: request summary, channel summaries (linked and older), failure text; unrelated rows unchanged', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const pii = secret('copies');
  const summary = '摘要\n  ' + pii + '　結尾';
  const room = channelRecord.parse((await f.call('core', '/channels', {
    name: 'room-' + randomUUID().slice(0, 8), visibility: 'public', member_ids: [f.ids.asker],
  })).json);
  const ids = await admin.transaction().execute(async (tx) => {
    const request = 'req_' + randomUUID().slice(0, 12);
    const done = await fakeTask(f, tx, 'asker', { status: 'succeeded', summary, result: '全文 ' + pii, requestId: request });
    const failed = await fakeTask(f, tx, 'asker', { status: 'failed', summary: null, result: null, errorMessage: '失敗：' + pii,
      requestId: 'req_' + randomUUID().slice(0, 12) });
    const other = await fakeTask(f, tx, 'asker', { status: 'succeeded', summary: '別的摘要', result: '別的', requestId: request });
    const say = async (body: string, extra: { task?: string; agent?: string; request?: string; isSummary?: boolean }) => {
      const id = 'stm_' + randomUUID();
      await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, task_id, agent_id, request_id, is_summary)
        values (${id}, ${f.tenantId}, ${f.ids.asker}, 'staff', ${body}, ${extra.task ?? null},
          ${extra.agent ?? null}, ${extra.request ?? null}, ${extra.isSummary ?? false})`.execute(tx);
      return id;
    };
    const notice = await say('@a 完成了「整理名單」。\n\n' + summary, { task: done.id, request });
    const dmAnswer = await say('全文 ' + pii, { task: done.id, agent: done.agent, request });
    const dmFailure = await say('失敗：' + pii + '（後面還有）', { task: failed.id, agent: failed.agent });
    const otherNotice = await say('@a 完成了「整理名單」。\n\n別的摘要', { task: other.id, request });
    // summarizeRequest: whitespace runs made one space, 400 characters.
    const requestSummary = await say('這次交辦的 2 項工作都結束了（完成 2 項）：\n- @a：完成。' + summary.replace(/\s+/g, ' ')
      + '\n- @a：完成。別的摘要', { request, isSummary: true });
    const detail = async (body: string, taskId: string | null, at: string) => {
      const id = 'msg_' + randomUUID();
      await sql`update channels set last_seq = last_seq + 1 where id = ${room.id}`.execute(tx);
      await sql`insert into messages (id, tenant_id, channel_id, seq, topic, body, author_id, kind, created_at)
        select ${id}, ${f.tenantId}, ${room.id}, last_seq, 'general', '幕僚工作狀態已更新。', ${f.ids.asker}, 'agent_summary',
          now() - ${at}::interval from channels where id = ${room.id}`.execute(tx);
      await sql`insert into agent_summary_details (tenant_id, message_id, agent_id, body, task_id)
        values (${f.tenantId}, ${id}, ${done.agent}, ${body}, ${taskId})`.execute(tx);
      return id;
    };
    const linked = await detail('@a 完成：整理名單\n' + summary, done.id, '10 minutes');
    const legacy = await detail('@a 完成：整理名單\n' + summary, null, '5 minutes');
    const earlier = await detail('@a 完成：整理名單\n' + summary, null, '2 hours');
    return { done: done.id, failed: failed.id, other: other.id, notice, dmAnswer, dmFailure, otherNotice, requestSummary,
      linked, legacy, earlier };
  });
  for (const task of [ids.done, ids.failed]) {
    const removed = await f.call('core', '/tasks/' + task + '/output-removal', { reason: 'personal_data' });
    assert.equal(removed.status, 200, removed.text);
  }
  const body = async (id: string) => (await sql<{ body: string }>`select body from staff_messages where id = ${id}`.execute(admin)).rows.at(0)?.body;
  const detailOf = async (id: string) => (await sql<{ body: string }>`select body from agent_summary_details where message_id = ${id}`.execute(admin)).rows.at(0)?.body;
  assert.equal(await body(ids.notice), '@a 完成了「整理名單」。\n\n' + taskRemovedLabel);
  assert.equal(await body(ids.dmAnswer), taskRemovedLabel);
  assert.equal(await body(ids.dmFailure), taskRemovedLabel);
  assert.equal(await body(ids.otherNotice), '@a 完成了「整理名單」。\n\n別的摘要');
  assert.equal(await body(ids.requestSummary),
    '這次交辦的 2 項工作都結束了（完成 2 項）：\n- @a：完成。' + taskRemovedLabel + '\n- @a：完成。別的摘要');
  assert.equal(await detailOf(ids.linked), '@a 完成：整理名單\n' + taskRemovedLabel);
  assert.equal(await detailOf(ids.legacy), '@a 完成：整理名單\n' + taskRemovedLabel);
  // Posted before the task existed: cannot quote it, left alone.
  assert.equal(await detailOf(ids.earlier), '@a 完成：整理名單\n' + summary);
  const failed = (await sql<{ error_message: string }>`select error_message from agent_tasks where id = ${ids.failed}`.execute(admin)).rows.at(0);
  assert.equal(failed?.error_message, taskRemovedLabel);
  const other = (await sql<{ summary: string }>`select summary from agent_tasks where id = ${ids.other}`.execute(admin)).rows.at(0);
  assert.equal(other?.summary, '別的摘要');
  const metadata = (await f.auditRows()).filter((row) => row.action === 'task.output_removed').map((row) => row.metadata);
  assert.deepEqual(metadata, [
    { task_id: ids.done, reason: 'personal_data', single_actor: true, staff_message_count: 3, summary_count: 2, event_count: 0, ...noCards },
    { task_id: ids.failed, reason: 'personal_data', single_actor: true, staff_message_count: 1, summary_count: 0, event_count: 0, ...noCards },
  ]);
});

void test('a request summary that does not quote the line as written is replaced whole', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const pii = secret('reworded');
  const request = 'req_' + randomUUID().slice(0, 12);
  const summaryId = 'stm_' + randomUUID();
  const task = await admin.transaction().execute(async (tx) => {
    const done = await fakeTask(f, tx, 'asker', { status: 'succeeded', summary: '摘要 ' + pii, result: pii, requestId: request });
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, request_id, is_summary)
      values (${summaryId}, ${f.tenantId}, ${f.ids.asker}, 'staff', ${'改寫過的格式：' + pii.split('-').join(' - ')}, ${request}, true)`.execute(tx);
    return done.id;
  });
  assert.equal((await f.call('core', '/tasks/' + task + '/output-removal', { reason: 'other' })).status, 200);
  const body = (await sql<{ body: string }>`select body from staff_messages where id = ${summaryId}`.execute(admin)).rows.at(0)?.body;
  assert.equal(body, '這次交辦的工作都結束了。其中一項工作的成果' + taskRemovedLabel + '，請到各項工作查看。');
});

void test('the database refuses anyone outside the core tier, whatever the API does', async () => {
  const f = await fixture({ core: 'core', asker: 'inner' });
  const task = await admin.transaction().execute(async (tx) =>
    (await fakeTask(f, tx, 'asker', { status: 'succeeded', summary: 's', result: 'r', requestId: 'req_' + randomUUID().slice(0, 12) })).id);
  for (const call of [sql`select br_remove_task_output(${task})`, sql`select br_remove_task_attachment('att_nothing')`]) {
    await assert.rejects(withSession(db, { tenantId: f.tenantId, userId: f.ids.asker }, (tx) => call.execute(tx)),
      (error: { code?: string }) => error.code === '42501');
  }
  const row = (await sql<{ result: string }>`select result from agent_tasks where id = ${task}`.execute(admin)).rows.at(0);
  assert.equal(row?.result, 'r');
});
