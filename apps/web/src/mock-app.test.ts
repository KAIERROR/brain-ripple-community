import { expect, test, vi } from 'vitest';

vi.mock('./mock-workspace.ts', () => ({ createMockWorkspace: (user: { id: string }) => ({ agents: { of: user.id }, s5a: { of: user.id }, dm: {} }) }));
vi.mock('./mock-agent-conversations.ts', () => ({
  createMockAgentConversations: () => ({ api: { list: 'conversations' }, live: (chat: object) => ({ ...chat, withConversationNews: true }) }),
}));

import { mockAppProps } from './mock-app.ts';

const alice = { id: 'usr_a', name: 'Alice' };
const bob = { id: 'usr_b', name: 'Bob' };

test('the mock page replaces every API it has fake data for, and only those', async () => {
  const props = mockAppProps();
  expect(Object.keys(props).sort()).toEqual(['agentConversationsApi', 'agentFoldersApi', 'agentsApi', 'auditApi', 'changeDraftsApi', 'chatApi', 'dispatchApi',
    'memberRequestsApi', 'membersApi', 'noticeApi', 'orgUnitsApi', 'removalApi', 's5aApi', 'sidebarApi', 'tablesApi']);
  expect(props.removalApi).toBeNull();
  expect(await props.noticeApi.get()).toMatchObject({ accepted: true });
});

test('one person keeps the same fake data across renders, another person gets their own', () => {
  const props = mockAppProps();
  expect(props.agentsApi(alice)).toBe(props.agentsApi({ ...alice }));
  expect(props.s5aApi(alice)).toBe(props.s5aApi({ ...alice }));
  expect(props.orgUnitsApi(alice)).toBe(props.orgUnitsApi({ ...alice }));
  expect(props.agentConversationsApi(alice)).toBe(props.agentConversationsApi({ ...alice }));
  expect(props.agentsApi(bob)).not.toBe(props.agentsApi(alice));
});

test("the mock chat's connection also carries the news of the Agent conversation list", () => {
  expect(mockAppProps().chatApi(alice)).toMatchObject({ withConversationNews: true });
});
