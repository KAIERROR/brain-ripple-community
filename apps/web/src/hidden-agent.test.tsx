import { expect, test } from 'vitest';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';

import { agentLabel, hiddenAgentLabel } from './agents-views.tsx';
import { canDecideApproval } from './cards/card-rules.ts';

test('a hidden Agent reads 「一位你看不到的 Agent」 and is never looked up; its cards cannot be decided', () => {
  const looked: string[] = [];
  const agentMap = { get: (id: string) => { looked.push(id); return { name: '真名', my_use: 'approve' as const }; } };
  const agents = { agentMap } as never;
  expect(agentLabel(agents, hiddenAgentId)).toBe(hiddenAgentLabel);
  const me = 'usr_me';
  expect(canDecideApproval({ origin_user_id: me, agent_id: hiddenAgentId }, me)).toBe(false);
  expect(canDecideApproval({ origin_user_id: me, agent_id: 'agt_real', hidden: true }, me)).toBe(false);
  expect(looked).toEqual([]);
  expect(agentLabel(agents, 'agt_real')).toBe('真名');
  expect(canDecideApproval({ origin_user_id: me, agent_id: 'agt_real' }, me)).toBe(true);
  expect(canDecideApproval({ origin_user_id: 'usr_other', agent_id: 'agt_real' }, me)).toBe(false);
});
