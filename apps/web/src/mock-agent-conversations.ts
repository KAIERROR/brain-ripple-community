import type { AgentConversation } from './agent-list.tsx';

interface Sample { preview: string; minutesAgo?: number; daysAgo?: number; unread: number }
const samples: Record<string, Sample> = {
  寫作助理: { preview: '三篇草稿都在這裡，你挑一篇（假資料）。', daysAgo: 2, unread: 0 },
  週報助理: { preview: '週報寫好了，狀態 ready：本週三件事都整理在第一段（假資料）。', minutesAgo: 12, unread: 2 },
  研究助理: { preview: '排程檢查完了：我只有「每日摘要」一個排程在跑（假資料）。', daysAgo: 1, unread: 1 },
  產品經理: { preview: '§9 已依你的四項決定改完，補上驗收清單（假資料）。', daysAgo: 3, unread: 0 },
};

export function sampleConversations(agents: readonly { id: string; name: string }[], now = new Date()) {
  const map = new Map<string, AgentConversation>();
  for (const agent of agents) {
    const sample = samples[agent.name];
    if (!sample) {
      map.set(agent.id, { preview: null, at: null, unread: 0 });
      continue;
    }
    const at = new Date(now.getTime() - (sample.minutesAgo ?? 0) * 60_000 - (sample.daysAgo ?? 0) * 86_400_000);
    map.set(agent.id, { preview: sample.preview, at: at.toISOString(), unread: sample.unread });
  }
  return map;
}
