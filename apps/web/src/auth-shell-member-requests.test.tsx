// Requests to raise somebody's tier follow who is signed in: nothing is asked before that, each person asks for their own
// list, and no name stays on the screen once the session is over. The real App and sign-in shell on a fake server (FAKE
// data); screens this test is not about use the preview's fake data.
import type { SessionUser } from '@brain-ripple/contracts/auth';
import type { MemberRequestView } from '@brain-ripple/contracts/member-requests';
import type { Tier } from '@brain-ripple/contracts/members';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { expiredText } from './auth-shell.tsx';
import { acceptedNoticeApi } from './join-notice.tsx';
import { createMockChat } from './mock-chat.ts';
import { createMockMembers } from './mock-members.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { createMockWorkspace } from './mock-workspace.ts';
import { createMockAgentFolders } from './nav/agent-folders-api.ts';
import { createMockSidebar } from './nav/sidebar-api.ts';
import { openPage } from './test-page.ts';

type Person = SessionUser & { tier: Tier };
const alice: Person = { id: 'usr_alice', name: '小艾', tier: 'core' };
const bob: Person = { id: 'usr_bob', name: '小博', tier: 'inner' };
const signInButton = '用 Google 帳號登入';
const listPath = '/api/member-requests';
const time = '2026-12-14T01:00:00.000Z';
const newcomer = { id: 'usr_newcomer', name: '假資料新同事' };
const friend = { id: 'usr_friend', name: '假資料老朋友' };

/** What waits for Alice to decide, and what Bob asked for. */
const toDecide: MemberRequestView = {
  view: 'reviewer', id: 'mcr_' + 'a'.repeat(32), subject: { ...newcomer, email: 'newcomer@example.test' },
  requester: { ...newcomer, email: 'newcomer@example.test' }, from_tier: 'outer', current_tier: 'outer', to_tier: 'inner', status: 'open',
  outcome: null, created_at: time, decided_at: null, decided_by: null, snoozed_until: null, comments_visible_to_requester: true,
};
const asked: MemberRequestView = {
  view: 'requester', id: 'mcr_' + 'b'.repeat(32), subject: friend, to_tier: 'inner', state: 'open', created_at: time, decided_at: null,
};

/** The server: who is signed in (nobody: the session answer is null and everything else is 401), and what was asked. */
function fakeServer(signedIn?: Person) {
  const server = { signedIn, asked: [] as string[] };
  const answers: Record<string, (person: Person) => unknown> = {
    '/api/me': person => ({ user_id: person.id, tenant_id: 'tnt_belltech', tenant_role: 'member', tier: person.tier }),
    '/api/agents': () => ({ items: [] }),
    '/api/tasks': () => ({ items: [] }),
    '/api/approvals': () => ({ items: [] }),
    '/api/staff/messages': () => ({ items: [], has_more: false }),
    [listPath]: person => ({ items: [person.tier === 'core' ? toDecide : asked], next_before: null }),
    '/api/auth/sign-out': () => { server.signedIn = undefined; return { success: true }; },
  };
  vi.stubGlobal('fetch', (path: string) => {
    server.asked.push(path);
    const [route = ''] = path.split('?');
    const reply = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status }));
    if (route === '/api/auth/get-session') {
      const person = server.signedIn;
      return reply(200, person ? { user: { id: person.id, name: person.name }, session: { activeOrganizationId: 'tnt_belltech' } } : null);
    }
    if (!server.signedIn) return reply(401, { error: { code: 'UNAUTHORIZED' } });
    const answer = answers[route];
    return answer ? reply(200, answer(server.signedIn)) : reply(404, { error: { code: 'NOT_FOUND' } });
  });
  return server;
}

const listsAsked = (server: { asked: string[] }) => new Set(server.asked.filter(path => path.startsWith(listPath)));

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens the app as main.tsx does, at the home page. The requests come from the fake server, through the real reader. */
async function openHome() {
  const page = openPage('#/');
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
  return page;
}

async function openWithRequest(name: string) {
  const page = await openHome();
  await vi.waitFor(() => { expect(page.shown()).toContain(name); }, 10_000);
  expect(page.shown()).not.toContain(signInButton);
  return page;
}

test('before signing in no request to change a tier is asked for or shown', async () => {
  const server = fakeServer();
  const page = await openHome();
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(page.shown()).not.toContain(newcomer.name);
  expect(server.asked).toEqual(['/api/auth/get-session']);
});

test('who is signed in decides which requests are asked for: core what waits for them, a colleague their own', async () => {
  const forAlice = fakeServer(alice);
  const alices = await openWithRequest(newcomer.name);
  expect(listsAsked(forAlice)).toEqual(new Set([listPath + '?state=open']));
  expect(alices.shown()).not.toContain(friend.name);
  close();

  vi.resetModules();
  const forBob = fakeServer(bob);
  const bobs = await openWithRequest(friend.name);
  expect(listsAsked(forBob)).toEqual(new Set([listPath]));
  expect(bobs.shown()).not.toContain(newcomer.name);
});

test('a session that ended (401) takes the requests to change a tier off the home page and says to sign in again', async () => {
  const server = fakeServer(alice);
  const page = await openWithRequest(newcomer.name);
  server.signedIn = undefined;
  page.comeBack();
  await vi.waitFor(() => { expect(page.shown()).toContain(expiredText); }, 10_000);
  expect(page.shown()).toContain(signInButton);
  expect(page.shown()).not.toContain(newcomer.name);
});

test('signing out takes the requests to change a tier off the home page', async () => {
  const server = fakeServer(alice);
  const page = await openWithRequest(newcomer.name);
  page.press('帳號：' + alice.name);
  await vi.waitFor(() => { page.press('登出'); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(server.signedIn).toBeUndefined();
  expect(page.shown()).not.toContain(expiredText);
  expect(page.shown()).not.toContain(newcomer.name);
});
