import { agentRecord } from '@brain-ripple/contracts/agents';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, test, vi } from 'vitest';

import { AgentTitleField, AgentTitleSettings, titleProblem, titleValue } from './agent-title.tsx';
import type { AgentCreateInput } from './agents-api.ts';
import { httpAgentsApi } from './agents-api.ts';
import { createMockAgents } from './mock-agents.ts';

afterEach(() => { vi.unstubAllGlobals(); });

const time = '2026-12-14T01:00:00.000Z';
const answer = {
  id: 'agt_mine', tenant_id: 'tnt_x', kind: 'personal', name: '小潮', avatar: null, title: null, owner_id: 'usr_alice', runtime: 'bridge',
  model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
  capability: { summary: '假資料', skills: [], examples: [] }, home_channel_id: null, status: 'idle', template_id: null,
  created_at: time, updated_at: time, my_use: 'approve', system_prompt: '假資料。', grants: null,
};
const nothing = () => { /* rendering only */ };
const input = (title: string | null): AgentCreateInput => ({
  kind: 'personal', name: '小潮', title, system_prompt: '假資料。', runtime: 'bridge', model: { engine: 'claude', model: '' },
  scope: { space_ids: [], channel_ids: [], tools: [] }, capability: { summary: '假資料', skills: [], examples: [] },
});

test('an emptied box is sent as null, so the server does not fill in the template\'s name again', () => {
  expect(titleValue('')).toBeNull();
  expect(titleValue('   ')).toBeNull();
  expect(titleValue(' 產品顧問 ')).toBe('產品顧問');
});

test('a title that the server would refuse is explained first, in words', () => {
  expect(titleProblem('')).toBeUndefined();
  expect(titleProblem('長'.repeat(40))).toBeUndefined();
  expect(titleProblem('長'.repeat(41))).toBe('職稱最多 40 個字。');
  for (const text of ['前[後', '前]後', '前\n後']) expect(titleProblem(text)).toBe('職稱不能有「[」「]」或換行。');
  for (const text of ['前\u200b後', '\u202e前後', '\u200d']) {
    expect(titleProblem(text)).toBe('職稱要有看得見的字，而且不能有看不見的控制字元。');
  }
  expect(titleProblem('👨\u200d💻 工程')).toBeUndefined();
});

test('the field is optional, labelled and stops at 40 characters; the Agent page shows the title it has now', () => {
  const field = renderToStaticMarkup(<AgentTitleField value="" onChange={nothing} />);
  expect(field).toContain('職稱（選填）');
  expect(field).toContain('maxLength="40"');
  expect(field).not.toContain('required');
  const page = renderToStaticMarkup(<AgentTitleSettings agent={{ title: '產品顧問' }} onSave={() => Promise.resolve()} />);
  expect(page).toContain('<form aria-label="職稱"');
  expect(page).toContain('value="產品顧問"');
  // Nothing changed yet, so there is nothing to save.
  expect(page).toMatch(/<button[^>]*disabled=""[^>]*>儲存</);
});

test('creating sends the title or null; editing sends the title alone', async () => {
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push({ method: init.method ?? 'GET', path, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown> });
    return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
  });
  await httpAgentsApi.createAgent(input('產品顧問'));
  await httpAgentsApi.createAgent(input(null));
  await httpAgentsApi.updateTitle?.('agt_mine', '客服');
  await httpAgentsApi.updateTitle?.('agt_mine', null);
  expect(calls.slice(0, 2).map(call => call.body['title'])).toEqual(['產品顧問', null]);
  expect(calls.slice(2)).toEqual([
    { method: 'PATCH', path: '/api/agents/agt_mine', body: { title: '客服' } },
    { method: 'PATCH', path: '/api/agents/agt_mine', body: { title: null } },
  ]);
});

test('a record from a server without titles reads as no title; the demo API keeps and clears one', async () => {
  const old: Record<string, unknown> = { ...answer };
  delete old['title'];
  expect(agentRecord.parse(old).title).toBeNull();
  const demo = createMockAgents({ id: 'usr_me', name: '我' });
  const made = await demo.createAgent(input('產品顧問'));
  expect(made.title).toBe('產品顧問');
  expect((await demo.updateTitle?.(made.id, null))?.title).toBeNull();
});
