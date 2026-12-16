import { expect, test } from 'vitest';

import { decisionEmphasis, expiresSoon } from './card-rules.ts';

test('an approval is 「快到期」 only inside its last hour', () => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  expect(expiresSoon('2026-12-05T10:59:00.000Z', now)).toBe(true);
  expect(expiresSoon('2026-12-05T11:01:00.000Z', now)).toBe(false);
  expect(expiresSoon('2026-12-05T09:59:00.000Z', now)).toBe(false);
});

test('decision cards: cancel on timeout is danger; a risk or 「採用建議」 on timeout warns; otherwise plain', () => {
  expect(decisionEmphasis({ risk: '', on_timeout: 'stay' })).toEqual({ card: '', risk: undefined, timeout: undefined });
  expect(decisionEmphasis({ risk: '會寄給客戶', on_timeout: 'stay' })).toEqual({ card: ' has-warning', risk: 'warn-row', timeout: undefined });
  expect(decisionEmphasis({ risk: '', on_timeout: 'recommended' })).toEqual({ card: ' has-warning', risk: undefined, timeout: 'warn-row' });
  expect(decisionEmphasis({ risk: '會寄給客戶', on_timeout: 'cancel' })).toEqual({ card: ' has-danger', risk: 'warn-row', timeout: 'danger-row' });
});
