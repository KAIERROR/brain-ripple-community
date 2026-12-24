// The cards of prepared changes: what is on them, and what a press, a double press, a held Enter and an old card do. On a
// fake DOM (agent-thread/fake-dom.ts); a real browser is in e2e/change-drafts.spec.ts. FAKE people, channels and answers.
import type { Tier } from '@brain-ripple/contracts/members';
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { button, enter, installFakeDom, press } from './agent-thread/fake-dom.ts';
import type { FakeElement } from './agent-thread/fake-dom.ts';
import { ApiFailure } from './api.ts';
import type { ChangeDraftApplied, ChangeDraftEnded, ChangeDraftList, ChangeDraftsApi, ChangeDraftView } from './change-drafts-api.ts';
import { httpChangeDraftsApi } from './change-drafts-api.ts';

const human = vi.hoisted(() => ({
  pressed: vi.fn<(action: string, event: unknown) => Promise<void>>(),
  signed: vi.fn<(action: string, about: unknown, event: unknown) => Promise<string | undefined>>(),
  waits: vi.fn<(waiting: boolean | string) => void>(),
}));
vi.mock('./human-press.ts', () => ({ pressedByHuman: human.pressed, signedByHuman: human.signed, useProofNeededCheck: human.waits }));

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { ChangeDraftItems, ChangeDraftNotice, useChangeDrafts, settleMs, unsureText } = await import('./change-drafts.tsx');

const now = Date.parse('2026-12-21T02:00:00.000Z');
const id = (letter: string) => 'chd_' + letter.repeat(32);
const staff = 'agt_staff';
const proof = 'P'.repeat(86);
const base = {
  agent_id: staff, status: 'open' as const, created_at: '2026-12-21T01:59:00.000Z', expires_at: '2026-12-22T01:59:00.000Z',
  version: '1'.repeat(64),
};
const person = { id: 'usr_pei', name: '佩君（假資料）', departments: ['客服部'], email: 'pei@example.test' };
type Of<Kind extends ChangeDraftView['kind']> = Extract<ChangeDraftView, { kind: Kind }>;
const tierCard: Of<'tier'> = {
  ...base, id: id('a'), kind: 'tier', subject: person, from_tier: 'outer', to_tier: 'inner',
  max_level_before: 'internal', max_level_after: 'confidential', channels_left: 0,
};
const channelCard: Of<'channel'> = {
  ...base, id: id('b'), kind: 'channel', subject: { id: 'usr_pei', name: '佩君（假資料）', departments: [], id_end: '7f3a' },
  channel: { id: 'chn_a', name: 'A 客戶專案', private: true, level: 'internal' },
  past_messages: true, past_files: true, folders: ['合約', '報價'], shared_docs: true,
};
const inviteCard: Of<'invite'> = {
  ...base, id: id('c'), kind: 'invite', email: 'new@example.test', tier: 'guest', channels: [], valid_days: 7, outside_domain: false,
};
const listed = (items: ChangeDraftView[], ended: ChangeDraftEnded[] = []): ChangeDraftList => ({ items, ended });

let box: FakeElement;
let close = () => { /* set by open */ };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  human.pressed.mockReset().mockResolvedValue(undefined);
  human.signed.mockReset().mockResolvedValue(proof);
  human.waits.mockReset();
});
afterEach(() => { act(() => { close(); }); vi.unstubAllGlobals(); vi.useRealTimers(); });
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function Conversation({ api, tier, agentId, seen }: { api: ChangeDraftsApi | undefined; tier: Tier; agentId: string; seen: number }) {
  const drafts = useChangeDrafts({ api, me: 'usr_me', tier, agentId, seen });
  return <ol data-on={String(drafts.on)}><ChangeDraftItems drafts={drafts} settings={undefined} /></ol>;
}

function fakeApi(list: ChangeDraftsApi['list']) {
  return {
    list: vi.fn(list),
    apply: vi.fn<ChangeDraftsApi['apply']>(draftId => Promise.resolve({ id: draftId, status: 'applied' })),
    cancel: vi.fn<ChangeDraftsApi['cancel']>(() => Promise.resolve()),
  };
}
/** The conversation, with the cards on screen long enough to be pressed unless `fresh`. */
async function open(api: ChangeDraftsApi | undefined, { tier = 'core', agentId = staff, fresh = false }: { tier?: Tier; agentId?: string; fresh?: boolean } = {}) {
  box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); };
  const show = async (seen: number) => {
    act(() => { root.render(<Conversation api={api} tier={tier} agentId={agentId} seen={seen} />); });
    await wait();
  };
  await show(0);
  if (!fresh) await wait(settleMs);
  return { newMessage: () => show(1) };
}
const cards = () => box.all(node => node.tagName === 'ARTICLE');
const rows = () => box.all(node => node.tagName === 'DD').map(node => node.textContent);
const warned = () => box.all(node => node.getAttribute('class') === 'warn-row').map(node => node.textContent);
const alerts = () => box.all(node => node.getAttribute('role') === 'alert').map(node => node.textContent);
const pressOn = async (text: string) => { act(() => { press(button(box, text)); }); await wait(); };

test('a tier card says who, from what to what, and what the person will be able to see', async () => {
  await open(fakeApi(() => Promise.resolve(listed([tierCard]))));
  expect(cards().map(card => card.getAttribute('aria-label'))).toEqual(['確認卡：把 佩君（假資料） 改成「主管」']);
  expect(rows().slice(0, 3)).toEqual(['佩君（假資料）・客服部・pei@example.test', '從「同事」改成「主管」', '最高從「內部」資料變成「機密」資料']);
  expect(warned()).toEqual([]);
  expect(box.textContent).toContain('按「確認」才會生效');
});

test('channels that the person will have to leave are marked on the card', async () => {
  await open(fakeApi(() => Promise.resolve(listed([{ ...tierCard, from_tier: 'inner', to_tier: 'outer', channels_left: 2 }]))));
  expect(warned()).toEqual([expect.stringContaining('2 個頻道') as string]);
});

test('a channel card names everything from the past that opens too', async () => {
  await open(fakeApi(() => Promise.resolve(listed([channelCard]))), { tier: 'inner' });
  expect(rows().slice(0, 5)).toEqual(['佩君（假資料）・沒有部門・帳號末碼 7f3a', '# A 客戶專案・私人頻道・內部',
    '以前的訊息、以前的檔案、分享到這裡的文件、之後的新內容', '「合約」、「報價」', '不變']);
});

test('an invitation outside the company domain is marked, one inside is not', async () => {
  let outside = true;
  const { newMessage } = await open(fakeApi(() => Promise.resolve(listed([{ ...inviteCard, outside_domain: outside }]))));
  expect(warned()).toEqual([expect.stringContaining('不是你公司網域的信箱') as string]);
  expect(box.textContent).toContain('new@example.test');
  outside = false;
  await newMessage();
  expect(warned()).toEqual([]);
});

test('for the first half second a new card cannot be confirmed; 取消 is the first button', async () => {
  const api = fakeApi(() => Promise.resolve(listed([tierCard])));
  await open(api, { fresh: true });
  expect(box.all(node => node.tagName === 'BUTTON').map(node => node.textContent)).toEqual(['取消', '確認']);
  await wait(settleMs - 1);
  await pressOn('確認');
  expect(api.apply).not.toHaveBeenCalled();
  await wait(1);
  await pressOn('確認');
  expect(api.apply).toHaveBeenCalledExactlyOnceWith(tierCard.id, tierCard.version, proof);
  expect(box.textContent).toContain('已生效');
  expect(box.all(node => node.tagName === 'BUTTON')).toEqual([]);
});

test('an Enter key that is held down presses nothing on a card', async () => {
  const api = fakeApi(() => Promise.resolve(listed([tierCard])));
  await open(api);
  for (const text of ['確認', '取消']) {
    button(box, text).focus();
    act(() => { enter(page, { repeat: true }); });
    await wait();
  }
  expect(human.pressed).not.toHaveBeenCalled();
  expect(api.apply).not.toHaveBeenCalled();
  expect(api.cancel).not.toHaveBeenCalled();
});

test('two presses in a row send one request', async () => {
  let answer: (done: ChangeDraftApplied) => void = () => { /* set by apply */ };
  const api = { ...fakeApi(() => Promise.resolve(listed([tierCard]))),
    apply: vi.fn(() => new Promise<ChangeDraftApplied>(resolve => { answer = resolve; })) };
  await open(api);
  const confirm = button(box, '確認');
  act(() => { press(confirm); press(confirm); });
  await wait();
  act(() => { press(confirm); });
  await wait();
  expect(api.apply).toHaveBeenCalledTimes(1);
  answer({ id: tierCard.id, status: 'applied' });
  await wait();
  expect(box.textContent).toContain('已生效');
});

test('確認 is signed for this card and the proof goes with it; 取消 needs no signature', async () => {
  // Cards are drawn oldest first, so the newer one is the second.
  const other = { ...tierCard, id: id('b'), created_at: '2026-12-21T02:00:00.000Z' };
  const api = fakeApi(() => Promise.resolve(listed([tierCard, other])));
  await open(api);
  const second = cards()[1];
  if (!second) throw new Error('two cards are drawn');
  act(() => { press(button(second, '確認')); });
  await wait();
  expect(human.signed.mock.calls.map(([action, about]) => [action, about])).toEqual([
    ['approve', { kind: 'change_draft', id: other.id, answer: 'apply', issued_at: other.created_at }],
  ]);
  expect(api.apply).toHaveBeenCalledExactlyOnceWith(other.id, other.version, proof);
  await pressOn('取消');
  expect(human.signed).toHaveBeenCalledTimes(1);
  expect(human.pressed.mock.calls.map(([action]) => action)).toEqual(['reject']);
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith(tierCard.id);
});

test('a press that the desktop app does not take as a person sends nothing', async () => {
  human.pressed.mockRejectedValue(new Error('這個點擊不是真人操作，已拒絕。'));
  human.signed.mockRejectedValue(new Error('這個點擊不是真人操作，已拒絕。'));
  const api = fakeApi(() => Promise.resolve(listed([tierCard])));
  await open(api);
  await pressOn('確認');
  await pressOn('取消');
  expect(human.signed.mock.calls.map(([action]) => action)).toEqual(['approve']);
  expect(human.pressed.mock.calls.map(([action]) => action)).toEqual(['reject']);
  expect(api.apply).not.toHaveBeenCalled();
  expect(api.cancel).not.toHaveBeenCalled();
  expect(alerts()).toEqual(['這個點擊不是真人操作，已拒絕。']);
});

test('a card that changed is drawn again with the reason, and waits half a second before it can be confirmed', async () => {
  const changed = { ...tierCard, version: '2'.repeat(64), channels_left: 1 };
  let current = tierCard;
  const api = fakeApi(() => Promise.resolve(listed([current])));
  api.apply.mockImplementationOnce(() => {
    current = changed;
    return Promise.reject(new ApiFailure(409, { 409: '資料已經變了，沒有套用。' }));
  });
  await open(api);
  await pressOn('確認');
  expect(alerts()).toEqual(['資料已經變了，沒有套用。']);
  expect(warned()).toEqual([expect.stringContaining('1 個頻道') as string]);
  await pressOn('確認');
  expect(api.apply).toHaveBeenCalledTimes(1);
  await wait(settleMs);
  await pressOn('確認');
  expect(api.apply).toHaveBeenLastCalledWith(tierCard.id, changed.version, proof);
});

test('a card that the server closed stays as text with the reason and without buttons', async () => {
  let items: ChangeDraftView[] = [tierCard];
  const api = fakeApi(() => Promise.resolve(listed(items)));
  api.apply.mockImplementationOnce(() => { items = []; return Promise.reject(new ApiFailure(409, { 409: '這張卡已經失效。' })); });
  await open(api);
  await pressOn('確認');
  expect(alerts()).toEqual(['這張卡已經失效。']);
  expect(box.all(node => node.tagName === 'BUTTON')).toEqual([]);
});

test('no answer to a press is said as not known, never as done or as failed', async () => {
  let items: ChangeDraftView[] = [tierCard];
  const api = fakeApi(() => Promise.resolve(listed(items)));
  api.apply.mockImplementationOnce(() => { items = []; return Promise.reject(new TypeError('Failed to fetch')); });
  await open(api);
  await pressOn('確認');
  expect(alerts()).toEqual([unsureText]);
  expect(box.textContent).toContain('結果不明');
  expect(box.textContent).not.toContain('已生效');
});

test('取消 closes the card, also when an older list still has it', async () => {
  const api = fakeApi(() => Promise.resolve(listed([tierCard])));
  await open(api);
  await pressOn('取消');
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith(tierCard.id);
  expect(box.textContent).toContain('已取消，沒有任何變更。');
  expect(box.all(node => node.tagName === 'BUTTON')).toEqual([]);
});

test('past its time a card on the screen loses its buttons and says that nothing was applied', async () => {
  const api = fakeApi(() => Promise.resolve(listed([{ ...tierCard, expires_at: new Date(now + 60_000).toISOString() }])));
  await open(api);
  expect(button(box, '確認').disabled).toBe(false);
  expect(human.waits).toHaveBeenLastCalledWith(true);
  await wait(90_000);
  expect(box.textContent).toContain('這張卡已過期，沒有套用。');
  expect(human.waits).toHaveBeenLastCalledWith(false);
  expect(box.all(node => node.tagName === 'BUTTON')).toEqual([]);
});

test('one that ended without a press is still told after the page was opened again', async () => {
  const ended = { agent_id: staff, created_at: '2026-12-20T01:00:00.000Z', ended_at: '2026-12-21T01:00:00.000Z' };
  await open(fakeApi(() => Promise.resolve(listed([], [
    { ...ended, id: id('d'), kind: 'tier', status: 'expired' }, { ...ended, id: id('e'), kind: 'channel', status: 'void' },
  ]))));
  const lines = box.all(node => node.tagName === 'LI').map(node => node.textContent);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain('「改身分」確認卡已過期，沒有套用');
  expect(lines[1]).toContain('「加進頻道」確認卡已作廢，因為人員或頻道的資料後來變了，沒有套用');
});

test('the link of an invitation is shown once, to the person who pressed, and is gone with the page', async () => {
  let items: ChangeDraftView[] = [inviteCard];
  const api = fakeApi(() => Promise.resolve(listed(items)));
  api.apply.mockImplementationOnce(draftId => {
    items = [];
    return Promise.resolve({ id: draftId, status: 'applied', invite_url: 'https://app.example.test/invite/inv_fake' });
  });
  await open(api);
  expect(box.textContent).not.toContain('/invite/');
  await pressOn('確認');
  expect(box.textContent).toContain('https://app.example.test/invite/inv_fake');
  expect(button(box, '複製邀請連結').disabled).toBe(false);
  act(() => { close(); });
  await open(api);
  expect(box.textContent).not.toContain('/invite/');
});

test('cards of another Agent are never shown in this conversation', async () => {
  await open(fakeApi(() => Promise.resolve(listed([{ ...tierCard, agent_id: 'agt_other' }]))));
  expect(box.textContent).toBe('');
});

test('a colleague or a guest never asks for cards, and neither does a conversation without them', async () => {
  const api = fakeApi(() => Promise.resolve(listed([tierCard])));
  for (const tier of ['outer', 'guest'] as const) {
    await open(api, { tier });
    act(() => { close(); });
  }
  expect(api.list).not.toHaveBeenCalled();
  await open(undefined);
  expect(box.textContent).toBe('');
});

test('a new message reads the cards again; a server without them is asked once', async () => {
  let items: ChangeDraftView[] = [];
  const api = fakeApi(() => Promise.resolve(listed(items)));
  const { newMessage } = await open(api);
  expect(cards()).toEqual([]);
  items = [tierCard];
  await newMessage();
  expect(cards()).toHaveLength(1);
  act(() => { close(); });

  const without = fakeApi(() => Promise.resolve(null));
  const later = await open(without);
  await later.newMessage();
  await wait(5 * 60_000);
  expect(without.list).toHaveBeenCalledTimes(1);
  expect(box.textContent).toBe('');
});

test('a list that cannot be read is said, and can be read again', async () => {
  const api = fakeApi(() => Promise.resolve(listed([tierCard])));
  api.list.mockRejectedValueOnce(new ApiFailure(500));
  await open(api);
  expect(alerts()[0]).toContain('讀不到要你確認的卡片。');
  await pressOn('再試一次');
  expect(alerts()).toEqual([]);
  expect(cards()).toHaveLength(1);
});

test('where the names go is said until the person closes it', async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } });
  const show = (me: string) => {
    box = page.createElement('div');
    page.body.appendChild(box);
    const root = createRoot(box as unknown as Element);
    close = () => { root.unmount(); };
    act(() => { root.render(<ChangeDraftNotice me={me} />); });
  };
  show('usr_me');
  expect(box.textContent).toContain('會送到你自己接的 AI 帳號');
  await pressOn('知道了');
  expect(box.textContent).toBe('');
  act(() => { close(); });
  show('usr_me');
  expect(box.textContent).toBe('');
  act(() => { close(); });
  show('usr_else');
  expect(box.textContent).toContain('會送到你自己接的 AI 帳號');
});

test('the client sends the version it read, passes on the words of the server, and takes 404 on the list as switched off', async () => {
  const asked: { path: string; method: string | undefined; body: unknown }[] = [];
  let answer = () => new Response(null, { status: 404 });
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    asked.push({ path, method: init.method, body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined });
    return Promise.resolve(answer());
  });
  await expect(httpChangeDraftsApi.list()).resolves.toBeNull();
  answer = () => Response.json(listed([tierCard, channelCard, inviteCard]));
  await expect(httpChangeDraftsApi.list()).resolves.toEqual(listed([tierCard, channelCard, inviteCard]));
  answer = () => Response.json({ error: { code: 'CONFLICT', message: '資料已經變了，沒有套用。' } }, { status: 409 });
  await expect(httpChangeDraftsApi.apply(tierCard.id, tierCard.version)).rejects.toThrow('資料已經變了，沒有套用。');
  await expect(httpChangeDraftsApi.apply(tierCard.id, tierCard.version, proof)).rejects.toThrow('資料已經變了，沒有套用。');
  answer = () => new Response(null, { status: 204 });
  await httpChangeDraftsApi.cancel(tierCard.id);
  expect(asked.slice(2)).toEqual([
    { path: `/api/change-drafts/${tierCard.id}/apply`, method: 'POST', body: { version: tierCard.version } },
    { path: `/api/change-drafts/${tierCard.id}/apply`, method: 'POST', body: { version: tierCard.version, desktop_proof: proof } },
    { path: `/api/change-drafts/${tierCard.id}/cancel`, method: 'POST', body: {} },
  ]);
});
