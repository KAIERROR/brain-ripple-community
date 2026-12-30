// FAKE DATA. an in-memory stand-in for GET /api/agent-limits/me, /api/agent-pauses and the Agent's
// accept_agent_questions (agent-a2a-settings.tsx), so the Agent page and the home reminder can be previewed
// (VITE_CHAT_MOCK=1) and tested. The first of my Agents is at 12 of 15, my total at 21 of 30, and a limit was hit 3 days
// in a row so the home card shows. As the API does: only my own Agents, and the switch on a personal Agent only.
import { agentLimitStreakDays } from '@brain-ripple/contracts/a2a';
import type { AgentLimitsMe } from '@brain-ripple/contracts/a2a';
import { a2aAgentDailyLimit } from '@brain-ripple/contracts/policy';

import type { AgentA2aApi } from './agent-a2a-settings.tsx';
import type { AgentDetail } from './agents-api.ts';
import { ApiFailure } from './api.ts';

export function createMockA2a(agents: readonly AgentDetail[], me: string, options: { streakDays?: number } = {}): AgentA2aApi {
  const streak = options.streakDays ?? agentLimitStreakDays;
  const pauses: NonNullable<AgentLimitsMe['my_pauses']> = [];
  let serial = 0;
  return {
    limits: () => {
      const rows = agents.filter(agent => agent.owner_id === me)
        .map((agent, index) => ({ agent_id: agent.id, today: [12, 6, 3][index] ?? 0, limit: a2aAgentDailyLimit }));
      return Promise.resolve({
        agents: rows, mine: { today: rows.reduce((sum, row) => sum + row.today, 0), hour: 0 },
        streak_days: streak, reminder: streak >= agentLimitStreakDays, my_pauses: pauses.map(pause => ({ ...pause })),
      });
    },
    setAccept: (agentId, accept) => {
      const found = agents.find(agent => agent.id === agentId);
      if (!found || (found.kind === 'personal' && found.owner_id !== me)) return Promise.reject(new ApiFailure(404));
      if (found.kind !== 'personal') return Promise.reject(new ApiFailure(400));
      found.accept_agent_questions = accept;
      return Promise.resolve({ ...found });
    },
    pauseAll: () => {
      if (!pauses.some(pause => pause.agent_id === null)) {
        serial += 1;
        pauses.push({ id: `aps_mock_owner${String(serial)}`, agent_id: null, paused_at: new Date().toISOString() });
      }
      return Promise.resolve();
    },
    resume: pauseId => {
      const index = pauses.findIndex(pause => pause.id === pauseId);
      if (index < 0) return Promise.reject(new ApiFailure(404));
      pauses.splice(index, 1);
      return Promise.resolve();
    },
  };
}

