import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import type { LevelRaise } from '@brain-ripple/contracts/dm';

import { RaiseCard } from './raise-card.tsx';
import { mergeRaises } from './thread-model.ts';

test('raise cards: the list read and the live events merge per task, and an ended card never gets its buttons back', () => {
  const raise = (id: string, status: LevelRaise['status'], taskId = 'tsk_1', at = '2026-12-11T01:00:00.000Z'): LevelRaise => ({
    id, task_id: taskId, agent_id: 'agt_pm', origin_user_id: 'usr_alice', from_level: 'A1', to_level: 'A2',
    abilities: [], reason: '我需要發到頻道。', status, decided_at: null, created_at: at,
  });
  const seen = (state: ReadonlyMap<string, LevelRaise[]>) => [...state].map(([task, cards]) => [task, cards.map(card => card.id + ' ' + card.status)]);
  // The server lists the newest first; the conversation shows them in the order asked.
  const loaded = mergeRaises(new Map(), [raise('lvr_2', 'pending', 'tsk_1', '2026-12-11T02:00:00.000Z'), raise('lvr_1', 'expired'), raise('lvr_3', 'pending', 'tsk_2')]);
  expect(seen(loaded)).toEqual([['tsk_1', ['lvr_1 expired', 'lvr_2 pending']], ['tsk_2', ['lvr_3 pending']]]);
  const decided = mergeRaises(loaded, [raise('lvr_3', 'approved', 'tsk_2')]);
  // A read that started before the press answers last.
  expect(seen(mergeRaises(decided, [raise('lvr_3', 'pending', 'tsk_2')]))[1]).toEqual(['tsk_2', ['lvr_3 approved']]);
  expect(seen(mergeRaises(loaded, [raise('lvr_3', 'expired', 'tsk_2')]))[1]).toEqual(['tsk_2', ['lvr_3 expired']]);
});

test('the 幕僚 raise card is the DM\'s card: only the asker can press the buttons', () => {
  const raise: LevelRaise = {
    id: 'lvr_1', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice', from_level: 'A1', to_level: 'A2',
    abilities: [], reason: '我需要發到頻道。', status: 'pending', decided_at: null, created_at: '2026-12-11T01:00:00.000Z',
  };
  const dm = { decideLevelRaise: vi.fn() } as unknown as Parameters<typeof RaiseCard>[0]['dm'];
  const asker = renderToStaticMarkup(<RaiseCard raise={raise} me="usr_alice" dm={dm} />);
  expect(asker).toContain('從 A1 放寬到 A2');
  expect(asker).toContain('只放寬這件工作');
  expect(asker).toContain('在頻道發文');
  const other = renderToStaticMarkup(<RaiseCard raise={raise} me="usr_bob" dm={dm} />);
  expect(other).toContain('只有原始提問人可以決定。');
  // Someone else sees the two choices turned off; nothing the asker has is off.
  const off = (html: string) => [...html.matchAll(/<button[^>]*>/g)].map(([tag]) => tag.includes('disabled'));
  expect(off(asker)).not.toHaveLength(0);
  expect(off(asker)).not.toContain(true);
  expect(off(other)).toEqual([true, true]);
});

test('a waiting raise card has no ✅ / ❌ under it; the asker decides with its own buttons', () => {
  const raise: LevelRaise = {
    id: 'lvr_1', task_id: 'tsk_1', agent_id: 'agt_pm', origin_user_id: 'usr_alice', from_level: 'A1', to_level: 'A2',
    abilities: [], reason: '我需要發到頻道。', status: 'pending', decided_at: null, created_at: '2026-12-11T01:00:00.000Z',
  };
  const dm = { decideLevelRaise: vi.fn() } as unknown as Parameters<typeof RaiseCard>[0]['dm'];
  const waiting = renderToStaticMarkup(<RaiseCard raise={raise} me="usr_alice" dm={dm} />);
  expect(waiting).not.toContain('表情回應');
  expect(waiting).not.toContain('✅');
  expect(waiting).not.toContain('❌');
  // Real buttons with their words as names, not disabled: a keyboard or a screen reader reaches them.
  expect(waiting).toMatch(/<button type="button"(?![^>]*disabled)[^>]*>只放寬這件工作<\/button>/);
  expect(waiting).toMatch(/<button type="button"(?![^>]*disabled)[^>]*>不放寬<\/button>/);
  // A decided card is one line with no buttons at all (it never had reactions): these lines only guard that.
  const decided = renderToStaticMarkup(<RaiseCard raise={{ ...raise, status: 'approved', decided_at: '2026-12-11T01:01:00.000Z' }}
    me="usr_alice" dm={dm} />);
  expect(decided).toContain('放寬卡：從 A1 放寬到 A2');
  expect(decided).not.toContain('表情回應');
  expect(decided).not.toContain('✅');
});
