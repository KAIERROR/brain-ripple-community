import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { AutoSpeakNote, AutoSpeakWords, autoSpeakOf, ChannelMoreMenu, otherTopicsUnread, startedTopic, startTopic, TopicMenu } from './conversation-header.tsx';
import { Composer, Conversation, tooManyTabsText, topicDraftKey } from './conversation.tsx';
import { draftStore } from './mentions.tsx';
import { createMockChat } from './mock-chat.ts';
import type { ChatState } from './use-chat.ts';

const topics = [
  { topic: '甲', message_count: 4, unread_count: 2, last_message_at: '2026-12-01T00:00:00Z' },
  { topic: '乙', message_count: 3, unread_count: 1, last_message_at: '2026-12-02T00:00:00Z' },
  { topic: '丙', message_count: 1, unread_count: 0, last_message_at: '2026-12-03T00:00:00Z' },
];

afterEach(() => { draftStore.clear(); });

test("a channel's 「Agent 自動發言」 not read yet, or not readable, is never said to be off", () => {
  expect(autoSpeakOf({ agent_auto_speak: true }, false)).toBe('on');
  expect(autoSpeakOf({ agent_auto_speak: false }, false)).toBe('off');
  expect(autoSpeakOf(undefined, false)).toBe('loading');
  expect(autoSpeakOf(undefined, true)).toBe('unknown');
  expect(autoSpeakOf({}, false)).toBe('unknown');
  const label = (state: Parameters<typeof autoSpeakOf>[0], failed: boolean) =>
    renderToStaticMarkup(<ChannelMoreMenu autoSpeak={autoSpeakOf(state, failed)} items={[]} />);
  expect(label({ agent_auto_speak: true }, false)).toContain('aria-label="更多選項，Agent 自動發言（還沒開放）：開"');
  expect(label({ agent_auto_speak: false }, false)).toContain('aria-label="更多選項，Agent 自動發言：關"');
  expect(label(undefined, false)).toContain('aria-label="更多選項，Agent 自動發言：讀取中"');
  expect(label(undefined, true)).toContain('aria-label="更多選項，Agent 自動發言：讀不到"');
});

test('the title row says that 「Agent 自動發言」 is not open, only while it is on, shorter in a narrow window', () => {
  expect(renderToStaticMarkup(<AutoSpeakWords autoSpeak="on" />))
    .toBe('<span class="auto-speak" role="note"><span class="wide">Agent 自動發言（還沒開放）</span><span class="narrow">自動發言（還沒開放）</span></span>');
  for (const state of ['off', 'loading', 'unknown'] as const) expect(renderToStaticMarkup(<AutoSpeakWords autoSpeak={state} />)).toBe('');
});

test('the opened 「⋯」 says what 「Agent 自動發言」 being on or off means here', () => {
  const note = (state: Parameters<typeof AutoSpeakNote>[0]['autoSpeak']) => renderToStaticMarkup(<AutoSpeakNote autoSpeak={state} />);
  expect(note('on')).toContain('Agent 自動發言（還沒開放）：開<small>這個功能還沒開放，Agent 只在被 @ 時回覆。要關掉請到頻道設定。</small>');
  expect(note('off')).toContain('Agent 自動發言：關<small>Agent 只在被 @ 時回覆。</small>');
});

test("the topic menu's button names the topic shown and counts the unread of the other topics", () => {
  expect(otherTopicsUnread(topics, undefined)).toBe(0);
  expect(otherTopicsUnread(topics, '甲')).toBe(1);
  expect(otherTopicsUnread(topics, '丙')).toBe(3);
  const shown = (topic: string | undefined) => renderToStaticMarkup(<TopicMenu topics={topics} topic={topic} onTopic={vi.fn()} />);
  expect(shown(undefined)).toContain('<span class="label">主題：全部主題</span>');
  expect(shown(undefined)).not.toContain('其他主題');
  expect(shown('丙')).toContain('<span class="label">主題：丙</span>');
  expect(shown('丙')).toContain('aria-label="其他主題 3 則未讀"');
  expect(shown('丙')).toContain('title="丙"');
});

test('a topic started from 「＋ 新主題…」 is kept for its channel until another is picked', () => {
  startTopic('ch_a', '新的');
  startTopic('ch_b', '別的');
  expect(startedTopic('ch_a')).toBe('新的');
  startTopic('ch_a', undefined);
  expect(startedTopic('ch_a')).toBeUndefined();
  expect(startedTopic('ch_b')).toBe('別的');
  startTopic('ch_b', undefined);
});

test('a conversation says what its connection does: too many tabs is not a lost connection, and an open one says nothing', async () => {
  const me = { id: 'usr_me', name: '我' };
  const api = createMockChat(me);
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  const shown = (status: ChatState['status']) => {
    const chat: ChatState = {
      me: me.id, members: [], memberMap: new Map(), channels: [channel], dms: [], listed: true, unread: new Map(), status,
      resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined, refresh: vi.fn(),
      markRead: vi.fn(), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
    };
    return renderToStaticMarkup(<Conversation api={api} chat={chat} kind="channel" id={channel.id} title={channel.name} onTopic={vi.fn()} />);
  };
  const tooMany = shown('too_many');
  expect(tooMany).toContain(`<p class="connection" role="status">${tooManyTabsText}</p>`);
  expect(tooMany).not.toContain('正在重新連線');
  const offline = shown('offline');
  expect(offline).toContain('連線中斷，正在重新連線…');
  expect(offline).not.toContain(tooManyTabsText);
  expect(shown('open')).not.toContain('class="connection"');
});

const composer = (destination: Parameters<typeof Composer>[0]['destination']) => renderToStaticMarkup(
  <Composer kind="channel" draftKey="channel:ch_x" members={[]} defaultTopic="乙" destination={destination} onSend={vi.fn()} />);

test('in 全部主題 the line under the box says where the message goes, and a draft keeps the topic it started with', () => {
  const listed = { listed: ['甲', '乙'], archived: false };
  expect(composer(listed)).toContain('<p class="destination" title="乙">送到主題「<strong>乙</strong>」</p>');
  // In a topic the title says it already.
  expect(composer(undefined)).not.toContain('送到主題');
  draftStore.set('channel:ch_x', '草稿');
  draftStore.set(topicDraftKey('channel:ch_x'), '=甲');
  expect(composer(listed)).toContain('送到主題「<strong>甲</strong>」');
  expect(composer(listed)).toMatch(/<button class="primary send" type="submit">送出<\/button>/);
});

test('a kept topic that is gone or archived is not sent elsewhere: the line asks to pick again and 送出 is off', () => {
  draftStore.set('channel:ch_x', '草稿');
  draftStore.set(topicDraftKey('channel:ch_x'), '=甲');
  const gone = '<p class="destination gone" role="alert">這個主題已經不在了，請重新選</p>';
  const off = /<button class="primary send" type="submit" disabled="">送出<\/button>/;
  for (const destination of [{ listed: ['乙'], archived: false }, { listed: ['甲', '乙'], archived: true }]) {
    expect(composer(destination)).toContain(gone);
    expect(composer(destination)).toMatch(off);
  }
  // A topic started from 「＋ 新主題…」 is in no list yet: it is not taken as gone.
  draftStore.set(topicDraftKey('channel:ch_x'), '~新的');
  expect(composer({ listed: ['乙'], archived: false })).toContain('送到主題「<strong>新的</strong>」');
  // The list not read yet says nothing either way.
  draftStore.set(topicDraftKey('channel:ch_x'), '=甲');
  expect(composer({ listed: undefined, archived: false })).toContain('送到主題「<strong>甲</strong>」');
});
