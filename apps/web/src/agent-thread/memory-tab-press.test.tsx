// What pressing, typing and Enter do in the 記憶 tab, on a fake DOM (fake-dom.ts); the same flow in a real browser is
// e2e/agent-memory.spec.ts. FAKE data from mock-memory.ts, whose search also leaves out the pending notes that do not
// match, as the server's does.
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ApiFailure } from '../api.ts';
import { createMockMemory } from '../mock-memory.ts';
import { button, enter, installFakeDom, press, typeIn } from './fake-dom.ts';
import type { FakeElement } from './fake-dom.ts';
import type { MemoryApi } from './memory-api.ts';
import { memoryMessages } from './memory-api.ts';
import { deniedText, MemoryTab } from './memory-tab.tsx';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');

const quote = '下週三前回覆廠商報價（假資料）';
const friday = '客戶偏好週五下午開會（假資料）';
const agentId = 'agt_1';
let box: FakeElement;
let close = () => { /* set by open */ };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { act(() => { close(); }); vi.useRealTimers(); });

/** Lets requests answer and timers up to `ms` run. */
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Past the pause after a press (and the search's own). */
const settle = () => wait(1000);

async function open(change: (api: MemoryApi) => Partial<MemoryApi> = () => ({})) {
  const agent = { id: agentId, name: '研究助理', kind: 'personal', owner_id: 'usr_me' };
  const real = createMockMemory({ id: 'usr_me' }, () => agent);
  const api = { ...real, ...change(real) };
  const calls = { list: vi.spyOn(api, 'list'), confirm: vi.spyOn(api, 'confirm'), reject: vi.spyOn(api, 'reject') };
  const onPending = vi.fn();
  box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); };
  act(() => { root.render(<MemoryTab agentId={agentId} api={api} onPending={onPending} onUnauthorized={vi.fn()} />); });
  await wait();
  return { agent, api, calls, onPending };
}
const cards = () => box.all(node => node.tagName === 'FORM' && node.getAttribute('aria-label') === '待確認的記憶');
const cardTexts = () => cards().map(card => card.all(node => node.getAttribute('class') === 'memory-body')[0]?.textContent);
const search = () => {
  const found = box.all(node => node.getAttribute('aria-label') === '搜尋記憶')[0];
  if (!found) throw new Error('找不到搜尋框');
  return found;
};
const said = () => box.all(node => node.getAttribute('role') === 'status').map(node => node.textContent);
const pressIn = (text: string, nth = 0) => { act(() => { press(button(box, text, nth)); }); };
const heading = (text: string) => {
  expect(page.activeElement.tagName).toBe('H2');
  expect(page.activeElement.textContent).toBe(text);
};

test('拒絕 only rejects, 存下來 only confirms, and Enter on opening is 拒絕', async () => {
  const { calls } = await open();
  expect(cardTexts()).toEqual([quote, friday]);
  expect(page.activeElement).toBe(button(box, '拒絕（預設）'));
  act(() => { enter(page); });
  await settle();
  expect(calls.reject).toHaveBeenCalledTimes(1);
  expect(calls.confirm).not.toHaveBeenCalled();
  expect(cardTexts()).toEqual([friday]);

  pressIn('存下來');
  await settle();
  expect(calls.confirm).toHaveBeenCalledTimes(1);
  expect(calls.reject).toHaveBeenCalledTimes(1);
  expect(cards()).toHaveLength(0);
  expect(box.textContent).toContain(friday);
  expect(box.textContent).not.toContain(quote);
});

test('search, clear, Enter: nothing is rejected and the focus stays in the search box', async () => {
  const { calls, onPending } = await open();
  for (const words of ['試用回饋', '']) {
    act(() => { typeIn(search(), words); });
    await settle();
    // The waiting notes do not follow the search: every card stays, and both numbers match the cards.
    expect(cardTexts()).toEqual([quote, friday]);
    expect(box.textContent).toContain('待你確認（2）');
    expect(onPending).toHaveBeenLastCalledWith(2);
    expect(page.activeElement).toBe(search());
    const rows = box.all(node => node.hasAttribute('data-id')).map(row => row.textContent);
    expect(rows).toHaveLength(words ? 1 : 2);
  }
  // Opening, the search, clearing it: one request each (the server counts reads).
  expect(calls.list.mock.calls.map(call => call[1]?.q)).toEqual(['', '試用回饋', '']);
  act(() => { enter(page); });
  await settle();
  expect(calls.reject).not.toHaveBeenCalled();
  expect(cards()).toHaveLength(2);
});

test('a pending note that arrives later does not take the focus', async () => {
  let arrived = false;
  await open(real => ({
    list: async (id, query) => {
      const list = await real.list(id, query);
      return arrived ? { ...list, items: [...list.items].reverse() } : { ...list, items: list.items.filter(note => note.body !== friday) };
    },
  }));
  expect(cardTexts()).toEqual([quote]);
  arrived = true;
  for (const words of ['試用回饋', '']) {
    act(() => { typeIn(search(), words); });
    await settle();
  }
  expect(cardTexts()).toEqual([friday, quote]);
  expect(page.activeElement).toBe(search());
});

test('during a search, a decided note still leaves the cards and the number', async () => {
  const { onPending } = await open();
  act(() => { typeIn(search(), '試用回饋'); });
  await settle();
  pressIn('拒絕（預設）');
  await settle();
  expect(cardTexts()).toEqual([friday]);
  expect(box.textContent).toContain('待你確認（1）');
  expect(onPending).toHaveBeenLastCalledWith(1);
});

test('pressing 存下來 twice before the screen updates confirms once', async () => {
  const { calls } = await open();
  act(() => {
    const keep = button(box, '存下來');
    press(keep);
    press(keep);
  });
  await settle();
  expect(calls.confirm).toHaveBeenCalledTimes(1);
  expect(said()).toEqual([]);
});

test('every pending card is off while a choice is sent, while the list is read again, and just after', async () => {
  let answer = () => { /* set below */ };
  const hold = () => new Promise<void>(resolve => { answer = resolve; });
  let held = false;
  const { calls } = await open(real => ({
    confirm: async (id, stamp) => { await hold(); return real.confirm(id, stamp); },
    list: async (id, query) => { if (held) await hold(); return real.list(id, query); },
  }));
  const off = () => cards().flatMap(card => card.all(node => node.tagName === 'BUTTON')).map(item => item.disabled);
  expect(off()).toEqual([false, false, false, false]);
  held = true;
  pressIn('存下來');
  expect(off()).toEqual([true, true, true, true]); // sending
  act(() => { answer(); });
  await wait();
  expect(calls.list).toHaveBeenCalledTimes(2);
  expect(off()).toEqual([true, true, true, true]); // reading again
  act(() => { answer(); });
  await wait();
  // The next card has moved to where the pressed one was: the second press of a double press must not reach it.
  expect(cardTexts()).toEqual([friday]);
  expect(off()).toEqual([true, true]);
  pressIn('存下來');
  await wait(300);
  expect(off()).toEqual([true, true]);
  expect(calls.confirm).toHaveBeenCalledTimes(1);
  await settle();
  expect(off()).toEqual([false, false]);
});

test('the pending cards are also off while a search reads the list', async () => {
  let answer = () => { /* set below */ };
  let held = false;
  const { calls } = await open(real => ({
    list: async (id, query) => {
      if (held) await new Promise<void>(resolve => { answer = resolve; });
      return real.list(id, query);
    },
  }));
  held = true;
  act(() => { typeIn(search(), '試用回饋'); });
  await wait(300);
  pressIn('存下來');
  pressIn('拒絕（預設）');
  expect(calls.confirm).not.toHaveBeenCalled();
  expect(calls.reject).not.toHaveBeenCalled();
  act(() => { answer(); });
  await wait();
  expect(button(box, '存下來').disabled).toBe(false);
});

test('after a choice the focus is on a heading, never on the next card\'s button', async () => {
  const { calls } = await open();
  act(() => { enter(page); });
  await settle();
  heading('待你確認（1）');
  act(() => { enter(page); });
  await settle();
  expect(calls.reject).toHaveBeenCalledTimes(1);
  pressIn('拒絕（預設）');
  await settle();
  heading('記憶清單');
});

test('the focus is not taken back from a field the owner has moved to', async () => {
  let answer = () => { /* set below */ };
  await open(real => ({
    reject: async id => { await new Promise<void>(resolve => { answer = resolve; }); return real.reject(id); },
  }));
  pressIn('拒絕（預設）');
  act(() => { search().focus(); });
  act(() => { answer(); });
  await settle();
  expect(cardTexts()).toEqual([friday]);
  expect(page.activeElement).toBe(search());
});

test('a pending note already decided elsewhere says so, not that the owner may not see it', async () => {
  const { api } = await open();
  const first = (await api.list(agentId)).items.find(note => note.body === quote);
  if (!first) throw new Error('預期有一則待確認');
  await api.reject(first.id);
  pressIn('存下來');
  await settle();
  expect(said()).toEqual(['這則已經處理過了。']);
  expect(box.textContent).not.toContain(deniedText);
  expect(cardTexts()).toEqual([friday]);
});

test('no longer the owner when it reads again: the owner sentence, no list and no number', async () => {
  const { agent, onPending } = await open();
  agent.owner_id = 'usr_other';
  pressIn('存下來');
  await settle();
  expect(box.textContent).toBe(deniedText);
  expect(onPending).toHaveBeenLastCalledWith(0);
});

test('a choice that fails keeps its card, says why, and can be pressed again', async () => {
  let fail = true;
  const { calls } = await open(real => ({
    reject: id => fail ? Promise.reject(new ApiFailure(503, memoryMessages)) : real.reject(id),
  }));
  pressIn('拒絕（預設）');
  await settle();
  expect(said()).toEqual([memoryMessages[503]]);
  expect(cardTexts()).toEqual([quote, friday]);
  fail = false;
  pressIn('拒絕（預設）');
  await settle();
  expect(calls.reject).toHaveBeenCalledTimes(2);
  expect(cardTexts()).toEqual([friday]);
});
