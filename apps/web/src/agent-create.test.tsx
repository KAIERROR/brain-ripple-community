import { afterEach, expect, test, vi } from 'vitest';

import type { AgentCreateInput } from './agents-api.ts';
import { checkAgentCreate, httpAgentsApi } from './agents-api.ts';
import { ApiFailure } from './api.ts';
import { createMockAgents } from './mock-agents.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const input = (name: string): AgentCreateInput => ({
  kind: 'personal', name, system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
  scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '整理會議紀錄', skills: [], examples: [] },
});

const refusal = async (promise: Promise<unknown>) => {
  const problem = await promise.then(() => null, (error: unknown) => error);
  expect(problem).toBeInstanceOf(ApiFailure);
  return (problem as ApiFailure).message;
};

test('a name with [ ] or a line break, or only "Agent", fails with the contract\'s sentence before any request', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect(await refusal(httpAgentsApi.createAgent(input('會議[助理]')))).toBe('Agent 名稱不能有「[」「]」或換行。');
  expect(await refusal(httpAgentsApi.createAgent(input('會議\n助理')))).toBe('Agent 名稱不能有「[」「]」或換行。');
  expect(await refusal(httpAgentsApi.createAgent(input(' agent ')))).toBe('Agent 名稱不能只叫「Agent」。');
  expect(fetch).not.toHaveBeenCalled();
});

test('control and format characters and the names of the 幕僚 are explained too, also by the fake API', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const mock = createMockAgents({ id: 'usr_1', name: '假資料使用者' });
  for (const api of [httpAgentsApi, mock]) {
    expect(await refusal(api.createAgent(input('會議\u200b助理')))).toBe('Agent 名稱要有看得見的字，而且不能有看不見的控制字元。');
    expect(await refusal(api.createAgent(input('幕 僚')))).toBe('這個名稱保留給「我的幕僚」，請換一個名稱。');
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('another refused field keeps the usual 400 text, never the generic 「目前無法完成」', () => {
  expect(() => checkAgentCreate({ ...input('會議助理'), system_prompt: '' })).toThrow('請檢查填寫的資料後再試一次。');
  expect(checkAgentCreate(input('會議助理')).name).toBe('會議助理');
});

test('the fake API refuses the same names the same way, so the preview shows the same sentence', async () => {
  const api = createMockAgents({ id: 'usr_1', name: '假資料使用者' });
  expect(await refusal(api.createAgent(input('Agent')))).toBe('Agent 名稱不能只叫「Agent」。');
});
