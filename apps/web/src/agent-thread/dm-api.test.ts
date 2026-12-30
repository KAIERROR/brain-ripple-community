import { afterEach, expect, test, vi } from 'vitest';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import { dmApiPaths, dmRefusalMessages } from '@brain-ripple/contracts/dm';

import type { AgentsApi } from '../agents-api.ts';
import { httpDmApi } from './dm-api.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const stamp = '2026-12-08T00:00:00.000Z';
const task = {
  id: 'tsk_1', tenant_id: 'tnt_belltech', request_id: 'req_1', agent_id: 'agt_pm', status: 'queued',
  handoff: {
    version: 1, id: 'hnd_1', tenant_id: 'tnt_belltech', origin_user_id: 'usr_bob',
    chain: [{ kind: 'user', id: 'usr_bob' }, { kind: 'agent', id: 'agt_pm' }], hop: 1, to_agent_id: 'agt_pm',
    action_level: 'A1', data_level: 'confidential', task: { title: '整理', instructions: '整理', expected_output: '' },
    context: { message_ids: [], source_ids: [], channel_id: 'chn_1' }, entry: { kind: 'agent_dm', agent_id: 'agt_pm' },
    parent_task_id: null, request_id: 'req_1', created_at: stamp,
  },
  executor: { runtime: 'bridge', bridge_id: null, engine: null, account: null, model_used: null },
  summary: null, result: null, error_kind: null, error_message: null, run_record_id: null, created_at: stamp, updated_at: stamp,
};
const message = {
  id: 'stm_1', owner_id: 'usr_bob', agent_id: 'agt_pm', role: 'user', body: '整理', task_id: 'tsk_1', approval_id: null,
  request_id: 'req_1', created_at: stamp,
};

test('a message goes to the DM path with its background channel, and the server decides the level', async () => {
  const calls: { path: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
    calls.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : init.body });
    return Promise.resolve(Response.json({ message, task }, { status: 201 }));
  }));
  const dm = httpDmApi({} as AgentsApi, () => () => undefined);
  const sent = await dm.send('agt_pm', { body: '整理', advanced: { context: { message_ids: [], source_ids: [], channel_id: 'chn_1' } } });
  expect(sent.task.handoff.data_level).toBe('confidential');
  expect(calls).toEqual([{ path: dmApiPaths.messages('agt_pm'), body: {
    body: '整理', attachment_ids: [], conversation: 'continue',
    advanced: { context: { message_ids: [], source_ids: [], channel_id: 'chn_1' } },
  } }]);
});

test('a refused message says why (the server\'s reason), and a 400 without one reads as the DM\'s', async () => {
  const answers = [
    Response.json({ error: { code: 'BAD_REQUEST', message: dmRefusalMessages.data_level_too_high, retryable: false } }, { status: 400 }),
    new Response('not json', { status: 400 }),
  ];
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(answers.shift())));
  const dm = httpDmApi({} as AgentsApi, () => () => undefined);
  await expect(dm.send('agt_pm', { body: '整理' })).rejects.toThrow(dmRefusalMessages.data_level_too_high);
  await expect(dm.send('agt_pm', { body: '整理' })).rejects.toThrow('這則訊息沒有送出');
});

test('only the contract\'s refusal sentences (and the skill one) are shown; any other 400 text is not', async () => {
  const answer = (text: string) => Response.json({ error: { code: 'BAD_REQUEST', message: text, retryable: false } }, { status: 400 });
  const answers = [answer('Invalid input: bob@example.test is not a member'), answer('這個技能不是你的，或還沒有安裝在這個 Agent 上。')];
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(answers.shift())));
  const dm = httpDmApi({} as AgentsApi, () => () => undefined);
  const first = await dm.send('agt_pm', { body: '整理' }).then(() => '', (problem: unknown) => problem instanceof Error ? problem.message : '');
  expect(first).toBe('這則訊息沒有送出，請檢查內容、附檔和進階選項後再試。');
  expect(first).not.toContain('bob@example.test');
  await expect(dm.send('agt_pm', { body: '整理' })).rejects.toThrow('這個技能不是你的');
});

test('a direct message refused for a key in it says so', async () => {
  const message = keyRefusalMessages.sent;
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ error: { code: 'KEY_IN_TEXT', message, retryable: false } }, { status: 400 }))));
  const dm = httpDmApi({} as AgentsApi, () => () => undefined);
  await expect(dm.send('agt_pm', { body: '整理' })).rejects.toThrow(message);
});

test('an attachment is uploaded as multipart with its level; stream events read from where they left off', async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, init: RequestInit) => {
    calls.push({ path, init });
    return Promise.resolve(path.startsWith(dmApiPaths.attachments('agt_pm'))
      ? Response.json({ id: 'att_1', owner_id: 'usr_bob', agent_id: 'agt_pm', name: 'a.txt', mime_type: 'text/plain', size: 3,
        data_level: 'internal', status: 'ready', rejection: null, task_id: null, created_at: stamp }, { status: 201 })
      : Response.json({ items: [], has_more: false }));
  }));
  const dm = httpDmApi({} as AgentsApi, () => () => undefined);
  await dm.upload('agt_pm', new File(['abc'], 'a.txt', { type: 'text/plain' }), 'internal');
  const form = calls[0]?.init.body;
  expect(form instanceof FormData && [form.get('data_level'), (form.get('file') as File).name]).toEqual(['internal', 'a.txt']);
  await dm.events('tsk_1', 7);
  expect(calls[1]?.path).toBe(dmApiPaths.events('tsk_1') + '?after=7&limit=200');
});

test('my level raise cards are read from the server, ended ones too', async () => {
  const raise = {
    id: 'lvr_1', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_bob', from_level: 'A1', to_level: 'A2',
    abilities: ['在頻道發文'], reason: '我需要發到頻道。', status: 'expired', decided_at: stamp, created_at: stamp,
  };
  const calls: [string, string | undefined][] = [];
  vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => { calls.push([path, init?.method]); return Promise.resolve(Response.json({ items: [raise] })); }));
  const dm = httpDmApi({} as AgentsApi, () => () => undefined);
  expect(await dm.levelRaises()).toMatchObject([{ id: 'lvr_1', status: 'expired' }]);
  expect(calls).toEqual([[dmApiPaths.levelRaises, 'GET']]);
});
