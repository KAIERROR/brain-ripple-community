import { renderToStaticMarkup } from 'react-dom/server';
import { takeoverRefusedText } from '@brain-ripple/contracts/a2a';
import { expect, test, vi } from 'vitest';

import type { AgentTask } from './agents-api.ts';
import { TaskCard } from './agents-views.tsx';
import { ApiFailure } from './api.ts';
import { httpChatApi } from './chat-api.ts';
import { createMockChat } from './mock-chat.ts';
import { TakeoverButton } from './takeover-button.tsx';
import { WorkspaceNamesContext } from './takeover-note.tsx';
import { offersTakeover, takenOverFrom, takeoverConfirm } from './takeover.ts';

const me = { id: 'usr_mock_me', name: '我' };
const line = (body: string, extra: object = {}) => ({
  kind: 'agent_summary' as const, origin: 'direct' as const, author_id: 'usr_mock_alice', body, deleted_at: null,
  offers_takeover: true as const, ...extra,
});

test('B sees the button on the lines the server marks, also when the text is the Agent\'s detail; the asker never does', () => {
  for (const body of ['Alice 交辦的工作等待中。', '@[公司助理](agt_1) 失敗：整理週報', 'Alice 交辦的工作已取消。']) {
    expect(offersTakeover(line(body), me.id)).toBe(true);
    expect(offersTakeover(line(body), 'usr_mock_alice')).toBe(false);
    expect(offersTakeover(line(body, { offers_takeover: undefined }), me.id)).toBe(false);
  }
  expect(offersTakeover(line('', { deleted_by: 'admin' }), me.id)).toBe(false);
});

test('the button gets only the asker\'s name, so it says nothing about why the work waits', () => {
  const markup = (asker: string) => renderToStaticMarkup(<TakeoverButton asker={asker} onTakeOver={() => Promise.resolve()} />);
  expect(markup('Alice')).toContain('改由我接手');
  expect(markup('Alice')).not.toMatch(/離線|逾時|電腦沒開|原因/u);
});

test('confirm, refusal and the new card use fixed words, and never borrow the asker\'s account', () => {
  expect(takeoverConfirm('Alice')).toBe('改由你接手：會用你的電腦（Brain Bridge）和你自己的 AI 帳號，在這個主題重新交辦。'
    + 'Alice 這件工作會停止，待核准和待決定的卡會作廢。同事接手不借 Alice 的帳號、不帶 Alice 的密鑰、不另收 AI 費。');
  expect(takeoverRefusedText('Alice')).toBe('請 Alice 停止或等 Alice。');
  expect(takenOverFrom('Alice')).toBe('接手自 Alice');
});

test('FAKE server: success rewrites the line for everyone; every refusal is the same 409 TAKEOVER_NOT_ALLOWED', async () => {
  const chat = createMockChat(me);
  const product = (await chat.channels()).find(channel => channel.name === '產品');
  if (!product || !chat.takeOver) throw new Error('mock has no 產品 channel or takeOver');
  const edited: string[] = [];
  chat.connect({ onEvent: event => { if (event.type === 'message.edited') edited.push(event.message.body); }, onStatus: () => undefined, onResync: () => undefined, onUnauthorized: () => undefined });
  const page = await chat.messages(product.id, { topic: '週報' });
  const byBody = (body: string) => {
    const found = page.items.find(item => item.body === body);
    if (!found) throw new Error('no line ' + body);
    return found;
  };
  const offered = page.items.filter(item => offersTakeover(item, me.id)).map(item => item.body);
  expect(offered).toEqual(['Alice 交辦的工作等待中。', '@[公司助理](agt_mock_company) 失敗：整理本週週報', 'Alice 交辦的工作已取消。']);

  const task = await chat.takeOver(product.id, byBody('Alice 交辦的工作等待中。').id);
  expect(task.id).toMatch(/^tsk_/u);
  expect(edited).toEqual(['Alice 交辦的工作已由 我 接手。']);
  const after = (await chat.messages(product.id, { topic: '週報' })).items.filter(item => offersTakeover(item, me.id));
  expect(after).toHaveLength(2);

  const refusals = await Promise.all([
    byBody('Alice 交辦的工作已取消。').id, byBody('Alice 交辦的工作等待中。').id, byBody('@[公司助理](agt_mock_company) 完成：整理上週週報\n重點三項。').id,
    byBody('我 交辦的工作等待中。').id,
  ].map(id => (chat.takeOver ? chat.takeOver(product.id, id) : Promise.resolve(null)).then(() => null, (problem: unknown) => problem)));
  for (const problem of refusals) {
    expect(problem).toBeInstanceOf(ApiFailure);
    expect(problem instanceof ApiFailure && [problem.status, problem.code]).toEqual([409, 'TAKEOVER_NOT_ALLOWED']);
  }
});

const card = {
  id: 'tsk_1', status: 'queued', agent_id: 'agt_pm', summary: null, error_message: null,
  executor: { runtime: 'bridge', bridge_id: null, engine: 'claude', account: 'personal', model_used: null },
  handoff: {
    task: { title: '整理訪談' }, action_level: 'A1', data_level: 'internal',
    entry: { kind: 'channel', channel_id: 'chn_1', topic: '週報', message_id: 'msg_1' },
  },
} as unknown as AgentTask;
const names = {
  member: (id: string) => ({ usr_a: 'Alice', usr_b: 'Bob' } as Record<string, string>)[id],
  channel: (id: string) => id === 'chn_1' ? '產品' : undefined,
};
const shown = (task: Partial<AgentTask>) => renderToStaticMarkup(
  <WorkspaceNamesContext value={names}><TaskCard task={{ ...card, ...task }} agentName="助理" /></WorkspaceNamesContext>);

test('task cards: the new task says whose work it took over, the old one who took it, an ordinary one neither', () => {
  expect(shown({ taken_over_from_user_id: 'usr_a' })).toContain('接手自 Alice');
  const old = shown({ status: 'cancelled', taken_over_by: 'usr_b' });
  expect(old).toContain('Bob 接手了你在 #產品 交辦的工作。原工作已停止，待核准和待決定的卡已作廢。');
  expect(old).not.toContain('接手自');
  const left = shown({ status: 'cancelled', taken_over_by: 'usr_b', handoff: { ...card.handoff, entry: undefined } });
  expect(left).toContain('Bob 接手了你交辦的工作。原工作已停止');
  expect(shown({ taken_over_by: null, taken_over_from_user_id: null })).not.toContain('接手');
  // Someone who has left, or a masked id: no id on the screen.
  expect(shown({ taken_over_from_user_id: 'usr_gone' })).toContain('接手自 同事');
});

test('the real API: the press goes to the take-over route with an empty body, and a 409 keeps its code', async () => {
  const fetcher = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(
    { error: { code: 'TAKEOVER_NOT_ALLOWED', message: '這件工作現在不能接手。' } }, { status: 409 })));
  vi.stubGlobal('fetch', fetcher);
  try {
    const problem: unknown = await httpChatApi.takeOver?.('chn_1', 'msg_1').then(() => null, (thrown: unknown) => thrown);
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect([url, init?.method, init?.body]).toEqual(['/api/channels/chn_1/messages/msg_1/take-over', 'POST', '{}']);
    expect(problem instanceof ApiFailure && [problem.status, problem.code]).toEqual([409, 'TAKEOVER_NOT_ALLOWED']);
  } finally {
    vi.unstubAllGlobals();
  }
});
