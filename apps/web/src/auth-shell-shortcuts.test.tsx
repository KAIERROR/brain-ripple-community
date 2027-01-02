// The keyboard shortcuts belong to the signed-in app: the sign-in page has none. FAKE data only.
import type { SessionUser } from '@brain-ripple/contracts/auth';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { acceptedNoticeApi } from './join-notice.tsx';
import { createMockChat } from './mock-chat.ts';
import { createMockMembers } from './mock-members.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { createMockWorkspace } from './mock-workspace.ts';
import { createMockAgentFolders } from './nav/agent-folders-api.ts';
import { createMockSidebar } from './nav/sidebar-api.ts';
import { openPage } from './test-page.ts';

// Stands in for the jump menu's window: this page cannot draw it.
vi.mock('./command-menu/command-menu.tsx', () => ({
  CommandMenu: ({ open, source }: { open: boolean; source: { me: string } }) => open ? <p>{'選單：' + source.me}</p> : null,
}));

const alice: SessionUser = { id: 'usr_alice', name: '小艾' };
const signInButton = '用 Google 帳號登入';
const listed = '打開快捷鍵清單';

/** The server: who is signed in (nobody: the session answer is null and everything else is 401). */
function fakeServer(signedIn?: SessionUser) {
  const server = { signedIn };
  const answers: Record<string, () => unknown> = {
    '/api/me': () => ({ user_id: alice.id, tenant_id: 'tnt_belltech', tenant_role: 'member' }),
    '/api/agents': () => ({ items: [] }),
    '/api/tasks': () => ({ items: [] }),
    '/api/approvals': () => ({ items: [] }),
    '/api/staff/messages': () => ({ items: [], has_more: false }),
    '/api/auth/sign-out': () => { server.signedIn = undefined; return { success: true }; },
  };
  vi.stubGlobal('fetch', (path: string) => {
    const [route = ''] = path.split('?');
    const reply = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (route === '/api/auth/get-session') {
      return reply(200, server.signedIn ? { user: server.signedIn, session: { activeOrganizationId: 'tnt_belltech' } } : null);
    }
    if (!server.signedIn) return reply(401, { error: { code: 'UNAUTHORIZED' } });
    const answer = answers[route];
    return answer ? reply(200, answer()) : reply(404, { error: { code: 'NOT_FOUND' } });
  });
}

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens the app as main.tsx does. Screens that this test is not about use the preview's fake data. */
async function openApp() {
  const page = openPage('#/skills');
  // This page has no windows of its own; the list of shortcuts is one.
  Object.assign(Object.getPrototypeOf(page.root) as object, { showModal: () => undefined, close: () => undefined });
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

/** The key with ⌘ or Ctrl, whichever this computer has. Whether the app took it from the browser. */
function hold(key: string, code: string) {
  const mac = navigator.userAgent.includes('Mac');
  const preventDefault = vi.fn();
  const event = {
    type: 'keydown', key, code, metaKey: mac, ctrlKey: !mac, shiftKey: false, altKey: false, repeat: false, preventDefault,
  };
  (document as unknown as { send: (event: object, capture: boolean) => void }).send(event, false);
  return preventDefault.mock.calls.length > 0;
}
const slash = () => hold('/', 'Slash');
const jump = () => hold('k', 'KeyK');
const jumpMenu = '選單：' + alice.id;

test('on the sign-in page the shortcut is left to the browser and opens nothing', async () => {
  fakeServer();
  const page = await openApp();
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(slash()).toBe(false);
  expect(page.shown()).not.toContain(listed);
});

test('signed in, the shortcut opens the list; signing out takes the list and the shortcut away', async () => {
  fakeServer(alice);
  const page = await openApp();
  await vi.waitFor(() => { expect(page.shown()).toContain('帳號：' + alice.name); }, 10_000);
  // The app listens just after its first drawing.
  await vi.waitFor(() => { expect(slash()).toBe(true); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(listed); }, 10_000);
  page.press('帳號：' + alice.name);
  await vi.waitFor(() => { page.press('登出'); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(page.shown()).not.toContain(listed);
  await vi.waitFor(() => { expect(slash()).toBe(false); }, 10_000);
});

test('the jump menu opens for who is signed in only: not on the sign-in page, and signing out takes it away', async () => {
  fakeServer(alice);
  const page = await openApp();
  await vi.waitFor(() => { expect(page.shown()).toContain('帳號：' + alice.name); }, 10_000);
  await vi.waitFor(() => { expect(jump()).toBe(true); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(jumpMenu); }, 10_000);
  page.press('帳號：' + alice.name);
  await vi.waitFor(() => { page.press('登出'); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(page.shown()).not.toContain(jumpMenu);
  await vi.waitFor(() => { expect(jump()).toBe(false); }, 10_000);
  expect(page.shown()).not.toContain(jumpMenu);
});
