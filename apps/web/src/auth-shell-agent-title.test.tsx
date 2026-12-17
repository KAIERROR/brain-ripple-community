import type { SessionUser } from '@brain-ripple/contracts/auth';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { expiredText } from './auth-shell.tsx';
import { createMockChat } from './mock-chat.ts';
import { createMockMembers } from './mock-members.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { createMockWorkspace } from './mock-workspace.ts';
import { acceptedNoticeApi } from './join-notice.tsx';
import { createMockAgentFolders } from './nav/agent-folders-api.ts';
import { createMockSidebar } from './nav/sidebar-api.ts';
import { openPage } from './test-page.ts';

const alice: SessionUser = { id: 'usr_alice', name: '小艾' };
const agentName = '潮汐測試員';
const agentTitle = '假資料產品顧問';
const signInButton = '用 Google 帳號登入';
const time = '2026-12-14T01:00:00.000Z';
const agent = {
  id: 'agt_tide', tenant_id: 'tnt_belltech', kind: 'personal', name: agentName, avatar: null, title: agentTitle, owner_id: alice.id,
  runtime: 'bridge', model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
  capability: { summary: '假資料', skills: [], examples: [] }, home_channel_id: null, status: 'idle', template_id: null,
  created_at: time, updated_at: time, my_use: 'approve',
};

/** The server: who is signed in (nobody: the session answer is null and everything else is 401), and what was asked. */
function fakeServer(signedIn?: SessionUser) {
  const server = { signedIn, asked: [] as string[] };
  const answers: Record<string, () => unknown> = {
    '/api/me': () => ({ user_id: alice.id, tenant_id: 'tnt_belltech', tenant_role: 'member' }),
    '/api/agents': () => ({ items: [agent] }),
    '/api/tasks': () => ({ items: [] }),
    '/api/approvals': () => ({ items: [] }),
    '/api/staff/messages': () => ({ items: [], has_more: false }),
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
    const answer = answers[route];
    return answer ? reply(200, answer()) : reply(404, { error: { code: 'NOT_FOUND' } });
  });
  return server;
}

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens the app as main.tsx does, at the Agent list. Screens that this test is not about use the preview's fake data. */
async function openApp() {
  const page = openPage('#/skills');
  const { createRoot } = await import('react-dom/client');
  const { App } = await import('./app.tsx');
  const workspace = createMockWorkspace(alice);
  const units = createMockOrgUnits(alice);
  const root = createRoot(page.root);
  close = () => { root.unmount(); };
  root.render(<App chatApi={createMockChat} s5aApi={() => workspace.s5a} membersApi={createMockMembers} noticeApi={acceptedNoticeApi}
    removalApi={null} sidebarApi={user => createMockSidebar(user.id)} orgUnitsApi={() => units}
    agentFoldersApi={user => createMockAgentFolders(user.id, () => Promise.resolve([]))} />);
  return page;
}

async function openWorkspace() {
  const page = await openApp();
  await vi.waitFor(() => {
    expect(page.shown()).toContain(agentName);
    expect(page.shown()).toContain(agentTitle);
  }, 10_000);
  expect(page.shown()).not.toContain(signInButton);
  return page;
}

test('before signing in there is only the sign-in page: no Agent is asked for and no name or job title shows', async () => {
  const server = fakeServer();
  const page = await openApp();
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(page.shown()).not.toContain(agentName);
  expect(page.shown()).not.toContain(agentTitle);
  expect(server.asked).toEqual(['/api/auth/get-session']);
});

test('a session that ended (401) takes the Agent names and job titles off the screen and says to sign in again', async () => {
  const server = fakeServer(alice);
  const page = await openWorkspace();
  server.signedIn = undefined;
  page.go('#/agent/' + agent.id);
  await vi.waitFor(() => { expect(page.shown()).toContain(expiredText); }, 10_000);
  expect(server.asked).toContain('/api/agents/' + agent.id);
  // The address stays, so signing in again comes back to the same page.
  expect(page.hash()).toBe('#/agent/' + agent.id);
  expect(page.shown()).toContain(signInButton);
  expect(page.shown()).not.toContain(agentName);
  expect(page.shown()).not.toContain(agentTitle);
});

test('signing out takes the Agent names and job titles off the screen', async () => {
  const server = fakeServer(alice);
  const page = await openWorkspace();
  expect(page.hash()).toBe('#/skills');
  page.press('帳號：' + alice.name);
  await vi.waitFor(() => { page.press('登出'); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(server.signedIn).toBeUndefined();
  expect(page.hash()).toBe('');
  expect(page.shown()).not.toContain(expiredText);
  expect(page.shown()).not.toContain(agentName);
  expect(page.shown()).not.toContain(agentTitle);
});
