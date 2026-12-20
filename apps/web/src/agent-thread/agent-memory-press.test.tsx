// What pressing, typing, Enter and a jump do in 記憶 on an Agent's page, on a fake DOM (fake-dom.ts); the same flow in a
// real browser is e2e/agent-memory.spec.ts. FAKE data from mock-memory.ts, whose search also leaves out the pending notes
// that do not match, as the server's does.
import { memoryHasPersonalId, memoryRefusalMessages } from '@brain-ripple/contracts/memory';
import { act, useCallback, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import { ApiFailure } from '../api.ts';
import { createMockMemory } from '../mock-memory.ts';
import { AgentMemory, deniedText } from './agent-memory.tsx';
import { button, enter, FakeElement, installFakeDom, press, typeIn } from './fake-dom.ts';
import type { MemoryApi } from './memory-api.ts';
import { memoryMessages } from './memory-api.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');

const quote = '下週三前回覆廠商報價（假資料）';
const friday = '客戶偏好週五下午開會（假資料）';
const agentId = 'agt_1';
let box: FakeElement;
let close = () => { /* set by open */ };
let scrolled: MockInstance<() => void>;

beforeEach(() => {
  vi.useFakeTimers();
  scrolled = vi.spyOn(FakeElement.prototype, 'scrollIntoView');
});
afterEach(() => { act(() => { close(); }); scrolled.mockRestore(); vi.useRealTimers(); });

/** Lets requests answer and timers up to `ms` run. */
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** Past the pause after a press or a jump (and the search's own). */
const settle = () => wait(1000);

/** The part of the Agent's page that keeps the jump. */
function Page({ api, jumpFirst, ready, onPending }: {
  api: MemoryApi; jumpFirst: boolean; ready: boolean; onPending: (count: number) => void;
}) {
  const [jump, setJump] = useState(jumpFirst);
  const onJumped = useCallback(() => { setJump(false); }, []);
  return <AgentMemory agentId={agentId} api={api} jump={jump} pageReady={ready} onJumped={onJumped} onPending={onPending} onUnauthorized={noReport} />;
}
const noReport = () => { /* nobody is signed out here */ };

/** `jump`: the owner came for the waiting notes. `ready`: the page above is complete. */
async function open(change: (api: MemoryApi) => Partial<MemoryApi> = () => ({}), { jump = false, ready = true, waitingBody = quote } = {}) {
  const agent = { id: agentId, name: '研究助理', kind: 'personal', owner_id: 'usr_me' };
  const real = createMockMemory({ id: 'usr_me' }, () => agent, { waitingBody });
  const api = { ...real, ...change(real) };
  const calls = { list: vi.spyOn(api, 'list'), confirm: vi.spyOn(api, 'confirm'), reject: vi.spyOn(api, 'reject') };
  const onPending = vi.fn();
  box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); };
  const show = async (now: boolean) => {
    act(() => { root.render(<Page api={api} jumpFirst={jump} ready={now} onPending={onPending} />); });
    await wait();
  };
  await show(ready);
  return { agent, api, calls, onPending, pageComplete: () => show(true) };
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
  expect(page.activeElement.tagName).toBe('H3');
  expect(page.activeElement.textContent).toBe(text);
};

/** Only the list without its waiting notes, until `arrive`; from then on each answer takes 100 ms. */
function nothingWaits() {
  let waiting = false;
  return {
    arrive: () => { waiting = true; },
    change: (real: MemoryApi): Partial<MemoryApi> => ({
      list: async (id, query) => {
        if (waiting) await new Promise(resolve => { setTimeout(resolve, 100); });
        const list = await real.list(id, query);
        return waiting ? list : { ...list, items: list.items.filter(note => note.status === 'active'), pending_count: 0 };
      },
    }),
  };
}

test('opened any other way, the page and the focus stay where they are', async () => {
  await open();
  expect(cardTexts()).toEqual([quote, friday]);
  await settle();
  expect(scrolled).not.toHaveBeenCalled();
  expect(page.activeElement).toBe(page.body);
});

test('a jump waits for the page above, then goes to 記憶 with the focus on the first 拒絕', async () => {
  const { pageComplete } = await open(undefined, { jump: true, ready: false });
  expect(cardTexts()).toEqual([quote, friday]);
  expect(scrolled).not.toHaveBeenCalled();
  expect(page.activeElement).toBe(page.body);
  await pageComplete();
  expect(scrolled).toHaveBeenCalledTimes(1);
  expect(scrolled.mock.contexts[0] === box.firstChild).toBe(true);
  expect(page.activeElement === button(box, '拒絕（預設）')).toBe(true);
});

test('whoever scrolls, presses or types before the notes are there stays where they went', async () => {
  for (const move of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
    const { pageComplete } = await open(undefined, { jump: true, ready: false });
    act(() => { page.body.send(move); });
    await pageComplete();
    expect([move, scrolled.mock.calls.length, page.activeElement.tagName]).toEqual([move, 0, 'BODY']);
    act(() => { close(); });
    close = () => { /* closed */ };
  }
});

test('a jump with nothing waiting moves nothing, then or later', async () => {
  const { arrive, change } = nothingWaits();
  const { calls } = await open(change, { jump: true });
  expect(cards()).toHaveLength(0);
  arrive();
  // Asking and the answer each get a `wait` of their own: React draws once for each, so in a single one the time in
  // which the list is read would never be on the screen, and a jump that is not over would go unnoticed.
  for (const [words, asked] of [['試用回饋', 2], ['', 3]] as const) {
    act(() => { typeIn(search(), words); });
    await wait(300);
    expect(calls.list).toHaveBeenCalledTimes(asked);
    expect(cards()).toHaveLength(0); // not answered yet
    await settle();
  }
  expect(cardTexts()).toEqual([quote, friday]);
  pressIn('取消必帶');
  await wait();
  expect(calls.list).toHaveBeenCalledTimes(4);
  expect(button(box, '拒絕（預設）').disabled).toBe(true); // reading again
  await settle();
  expect(cardTexts()).toEqual([quote, friday]);
  expect(scrolled).not.toHaveBeenCalled();
  expect(page.activeElement.textContent).not.toBe('拒絕（預設）');
});

test('a press just after the jump chooses nothing: it was the second one of a double press', async () => {
  const { calls } = await open(undefined, { jump: true });
  pressIn('存下來');
  act(() => { button(box, '拒絕（預設）').focus(); enter(page); });
  await wait(400);
  pressIn('存下來');
  await settle();
  expect(calls.confirm).not.toHaveBeenCalled();
  expect(calls.reject).not.toHaveBeenCalled();
  pressIn('存下來');
  await settle();
  expect(calls.confirm).toHaveBeenCalledTimes(1);
});

test('拒絕 only rejects, 存下來 only confirms, and Enter after a jump is 拒絕', async () => {
  const { calls } = await open(undefined, { jump: true });
  expect(cardTexts()).toEqual([quote, friday]);
  expect(page.activeElement === button(box, '拒絕（預設）')).toBe(true);
  await settle();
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

test('holding Enter chooses nothing on a waiting card; letting go and pressing it again does', async () => {
  const { calls } = await open(undefined, { jump: true });
  await settle();
  const enterOn = async (text: string, repeat: boolean) => {
    act(() => { button(box, text).focus(); enter(page, { repeat }); });
    await settle();
  };
  await enterOn('拒絕（預設）', true);
  await enterOn('存下來', true);
  expect(calls.reject).not.toHaveBeenCalled();
  expect(calls.confirm).not.toHaveBeenCalled();
  expect(cardTexts()).toEqual([quote, friday]);
  await enterOn('存下來', false);
  expect(calls.confirm).toHaveBeenCalledTimes(1);
  await enterOn('拒絕（預設）', false);
  expect(calls.reject).toHaveBeenCalledTimes(1);
  expect(cards()).toHaveLength(0);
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
  }), { jump: true });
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
  const { calls } = await open(undefined, { jump: true });
  await settle();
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
  expect(box.textContent).toBe('記憶' + deniedText);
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

// Computed, not anyone's: nine characters with the digit that fits. And the public test card number.
const nationalId = Array.from({ length: 10 }, (_, digit) => 'F13050719' + String(digit)).find(id => memoryHasPersonalId(id)) ?? '';
const unfit = [['密碼：abc123', 'secret'], ['客戶 ' + nationalId, 'personal_id'], ['客戶的卡 4111 1111 1111 1111', 'payment_card']] as const;

test('存下來 on a note whose text is refused says why and keeps the card, and 拒絕 still takes it away', async () => {
  for (const [waitingBody, reason] of unfit) {
    await open(undefined, { waitingBody });
    pressIn('存下來');
    await settle();
    expect(said()).toEqual([memoryRefusalMessages[reason]]);
    expect(cardTexts()).toEqual([waitingBody, friday]);
    pressIn('拒絕（預設）');
    await settle();
    expect(said()).toEqual([]);
    expect(cardTexts()).toEqual([friday]);
    act(() => { close(); });
    close = () => { /* closed */ };
  }
});

test('adding or editing a note whose text is refused says why and keeps what was typed', async () => {
  const field = (name: string) => {
    const found = box.all(node => node.getAttribute('aria-label') === name)[0];
    if (!found) throw new Error(`找不到「${name}」`);
    return found;
  };
  await open();
  for (const [start, name, send] of [['＋新增', '新記憶內容', '新增'], ['改', '記憶內容', '儲存']] as const) {
    pressIn(start);
    for (const [body, reason] of unfit) {
      act(() => { typeIn(field(name), body); });
      pressIn(send);
      await settle();
      expect(said(), send).toEqual([memoryRefusalMessages[reason]]);
      expect(field(name).value).toBe(body);
    }
  }
});

test('a note over 500 characters cannot be sent, added or edited, and its count says so', async () => {
  const create = vi.fn<MemoryApi['create']>();
  const update = vi.fn<MemoryApi['update']>();
  await open(() => ({ create, update }));
  for (const [start, name, label, send] of [['＋新增', '新增記憶', '新記憶內容', '新增'], ['改', '改這則記憶', '記憶內容', '儲存']] as const) {
    pressIn(start);
    const form = box.all(node => node.tagName === 'FORM' && node.getAttribute('aria-label') === name)[0];
    const text = form?.all(node => node.getAttribute('aria-label') === label)[0];
    if (!form || !text) throw new Error(`找不到「${name}」`);
    const state = () => {
      const count = form.all(node => node.tagName === 'SMALL')[0];
      return [count?.getAttribute('class'), count?.textContent, button(form, send).disabled];
    };
    act(() => { typeIn(text, '字'.repeat(2001)); });
    expect(state(), send).toEqual(['error', '2001／500', true]);
    act(() => { press(button(form, send)); });
    await settle();
    act(() => { typeIn(text, '字'.repeat(500)); });
    expect(state(), send).toEqual(['muted', '500／500', false]);
  }
  expect(create).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});
