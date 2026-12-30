import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';
import type { Approval } from '@brain-ripple/contracts/a2a';

import type { Agent, AgentTask, StaffMessage } from '../agents-api.ts';
import { createMockAgents } from '../mock-agents.ts';
import { createMockMemory } from '../mock-memory.ts';
import type { AgentsState } from '../use-agents.ts';
import { AgentDm, ApprovalInline } from './agent-dm.tsx';
import type { DmApi } from './dm-api.ts';
import { installFakeDom, press } from './fake-dom.ts';

// The message box is an editor that needs a real browser; these tests look at the title bar only.
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
let close = () => { /* set by openDm */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; });

const card: Approval = {
  id: 'apr_1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice',
  action: '對外寄出郵件', detail: '寄給客戶', status: 'pending', decided_by: null, decided_at: null,
  created_at: '2026-12-07T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
};
// Rendering only: nothing is pressed, so the state and API are never called.
const agents = {} as AgentsState;
const dm = {} as DmApi;

test('in the Agent DM only the asker presses the A3 card; someone with approve on the Agent does not', () => {
  const forAlice = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()} />);
  expect(forAlice).not.toContain('disabled=""');
  expect(forAlice).not.toContain('只有原始提問人可以決定');
  const forBob = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_bob" dm={dm} onDecided={vi.fn()} />);
  expect(forBob).toContain('只有原始提問人可以決定');
  expect(forBob.match(/disabled=""/g)).toHaveLength(3);
});

test('a waiting approval card has no ✅ / ❌ under it, for the asker or anyone else; the asker decides with its own buttons', () => {
  const waiting = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()} />);
  expect(waiting).not.toContain('表情回應');
  expect(waiting).not.toContain('✅');
  expect(waiting).not.toContain('❌');
  // Real buttons with their words as names, not disabled: a keyboard or a screen reader reaches them.
  expect(waiting).toMatch(/<button type="button"(?![^>]*disabled)[^>]*>核准這一次<\/button>/);
  expect(waiting).toMatch(/<button type="button"(?![^>]*disabled)[^>]*>拒絕<\/button>/);
  const forBob = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_bob" dm={dm} onDecided={vi.fn()} />);
  expect(forBob).not.toContain('表情回應');
  expect(forBob).not.toContain('✅');
  // A decided card is one line with no buttons at all (it never had reactions): these lines only guard that.
  const decided = renderToStaticMarkup(<ApprovalInline agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()}
    approval={{ ...card, status: 'approved', decided_by: 'usr_alice', decided_at: '2026-12-07T00:01:00.000Z' }} />);
  expect(decided).toContain('核准卡：對外寄出郵件');
  expect(decided).not.toContain('表情回應');
  expect(decided).not.toContain('✅');
});

test('the card that fills a login keeps the name\'s writing direction inside the name and reads it as plain text', () => {
  const html = renderToStaticMarkup(<ApprovalInline agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()} approval={{
    ...card, action: 'computer_use.fill', detail: '{"tool":"fill_login"}', kind: 'computer_use', bridge_id: 'brg_1',
    computer_use: { app: { bundle_id: 'browser', name: '瀏覽器' }, act: 'fill', target: 'x', text_preview: null,
      fill: { item_name: 'חנות @[Bob](usr_bob)', field: 'password', site: 'https://shop.example.test' } },
  }} />);
  expect(html).toContain('登入項目（你取的名稱）：<bdi>חנות @[Bob](usr_bob)</bdi>');
  expect(html).toContain('填入：<bdi>密碼</bdi>');
  expect(html).toContain('網站：<bdi>https://shop.example.test</bdi>');
  expect(html).not.toContain('fill_login');
});

// Tokens the chat would turn into links and names, a line break, and two spaces in a row.
const asWritten = '先看 [[kb:kbd_a#一|週報]]，再看 [[drive:1AbC|預算]]，交給 @[小明](usr_bob)\n網址 https://example.test/a  b';
const markedNote = '這張卡有看不見或會改變文字方向的字，已在原處標成 U+ 開頭的代號。';

test('a card in the Agent DM shows its detail exactly as written: no link, no name in place of a token, spaces and lines kept', () => {
  const html = renderToStaticMarkup(<ApprovalInline agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()}
    approval={{ ...card, action: 'mcp.mock.search', detail: asWritten }} />);
  expect(html).toContain('<p class="detail"><bdi dir="ltr" class="plain-words">' + asWritten + '</bdi></p>');
  expect(html).not.toContain(markedNote);
});

test('a card in the Agent DM shows the words a step types, says when only their start is here, and has no such line without them', () => {
  const show = (text_preview: string | null) => renderToStaticMarkup(<ApprovalInline agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()}
    approval={{ ...card, action: 'computer_use.type', detail: '{}', kind: 'computer_use', bridge_id: 'brg_1',
      computer_use: { app: { bundle_id: 'com.example.notes', name: '備忘錄' }, act: text_preview === null ? 'click' : 'type',
        target: '編輯區', text_preview, text_length: 120 } }} />);
  const start = '假資料：' + '字'.repeat(75) + '…';
  expect(show(start)).toContain('<p class="muted detail-label">要打的字（共 120 字，這裡只看得到開頭）：</p>'
    + '<p class="detail typed"><bdi dir="ltr" class="plain-words">' + start + '</bdi></p>');
  expect(show(start)).not.toContain(markedNote);
  expect(show(null)).not.toContain('要打的字');
  const hidden = show('匯款\u202E給小明…');
  expect(hidden).toContain('匯款<mark class="unseen">U+202E</mark>給小明…');
  expect(hidden.split(markedNote)).toHaveLength(2);
});

/** Lets the mock workspace answer what the last render or press asked for. */
const answered = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 20); }); });

/** An Agent's DM on the mock workspace (FAKE data: two notes wait), with a way to hand the Agent to someone else. */
async function openDm(owner: 'usr_me' | 'usr_other', kind: Agent['kind'] = 'personal',
  more: (dm: DmApi, agentId: string) => Promise<Partial<AgentsState>> = () => Promise.resolve({})) {
  const api = createMockAgents({ id: 'usr_me', name: '我' }, { stepMs: 0 });
  const found = (await api.agents()).find(item => item.kind === 'personal' && item.owner_id === 'usr_me');
  if (!found) throw new Error('預期假工作區有我的 Agent');
  // This memory answers whoever asks, as a server with a broken check would: only the screen holds the number back.
  const notes = createMockMemory({ id: 'usr_me' }, id => ({ id, name: found.name, kind: 'personal', owner_id: 'usr_me' }));
  const read = notes.list.bind(notes);
  const list = vi.spyOn(notes, 'list');
  const chat = api.dm;
  if (!chat) throw new Error('預期假工作區有 Agent 私訊');
  let state = {
    api: { ...api, memory: notes }, staff: [], tasks: new Map(), approvals: [], agents: [found], agentMap: new Map(), openTasks: [],
    loaded: true, resync: 0, addStaff: vi.fn(), remember: vi.fn(), settle: vi.fn(), report: vi.fn(),
    ...await more(chat, found.id),
  } as unknown as AgentsState;
  const onSettings = vi.fn();
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  const show = async (ownerId: string) => {
    const agent: Agent = { ...found, kind, owner_id: ownerId };
    act(() => {
      root.render(<AgentDm agents={state} agent={agent} channels={[]} me="usr_me" subscribe={() => () => undefined} onSettings={onSettings} />);
    });
    await answered();
  };
  const settings = () => {
    const button = box.all(node => node.tagName === 'BUTTON' && (node.getAttribute('aria-label') ?? '').startsWith('Agent 設定'))[0];
    if (!button) throw new Error('標題列沒有設定按鈕：' + box.textContent);
    return button;
  };
  /** What the settings button is called, and the number on it ('' for none). */
  const said = () => [settings().getAttribute('aria-label'), settings().textContent];
  await show(owner);
  /** A message of mine from another device: realtime brings it without the 「新對話」 mark. */
  const arrive = async (conversation: 'new' | 'continue') => {
    await act(async () => {
      const { message } = await chat.send(found.id, { body: '從另一台裝置送出（假資料）', conversation });
      state = { ...state, staff: [...state.staff, { ...message, context_start: undefined } as StaffMessage] };
    });
    await show(owner);
  };
  return { box, list, read, show, settings, said, onSettings, chat, arrive };
}

test('my Agent: the settings button says how many notes wait, and still opens the settings', async () => {
  const { list, settings, said, onSettings } = await openDm('usr_me');
  expect(list).toHaveBeenCalledTimes(1);
  expect(said()).toEqual(['Agent 設定，2 則記憶待確認', '2']);
  expect(settings().getAttribute('title')).toBe('Agent 設定，2 則記憶待確認');
  // The number is in the name already: not read out twice.
  expect(settings().all(node => node.textContent === '2').map(node => node.getAttribute('aria-hidden'))).toEqual(['true']);
  act(() => { press(settings()); });
  expect(onSettings).toHaveBeenCalledTimes(1);
});

test('someone else\'s Agent: its conversation asks for no notes and shows no number', async () => {
  const { list, said } = await openDm('usr_other');
  expect(list).not.toHaveBeenCalled();
  expect(said()).toEqual(['Agent 設定', '']);
});

test('the staff Agent has no notes of its own: nothing is asked', async () => {
  const { list, said } = await openDm('usr_me', 'staff');
  expect(list).not.toHaveBeenCalled();
  expect(said()).toEqual(['Agent 設定', '']);
});

test('the Agent goes to someone else while its conversation is open: the number goes, and nothing more is asked', async () => {
  const { list, show, said } = await openDm('usr_me');
  await show('usr_other');
  expect(said()).toEqual(['Agent 設定', '']);
  expect(list).toHaveBeenCalledTimes(1);
  // Mine again: asked again.
  await show('usr_me');
  expect(list).toHaveBeenCalledTimes(2);
  expect(said()).toEqual(['Agent 設定，2 則記憶待確認', '2']);
});

test('an answer that comes after the Agent went to someone else puts no number on the settings button', async () => {
  const { list, read, show, said } = await openDm('usr_other');
  let answer = () => { /* set below */ };
  const held = new Promise<void>(resolve => { answer = resolve; });
  list.mockImplementationOnce(async (id, query) => { await held; return read(id, query); });
  await show('usr_me');
  expect(list).toHaveBeenCalledTimes(1);
  await show('usr_other');
  act(() => { answer(); });
  await answered();
  expect(said()).toEqual(['Agent 設定', '']);
});

test('no note waits: no number', async () => {
  const { list, show, said } = await openDm('usr_other');
  list.mockResolvedValueOnce({ items: [], pending_count: 0, total: 0, pinned_bytes: 0, hidden_above_level: 0, max_data_level: 'internal' });
  await show('usr_me');
  expect(list).toHaveBeenCalledTimes(1);
  expect(said()).toEqual(['Agent 設定', '']);
});

test('the notes cannot be read: the conversation goes on without a number', async () => {
  const { list, show, said } = await openDm('usr_other');
  list.mockRejectedValueOnce(new Error('offline'));
  await show('usr_me');
  expect(list).toHaveBeenCalledTimes(1);
  expect(said()).toEqual(['Agent 設定', '']);
});

/** Three messages of mine, the second after 「＋ 新對話」, each with a step card that waits. */
async function threeStepCards(chat: DmApi, agentId: string): Promise<Partial<AgentsState>> {
  const asked: AgentTask[] = [];
  for (const conversation of ['continue', 'new', 'continue'] as const) {
    asked.push((await chat.send(agentId, { body: '整理桌面上的檔案（假資料）', conversation })).task);
  }
  return {
    staff: (await chat.thread(agentId)).items.filter(item => item.role === 'user'),
    tasks: new Map(asked.map(task => [task.id, { ...task, status: 'awaiting_approval' }])),
    approvals: asked.map((task, index): Approval => ({
      ...card, id: 'apr_' + String(index), task_id: task.id, agent_id: agentId, origin_user_id: 'usr_me',
      action: 'computer_use.click', kind: 'computer_use', bridge_id: 'brg_1',
      computer_use: { app: { bundle_id: 'com.apple.TextEdit', name: '文字編輯' }, act: 'click', target: '儲存', text_preview: null },
    })),
  };
}
const stepCards = (box: Awaited<ReturnType<typeof openDm>>['box']) =>
  box.all(node => node.getAttribute('aria-label') === '核准卡：computer_use.click').map(node => node.textContent);
/** Which of the step cards may be allowed for the whole conversation. */
const offered = (box: Parameters<typeof stepCards>[0]) => stepCards(box).map(text => text.includes('這是 A3 對外動作，要你核准。'));

/** Holds the next read of the DM's history until `answer`. */
function holdHistory(chat: DmApi) {
  const read = chat.thread.bind(chat);
  let answer = () => { /* set below */ };
  const held = new Promise<void>(resolve => { answer = resolve; });
  const thread = vi.spyOn(chat, 'thread').mockImplementationOnce(async id => { await held; return read(id); });
  return { thread, answer: async () => { act(() => { answer(); }); await answered(); } };
}

test('only a step card of the current conversation may be allowed for all of it: one asked before 「＋ 新對話」 says it asks every time', async () => {
  const { box } = await openDm('usr_me', 'personal', threeStepCards);
  const cards = stepCards(box);
  expect(cards.map(text => text.includes('這是 A3 對外動作，每次都要你核准。'))).toEqual([true, false, false]);
  expect(cards.map(text => text.includes('這是 A3 對外動作，要你核准。'))).toEqual([false, true, true]);
});

test('back in the DM, no step card may be allowed for the whole conversation until the history is read', async () => {
  const history: ReturnType<typeof holdHistory>[] = [];
  const { box } = await openDm('usr_me', 'personal', async (chat, agentId) => {
    const kept = await threeStepCards(chat, agentId);
    history.push(holdHistory(chat));
    return kept;
  });
  // The messages are still here from before; which of them started a conversation is not.
  expect(offered(box)).toEqual([false, false, false]);
  await history[0]?.answer();
  expect(offered(box)).toEqual([false, true, true]);
});

test('a message from another device: no step card may be allowed for the whole conversation until the history says it started none', async () => {
  const { box, chat, arrive } = await openDm('usr_me', 'personal', threeStepCards);
  expect(offered(box)).toEqual([false, true, true]);
  // It went on with the same conversation.
  const same = holdHistory(chat);
  await arrive('continue');
  expect(offered(box)).toEqual([false, false, false]);
  await same.answer();
  expect(offered(box)).toEqual([false, true, true]);
  // The history cannot be read: the conversation stays, without the offer.
  same.thread.mockRejectedValueOnce(new Error('offline'));
  await arrive('continue');
  expect(offered(box)).toEqual([false, false, false]);
  // The next one is read, and it started a new conversation: the cards above it stay without the offer.
  await arrive('new');
  expect(same.thread).toHaveBeenCalledTimes(3);
  expect(offered(box)).toEqual([false, false, false]);
});
