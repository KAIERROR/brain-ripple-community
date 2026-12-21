// The 記憶 tab speaks memoryApiPaths, and a refusal shows only the contract's own sentences.
import { afterEach, expect, test, vi } from 'vitest';
import {
  memoryApiPaths, memoryBodyMax, memoryBodyRawMax, memoryHasPersonalId, memoryRefusalMessages,
} from '@brain-ripple/contracts/memory';

import { ApiFailure } from '../api.ts';
import { createMockMemory } from '../mock-memory.ts';
import { httpMemoryApi, memoryMessages } from './memory-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const stamp = '2026-12-10T00:00:00.000Z';
const record = {
  id: 'mem_1', agent_id: 'agt_1', body: '週報用條列', pinned: false, status: 'active', written_by: 'owner', data_level: 'internal',
  source: { task_id: null, task_title: null, channel_id: null, channel_name: null, work_item_id: null, external: [] },
  created_at: stamp, updated_at: stamp,
};
// Computed, not anyone's: nine characters with the digit that fits. And the public test card number.
const nationalId = Array.from({ length: 10 }, (_, digit) => 'F13050719' + String(digit)).find(id => memoryHasPersonalId(id)) ?? '';
const unfit = [['密碼：abc123', 'secret'], ['客戶 ' + nationalId, 'personal_id'], ['客戶的卡 4111 1111 1111 1111', 'payment_card']] as const;
const refusal = (message: string) => Response.json({ error: { code: 'BAD_REQUEST', message, retryable: false } }, { status: 400 });

test('a 400 shows the contract\'s sentence; anything else the server writes reads as the general one', async () => {
  const answers = [refusal(memoryRefusalMessages.secret), refusal('body: 密碼是 hunter22 不合格'), refusal(memoryRefusalMessages.pinned_full)];
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(answers.shift())));
  await expect(httpMemoryApi.create('agt_1', { body: '密碼：abc123' })).rejects.toThrow(memoryRefusalMessages.secret);
  const other = await httpMemoryApi.create('agt_1', { body: '一則' }).catch((problem: unknown) => problem);
  expect(other).toBeInstanceOf(ApiFailure);
  expect((other as ApiFailure).message).toBe(memoryMessages[400]);
  expect((other as ApiFailure).message).not.toContain('hunter22');
  await expect(httpMemoryApi.update('mem_1', { pinned: true, updated_at: stamp })).rejects.toThrow(memoryRefusalMessages.pinned_full);
});

test('adding, editing and confirming a note each show why its text was refused', async () => {
  for (const [, reason] of unfit) {
    const sentence = memoryRefusalMessages[reason];
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(refusal(sentence))));
    await expect(httpMemoryApi.create('agt_1', { body: '一則' })).rejects.toThrow(sentence);
    await expect(httpMemoryApi.update('mem_1', { body: '一則', updated_at: stamp })).rejects.toThrow(sentence);
    await expect(httpMemoryApi.confirm('mem_1', stamp)).rejects.toThrow(sentence);
  }
});

test('the owner routes, the search words only in the request, 404 as the owner-only sentence', async () => {
  const calls: { path: string; method: string | undefined; body: unknown }[] = [];
  const answers = [
    Response.json({ items: [record], pending_count: 0, total: 1, pinned_bytes: 0, hidden_above_level: 0, max_data_level: 'internal' }),
    Response.json({ ...record, pinned: true }),
    new Response(null, { status: 204 }),
    Response.json({ error: { code: 'NOT_FOUND', message: 'not found', retryable: false } }, { status: 404 }),
  ];
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
    calls.push({ path, method: init.method, body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined });
    return Promise.resolve(answers.shift());
  }));
  expect((await httpMemoryApi.list('agt_1', { q: '週報 & 條列' })).items).toHaveLength(1);
  expect((await httpMemoryApi.update('mem_1', { pinned: true, updated_at: stamp })).pinned).toBe(true);
  await httpMemoryApi.reject('mem_1');
  await expect(httpMemoryApi.list('agt_other')).rejects.toThrow(memoryMessages[404]);
  expect(calls).toEqual([
    { path: memoryApiPaths.list('agt_1') + '?q=%E9%80%B1%E5%A0%B1+%26+%E6%A2%9D%E5%88%97', method: 'GET', body: undefined },
    { path: memoryApiPaths.memory('mem_1'), method: 'PATCH', body: { pinned: true, updated_at: stamp } },
    { path: memoryApiPaths.reject('mem_1'), method: 'POST', body: undefined },
    { path: memoryApiPaths.list('agt_other'), method: 'GET', body: undefined },
  ]);
});

test('FAKE mock: markers, someone else\'s Agent, and the same limits as the contract', async () => {
  const agents = [
    { id: 'agt_mine', name: '研究助理', kind: 'personal', owner_id: 'usr_me' },
    { id: 'agt_empty', name: '空的 [空]', kind: 'personal', owner_id: 'usr_me' },
    { id: 'agt_broken', name: '壞的 [錯]', kind: 'personal', owner_id: 'usr_me' },
    { id: 'agt_full', name: '滿的 [滿]', kind: 'personal', owner_id: 'usr_me' },
    { id: 'agt_bob', name: 'Bob 的', kind: 'team', owner_id: 'usr_bob' },
    { id: 'agt_staff', name: '幕僚', kind: 'staff', owner_id: 'usr_me' },
  ];
  const mock = createMockMemory({ id: 'usr_me' }, agentId => agents.find(agent => agent.id === agentId), { maxDataLevel: 'internal', slowMs: 0 });
  expect((await mock.list('agt_empty')).total).toBe(0);
  await expect(mock.list('agt_broken')).rejects.toMatchObject({ status: 500 });
  await expect(mock.list('agt_bob')).rejects.toMatchObject({ status: 404 });
  await expect(mock.list('agt_staff')).rejects.toMatchObject({ status: 404 });
  await expect(mock.create('agt_full', { body: '再一則' })).rejects.toThrow(memoryRefusalMessages.agent_full);
  const mine = await mock.list('agt_mine');
  expect(mine.pending_count).toBe(2);
  expect(mine.hidden_above_level).toBe(1);
  await expect(mock.create('agt_mine', { body: '驗證碼 482913' })).rejects.toThrow(memoryRefusalMessages.secret);
  await expect(mock.create('agt_mine', { body: '機密', data_level: 'confidential' })).rejects.toThrow(memoryRefusalMessages.not_allowed);
  const added = await mock.create('agt_mine', { body: '新的一則' });
  await mock.update(added.id, { body: '改過', updated_at: added.updated_at });
  await expect(mock.update(added.id, { body: '用舊的時間', updated_at: added.updated_at })).rejects.toMatchObject({ status: 409 });
});

/** FAKE mock with one Agent of the owner's; `waitingBody` is what its first waiting note says. */
function mockOf(waitingBody?: string) {
  const agent = { id: 'agt_mine', name: '研究助理', kind: 'personal', owner_id: 'usr_me' };
  return createMockMemory({ id: 'usr_me' }, () => agent, { slowMs: 0, ...(waitingBody !== undefined && { waitingBody }) });
}

test('FAKE mock: adding a note refuses a password, an ID number and a card number', async () => {
  const mock = mockOf();
  const before = await mock.list('agt_mine');
  for (const [body, reason] of unfit) {
    await expect(mock.create('agt_mine', { body }), reason).rejects.toThrow(memoryRefusalMessages[reason]);
  }
  expect(await mock.list('agt_mine')).toEqual(before);
});

test('FAKE mock: editing a note refuses a password, an ID number and a card number', async () => {
  const mock = mockOf();
  const note = await mock.create('agt_mine', { body: '客戶喜歡簡短回覆' });
  for (const [body, reason] of unfit) {
    await expect(mock.update(note.id, { body, updated_at: note.updated_at }), reason).rejects.toThrow(memoryRefusalMessages[reason]);
  }
  expect((await mock.list('agt_mine')).items).toContainEqual(note);
});

test('FAKE mock: confirming a note refuses a password, an ID number and a card number, and the note keeps waiting', async () => {
  for (const [body, reason] of [...unfit, ['密\u0007碼：abc123', 'secret'] as const]) {
    const mock = mockOf(body);
    const before = await mock.list('agt_mine');
    const note = before.items.find(item => item.body === body);
    if (!note) throw new Error('預期有一則待確認');
    await expect(mock.confirm(note.id, note.updated_at), reason).rejects.toThrow(memoryRefusalMessages[reason]);
    expect(await mock.list('agt_mine')).toEqual(before);
    await mock.reject(note.id);
  }
});

test('FAKE mock: only a text that is too long is called too long', async () => {
  const mock = mockOf();
  const note = await mock.create('agt_mine', { body: '客戶喜歡簡短回覆' });
  for (const [body, sentence] of [['字'.repeat(memoryBodyMax + 1), memoryRefusalMessages.body_too_long], [' ', memoryMessages[400]]] as const) {
    await expect(mock.create('agt_mine', { body })).rejects.toThrow(sentence);
    await expect(mock.update(note.id, { body, updated_at: note.updated_at })).rejects.toThrow(sentence);
  }
});

test('FAKE mock: a text over the limit before cleaning is called too long', async () => {
  const mock = mockOf();
  const note = await mock.create('agt_mine', { body: '客戶喜歡簡短回覆' });
  const before = await mock.list('agt_mine');
  const body = '字' + '\u200b'.repeat(memoryBodyRawMax);
  await expect(mock.create('agt_mine', { body })).rejects.toThrow('每則記憶最多 500 字。');
  await expect(mock.update(note.id, { body, updated_at: note.updated_at })).rejects.toThrow('每則記憶最多 500 字。');
  expect(await mock.list('agt_mine')).toEqual(before);
});
