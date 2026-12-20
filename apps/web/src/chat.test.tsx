import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { extractMentions, mentionToken } from '@brain-ripple/contracts/chat';
import type { Channel, Dm, Member, UnreadEntry } from '@brain-ripple/contracts/chat';
import { listTime } from './agent-list.tsx';
import { ChannelPeople, inviteRoute } from './chat-views.tsx';

import {
  draftStore, imeComposing, insertMention, matchMembers, mentionQuery, menuMembers, MessageBody, sendDraft, unreadDividerIndex,
} from './mentions.tsx';
import { docToText, textToDoc } from './composer/rich-input.tsx';
import { parseRoute, routeHash } from './route.ts';
import { messageAddItems, Sidebar } from './sidebar.tsx';
import type { SidebarProps } from './sidebar.tsx';

const alice: Member = { id: 'usr_alice', name: 'Alice', image: null };
const bob: Member = { id: 'usr_bob', name: 'Bob', image: null };
const time = '2026-12-04T01:00:00.000Z';

test('mention menu inserts the contract token at the typed @query', () => {
  const text = '請 @bo 看一下';
  const found = mentionQuery(text, 5);
  expect(found).toEqual({ start: 2, query: 'bo' });
  expect(matchMembers([alice, bob], 'bo')).toEqual([bob]);
  const result = insertMention(text, 2, 5, bob);
  expect(result.text).toBe('請 ' + mentionToken(bob) + '  看一下');
  expect(result.caret).toBe(2 + mentionToken(bob).length + 1);
  expect(extractMentions(result.text)).toEqual(['usr_bob']);
  expect(mentionQuery('mail@bob', 8)).toBeNull();
  expect(mentionQuery('@a b', 4)).toBeNull();
});

test('the mention menu opens for full-width ＠ and after CJK text, but not inside addresses', () => {
  expect(mentionQuery('＠產', 2)).toEqual({ start: 0, query: '產' });
  expect(mentionQuery('@產', 2)).toEqual({ start: 0, query: '產' });
  expect(mentionQuery('請@產', 3)).toEqual({ start: 1, query: '產' });
  expect(mentionQuery('請＠產', 3)).toEqual({ start: 1, query: '產' });
  for (const text of ['好，@產', '「＠產', '（@產', 'これは@產', '안녕@產', '嗨\u3000＠產']) {
    expect(mentionQuery(text, text.length)?.query, text).toBe('產');
  }
  expect(mentionQuery('mail@bob', 8)).toBeNull();
  expect(mentionQuery('a@b', 3)).toBeNull();
  expect(mentionQuery('ａ＠b', 3)).toBeNull();
  expect(mentionQuery('9＠b', 3)).toBeNull();
  expect(mentionQuery('＠＠b', 3)).toBeNull();
  expect(mentionQuery('＠產 品', 4)).toBeNull();

  // Inserting replaces the full-width ＠ too: the result is the same token the half-width menu gives.
  const full = mentionQuery('請＠bo 看', 4);
  const half = mentionQuery('請@bo 看', 4);
  if (!full || !half) throw new Error('menu should open');
  const fromFull = insertMention('請＠bo 看', full.start, 4, bob);
  expect(fromFull).toEqual(insertMention('請@bo 看', half.start, 4, bob));
  expect(fromFull.text).toBe('請' + mentionToken(bob) + '  看');
  expect(fromFull.text).not.toContain('＠');
  expect(extractMentions(fromFull.text)).toEqual(['usr_bob']);
});

test('the @ menu offers only a private channel\'s or DM\'s members; public channels offer everyone', () => {
  const carol: Member = { id: 'usr_carol', name: 'Carol', image: null };
  const everyone = [alice, bob, carol];
  expect(menuMembers(everyone, 'usr_alice')).toEqual([bob, carol]);
  expect(menuMembers(everyone, 'usr_alice', ['usr_alice', 'usr_bob'])).toEqual([bob]);
  expect(menuMembers(everyone, 'usr_alice', [])).toEqual([]);
});

test('each conversation keeps its own unsent draft, in memory only', () => {
  draftStore.clear();
  // Each conversation and each channel topic has its own key (the Tiptap input reads and writes it).
  draftStore.set('channel:chn_a', '還沒送出的 A');
  draftStore.set('channel:chn_a:需求', '需求主題的草稿');
  draftStore.set('dm:dm_b', '還沒送出的 B');
  expect(draftStore.get('channel:chn_a')).toBe('還沒送出的 A');
  expect(draftStore.get('channel:chn_a:需求')).toBe('需求主題的草稿');
  expect(draftStore.get('channel:chn_c')).toBe('');
  draftStore.set('channel:chn_a', '');
  expect(draftStore.get('channel:chn_a')).toBe('');
  expect(draftStore.get('dm:dm_b')).toBe('還沒送出的 B');
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { setItem, getItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() });
  draftStore.set('dm:dm_b', '再改一次');
  expect(setItem).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  draftStore.clear();
});

test('an automatic fallback moves only message text within that channel when the destination is empty', () => {
  draftStore.clear();
  draftStore.set('channel:chn_a:舊主題', '訊息草稿');
  draftStore.set('topic-draft:channel:chn_a:舊主題', '主題欄草稿');
  draftStore.set('channel:chn_b', '另一個頻道的草稿');

  draftStore.moveChannelMessage('chn_a', '舊主題');

  expect(draftStore.get('channel:chn_a')).toBe('訊息草稿');
  expect(draftStore.get('channel:chn_a:舊主題')).toBe('');
  expect(draftStore.get('topic-draft:channel:chn_a')).toBe('');
  expect(draftStore.get('topic-draft:channel:chn_a:舊主題')).toBe('主題欄草稿');
  expect(draftStore.get('channel:chn_b')).toBe('另一個頻道的草稿');
  draftStore.clear();
});

test('an automatic fallback keeps both message drafts when the destination already has one', () => {
  draftStore.clear();
  draftStore.set('channel:chn_a:舊主題', '舊主題的草稿');
  draftStore.set('channel:chn_a:新主題', '新主題原有的草稿');

  draftStore.moveChannelMessage('chn_a', '舊主題', '新主題');

  expect(draftStore.get('channel:chn_a:新主題')).toBe('新主題原有的草稿');
  expect(draftStore.get('channel:chn_a:舊主題')).toBe('舊主題的草稿');
  draftStore.clear();
});

test('a send clears the draft at once; a failure puts the text back unless something new was typed', async () => {
  draftStore.clear();
  const seen: string[] = [];
  const stop = draftStore.subscribe(() => { seen.push(draftStore.get('channel:chn_a')); });
  draftStore.set('channel:chn_a', '要送的字');
  let finish: (ok: boolean) => void = () => undefined;
  const sending = sendDraft('channel:chn_a', '要送的字', () => new Promise<boolean>(resolve => { finish = resolve; }));
  // A composer that remounts while the send is pending (topic rename, switching back) reads an empty draft.
  expect(draftStore.get('channel:chn_a')).toBe('');
  finish(true);
  expect(await sending).toBe(true);
  expect(draftStore.get('channel:chn_a')).toBe('');
  expect(seen).toEqual(['要送的字', '']);

  draftStore.set('channel:chn_a', '會失敗');
  expect(await sendDraft('channel:chn_a', '會失敗', () => Promise.resolve(false))).toBe(false);
  expect(draftStore.get('channel:chn_a')).toBe('會失敗');

  draftStore.set('agent:agt_x', '丟出例外');
  await expect(sendDraft('agent:agt_x', '丟出例外', () => Promise.reject(new Error('network')))).rejects.toThrow('network');
  expect(draftStore.get('agent:agt_x')).toBe('丟出例外');

  const failing = sendDraft('channel:chn_a', '會失敗', () => { draftStore.set('channel:chn_a', '新打的字'); return Promise.resolve(false); });
  expect(await failing).toBe(false);
  expect(draftStore.get('channel:chn_a')).toBe('會失敗\n新打的字');

  // Item 8: a sign-out or 401 during the send clears the drafts, and the failed text does not come back.
  draftStore.set('dm:dm_x', '登出前的字');
  expect(await sendDraft('dm:dm_x', '登出前的字', () => { draftStore.clear(); return Promise.resolve(false); })).toBe(false);
  expect(draftStore.get('dm:dm_x')).toBe('');
  stop();
  draftStore.clear();
});

test('drafts are cleared on sign-out, 401, or another user', () => {
  draftStore.claim('usr_alice');
  draftStore.set('dm:dm_ab', 'Alice 的草稿');
  draftStore.claim('usr_alice');
  expect(draftStore.get('dm:dm_ab')).toBe('Alice 的草稿');
  draftStore.claim('usr_bob');
  expect(draftStore.get('dm:dm_ab')).toBe('');
  draftStore.set('staff', 'Bob 的草稿');
  draftStore.clear();
  expect(draftStore.get('staff')).toBe('');
  draftStore.set('staff', '登出後又登入');
  draftStore.claim('usr_bob');
  expect(draftStore.get('staff')).toBe('');
});

test('the rich input keeps message text and mention tokens unchanged both ways', () => {
  const text = '請 ' + mentionToken(bob) + ' 看一下\n第二行 @[產品經理](agt_pm) 也看';
  const doc = textToDoc(text);
  expect(doc.content?.[0]?.content?.[1]).toEqual({ type: 'mention', attrs: { id: 'usr_bob', label: 'Bob' } });
  expect(docToText(doc)).toBe(text);
  expect(docToText(textToDoc(''))).toBe('');
  expect(docToText(textToDoc('mail@bob 不是提及'))).toBe('mail@bob 不是提及');
});

test('Enter while an IME is composing is not a send', () => {
  expect(imeComposing({ nativeEvent: { isComposing: true }, keyCode: 13 })).toBe(true);
  expect(imeComposing({ nativeEvent: { isComposing: false }, keyCode: 229 })).toBe(true);
  expect(imeComposing({ nativeEvent: { isComposing: false }, keyCode: 13 })).toBe(false);
});

test('mentions render highlighted, and mentions of me stand out', () => {
  const html = renderToStaticMarkup(<MessageBody body={`嗨 ${mentionToken(alice)} 與 ${mentionToken(bob)}`} me="usr_bob" />);
  expect(html).toContain('<span class="mention" data-user="usr_alice">@Alice</span>');
  expect(html).toContain('<span class="mention me" data-user="usr_bob">@Bob</span>');
  expect(html).not.toContain('](usr_');
});

test('unread divider sits after the read position, or falls back to the unread count', () => {
  const lines = ['msg_1', 'msg_2', 'msg_3', 'msg_4'].map((id, index) => ({ id, author_id: index === 2 ? 'usr_me' : 'usr_bob' }));
  expect(unreadDividerIndex(lines, 'msg_1', 3, 'usr_me')).toBe(1);
  expect(unreadDividerIndex(lines, 'msg_2', 1, 'usr_me')).toBe(3);
  expect(unreadDividerIndex(lines, 'msg_4', 0, 'usr_me')).toBe(-1);
  expect(unreadDividerIndex(lines, 'msg_0', 2, 'usr_me')).toBe(1);
  expect(unreadDividerIndex(lines, null, 0, 'usr_me')).toBe(-1);
});

const channel: Channel = {
  id: 'chn_product', tenant_id: 'tnt_bell', name: '產品', description: '', visibility: 'public', unit: null, data_level: 'internal', archived: false,
  created_by: 'usr_alice', created_at: time, updated_at: time, my_role: 'member', member_count: 3,
};
const dm: Dm = { id: 'dm_ab', tenant_id: 'tnt_bell', member_ids: ['usr_alice', 'usr_bob'], created_at: time, last_message_at: null };
const entry = (id: string, unread: number, mentions: number): UnreadEntry => ({
  scope: id.startsWith('dm_') ? 'dm' : 'channel', conversation_id: id, unread_count: unread, mention_count: mentions,
  last_read_message_id: null,
});

function sidebar(overrides: Partial<SidebarProps> = {}) {
  return renderToStaticMarkup(<Sidebar route={{ view: 'home' }} me="usr_alice" channels={[channel]} dms={[dm]}
    members={new Map([[bob.id, bob]])} unread={new Map([['chn_product', entry('chn_product', 2, 1)], ['dm_ab', entry('dm_ab', 1, 0)]])}
    companyAgents={[]} onNavigate={vi.fn()} {...overrides} />);
}

test('the 訊息 column is one list: channels above, DMs below, no Agents; unread and mentions are counted', () => {
  const html = sidebar({ section: 'chat', companyAgents: [{ id: 'agt_1', name: '法務助理' }], staffAttention: 2 });
  const order = [...html.matchAll(/data-section="([a-z-]+)"/g)].map(match => match[1]);
  expect(order).toEqual(['channels', 'dms']);
  expect(html.indexOf('>頻道<')).toBeLessThan(html.indexOf('>產品<'));
  expect(html.indexOf('>產品<')).toBeLessThan(html.indexOf('>私訊<'));
  expect(html.indexOf('>私訊<')).toBeLessThan(html.indexOf('>Bob<'));
  for (const elsewhere of ['法務助理', '我的幕僚', '張待核准']) expect(html).not.toContain(elsewhere);
  expect(html).not.toMatch(/鎖|lock/i);
  expect(html).toContain('# 產品');
  expect(html).toContain('aria-label="1 則提及你"');
  expect(html).toContain('aria-label="2 則未讀"');
  expect(html).toContain('>Bob<');
  expect(html).toContain('aria-label="新增頻道或私訊"');
});

test('a row of 訊息 has a picture, the name and what is unread; only a direct message has a time', () => {
  const html = sidebar({ section: 'chat', dms: [{ ...dm, last_message_at: time }] });
  expect(html).toContain('<button type="button" class="nav-item message-row" title="# 產品">'
    + '<span class="message-picture channel" aria-hidden="true">#</span>'
    + '<span class="label"><span class="sr-only"># </span><span>產品</span></span>'
    + '<span class="badge mention-badge" aria-label="1 則提及你">@</span><span class="badge" aria-label="2 則未讀">2</span></button>');
  expect(html).toContain('<button type="button" class="nav-item message-row" title="Bob">'
    + '<span class="message-picture" aria-hidden="true">B</span><span class="label"><span>Bob</span></span>'
    + '<span class="badge" aria-label="1 則未讀">1</span>'
    + '<time class="message-time" dateTime="' + time + '">' + listTime(time) + '</time></button>');
  // One nobody has written in yet has no time.
  expect(sidebar({ section: 'chat' })).not.toContain('<time');
  expect(sidebar({ section: 'chat', unread: new Map() })).not.toContain('則未讀');
});

test('the one ＋ of 訊息 beside the search box: a new channel only for who may create one, a new DM for everyone', async () => {
  const html = sidebar({ section: 'chat' });
  expect(html).toMatch(/<div class="search-row"><form role="search"[\s\S]*?aria-label="新增頻道或私訊"[^>]*>＋<\/button><\/div><\/div>/);
  // The groups have no ＋ of their own, and nothing of the menu is shown before it is opened.
  expect(html.match(/>＋</g)?.length).toBe(1);
  for (const gone of ['建立頻道', '新私訊', '瀏覽公開頻道']) expect(html).not.toContain('>' + gone + '<');
  expect(messageAddItems(true, true)).toEqual([
    { to: { view: 'new-channel' }, label: '建立頻道' }, { to: { view: 'new-dm' }, label: '新私訊' }, { to: { view: 'browse' }, label: '瀏覽公開頻道' },
  ]);
  expect(messageAddItems(false, false)).toEqual([{ to: { view: 'new-dm' }, label: '新私訊' }]);
  // The column passes who may create and browse.
  const { readFileSync } = await import('node:fs');
  expect(readFileSync(new URL('./sidebar.tsx', import.meta.url), 'utf8')).toContain('items={messageAddItems(canCreateChannel, canBrowsePublic)}');
});

test('beside a channel title: how many people, and 邀同事 only for who may invite', () => {
  expect(renderToStaticMarkup(<ChannelPeople chat={{ refresh: vi.fn() }} count={5} />)).toBe('<span class="channel-people">5 人</span>');
  expect(inviteRoute({ archived: false }, true, false)).toEqual({ view: 'invites' });
  expect(inviteRoute({ archived: false }, true, true)).toEqual({ view: 'people' });
  expect(inviteRoute({ archived: false }, false, true)).toBeUndefined();
  expect(inviteRoute({ archived: true }, true, true)).toBeUndefined();
});

test('a group DM row says how many people first, then everyone but me', () => {
  const carol: Member = { id: 'usr_carol', name: 'Carol', image: null };
  const group: Dm = { ...dm, id: 'dm_abc', kind: 'group', member_ids: ['usr_alice', 'usr_bob', 'usr_carol'] };
  const html = sidebar({ section: 'chat', dms: [dm, group], members: new Map([[bob.id, bob], [carol.id, carol]]) });
  expect(html).toContain('（3 人）Bob、Carol');
  // The one-to-one row stays a plain name.
  expect(html).toContain('>Bob<');
});

test('the Agent column: the pinned 幕僚, then 未分組 with every Agent (no groups yet); no skills library', () => {
  const html = sidebar({ section: 'agents' });
  expect([...html.matchAll(/data-section="([a-z-]+)"/g)].map(match => match[1])).toEqual(['pinned', 'ungrouped']);
  expect(html).not.toContain('我的技能庫');
  expect(html).toContain('我的幕僚');
  expect(html.match(/aria-label="建立或新增分組"/g)).toHaveLength(1);
  const withAgents = sidebar({ section: 'agents', companyAgents: [
    { id: 'agt_1', name: '法務 Agent', position: 'inner' }, { id: 'agt_2', name: '客服 Agent' },
  ] });
  expect(withAgents).not.toContain('職位：');
  expect(withAgents.indexOf('法務 Agent')).toBeLessThan(withAgents.indexOf('客服 Agent'));
});

test('the column follows the route unless a category was picked', () => {
  expect(sidebar()).toBe('');
  expect(sidebar({ route: { view: 'kb' } })).toContain('data-shown="files"');
  expect(sidebar({ route: { view: 'decisions' } })).toContain('>決策紀錄<');
  expect(sidebar({ route: { view: 'staff' } })).toContain('data-shown="agents"');
  expect(sidebar({ route: { view: 'agent-dm', id: 'agt_1' } })).toContain('data-shown="agents"');
  expect(sidebar({ route: { view: 'org-units' } })).toContain('data-shown="settings"');
  expect(sidebar({ route: { view: 'search', query: '' } })).toContain('data-shown="chat"');
});

test('routes round-trip through the URL hash', () => {
  for (const route of [{ view: 'home' }, { view: 'channel', id: 'chn_x', topic: 'S2 驗收' }, { view: 'dm', id: 'dm_y' }] as const) {
    expect(parseRoute(routeHash(route))).toEqual(route);
  }
  expect(parseRoute('#/nonsense')).toEqual({ view: 'home' });
});
