// A message that was sent without an answer and is sent once more has the number it had, so the server receives it once
// (sent-once.ts). On a fake DOM (agent-thread/fake-dom.ts); the message box is an editor that needs a real browser, so
// these tests put the text in its draft. The Agent's conversation is in agent-thread/dm-queue.test.tsx. FAKE data only.
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { agentApiPaths } from '@brain-ripple/contracts/a2a';
import { dmPersonPaths } from '@brain-ripple/contracts/chat';
import type { DmMessage, Member, Message } from '@brain-ripple/contracts/chat';
import { dmApiPaths } from '@brain-ripple/contracts/dm';

import type { AgentsApi } from './agents-api.ts';
import { httpAgentsApi } from './agents-api.ts';
import { httpDmApi } from './agent-thread/dm-api.ts';
import { installFakeDom } from './agent-thread/fake-dom.ts';
import type { FakeElement } from './agent-thread/fake-dom.ts';
import { ApiFailure, sentDifferentlyText } from './api.ts';
import { httpChannelFiles } from './channel-files.ts';
import { httpChatApi } from './chat-api.ts';
import type { ChatApi } from './chat-api.ts';
import { httpDmChanges } from './dm-changes.ts';
import { channelDraftKey, draftStore, sendNumbered } from './mentions.tsx';
import { createMockAgents } from './mock-agents.ts';
import { createMockChat } from './mock-chat.ts';
import { numberFor, sentAs } from './sent-once.ts';
import type { Numbered } from './sent-once.ts';
import type { AgentsState } from './use-agents.ts';
import type { ChatState } from './use-chat.ts';

vi.mock('./composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { Composer, Conversation } = await import('./conversation.tsx');
const { StaffChat } = await import('./agents-views.tsx');

let opened: (() => void) | undefined;
/** Takes the conversation off the page. */
const close = () => { act(() => { opened?.(); }); opened = undefined; };
afterEach(() => { close(); draftStore.clear(); vi.unstubAllGlobals(); });

const me: Member = { id: 'usr_me', name: '我', image: null };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const offline = () => new TypeError('Failed to fetch');
/** The server has the number of this message with something else in it. */
const different = () => new ApiFailure(409, { 409: sentDifferentlyText }, 'SENT_DIFFERENTLY');
const words = '你好（假資料）';

/** What was sent, and by which call; the next one is refused when `refuse` was called. */
function server() {
  const sent: { by: string; what: unknown; key: string | undefined }[] = [];
  const problems: Error[] = [];
  return {
    sent,
    refuse: (problem: Error) => { problems.push(problem); },
    take: <Answer,>(by: string, what: unknown, key: string | undefined, answer: Answer): Promise<Answer> => {
      sent.push({ by, what, key });
      const problem = problems.shift();
      return problem ? Promise.reject(problem) : Promise.resolve(answer);
    },
  };
}

/** Lets the page take in what the last press asked for. */
const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); });

/** Draws one message box on the page, and uses it as a person does. */
async function draw(draftKey: string, formName: string, shown: ReactNode) {
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  opened = () => { root.unmount(); page.body.removeChild(box); };
  const redraw = async (next: ReactNode) => {
    act(() => { root.render(next); });
    await answered();
  };
  await redraw(shown);
  const find = (pick: (node: FakeElement) => boolean) => {
    const [found] = box.all(pick);
    if (!found) throw new Error('not on the page: ' + box.textContent);
    return found;
  };
  return {
    redraw,
    write: (text: string) => { act(() => { draftStore.set(draftKey, text); }); },
    attach: async (name: string) => {
      const input = find(node => node.getAttribute('aria-label') === '附加檔案');
      Object.assign(input, { files: [new File(['x'], name, { type: 'text/plain' })] });
      act(() => { input.send('change'); });
      await answered();
    },
    choose: async (label: string, value: string) => {
      const field = find(node => node.tagName === 'LABEL' && node.textContent.startsWith(label));
      const [select] = field.all(node => node.tagName === 'SELECT');
      if (!select) throw new Error('no choice: ' + label);
      select.value = value;
      act(() => { select.send('change'); });
      await answered();
    },
    press: async () => {
      act(() => { find(node => node.getAttribute('aria-label') === formName).send('submit'); });
      await answered();
    },
    draft: () => draftStore.get(draftKey),
    text: () => box.textContent,
  };
}

/** A conversation between people, as the app opens it. `old`: an API without the files of a direct message. */
async function between(kind: 'channel' | 'dm', { old = false } = {}) {
  const { sent, refuse, take } = server();
  const mock = createMockChat(me);
  const members = await mock.members();
  const peer = members.find(member => member.id !== me.id);
  const [channel] = await mock.channels();
  const { channelFiles, dmChanges } = mock;
  if (!peer || !channel || !channelFiles || !dmChanges) throw new Error('the made-up chat has all of these');
  const dm = await mock.openDm(peer.id);
  let made = 0;
  const line = (body: string) => ({
    id: 'msg_' + String(made += 1), body, author_id: me.id, created_at: `2026-12-01T01:00:0${String(made)}.000Z`, edited_at: null,
    deleted_at: null, deleted_by: null, files: [], refs: [],
  });
  const message = (topic: string, body: string): Message => ({
    ...line(body), channel_id: channel.id, topic, mentions: [], kind: 'user', via_agent_id: null,
  });
  const dmMessage = (body: string): DmMessage => ({ ...line(body), dm_id: dm.id, files_expired: 0 });
  const empty = () => Promise.resolve({ items: [], has_more: false });
  const api: ChatApi = {
    ...mock, messages: empty, dmMessages: empty,
    sendMessage: (_id, topic, body, key) => take('sendMessage', { topic, body }, key, message(topic, body)),
    sendDm: (_id, body, key) => take('sendDm', { body }, key, dmMessage(body)),
    channelFiles: {
      ...channelFiles, send: (_id, topic, body, files, key) => take('channelFiles.send', { topic, body, files }, key, message(topic, body)),
    },
    dmChanges: old ? undefined : {
      ...dmChanges, send: (_id, body, files, key) => take('dmChanges.send', { body, files }, key, dmMessage(body)),
    },
  };
  const chat: ChatState = {
    me: me.id, members, memberMap: new Map(members.map(member => [member.id, member])), channels: [channel], dms: [dm], listed: true,
    unread: new Map(), status: 'open', resync: 0, error: '', setError: vi.fn(), fail: vi.fn(), subscribe: () => () => undefined,
    refresh: vi.fn(), markRead: vi.fn(() => Promise.resolve()), readInFlight: vi.fn(), addChannel: vi.fn(), changeChannel: vi.fn(), addDm: vi.fn(),
  };
  const where = kind === 'channel'
    ? { id: channel.id, topic: '一般', title: channel.name, draft: channelDraftKey(channel.id, '一般') }
    : { id: dm.id, topic: undefined, title: peer.name, draft: 'dm:' + dm.id };
  const drawn = await draw(where.draft, '發送訊息',
    <Conversation api={api} chat={chat} kind={kind} id={where.id} topic={where.topic} title={where.title} onTopic={vi.fn()} />);
  return { ...drawn, sent, refuse };
}

/** My 幕僚's conversation. */
async function withStaff() {
  const { sent, refuse, take } = server();
  const mock = createMockAgents(me, { stepMs: 0 });
  const agents = await mock.agents();
  const staffRequest: AgentsApi['staffRequest'] = ({ client_key, ...input }) => take('staffRequest', input, client_key, {
    message: {
      id: 'stm_1', owner_id: me.id, agent_id: null, role: 'user', body: input.body, task_id: null, approval_id: null, request_id: null,
      created_at: '2026-12-01T01:00:00.000Z',
    },
    task: null, tasks: [],
  });
  const nothing = () => undefined;
  const state = {
    api: { ...mock, staffRequest }, staff: [], tasks: new Map(), approvals: [], agents, agentMap: new Map(agents.map(agent => [agent.id, agent])),
    openTasks: [], loaded: true, resync: 0, addStaff: nothing, remember: nothing, settle: nothing, report: nothing, reloadAgents: () => Promise.resolve(),
  } as unknown as AgentsState;
  const drawn = await draw('staff', '對幕僚說', <StaffChat agents={state} channels={[]} context={{}} subscribe={() => nothing} />);
  return { ...drawn, sent, refuse };
}

type Drawn = Awaited<ReturnType<typeof between>> | Awaited<ReturnType<typeof withStaff>>;

/** Sent without an answer, then once more as it came back: one number. The next message with the same words has its own. */
async function sentOnceMore({ sent, refuse, write, attach, press, draft }: Drawn, by: string, file?: string) {
  const prepare = async () => {
    write(words);
    if (file) await attach(file);
  };
  await prepare();
  refuse(offline());
  await press();
  expect(draft()).toBe(words);
  await press();
  expect(sent.map(item => item.by)).toEqual([by, by]);
  expect(sent[0]?.key).toMatch(uuid);
  expect(sent[1]).toEqual(sent[0]);
  expect(draft()).toBe('');
  await prepare();
  await press();
  expect(sent).toHaveLength(3);
  expect(sent[2]?.key).toMatch(uuid);
  expect(sent[2]?.key).not.toBe(sent[0]?.key);
}

test('a channel message without an answer has the same number when it is sent once more', async () => {
  await sentOnceMore(await between('channel'), 'sendMessage');
});

test('a channel message with a file without an answer has the same number when it is sent once more', async () => {
  await sentOnceMore(await between('channel'), 'channelFiles.send', '說明.txt');
});

test('a direct message without an answer has the same number when it is sent once more', async () => {
  await sentOnceMore(await between('dm'), 'dmChanges.send');
});

test('a direct message with a file without an answer has the same number when it is sent once more', async () => {
  await sentOnceMore(await between('dm'), 'dmChanges.send', '說明.txt');
});

test('a direct message of an API without files has the same number when it is sent once more', async () => {
  await sentOnceMore(await between('dm', { old: true }), 'sendDm');
});

test('a message to my 幕僚 without an answer has the same number when it is sent once more', async () => {
  await sentOnceMore(await withStaff(), 'staffRequest');
});

/** The server has the number for something else: the text stays, the page says so, and the next press is a new message. */
async function refusedAsDifferent({ sent, refuse, write, press, draft, text }: Drawn) {
  write(words);
  refuse(different());
  await press();
  expect(draft()).toBe(words);
  expect(text()).toContain(sentDifferentlyText);
  await press();
  expect(sent).toHaveLength(2);
  expect(sent[1]?.what).toEqual(sent[0]?.what);
  expect(sent[1]?.key).toMatch(uuid);
  expect(sent[1]?.key).not.toBe(sent[0]?.key);
  expect(draft()).toBe('');
}

test('a channel message whose number the server has for something else stays in the box and goes out as a new one', async () => {
  await refusedAsDifferent(await between('channel'));
});

test('a direct message whose number the server has for something else stays in the box and goes out as a new one', async () => {
  await refusedAsDifferent(await between('dm'));
});

test('a message to my 幕僚 whose number the server has for something else stays in the box and goes out as a new one', async () => {
  await refusedAsDifferent(await withStaff());
});

test('a message to my 幕僚 that came back has another number once its data level is changed', async () => {
  const { sent, refuse, write, choose, press } = await withStaff();
  write(words);
  refuse(offline());
  await press();
  await choose('資料等級', 'public');
  await press();
  expect(sent.map(item => item.what)).toMatchObject([{ body: words }, { body: words, data_level: 'public' }]);
  expect(sent[1]?.key).toMatch(uuid);
  expect(sent[1]?.key).not.toBe(sent[0]?.key);
});

/** A channel's message box alone: the message comes back, `change` changes it, and it is sent once more. */
async function sentChanged(change: 'nothing' | 'files' | 'topic') {
  const sent: { topic: string; files: readonly string[]; key: string }[] = [];
  const box = (topic: string) => (
    <Composer kind="channel" draftKey="channel:test" members={[]} defaultTopic={topic}
      files={{
        seenBy: 'public', discard: () => Promise.resolve(),
        upload: file => Promise.resolve({ id: 'att_1', name: file.name, mime_type: 'text/plain', size: 1, status: 'ready' }),
      }}
      onSend={(_body, to, files, { key }) => { sent.push({ topic: to, files, key }); return Promise.resolve(false); }} />
  );
  const { write, attach, press, redraw } = await draw('channel:test', '發送訊息', box('一般'));
  write(words);
  await press();
  if (change === 'files') await attach('說明.txt');
  if (change === 'topic') await redraw(box('預算'));
  await press();
  expect(sent.map(({ topic, files }) => ({ topic, files }))).toEqual([
    { topic: '一般', files: [] }, { topic: change === 'topic' ? '預算' : '一般', files: change === 'files' ? ['att_1'] : [] },
  ]);
  expect(sent[1]?.key).toMatch(uuid);
  return { first: sent[0]?.key, second: sent[1]?.key };
}

test('a message between people that came back and is not changed has the same number', async () => {
  const { first, second } = await sentChanged('nothing');
  expect(second).toBe(first);
});

test('a message between people that came back has another number once a file is added', async () => {
  const { first, second } = await sentChanged('files');
  expect(second).not.toBe(first);
});

test('a message between people that came back has another number once it goes to another topic', async () => {
  const { first, second } = await sentChanged('topic');
  expect(second).not.toBe(first);
});

// ---- The number itself ----

test('a message has the number it had as long as everything in it is the same', () => {
  const first = numberFor({ body: words, topic: '一般' });
  expect(first.key).toMatch(uuid);
  expect(numberFor({ body: words, topic: '一般' }, first)).toEqual(first);
});

test('a message with anything else in it has another number', () => {
  const first = numberFor({ body: words, topic: '一般' });
  for (const other of [{ body: words, topic: '預算' }, { body: words + '！', topic: '一般' }, { body: words }]) {
    const second = numberFor(other, first);
    expect(second.key).toMatch(uuid);
    expect(second.key).not.toBe(first.key);
  }
});

test('the server is told the number of a message, or the task it is another attempt at, never both', () => {
  const number = numberFor({ body: words });
  expect(sentAs(number)).toEqual({ client_key: number.key });
  expect(sentAs({ ...number, again: 'tsk_1' })).toEqual({ retry_of: 'tsk_1' });
});

// ---- The number next to the draft ----

/** Sends what is in the draft; what it was sent with. */
async function numberOf(key: string, text: string, ok = false) {
  const used: Numbered[] = [];
  await sendNumbered(key, text, { body: text }, number => { used.push({ ...number }); return Promise.resolve(ok); });
  return used[0]?.key;
}

test('a text that was changed has another number, also when it is typed again as it was', async () => {
  const first = await numberOf('dm:dm_1', words);
  draftStore.set('dm:dm_1', words + '！');
  draftStore.set('dm:dm_1', words);
  expect(await numberOf('dm:dm_1', words)).not.toBe(first);
});

test('the number goes along with a text that moves to another topic', async () => {
  const from = channelDraftKey('chn_1', '舊主題');
  const to = channelDraftKey('chn_1', '新主題');
  const first = await numberOf(from, words);
  draftStore.moveChannelMessage('chn_1', '舊主題', '新主題');
  expect(draftStore.get(to)).toBe(words);
  expect(await numberOf(to, words)).toBe(first);
});

test('the same words after a message that went out are a new message', async () => {
  const first = await numberOf('dm:dm_1', words, true);
  expect(first).toMatch(uuid);
  expect(draftStore.takeNumber('dm:dm_1')).toBeUndefined();
  expect(await numberOf('dm:dm_1', words)).not.toBe(first);
});

test('signing out forgets the numbers', async () => {
  await numberOf('dm:dm_1', words);
  draftStore.clear();
  expect(draftStore.takeNumber('dm:dm_1')).toBeUndefined();
});

test('a message that fails after signing out leaves no number behind', async () => {
  await sendNumbered('dm:dm_1', words, { body: words }, () => { draftStore.clear(); return Promise.resolve(false); });
  expect(draftStore.get('dm:dm_1')).toBe('');
  expect(draftStore.takeNumber('dm:dm_1')).toBeUndefined();
});

// ---- What goes to the server ----

const key = '00000000-0000-4000-8000-000000000001';
const dmApi = httpDmApi({} as AgentsApi, () => () => undefined);
/** Every way a message is sent. */
const ways = {
  channel: () => httpChatApi.sendMessage('chn_1', '一般', words, key),
  channelFiles: () => httpChannelFiles.send('chn_1', '一般', words, ['att_1'], key),
  direct: () => httpDmChanges.send('dm_1', words, ['att_1'], key),
  directWithoutFiles: () => httpChatApi.sendDm('dm_1', words, key),
  staff: () => httpAgentsApi.staffRequest({ body: words, client_key: key }),
  agent: () => dmApi.send('agt_1', { body: words, client_key: key }),
  again: () => dmApi.send('agt_1', { body: words, retry_of: 'tsk_1' }),
};

/** The server refuses it with this 409: what was asked of it, and the problem that comes out. */
async function refused(send: () => Promise<unknown>, code = 'SENT_DIFFERENTLY', message: string = sentDifferentlyText) {
  const calls: { path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
    calls.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : init.body });
    return Promise.resolve(Response.json({ error: { code, message, retryable: false } }, { status: 409 }));
  }));
  const problem = await send().then(() => undefined, (reason: unknown) => reason);
  expect(problem).toBeInstanceOf(ApiFailure);
  return { calls, problem };
}

test('the request of a channel message has its number', async () => {
  const { calls } = await refused(ways.channel);
  expect(calls).toMatchObject([{ path: '/api/channels/chn_1/messages', body: { topic: '一般', body: words, client_key: key } }]);
});

test('the request of a channel message with files has its number', async () => {
  const { calls } = await refused(ways.channelFiles);
  expect(calls).toMatchObject([{ path: '/api/channels/chn_1/messages', body: { topic: '一般', body: words, file_ids: ['att_1'], client_key: key } }]);
});

test('the request of a direct message has its number', async () => {
  const { calls } = await refused(ways.direct);
  expect(calls).toMatchObject([{ path: dmPersonPaths.messages('dm_1'), body: { body: words, file_ids: ['att_1'], client_key: key } }]);
});

test('the request of a direct message, of an API without files, has its number', async () => {
  const { calls } = await refused(ways.directWithoutFiles);
  expect(calls).toMatchObject([{ path: dmPersonPaths.messages('dm_1'), body: { body: words, client_key: key } }]);
});

test('the request to my 幕僚 or to an Agent has its number, and a retry the task it is for', async () => {
  expect((await refused(ways.staff)).calls).toMatchObject([{ path: agentApiPaths.staffRequests, body: { body: words, client_key: key } }]);
  expect((await refused(ways.agent)).calls).toMatchObject([{ path: dmApiPaths.messages('agt_1'), body: { body: words, client_key: key } }]);
  expect((await refused(ways.again)).calls).toMatchObject([{ path: dmApiPaths.messages('agt_1'), body: { body: words, retry_of: 'tsk_1' } }]);
});

const said = { status: 409, code: 'SENT_DIFFERENTLY', message: sentDifferentlyText };

test('a number the server has for something else is said in the same words, whatever was sent between people or to my 幕僚', async () => {
  for (const way of ['channel', 'channelFiles', 'direct', 'directWithoutFiles', 'staff'] as const) {
    expect((await refused(ways[way])).problem, way).toMatchObject(said);
  }
});

test('a number the server has for something else is said in the same words to an Agent', async () => {
  expect((await refused(ways.agent)).problem).toMatchObject(said);
  expect((await refused(ways.again)).problem).toMatchObject(said);
});

test('any other 409 keeps its own words and its code', async () => {
  for (const [way, send] of Object.entries(ways)) {
    const { problem } = await refused(send, 'DM_PEER_LEFT', 'FAKE: another reason');
    expect(problem, way).toMatchObject({ status: 409, code: 'DM_PEER_LEFT' });
    expect(problem instanceof Error && problem.message, way).not.toBe(sentDifferentlyText);
  }
});
