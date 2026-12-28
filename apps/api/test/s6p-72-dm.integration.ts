import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { startBridge } from '@brain-ripple/bridge-mock/src/bridge.ts';
import { dmMessagePage, dmMessageRecord, unreadEntry, unreadSummary } from '@brain-ripple/contracts/chat';
import { approvalList } from '@brain-ripple/contracts/a2a';
import { startWorld } from './s6p-08-world.ts';
import { confirmedPair } from './pair-confirmed.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
let limited: Awaited<ReturnType<typeof startWorld>>;
// The server's limiters keep the clock function they are built with. Built with this one, the 10 s window can be held
// still, so a slow machine cannot let early requests age out before the 21st.
const realNow = Date.now;
let heldAt: number | undefined;
before(async () => {
  world = await startWorld('s6p72');
  Date.now = () => heldAt ?? realNow();
  try {
    limited = await startWorld('s6p72-limits', { productionLimits: true });
  } finally {
    Date.now = realNow;
  }
});
after(async () => {
  await world.close();
  await limited.close();
});

void test('a direct message between people is 1 to 10,000 characters', async () => {
  const t = await world.tenant({ a: 'core', b: 'inner' });
  const dm = await t.openDm('a', 'b');
  const path = '/dms/' + dm.id + '/messages';
  for (const body of ['', '   \n ', '字'.repeat(10_001)]) await t.ok(t.call('a', path, { body }), 400);
  await t.ok(t.call('a', path, { body: '字'.repeat(10_000) }), 201);
  assert.equal(await t.count(sql`select count(*) as n from dm_messages where tenant_id = ${t.tenantId}`), 1);
});

void test('a direct message loads 50 and at most 100; own messages are never unread; a read position never moves back', async () => {
  const t = await world.tenant({ a: 'core', b: 'inner' });
  const dm = await t.openDm('a', 'b');
  const path = '/dms/' + dm.id + '/messages';
  const ids: string[] = [];
  for (let n = 1; n <= 101; n += 1) ids.push(dmMessageRecord.parse(await t.ok(t.call('a', path, { body: '第 ' + String(n) }), 201)).id);

  const latest = dmMessagePage.parse(await t.ok(t.call('b', path), 200));
  assert.deepEqual([latest.items.map((item) => item.id), latest.has_more], [ids.slice(-50), true]);
  const most = dmMessagePage.parse(await t.ok(t.call('b', path + '?limit=100'), 200));
  assert.deepEqual([most.items.length, most.has_more], [100, true]);
  await t.ok(t.call('b', path + '?limit=101'), 400);

  const unread = async (who: 'a' | 'b') => unreadSummary.parse(await t.ok(t.call(who, '/unread'), 200)).items
    .find((item) => item.conversation_id === dm.id);
  assert.deepEqual([(await unread('b'))?.unread_count, (await unread('b'))?.mention_count], [101, 0]);
  assert.equal((await unread('a'))?.unread_count ?? 0, 0);

  const mark = async (id: string | undefined) => unreadEntry.parse(
    await t.ok(t.call('b', '/dms/' + dm.id + '/read', { last_read_message_id: id }), 200));
  assert.deepEqual([(await mark(ids[100])).unread_count, (await mark(ids[0])).last_read_message_id], [0, ids[100]]);
  assert.equal((await unread('b'))?.unread_count ?? 0, 0);
});

void test('an agent direct message is at most 8,000 characters, and a longer one makes no work', async () => {
  const t = await world.tenant({ i: 'inner' });
  const mine = await t.personal('i');
  const path = '/agents/' + mine.id + '/direct-messages';
  await t.ok(t.call('i', path, { body: '字'.repeat(8001) }), 400);
  assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}`), 0);
  await t.ok(t.call('i', path, { body: '字'.repeat(8000) }), 201);
  assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}`), 1);
});

void test('while the permission service is down nothing can be sent to a company agent', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const path = '/agents/' + agent.id + '/direct-messages';
  world.failing.add('*');
  try {
    await t.ok(t.call('i', path, { body: '故障中' }), 404);
    assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}`), 0);
    assert.equal(await t.count(sql`select count(*) as n from staff_messages where tenant_id = ${t.tenantId} and body = '故障中'`), 0);
  } finally {
    world.failing.clear();
  }
  await t.ok(t.call('i', path, { body: '恢復了' }), 201);
});

void test('agent messages, 幕僚 requests and Bridge pairing share 20 per 10 s per person; people\'s direct messages do not', async () => {
  const t = await limited.tenant({ a: 'core', i: 'inner', other: 'inner' });
  const mine = await t.personal('i');
  const theirs = await t.personal('other');
  const dm = await t.openDm('i', 'a');
  const path = '/agents/' + mine.id + '/direct-messages';
  heldAt = realNow();
  await t.ok(t.call('i', '/bridges', await confirmedPair((p, b) => t.call('i', p, b), { device_name: '第一台' })), 201);
  await t.ok(t.call('i', '/staff/requests', { body: '你好' }), 201);
  // Asking for the pairing and pairing count one each.
  for (let n = 0; n < 17; n += 1) await t.ok(t.call('i', path, { body: '第 ' + String(n) }), 201);
  await t.ok(t.call('i', path, { body: '第 21 次' }), 429);
  await t.ok(t.call('i', '/staff/requests', { body: '還有' }), 429);
  await t.ok(t.call('i', '/bridges/confirmations', { device_name: '第二台' }), 429);
  await t.ok(t.call('i', '/dms/' + dm.id + '/messages', { body: '人對人照常' }), 201);
  await t.ok(t.call('other', '/agents/' + theirs.id + '/direct-messages', { body: '別人照常' }), 201);
  // Ten seconds later the window has passed.
  heldAt += 10_000;
  await t.ok(t.call('i', path, { body: '過了十秒' }), 201);
});

void test('a successful result also reaches the 幕僚 thread; an A3 card in a direct message lasts 24 hours, then the task is cancelled', async () => {
  const t = await world.tenant({ i: 'inner' });
  const mine = await t.personal('i');
  const bridge = await t.bridge('i');
  const first = (await t.askDm('i', mine.id, '先做一件')).task;
  assert.equal((await bridge.claim())?.task_id, first?.id);
  await bridge.complete(first?.id ?? '', '做好了 S6P72DONE');
  assert.ok((await t.staffThread('i')).some((message) => message.task_id === first?.id
    && message.body.includes('完成了「先做一件」') && message.body.includes('S6P72DONE')));

  const second = (await t.askDm('i', mine.id, '寄出報價')).task;
  assert.ok(second);
  assert.equal((await bridge.claim())?.task_id, second.id);
  const asked = await bridge.events(second.id, [{ type: 'action_request', level: 'A3', action: 'mail.send', detail: '寄給假客戶' }]);
  assert.equal(asked.status, 200, asked.text);
  const [card] = approvalList.parse(await t.ok(t.call('i', '/approvals?status=pending'), 200)).items;
  assert.ok(card);
  assert.equal(await t.count(sql`select extract(epoch from expires_at - created_at)::int as n from approvals
    where tenant_id = ${t.tenantId} and id = ${card.id}`), 24 * 3600);
  await sql`update approvals set expires_at = now() - interval '1 second' where tenant_id = ${t.tenantId} and id = ${card.id}`.execute(world.admin);
  await t.ok(t.call('i', '/approvals'), 200);
  const row = await t.taskRow(second.id);
  assert.deepEqual([row.status, row.error_message], ['cancelled', '核准卡已過期。']);
});

void test('the steps an agent reports are deleted after 30 days', async () => {
  const t = await world.tenant({ i: 'inner' });
  const mine = await t.personal('i');
  const bridge = await t.bridge('i');
  const task = (await t.askDm('i', mine.id, '回報步驟')).task;
  assert.ok(task);
  assert.equal((await bridge.claim())?.task_id, task.id);
  await bridge.events(task.id, [{ type: 'step', label: '舊步驟' }, { type: 'step', label: '新步驟' }]);
  const labels = async () => (await sql<{ label: string }>`select payload->>'label' as label from task_events
    where tenant_id = ${t.tenantId} and task_id = ${task.id} and payload->>'label' is not null order by label`.execute(world.admin))
    .rows.map((entry) => entry.label);
  assert.deepEqual(await labels(), ['新步驟', '舊步驟']);
  const age = (label: string, days: number) => sql`update task_events set created_at = now() - make_interval(days => ${days})
    where tenant_id = ${t.tenantId} and payload->>'label' = ${label}`.execute(world.admin);
  await age('舊步驟', 31);
  await age('新步驟', 29);
  await world.orchestrator.purgeTaskEvents();
  assert.deepEqual(await labels(), ['新步驟']);
});

void test('one Bridge runs at most 5 tasks at a time', async () => {
  const t = await world.tenant({ i: 'inner' });
  const mine = await t.personal('i');
  const paired = await t.bridge('i');
  for (let n = 0; n < 6; n += 1) await t.askDm('i', mine.id, '同時的工作 ' + String(n));
  const started: string[] = [];
  const release: (() => void)[] = [];
  const runner = startBridge({
    apiUrl: 'http://' + world.base, token: paired.token, heartbeatMs: 200, log: () => undefined,
    accounts: [{ engine: 'claude', account: 'personal', models: ['sonnet'] }],
    execute: async (claimed) => {
      started.push(claimed.task_id);
      await new Promise<void>((resolve) => { release.push(resolve); });
      return { status: 'succeeded', text: '好', summary: '好', engine: 'claude', account: 'personal', model_used: 'sonnet' };
    },
  });
  try {
    await t.until(() => Promise.resolve(started.length === 5), 'five tasks');
    // The sixth is queued and the claim loop looks again every 200 ms: a second is several looks.
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
    assert.equal(started.length, 5);
    release[0]?.();
    await t.until(() => Promise.resolve(started.length === 6), 'the sixth task');
  } finally {
    for (const resolve of release) resolve();
    await runner.stop();
  }
});
