// What a Bridge is handed at claim and on heartbeat has its keys masked.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'kysely';
import { audit, maskHandedOver, maskedText } from '@brain-ripple/audit';
import { agentDetail } from '@brain-ripple/contracts/agents';
import { bridgePairResult, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import type { claimResponse } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmSendResult } from '@brain-ripple/contracts/dm';
import { AgentAccess } from '../src/agents.ts';
import { createApp } from '../src/app.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb, withSession } from '../src/db.ts';
import { handOver, handoverRecordMs } from '../src/handover.ts';
import { localKey } from '../src/local-scope.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { TestAuthzSync } from './fga-test.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set DATABASE_URL and DATABASE_ADMIN_TEST_URL to the local migrated fixture databases');
const db = openDb(url);
const admin = openDb(adminUrl);
const sync = new TestAuthzSync(db, memoryAuthz(), () => undefined);

// A company of its own: one test holds the company's audit log for a while.
const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_handover_' + suffix;
const alice = 'usr_handover_alice_' + suffix;
const pepper = 'test-pepper-' + suffix;
const logged: string[] = [];
const access = new AgentAccess(sync);
const serverSecret = 'made-up-server-secret-' + suffix;
const orchestrator = new Orchestrator(db, audit, access, { log: (message) => { logged.push(message); }, serverSecrets: [serverSecret] });
/** `claimWaitMs`: how long a claim waits for work. */
const appWith = (claimWaitMs: number) => createApp(db,
  (request) => Promise.resolve(request.headers.get('cookie') === 'alice' ? { tenantId, userId: alice } : null),
  audit, { agentAccess: access, orchestrator, bridgeTokenPepper: pepper, claimWaitMs });
const app = appWith(300);
const patient = appWith(10_000);

/** A made-up key of a known kind, another one for each number. */
const fake = (number: number) => 'AKIA' + String(number).padStart(16, 'Q7');
/** Words around a key, to tell that the text came with its key masked and nothing else changed. */
const words = (name: string, key: string) => name + '開頭 ' + key + ' ' + name + '結尾';
const counted = (count: number) => ({ source: 'bridge_handover', masked: [{ rule: 'akia', count }] });

let token = '';
let bridgeId = '';
let agentId = '';

const call = async (path: string, body: object) => {
  const response = await app.request(path, {
    method: 'POST', headers: { cookie: 'alice', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json() as Promise<unknown>;
};
const asBridge = async (path: string, body: object, to = app) => {
  const response = await to.request('/api/bridge' + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json() as Promise<unknown>;
};
const heartbeat = async (running: string[] = []) => heartbeatResponse.parse(await asBridge('/heartbeat',
  { accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }], running_task_ids: running }));
/** Not checked against its shape here, so that a field masked by mistake shows as just that. */
const claim = async (to = app) => {
  const { task } = await asBridge('/claim', {}, to) as ReturnType<typeof claimResponse.parse>;
  assert.ok(task, 'the claim was given work');
  return task;
};

/** Work the asker gave the Agent in a direct message. No route takes a key, so the tests write theirs into the row. */
const ask = async (conversation: 'new' | 'continue' = 'new') =>
  dmSendResult.parse(await call(dmApiPaths.messages(agentId), { body: '整理這份設定', conversation })).task.id;
const setPrompt = (taskId: string, text: string) => sql`update handoffs h
  set body = jsonb_set(h.body, '{task,instructions}', to_jsonb(${text}::text)) from agent_tasks t
  where h.tenant_id = ${tenantId} and t.tenant_id = h.tenant_id and t.handoff_id = h.id and t.id = ${taskId}`.execute(admin);
const setSystemPrompt = (text: string) => sql`update agents set system_prompt = ${text} where tenant_id = ${tenantId} and id = ${agentId}`
  .execute(admin);
const finish = (taskId: string, result: string) => sql`update agent_tasks set status = 'succeeded', result = ${result}, finished_at = now()
  where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin);
/** Work this Bridge is doing. */
const running = async () => {
  const taskId = await ask();
  await sql`update agent_tasks set status = 'running', claimed_by_bridge = ${bridgeId}, lease_until = now() + interval '5 minutes'
    where tenant_id = ${tenantId} and id = ${taskId}`.execute(admin);
  return taskId;
};
const instruct = (taskId: string, body: string) => sql`insert into task_instructions (id, tenant_id, task_id, origin_user_id, body, delivery)
  values (${'ins_' + randomUUID()}, ${tenantId}, ${taskId}, ${alice}, ${body}, 'live')`.execute(admin);
const workItem = async (title: string, description = '') => {
  const id = 'wi_' + randomUUID();
  await sql`insert into work_items (id, tenant_id, title, description, owner_id, status, created_by, data_level)
    values (${id}, ${tenantId}, ${title}, ${description}, ${alice}, 'open', ${alice}, 'public')`.execute(admin);
  return id;
};
const recorded = async (taskId: string) => (await sql<{ metadata: unknown }>`select metadata from audit_records
  where tenant_id = ${tenantId} and object_id = ${taskId} and action = 'task.secret_masked' order by seq`.execute(admin))
  .rows.map((row) => row.metadata);
const texts = async (query: ReturnType<typeof sql<{ text: string }>>) => (await query.execute(admin)).rows.map((row) => row.text);

const lockAudit = sql`select pg_advisory_xact_lock(hashtextextended(${'brain_ripple.audit:' + tenantId}, 0))`;
/** Holds the company's audit log as a slow writer does. Lets go by itself, so nothing can wait for it for ever. */
async function holdAuditLog() {
  let letGo: () => void = () => undefined;
  let taken: () => void = () => undefined;
  let held = true;
  const free = new Promise<void>((resolve) => { letGo = resolve; });
  const locked = new Promise<void>((resolve) => { taken = resolve; });
  const timer = setTimeout(() => { held = false; letGo(); }, 10_000);
  const over = admin.transaction().execute(async (tx) => {
    await lockAudit.execute(tx);
    taken();
    await free;
  });
  await Promise.race([locked, over]);
  return {
    held: () => held,
    release: async () => {
      clearTimeout(timer);
      letGo();
      await over;
    },
  };
}

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'Handover fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'Handover fixture', ${tenantId}, now())`
      .execute(tx);
    await tx.insertInto('user').values({ id: alice, name: alice, email: alice + '@example.test', emailVerified: true }).execute();
    await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: alice, role: 'admin', createdAt: new Date() })
      .execute();
    await sql`update member_tiers set tier = 'core' where tenant_id = ${tenantId} and user_id = ${alice}`.execute(tx);
  });
  await withSession(db, { tenantId, userId: alice }, (tx) => sql`select br_create_staff(${tenantId}, ${alice})`.execute(tx));
  const tenant = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, tenant);
  assert.equal(await sync.flush(tenantId, [tenant]), true);
  agentId = agentDetail.parse(await call('/api/agents', {
    kind: 'personal', name: '設定助理', system_prompt: '用短句回答。', runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理設定', skills: [], examples: [] },
  })).id;
  const paired = bridgePairResult.parse(await call('/api/bridges', { device_name: '測試筆電' }));
  token = paired.token;
  bridgeId = paired.bridge.id;
  await heartbeat();
});

// Also after a test that failed: the next one starts with no work and no key.
afterEach(async () => {
  await sql`update agent_tasks set status = 'succeeded', result = coalesce(result, '好了'), finished_at = now()
    where tenant_id = ${tenantId} and status <> 'succeeded'`.execute(admin);
  await setSystemPrompt('用短句回答。');
  await sql`delete from agent_memories where tenant_id = ${tenantId} and agent_id = ${agentId}`.execute(admin);
});

after(async () => {
  await sync.stopRetry();
  await db.destroy();
  await admin.destroy();
});

void test('work a Bridge claims comes with its keys masked, and the stored texts are not changed', async () => {
  const keys = { asked: fake(1), answered: fake(2), prompt: fake(3), settings: fake(4), item: fake(5), file: fake(6), note: fake(7) };
  const earlier = await ask();
  await setPrompt(earlier, words('前一則', keys.asked));
  await finish(earlier, words('前一次回答', keys.answered));

  const item = await workItem('整理設定', words('工作說明', keys.item));
  const taskId = await ask('continue');
  await setPrompt(taskId, words('問題', keys.prompt));
  await sql`update handoffs h set body = jsonb_set(h.body, '{context,work_item_id}', to_jsonb(${item}::text)) from agent_tasks t
    where h.tenant_id = ${tenantId} and t.tenant_id = h.tenant_id and t.handoff_id = h.id and t.id = ${taskId}`.execute(admin);
  await setSystemPrompt(words('設定', keys.settings));
  const file = Buffer.from(words('附檔', keys.file));
  await sql`insert into attachments (id, tenant_id, owner_id, agent_id, name, mime_type, size, data_level, content, task_id)
    values (${'att_' + randomUUID()}, ${tenantId}, ${alice}, ${agentId}, 'settings.txt', 'text/plain', ${file.length}, 'public', ${file},
      ${taskId})`.execute(admin);
  await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, pinned, written_by, data_level)
    values (${'mem_' + randomUUID()}, ${tenantId}, ${agentId}, ${alice}, ${words('記憶', keys.note)}, true, 'owner', 'public')`
    .execute(admin);

  const task = await claim();
  assert.equal(task.task_id, taskId);
  const answer = JSON.stringify(task);
  for (const [name, key] of Object.entries(keys)) assert.ok(!answer.includes(key), name + ': the key was handed over');
  assert.deepEqual(task.history, [{ role: 'user', text: words('前一則', maskedText) }, { role: 'agent', text: words('前一次回答', maskedText) }]);
  assert.ok(task.prompt.includes(words('問題', maskedText)), task.prompt);
  assert.ok(task.agent.system_prompt.includes(words('設定', maskedText)), task.agent.system_prompt);
  assert.ok(task.context.some((entry) => entry.ref === 'work_item:' + item && entry.text.includes(words('工作說明', maskedText))));
  assert.deepEqual(task.attachments?.map((entry) => [entry.name, entry.text]), [['settings.txt', words('附檔', maskedText)]]);
  assert.deepEqual(task.memory?.pinned.map((entry) => entry.body), [words('記憶', maskedText)]);

  assert.deepEqual(await texts(sql`select h.body->'task'->>'instructions' as text from handoffs h
    join agent_tasks t on t.tenant_id = h.tenant_id and t.handoff_id = h.id
    where t.tenant_id = ${tenantId} and t.id in (${earlier}, ${taskId}) order by t.created_at`),
  [words('前一則', keys.asked), words('問題', keys.prompt)]);
  assert.deepEqual(await texts(sql`select result as text from agent_tasks where tenant_id = ${tenantId} and id = ${earlier}`),
    [words('前一次回答', keys.answered)]);
  assert.deepEqual(await texts(sql`select system_prompt as text from agents where tenant_id = ${tenantId} and id = ${agentId}`),
    [words('設定', keys.settings)]);
  assert.deepEqual(await texts(sql`select description as text from work_items where tenant_id = ${tenantId} and id = ${item}`),
    [words('工作說明', keys.item)]);
  assert.deepEqual(await texts(sql`select convert_from(content, 'UTF8') as text from attachments where tenant_id = ${tenantId}
    and task_id = ${taskId}`), [words('附檔', keys.file)]);
  assert.deepEqual(await texts(sql`select body as text from agent_memories where tenant_id = ${tenantId} and agent_id = ${agentId}`),
    [words('記憶', keys.note)]);
});

void test('a heartbeat brings instructions, answers and card updates with their keys masked', async () => {
  const keys = { instruction: fake(11), answer: fake(12), title: fake(13), note: fake(14) };
  const taskId = await running();
  await instruct(taskId, words('補充', keys.instruction));
  await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, status, answer, outcome,
      answered_at, due_at, requested_by_bridge)
    values (${'dcc_' + randomUUID()}, ${tenantId}, ${taskId}, ${agentId}, ${alice}, '用哪一份？',
      ${JSON.stringify([{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }])}, 'answered',
      ${JSON.stringify({ option_id: 'a', note: words('附註', keys.answer) })}, 'answered', now(), now() + interval '1 day', ${bridgeId})`
    .execute(admin);
  const item = await workItem(words('標題', keys.title));
  const card = 'dsp_' + randomUUID();
  await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
      origin_user_id, parent_task_id, data_level, reason, expected_output, status, handler_ids, auto)
    values (${card}, ${tenantId}, ${item}, 'agent', ${agentId}, 'user', ${alice}, ${alice}, ${taskId}, 'public', '請幫忙整理', '一份摘要',
      'returned', ${sql`array[${'user:' + alice}]`}, false)`.execute(admin);
  await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, return_code, note)
    values (${'dce_' + randomUUID()}, ${tenantId}, ${card}, 'returned', 'user', ${alice}, 'other', ${words('退回', keys.note)})`
    .execute(admin);

  const answer = await heartbeat([taskId]);
  assert.deepEqual(answer.instructions?.map((entry) => [entry.task_id, entry.body]), [[taskId, words('補充', maskedText)]]);
  assert.deepEqual(answer.decisions?.map((entry) => [entry.task_id, entry.option_id, entry.note]),
    [[taskId, 'a', words('附註', maskedText)]]);
  assert.deepEqual(answer.dispatch_updates?.map((entry) => [entry.card_id, entry.title, entry.note]),
    [[card, words('標題', maskedText), words('退回', maskedText)]]);
});

void test('the token of the Bridge and the secrets of the server are masked in both answers', async () => {
  const doing = await running();
  await instruct(doing, words('權杖', token));
  await instruct(doing, words('密碼', serverSecret));
  const answer = await heartbeat([doing]);
  assert.deepEqual(answer.instructions?.map((entry) => entry.body).sort(), [words('權杖', maskedText), words('密碼', maskedText)].sort());

  const taskId = await ask();
  await setPrompt(taskId, words('權杖', token) + words('密碼', serverSecret));
  const task = await claim();
  assert.equal(task.task_id, taskId);
  assert.ok(task.prompt.includes(words('權杖', maskedText)), 'the token was handed over');
  assert.ok(task.prompt.includes(words('密碼', maskedText)), 'the secret was handed over');
});

void test('the key of the notes and the approved actions reach the Bridge letter by letter', async () => {
  const detail = 'deploy --key ' + fake(21);
  const taskId = await ask();
  const [kept, again] = ['apr_' + randomUUID(), 'apr_' + randomUUID()];
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, decided_by, decided_at)
    values (${kept}, ${tenantId}, ${taskId}, ${agentId}, ${alice}, 'shell.run', ${detail}, 'resubmitted', ${alice}, now())`.execute(admin);
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, status, decided_by, decided_at,
      resubmitted_from)
    values (${again}, ${tenantId}, ${taskId}, ${agentId}, ${alice}, 'shell.run', ${detail}, 'approved', ${alice}, now(), ${kept})`
    .execute(admin);
  const task = await claim();
  assert.equal(task.task_id, taskId);
  assert.equal(task.local_key, localKey(pepper, tenantId, alice));
  assert.deepEqual(task.approved_actions, [{ approval_id: again, action: 'shell.run', detail }]);
});

void test('one record for each answer that had keys says how many there were, and neither it nor the log has them', async () => {
  const keys = [fake(31), fake(32), fake(33)] as const;
  logged.length = 0;
  const taskId = await ask();
  await setPrompt(taskId, words('甲', keys[0]) + words('乙', keys[1]));
  assert.equal((await claim()).task_id, taskId);
  assert.deepEqual(await recorded(taskId), [counted(2)]);

  await instruct(taskId, words('補充', keys[2]));
  assert.equal((await heartbeat([taskId])).instructions?.length, 1);
  assert.deepEqual(await recorded(taskId), [counted(2), counted(1)]);
  assert.deepEqual((await heartbeat([taskId])).instructions, undefined);
  assert.deepEqual(await recorded(taskId), [counted(2), counted(1)], 'an answer without a key is not recorded');

  const kept = JSON.stringify([(await sql`select * from audit_records where tenant_id = ${tenantId}`.execute(admin)).rows, logged]);
  for (const key of keys) assert.ok(!kept.includes(key), 'a key was recorded');
  assert.deepEqual(logged.filter((line) => line.startsWith('[handover]')), []);
});

void test('a busy audit log holds an answer for one time limit in all, and nothing is recorded afterwards', async () => {
  const tasks = [await running(), await running()];
  for (const [index, taskId] of tasks.entries()) await instruct(taskId, words('補充', fake(41 + index)));
  logged.length = 0;
  const log = await holdAuditLog();
  try {
    const started = performance.now();
    const answer = await heartbeat(tasks);
    const took = performance.now() - started;
    assert.ok(log.held(), 'the answer waited until the audit log was free');
    assert.deepEqual(answer.instructions?.map((entry) => [entry.task_id, entry.body]).sort(),
      tasks.map((taskId) => [taskId, words('補充', maskedText)]).sort());
    assert.ok(took < 1.8 * handoverRecordMs, 'the answer took ' + String(Math.round(took)) + ' ms');
  } finally {
    await log.release();
  }
  // Behind any record that still waits: once this has the log, that record is written.
  await admin.transaction().execute((tx) => lockAudit.execute(tx));
  assert.deepEqual([await recorded(tasks[0] ?? ''), await recorded(tasks[1] ?? '')], [[], []]);
  assert.equal(logged.filter((line) => line === '[handover] the record that a text was masked was not written').length, 2);
});

void test('work that comes long after the claim began is recorded as well', async () => {
  // Before the claim: it looks for work twice a second and would take the work before the key was in.
  await setSystemPrompt(words('設定', fake(51)));
  const waiting = claim(patient);
  await delay(handoverRecordMs + 500);
  const taskId = await ask();
  const task = await waiting;
  assert.equal(task.task_id, taskId);
  assert.ok(task.agent.system_prompt.includes(words('設定', maskedText)), task.agent.system_prompt);
  assert.deepEqual(await recorded(taskId), [counted(1)]);
});

void test('a field whose text could not be masked is logged once by its name, with nothing of the text', async () => {
  const lines: string[] = [];
  const failing = new Orchestrator(db, audit, access, { log: (message) => { lines.push(message); } });
  failing.maskHandedOver = (answer) => maskHandedOver(answer, {}, (text) => { throw new Error(text); });
  const answer = { instructions: [61, 62].map((number) => ({ task_id: 'tsk_' + suffix, body: words('補充', fake(number)) })) };
  assert.deepEqual(await handOver(failing, { tenantId, userId: alice }, answer),
    { instructions: answer.instructions.map((entry) => ({ ...entry, body: maskedText })) });
  assert.deepEqual(lines, ['[handover] replaced whole, masking failed: instructions[].body']);
});

void test('an answer goes out as well when the database never gives a connection for its record', async () => {
  const lines: string[] = [];
  const stuck = new Orchestrator(db, audit, access, { log: (message) => { lines.push(message); } });
  stuck.run = () => new Promise(() => undefined);
  const answer = { instructions: [{ task_id: 'tsk_' + suffix, body: words('補充', fake(71)) }] };
  assert.deepEqual(await Promise.race([handOver(stuck, { tenantId, userId: alice }, answer), delay(5 * handoverRecordMs, 'still waiting')]),
    { instructions: [{ ...answer.instructions[0], body: words('補充', maskedText) }] });
  assert.deepEqual(lines, ['[handover] the record that a text was masked was not written']);
});
