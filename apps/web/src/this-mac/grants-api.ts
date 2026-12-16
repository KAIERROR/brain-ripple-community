import { agentApiPaths, computerUseGrantList } from '@brain-ripple/contracts/a2a';
import type { z } from 'zod';

import { request } from '../api.ts';

type GrantLists = z.infer<typeof computerUseGrantList>;
export type Grant = GrantLists['items'][number] | GrantLists['mcp_items'][number];
export interface GrantsApi {
  list(): Promise<Grant[]>;
  revoke(id: string): Promise<void>;
}

export const grantMessages = {
  list: { 404: '伺服器還不支援這份清單，請等伺服器更新。', 429: '發太快了，請稍等幾秒。' },
  revoke: { 404: '這項授權已經失效或不是你的。', 429: '發太快了，請稍等幾秒。' },
} as const;

export const serverGrants: GrantsApi = {
  async list() {
    const { items, mcp_items } = computerUseGrantList.parse(await request(agentApiPaths.computerUseGrants, undefined, 'GET', grantMessages.list));
    return [...items, ...mcp_items];
  },
  async revoke(id) { await request(agentApiPaths.computerUseGrant(encodeURIComponent(id)), undefined, 'DELETE', grantMessages.revoke); },
};

const said = (problem: unknown) => problem instanceof Error ? problem.message : '沒有完成，請再試一次。';

/** 收回 one grant, then read the list again from the server, also when 收回 failed (it may already be gone). */
export async function revokeThenReload(grants: GrantsApi, id: string): Promise<{ items?: Grant[]; error: string }> {
  let error = '';
  try { await grants.revoke(id); } catch (problem) { error = said(problem); }
  try { return { items: await grants.list(), error }; } catch (problem) { return { error: error || said(problem) }; }
}

/** FAKE DATA: 研究助理 may use Safari and one MCP tool until each is taken back. */
export function createMockGrants(now: () => Date = () => new Date()): GrantsApi {
  const at = now();
  const shared = {
    agent_id: 'agt_mock_research', agent_name: '研究助理（假資料）', conversation_start_id: 'msg_mock_conv',
    created_at: at.toISOString(), expires_at: new Date(at.getTime() + 8 * 3_600_000).toISOString(),
  };
  let grants: Grant[] = [
    { ...shared, id: 'cug_mock_safari', app: { bundle_id: 'com.apple.Safari', name: 'Safari' } },
    { ...shared, id: 'cug_mock_mcp', mcp: { server_key: '0a1b'.repeat(8), tool: 'search_docs' } },
  ];
  return {
    list: () => Promise.resolve(structuredClone(grants)),
    revoke(id) {
      if (!grants.some(grant => grant.id === id)) return Promise.reject(new Error('這項授權已經失效或不是你的。'));
      grants = grants.filter(grant => grant.id !== id);
      return Promise.resolve();
    },
  };
}

export function currentGrants(): GrantsApi {
  return import.meta.env['VITE_CHAT_MOCK'] === '1' ? createMockGrants() : serverGrants;
}
