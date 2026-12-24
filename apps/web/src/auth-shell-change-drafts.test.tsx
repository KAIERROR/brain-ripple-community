// The cards of prepared changes follow who is signed in: nothing is asked before that, a colleague's page never asks, and
// no card stays on the screen once the session is over. The real App and sign-in shell on a fake server (FAKE data);
// screens this test is not about use the preview's fake data.
import type { SessionUser } from '@brain-ripple/contracts/auth';
import { changeDraftApiPaths } from '@brain-ripple/contracts/change-drafts';
import type { ChangeDraftList } from '@brain-ripple/contracts/change-drafts';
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

// The editor needs a real browser.
vi.mock('./composer/rich-input.tsx', async (original) => ({ ...await original<object>(), RichInput: () => null }));

type Person = SessionUser & { tier: Tier };
const alice: Person = { id: 'usr_alice', name: '小艾', tier: 'core' };
const carol: Person = { id: 'usr_carol', name: '小可', tier: 'outer' };
const signInButton = '用 Google 帳號登入';
const newcomer = '假資料新同事';
const time = '2026-12-21T01:00:00.000Z';
const staffOf = (person: Person) => ({
  id: 'agt_staff', tenant_id: 'tnt_belltech', kind: 'staff', name: '幕僚', avatar: null, title: null, owner_id: person.id,
  runtime: 'cloud', model: { engine: 'claude', model: '' }, scope: { space_ids: [], channel_ids: [], tools: [] },
  capability: { summary: '假資料', skills: [], examples: [] }, home_channel_id: null, status: 'idle', template_id: null,
  created_at: time, updated_at: time, my_use: 'approve',
});
const list = (): ChangeDraftList => ({ ended: [], items: [{
  id: 'chd_' + 'a'.repeat(32), agent_id: 'agt_staff', status: 'open', created_at: time,
  expires_at: new Date(Date.now() + 23 * 3_600_000).toISOString(), version: '1'.repeat(64), kind: 'tier',
  subject: { id: 'usr_newcomer', name: newcomer, departments: [], email: 'newcomer@example.test' }, from_tier: 'outer', to_tier: 'inner',
  max_level_before: 'internal', max_level_after: 'confidential', channels_left: 0,
}] });

/** The server: who is signed in (nobody: the session answer is null and everything else is 401), and what was asked. */
function fakeServer(signedIn?: Person) {
  const server = { signedIn, asked: [] as string[] };
  const answers: Record<string, (person: Person) => unknown> = {
    '/api/me': person => ({ user_id: person.id, tenant_id: 'tnt_belltech', tenant_role: 'member', tier: person.tier }),
    '/api/agents': person => ({ items: [staffOf(person)] }),
    '/api/tasks': () => ({ items: [] }),
    '/api/approvals': () => ({ items: [] }),
    '/api/staff/messages': () => ({ items: [], has_more: false }),
    [changeDraftApiPaths.list]: list,
    '/api/auth/sign-out': () => { server.signedIn = undefined; return { success: true }; },
  };
  vi.stubGlobal('fetch', (path: string) => {
    const [route = ''] = path.split('?');
    server.asked.push(route);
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

let close: () => void = () => undefined;
// React looks for a page when it loads, so each test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
// The page and the server stay until the next test puts its own in place: React may still finish work for the closed one.
afterEach(() => { close(); close = () => undefined; });

/** Opens the app as main.tsx does, at the conversation with my own 幕僚. The cards come from the fake server. */
async function openStaff() {
  const page = openPage('#/staff');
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

async function openWithCard() {
  const page = await openStaff();
  await vi.waitFor(() => { expect(page.shown()).toContain(newcomer); }, 10_000);
  expect(page.shown()).not.toContain(signInButton);
  return page;
}

test('before signing in no prepared change is asked for or shown', async () => {
  const server = fakeServer();
  const page = await openStaff();
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(page.shown()).not.toContain(newcomer);
  expect(server.asked).toEqual(['/api/auth/get-session']);
});

test('the page of a colleague asks for no prepared changes', async () => {
  const server = fakeServer(carol);
  const page = await openStaff();
  await vi.waitFor(() => { expect(page.shown()).toContain('幕僚對話'); }, 10_000);
  await vi.waitFor(() => { expect(server.asked).toContain('/api/me'); }, 10_000);
  await new Promise(done => { setTimeout(done, 100); });
  expect(server.asked).not.toContain(changeDraftApiPaths.list);
  expect(page.shown()).not.toContain(newcomer);
});

test('a session that ended (401) takes the prepared changes off the screen and says to sign in again', async () => {
  const server = fakeServer(alice);
  const page = await openWithCard();
  server.signedIn = undefined;
  page.comeBack();
  await vi.waitFor(() => { expect(page.shown()).toContain(expiredText); }, 10_000);
  expect(page.shown()).toContain(signInButton);
  expect(page.shown()).not.toContain(newcomer);
});

test('signing out takes the prepared changes off the screen', async () => {
  const server = fakeServer(alice);
  const page = await openWithCard();
  page.press('帳號：' + alice.name);
  await vi.waitFor(() => { page.press('登出'); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain(signInButton); }, 10_000);
  expect(server.signedIn).toBeUndefined();
  expect(page.shown()).not.toContain(expiredText);
  expect(page.shown()).not.toContain(newcomer);
});
