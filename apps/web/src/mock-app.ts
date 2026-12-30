// What the mock preview (VITE_CHAT_MOCK=1) gives App instead of the server. Only main.tsx loads this file, and only then.
import { acceptedNoticeApi } from './join-notice.tsx';
import { createMockAgentConversations } from './mock-agent-conversations.ts';
import { createMockAudit } from './mock-audit.ts';
import { createMockChangeDrafts } from './mock-change-drafts.ts';
import { createMockChat } from './mock-chat.ts';
import { createMockDataTables } from './mock-data-tables.ts';
import { createMockDispatch } from './mock-dispatch.ts';
import { createMockMemberRequests } from './mock-member-requests.ts';
import { createMockMembers } from './mock-members.ts';
import { createMockOrgUnits } from './mock-org-units.ts';
import { createMockWorkspace } from './mock-workspace.ts';
import type { MockWorkspace } from './mock-workspace.ts';
import { createMockAgentFolders } from './nav/agent-folders-api.ts';
import { createMockSidebar } from './nav/sidebar-api.ts';

interface User { id: string; name: string }

export function mockAppProps() {
  const workspaces = new Map<string, MockWorkspace>();
  const workspace = (user: User) => {
    const found = workspaces.get(user.id) ?? createMockWorkspace(user);
    workspaces.set(user.id, found);
    return found;
  };
  const unitStores = new Map<string, ReturnType<typeof createMockOrgUnits>>();
  const orgUnits = (user: User) => {
    const found = unitStores.get(user.id) ?? createMockOrgUnits(user);
    unitStores.set(user.id, found);
    return found;
  };
  const conversationStores = new Map<string, ReturnType<typeof createMockAgentConversations>>();
  const conversations = (user: User) => {
    const { agents } = workspace(user);
    const found = conversationStores.get(user.id) ?? createMockAgentConversations(() => agents.agents(), workspace(user).dm);
    conversationStores.set(user.id, found);
    return found;
  };
  return {
    chatApi: (user: User) => conversations(user).live(createMockChat(user, workspace(user).called)),
    dispatchApi: createMockDispatch,
    agentsApi: (user: User) => workspace(user).agents,
    s5aApi: (user: User) => workspace(user).s5a,
    membersApi: (user: User) => createMockMembers(user),
    noticeApi: acceptedNoticeApi,
    removalApi: null,
    sidebarApi: (user: User) => createMockSidebar(user.id),
    agentFoldersApi: (user: User) => createMockAgentFolders(user.id, () => workspace(user).agents.agents()),
    agentConversationsApi: (user: User) => conversations(user).api,
    orgUnitsApi: (user: User) => orgUnits(user),
    memberRequestsApi: () => createMockMemberRequests(),
    changeDraftsApi: () => createMockChangeDrafts(),
    tablesApi: (user: User) => createMockDataTables(user.id),
    auditApi: createMockAudit,
  };
}

