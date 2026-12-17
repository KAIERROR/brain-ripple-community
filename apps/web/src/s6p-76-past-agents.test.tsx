import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import type { DmThreadMessage } from '@brain-ripple/contracts/dm';

import { PastAgentDm, PastThread } from './agent-thread/past-agent-dm.tsx';
import { pastAgentEntry, pastAgentNotice } from './agent-thread/past-agents.ts';
import type { AgentsApi } from './agents-api.ts';
import { createMockS5a } from './mock-s5a.ts';
import { Sidebar } from './sidebar.tsx';
import type { SidebarProps } from './sidebar.tsx';

const past = { agent_id: 'agt_gone', last_message_at: '2026-11-20T03:01:00.000Z' };
const sidebar = (overrides: Partial<SidebarProps> = {}) => renderToStaticMarkup(<Sidebar route={{ view: 'home' }} section="agents"
  me="usr_alice" channels={[]} dms={[]} members={new Map()} unread={new Map()} companyAgents={[{ id: 'agt_ok', name: '研究助理' }]}
  onNavigate={vi.fn()} {...overrides} />);

test('側欄：已無法使用的 Agent 收在 Agent 清單最下面，只寫 @Agent 和最後聊天日期；沒有就不出現', () => {
  const html = sidebar({ pastAgents: [past] });
  expect(html).toContain('<details class="past-agents" data-section="past-agents">');
  expect(html).toContain('已無法使用（1）');
  expect(html).toContain(pastAgentEntry(past));
  expect(pastAgentEntry(past)).toBe('@Agent · 11/20');
  // Below the usable Agents, and not in 訊息: that column is people only.
  expect(html.indexOf('研究助理')).toBeLessThan(html.indexOf('已無法使用'));
  expect(sidebar({ section: 'chat', pastAgents: [past] })).not.toContain('已無法使用');
  expect(html).not.toContain('past-agents" data-section="past-agents" open');
  expect(sidebar()).not.toContain('已無法使用');
});

test('側欄：正在看某個已無法使用的 Agent 時，那一區自動展開並標示目前頁', () => {
  const html = sidebar({ route: { view: 'agent-dm', id: past.agent_id }, pastAgents: [past] });
  expect(html).toContain('data-section="past-agents" open=""');
  expect(html).toMatch(/aria-current="page"[^>]*><span class="label">@Agent · 11\/20/);
});

const message = (id: string, role: 'user' | 'staff', body: string): DmThreadMessage => ({
  id, owner_id: 'usr_alice', agent_id: hiddenAgentId, role, body, task_id: null, approval_id: null,
  created_at: '2026-11-20T03:00:00.000Z',
});

test('S6p-76（含 S-1）舊紀錄照後端回傳的樣子顯示：agent_id 已是 agt_hidden 也不會被濾掉', () => {
  const html = renderToStaticMarkup(<PastThread more={false} agents={{ api: {} as AgentsApi, tier: 'inner' }}
    items={[message('stm_1', 'user', '幫我整理清單（假資料）'), message('stm_2', 'staff', '整理好了（假資料）')]} />);
  expect(html).toContain('aria-label="Agent 私訊（唯讀）"');
  expect(html).toContain('幫我整理清單（假資料）');
  expect(html).toContain('整理好了（假資料）');
  expect(html).toContain('<strong>我</strong>');
  expect(html).toContain('<strong>@Agent</strong>');
});

test('唯讀頁：最上面一行說明，沒有輸入框、附檔、停止或補充指示', () => {
  const api = { dm: { thread: () => new Promise(() => undefined) } } as unknown as AgentsApi;
  const html = renderToStaticMarkup(<PastAgentDm agents={{ api, tier: 'inner', resync: 0 }} subscribe={() => () => undefined} past={past} />);
  expect(html).toContain(pastAgentNotice);
  expect(pastAgentNotice).toBe('你已沒有這個 Agent 的使用權，只能看過去的紀錄。');
  expect(html).toContain('私訊：@Agent');
  for (const control of ['<textarea', '<input', 'contenteditable', '送出', '附檔', '停止', '補充']) expect(html).not.toContain(control);
});

test('假資料：清單只有 id 和日期；舊紀錄帶 agt_hidden；能用的 Agent 不在清單裡', async () => {
  const s5a = createMockS5a({ id: 'usr_alice', name: 'Alice' }, { stepMs: 0 });
  const list = await s5a.pastAgents();
  expect(list).toEqual([{ agent_id: 'agt_s5a_retired', last_message_at: '2026-11-20T03:01:00.000Z' }]);
  const usable = (await s5a.agents()).map(agent => agent.id);
  expect(usable).not.toContain('agt_s5a_retired');
  const page = await s5a.thread('agt_s5a_retired');
  expect(page.items.length).toBe(2);
  expect(page.items.every(item => item.agent_id === hiddenAgentId)).toBe(true);
  expect(() => s5a.thread('agt_never')).toThrow();
});
