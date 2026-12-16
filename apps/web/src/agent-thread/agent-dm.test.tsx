import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { Approval } from '@brain-ripple/contracts/a2a';

import type { AgentsState } from '../use-agents.ts';
import { ApprovalInline } from './agent-dm.tsx';
import type { DmApi } from './dm-api.ts';

const card: Approval = {
  id: 'apr_1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice',
  action: '對外寄出郵件', detail: '寄給客戶', status: 'pending', decided_by: null, decided_at: null,
  created_at: '2026-12-07T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
};
// Rendering only: nothing is pressed, so the state and API are never called.
const agents = {} as AgentsState;
const dm = {} as DmApi;

test('in the Agent DM only the asker presses the A3 card; someone with approve on the Agent does not', () => {
  const forAlice = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_alice" dm={dm} onDecided={vi.fn()} />);
  expect(forAlice).not.toContain('disabled=""');
  expect(forAlice).not.toContain('只有原始提問人可以決定');
  const forBob = renderToStaticMarkup(<ApprovalInline approval={card} agents={agents} me="usr_bob" dm={dm} onDecided={vi.fn()} />);
  expect(forBob).toContain('只有原始提問人可以決定');
  expect(forBob.match(/disabled=""/g)).toHaveLength(3);
  expect(forBob).not.toContain('表情回應');
  expect(forAlice).toContain('表情回應');
});
