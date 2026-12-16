import './zod-csp.ts';
import { createRoot } from 'react-dom/client';

import { App } from './app.tsx';
import { createMockChat } from './mock-chat.ts';
import { createMockDataTables } from './mock-data-tables.ts';
import { createMockMembers } from './mock-members.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { DesktopHome, isDesktopHome, pickSurface } from './desktop-home.tsx';
import { createMockWorkspace } from './mock-workspace.ts';
import { createMockDispatch } from './mock-dispatch.ts';
import { createMockSidebar } from './nav/sidebar-api.ts';
import { createMockAgentFolders } from './nav/agent-folders-api.ts';
import { createMockAgentConversations } from './mock-agent-conversations.ts';
import { acceptedNoticeApi } from './join-notice.tsx';
import type { MockWorkspace } from './mock-workspace.ts';
import { isNotchSurface, NotchSurface } from './notch.tsx';
import './theme.css';
import './style.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing root element');
const mock = import.meta.env['VITE_CHAT_MOCK'] === '1';
const workspaces = new Map<string, MockWorkspace>();
const workspace = (user: { id: string; name: string }) => {
  const found = workspaces.get(user.id) ?? createMockWorkspace(user);
  workspaces.set(user.id, found);
  return found;
};
const unitStores = new Map<string, ReturnType<typeof createMockOrgUnits>>();
const orgUnits = (user: { id: string; name: string }) => {
  const found = unitStores.get(user.id) ?? createMockOrgUnits(user);
  unitStores.set(user.id, found);
  return found;
};
const conversationStores = new Map<string, ReturnType<typeof createMockAgentConversations>>();
const conversations = (user: { id: string; name: string }) => {
  const { agents } = workspace(user);
  const found = conversationStores.get(user.id) ?? createMockAgentConversations(() => agents.agents(), workspace(user).dm);
  conversationStores.set(user.id, found);
  return found;
};
const surface = pickSurface(isNotchSurface(), isDesktopHome());
if (surface === 'notch') createRoot(container).render(<NotchSurface />);
else if (surface === 'desktop_home') createRoot(container).render(<DesktopHome />);
else createRoot(container).render(<App {...(mock && {
  chatApi: (user: { id: string; name: string }) => conversations(user).live(createMockChat(user)),
  dispatchApi: createMockDispatch,
  agentsApi: (user: { id: string; name: string }) => workspace(user).agents,
  s5aApi: (user: { id: string; name: string }) => workspace(user).s5a,
  membersApi: (user: { id: string; name: string }) => createMockMembers(user),
  noticeApi: acceptedNoticeApi,
  removalApi: null,
  sidebarApi: (user: { id: string; name: string }) => createMockSidebar(user.id),
  agentFoldersApi: (user: { id: string; name: string }) => createMockAgentFolders(user.id, () => workspace(user).agents.agents()),
  agentConversationsApi: (user: { id: string; name: string }) => conversations(user).api,
  orgUnitsApi: (user: { id: string; name: string }) => orgUnits(user),
  tablesApi: (user: { id: string; name: string }) => createMockDataTables(user.id),
})} />);
