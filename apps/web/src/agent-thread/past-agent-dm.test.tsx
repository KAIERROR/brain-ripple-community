// What an older conversation, with an Agent that can no longer be used, shows of each message. FAKE data only.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { hiddenAgentId } from '@brain-ripple/contracts/a2a';
import type { DmThreadMessage } from '@brain-ripple/contracts/dm';

import type { AgentsApi } from '../agents-api.ts';
import { PastThread } from './past-agent-dm.tsx';

const message = (id: string, role: 'user' | 'staff', body: string): DmThreadMessage => ({
  id, owner_id: 'usr_alice', agent_id: hiddenAgentId, role, body, task_id: null, approval_id: null,
  created_at: '2026-11-20T03:00:00.000Z',
});

test('in an older conversation the reply is laid out, and what the person typed stays as typed', () => {
  const html = renderToStaticMarkup(<PastThread more={false} agents={{ api: {} as AgentsApi, tier: 'inner' }}
    items={[message('stm_1', 'user', '**我打的**（假資料）'), message('stm_2', 'staff', '**它寫的**（假資料）')]} />);
  expect(html).toContain('<p class="body">**我打的**（假資料）</p>');
  expect(html).toContain('<strong>它寫的</strong>（假資料）');
});
