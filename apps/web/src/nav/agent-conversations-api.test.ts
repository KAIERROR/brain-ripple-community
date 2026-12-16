import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ApiFailure } from '../api.ts';
import { createConversationStore } from './agent-conversations-api.ts';
import type { AgentConversation } from './agent-conversations-api.ts';

const entry = (id: string, message: string | null, unread = 0, staff = false): AgentConversation => ({
  agent_id: id, staff, unread, unread_more: false,
  last_message: message === null ? null : { id: 'stm_' + message, role: 'staff', preview: message, created_at: '2026-12-14T01:00:00.000Z' },
});
/** An answer the test gives when it wants to. */
const answers = <Value>() => {
  const waiting: { resolve: (value: Value) => void; reject: (problem: unknown) => void }[] = [];
  return { waiting, ask: vi.fn(() => new Promise<Value>((resolve, reject) => { waiting.push({ resolve, reject }); })) };
};
const settle = () => vi.advanceTimersByTimeAsync(0);
const setup = () => {
  const list = answers<AgentConversation[]>();
  const read = answers<AgentConversation>();
  const problem = vi.fn();
  const store = createConversationStore({ list: list.ask, read: read.ask }, problem, 1000);
  return { list, read, problem, store, preview: (id: string) => store.current()?.get(id)?.last_message?.preview };
};
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test('realtime replaces the whole entry, and null clears a removed message', async () => {
  const { list, store, preview } = setup();
  void store.load();
  list.waiting[0]?.resolve([entry('agt_a', '舊的', 1), entry('agt_b', '別的')]);
  await settle();
  store.changed(entry('agt_a', '新的', 2));
  expect(store.current()?.get('agt_a')).toEqual(entry('agt_a', '新的', 2));
  store.changed(entry('agt_a', null));
  expect(store.current()?.get('agt_a')?.last_message).toBeNull();
  expect(preview('agt_b')).toBe('別的');
});

test('news during a read is newer than its answer; an older answer never replaces a newer one', async () => {
  const { list, store, preview } = setup();
  void store.load();
  store.changed(entry('agt_a', null));
  list.waiting[0]?.resolve([entry('agt_a', '已移除的內容')]);
  await settle();
  expect(store.current()?.get('agt_a')?.last_message).toBeNull();
  // After a reconnect the list is read again, and that answer counts.
  void store.load();
  void store.load();
  list.waiting[2]?.resolve([entry('agt_a', '第三次')]);
  await settle();
  list.waiting[1]?.resolve([entry('agt_a', '第二次')]);
  await settle();
  expect(preview('agt_a')).toBe('第三次');
});

test('a failed read shows nothing old and tries again later; an expired session does not', async () => {
  const { list, problem, store, preview } = setup();
  void store.load();
  list.waiting[0]?.resolve([entry('agt_a', '舊的')]);
  await settle();
  void store.load();
  list.waiting[1]?.reject(new ApiFailure(503));
  await settle();
  expect(store.current()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(list.ask).toHaveBeenCalledTimes(3);
  list.waiting[2]?.resolve([entry('agt_a', '回來了')]);
  await settle();
  expect(preview('agt_a')).toBe('回來了');
  void store.load();
  list.waiting[3]?.reject(new ApiFailure(401));
  await vi.advanceTimersByTimeAsync(5000);
  expect(store.current()).toBeUndefined();
  expect(list.ask).toHaveBeenCalledTimes(4);
  expect(problem).toHaveBeenCalledTimes(2);
});

test('opening a thread marks it read to its last message, once; a reply while it is open too; a hidden window does not', async () => {
  const { list, read, store } = setup();
  store.look('agt_a');
  void store.load();
  list.waiting[0]?.resolve([entry('agt_s', '幕僚說', 1, true), entry('agt_a', '一', 2), entry('agt_b', '二', 1)]);
  await settle();
  expect(read.ask.mock.calls).toEqual([['agt_a', 'stm_一']]);
  store.look('agt_a');
  expect(read.ask).toHaveBeenCalledTimes(1);
  read.waiting[0]?.resolve(entry('agt_a', '一', 0));
  await settle();
  expect(store.current()?.get('agt_a')?.unread).toBe(0);
  store.changed(entry('agt_a', '三', 1));
  expect(read.ask).toHaveBeenLastCalledWith('agt_a', 'stm_三');
  // Hidden: the reply waits until the window is looked at.
  store.look(undefined);
  store.changed(entry('agt_a', '四', 1));
  expect(read.ask).toHaveBeenCalledTimes(2);
  store.look('agt_a');
  expect(read.ask).toHaveBeenLastCalledWith('agt_a', 'stm_四');
  store.look('staff');
  expect(read.ask).toHaveBeenLastCalledWith('agt_s', 'stm_幕僚說');
});

test('a read mark that failed is not sent in a loop, but is when the thread is opened again', async () => {
  const { list, read, store } = setup();
  void store.load();
  list.waiting[0]?.resolve([entry('agt_a', '一', 1)]);
  await settle();
  store.look('agt_a');
  read.waiting[0]?.reject(new ApiFailure(503));
  await vi.advanceTimersByTimeAsync(5000);
  expect(read.ask).toHaveBeenCalledTimes(1);
  expect(store.current()?.get('agt_a')?.unread).toBe(1);
  store.look('agt_a');
  expect(read.ask).toHaveBeenCalledTimes(2);
  // Newer news came first: the answer to the mark is older than it.
  store.look(undefined);
  store.changed(entry('agt_a', '二', 1));
  read.waiting[1]?.resolve(entry('agt_a', '一', 0));
  await settle();
  expect(store.current()?.get('agt_a')).toEqual(entry('agt_a', '二', 1));
});

test('stopped (signed out): nothing is left, and an answer still on its way brings nothing back', async () => {
  const { list, read, store } = setup();
  void store.load();
  list.waiting[0]?.resolve([entry('agt_a', '私訊內容', 1)]);
  await settle();
  store.look('agt_a');
  void store.load();
  store.stop();
  expect(store.current()).toBeUndefined();
  list.waiting[1]?.resolve([entry('agt_a', '私訊內容', 1)]);
  read.waiting[0]?.resolve(entry('agt_a', '私訊內容'));
  await vi.advanceTimersByTimeAsync(5000);
  expect(store.current()).toBeUndefined();
  expect(list.ask).toHaveBeenCalledTimes(2);
});
