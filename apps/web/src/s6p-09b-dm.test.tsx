import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import { type Dm, dmFileRefusalMessage, dmMessageRecord, dmPeerLeftMessage } from '@brain-ripple/contracts/chat';
import { promotionCreate } from '@brain-ripple/contracts/promotions';
import type { ServerEvent } from '@brain-ripple/contracts/realtime';

import type { Agent, AgentTask } from './agents-api.ts';
import { TaskCard } from './agents-views.tsx';
import { Composer, composerCandidates, Conversation, DmFiles } from './conversation.tsx';
import { deletedLabel, dmTooManyFiles, fileProblem, fileSize, httpDmChanges } from './dm-changes.ts';
import { draftStore } from './mentions.tsx';
import { dmGroupLeftMessage } from './dm-names.ts';
import { createMockChat } from './mock-chat.ts';
import { channelThreadText } from './personal-ai-notice.tsx';
import { levelChoices, promoteInput } from './promote-dialog.tsx';
import type { ChatState } from './use-chat.ts';

afterEach(() => { vi.unstubAllGlobals(); });
const me = { id: 'usr_me', name: '我' };

async function setup() {
  const api = createMockChat(me);
  const changes = api.dmChanges;
  if (!changes) throw new Error('mock has dmChanges');
  const [dm] = await api.dms();
  if (!dm) throw new Error('mock has a DM with Bob');
  const events: ServerEvent[] = [];
  api.connect({ onEvent: event => { events.push(event); }, onResync: vi.fn(), onStatus: vi.fn(), onUnauthorized: vi.fn() });
  return { api, changes, dm, events };
}

test('only the author edits or deletes; a deletion is a tombstone without text or files, sent live to both', async () => {
  const { api, changes, dm, events } = await setup();
  const items = (await api.dmMessages(dm.id, {})).items;
  const fromBob = items.find(item => item.body === '報價單放這裡（假資料），你看一下。');
  const mine = items.find(item => item.body === '收到，我下午回你。');
  if (!fromBob || !mine) throw new Error('two fake messages');

  await expect(changes.edit(fromBob.id, '改別人的')).rejects.toMatchObject({ status: 403 });
  await expect(changes.remove(fromBob.id)).rejects.toMatchObject({ status: 403 });

  const edited = await changes.edit(mine.id, '收到，我三點回你。');
  expect(edited).toMatchObject({ body: '收到，我三點回你。', deleted_at: null });
  expect(edited.edited_at).not.toBeNull();

  const upload = await changes.upload(dm.id, new File(['FAKE'], 'notes.txt', { type: 'text/plain' }));
  if (upload.status !== 'ready') throw new Error('a text file is accepted');
  const withFile = await changes.send(dm.id, '附上筆記', [upload.id]);
  expect(withFile.files.map(file => file.name)).toEqual(['notes.txt']);
  // A sent file cannot be sent again.
  await expect(changes.send(dm.id, '再送一次', [upload.id])).rejects.toThrow(dmFileRefusalMessage);

  const removed = await changes.remove(withFile.id);
  expect(dmMessageRecord.parse(removed)).toMatchObject({ body: '', files: [], deleted_by: 'author' });
  expect(deletedLabel(removed)).toBe('已刪除');
  expect(deletedLabel({ deleted_by: 'admin' })).toBe('已由管理員移除');
  // Deleting again returns the same tombstone; editing it is refused.
  expect(await changes.remove(withFile.id)).toEqual(removed);
  await expect(changes.edit(withFile.id, '復活')).rejects.toMatchObject({ status: 409 });

  expect(events.map(event => event.type === 'dm_message.edited' || event.type === 'dm_message.deleted'
    ? [event.type, event.message.id] : event.type)).toEqual([['dm_message.edited', mine.id], ['dm_message.deleted', withFile.id]]);
});

test('files: a message may be files only, never empty; refused types come back with the reason, not stored', async () => {
  const { changes, dm } = await setup();
  const svg = await changes.upload(dm.id, new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' }));
  expect(svg).toMatchObject({ status: 'rejected', rejection: 'type' });
  const empty = await changes.upload(dm.id, new File([], 'empty.txt', { type: 'text/plain' }));
  expect(empty).toMatchObject({ status: 'rejected', rejection: 'empty' });
  await expect(changes.upload('dm_other', new File(['x'], 'a.txt', { type: 'text/plain' }))).rejects.toMatchObject({ status: 404 });
  await expect(changes.send(dm.id, '  ', [])).rejects.toMatchObject({ status: 400 });
  const png = await changes.upload(dm.id, new File(['FAKE'], 'shot.png', { type: 'image/png' }));
  if (png.status !== 'ready') throw new Error('png accepted');
  expect((await changes.send(dm.id, '', [png.id])).body).toBe('');
  expect(fileProblem({ size: 0 })).toBe('檔案是空的。');
  expect(fileProblem({ size: 10 * 1024 * 1024 + 1 })).toBe('檔案超過單檔上限。');
  expect(fileProblem({ size: 10 * 1024 * 1024 })).toBeNull();
  expect(dmTooManyFiles).toBe('一則訊息最多附 5 個檔案。');
  expect([fileSize(900), fileSize(2048), fileSize(3 * 1024 * 1024)]).toEqual(['900 B', '2 KB', '3.0 MB']);
});

test('httpDmChanges uses the paths and bodies', async () => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const record = { id: 'dmm_1', dm_id: 'dm_1', body: '', author_id: 'usr_me', created_at: '2026-12-06T00:00:00Z', edited_at: null,
    deleted_at: '2026-12-06T00:01:00Z', deleted_by: 'author', files: [] };
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : init.body });
    return Promise.resolve(new Response(JSON.stringify(record), { status: 200 }));
  }));
  await httpDmChanges.remove('dmm_1');
  await httpDmChanges.edit('dmm_1', '新的');
  await httpDmChanges.send('dm_1', '', ['att_1']);
  expect(calls.map(call => [call.method, call.url, call.body])).toEqual([
    ['DELETE', '/api/dm-messages/dmm_1', undefined],
    ['PATCH', '/api/dm-messages/dmm_1', { body: '新的' }],
    ['POST', '/api/dms/dm_1/messages', { body: '', file_ids: ['att_1'], refs: [] }],
  ]);
  expect(httpDmChanges.fileUrl('dm_1', 'att_1')).toBe('/api/dms/dm_1/files/att_1');
});

test('a message\'s files: images preview, every file is a download link with its size', () => {
  const html = renderToStaticMarkup(<DmFiles url={file => '/files/' + file.id} files={[
    { id: 'att_1', name: '報價單.pdf', mime_type: 'application/pdf', size: 2048 },
    { id: 'att_2', name: '截圖.png', mime_type: 'image/png', size: 900 },
  ]} />);
  expect(html).toContain('<a href="/files/att_1" download="報價單.pdf">📎 報價單.pdf</a><small>2 KB</small>');
  expect(html).toContain('<img src="/files/att_2" alt="截圖.png" loading="lazy"/>');
  expect(html).toContain('截圖.png · 900 B');
});

test('a picture and a text file open when pressed, and each has its own link that says which file it downloads', () => {
  for (const file of [{ id: 'att_2', name: '截圖.png', mime_type: 'image/png', size: 900 }, { id: 'att_3', name: '筆記.txt', mime_type: 'text/plain', size: 27 }] as const) {
    const html = renderToStaticMarkup(<DmFiles url={one => '/files/' + one.id} files={[file]} />);
    const where = `href="/files/${file.id}" download="${file.name}"`;
    const id = new RegExp(`<a id="([^"]+)" ${where} aria-haspopup="dialog">`).exec(html)?.[1];
    expect(html).toContain(`<a class="file-download" ${where} aria-describedby="${id ?? 'nothing opens'}">下載</a>`);
  }
});

test('the DM composer offers files only when the API supports them; the real API does', async () => {
  const { changes, dm } = await setup();
  const props = { kind: 'dm' as const, draftKey: 'dm:test', members: [], defaultTopic: '一般', onSend: vi.fn() };
  expect(renderToStaticMarkup(<Composer {...props} />)).not.toContain('附加檔案');
  const html = renderToStaticMarkup(<Composer {...props} files={{ seenBy: 'other', upload: file => changes.upload(dm.id, file), discard: fileId => changes.discard(dm.id, fileId) }} />);
  expect(html).toContain('aria-label="附加檔案"');
  expect(html).toContain('accept=".txt,.md,.markdown,.pdf,.png,.jpg,.jpeg,.gif,.webp"');
  const { httpChatApi } = await import('./chat-api.ts');
  expect(httpChatApi.dmChanges).toBe(httpDmChanges);
});

test(' a DM never lists a 幕僚 in its @ menu, even my own', () => {
  const time = '2026-12-11T01:00:00.000Z';
  const agent = (id: string, name: string, kind: Agent['kind']): Agent => ({
    id, tenant_id: 'tnt_x', kind, name, avatar: null, title: null, owner_id: me.id, runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: name, skills: [], examples: [] },
    home_channel_id: null, status: 'idle', template_id: null, created_at: time, updated_at: time, my_use: 'approve',
  });
  const staff = { agent: agent('agt_staff_me', '我的幕僚', 'staff'), me: me.id };
  const bob = [{ id: 'usr_bob', name: 'Bob', image: null }];
  const ids = (kind: 'channel' | 'dm') => composerCandidates(kind, bob, [agent('agt_pm', '產品經理', 'team')], staff, '').map(item => item.id);
  expect(ids('dm')).toEqual(['usr_bob', 'agt_pm']);
  // The same people and Agents in a channel: there my 幕僚 is listed.
  expect(ids('channel')).toEqual(['usr_bob', 'agt_staff_me', 'agt_pm']);
});

test('a task whose context message was deleted afterwards says so on its card', () => {
  const task = {
    id: 'tsk_1', status: 'succeeded', agent_id: 'agt_pm', summary: '完成', error_message: null,
    executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
    handoff: { task: { title: '整理報價' }, action_level: 'A1', data_level: 'internal' },
  } as unknown as AgentTask;
  expect(renderToStaticMarkup(<TaskCard task={{ ...task, context_deleted: true }} agentName="PM" />)).toContain('引用的訊息之後被刪除');
  expect(renderToStaticMarkup(<TaskCard task={task} agentName="PM" />)).not.toContain('引用的訊息之後被刪除');
});

async function channelView(closed?: string, status: ChatState['status'] = 'open') {
  const api = createMockChat(me);
  const [channel] = await api.channels();
  if (!channel) throw new Error('mock has a channel');
  const send = vi.spyOn(api, 'sendMessage');
  const chat: ChatState = {
    me: me.id, members: [], memberMap: new Map(), channels: [channel], dms: [], listed: true, unread: new Map(), status,
    resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined, refresh: vi.fn(),
    markRead: vi.fn(), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  const html = renderToStaticMarkup(<Conversation api={api} chat={chat} kind="channel" id={channel.id} title={channel.name}
    onTopic={vi.fn()} closed={closed} headerExtra={<a href="#/org-unit/unit_demo">專案頁</a>} />);
  return { html, send };
}

test("(S5b1-F1) an archived unit's channel says 已封存 and why, with no message box and no send", async () => {
  const reason = '這個專案已封存，不能再發訊息。';
  const { html, send } = await channelView(reason);
  expect(html).toContain('<span class="archived-badge">已封存</span>');
  expect(html).toContain(`<p class="notice composer-closed" role="note">${reason}</p>`);
  expect(html).toContain('專案頁');
  expect(html).not.toContain('aria-label="發送訊息"');
  expect(html).not.toContain('>送出</button>');
  expect(send).not.toHaveBeenCalled();
});

test('(S5b1-F1) without closed the channel is as before: no 已封存, and the message box is there', async () => {
  const { html, send } = await channelView();
  expect(html).not.toContain('archived-badge');
  expect(html).not.toContain('composer-closed');
  expect(html).toContain('aria-label="發送訊息"');
  expect(html).toContain('>送出</button>');
  expect(send).not.toHaveBeenCalled();
});

test('while too many tabs are open the conversation and its message box stay on the page', async () => {
  const { html } = await channelView(undefined, 'too_many');
  expect(html).toContain('同時開著的分頁太多');
  expect(html).toContain('aria-label="發送訊息"');
  expect(html).toContain('>送出</button>');
});

test(' the channel composer passes my own 幕僚 to the notice; the same text in a DM shows none', () => {
  const time = '2026-12-11T01:00:00.000Z';
  const agent = (id: string, name: string, kind: Agent['kind']): Agent => ({
    id, tenant_id: 'tnt_x', kind, name, avatar: null, title: null, owner_id: me.id, runtime: 'bridge', model: { engine: 'claude', model: '' },
    scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: name, skills: [], examples: [] },
    home_channel_id: null, status: 'idle', template_id: null, created_at: time, updated_at: time, my_use: 'approve',
  });
  const staff = agent('agt_staff_me', '我的幕僚', 'staff');
  const composer = (kind: 'channel' | 'dm') => {
    const draftKey = 'test:s6p-196:' + kind;
    draftStore.set(draftKey, '@[我的幕僚](agt_staff_me) 幫我整理這串');
    const html = renderToStaticMarkup(<Composer kind={kind} draftKey={draftKey} members={[]} defaultTopic="一般" onSend={vi.fn()}
      agentOptions={[agent('agt_pm', '產品經理', 'team')]} ownStaff={{ agent: staff, me: me.id }} />);
    draftStore.set(draftKey, '');
    return html;
  };
  expect(composer('channel')).toContain('交給在你自己的電腦上執行的 Agent 時，');
  expect(composer('channel')).toContain(channelThreadText);
  expect(composer('dm')).not.toContain(channelThreadText);
});

function dmView(dm: Dm, here: readonly string[]) {
  const api = createMockChat(me);
  const members = here.map(id => ({ id, name: id, image: null }));
  const chat: ChatState = {
    me: me.id, members, memberMap: new Map(members.map(member => [member.id, member])), channels: [], dms: [dm],
    listed: true, unread: new Map(), status: 'open', resync: 0, error: '', setError: vi.fn(), fail: vi.fn(),
    subscribe: () => () => undefined, refresh: vi.fn(), markRead: vi.fn(), readInFlight: vi.fn(),
    addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  return renderToStaticMarkup(<Conversation api={api} chat={chat} kind="dm" id={dm.id} title="私訊" onTopic={vi.fn()} />);
}
const twoPeople: Dm = { id: 'dm_two', tenant_id: 'ten_demo', kind: 'pair', member_ids: ['usr_bob', me.id], created_at: '2026-12-01T00:00:00.000Z', last_message_at: null };
const threePeople: Dm = { ...twoPeople, id: 'dm_three', kind: 'group', member_ids: ['usr_bob', 'usr_carol', me.id] };
const messageBox = 'aria-label="發送訊息"';

test('a title cut for room still has its whole name in the tooltip, in a channel and in a DM', async () => {
  const { html } = await channelView();
  expect(html).toMatch(/<h1 title="([^"]+)">\1<\/h1>/);
  expect(dmView(twoPeople, [me.id, 'usr_bob'])).toContain('<h1 title="私訊">私訊</h1>');
});

test(' a group DM whose every other person left says so in group words and has no message box', () => {
  const html = dmView({ ...threePeople, peer_left: true }, [me.id]);
  expect(html).toContain(`<p class="notice dm-left" role="note">${dmGroupLeftMessage}</p>`);
  expect(html).not.toContain(dmPeerLeftMessage);
  expect(html).not.toContain(messageBox);
});

test(' a group DM one person left stays open: the message box is there and nothing says 已離開', () => {
  for (const html of [dmView(threePeople, [me.id, 'usr_bob']), dmView({ ...threePeople, peer_left: false }, [me.id, 'usr_bob'])]) {
    expect(html).toContain(messageBox);
    expect(html).not.toContain('dm-left');
  }
});

test(' a DM between two people keeps its own words when the other person left', () => {
  const html = dmView({ ...twoPeople, peer_left: true }, [me.id]);
  expect(html).toContain(`<p class="notice dm-left" role="note">${dmPeerLeftMessage}</p>`);
  expect(html).not.toContain(dmGroupLeftMessage);
  expect(html).not.toContain(messageBox);
});

test('a DM message promoted to a work item never names a data level: there is no menu, and none is sent', () => {
  for (const tier of ['core', 'inner', 'outer', 'guest'] as const) expect(levelChoices({ kind: 'dm' }, 'work_item', tier)).toEqual([]);
  const sent = promoteInput({ kind: 'dm', id: 'dm_1' }, ['dmm_1'], { target_kind: 'work_item', title: '回覆', note: '', data_level: 'public' });
  expect(sent).toEqual({ source_kind: 'dm', dm_id: 'dm_1', message_ids: ['dmm_1'], target_kind: 'work_item', title: '回覆' });
  expect(promotionCreate.safeParse(sent).success).toBe(true);
});
