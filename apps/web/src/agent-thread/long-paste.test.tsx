// A long paste becomes a file on the message to an Agent or between people, on a fake DOM (fake-dom.ts). The editor itself is left out:
// what it hands to a paste is called as the browser would, and its text is the draft. FAKE data only.
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import type { AgentTask, StaffMessage } from '../agents-api.ts';
import type { ComposerFiles } from '../conversation.tsx';
import { draftStore } from '../mentions.tsx';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';
import type { DmApi } from './dm-api.ts';
import { button, installFakeDom, press } from './fake-dom.ts';

interface Given { getData: (type: string) => string }
interface Options { editorProps: { handlePaste: (view: null, event: { clipboardData: Given }) => boolean } }
const box = vi.hoisted((): { options: unknown; editor: unknown } => ({ options: undefined, editor: undefined }));
vi.mock('@tiptap/react', () => ({
  EditorContent: () => null,
  // As in the browser, the editor keeps the callbacks it was made with.
  useEditor: (options: unknown) => { box.options ??= options; return box.editor; },
}));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { AgentDm } = await import('./agent-dm.tsx');
const { RichInput, textToDoc } = await import('../composer/rich-input.tsx');
const { Composer } = await import('../conversation.tsx');

let close = () => { /* set by draw */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; draftStore.clear(); box.options = undefined; });

/** Lets the fake server answer what the last press or paste asked for. */
const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); });
const holding = (plain: string, html = ''): Given => ({ getData: type => type === 'text/plain' ? plain : type === 'text/html' ? html : '' });
/** True: the paste ends here, and the editor types nothing. */
const paste = async (plain: string, html = '') => {
  let taken = false;
  act(() => { taken = (box.options as Options).editorProps.handlePaste(null, { clipboardData: holding(plain, html) }); });
  await answered();
  return taken;
};

/** Draws with the draft under `key` as the text of the box. */
function draw(key: string, node: ReactNode) {
  box.editor = {
    getJSON: () => textToDoc(draftStore.get(key)), setEditable: () => undefined, state: {}, view: { dispatch: () => undefined },
  };
  const host = page.createElement('div');
  page.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(host); };
  act(() => { root.render(node); });
  return host;
}

/** My Agent's conversation, with its work under way when `working`. Nothing sent is ever answered. */
async function open(working = false) {
  const mock = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const agent = (await mock.agents()).find(item => item.kind === 'personal' && item.owner_id === 'usr_me');
  if (!agent) throw new Error('預期假工作區有我的 Agent');
  const key = 'agent:' + agent.id;
  const upload = vi.fn<DmApi['upload']>((agentId, file) => mock.dm.upload(agentId, file));
  const send = vi.fn<DmApi['send']>(() => new Promise(() => { /* still on its way */ }));
  const api = { ...mock, dm: { ...mock.dm, upload, send, thread: () => Promise.resolve({ items: [], has_more: false }) } };
  const staff = working ? [{
    id: 'stm_1', owner_id: 'usr_me', agent_id: agent.id, role: 'user', body: '整理', task_id: 'tsk_1', approval_id: null, created_at: '2026-12-24T01:00:00.000Z',
  } as unknown as StaffMessage] : [];
  const tasks = new Map(working ? [['tsk_1', {
    id: 'tsk_1', status: 'running', summary: null, error_message: null, result: null,
    executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
    handoff: { task: { title: '整理', instructions: '整理' }, action_level: 'A1', data_level: 'internal' },
  } as unknown as AgentTask]] : []);
  const state = {
    api, staff, tasks, approvals: [], agents: [agent], agentMap: new Map([[agent.id, agent]]), openTasks: [], loaded: true, resync: 0,
    addStaff: () => undefined, remember: () => undefined, settle: () => undefined, report: () => undefined, reloadAgents: () => Promise.resolve(),
  } as unknown as AgentsState;
  const host = draw(key, <AgentDm agents={state} agent={agent} channels={[]} me="usr_me" subscribe={() => () => undefined} />);
  await answered();
  return {
    upload, send,
    text: () => draftStore.get(key),
    type: (text: string) => { act(() => { draftStore.set(key, text); }); },
    said: () => host.textContent,
    /** The files listed on the message, by name. */
    files: () => host.all(node => node.tagName === 'LI' && node.getAttribute('data-status') !== null)
      .map(node => node.all(item => item.tagName === 'SPAN')[0]?.textContent),
    back: () => button(host, '變回文字'),
    submit: async () => {
      act(() => { host.all(node => node.tagName === 'FORM')[0]?.send('submit'); });
      await answered();
    },
  };
}

const words = (length: number) => '長'.repeat(length);
// Made up here, in pieces, so that no scanner takes it for a real key.
const secret = 'sk-' + 'ant-api03-' + 'a1B2'.repeat(6);

test('a long paste with a key in it is refused before it can become a file', async () => {
  const { upload, files, said, text } = await open();
  for (const [plain, html] of [[words(5000) + ' ' + secret, ''], [words(5000), '<p>' + secret + '</p>']] as const) {
    expect(await paste(plain, html)).toBe(true);
    expect(upload).not.toHaveBeenCalled();
    expect(files()).toEqual([]);
    expect(said()).toContain('像是金鑰或密碼，沒有貼上');
    expect(text()).toBe('');
  }
});

test('a paste of 4,000 characters becomes a file that goes with the message; a shorter one is typed', async () => {
  const { upload, files, said, text, type, send, submit } = await open();
  expect(await paste(words(3999))).toBe(false);
  expect(await paste(' '.repeat(4000))).toBe(false);
  expect(upload).not.toHaveBeenCalled();

  expect(await paste(words(4000))).toBe(true);
  expect(files()).toEqual(['貼上的文字.txt']);
  expect(text()).toBe('');
  const file = upload.mock.calls[0]?.[1];
  expect([file?.name, file?.type, await file?.text()]).toEqual(['貼上的文字.txt', 'text/plain', words(4000)]);
  expect(said()).toContain('貼上的長文變成附檔了。寫一句要 Agent 做什麼，就能送出。');

  type('整理這份');
  expect(said()).not.toContain('寫一句要 Agent 做什麼');
  await submit();
  const record = await (upload.mock.results[0]?.value as ReturnType<DmApi['upload']>);
  expect(send.mock.calls[0]?.[1]).toMatchObject({ body: '整理這份', attachment_ids: [record.id] });
});

test('put back, the paste follows what is typed and its file does not go with the message', async () => {
  const { files, said, text, type, back, send, submit } = await open();
  type('先看這段');
  expect(await paste(words(2000) + '\r\n' + words(2000))).toBe(true);
  expect(text()).toBe('先看這段');
  act(() => { press(back()); });
  expect(text()).toBe('先看這段\n' + words(2000) + '\n' + words(2000));
  expect(files()).toEqual([]);
  expect(said()).not.toContain('變成附檔了');
  await submit();
  expect(send.mock.calls[0]?.[1]).toMatchObject({ body: '先看這段\n' + words(2000) + '\n' + words(2000), attachment_ids: [] });
});

test('a paste that does not fit in the box with what is typed stays a file, and the button says why', async () => {
  const { files, said, text, type, back } = await open();
  await paste(words(7998));
  type('字');
  expect(back().disabled).toBe(false);
  expect(said()).not.toContain('上限');
  type('兩字');
  expect(back().disabled).toBe(true);
  expect(said()).toContain('放回去會超過 8,000 字的上限');
  act(() => { press(back()); });
  expect(text()).toBe('兩字');
  expect(files()).toEqual(['貼上的文字.txt']);
});

test('a paste that could not be uploaded can still be put back', async () => {
  const { upload, said, text, back } = await open();
  upload.mockRejectedValueOnce(new Error('連不上（假資料）'));
  expect(await paste(words(4000))).toBe(true);
  expect(said()).toContain('連不上（假資料）');
  expect(said()).not.toContain('變成附檔了');
  act(() => { press(back()); });
  expect(text()).toBe(words(4000));
});

test('a paste that could not be uploaded stays listed when a message goes out without it; the uploaded one goes with the message', async () => {
  const { upload, send, files, text, type, back, submit } = await open();
  upload.mockRejectedValueOnce(new Error('連不上（假資料）'));
  send.mockResolvedValueOnce({ message: { id: 'stm_sent' }, task: { id: 'tsk_sent' } } as unknown as Awaited<ReturnType<DmApi['send']>>);
  await paste(words(4000));
  await paste(words(4001));
  expect(files()).toEqual(['貼上的文字.txt', '貼上的文字 2.txt']);
  type('整理這份');
  await submit();
  expect(send.mock.calls[0]?.[1].attachment_ids).toHaveLength(1);
  expect(text()).toBe('');
  expect(files()).toEqual(['貼上的文字.txt']);
  act(() => { press(back()); });
  expect(text()).toBe(words(4000));
});

test('while the Agent works, a long paste is typed: a queued instruction takes no files', async () => {
  const { upload, said } = await open(true);
  expect(said()).toContain('排入');
  expect(await paste(words(4000))).toBe(false);
  expect(upload).not.toHaveBeenCalled();
});

test('while a message to an Agent is on its way, a long paste is typed: the files are cleared when it arrives', async () => {
  const { upload, type, send, submit } = await open();
  type('整理');
  await submit();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await paste(words(4000))).toBe(false);
  expect(upload).not.toHaveBeenCalled();
});

test('each long paste for an Agent is listed under a name of its own', async () => {
  const { files, back } = await open();
  await paste(words(4000));
  await paste(words(4000));
  expect(files()).toEqual(['貼上的文字.txt', '貼上的文字 2.txt']);
  act(() => { press(back()); });
  await paste(words(4000));
  expect(files()).toEqual(['貼上的文字 2.txt', '貼上的文字.txt']);
});

test('a message to an Agent takes five files; the sixth long paste is typed', async () => {
  const { files } = await open();
  for (let at = 0; at < 5; at++) expect(await paste(words(4000))).toBe(true);
  expect(await paste(words(4000))).toBe(false);
  expect(files()).toHaveLength(5);
});

test('a box that takes no files types a long paste', async () => {
  draw('test:no-files', <RichInput draftKey="test:no-files" ariaLabel="訊息" placeholder="" maxLength={8000} refuseKeys candidates={() => []} onEnter={() => undefined} />);
  expect(await paste(words(4000))).toBe(false);
  expect(await paste(words(4000) + ' ' + secret)).toBe(true);
});

const uploaded = (id: string, file: File) => ({ status: 'ready' as const, id, name: file.name, mime_type: 'text/plain' as const, size: file.size });
/** The message box between people. A message sent from it is never answered. */
function people(given: Partial<ComposerFiles> | null, kind: 'channel' | 'dm' = 'dm') {
  const key = 'test:people';
  const upload = vi.fn<ComposerFiles['upload']>(given?.upload ?? (file => Promise.resolve(uploaded('att_1', file))));
  const discard = vi.fn<ComposerFiles['discard']>(() => Promise.resolve());
  const onSend = vi.fn(() => new Promise<boolean>(() => { /* still on its way */ }));
  const host = draw(key, <Composer kind={kind} draftKey={key} members={[]} defaultTopic="一般" onSend={onSend}
    files={given ? { seenBy: 'other', upload, discard } : undefined} />);
  return {
    upload, discard, onSend,
    text: () => draftStore.get(key),
    said: () => host.textContent,
    back: () => { act(() => { press(button(host, '變回文字')); }); },
    submit: async () => {
      act(() => { host.all(node => node.tagName === 'FORM')[0]?.send('submit'); });
      await answered();
    },
  };
}

test('a long paste between people becomes a file of the message; put back, it is text again and the file is dropped', async () => {
  const { upload, discard, said, text, back } = people({});
  expect(await paste(words(3999))).toBe(false);
  expect(await paste(words(4000))).toBe(true);
  expect(await upload.mock.calls[0]?.[0].text()).toBe(words(4000));
  expect(said()).toContain('貼上的文字.txt');
  expect(said()).toContain('貼上的長文變成附檔了。');
  expect(text()).toBe('');
  back();
  expect(discard).toHaveBeenCalledWith('att_1');
  expect(said()).not.toContain('貼上的文字.txt');
  expect(text()).toBe(words(4000));
});

test('between people, a long paste put back before its upload ends is dropped when the upload does', async () => {
  let arrive = () => { /* set by the upload */ };
  const { discard, said, text, back } = people({ upload: file => new Promise(resolve => { arrive = () => { resolve(uploaded('att_late', file)); }; }) });
  expect(await paste(words(4000))).toBe(true);
  back();
  expect(text()).toBe(words(4000));
  expect(discard).not.toHaveBeenCalled();
  arrive();
  await answered();
  expect(discard).toHaveBeenCalledWith('att_late');
  expect(said()).not.toContain('貼上的文字.txt');
});

test('while a message between people is on its way, a long paste is typed: the files are cleared when it arrives', async () => {
  const { upload, onSend, submit } = people({});
  await paste(words(4000));
  await submit();
  expect(onSend).toHaveBeenCalledWith('', '一般', ['att_1']);
  expect(await paste(words(4000))).toBe(false);
  expect(upload).toHaveBeenCalledTimes(1);
});

test('a message between people takes five files; the sixth long paste is typed', async () => {
  const { upload } = people({});
  for (let at = 0; at < 5; at++) expect(await paste(words(4000))).toBe(true);
  expect(await paste(words(4000))).toBe(false);
  expect(upload).toHaveBeenCalledTimes(5);
});

test('between people where no file is taken, a long paste is typed', async () => {
  const { said } = people(null);
  expect(await paste(words(4000))).toBe(false);
  expect(said()).not.toContain('貼上的文字.txt');
});

test('in a channel that takes files, a long paste is typed: the Agents mentioned there do not read files', async () => {
  const { upload, said } = people({}, 'channel');
  expect(await paste(words(4000))).toBe(false);
  expect(upload).not.toHaveBeenCalled();
  expect(said()).not.toContain('貼上的文字.txt');
});
