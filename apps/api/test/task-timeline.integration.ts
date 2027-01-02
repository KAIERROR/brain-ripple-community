import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import {
  agentApiPaths, approvalList, decisionCardList, hiddenAgentId, hiddenUserId, staffMessagePage, taskList, taskRecord, taskTimeline,
} from '@brain-ripple/contracts/a2a';
import { scheduleApiPaths } from '@brain-ripple/contracts/schedules';
import { skillInstall } from '@brain-ripple/contracts/skills';
import { agentCreate } from '@brain-ripple/contracts/agents';
import { dmApiPaths, taskRemovedLabel, taskStreamPage } from '@brain-ripple/contracts/dm';
import type { TaskTimeline } from '@brain-ripple/contracts/a2a';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { agentRefs, currentAgentNames, redactAgents } from '../src/agents.ts';
import { firstSentence } from '../src/task-timeline.ts';
import { startWorld } from './s6p-08-world.ts';
import { planCompany } from './staff-plan-world.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);

after(async () => {
  await db.destroy();
  await admin.destroy();
});

interface Link { kind: 'user' | 'agent'; id: string }

async function workspace() {
  const suffix = randomUUID().slice(0, 8);
  const tenantId = 'tnt_s6p27_' + suffix;
  const user = (name: string) => 'usr_s6p27_' + name + '_' + suffix;
  const agent = (name: string) => 'agt_s6p27_' + name + '_' + suffix;
  const ann = user('ann');
  const ben = user('ben');
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S6p-27 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S6p-27 fixture', ${tenantId}, now())`.execute(tx);
    for (const id of [ann, ben]) {
      await tx.insertInto('user').values({ id, name: id, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`insert into member_tiers (tenant_id, user_id, tier) values (${tenantId}, ${id}, 'inner')
        on conflict (tenant_id, user_id) do update set tier = 'inner'`.execute(tx);
    }
  });
  const addAgent = async (name: string, owner: string, kind: 'staff' | 'personal' = 'personal', label = name) => {
    const id = agent(name);
    await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
      values (${id}, ${tenantId}, ${kind}, ${label}, ${owner}, '測試', 'cloud', '{"engine":"claude","model":""}'::jsonb,
        '{}'::jsonb, '{"summary":"測試"}'::jsonb)`.execute(admin);
    return id;
  };
  const requestId = 'req_' + randomUUID();
  let clock = 0;
  const addTask = async (chain: Link[], parent: string | null, status: string, summary: string | null) => {
    const id = 'tsk_' + randomUUID();
    const handoffId = 'hnd_' + randomUUID();
    const to = chain.at(-1);
    if (!to) throw new Error('empty chain');
    clock += 1;
    const at = new Date(Date.UTC(2026, 11, 6, 9, 0, clock));
    // The whole handoff, as the orchestrator writes it (the task cards read it back through taskRecord).
    const body = { version: 1, id: handoffId, tenant_id: tenantId, origin_user_id: ann, chain, hop: chain.length - 1,
      to_agent_id: to.id, action_level: 'A0', data_level: 'internal',
      task: { title: '第 ' + String(chain.length - 1) + ' 跳的工作', instructions: summary ?? '請處理', expected_output: '' },
      context: { message_ids: [], source_ids: [] }, parent_task_id: parent, request_id: requestId, created_at: at.toISOString() };
    await sql`insert into handoffs (id, tenant_id, origin_user_id, to_agent_id, hop, parent_task_id, body, created_at)
      values (${handoffId}, ${tenantId}, ${ann}, ${to.id}, ${chain.length - 1}, ${parent},
        ${JSON.stringify(body)}::jsonb, ${at})`.execute(admin);
    await sql`insert into agent_tasks (id, tenant_id, handoff_id, agent_id, origin_user_id, status, runtime, data_level,
        summary, created_at, finished_at, request_id)
      values (${id}, ${tenantId}, ${handoffId}, ${to.id}, ${ann}, ${status}, 'cloud', 'internal', ${summary}, ${at},
        ${status === 'succeeded' ? at : null}, ${requestId})`.execute(admin);
    return id;
  };
  const app = createApp(db, (request) => {
    const who = request.headers.get('cookie');
    return Promise.resolve(who ? { tenantId, userId: who } : null);
  }, audit);
  const timeline = async (as: string, taskId: string) => {
    const response = await app.request(agentApiPaths.taskTimeline(taskId), { headers: { cookie: as } });
    return { status: response.status, body: response.status === 200 ? taskTimeline.parse(await response.json()) : null };
  };
  const get = async (as: string, path: string) => {
    const response = await app.request(path, { headers: { cookie: as } });
    return { status: response.status, json: response.status === 200 ? await response.json() as unknown : null };
  };
  return { tenantId, ann, ben, app, addAgent, addTask, timeline, get };
}

const shape = (body: TaskTimeline | null) => body?.items.map((item) => [
  item.hop, 'id' in item.from ? item.from.id : item.from.kind, 'id' in item.to ? item.to.id : item.to.kind,
  item.status, item.current,
]);

void test('3 hops in order: from any task of the chain, the chain above it and what it handed on', async () => {
  const { ann, addAgent, addTask, timeline } = await workspace();
  const staff = await addAgent('staff', ann, 'staff');
  const writer = await addAgent('writer', ann);
  const checker = await addAgent('checker', ann);
  const second = await addAgent('second', ann);
  // Ann → 幕僚 → writer (hop 2) → checker (hop 3); writer also handed to `second` (hop 3, later).
  const first = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: staff }, { kind: 'agent', id: writer }],
    null, 'succeeded', '草稿寫好了。另外還附了一份清單');
  const check = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: staff }, { kind: 'agent', id: writer },
    { kind: 'agent', id: checker }], first, 'running', null);
  const other = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: staff }, { kind: 'agent', id: writer },
    { kind: 'agent', id: second }], first, 'queued', null);

  const top = await timeline(ann, first);
  assert.equal(top.status, 200);
  assert.deepEqual(shape(top.body), [
    [2, staff, writer, 'succeeded', true],
    [3, writer, checker, 'running', false],
    [3, writer, second, 'queued', false],
  ]);
  assert.equal(top.body?.items[0]?.summary, '草稿寫好了。');
  assert.deepEqual(top.body.items.map((item) => item.task_id), [first, check, other]);

  // From the last hop: the chain above it, not its siblings.
  const last = await timeline(ann, check);
  assert.deepEqual(shape(last.body), [[2, staff, writer, 'succeeded', false], [3, writer, checker, 'running', true]]);
});

void test('a hop to an Agent the asker cannot use is hidden: no task id, no Agent, no sentence; the next hop\'s sender too', async () => {
  const { ann, ben, addAgent, addTask, timeline } = await workspace();
  const mine = await addAgent('mine', ann);
  const bens = await addAgent('bens', ben);
  const after = await addAgent('after', ann);
  // Ann → mine (hop 1) → Ben's personal Agent (hop 2; Ann cannot use it now) → mine-after (hop 3).
  const one = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }], null, 'succeeded',
    '已交給 @[Ben 的助理](' + bens + ') 處理');
  const two = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }, { kind: 'agent', id: bens }],
    one, 'succeeded', 'Ben 的機密回覆內容。');
  await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }, { kind: 'agent', id: bens },
    { kind: 'agent', id: after }], two, 'succeeded', 'Ben 的助理說可以，（' + bens.toUpperCase() + '）也確認了');

  const { status, body } = await timeline(ann, one);
  assert.equal(status, 200);
  assert.deepEqual(shape(body), [
    [1, ann, mine, 'succeeded', true],
    [2, mine, 'hidden', 'succeeded', false],
    [3, 'hidden', after, 'succeeded', false],
  ]);
  const hidden = body?.items[1];
  assert.equal(hidden?.task_id, null);
  assert.equal(hidden.summary, null);
  // Nothing of the hidden Agent anywhere in the answer: not its id, name or reply; a mention reads 「@Agent」.
  const text = JSON.stringify(body);
  for (const leak of [bens, two, '機密回覆']) assert.equal(text.includes(leak), false, leak);
  assert.equal(body?.items[0]?.summary, '已交給 @Agent 處理');
  assert.equal(body.items[2]?.summary, 'Ben 的助理說可以，（@Agent）也確認了');

  // Asked for the hidden task itself: still answered (it is Ann's work), with that hop hidden.
  assert.deepEqual(shape((await timeline(ann, two)).body), [
    [1, ann, mine, 'succeeded', false], [2, mine, 'hidden', 'succeeded', true], [3, 'hidden', after, 'succeeded', false],
  ]);
});

void test('a hidden name with 「。」 or 「！」, or one at the 120-character edge, leaves no piece behind', async () => {
  const { ann, ben, addAgent, addTask, timeline } = await workspace();
  const mine = await addAgent('mine', ann);
  const dotted = await addAgent('dotted', ben, 'personal', '財務長。預算');
  const bang = await addAgent('bang', ben, 'personal', '稽核！小組');
  const long = await addAgent('long', ben, 'personal', '營運總監秘書');
  const chain = [{ kind: 'user' as const, id: ann }, { kind: 'agent' as const, id: mine }];
  const tasks = [
    await addTask(chain, null, 'succeeded', '請 @[財務長。預算](' + dotted + ') 看一下。'),
    await addTask(chain, null, 'succeeded', '已轉 @[稽核！小組](' + bang + ')，等回覆'),
    // The name starts at character 116: cut first, 「營運總」 would be left.
    await addTask(chain, null, 'succeeded', 'a'.repeat(112) + '請 @[營運總監秘書](' + long + ') 處理'),
  ];
  const summaries: (string | null | undefined)[] = [];
  for (const task of tasks) {
    const { status, body } = await timeline(ann, task);
    assert.equal(status, 200);
    const text = JSON.stringify(body);
    for (const leak of ['財務', '預算', '稽核', '小組', '營運', '總監', '秘書', dotted, bang, long]) {
      assert.equal(text.includes(leak), false, leak);
    }
    summaries.push(body?.items[0]?.summary);
  }
  assert.deepEqual(summaries.slice(0, 2), ['請 @Agent 看一下。', '已轉 @Agent，等回覆']);
  assert.equal(summaries[2], 'a'.repeat(112) + '請 @Agen…');
});

void test('404: another person\'s task, another workspace\'s task, an unknown task', async () => {
  const { ann, ben, addAgent, addTask, timeline } = await workspace();
  const agent = await addAgent('solo', ann);
  const task = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: agent }], null, 'queued', null);
  assert.equal((await timeline(ann, task)).status, 200);
  assert.equal((await timeline(ben, task)).status, 404);
  const elsewhere = await workspace();
  assert.equal((await elsewhere.timeline(elsewhere.ann, task)).status, 404);
  assert.equal((await timeline(ann, 'tsk_' + randomUUID())).status, 404);
  assert.equal((await timeline('', task)).status, 401);
});

void test('the sentence: the first one, at most 120 characters', () => {
  assert.equal(firstSentence(null), null);
  assert.equal(firstSentence('  '), null);
  assert.equal(firstSentence('完成了！接著\n第二句。'), '完成了！');
  assert.equal(firstSentence('Done. Next'), 'Done. Next');
  assert.equal(firstSentence('長'.repeat(200))?.length, 120);
});

void test('the sentence is cut without splitting a character', () => {
  const cut = firstSentence('長'.repeat(118) + '😀' + '尾'.repeat(5));
  assert.equal(cut, '長'.repeat(118) + '…');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), 'no half character');
});

void test('a hidden Agent in any spelling — full-width brackets, spaces, letter case, bare id, display name', () => {
  const hidden = 'agt_ben_helper';
  const shown = 'agt_mine';
  const text = ['@［Ben 助理］（agt_ben_helper）', '@ [Ben 助理] ( agt_ben_helper )', '@[x](AGT_BEN_HELPER)', 'AGT_Ben_Helper',
    '請 ben 助理 看', '@[寫給 Ben 助理的](agt_mine)'].join(' | ');
  const refs = agentRefs([text]);
  assert.ok(refs.ids.has(hidden) && refs.ids.has(shown));
  assert.deepEqual([...(refs.names.get(hidden) ?? [])], ['Ben 助理']);
  const out = redactAgents(text, new Set([shown]), refs.names.get(hidden) ?? []);
  // A visible mention stays a mention, but a hidden name inside it goes too (round 2: fail closed).
  assert.equal(out, '@Agent | @Agent | @Agent | @Agent | 請 @Agent 看 | @[寫給 @Agent的](agt_mine)');
  assert.equal(redactAgents('同名 Bot 也一樣', new Set(), ['Bot', 'x']), '同名 @Agent 也一樣');
  assert.equal(redactAgents('同名 AI 也一樣', new Set(), ['AI']), '同名 AI 也一樣');
});

void test('names with 「]」 or a line break (older rows) are hidden in every spelling', () => {
  const hidden = 'agt_old_row';
  const shown = 'agt_mine';
  const names = ['財務]長', 'Ben\n助理'];
  const text = ['@[財務]長](agt_old_row)', '@［Ben\n助理］（agt_old_row）', '請 財務]長 和 Ben 助理 看', 'Ben\n\n助理 也是',
    'Ben助理', '@[交給 財務]長 的](agt_mine)'].join(' | ');
  const refs = agentRefs([text]);
  assert.ok(refs.ids.has(hidden) && refs.ids.has(shown));
  const out = redactAgents(text, new Set([shown]), [...names, ...(refs.names.get(hidden) ?? [])]);
  for (const leak of ['財務', '長]', 'Ben', '助理', hidden]) assert.equal(out.includes(leak), false, leak + ' in ' + out);
  assert.equal(out, '@Agent | @Agent | 請 @Agent 和 @Agent 看 | @Agent 也是 | @Agent | @[交給 @Agent 的](agt_mine)');
  // Without the stored name either: the mention alone is enough.
  assert.equal(redactAgents('請 @[財務]長](agt_old_row) 看', new Set()), '請 @Agent 看');
});

void test('an Agent name with 「[」, 「]」 or a line break is refused (contract and DB)', async () => {
  for (const name of ['財務]長', '[財務', '財務\n長', '財務\r長', 'Agent', ' agent ']) {
    assert.equal(agentCreate.shape.name.safeParse(name).success, false, name);
  }
  assert.equal(agentCreate.shape.name.safeParse('Agent 小幫手').success, true);
  assert.equal(agentCreate.shape.name.safeParse('財務長（預算）').success, true);
  const { tenantId, ann } = await workspace();
  await assert.rejects(sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
    values (${'agt_s6p27_bad_' + randomUUID().slice(0, 8)}, ${tenantId}, 'personal', ${'財務]長'}, ${ann}, '測試', 'cloud',
      '{"engine":"claude","model":""}'::jsonb, '{}'::jsonb, '{"summary":"測試"}'::jsonb)`.execute(admin), /agents_name_chars/);
  await assert.rejects(sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
    values (${'agt_s6p27_bad_' + randomUUID().slice(0, 8)}, ${tenantId}, 'personal', 'AGENT', ${ann}, '測試', 'cloud',
      '{"engine":"claude","model":""}'::jsonb, '{}'::jsonb, '{"summary":"測試"}'::jsonb)`.execute(admin), /agents_name_chars/);
  await assert.rejects(sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability)
    values ('agt_hidden', ${tenantId}, 'personal', '正常名稱', ${ann}, '測試', 'cloud',
      '{"engine":"claude","model":""}'::jsonb, '{}'::jsonb, '{"summary":"測試"}'::jsonb)`.execute(admin), /agents_id_not_hidden/);
});

void test('the task cards (GET /api/tasks, /api/tasks/:id) hide an Agent the asker cannot use now, like the timeline', async () => {
  const { ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const bens = await addAgent('bens', ben, 'personal', 'Ben 的助理');
  const one = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }], null, 'succeeded',
    '已交給 @[Ben 的助理](' + bens + ') 處理，Ben 的助理會回覆');
  const two = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }, { kind: 'agent', id: bens }],
    one, 'succeeded', 'Ben 的機密回覆內容。');
  await sql`update agent_tasks set result = 'Ben 的機密完整結果，比摘要長。' where id = ${two}`.execute(admin);

  const single = await get(ann, agentApiPaths.task(two));
  assert.equal(single.status, 200);
  const card = taskRecord.parse(single.json);
  assert.equal(card.hidden, true);
  assert.equal(card.agent_id, hiddenAgentId);
  assert.equal(card.handoff.to_agent_id, hiddenAgentId);
  assert.deepEqual(card.handoff.chain.map((link) => link.id), [ann, mine, hiddenAgentId]);
  assert.deepEqual([card.summary, card.result, card.error_message, card.run_record_id], [null, null, null, null]);
  assert.deepEqual([card.handoff.task.title, card.handoff.task.instructions], ['交接', '（已隱藏）']);
  assert.deepEqual([card.status, card.handoff.hop], ['succeeded', 2]);

  const list = await get(ann, agentApiPaths.tasks);
  const items = taskList.parse(list.json).items;
  assert.deepEqual(items.map((item) => [item.id, item.hidden ?? false]).sort(), [[one, false], [two, true]].sort());
  assert.equal(items.find((item) => item.id === one)?.summary, '已交給 @Agent 處理，@Agent會回覆');
  const text = JSON.stringify([single.json, list.json]);
  for (const leak of [bens, 'Ben 的助理', '機密回覆', '機密完整結果']) assert.equal(text.includes(leak), false, leak);
  // Ben still sees nothing of Ann's tasks.
  assert.equal((await get(ben, agentApiPaths.task(two))).status, 404);

  // The list and the single read hide the same way.
  assert.deepEqual(items.find((item) => item.id === two), card);
  // Whoever can use the Agent gets everything as before.
  const shown = taskRecord.parse((await get(ann, agentApiPaths.task(one))).json);
  assert.equal(shown.hidden, undefined);
  assert.deepEqual([shown.agent_id, shown.handoff.to_agent_id, shown.handoff.chain.map((link) => link.id)], [mine, mine, [ann, mine]]);
  assert.equal(shown.handoff.task.title, '第 1 跳的工作');
  assert.deepEqual(items.find((item) => item.id === one), shown);
  // A client built before `hidden` existed still reads the answers.
  const older = taskRecord.omit({ hidden: true });
  assert.equal(older.array().safeParse(taskList.parse(list.json).items).success, true);
  assert.equal(older.safeParse(single.json).success, true);
});

void test('a task card says when work started and last reported a step, not for an Agent the asker cannot use now', async () => {
  const { tenantId, ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const bens = await addAgent('bens', ben);
  const own = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }], null, 'running', null);
  const hidden = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: bens }], null, 'running', null);
  for (const task of [own, hidden]) {
    await sql`insert into task_events (tenant_id, task_id, type, payload)
      values (${tenantId}, ${task}, 'step', '{"label":"整理中"}'::jsonb)`.execute(admin);
  }
  const items = taskList.parse((await get(ann, agentApiPaths.tasks)).json).items;
  const read = async (task: string) => {
    const alone = taskRecord.parse((await get(ann, agentApiPaths.task(task))).json);
    assert.deepEqual(items.find((item) => item.id === task), alone, 'the list and the single read say the same');
    return alone;
  };
  const shown = await read(own);
  assert.ok(shown.started_at && shown.last_step_at);
  const masked = await read(hidden);
  assert.deepEqual([masked.hidden, masked.status, masked.started_at, masked.last_step_at], [true, 'running', null, null]);
  // Neither a colleague nor someone of another workspace gets the task.
  assert.equal((await get(ben, agentApiPaths.task(own))).status, 404);
  const elsewhere = await workspace();
  assert.equal((await elsewhere.get(elsewhere.ann, agentApiPaths.task(own))).status, 404);
  assert.deepEqual(taskList.parse((await elsewhere.get(elsewhere.ann, agentApiPaths.tasks)).json).items, []);
});

void test('the steps page of a task goes with its card: the steps, or none for an Agent the asker cannot use now', async () => {
  const { tenantId, ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const bens = await addAgent('bens', ben);
  const own = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }], null, 'running', null);
  const hidden = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: bens }], null, 'running', null);
  for (const task of [own, hidden]) {
    await sql`insert into task_events (tenant_id, task_id, type, payload, seq)
      values (${tenantId}, ${task}, 'step', '{"type":"step","label":"整理中"}'::jsonb, 1)`.execute(admin);
  }
  for (const [task, steps] of [[own, ['整理中']], [hidden, []]] as const) {
    const card = taskRecord.parse((await get(ann, agentApiPaths.task(task))).json);
    assert.equal(card.hidden === true, task === hidden);
    const page = await get(ann, dmApiPaths.events(task));
    assert.equal(page.status, 200);
    const { items, has_more: more } = taskStreamPage.parse(page.json);
    assert.deepEqual([items.map((item) => item.type === 'step' ? item.label : item.type), more], [steps, false]);
    // Only the asker has a page, whoever owns the Agent.
    assert.equal((await get(ben, dmApiPaths.events(task))).status, 404);
  }
});

void test('a task card of an Agent the asker cannot use now does not say what was chosen for the work', async () => {
  const { ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const bens = await addAgent('bens', ben);
  const own = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }], null, 'queued', null);
  const hidden = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: bens }], null, 'queued', null);
  const listed = taskList.parse((await get(ann, agentApiPaths.tasks)).json).items;
  for (const [id, there] of [[own, true], [hidden, false]] as const) {
    const alone = taskRecord.parse((await get(ann, agentApiPaths.task(id))).json);
    for (const card of [alone, listed.find((item) => item.id === id)]) {
      assert.ok(card);
      assert.equal(card.hidden === true, !there);
      assert.deepEqual(['action_level_chosen' in card, 'skill_id' in card], [there, there]);
    }
  }
});

void test('another person in a task card\'s chain is hidden too; the asker is not', async () => {
  const { ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const task = await addTask([{ kind: 'user', id: ben }, { kind: 'agent', id: mine }], null, 'queued', null);
  const card = taskRecord.parse((await get(ann, agentApiPaths.task(task))).json);
  assert.deepEqual(card.handoff.chain, [{ kind: 'user', id: hiddenUserId }, { kind: 'agent', id: mine }]);
  assert.equal(JSON.stringify(card).includes(ben), false);
  const own = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }], null, 'queued', null);
  assert.deepEqual(taskRecord.parse((await get(ann, agentApiPaths.task(own))).json).handoff.chain[0], { kind: 'user', id: ann });
});

void test('a hop handed on by another person reads as 「一位成員」 (no id)', async () => {
  const { ann, ben, addAgent, addTask, timeline } = await workspace();
  const mine = await addAgent('mine', ann);
  const task = await addTask([{ kind: 'user', id: ben }, { kind: 'agent', id: mine }], null, 'queued', null);
  const { body } = await timeline(ann, task);
  assert.deepEqual(body?.items[0]?.from, { kind: 'member' });
  assert.equal(JSON.stringify(body).includes(ben), false);
});

void test('(8b): only the server\'s @[Agent](id) takes the reader\'s current name; a typed mention keeps its words; an Agent the reader cannot use still reads 「@Agent」', () => {
  const shown = 'agt_shown_1';
  const hidden = 'agt_hidden_1';
  const text = '@[Agent](' + shown + ') 完成了；@[舊名](' + shown + ') 說的；@[Agent](' + hidden + ') 也做了';
  const named = currentAgentNames(text, new Map([[shown, '新名字']]));
  assert.equal(named, '@[新名字](' + shown + ') 完成了；@[舊名](' + shown + ') 說的；@[Agent](' + hidden + ') 也做了');
  // The order the readers use (maskStaffMessages, AgentAccess.redact): names first, then hiding.
  assert.equal(redactAgents(named, new Set([shown]), []), '@[新名字](' + shown + ') 完成了；@[舊名](' + shown + ') 說的；@Agent 也做了');
  // A name with 「]」 or a line break (older rows) cannot end the token early.
  assert.equal(currentAgentNames('@[Agent](' + shown + ')', new Map([[shown, 'a]b\nc']])), '@[abc](' + shown + ')');
});

void test('hiding never makes @@Agent, and the word 「Agent」 in text stays', () => {
  assert.equal(redactAgents('Agent 說：@[Agent](agt_h) 好，agt_h 也是', new Set(), ['Agent', 'agent']),
    'Agent 說：@Agent 好，@Agent 也是');
  assert.equal(redactAgents('請 @[Agent 助理](agt_h) 和 Agent 助理', new Set(), ['Agent 助理']), '請 @Agent 和 @Agent');
});

void test('approval cards and 幕僚 messages are read again with the asker\'s permissions now', async () => {
  const { tenantId, ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const bens = await addAgent('bens', ben, 'personal', 'Ben 的助理');
  const task = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }, { kind: 'agent', id: bens }], null,
    'awaiting_approval', null);
  await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail)
    values (${'apr_s6p27_' + randomUUID().slice(0, 8)}, ${tenantId}, ${task}, ${bens}, ${ann}, '寄出 Ben 的助理 的草稿',
      '機密細節內容')`.execute(admin);
  // Written while the Agent was still usable (or before the rule): the name and the mention, as they were.
  await sql`insert into staff_messages (id, tenant_id, owner_id, role, body)
    values (${'stm_s6p27_' + randomUUID().slice(0, 8)}, ${tenantId}, ${ann}, 'staff',
      ${'已交給 @[Ben 的助理](' + bens + ')，Ben 的助理 會回覆'})`.execute(admin);

  const approvals = approvalList.parse((await get(ann, agentApiPaths.approvals)).json).items;
  assert.equal(approvals.length, 1);
  assert.deepEqual([approvals[0]?.hidden, approvals[0]?.agent_id, approvals[0]?.action, approvals[0]?.detail],
    [true, hiddenAgentId, '交接', '（已隱藏）']);
  const messages = staffMessagePage.parse((await get(ann, agentApiPaths.staffMessages)).json).items;
  assert.deepEqual(messages.map((message) => message.body), ['已交給 @Agent，@Agent 會回覆']);
  const text = JSON.stringify([approvals, messages]);
  for (const leak of [bens, 'Ben 的助理', '機密細節']) assert.equal(text.includes(leak), false, leak);
});

void test('a decision card does not name the Agent it is from when the asker cannot use that Agent now', async () => {
  const { tenantId, ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const bens = await addAgent('bens', ben, 'personal', 'Ben 的助理');
  const task = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: mine }, { kind: 'agent', id: bens }], null,
    'awaiting_decision', null);
  // Its words have the name and not the id: only the card itself says which Agent that is.
  const options = (name: string) => [{ id: 'send', label: '請 ' + name + ' 寄出', detail: '' }, { id: 'wait', label: '先等等', detail: '' }];
  await sql`insert into decision_cards (id, tenant_id, task_id, agent_id, origin_user_id, question, options, risk, status, due_at)
    values (${'dcc_' + randomUUID()}, ${tenantId}, ${task}, ${bens}, ${ann}, 'Ben 的助理 寫好草稿了，要寄出嗎？',
      ${JSON.stringify(options('Ben 的助理'))}::jsonb, '', 'pending', now() + interval '1 hour')`.execute(admin);
  const cards = decisionCardList.parse((await get(ann, agentApiPaths.decisionCards)).json).items;
  assert.deepEqual(cards.map((card) => [card.question, card.options]), [['@Agent 寫好草稿了，要寄出嗎？', options('@Agent')]]);
});

void test('hiddenAgentId is never an Agent on the way in (path 404, query and body 400)', async () => {
  const { ann, app } = await workspace();
  const status = async (path: string, init: RequestInit = {}) =>
    (await app.request(path, { ...init, headers: { cookie: ann, 'content-type': 'application/json' } })).status;
  assert.equal(await status('/api/agents/' + hiddenAgentId), 404);
  assert.equal(await status('/api/agents/' + hiddenAgentId + '/direct-messages'), 404);
  // Anywhere it comes in, it is not found, like an unknown id.
  assert.equal(await status(agentApiPaths.tasks + '?agent_id=' + hiddenAgentId), 404);
  assert.equal(await status(agentApiPaths.task(hiddenAgentId)), 404);
  assert.equal(await status(scheduleApiPaths.list, { method: 'POST', body: JSON.stringify({ agent_id: hiddenAgentId }) }), 404);
  assert.equal(await status(agentApiPaths.staffRequests, { method: 'POST',
    body: JSON.stringify({ body: '問一下', context: { message_ids: [], source_ids: [], nested: [hiddenUserId] } }) }), 404);
  // Text that only mentions it is no id: a normal request goes on (here 400 for its unknown field, not 404).
  assert.notEqual(await status(agentApiPaths.staffRequests, { method: 'POST', body: JSON.stringify({ body: '說到 ' + hiddenAgentId, x: 1 }) }), 404);
  assert.equal(skillInstall.safeParse({ agent_ids: [hiddenAgentId] }).success, false);
  assert.equal(skillInstall.safeParse({ agent_ids: ['agt_real'] }).success, true);
});

void test('what one text\'s mention calls an Agent never rewrites another text; names match as whole words', async () => {
  const { ann, ben, addAgent, addTask, get } = await workspace();
  const mine = await addAgent('mine', ann);
  const max = await addAgent('max', ben, 'personal', 'Max');
  const chain = [{ kind: 'user' as const, id: ann }, { kind: 'agent' as const, id: mine }];
  // A mention with any id (here one that does not exist) gives its words to that mention only.
  await addTask(chain, null, 'succeeded', '請 @[the](agt_nobody_s6p27) 和 @[ai](agt_nobody_s6p27b) 看');
  const other = await addTask(chain, null, 'succeeded', 'the report is in the table; please email me, ai is fun');
  // A real Agent's name (Max) is hidden as a word, never inside one (Maxwell).
  const named = await addTask(chain, null, 'succeeded', 'ask Max now, Maxwell knows; also @[Max](' + max + ')');
  const items = taskList.parse((await get(ann, agentApiPaths.tasks)).json).items;
  const summary = (id: string) => items.find((item) => item.id === id)?.summary;
  assert.equal(summary(other), 'the report is in the table; please email me, ai is fun');
  assert.equal(summary(named), 'ask @Agent now, Maxwell knows; also @Agent');
  assert.equal(redactAgents('please email me, ai is fun', new Set(), ['ai']), 'please email me, ai is fun');
});

void test('cancelling a task whose Agent the asker cannot use answers the masked card; hop 1 keeps the asker\'s words', async () => {
  const { ann, ben, addAgent, addTask, app } = await workspace();
  // Every person has a 幕僚 (made at first sign-in): a request that ends is summed up by it. Without one the cancel
  // answered 404 (orchestration.ts ownStaffId) — the fixture, not the mask, which the review's probe also lacked.
  await addAgent('staff', ann, 'staff');
  const bens = await addAgent('bens', ben, 'personal', 'Ben 的助理');
  // Hop 1 straight to Ben's Agent: the title and instructions are Ann's own words and stay.
  const task = await addTask([{ kind: 'user', id: ann }, { kind: 'agent', id: bens }], null, 'queued', '請幫我整理報價');
  const response = await app.request(agentApiPaths.cancelTask(task), { method: 'POST', headers: { cookie: ann } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const card = taskRecord.parse(JSON.parse(text));
  assert.deepEqual([card.hidden, card.agent_id, card.status, card.handoff.hop], [true, hiddenAgentId, 'cancelled', 1]);
  assert.deepEqual([card.handoff.task.title, card.handoff.task.instructions], ['第 1 跳的工作', '請幫我整理報價']);
  for (const leak of [bens, 'Ben 的助理']) assert.equal(text.includes(leak), false, leak);
});

void test('the task cards of work a 幕僚 plan sent out read the label once the plan task\'s output is removed', async () => {
  const world = await startWorld('task-cards-plan', { orchestration: { staffAiPlan: true } });
  try {
    const f = await planCompany(world);
    const { requestId, taskId, texts } = await f.planned();
    const work = await f.sent(requestId);
    assert.equal(work.length, 2);
    const cards = async () => {
      const list = taskList.parse(await f.t.ok(f.t.call('kai', '/tasks'), 200)).items
        .filter((item) => work.some((task) => task.id === item.id));
      const single = [];
      for (const task of work) single.push(taskRecord.parse(await f.t.ok(f.t.call('kai', '/tasks/' + task.id), 200)));
      return { list, single };
    };
    const first = await cards();
    assert.deepEqual(first.list.map((item) => item.id).sort(), work.map((task) => task.id).sort());
    assert.deepEqual(first.list.map((item) => item.handoff.task.instructions).sort(), texts.slice(1).sort());

    await f.remove(taskId);
    const after = await cards();
    // The cards are still there and read alike; only the words the plan's AI wrote are the label now.
    assert.deepEqual(after.list.map((item) => item.id).sort(), work.map((task) => task.id).sort());
    for (const item of after.list) {
      assert.deepEqual([item.handoff.task.title, item.handoff.task.instructions], [taskRemovedLabel, taskRemovedLabel]);
      assert.deepEqual(item, after.single.find((one) => one.id === item.id));
    }
    assert.deepEqual(after.list.map((item) => item.status).sort(), first.list.map((item) => item.status).sort());
    const read = JSON.stringify(after);
    for (const text of texts) assert.equal(read.includes(text), false, text + ' is still read');
  } finally {
    await world.close();
  }
});
