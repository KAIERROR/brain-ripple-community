// What a person reads on an approval card and in the chat message of it: an Agent they may not see is not named, and every
// other character is the one that runs. Whole texts are compared, so a word lost or added anywhere shows. Fake data only.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sql } from 'kysely';
import { approvalDetailMax, approvalList, staffMessagePage } from '@brain-ripple/contracts/a2a';
import { bridgePairResult } from '@brain-ripple/contracts/bridge';
import { dmApiPaths, dmThreadPage } from '@brain-ripple/contracts/dm';
import { agentIdMention } from '../src/agents.ts';
import {
  admin, agent, api, bridgeCall, call, claim, connect, events, fixtures, people, personal, send, tenantId, unique, waitUntil,
} from './dm-world.ts';
import type { Who } from './dm-world.ts';
import { acceptMcpTool } from './mcp-accepted-world.ts';

const hex = (bytes: number) => randomBytes(bytes).toString('hex');
/** An id of no Agent at all. */
const unknownId = () => 'agt_none_' + hex(8);
const asks = ' 要執行需要你核准的動作（A3）：';
type Own = Pick<typeof fixtures.carolsOwn, 'id' | 'name'>;
const mention = ({ id, name }: Own) => '@[' + name + '](' + id + ')';

/** An Agent of Alice's alone, with this name: Carol and Erin may not see it. */
async function hiddenAgent(name: string) {
  const { id } = await agent('alice', 'personal');
  await sql`update agents set name = ${name} where tenant_id = ${tenantId} and id = ${id}`.execute(admin);
  return id;
}

interface Words { action?: string; detail: string; mcp?: { server_key: string; tool: string } }

/** Cards of this person's own Agent, each with its chat message, stored as they are; then what the person reads of them. */
async function read(t: TestContext, who: Who, own: Own, stored: Words[]) {
  const { task } = await send(who, own.id, unique('顯示的字'));
  t.after(() => call(who, '/tasks/' + task.id + '/cancel', {}));
  const ids: string[] = [];
  for (const { action = 'claude.Bash', detail, mcp } of stored) {
    const id = 'apr_' + randomUUID();
    ids.push(id);
    await sql`insert into approvals (id, tenant_id, task_id, agent_id, origin_user_id, action, detail, mcp_server_key, mcp_tool,
        mcp_schema_hash, mcp_args_sha256)
      values (${id}, ${tenantId}, ${task.id}, ${own.id}, ${people[who].id}, ${action}, ${detail}, ${mcp?.server_key ?? null},
        ${mcp?.tool ?? null}, ${mcp ? hex(32) : null}, ${mcp ? hex(32) : null})`.execute(admin);
    await sql`insert into staff_messages (id, tenant_id, owner_id, role, body, approval_id)
      values (${'stm_' + randomUUID()}, ${tenantId}, ${people[who].id}, 'staff',
        ${agentIdMention(own.id) + asks + action + '\n' + detail}, ${id})`.execute(admin);
  }
  const list = await call(who, '/approvals');
  assert.equal(list.status, 200, 'the list of cards can be read');
  const cards = approvalList.parse(list.json).items;
  const chat = staffMessagePage.parse((await call(who, '/staff/messages')).json).items;
  return ids.map((id) => {
    const card = cards.find((item) => item.id === id);
    const message = chat.find((item) => item.approval_id === id);
    assert.ok(card && message, 'the card and its message are there');
    return { action: card.action, detail: card.detail, chat: message.body };
  });
}

/** One Bash card of Carol's: the detail on the card, and what follows the first line in the chat. */
async function detailRead(t: TestContext, detail: string) {
  const [shown] = await read(t, 'carol', fixtures.carolsOwn, [{ detail }]);
  assert.ok(shown);
  const opening = mention(fixtures.carolsOwn) + asks + 'claude.Bash\n';
  assert.equal(shown.chat.slice(0, opening.length), opening, 'the message opens with the name of the Agent that asks');
  return { card: shown.detail, chat: shown.chat.slice(opening.length) };
}
const both = (detail: string) => ({ card: detail, chat: detail });

// ---- A real call: a mention that begins in one argument and ends in another ---------------------------------------------

/** Alice's Mac asks for a call whose arguments spell a mention together, around the line with who gets a copy. */
async function brokenMention(t: TestContext) {
  const paired = await call('alice', '/bridges', { device_name: unique('Mac') });
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const { bridge, token } = bridgePairResult.parse(paired.json);
  t.after(() => call('alice', '/bridges/' + bridge.id, undefined, 'DELETE'));
  const beat = await bridgeCall(token, '/heartbeat', { accounts: personal, running_task_ids: [] });
  assert.equal(beat.status, 200, JSON.stringify(beat.json));
  const { task } = await send('alice', fixtures.alicesOwn.id, unique('核准卡'), { conversation: 'new' });
  t.after(() => call('alice', '/tasks/' + task.id + '/cancel', {}));
  assert.equal((await claim(token, task.id)).local, true);
  const mcp = { server_key: hex(16), tool: 'search_docs', schema_hash: hex(32), args_sha256: hex(32),
    accepted_id: randomBytes(24).toString('base64url'), args_json: JSON.stringify({ page_id: 'page-1', note: '先記下 @[',
      send_copy_to: 'bob@example.test', more: '](' + unknownId() + ') 再寄出' }) };
  await acceptMcpTool(admin, { tenantId, userId: people.alice.id }, mcp);
  const action = 'mcp.' + mcp.server_key + '.' + mcp.tool;
  const [result] = await events(token, task.id, [{ type: 'action_request', level: 'A3', action, detail: '{"tool":"search_docs"}', mcp }]);
  assert.equal(result.outcome, 'pending', JSON.stringify(result));
  assert.ok(result.approval_id);
  return { id: result.approval_id, action, detail: ['服務：Docs（' + mcp.server_key.slice(0, 8) + '）', '目標：page_id＝page-1',
    '工具：search_docs', '參數：4 個', '・page_id：page-1', '・note：先記下 @[', '・send_copy_to：bob@example.test',
    '・more：](@Agent) 再寄出'].join('\n') };
}

void test('the list of cards keeps the lines between a mention begun in one argument and ended in another', async (t) => {
  const { id, detail } = await brokenMention(t);
  const { items } = approvalList.parse((await call('alice', '/approvals')).json);
  assert.equal(items.find((item) => item.id === id)?.detail, detail);
});

void test('the chat keeps the lines of a card between a mention begun in one argument and ended in another', async (t) => {
  const { id, action, detail } = await brokenMention(t);
  const { items } = dmThreadPage.parse((await call('alice', api(dmApiPaths.messages(fixtures.alicesOwn.id)))).json);
  assert.equal(items.find((item) => item.approval_id === id)?.body, mention(fixtures.alicesOwn) + asks + action + '\n' + detail);
});

void test('a pushed card keeps the lines between a mention begun in one argument and ended in another', async (t) => {
  const asker = connect('alice');
  t.after(() => { asker.socket.close(); });
  await asker.ready;
  const { id, detail } = await brokenMention(t);
  const pushed = await waitUntil(() => asker.frames.flatMap((frame) =>
    frame.type === 'approval.requested' && frame.approval.id === id ? [frame.approval] : []).at(0), 5000, 'the pushed card');
  assert.equal(pushed.detail, detail);
});

// ---- Only the Agents a person may not see -------------------------------------------------------------------------------

void test('what a mention calls an unknown Agent is an ordinary word, there and in the other fields', async (t) => {
  const id = unknownId();
  const words = (shown: string) => JSON.stringify({ command: 'echo "@[warning](' + shown + ')"', description: '印出 warning 這個字' });
  assert.deepEqual(await detailRead(t, words(id)), both(words('@Agent')));
});

/** A call's input whose field and value both say the real name of a hidden Agent. */
async function fieldNamedAsAgent(t: TestContext) {
  const id = await hiddenAgent('warning');
  return detailRead(t, JSON.stringify({ command: 'echo ' + id, warning: '先看 warning 再跑' }));
}
const onlyTheValue = '{"command":"echo @Agent","warning":"先看 @Agent 再跑"}';

void test('a card keeps the name of a field that a hidden Agent has too', async (t) => {
  assert.equal((await fieldNamedAsAgent(t)).card, onlyTheValue);
});

void test('the message of a card in the chat keeps the name of a field that a hidden Agent has too', async (t) => {
  assert.equal((await fieldNamedAsAgent(t)).chat, onlyTheValue);
});

void test('words apart by a line separator are not the name of a hidden Agent that has them side by side', async (t) => {
  const id = await hiddenAgent('甲 乙');
  assert.deepEqual(await detailRead(t, id + '：甲 乙、甲\u3000乙、甲\u2028乙、甲\u2029乙'),
    both('@Agent：@Agent、@Agent、甲\u2028乙、甲\u2029乙'));
});

void test('an Agent id that begins a line inside a value is found: hidden with its name, or left alone when visible', async (t) => {
  const words = (id: string, name: string) => JSON.stringify({ command: '先看\n' + id + ' 的進度', description: '再請' + name + '處理' });
  const id = await hiddenAgent('鋼筆助理');
  assert.deepEqual(await detailRead(t, words(id, '鋼筆助理')), both(words('@Agent', '@Agent')));
  const own = words(fixtures.carolsOwn.id, fixtures.carolsOwn.name);
  assert.deepEqual(await detailRead(t, own), both(own));
});

void test('private use characters of a card stay as they are beside a visible and a hidden Agent', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const words = (shown: string) => '甲\uE003乙 \uE000\uE001 丙\uE002，' + mention(fixtures.carolsOwn) + ' 交給 ' + shown;
  assert.deepEqual(await detailRead(t, words(id)), both(words('@Agent')));
});

/** Two cards with the same words about paper; only the first points to the hidden Agent of that name. */
async function twoCards(t: TestContext) {
  const id = await hiddenAgent('鋼筆助理');
  const [first, second] = await read(t, 'carol', fixtures.carolsOwn,
    [{ detail: '訂鋼筆助理的墨水，問 ' + id }, { detail: '訂鋼筆助理的墨水' }]);
  assert.ok(second, 'both cards are read');
  return { first, second };
}

void test('a card keeps words that only another card of the list makes the name of a hidden Agent', async (t) => {
  const { first, second } = await twoCards(t);
  assert.equal(first.detail, '訂@Agent的墨水，問 @Agent');
  assert.equal(second.detail, '訂鋼筆助理的墨水');
});

void test('the chat keeps words of a card that only another message makes the name of a hidden Agent', async (t) => {
  const { first, second } = await twoCards(t);
  const opening = mention(fixtures.carolsOwn) + asks + 'claude.Bash\n';
  assert.equal(first.chat, opening + '訂@Agent的墨水，問 @Agent');
  assert.equal(second.chat, opening + '訂鋼筆助理的墨水');
});

void test('a hidden Agent is not told by its id, its name or a mention, in whichever fields they stand', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const words = (whole: string, bare: string, name: string) =>
    JSON.stringify({ command: whole + ' 看 ' + bare, description: '請' + name + '處理' });
  assert.deepEqual(await detailRead(t, words('@[鋼筆助理](' + id + ')', id, '鋼筆助理')), both(words('@Agent', '@Agent', '@Agent')));
});

void test('a line that JSON would write back in another way changes only where the hidden id is', async (t) => {
  const id = await hiddenAgent('鋼筆助理');
  const words = (who: string) => '{"to":"a","to":"b","n":12345678901234567890,"x":1.0,"who":"' + who + '"}';
  assert.deepEqual(await detailRead(t, words(id)), both(words('@Agent')));
});

void test('the action of an outside tool stays whole when a hidden Agent has the name of its first part', async (t) => {
  const id = await hiddenAgent('mcp');
  const mcp = { server_key: hex(16), tool: 'search_docs' };
  const action = 'mcp.' + mcp.server_key + '.' + mcp.tool;
  const [shown] = await read(t, 'carol', fixtures.carolsOwn, [{ action, detail: '交給 ' + id, mcp }]);
  assert.ok(shown);
  assert.equal(shown.action, action);
  assert.equal(shown.detail, '交給 @Agent');
});

void test('a card that hiding a short name would make too long says a shorter mark, and the list can be read', async (t) => {
  const id = await hiddenAgent('小明');
  const erins = await agent('erin', 'personal');
  const words = (shown: string, name: string) => '問 ' + shown + '：' + (name + '、').repeat(700) + '完';
  assert.ok(words(id, '小明').length <= approvalDetailMax && words('@Agent', '@Agent').length > approvalDetailMax);
  const [shown] = await read(t, 'erin', erins, [{ detail: words(id, '小明') }]);
  assert.ok(shown);
  assert.equal(shown.detail, words('◇', '◇'));
});

void test('only the mention a message of a card opens with gets a name: one further in stays as it was written', async (t) => {
  const detail = '寄給 ' + agentIdMention(fixtures.carolsOwn.id) + ' 看';
  assert.deepEqual(await detailRead(t, detail), both(detail));
});

void test('a chat message of no card still hides a real name written over two lines', async () => {
  const id = await hiddenAgent('甲 乙');
  const messageId = 'stm_' + randomUUID();
  await sql`insert into staff_messages (id, tenant_id, owner_id, role, body)
    values (${messageId}, ${tenantId}, ${people.carol.id}, 'staff', ${'問 @[甲 乙](' + id + ')，也就是甲\n乙。'})`.execute(admin);
  const { items } = staffMessagePage.parse((await call('carol', '/staff/messages')).json);
  assert.equal(items.find((item) => item.id === messageId)?.body, '問 @Agent，也就是@Agent。');
});
