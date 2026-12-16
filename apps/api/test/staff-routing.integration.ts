import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { sql } from 'kysely';
import { audit } from '@brain-ripple/audit';
import { staffMessagePage, staffRequestResult, taskList } from '@brain-ripple/contracts/a2a';
import { agentDetail, agentList } from '@brain-ripple/contracts/agents';
import type { Agent } from '@brain-ripple/contracts/agents';
import { channelRecord, messagePage, messageRecord } from '@brain-ripple/contracts/chat';
import { dmSendResult } from '@brain-ripple/contracts/dm';
import { tierChangeList } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { createApp } from '../src/app.ts';
import { AgentAccess } from '../src/agents.ts';
import { openFgaAuthz } from '../src/authz-openfga.ts';
import { TestAuthzSync } from './fga-test.ts';
import { memoryAuthz } from '../src/authz.ts';
import { openDb } from '../src/db.ts';
import { Orchestrator } from '../src/orchestration.ts';
import { capabilityScore, rankCandidates, titleOf } from '../src/staff.ts';

const url = process.env.DATABASE_URL;
const adminUrl = process.env.DATABASE_ADMIN_TEST_URL;
if (!url || !adminUrl) throw new Error('Set the local migrated fixture database URLs');
const db = openDb(url);
const admin = openDb(adminUrl);
const fgaUrl = process.env.OPENFGA_TEST_URL;
const sync = new TestAuthzSync(db, fgaUrl ? openFgaAuthz({ apiUrl: fgaUrl, apiToken: process.env.OPENFGA_TEST_TOKEN }) : memoryAuthz());
const orchestrator = new Orchestrator(db, audit, new AgentAccess(sync), { cloudSlowSteps: 1, cloudStepMs: 20, log: () => undefined });

const suffix = randomUUID().slice(0, 8);
const tenantId = 'tnt_s5a08_' + suffix;
const tiers: Record<'alice' | 'bob' | 'carol', Tier> = { alice: 'core', bob: 'core', carol: 'outer' };
type Who = keyof typeof tiers;
const ids = Object.fromEntries(Object.keys(tiers).map((name) => [name, 'usr_s5a08_' + name + '_' + suffix])) as Record<Who, string>;
const app = createApp(db, (request) => {
  const who = request.headers.get('cookie') as Who | null;
  return Promise.resolve(who && who in ids ? { tenantId, userId: ids[who] } : null);
}, audit, { authzSync: sync, orchestrator });

async function call(who: Who, path: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await app.request('/api' + path, {
    method, headers: { cookie: who, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: response.status === 204 ? null : await response.json() as unknown };
}
async function ok(promise: ReturnType<typeof call>, status = 200) {
  const { status: actual, json } = await promise;
  assert.equal(actual, status, JSON.stringify(json));
  return json;
}

const mention = (agent: { name: string; id: string }) => '@[' + agent.name + '](' + agent.id + ')';
const ask = async (who: Who, body: string, extra: object = {}) =>
  staffRequestResult.parse(await ok(call(who, '/staff/requests', { body, ...extra }), 201));
const tasksOf = async (who: Who) => taskList.parse(await ok(call(who, '/tasks'))).items;
const staffReplyTo = async (who: Who, asked: Awaited<ReturnType<typeof ask>>) => {
  const requestId = asked.message.request_id;
  assert.ok(requestId);
  return staffMessagePage.parse(await ok(call(who, '/staff/messages'))).items
    .find((item) => item.role === 'staff' && item.request_id === requestId)?.body ?? '';
};
const staffOf = async (who: Who) => {
  const staff = agentList.parse(await ok(call(who, '/agents?kind=staff'))).items.at(0);
  assert.ok(staff);
  return staff;
};

let home = '';
const agents: Record<'legal' | 'weekly' | 'quoteA' | 'quoteB', Agent> = {} as never;

async function teamAgent(name: string, capability: Agent['capability'], position: Tier, grants: object[] = []) {
  const created = agentDetail.parse(await ok(call('alice', '/agents', {
    kind: 'team', name, system_prompt: '你是 S5a-08 的假資料 Agent。', runtime: 'cloud', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability, home_channel_id: home, grants,
    position,
  }), 201));
  if (position === 'inner' || position === 'core') {
    const change = tierChangeList.parse(await ok(call('bob', '/tier-changes'))).items.find((item) => item.target_id === created.id);
    assert.ok(change);
    await ok(call('bob', '/tier-changes/' + change.id + '/confirm', {}));
  }
  return created;
}

before(async () => {
  await admin.transaction().execute(async (tx) => {
    await sql`insert into tenants (id, name) values (${tenantId}, 'S5a-08 fixture')`.execute(tx);
    await sql`insert into "organization" (id, name, slug, "createdAt") values (${tenantId}, 'S5a-08 fixture', ${tenantId}, now())`.execute(tx);
    for (const [name, tier] of Object.entries(tiers)) {
      const id = ids[name as Who];
      await tx.insertInto('user').values({ id, name, email: id + '@example.test', emailVerified: true }).execute();
      await tx.insertInto('member').values({ id: randomUUID(), organizationId: tenantId, userId: id, role: 'member', createdAt: new Date() }).execute();
      await sql`update member_tiers set tier = ${tier}, updated_at = now() - make_interval(days => 10)
        where tenant_id = ${tenantId} and user_id = ${id}`.execute(tx);
      await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${id}, true)`.execute(tx);
      await sql`select br_create_staff(${tenantId}, ${id})`.execute(tx);
    }
  });
  const object = { type: 'tenant', id: tenantId } as const;
  await sync.markPendingCommitted(tenantId, object);
  assert.equal(await sync.flush(tenantId, [object]), true);
  home = channelRecord.parse(await ok(call('alice', '/channels', {
    name: 'home-' + suffix, visibility: 'public', member_ids: [ids.bob, ids.carol],
  }), 201)).id;
  // Inner: Carol (outer) may only ask it. Outer: Carol may assign it. Two equal quote agents for a tie.
  agents.legal = await teamAgent('法務助理', {
    summary: '審閱合約條款與保密協議', skills: ['合約審閱'], examples: ['幫我看這份合約的違約條款'],
  }, 'inner', [{ subject: 'user', user_id: ids.carol, level: 'ask' }]);
  agents.weekly = await teamAgent('業務週報', { summary: '彙整業務週報與客戶拜訪紀錄', skills: ['週報'], examples: [] }, 'outer');
  agents.quoteA = await teamAgent('報價甲', { summary: '製作報價', skills: ['報價單'], examples: [] }, 'outer');
  agents.quoteB = await teamAgent('報價乙', { summary: '製作報價', skills: ['報價單'], examples: [] }, 'outer');
});

after(async () => {
  orchestrator.cloud.abort(orchestrator.cloud.activeIds());
  await orchestrator.cloud.idle();
  await db.destroy();
  await admin.destroy();
});

void test('capability score: a named skill outweighs word overlap; ask-only and staff agents are never candidates', () => {
  const card = (skills: string[], summary = '其他') => ({ name: '某某', capability: { summary, skills, examples: [] } });
  assert.equal(capabilityScore('幫我做報價單', card(['報價單'])), 3 + 2);
  assert.equal(capabilityScore('今天天氣如何', card(['報價單'])), 0);
  // Mentions do not count as words of the request.
  assert.equal(capabilityScore('@[報價單](agt_x) 你好', card(['報價單'])), 0);
  const agent = (id: string, kind: Agent['kind'], my_use: Agent['my_use']) => ({
    ...card(['週報']), id, kind, my_use, runtime: 'cloud' as const,
  }) as unknown as Agent;
  const ranked = rankCandidates('幫我整理週報', [
    agent('agt_ask', 'team', 'ask'), agent('agt_staff', 'staff', 'approve'), agent('agt_mine', 'personal', 'assign'),
    agent('agt_team', 'team', 'assign'),
  ], { actionLevel: 'A1', teamOnly: false });
  assert.deepEqual(ranked.map((entry) => entry.agent.id), ['agt_mine', 'agt_team']);
  assert.deepEqual(rankCandidates('幫我整理週報', [agent('agt_mine', 'personal', 'assign'), agent('agt_team', 'team', 'assign')],
    { actionLevel: 'A0', teamOnly: true }).map((entry) => entry.agent.id), ['agt_team']);
  assert.deepEqual(rankCandidates('幫我整理週報', [agent('agt_team', 'team', 'assign')], { actionLevel: 'A3', teamOnly: false }), []);
});

void test('auto routing picks by capability, only among agents the asker may assign; ties and no fit ask back', async () => {
  const levels = new Map(agentList.parse(await ok(call('carol', '/agents'))).items.map((agent) => [agent.id, agent.my_use]));
  assert.equal(levels.get(agents.legal.id), 'ask');
  assert.equal(levels.get(agents.weekly.id), 'assign');

  const alice = await ask('alice', '請幫我做合約審閱，看違約條款');
  assert.equal(alice.routing, 'auto');
  assert.equal(alice.tasks.length, 1);
  const routed = alice.tasks[0];
  assert.equal(routed.agent_id, agents.legal.id);
  const aliceStaff = await staffOf('alice');
  assert.deepEqual(routed.handoff.chain.map((link) => link.id), [ids.alice, aliceStaff.id, agents.legal.id]);
  assert.equal(routed.handoff.hop, 2);
  assert.match(await staffReplyTo('alice', alice), /已交給 @\[法務助理\]\(agt_[^)]+\)（依能力卡）：「/);

  // Carol may only ask the legal agent, so it is never picked: an A0 question gets the 幕僚's own answer,
  // work above A0 is asked back. Nothing reaches the legal agent.
  const question = await ask('carol', '請幫我做合約審閱，看違約條款');
  assert.equal(question.routing, 'self');
  assert.deepEqual(question.tasks, []);
  const work = await ask('carol', '請幫我做合約審閱，看違約條款', { action_level: 'A1' });
  assert.equal(work.routing, 'asked_back');
  assert.deepEqual(work.tasks, []);
  assert.match(await staffReplyTo('carol', work), /找不到適合這件工作、你又能交辦的 Agent/);
  assert.equal((await tasksOf('carol')).some((task) => task.agent_id === agents.legal.id), false);

  const weekly = await ask('carol', '幫我整理這週的週報', { action_level: 'A1' });
  assert.equal(weekly.routing, 'auto');
  assert.equal(weekly.tasks[0]?.agent_id, agents.weekly.id);
  const tasksBefore = (await tasksOf('carol')).length;
  const write = await ask('carol', '幫我整理這週的週報', { action_level: 'A2' });
  assert.equal(write.routing, 'asked_back');
  assert.deepEqual(write.tasks, []);
  assert.equal((await tasksOf('carol')).length, tasksBefore);
  const confirm = await staffReplyTo('carol', write);
  assert.ok(confirm.includes('要交給 ' + mention(agents.weekly) + ' 嗎'), confirm);

  const tie = await ask('alice', '幫我做報價單', { action_level: 'A1' });
  assert.equal(tie.routing, 'asked_back');
  assert.deepEqual(tie.tasks, []);
  const reply = await staffReplyTo('alice', tie);
  assert.ok(reply.includes(agents.quoteA.id) && reply.includes(agents.quoteB.id), reply);

  const plain = await ask('alice', '今天天氣如何');
  assert.equal(plain.routing, 'self');
});

void test('an ask-only agent takes questions only; a mention keeps routing mention', async () => {
  const asked = await ask('carol', mention(agents.legal) + ' 這份保密協議在說什麼？');
  assert.equal(asked.routing, 'mention');
  assert.equal(asked.tasks[0]?.agent_id, agents.legal.id);
  const assigned = await ask('carol', mention(agents.legal) + ' 幫我改保密協議', { action_level: 'A1' });
  assert.equal(assigned.routing, 'mention');
  assert.deepEqual(assigned.tasks, []);
  assert.match(await staffReplyTo('carol', assigned), /無法交辦：你在這個 Agent 只能提問（A0）/);
});

void test('channel: only the author\'s own 幕僚 takes a post; the reply goes back to the same topic', async () => {
  const room = channelRecord.parse(await ok(call('alice', '/channels', {
    name: 'room-' + suffix, visibility: 'public', member_ids: [ids.bob, ids.carol],
  }), 201));
  const post = async (who: Who, body: string, topic: string) =>
    messageRecord.parse(await ok(call(who, '/channels/' + room.id + '/messages', { topic, body }), 201));
  const thread = async (who: Who, topic: string) =>
    messagePage.parse(await ok(call(who, '/channels/' + room.id + '/messages?topic=' + encodeURIComponent(topic)))).items;
  const [aliceStaff, carolStaff] = [await staffOf('alice'), await staffOf('carol')];

  // Alice @ her own 幕僚: the 幕僚 picks the legal agent; the task's entry is this topic and message.
  const before = (await tasksOf('alice')).length;
  const asked = await post('alice', mention(aliceStaff) + ' 請幫我做合約審閱', '法務');
  const tasks = await tasksOf('alice');
  assert.equal(tasks.length, before + 1);
  const task = tasks.find((item) => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === asked.id);
  assert.ok(task);
  assert.equal(task.agent_id, agents.legal.id);
  assert.deepEqual(task.handoff.entry, { kind: 'channel', channel_id: room.id, topic: '法務', message_id: asked.id });
  assert.deepEqual(task.handoff.chain.map((link) => link.id), [ids.alice, aliceStaff.id, agents.legal.id]);
  const seen = await thread('alice', '法務');
  const dispatched = seen.find((message) => message.kind === 'agent_summary' && message.via_agent_id === agents.legal.id);
  assert.ok(dispatched, JSON.stringify(seen));
  assert.match(dispatched.body, /alice 的幕僚 → @\[法務助理\]/);
  // Every auto pick is said in the asker's thread (detail for the asker only).
  const said = seen.find((message) => message.kind === 'agent_summary' && message.via_agent_id === aliceStaff.id);
  assert.match(said?.body ?? '', /已交給 @\[法務助理\]\(agt_[^)]+\)（依能力卡）/);
  assert.equal((await thread('carol', '法務')).find((message) => message.kind === 'agent_summary'
    && message.body === 'alice 的幕僚已回覆。')?.via_agent_id, null);

  // Carol @ Alice's 幕僚: nothing is dispatched for anyone, and Alice's 幕僚 says nothing in the thread.
  const carolBefore = (await tasksOf('carol')).length;
  const aliceBefore = (await tasksOf('alice')).length;
  await post('carol', mention(aliceStaff) + ' 請幫我做合約審閱', '借用');
  assert.equal((await tasksOf('carol')).length, carolBefore);
  assert.equal((await tasksOf('alice')).length, aliceBefore);
  assert.deepEqual((await thread('alice', '借用')).map((message) => message.kind), ['user']);

  // Carol @ her own 幕僚 with nothing that fits: the 幕僚's answer goes back to the thread; only Carol reads it.
  await post('carol', mention(carolStaff) + ' 今天天氣如何', '閒聊');
  const mine = (await thread('carol', '閒聊')).find((message) => message.kind === 'agent_summary');
  assert.equal(mine?.via_agent_id, carolStaff.id);
  assert.match(mine.body, /幕僚已收到你的訊息/);
  const others = (await thread('alice', '閒聊')).find((message) => message.kind === 'agent_summary');
  assert.equal(others?.via_agent_id, null);
  assert.equal(others.body, 'carol 的幕僚已回覆。');

  // In a channel only company agents take work, also through the 幕僚.
  const personal = agentDetail.parse(await ok(call('alice', '/agents', {
    kind: 'personal', name: '私人助理', system_prompt: '假資料。', runtime: 'cloud', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '私人', skills: [], examples: [] },
  }), 201));
  const countBefore = (await tasksOf('alice')).length;
  await post('alice', mention(aliceStaff) + ' ' + mention(personal) + ' 整理行程', '私人');
  assert.equal((await tasksOf('alice')).length, countBefore);
  const refusal = (await thread('alice', '私人')).find((message) => message.kind === 'agent_summary');
  assert.match(refusal?.body ?? '', /個人 Agent 不在頻道裡接工作/);

  const direct = await post('carol', mention(agents.weekly) + ' 週報', '直接');
  const carolTasks = await tasksOf('carol');
  const directTask = carolTasks.find((item) => item.handoff.entry?.kind === 'channel' && item.handoff.entry.message_id === direct.id);
  assert.equal(directTask?.handoff.hop, 1);
});

const translatorCard = {
  name: 'Translator',
  capability: { summary: 'Translate documents between English and Chinese', skills: ['translate'],
    examples: ['translate this contract into English'] },
};
void test('capability score: unrelated English or mixed requests score 0 against an English card', () => {
  assert.equal(capabilityScore('please book a room for me', translatorCard), 0);
  assert.equal(capabilityScore('delete the old staging server', translatorCard), 0);
  assert.equal(capabilityScore('幫我 deploy 一下 staging server', translatorCard), 0);
  assert.ok(capabilityScore('幫我 translate 這份合約', translatorCard) >= 3);
  assert.ok(capabilityScore('please translate the documents', translatorCard) >= 3);
  // An English skill counts as a whole word only.
  assert.equal(capabilityScore('retranslated', translatorCard), 0);
  // Titles never end on half an emoji.
  assert.equal(titleOf('x'.repeat(199) + '😀'), 'x'.repeat(199));
});

void test('English and mixed requests: unrelated ones are asked back, clear ones still route', async () => {
  const translator = await teamAgent('Translator', translatorCard.capability, 'outer');
  for (const body of ['please book a room for me', 'delete the old staging server', '幫我 deploy 一下 staging server']) {
    const routed = await ask('alice', body, { action_level: 'A1' });
    assert.equal(routed.routing, 'asked_back', body);
    assert.deepEqual(routed.tasks, [], body);
  }
  const mixed = await ask('alice', '請幫我 translate 這份合約成英文', { action_level: 'A1' });
  assert.equal(mixed.routing, 'auto');
  assert.equal(mixed.tasks[0]?.agent_id, translator.id);
  const chinese = await ask('alice', '幫我整理這週的業務週報', { action_level: 'A1' });
  assert.equal(chinese.routing, 'auto');
  assert.equal(chinese.tasks[0]?.agent_id, agents.weekly.id);
});

void test('a channel post over 8,000 characters @ my 幕僚 is kept; the 幕僚 asks for a shorter one', async () => {
  const room = channelRecord.parse(await ok(call('alice', '/channels', {
    name: 'long-' + suffix, visibility: 'public', member_ids: [ids.bob],
  }), 201));
  const aliceStaff = await staffOf('alice');
  const before = (await tasksOf('alice')).length;
  const body = mention(aliceStaff) + ' 請幫我做合約審閱：' + '條'.repeat(9000);
  const posted = messageRecord.parse(await ok(call('alice', '/channels/' + room.id + '/messages', { topic: '長文', body }), 201));
  assert.equal(posted.body, body);
  assert.equal((await tasksOf('alice')).length, before);
  const seen = messagePage.parse(await ok(call('alice', '/channels/' + room.id + '/messages?topic=' + encodeURIComponent('長文')))).items;
  assert.deepEqual(seen.map((message) => message.kind), ['user', 'agent_summary']);
  assert.equal(seen[1]?.body, '內容超過 8,000 字，請拆小一點再 @ 我。');
});

void test('2 points against 1 is not sure: the 幕僚 asks back and names both', async () => {
  const first = await teamAgent('值勤甲', { summary: '排值班', skills: [], examples: [] }, 'outer');
  const second = await teamAgent('值勤乙', { summary: '值班', skills: [], examples: [] }, 'outer');
  assert.equal(capabilityScore('幫我排值班表', first), 2);
  assert.equal(capabilityScore('幫我排值班表', second), 1);
  const routed = await ask('alice', '幫我排值班表', { action_level: 'A1' });
  assert.equal(routed.routing, 'asked_back');
  assert.deepEqual(routed.tasks, []);
  const reply = await staffReplyTo('alice', routed);
  assert.ok(reply.includes(first.name) && reply.includes(second.name), reply);
});

void test('a channel @ company agent whose title cut falls inside an emoji is sent', async () => {
  const lead = agents.weekly.name + ' ';
  const body = mention(agents.weekly) + ' ' + '週'.repeat(199 - lead.length) + '😀 請彙整';
  const before = (await tasksOf('alice')).length;
  const posted = await call('alice', '/channels/' + home + '/messages', { topic: '表情', body });
  assert.equal(posted.status, 201, JSON.stringify(posted.json));
  const tasks = await tasksOf('alice');
  assert.equal(tasks.length, before + 1);
  const title = tasks.find((task) => task.agent_id === agents.weekly.id && task.handoff.task.title.startsWith(lead))?.handoff.task.title;
  assert.equal(title, lead + '週'.repeat(199 - lead.length));
});

void test('a channel @ my 幕僚 gives a 更外圈 company agent its position default, 公開, like a direct @', async () => {
  const visitor = await teamAgent('訪客問答', { summary: '回答訪客常見問題', skills: ['訪客問答'], examples: [] }, 'guest');
  const aliceStaff = await staffOf('alice');
  const post = async (body: string, topic: string) =>
    messageRecord.parse(await ok(call('alice', '/channels/' + home + '/messages', { topic, body }), 201));
  const taskFor = async (messageId: string) => (await tasksOf('alice'))
    .find((task) => task.handoff.entry?.kind === 'channel' && task.handoff.entry.message_id === messageId);

  // Through the 幕僚 (auto pick by capability) and by naming the agent to the 幕僚.
  const auto = await taskFor((await post(mention(aliceStaff) + ' 請幫我做訪客問答', '訪客甲')).id);
  assert.equal(auto?.agent_id, visitor.id);
  assert.equal(auto.handoff.data_level, 'public');
  const named = await taskFor((await post(mention(aliceStaff) + ' ' + mention(visitor) + ' 整理常見問題', '訪客乙')).id);
  assert.equal(named?.agent_id, visitor.id);
  assert.equal(named.handoff.data_level, 'public');
  // A direct @ in the channel: the same level.
  const direct = await taskFor((await post(mention(visitor) + ' 整理常見問題', '訪客丙')).id);
  assert.equal(direct?.handoff.hop, 1);
  assert.equal(direct.handoff.data_level, 'public');
  // Control: an 更外 (outer) company agent through the 幕僚 gets its own default, 內部.
  const weekly = await taskFor((await post(mention(aliceStaff) + ' ' + mention(agents.weekly) + ' 週報', '週報')).id);
  assert.equal(weekly?.agent_id, agents.weekly.id);
  assert.equal(weekly.handoff.data_level, 'internal');
});

void test('a request without an action level gives each agent min(A1, my use), as an Agent DM; a given level is kept', async () => {
  const levelOf = (asked: Awaited<ReturnType<typeof ask>>) => asked.tasks.map((task) => task.handoff.action_level);
  // The 幕僚's own pick (Alice approves the legal agent): A1, not A2 or A3, and still the 幕僚's own pick.
  const auto = await ask('alice', '請幫我做合約審閱，看違約條款');
  assert.equal(auto.routing, 'auto');
  assert.deepEqual(levelOf(auto), ['A1']);
  // Carol may assign the weekly agent: A1. She may only ask the legal agent: A0, a task and not 無法交辦.
  const weekly = await ask('carol', '幫我整理這週的週報');
  assert.equal(weekly.routing, 'auto');
  assert.deepEqual(levelOf(weekly), ['A1']);
  const named = await ask('carol', mention(agents.legal) + ' ' + mention(agents.weekly) + ' 看一下這份資料');
  assert.equal(named.routing, 'mention');
  assert.deepEqual(new Map(named.tasks.map((task) => [task.agent_id, task.handoff.action_level])),
    new Map([[agents.legal.id, 'A0'], [agents.weekly.id, 'A1']]));
  // A level given is used as given, lower or higher (an API client, an A3 card), and still checked per agent.
  assert.deepEqual(levelOf(await ask('carol', mention(agents.weekly) + ' 看一下', { action_level: 'A0' })), ['A0']);
  assert.deepEqual(levelOf(await ask('alice', mention(agents.weekly) + ' 改一下', { action_level: 'A2' })), ['A2']);
  const above = await ask('carol', mention(agents.weekly) + ' 寄出去', { action_level: 'A3' });
  assert.deepEqual(above.tasks, []);
  assert.match(await staffReplyTo('carol', above), /無法交辦：.*這項工作需要 A3/);
  // Nothing fits: the 幕僚 still answers itself (automatic counts as A0 there).
  assert.equal((await ask('carol', '今天天氣如何')).routing, 'self');
  // A channel @ of my 幕僚 stays A0 (chat.ts passes it): the page's 「自動」 is the 幕僚 conversation's only.
  const post = messageRecord.parse(await ok(call('alice', '/channels/' + home + '/messages', {
    topic: 'S6p-131', body: mention(await staffOf('alice')) + ' ' + mention(agents.weekly) + ' 週報',
  }), 201));
  const fromChannel = (await tasksOf('alice')).find((task) => task.handoff.entry?.kind === 'channel'
    && task.handoff.entry.message_id === post.id);
  assert.equal(fromChannel?.handoff.action_level, 'A0');
  const legacy = dmSendResult.parse(await ok(call('carol', '/agents/' + agents.weekly.id + '/direct-messages', {
    body: '看一下', context: { message_ids: [], source_ids: [] },
  }), 201));
  assert.equal(legacy.task.handoff.action_level, 'A0');
});

void test('automatic ranking keeps every agent I may assign and never an ask-only one', () => {
  const agent = (id: string, my_use: Agent['my_use']) => ({
    id, kind: 'team', my_use, runtime: 'cloud', name: '某某', capability: { summary: '其他', skills: ['週報'], examples: [] },
  }) as unknown as Agent;
  const ranked = rankCandidates('幫我整理週報', [agent('agt_ask', 'ask'), agent('agt_assign', 'assign'), agent('agt_approve', 'approve')],
    { actionLevel: undefined, teamOnly: false });
  assert.deepEqual(ranked.map((entry) => entry.agent.id).sort(), ['agt_approve', 'agt_assign']);
});
