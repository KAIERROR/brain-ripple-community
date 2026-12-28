// The list of shortcuts opened over a conversation in which an Agent waits for an approval. FAKE data only.
import type { Approval } from '@brain-ripple/contracts/a2a';
import { act, useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import type { AgentsState } from '../use-agents.ts';
import type { DmApi } from './dm-api.ts';
import { button, enter, installFakeDom } from './fake-dom.ts';

// The message box is an editor that needs a real browser; it is not part of this.
vi.mock('../composer/rich-input.tsx', () => ({ RichInput: () => null }));
const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { ApprovalInline } = await import('./agent-dm.tsx');
const { ShortcutList } = await import('../shortcut-list.tsx');

let close = () => { /* set by the test */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; vi.unstubAllGlobals(); });

const card: Approval = {
  id: 'apr_1', tenant_id: 'tnt_x', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice',
  action: '對外寄出郵件', detail: '寄給客戶', status: 'pending', decided_by: null, decided_at: null,
  created_at: '2026-12-07T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
};

test('with the focus on 「核准這一次」, the shortcut and an Enter after it approve nothing', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
  const decideApproval = vi.fn(() => Promise.resolve(card));
  function Conversation() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <ApprovalInline approval={card} agents={{} as AgentsState} me="usr_alice" dm={{ decideApproval } as unknown as DmApi} onDecided={vi.fn()} />
        <ShortcutList open={open} onOpen={setOpen} />
      </>
    );
  }
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  act(() => { root.render(<Conversation />); });

  const approve = button(box, '核准這一次');
  approve.focus();
  expect(page.activeElement === approve).toBe(true);
  act(() => { page.activeElement.send('keydown', { key: '/', code: 'Slash', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }); });
  expect(page.querySelector('dialog[open]')?.getAttribute('aria-label')).toBe('快捷鍵');
  await act(async () => {
    enter(page);
    enter(page, { repeat: true });
    // An approval would go out a moment after the press.
    await new Promise(resolve => { setTimeout(resolve, 20); });
  });
  expect(decideApproval).not.toHaveBeenCalled();
  expect(button(box, '核准這一次').disabled).toBe(false);
});
