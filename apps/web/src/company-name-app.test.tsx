// Signed in, the company's name on the page is the one the server told. FAKE data only.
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

const alice: SessionUser = { id: 'usr_alice', name: '小艾' };
let close: () => void = () => undefined;
// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });
afterEach(() => { close(); close = () => undefined; });

test('signed in, the app takes the name from GET /api/me', async () => {
  const answers: Record<string, unknown> = {
    '/api/auth/get-session': { user: alice, session: { activeOrganizationId: 'tnt_another' } },
    '/api/me': { user_id: alice.id, tenant_id: 'tnt_another', tenant_role: 'member', tenant_name: '測試公司' },
    '/api/agents': { items: [] }, '/api/tasks': { items: [] }, '/api/approvals': { items: [] },
    '/api/staff/messages': { items: [], has_more: false },
  };
  vi.stubGlobal('fetch', (path: string) => {
    const answer = answers[path.split('?')[0] ?? ''];
    return Promise.resolve(answer ? Response.json(answer) : Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
  });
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
  await vi.waitFor(() => { expect(page.shown()).toContain('帳號：' + alice.name); }, 10_000);
  await vi.waitFor(() => { expect(page.shown()).toContain('測試公司'); }, 10_000);
  expect(page.shown()).not.toContain('Bell Tech');
});
