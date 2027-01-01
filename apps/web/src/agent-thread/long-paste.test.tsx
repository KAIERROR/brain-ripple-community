// A long paste becomes a file on the message to an Agent or between people, on a fake DOM (fake-dom.ts). The editor itself is left out:
// what it hands to a paste is called as the browser would, and its text is the draft. FAKE data only.
import { act } from 'react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { dmRefusalMessages } from '@brain-ripple/contracts/dm';

import type { AgentTask, StaffMessage } from '../agents-api.ts';
import { ApiFailure } from '../api.ts';
import type { ComposerFiles } from '../conversation.tsx';
import { draftStore } from '../mentions.tsx';
import { createMockAgents } from '../mock-agents.ts';
import type { AgentsState } from '../use-agents.ts';
import type { DmApi } from './dm-api.ts';
import { readQueue } from './dm-queue.ts';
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

/** What the message box under test looks like now, and how it closes and opens again: another conversation is opened and left. */
function placed(key: string, node: ReactNode) {
  let host = draw(key, node);
  return {
    host: () => host,
    leave: () => { act(() => { close(); }); close = () => { /* closed */ }; },
    comeBack: async () => {
      box.options = undefined;
      host = draw(key, node);
      await answered();
    },
  };
}

/** My Agent's conversation, with its work under way when `working`. Nothing sent is ever answered. */
async function open(working = false) {
  const mock = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const agent = (await mock.agents()).find(item => item.kind === 'personal' && item.owner_id === 'usr_me');
  const dm = mock.dm;
  if (!agent || !dm) throw new Error('預期假工作區有我的 Agent 和它的對話');
  const key = 'agent:' + agent.id;
  const upload = vi.fn<DmApi['upload']>((agentId, file) => dm.upload(agentId, file));
  const send = vi.fn<DmApi['send']>(() => new Promise(() => { /* still on its way */ }));
  const skills = vi.fn<NonNullable<DmApi['skills']>>(() => Promise.resolve([]));
  const api = { ...mock, dm: { ...dm, upload, send, skills, thread: () => Promise.resolve({ items: [], has_more: false }) } };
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
  const { host, leave, comeBack } = placed(key, <AgentDm agents={state} agent={agent} channels={[]} me="usr_me" subscribe={() => () => undefined} />);
  await answered();
  return {
    upload, send, skills, leave, comeBack,
    text: () => draftStore.get(key),
    type: (text: string) => { act(() => { draftStore.set(key, text); }); },
    /** The messages in the list, as they are kept. */
    queued: () => draftStore.get('agent-queue:' + agent.id),
    said: () => host().textContent,
    /** The files listed on the message, by name. */
    files: () => host().all(node => node.tagName === 'UL' && node.getAttribute('aria-label') === '附檔')
      .flatMap(list => list.all(node => node.tagName === 'LI'))
      .map(node => node.all(item => item.tagName === 'SPAN')[0]?.textContent),
    back: () => button(host(), '變回文字'),
    remove: () => { act(() => { press(button(host(), '×')); }); },
    /** Adds a file with 「附檔」, as the file picker would. */
    add: async (name: string) => {
      const picker = host().all(node => node.getAttribute('aria-label') === '選擇附檔')[0];
      if (!picker) throw new Error('找不到選擇附檔的欄位');
      Object.assign(picker, { files: [new File(['假的附檔'], name, { type: 'text/plain' })] });
      act(() => { picker.send('change'); });
      await answered();
    },
    submit: async () => {
      act(() => { host().all(node => node.tagName === 'FORM')[0]?.send('submit'); });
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
  expect(said()).not.toContain('放回去會超過');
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

test('a long paste is still listed, whole, after another conversation was open, and goes with the message', async () => {
  const { upload, send, files, text, said, type, submit, leave, comeBack } = await open();
  await paste(words(9000));
  await paste(words(4000));
  type('整理這兩份');
  leave();
  await comeBack();
  expect(text()).toBe('整理這兩份');
  expect(files()).toEqual(['貼上的文字.txt', '貼上的文字 2.txt']);
  expect(said()).not.toContain('附檔沒有帶回來');
  expect(await Promise.all(upload.mock.calls.slice(2).map(([, file]) => file.text()))).toEqual([words(9000), words(4000)]);
  await submit();
  const records = await Promise.all(upload.mock.results.slice(2).map(result => result.value as ReturnType<DmApi['upload']>));
  expect(send.mock.calls[0]?.[1].attachment_ids).toEqual(records.map(record => record.id));
});

test('another file does not come back with a long paste after the conversation was left, and the box says so', async () => {
  const { files, said, add, leave, comeBack } = await open();
  await add('會議.txt');
  await paste(words(4000));
  leave();
  await comeBack();
  expect(files()).toEqual(['貼上的文字.txt']);
  expect(said()).toContain('附檔沒有帶回來，請重新附上再送出。');
  await add('會議.txt');
  expect(said()).not.toContain('附檔沒有帶回來');
});

/** What the server answers to a message that went out. */
const accepted = { message: { id: 'stm_sent' }, task: { id: 'tsk_sent' } } as unknown as Awaited<ReturnType<DmApi['send']>>;
/** The next message stays on its way until one of these is called. */
function onItsWay(send: Awaited<ReturnType<typeof open>>['send']) {
  const way = { arrive: () => { /* set by the send */ }, fail: () => { /* set by the send */ } };
  send.mockImplementationOnce(() => new Promise((resolve, reject) => {
    way.arrive = () => { resolve(accepted); };
    way.fail = () => { reject(new Error('連不上（假資料）')); };
  }));
  return way;
}

test('a long paste on a message that fails after its conversation was left is listed again; on one that arrives it is not', async () => {
  const { send, files, text, type, submit, leave, comeBack } = await open();
  const first = onItsWay(send);
  await paste(words(4000));
  type('整理這份');
  await submit();
  leave();
  await comeBack();
  expect(files()).toEqual([]);
  first.fail();
  await answered();
  expect(text()).toBe('整理這份');
  expect(files()).toEqual(['貼上的文字.txt']);

  const second = onItsWay(send);
  await submit();
  leave();
  second.arrive();
  await answered();
  await comeBack();
  expect(text()).toBe('');
  expect(files()).toEqual([]);
});

test('a long paste on a message that fails while the next one is on its way is listed again at once with its text, and stays when the next one arrives', async () => {
  const { send, files, text, type, submit, leave, comeBack } = await open();
  const first = onItsWay(send);
  await paste(words(4000));
  type('整理這份');
  await submit();
  leave();
  await comeBack();
  const second = onItsWay(send);
  type('先做這個');
  await submit();
  first.fail();
  await answered();
  expect(text()).toBe('整理這份');
  expect(files()).toEqual(['貼上的文字.txt']);
  second.arrive();
  await answered();
  expect(send).toHaveBeenCalledTimes(2);
  expect(text()).toBe('整理這份');
  expect(files()).toEqual(['貼上的文字.txt']);
});

test('a long paste for the next message is not mixed with one that fails after the conversation was left: that one waits in the list', async () => {
  const { upload, send, files, text, said, queued, type, submit, leave, comeBack } = await open();
  const first = onItsWay(send);
  await paste(words(4000));
  type('整理這份');
  await submit();
  await paste(words(4001));
  leave();
  first.fail();
  await answered();
  await comeBack();
  expect(files()).toEqual(['貼上的文字.txt']);
  expect(await upload.mock.lastCall?.[1].text()).toBe(words(4001));
  expect(text()).toBe('');
  const record = await (upload.mock.results[0]?.value as ReturnType<DmApi['upload']>);
  expect(readQueue(queued()).map(item => [item.typed, item.state, item.files.map(file => file.id)])).toEqual([['整理這份', 'held', [record.id]]]);
  expect(said()).toContain('不會自動送出');
});

test('a long paste whose file the server no longer has is uploaded and listed again, and goes with the message the next time', async () => {
  const { upload, send, files, text, said, type, submit } = await open();
  send.mockRejectedValueOnce(new ApiFailure(400, { 400: dmRefusalMessages.attachment_not_ready }));
  await paste(words(4000));
  type('整理這份');
  await submit();
  expect(text()).toBe('整理這份');
  expect(files()).toEqual(['貼上的文字.txt']);
  expect(said()).not.toContain('附檔沒有帶回來');
  expect(await upload.mock.calls[1]?.[1].text()).toBe(words(4000));
  await submit();
  const record = await (upload.mock.results[1]?.value as ReturnType<DmApi['upload']>);
  expect(send.mock.calls[1]?.[1]).toMatchObject({ body: '整理這份', attachment_ids: [record.id] });
});

test('a paste that could not be uploaded does not keep a message that fails out of the box', async () => {
  const { upload, send, files, text, said, queued, type, submit } = await open();
  upload.mockRejectedValueOnce(new Error('連不上（假資料）'));
  const way = onItsWay(send);
  await paste(words(4000));
  type('整理這份');
  await submit();
  expect(files()).toEqual(['貼上的文字.txt']);
  way.fail();
  await answered();
  expect(text()).toBe('整理這份');
  expect(files()).toEqual(['貼上的文字.txt']);
  expect(queued()).toBe('');
  expect(said()).not.toContain('不會自動送出');
});

const installed = () => Promise.resolve([{ id: 'skl_1', name: '週報' }]);
/** `/skill` was sent and the Agent's skills are still being read: nothing has gone out yet. The read ends as `found` says. */
async function readingSkills({ skills, type, submit }: Awaited<ReturnType<typeof open>>, found: NonNullable<DmApi['skills']> = installed) {
  let read = () => { /* set by the read */ };
  skills.mockImplementationOnce(agentId => new Promise(resolve => { read = () => { resolve(found(agentId)); }; }));
  type('/skill 週報');
  await submit();
  return async () => { read(); await answered(); };
}

test('a long paste that comes while the skills are read does not go with that message, and stays listed', async () => {
  const conversation = await open();
  const { upload, send, files } = conversation;
  send.mockResolvedValueOnce(accepted);
  await paste(words(4000));
  const read = await readingSkills(conversation);
  expect(await paste(words(4001))).toBe(true);
  await read();
  const record = await (upload.mock.results[0]?.value as ReturnType<DmApi['upload']>);
  expect(send.mock.calls[0]?.[1]).toMatchObject({ skill_id: 'skl_1', attachment_ids: [record.id] });
  expect(files()).toEqual(['貼上的文字 2.txt']);
});

test('such a paste is listed again when its conversation was left before the answer; the one that was sent is not', async () => {
  const conversation = await open();
  const { upload, send, files, leave, comeBack } = conversation;
  const way = onItsWay(send);
  await paste(words(4000));
  const read = await readingSkills(conversation);
  await paste(words(4001));
  leave();
  await read();
  way.arrive();
  await answered();
  await comeBack();
  expect(send).toHaveBeenCalledTimes(1);
  expect(files()).toHaveLength(1);
  expect(await upload.mock.calls[2]?.[1].text()).toBe(words(4001));
});

test('a long paste is not listed again when its conversation is left while the skills for its message are read and it is then sent', async () => {
  const conversation = await open();
  const { upload, send, files, leave, comeBack } = conversation;
  send.mockResolvedValueOnce(accepted);
  await paste(words(4000));
  const read = await readingSkills(conversation);
  leave();
  await comeBack();
  expect(files()).toEqual([]);
  await read();
  const record = await (upload.mock.results[0]?.value as ReturnType<DmApi['upload']>);
  expect(send.mock.calls.map(([, input]) => input.attachment_ids)).toEqual([[record.id]]);
  leave();
  await comeBack();
  expect(files()).toEqual([]);
  expect(upload).toHaveBeenCalledTimes(1);
});

test('a long paste is listed again when its conversation is left while the skills are read and the message is then not sent', async () => {
  const conversation = await open();
  const { send, files, leave, comeBack } = conversation;
  await paste(words(4000));
  for (const found of [() => Promise.reject(new Error('連不上（假資料）')), () => Promise.resolve([])]) {
    const read = await readingSkills(conversation, found);
    leave();
    await read();
    await comeBack();
    expect(files()).toEqual(['貼上的文字.txt']);
  }
  expect(send).not.toHaveBeenCalled();
});

test('a second Enter while the skills are read does not send the message again', async () => {
  const conversation = await open();
  const { send, skills, submit } = conversation;
  const read = await readingSkills(conversation);
  await submit();
  await read();
  expect(skills).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

test('a long paste put back while the skills are read stays in the box, and the message is not sent', async () => {
  const conversation = await open();
  const { send, files, text, said, back } = conversation;
  await paste(words(4000));
  const read = await readingSkills(conversation);
  act(() => { press(back()); });
  await read();
  expect(send).not.toHaveBeenCalled();
  expect(text()).toBe('/skill 週報\n' + words(4000));
  expect(files()).toEqual([]);
  expect(said()).toContain('這次沒有送出');
});

test('a file removed while the skills are read does not go out with that message, which is not sent', async () => {
  const conversation = await open();
  const { send, files, text, said, remove } = conversation;
  await paste(words(4000));
  const read = await readingSkills(conversation);
  remove();
  await read();
  expect(send).not.toHaveBeenCalled();
  expect(text()).toBe('/skill 週報');
  expect(said()).toContain('這次沒有送出');
  await (await readingSkills(conversation))();
  expect(send.mock.calls.map(([, input]) => input.attachment_ids)).toEqual([[]]);
  expect(files()).toEqual([]);
});

test('another message entered while the skills are read stays in the box, and the first one is not sent', async () => {
  const conversation = await open();
  const { send, text, type, said, submit } = conversation;
  const read = await readingSkills(conversation);
  type('先做這個');
  await submit();
  await read();
  expect(send).not.toHaveBeenCalled();
  expect(text()).toBe('先做這個');
  expect(said()).toContain('這次沒有送出');
  await submit();
  expect(send.mock.calls.map(([, input]) => input.body)).toEqual(['先做這個']);
});

test('a file added while the skills are read stays listed, and the message is not sent', async () => {
  const conversation = await open();
  const { send, files, said, add } = conversation;
  const read = await readingSkills(conversation);
  await add('會議.txt');
  await read();
  expect(send).not.toHaveBeenCalled();
  expect(files()).toEqual(['會議.txt']);
  expect(said()).toContain('這次沒有送出');
});

test('after a sign-out no long paste is listed again, whether its conversation was left before or after', async () => {
  const { files, leave, comeBack } = await open();
  await paste(words(4000));
  draftStore.clear();
  leave();
  await comeBack();
  expect(files()).toEqual([]);
  await paste(words(4000));
  expect(files()).toHaveLength(1);
  leave();
  draftStore.clear();
  await comeBack();
  expect(files()).toEqual([]);
});

test('while the Agent works, a long paste becomes a file that goes with the instruction it is queued with', async () => {
  const { upload, send, files, text, said, queued, type, submit } = await open(true);
  expect(said()).toContain('排入');
  expect(await paste(words(4000))).toBe(true);
  expect(files()).toEqual(['貼上的文字.txt']);
  type('照這份做');
  await submit();
  const record = await (upload.mock.results[0]?.value as ReturnType<DmApi['upload']>);
  expect(readQueue(queued()).map(item => [item.typed, item.state, item.files.map(file => file.id)])).toEqual([['照這份做', 'waiting', [record.id]]]);
  // The list is kept as text: what was pasted is not written into it.
  expect(queued()).not.toContain(words(10));
  expect(said()).toContain('附檔 1 個');
  expect(text()).toBe('');
  expect(files()).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});

test('while the Agent works, a long paste with a key in it is refused as well', async () => {
  const { upload, files, said } = await open(true);
  expect(await paste(words(5000) + ' ' + secret)).toBe(true);
  expect(upload).not.toHaveBeenCalled();
  expect(files()).toEqual([]);
  expect(said()).toContain('像是金鑰或密碼，沒有貼上');
});

test('while a message to an Agent is on its way, a long paste becomes a file of the next one and stays when the first arrives', async () => {
  const { upload, send, files, type, submit } = await open();
  const way = onItsWay(send);
  type('整理');
  await submit();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await paste(words(4000))).toBe(true);
  way.arrive();
  await answered();
  expect(files()).toEqual(['貼上的文字.txt']);
  type('再看這份');
  await submit();
  const record = await (upload.mock.results[0]?.value as ReturnType<DmApi['upload']>);
  expect(send.mock.calls.map(([, input]) => [input.body, input.attachment_ids])).toEqual([['整理', []], ['再看這份', [record.id]]]);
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
  const { host, leave, comeBack } = placed(key, <Composer kind={kind} draftKey={key} members={[]} defaultTopic="一般" onSend={onSend}
    files={given ? { seenBy: 'other', upload, discard } : undefined} />);
  return {
    upload, discard, onSend, leave, comeBack,
    text: () => draftStore.get(key),
    type: (typed: string) => { act(() => { draftStore.set(key, typed); }); },
    said: () => host().textContent,
    back: () => { act(() => { press(button(host(), '變回文字')); }); },
    submit: async () => {
      act(() => { host().all(node => node.tagName === 'FORM')[0]?.send('submit'); });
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

test('between people, a long paste is still listed after another conversation was open, and the file it had is dropped', async () => {
  let ids = 0;
  const { upload, discard, onSend, said, leave, comeBack, submit } = people({ upload: file => Promise.resolve(uploaded(`att_${String(++ids)}`, file)) });
  await paste(words(4000));
  leave();
  expect(discard.mock.calls).toEqual([['att_1']]);
  await comeBack();
  expect(said()).toContain('貼上的文字.txt');
  expect(await upload.mock.calls[1]?.[0].text()).toBe(words(4000));
  await submit();
  expect(onSend).toHaveBeenCalledWith('', '一般', ['att_2'], expect.objectContaining({ key: expect.any(String) as string }));
});

test('while a message between people is on its way, a long paste is typed: the files are cleared when it arrives', async () => {
  const { upload, onSend, submit } = people({});
  await paste(words(4000));
  await submit();
  expect(onSend).toHaveBeenCalledWith('', '一般', ['att_1'], expect.objectContaining({ key: expect.any(String) as string }));
  expect(await paste(words(4000))).toBe(false);
  expect(upload).toHaveBeenCalledTimes(1);
});

test('between people, a long paste that comes back while another message is on its way is listed after the answer, which clears the files', async () => {
  const { onSend, said, type, submit, leave, comeBack } = people({});
  const answers: ((sent: boolean) => void)[] = [];
  onSend.mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
  await paste(words(4000));
  await submit();
  leave();
  await comeBack();
  type('先看這個');
  await submit();
  answers[0]?.(false);
  await answered();
  expect(said()).not.toContain('貼上的文字.txt');
  answers[1]?.(true);
  await answered();
  expect(onSend).toHaveBeenCalledTimes(2);
  expect(said()).toContain('貼上的文字.txt');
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
