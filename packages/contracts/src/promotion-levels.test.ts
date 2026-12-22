import { describe, expect, test } from 'vitest';

import { promotionCreate, promotionLevelNotes, promotionLevels } from './promotions.ts';

describe('promotion levels', () => {
  test('a work item starts at the channel level and may only go narrower', () => {
    expect(promotionLevels('work_item', 'public')).toEqual(['internal', 'public', 'confidential', 'secret']);
    expect(promotionLevels('work_item', 'internal')).toEqual(['internal', 'confidential', 'secret']);
    expect(promotionLevels('work_item', 'confidential')).toEqual(['confidential', 'secret']);
    expect(promotionLevels('work_item', 'secret')).toEqual(['secret']);
  });

  test('a decision starts confidential, comes only from a public or internal channel, never wider than it', () => {
    expect(promotionLevels('decision', 'public')).toEqual(['confidential', 'public', 'internal', 'secret']);
    expect(promotionLevels('decision', 'internal')).toEqual(['confidential', 'internal', 'secret']);
    expect(promotionLevels('decision', 'confidential')).toEqual([]);
    expect(promotionLevels('decision', 'secret')).toEqual([]);
  });

  test('the wide levels say who will read them', () => {
    expect(Object.keys(promotionLevelNotes).sort()).toEqual(['internal', 'public']);
    expect(promotionLevelNotes.public).toContain('訪客');
  });

  test('a channel promotion may name a level; a DM promotion may not', () => {
    const channel = { source_kind: 'channel', channel_id: 'chn_1', message_ids: ['msg_1'], target_kind: 'decision', title: 'FAKE' };
    expect(promotionCreate.safeParse({ ...channel, data_level: 'internal' }).success).toBe(true);
    expect(promotionCreate.safeParse({ ...channel, data_level: 'nope' }).success).toBe(false);
    const dm = { source_kind: 'dm', dm_id: 'dm_1', message_ids: ['dmm_1'], target_kind: 'work_item', title: 'FAKE' };
    expect(promotionCreate.safeParse(dm).success).toBe(true);
    expect(promotionCreate.safeParse({ ...dm, data_level: 'internal' }).success).toBe(false);
  });
});
