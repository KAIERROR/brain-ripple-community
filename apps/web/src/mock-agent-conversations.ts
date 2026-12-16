import { agentConversationPreviewMax, type AgentConversation } from '@brain-ripple/contracts/sidebar';

import { ApiFailure } from './api.ts';
import type { ChatApi } from './chat-api.ts';
import type { MockS5a } from './mock-s5a.ts';
import { homeSeeds } from './mock-workspace.ts';
import type { AgentConversationsApi } from './nav/agent-conversations-api.ts';

interface Sample { preview: string; minutesAgo?: number; daysAgo?: number; unread: number }
const samples: Record<string, Sample> = {
  寫作助理: { preview: '三篇草稿都在這裡，你挑一篇（假資料）。', daysAgo: 2, unread: 0 },
  週報助理: { preview: '週報寫好了，狀態 ready：本週三件事都整理在第一段（假資料）。', minutesAgo: 12, unread: 2 },
  研究助理: { preview: '排程檢查完了：我只有「每日摘要」一個排程在跑（假資料）。', daysAgo: 1, unread: 1 },
  產品經理: { preview: '§9 已依你的四項決定改完，補上驗收清單（假資料）。', daysAgo: 3, unread: 0 },
};

export function createMockAgentConversations(agents: () => Promise<readonly { id: string; name: string; kind: string }[]>,
  dm: Pick<MockS5a, 'listen' | 'isReceipt'>, now = new Date()) {
  const last = new Map<string, NonNullable<AgentConversation['last_message']>>();
  const read = new Set<string>();
  const unread = new Map<string, number>();
  const handlers = new Set<Parameters<ChatApi['connect']>[0]>();
  const list = async () => (await agents()).map((agent): AgentConversation => {
    const sample = samples[agent.name];
    const at = new Date(now.getTime() - (sample?.minutesAgo ?? 0) * 60_000 - (sample?.daysAgo ?? 0) * 86_400_000);
    return {
      agent_id: agent.id, staff: agent.kind === 'staff', unread_more: false,
      unread: (read.has(agent.id) ? 0 : sample?.unread ?? 0) + (unread.get(agent.id) ?? 0),
      last_message: last.get(agent.id)
        ?? (sample ? { id: 'stm_mock_' + agent.id, role: 'staff', preview: sample.preview, created_at: at.toISOString() } : null),
    };
  });
  const entryOf = async (agentId: string) => (await list()).find(item => item.agent_id === agentId);
  const changed = async (agentId: string) => {
    const conversation = await entryOf(agentId);
    if (conversation) for (const handler of handlers) handler.onEvent({ type: 'agent_conversation.changed', conversation });
  };
  // The work 首頁 starts with (homeSeeds) is not part of the list's sample.
  const seeded = new Set<string>();
  dm.listen(event => {
    if (event.type !== 'staff_message.created') return;
    const { id, agent_id: agentId, role, body, task_id: taskId, created_at } = event.message;
    if (!agentId || dm.isReceipt(id)) return;
    if (taskId && role === 'user' && homeSeeds.includes(body)) seeded.add(taskId);
    if (taskId && seeded.has(taskId)) return;
    last.set(agentId, { id, role, created_at, preview: body.replace(/\s+/gu, ' ').trim().slice(0, agentConversationPreviewMax) });
    if (role === 'staff') unread.set(agentId, (unread.get(agentId) ?? 0) + 1);
    void changed(agentId);
  });
  const api: AgentConversationsApi = {
    list,
    read: async agentId => {
      read.add(agentId);
      unread.delete(agentId);
      const entry = await entryOf(agentId);
      if (!entry) throw new ApiFailure(404);
      return entry;
    },
  };
  return {
    api,
    /** The mock chat's realtime, with the list's own news on it, as the one socket of the real server. */
    live: (chat: ChatApi): ChatApi => ({
      ...chat,
      connect: handler => {
        handlers.add(handler);
        const off = chat.connect(handler);
        return () => { handlers.delete(handler); off(); };
      },
    }),
  };
}
