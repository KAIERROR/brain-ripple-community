// An Agent's 記憶 follows who is signed in: the session's person is the one the Agent's page checks against its owner.
// The real App and sign-in shell on a fake server (FAKE data); screens this test is not about use the preview's fake data.
import type { SessionUser } from '@brain-ripple/contracts/auth';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { deniedText } from './agent-thread/agent-memory.tsx';
import { acceptedNoticeApi } from './join-notice.tsx';
import { createMockChat } from './mock-chat.ts';
import { createMockMembers } from './mock-members.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { createMockWorkspace } from './mock-workspace.ts';
import { createMockAgentFolders } from './nav/agent-folders-api.ts';
import { createMockSidebar } from './nav/sidebar-api.ts';
import { openPage } from './test-page.ts';

const alice: SessionUser = { id: 'usr_alice', name: '小艾' };
const bob: SessionUser = { id: 'usr_bob', name: '小博' };
const agentName = '潮汐測試員';
const signInButton = '用 Google 帳號登入';
const noteBody = '假資料：週會改到週二早上';
const time = '2026-12-14T01:00:00.000Z';
/** Alice's Agent, which Bob may also use. */
const agent = {
  id: 'agt_tide', tenant_id: 'tnt_belltech', kind: 'personal', name: agentName, avatar: null, title: null, owner_id: alice.id,
  runtime: 'bridge', model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
  capability: { summary: '假資料', skills: [], examples: [] }, home_channel_id: null, status: 'idle', template_id: null,
  created_at: time, updated_at: time, my_use: 'approve',
};
const memoriesPath = '/api/agents/' + agent.id + '/memories';
const note = {
  id: 'mem_tide_1', agent_id: agent.id, body: noteBody, pinned: false, status: 'active', written_by: 'owner',
  data_level: 'internal', created_at: time, updated_at: time,
  source: { task_id: null, task_title: null, channel_id: null, channel_name: null, work_item_id: null, external: [] },
};

/** The server: who is signed in (nobody: the session answer is null and everything else is 401), and what was asked. */
function fakeServer(signedIn: SessionUser) {
  const server: { signedIn: SessionUser | undefined; asked: string[] } = { signedIn, asked: [] };
  const answers: Record<string, (user: SessionUser) => unknown> = {
    '/api/me': user => ({ user_id: user.id, tenant_id: 'tnt_belltech', tenant_role: 'member' }),
    '/api/agents': () => ({ items: [agent] }),
    '/api/tasks': () => ({ items: [] }),
    '/api/approvals': () => ({ items: [] }),
    '/api/staff/messages': () => ({ items: [], has_more: false }),
    // Only the owner would get the notes; the page must not ask for anyone else.
    [memoriesPath]: user => user.id === agent.owner_id
      ? { items: [note], pending_count: 0, total: 1, pinned_bytes: 0, hidden_above_level: 0, max_data_level: 'internal' }
      : undefined,
    '/api/auth/sign-out': () => { server.signedIn = undefined; return { success: true }; },
  };
  vi.stubGlobal('fetch', (path: string) => {
    const [route = ''] = path.split('?');
    server.asked.push(route);
    const reply = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (route === '/api/auth/get-session') {
      return reply(200, server.signedIn ? { user: server.signedIn, session: { activeOrganizationId: 'tnt_belltech' } } : null);
    }
    if (!server.signedIn) return reply(401, { error: { code: 'UNAUTHORIZED' } });
    const answer = answers[route]?.(server.signedIn);
    return answer === undefined ? reply(404, { error: { code: 'NOT_FOUND' } }) : reply(200, answer);
  });
  return server;
}

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens the app as main.tsx does, straight at the Agent's page, and waits until that page is on screen. */
async function openAgentPage() {
  const page = openPage('#/agent/' + agent.id);
  const { createRoot } = await import('react-dom/client');
  const { App } = await import('./app.tsx');
  const user = { id: 'usr_fake', name: '假資料' };
  const workspace = createMockWorkspace(user);
  const units = createMockOrgUnits(user);
  const root = createRoot(page.root);
  close = () => { root.unmount(); };
  root.render(<App chatApi={createMockChat} s5aApi={() => workspace.s5a} membersApi={createMockMembers} noticeApi={acceptedNoticeApi}
    removalApi={null} sidebarApi={signedIn => createMockSidebar(signedIn.id)} orgUnitsApi={() => units}
    agentFoldersApi={signedIn => createMockAgentFolders(signedIn.id, () => Promise.resolve([]))} />);
  await vi.waitFor(() => { expect(page.shown()).toContain('它正在處理我的事'); }, 10_000);
  expect(page.shown()).not.toContain(signInButton);
  return page;
}

test('signed in as the Agent\'s owner, its page asks for the notes and shows them; signing out takes them off the screen', async () => {
  const server = fakeServer(alice);
  const page = await openAgentPage();
  await vi.waitFor(() => { expect(page.shown()).toContain(noteBody); }, 10_000);
  expect(server.asked).toContain(memoriesPath);
  expect(page.shown()).not.toContain(deniedText);

  page.press('帳號：' + alice.name);
  await vi.waitFor(() => { page.press('登出'); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(server.signedIn).toBeUndefined();
  expect(page.shown()).not.toContain(noteBody);
  expect(page.shown()).not.toContain(agentName);
});

test('signed in as someone else, the same Agent\'s page says only its owner sees the notes and never asks for them', async () => {
  const server = fakeServer(bob);
  const page = await openAgentPage();
  await vi.waitFor(() => { expect(page.shown()).toContain(deniedText); }, 10_000);
  expect(page.shown()).toContain(agentName);
  expect(page.shown()).not.toContain(noteBody);
  expect(server.asked).not.toContain(memoriesPath);
});
