import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { dmList, dmMessagePage, dmMessageRecord } from '@brain-ripple/contracts/chat';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';
import { notify } from '../src/chat.ts';
import { withSession, withSystemTenant } from '../src/db.ts';
import type { DbTransaction } from '../src/db.ts';
import { startWorld } from './s6p-08-world.ts';

let world: Awaited<ReturnType<typeof startWorld>>;
before(async () => { world = await startWorld('dm'); });
after(async () => { await world.close(); });

interface Response { status: number; json: unknown; text: string }
interface Caller<Who> {
  ok(result: Promise<Response>, status: number): Promise<unknown>;
  call(who: Who, path: string, body?: object): Promise<Response>;
}
const dmCount = async (who: Parameters<typeof withSession>[1], table: 'dm_conversations' | 'dm_messages') =>
  (await withSession(world.db, who, (tx) => sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(tx))).rows[0]?.n;
const send = async <Who>(t: Caller<Who>, who: NoInfer<Who>, dmId: string, body: string) => dmMessageRecord.parse(
  await t.ok(t.call(who, '/dms/' + dmId + '/messages', { body }), 201));

void test('(124, 130) a direct message belongs to exactly two people, of any tiers', async () => {
  const t = await world.tenant({ core: 'core', guest: 'guest', third: 'core' });
  const dm = await t.openDm('guest', 'core');
  assert.equal((await t.openDm('core', 'guest')).id, dm.id);
  await send(t, 'guest', dm.id, '訪客問核心圈 S6P08');
  await send(t, 'core', dm.id, '回覆');
  assert.equal(dmMessagePage.parse(await t.ok(t.call('core', '/dms/' + dm.id + '/messages'), 200)).items.length, 2);
  // The third person, a core member, sees nothing: not by id, not in the list, not in the database.
  await t.ok(t.call('third', '/dms/' + dm.id + '/messages'), 404);
  await t.ok(t.call('third', '/dms/' + dm.id + '/messages', { body: '插話' }), 404);
  assert.deepEqual(dmList.parse(await t.ok(t.call('third', '/dms'), 200)).items, []);
  assert.equal(await dmCount(t.sessionOf('third'), 'dm_conversations'), 0);
  assert.equal(await dmCount(t.sessionOf('third'), 'dm_messages'), 0);
  assert.equal(await dmCount(t.sessionOf('guest'), 'dm_messages'), 2);
  assert.equal(await t.count(sql`select count(*) as n from dm_conversations where tenant_id = ${t.tenantId}`), 1);
});

void test(' after one side is removed, the other keeps the history and cannot post', async () => {
  const t = await world.tenant({ a: 'core', stay: 'inner', gone: 'inner' });
  const dm = await t.openDm('stay', 'gone');
  await send(t, 'gone', dm.id, '離開前的訊息');
  await t.ok(t.call('a', '/members/' + t.ids.gone, undefined, 'DELETE'), 204);
  assert.equal(dmMessagePage.parse(await t.ok(t.call('stay', '/dms/' + dm.id + '/messages'), 200)).items.length, 1);
  const refused = await t.call('stay', '/dms/' + dm.id + '/messages', { body: '還在嗎' });
  assert.ok(refused.status >= 400 && refused.status < 500, String(refused.status));
  assert.equal(await t.count(sql`select count(*) as n from dm_messages where tenant_id = ${t.tenantId}`), 1);
});

void test('(154) a read position cannot be set with a message from another direct message', async () => {
  const t = await world.tenant({ a: 'core', b: 'inner', c: 'inner' });
  const first = await t.openDm('a', 'b');
  const second = await t.openDm('a', 'c');
  const mine = await send(t, 'b', first.id, '一');
  const other = await send(t, 'c', second.id, '二');
  await t.ok(t.call('a', '/dms/' + first.id + '/read', { last_read_message_id: other.id }), 400);
  await t.ok(t.call('a', '/dms/' + first.id + '/read', { last_read_message_id: mine.id }), 200);
  assert.equal(await t.count(sql`select count(*) as n from read_positions where tenant_id = ${t.tenantId} and user_id = ${t.ids.a}`), 1);
});

void test('(156) mentioning an agent in a direct message between people gives it no work', async () => {
  const t = await world.tenant({ a: 'core', b: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const dm = await t.openDm('a', 'b');
  await send(t, 'a', dm.id, t.mention(agent) + ' 幫忙整理');
  assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}`), 0);
  assert.equal(await t.count(sql`select count(*) as n from staff_messages where tenant_id = ${t.tenantId} and agent_id = ${agent.id}`), 0);
});

void test('(169, 170, 172) only your own and usable agents are listed and open a direct message; never the 幕僚', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner', other: 'inner' });
  const mine = await t.personal('i');
  const theirs = await t.personal('other');
  const open = await t.company('a', { position: 'outer' });
  const closed = await t.company('a', { position: 'outer', extra: { excluded: [{ subject: 'user', user_id: t.ids.i }] } });
  const listed = await t.usable('i');
  assert.deepEqual(listed.filter((item) => item.kind !== 'staff').map((item) => item.id).sort(), [mine.id, open.id].sort());
  const staff = listed.find((item) => item.kind === 'staff');
  assert.ok(staff);
  for (const [id, status] of [[mine.id, 200], [open.id, 200], [theirs.id, 404], [closed.id, 404], [staff.id, 404]] as const) {
    await t.ok(t.call('i', '/agents/' + id + '/direct-messages'), status);
    await t.ok(t.call('i', '/agents/' + id + '/direct-messages', { body: '你好' }), status === 200 ? 201 : 404);
  }
  assert.equal(await t.count(sql`select count(*) as n from agent_tasks where tenant_id = ${t.tenantId}`), 2);
});

void test('(173, 177) an agent direct message is read by its owner only, and nobody can rewrite or delete it', async () => {
  const t = await world.tenant({ creator: 'core', i: 'inner', x: 'inner' });
  const agent = await t.company('creator', { position: 'outer' });
  await t.askDm('i', agent.id, '只有我看得到 S6P08PRIVATE');
  assert.ok(JSON.stringify(await t.dmThread('i', agent.id)).includes('S6P08PRIVATE'));
  for (const who of ['creator', 'x'] as const) {
    assert.ok(!JSON.stringify([await t.dmThread(who, agent.id), await t.staffThread(who)]).includes('S6P08PRIVATE'), who);
    const rows = await withSession(world.db, t.sessionOf(who), (tx) => sql`select id from staff_messages where owner_id = ${t.ids.i}`.execute(tx));
    assert.equal(rows.rows.length, 0, who);
  }
  const mine = <T,>(work: (tx: DbTransaction) => Promise<T>) => withSession(world.db, t.sessionOf('i'), work);
  const before = await t.count(sql`select count(*) as n from staff_messages where tenant_id = ${t.tenantId} and body like '%S6P08PRIVATE%'`);
  assert.ok(before > 0);
  await assert.rejects(mine((tx) => sql`update staff_messages set body = '改掉' where owner_id = ${t.ids.i}`.execute(tx)), /permission denied/);
  await assert.rejects(mine((tx) => sql`delete from staff_messages where owner_id = ${t.ids.i}`.execute(tx)), /permission denied/);
  assert.equal(await t.count(sql`select count(*) as n from staff_messages where tenant_id = ${t.tenantId} and body like '%S6P08PRIVATE%'`), before);
});

void test(' after losing an agent you keep your history with it and cannot send', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  await t.askDm('i', agent.id, '失去使用權前的紀錄');
  await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
  assert.ok(JSON.stringify(await t.dmThread('i', agent.id)).includes('失去使用權前的紀錄'));
  const refused = await t.call('i', '/agents/' + agent.id + '/direct-messages', { body: '再一件' });
  assert.ok(refused.status === 403 || refused.status === 404, String(refused.status));
});

void test('(194) an agent you cannot use is not named in the work you hand over', async () => {
  const t = await world.tenant({ i: 'inner', other: 'inner' });
  const mine = await t.personal('i');
  const theirs = await t.personal('other');
  const asked = await t.askDm('i', mine.id, '請 ' + t.mention(theirs) + ' 一起看');
  assert.ok(asked.task);
  const claimed = await (await t.bridge('i')).claim();
  assert.equal(claimed?.task_id, asked.task.id);
  assert.ok(asked.task.handoff.task.instructions.includes('@Agent'));
  const everything = JSON.stringify([asked, claimed, await t.dmThread('i', mine.id)]);
  assert.ok(!everything.includes(theirs.id) && !everything.includes(theirs.name));
});

void test('(213) work is checked again when the Bridge takes it; after losing the agent it fails and the direct message says so', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const task = (await t.askDm('i', agent.id, '稍後執行')).task;
  assert.ok(task);
  await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
  assert.equal(await (await t.bridge('i')).claim(), null);
  const row = await t.taskRow(task.id);
  assert.deepEqual([row.status, row.error_message], ['failed', '權限已變更，工作未執行。']);
  const notices = (await sql<{ agent_id: string | null }>`select agent_id from staff_messages
    where tenant_id = ${t.tenantId} and body like '%使用權限已變更%'`.execute(world.admin)).rows;
  assert.deepEqual(notices.map((entry) => entry.agent_id), [agent.id]);
});

void test('(242, 248) a level raise above A2 is refused, and a direct message result is posted in no channel', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  await t.channel('a', 'public', ['i']);
  const mine = await t.personal('i');
  const task = (await t.askDm('i', mine.id, '做完回報')).task;
  assert.ok(task);
  const bridge = await t.bridge('i');
  assert.equal((await bridge.claim())?.task_id, task.id);
  const raised = await bridge.events(task.id, [{ type: 'level_raise_request', to_level: 'A3', reason: '想寄信' }]);
  assert.deepEqual(raised.results.map((result) => result.outcome), ['denied'], raised.text);
  assert.equal((await t.taskRow(task.id)).status, 'running');
  await bridge.complete(task.id, '私訊結果 S6P08RESULT');
  assert.ok(JSON.stringify(await t.dmThread('i', mine.id)).includes('S6P08RESULT'));
  assert.equal(await t.count(sql`select count(*) as n from messages where tenant_id = ${t.tenantId}`), 0);
});

void test('(267) new agent direct messages reach only the owner, and only while the agent is still theirs', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const agent = await t.company('a', { position: 'outer' });
  const owner = await t.connect('i');
  const creator = await t.connect('a');
  await t.askDm('i', agent.id, '即時推送 S6P08LIVE');
  const mine = (frames: ServerEvent[]) => frames.flatMap((frame) => frame.type === 'staff_message.created'
    && frame.message.agent_id === agent.id ? [frame.message] : []);
  const [first] = await t.until(() => { const found = mine(owner.frames); return Promise.resolve(found.length > 0 && found); }, 'the owner push');
  assert.ok(first);
  const push = () => withSystemTenant(world.db, t.tenantId, (tx) => notify(tx, {
    tenant_id: t.tenantId, scope: 'agent', kind: 'staff_message.created', conversation_id: first.id, user_id: t.ids.i,
  }));
  // Control: the same stored message pushed again arrives while the agent is still usable.
  const seen = mine(owner.frames).length;
  await push();
  await t.until(() => Promise.resolve(mine(owner.frames).length > seen), 'the repeated push');
  await t.ok(t.call('a', '/agents/' + agent.id, { excluded: [{ subject: 'user', user_id: t.ids.i }] }, 'PATCH'), 200);
  const afterLoss = mine(owner.frames).length;
  await push();
  // A later notice that does reach the owner shows the dropped one had its turn.
  const dm = await t.openDm('i', 'a');
  await send(t, 'a', dm.id, '標記');
  await t.until(() => Promise.resolve(owner.frames.some((frame) => frame.type === 'dm_message.created')), 'the marker');
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  assert.equal(mine(owner.frames).length, afterLoss);
  assert.equal(mine(creator.frames).length, 0);
  assert.ok(!JSON.stringify(creator.frames).includes('S6P08LIVE'));
});

void test('(275) after a handoff the next agent\'s result returns to the original agent direct message', async () => {
  const t = await world.tenant({ a: 'core', i: 'inner' });
  const mine = await t.company('a', { position: 'outer' });
  const helper = await t.company('a', { position: 'outer' });
  const task = (await t.askDm('i', mine.id, '請交接')).task;
  assert.ok(task);
  const bridge = await t.bridge('i');
  assert.equal((await bridge.claim())?.task_id, task.id);
  const handed = await bridge.events(task.id,
    [{ type: 'handoff_request', to_agent_id: helper.id, title: '幫忙', instructions: '接手', action_level: 'A0' }]);
  const childId = handed.results[0]?.task_id;
  assert.ok(childId, handed.text);
  await bridge.complete(task.id, '第一棒完成');
  assert.equal((await bridge.claim())?.task_id, childId);
  await bridge.complete(childId, '第二棒結果 S6P08CHAIN');
  const back = (await t.dmThread('i', mine.id)).find((message) => message.body.includes('S6P08CHAIN'));
  assert.equal(back?.agent_id, mine.id);
  assert.equal(back.task_id, childId);
  assert.ok(!JSON.stringify(await t.dmThread('i', helper.id)).includes('S6P08CHAIN'));
});
