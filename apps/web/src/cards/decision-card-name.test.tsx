// What a decision card is called aloud and what its answered line says: the words of the card as the server sent it. FAKE data only.
import type { DecisionCard } from '@brain-ripple/contracts/a2a';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { decisionSendLabel } from './card-rules.ts';
import { DecisionCardView } from './decision-card.tsx';

const now = Date.parse('2026-12-05T02:00:00Z');
const card: DecisionCard = {
  id: 'dcc_1', task_id: 'tsk_1', agent_id: 'agt_mine', origin_user_id: 'usr_alice', question: '要請 @Agent 一起做嗎？',
  options: [{ id: 'go', label: '請 @Agent 做', detail: '' }, { id: 'wait', label: '先等等', detail: '' }],
  recommended: null, risk: '', on_timeout: 'stay', status: 'pending', answer: null, answered_at: null,
  due_at: '2026-12-05T05:00:00.000Z', created_at: '2026-12-05T01:00:00.000Z',
};
const answered: DecisionCard = { ...card, status: 'answered', answer: { option_id: 'go', note: '' }, answered_at: '2026-12-05T01:30:00.000Z' };
const show = (shown: DecisionCard) => renderToStaticMarkup(
  <DecisionCardView card={shown} agentName="研究助理" me="usr_alice" onAnswer={() => Promise.resolve()} now={now} />);

test('a decision card and its send button are read aloud in the words the card shows', () => {
  const name = 'aria-label="決定卡：要請 @Agent 一起做嗎？"';
  for (const shown of [card, answered, { ...card, due_at: '2026-12-05T01:59:00.000Z' }]) expect(show(shown)).toContain(name);
  expect(decisionSendLabel(card, 'go')).toBe('選「請 @Agent 做」並送出');
});

test('the line of an answered decision card says the option and the question in the words of the card', () => {
  expect(show(answered).replace(/<[^>]*>/g, '')).toBe('已選「請 @Agent 做」：要請 @Agent 一起做嗎？');
});
