// The text box on the card of a held reply, typed into. FAKE data only.
import type { DecisionCard } from '@brain-ripple/contracts/a2a';
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';

import { installFakeDom, typeIn } from '../agent-thread/fake-dom.ts';

const page = installFakeDom();
const { createRoot } = await import('react-dom/client');
const { DecisionCardView } = await import('./decision-card.tsx');

let close = () => { /* set by the test */ };
afterEach(() => { act(() => { close(); }); close = () => { /* closed */ }; });

const now = Date.parse('2026-12-05T02:00:00Z');
const held: DecisionCard = {
  id: 'dcc_1', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: 'usr_alice',
  question: '這則 Agent 回覆涉及金額，頻道裡先顯示固定句。你要核准（可以改字）還是放棄？',
  options: [{ id: 'approve', label: '核准（可改字）', detail: '' }, { id: 'discard', label: '放棄這則回覆', detail: '' }],
  recommended: null, risk: '', on_timeout: 'stay', status: 'pending', answer: null, answered_at: null,
  due_at: '2026-12-05T05:00:00.000Z', created_at: '2026-12-05T01:00:00.000Z',
  speech_draft: '假回覆', held_message_id: 'msg_00000000-0000-4000-8000-000000000001',
};
const inBoxNote = '框裡的字有看不見或會改變文字方向的字，框裡標不出來。不放心就整段刪掉重打，或不要核准。';

test('a character that does not show, typed into the box of a held reply, is said under the box until it is gone', () => {
  const box = page.createElement('div');
  page.body.appendChild(box);
  const root = createRoot(box as unknown as Element);
  close = () => { root.unmount(); page.body.removeChild(box); };
  act(() => {
    root.render(<DecisionCardView card={held} agentName="研究助理" me="usr_alice" now={now}
      onAnswer={() => Promise.resolve()} onRelease={() => Promise.resolve()} />);
  });
  const field = box.querySelector('textarea');
  if (!field) throw new Error('the card has no text box');
  expect(box.textContent).not.toContain(inBoxNote);
  act(() => { typeIn(field, '假回覆\u202E改過'); });
  expect(box.textContent.split(inBoxNote)).toHaveLength(2);
  act(() => { typeIn(field, '假回覆改過'); });
  expect(box.textContent).not.toContain(inBoxNote);
});
