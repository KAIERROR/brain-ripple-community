import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { messageRecord } from '@brain-ripple/contracts/chat';

import {
  AgentAskStatus, AgentMessageMeta, AgentMessageText, AgentReplyTo, agentFields, agentRoleLabel, askHeldText, askStatusText,
  autoSpeakOn, isAgentMessage, lockedLabels, lockedSentence,
} from './agent-messages.tsx';
import type { AgentChannelMessage, AgentMessageFields } from './agent-messages.tsx';
import { createMockChat } from './mock-chat.ts';

const now = Date.parse('2026-12-11T08:00:00Z');
const at = (minutes: number) => new Date(now + minutes * 60000).toISOString();
const base: AgentMessageFields = {
  agent_id: 'agt_fake', agent_owner_id: 'usr_fake_an', agent_kind: 'personal', agent_name: '小研',
  expects_reply: true, depth: 1,
};
const meta = (fields: Partial<AgentMessageFields>) => renderToStaticMarkup(
  <AgentMessageMeta fields={{ ...base, ...fields }} ownerName="小安" agentName={fields.agent_name ?? '小研'} />);
const status = (fields: Partial<AgentMessageFields>) => renderToStaticMarkup(<AgentAskStatus fields={{ ...base, ...fields }} now={now} />);
const replyTo = (fields: Partial<AgentMessageFields>, author: string | undefined, onReplyTo?: (id: string) => void) =>
  renderToStaticMarkup(<AgentReplyTo fields={{ ...base, ...fields }} author={author} onReplyTo={onReplyTo} />);

test('labels say whose Agent spoke: 公司 Agent, 小安的個人 Agent, 小安的幕僚', () => {
  expect(agentRoleLabel('team', '小安')).toBe('公司 Agent');
  expect(agentRoleLabel('personal', '小安')).toBe('小安 的個人 Agent');
  expect(agentRoleLabel('staff', '小安')).toBe('小安 的幕僚');
  // A server that does not send the kind: the owner still shows, never a made-up kind.
  expect(agentRoleLabel(undefined, '小安')).toBe('小安 的 Agent');
  const shown = meta({});
  expect(shown).toContain('小研');
  expect(shown).toContain('小安 的個人 Agent');
});

test('a group ask reads 「等 N 個 Agent 回覆中」 while it waits and 「5 個裡 3 個回覆」 once it timed out', () => {
  expect(askStatusText({ expected: 3, replied: 0, deadline_at: at(10) }, now)).toBe('等 3 個 Agent 回覆中');
  expect(askStatusText({ expected: 3, replied: 2, deadline_at: at(10) }, now)).toBe('等 1 個 Agent 回覆中');
  expect(askStatusText({ expected: 3, replied: 2 }, now)).toBe('等 1 個 Agent 回覆中');
  expect(askStatusText({ expected: 5, replied: 3, deadline_at: at(-1) }, now)).toBe('5 個裡 3 個回覆');
  expect(askStatusText({ expected: 5, replied: 3, deadline_at: at(0) }, now)).toBe('5 個裡 3 個回覆');
  expect(askStatusText({ expected: 3, replied: 3, deadline_at: at(-1) }, now)).toBe('3 個都回覆了');
  // A reply held for its owner's card is not waited for and is named apart from the replies.
  expect(askStatusText({ expected: 3, replied: 1, held: 1, deadline_at: at(10) }, now)).toBe('等 1 個 Agent 回覆中');
  expect(askStatusText({ expected: 3, replied: 2, held: 1, deadline_at: at(10) }, now)).toBe('3 個裡 2 個回覆');
  expect(askStatusText({ expected: 5, replied: 3, held: 1, deadline_at: at(-1) }, now)).toBe('5 個裡 3 個回覆');
  expect(askStatusText({ expected: 3, replied: 2, held: 0, deadline_at: at(10) }, now)).toBe('等 1 個 Agent 回覆中');
  expect(askHeldText({ expected: 3, held: 1 })).toBe('1 個待負責人確認');
  expect(askHeldText({ expected: 3, held: 0 })).toBeNull();
  expect(askHeldText({ expected: 3 })).toBeNull();
  // One Agent asked, or a plain message: no status at all.
  expect(askStatusText({ expected: 1, replied: 0 }, now)).toBeNull();
  expect(askStatusText(undefined, now)).toBeNull();
  expect(status({})).toBe('');
});

test('a group ask closed before its deadline waits for nobody: 「3 個裡 1 個回覆」', () => {
  expect(askStatusText({ expected: 3, replied: 1, closed: true, deadline_at: at(10) }, now)).toBe('3 個裡 1 個回覆');
  expect(askStatusText({ expected: 3, replied: 0, closed: true, deadline_at: at(10) }, now)).toBe('3 個裡 0 個回覆');
  expect(askStatusText({ expected: 3, replied: 3, closed: true, deadline_at: at(10) }, now)).toBe('3 個都回覆了');
  expect(askStatusText({ expected: 3, replied: 1, closed: false, deadline_at: at(10) }, now)).toBe('等 2 個 Agent 回覆中');
  expect(status({ ask_summary: { expected: 3, replied: 1, closed: true, deadline_at: at(10) } })).toContain('○ 3 個裡 1 個回覆');
});

test('how a group ask stands is a small line under the text, not a tag beside the name', () => {
  expect(status({ ask_summary: { expected: 5, replied: 3, deadline_at: at(-5) } })).toBe('<p class="agent-ask" role="status">○ 5 個裡 3 個回覆</p>');
  const held = status({ ask_summary: { expected: 3, replied: 1, held: 1, deadline_at: at(10) } });
  expect(held).toContain('○ 等 1 個 Agent 回覆中');
  expect(held).toContain('<span class="agent-held"> · 1 個待負責人確認</span>');
  expect(meta({ ask_summary: { expected: 5, replied: 3, deadline_at: at(-5) } })).not.toContain('回覆');
});

test('a locked reply shows the fixed sentence and one 🔒 tag in words, never its own text', () => {
  expect(lockedSentence('money')).toBe('這題涉及金額，我不能自動回。已請負責人確認');
  expect(Object.values(lockedLabels)).toEqual(['帳號', '金額', '權限', '承諾', '人事法務', '待確認']);
  const shown = meta({ locked: 'money' });
  expect(shown).toContain('<span class="agent-tag locked">🔒 鎖住：金額</span>');
  expect(shown).not.toContain('不自動回');
  expect(meta({})).not.toContain('鎖住');
  const body = (fields: Partial<AgentMessageFields>) => renderToStaticMarkup(
    <AgentMessageText fields={{ ...base, ...fields }} body="原文：報價 NT$1（假）" me="usr_fake_me" />);
  expect(body({ locked: 'money' })).toContain(lockedSentence('money'));
  expect(body({ locked: 'money' })).not.toContain('NT$1');
  expect(body({})).toContain('NT$1');
});

test('a reply links back to the message it answers by its author, or 「較早的訊息」; a question has no link', () => {
  expect(replyTo({ reply_to: 'msg_ask' }, '小研', () => undefined)).toContain('↩ 回覆 <span class="reply-to-whom">小研 的訊息</span>');
  expect(replyTo({ reply_to: 'msg_ask' }, undefined, () => undefined)).toContain('↩ 回覆 <span class="reply-to-whom">較早的訊息</span>');
  expect(replyTo({ reply_to: undefined }, '小研', () => undefined)).toBe('');
  // A question carries no reply_to (absent, not null).
  expect(replyTo({}, '小研', () => undefined)).toBe('');
  expect(meta({ reply_to: 'msg_ask' })).not.toContain('回覆');
});

test('the channel top says Agents may speak only when the channel turned it on', () => {
  expect(autoSpeakOn({ agent_auto_speak: true })).toBe(true);
  expect(autoSpeakOn({ agent_auto_speak: false })).toBe(false);
  expect(autoSpeakOn({})).toBe(false);
  expect(autoSpeakOn(undefined)).toBe(false);
});

test('a line keeps only the stamped fields of an agent_message row', () => {
  const row = {
    id: 'msg_1', channel_id: 'chn_1', topic: 't', body: 'b', author_id: 'usr_fake_an', mentions: [], refs: [], files: [], created_at: at(0),
    edited_at: null, via_agent_id: null, deleted_at: null, deleted_by: null, kind: 'agent_message', ...base,
    extra_from_server: 'not shown',
  } as AgentChannelMessage;
  expect(isAgentMessage(row)).toBe(true);
  expect(Object.keys(agentFields(row)).sort()).toEqual(
    ['agent_id', 'agent_kind', 'agent_name', 'agent_owner_id', 'ask_summary', 'depth', 'expects_reply', 'locked', 'reply_to']);
  expect(JSON.stringify(agentFields(row))).not.toContain('not shown');
});

test('a row the real API sends shows as an Agent line with its tags', () => {
  // The same parse chat-api.ts messages() runs on GET /api/channels/:id/messages.
  const row = messageRecord.parse({
    id: 'msg_2', channel_id: 'chn_1', topic: 't', body: '原本的草稿不該出現', author_id: 'usr_fake_an', mentions: [],
    created_at: at(0), edited_at: null, kind: 'agent_message', agent_id: 'agt_fake', agent_owner_id: 'usr_fake_an',
    agent_kind: 'staff', agent_name: '小研', reply_to: 'msg_1', depth: 2, locked: 'money',
    ask_summary: { expected: 3, replied: 1, deadline_at: at(10) },
  });
  expect(isAgentMessage(row)).toBe(true);
  if (!isAgentMessage(row)) return;
  const fields = agentFields(row);
  const shown = renderToStaticMarkup(<>
    <AgentMessageMeta fields={fields} ownerName="小安" agentName={row.agent_name ?? ''} />
    <AgentReplyTo fields={fields} author={undefined} onReplyTo={() => undefined} />
    <AgentMessageText fields={fields} body={row.body} me="usr_fake_me" />
    <AgentAskStatus fields={fields} now={now} />
  </>);
  for (const text of ['小研', '小安 的幕僚', '🔒 鎖住：金額', '○ 等 2 個 Agent 回覆中', '↩ 回覆 ', '較早的訊息', lockedSentence('money')]) {
    expect(shown).toContain(text);
  }
  expect(shown).not.toContain('原本的草稿');
  // A person's message and an agent_message row missing a stamp stay plain lines.
  const plain = messageRecord.parse({ ...row, kind: 'user', agent_id: undefined, agent_owner_id: undefined });
  expect(isAgentMessage(plain)).toBe(false);
  expect(isAgentMessage(messageRecord.parse({ ...row, agent_owner_id: undefined }))).toBe(false);
});

test('mock: 產品 allows Agents to speak and has a waiting ask, a timed-out ask, three reply kinds and a locked reply', async () => {
  const api = createMockChat({ id: 'usr_fake_me', name: '測試人 A' });
  const product = (await api.channels()).find(channel => channel.name === '產品');
  expect(autoSpeakOn(product)).toBe(true);
  expect(autoSpeakOn((await api.channels()).find(channel => channel.name === '工程'))).toBe(false);
  if (!product) throw new Error('mock has 產品');
  const rows = (await api.messages(product.id, { topic: 'Agent 互傳' })).items.filter(isAgentMessage);
  expect(rows.map(row => row.agent_kind)).toEqual(['personal', 'staff', 'personal', 'personal', 'team']);
  const [ask, , locked] = rows;
  expect(askStatusText(ask?.ask_summary, Date.now())).toBe('等 1 個 Agent 回覆中');
  expect(askHeldText(ask?.ask_summary)).toBe('1 個待負責人確認');
  expect(askStatusText(rows[3]?.ask_summary, Date.now())).toBe('5 個裡 3 個回覆');
  expect(locked?.locked).toBe('money');
  expect(rows.filter(row => row.reply_to === ask?.id)).toHaveLength(3);
  expect(rows.some(row => /NT\$|\$\d|元/.test(row.body))).toBe(false);
  expect((await api.topics(product.id)).map(topic => topic.topic)).toContain('Agent 互傳');
});

test('in the conversation a locked row from the API is an Agent line: whose Agent, the lock tag, the fixed sentence, never its text', async () => {
  const { AgentLine, fromChannel, isAgentLine } = await import('./conversation.tsx');
  const row = messageRecord.parse({
    id: 'msg_9', channel_id: 'chn_1', topic: 't', body: '原文：報價 NT$1（假）', author_id: 'usr_fake_an', mentions: [],
    created_at: at(0), edited_at: null, kind: 'agent_message', agent_id: 'agt_fake', agent_owner_id: 'usr_fake_an',
    agent_kind: 'personal', agent_name: '小研', reply_to: 'msg_1', depth: 2, locked: 'money',
  });
  const line = fromChannel(row);
  expect(isAgentLine(line)).toBe(true);
  if (!isAgentLine(line)) return;
  const shown = renderToStaticMarkup(<AgentLine line={line} focused={false} ownerName="小安" agentName="小研" me="usr_fake_me"
    onReplyTo={() => undefined} />);
  expect(shown).toContain('class="message agent-message locked"');
  for (const text of ['小研', '小安 的個人 Agent', '鎖住：金額', lockedSentence('money')]) expect(shown).toContain(text);
  expect(shown).not.toContain('NT$1');
  // A person's line stays a person's line.
  expect(isAgentLine(fromChannel(messageRecord.parse({ ...row, kind: 'user', agent_id: undefined, agent_owner_id: undefined })))).toBe(false);
  // The conversation list sends Agent lines to AgentLine (no DOM in these tests, so the source is checked).
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./conversation.tsx', import.meta.url), 'utf8');
  expect(source).toMatch(/isAgentLine\(line\) \? \(\s*<AgentLine key=\{line\.id\} line=\{line\}/);
});

test('while ticking messages to promote an Agent line has its checkbox and ticks by row, like a person’s line', async () => {
  const { AgentLine, fromChannel, isAgentLine } = await import('./conversation.tsx');
  const line = fromChannel(messageRecord.parse({
    id: 'msg_9', channel_id: 'chn_1', topic: 't', body: '假資料', author_id: 'usr_fake_an', mentions: [], created_at: at(0),
    edited_at: null, kind: 'agent_message', agent_id: 'agt_fake', agent_owner_id: 'usr_fake_an', agent_kind: 'personal', agent_name: '小研',
  }));
  if (!isAgentLine(line)) throw new Error('not an Agent line');
  const shown = renderToStaticMarkup(<AgentLine line={line} focused={false} ownerName="小安" agentName="小研" me="usr_fake_me"
    onReplyTo={() => undefined} pick={{ className: ' picking picked', row: {}, box: <input type="checkbox" readOnly checked /> }} />);
  expect(shown).toContain('class="message agent-message picking picked"');
  expect(shown).toContain('type="checkbox"');
  // The conversation passes the same three parts it gives a person's line, and names the Agent, not its owner.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./conversation.tsx', import.meta.url), 'utf8');
  expect(source).toContain('pick={{ className: pickClass(line), row: pickRow(line), box: pickBox(line) }}');
  expect(source).toContain("aria-label={'選取：' + speaker(line) + ' 的訊息'}");
});

test('in the conversation an Agent line reads top to bottom: who spoke, the message it answers, its text, how the ask stands', async () => {
  const { AgentLine, fromChannel, isAgentLine } = await import('./conversation.tsx');
  const line = fromChannel(messageRecord.parse({
    id: 'msg_10', channel_id: 'chn_1', topic: 't', body: '第 1 到 3 項都過了（假）', author_id: 'usr_fake_an', mentions: [],
    created_at: at(0), edited_at: null, kind: 'agent_message', agent_id: 'agt_fake', agent_owner_id: 'usr_fake_an',
    agent_kind: 'team', agent_name: '測試助理', reply_to: 'msg_1', depth: 2,
    ask_summary: { expected: 5, replied: 3, deadline_at: at(-1) },
  }));
  if (!isAgentLine(line)) throw new Error('not an Agent line');
  const shown = renderToStaticMarkup(<AgentLine line={line} focused={false} ownerName="小安" agentName="測試助理" me="usr_fake_me"
    repliedAuthor="小研" onReplyTo={() => undefined} />);
  const order = ['測試助理', '↩ 回覆 <span class="reply-to-whom">小研 的訊息</span>', '第 1 到 3 項都過了（假）', '○ 5 個裡 3 個回覆']
    .map(text => shown.indexOf(text));
  expect(order.every(index => index >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  // The top row ends with the time: neither the link nor the count sits in it.
  const top = shown.slice(shown.indexOf('<div class="meta">'), shown.indexOf('</div>'));
  expect(top).not.toContain('回覆');
  // The conversation names the author of the message answered from the lines it has loaded.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./conversation.tsx', import.meta.url), 'utf8');
  expect(source).toContain('repliedAuthor={authorOf(line.agent.reply_to)}');
});
