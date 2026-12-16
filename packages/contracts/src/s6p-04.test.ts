import { expect, test } from 'vitest';
import { staffRequest } from './a2a.ts';
import { tierCapabilities, tierChangeRecord } from './members.ts';
import { defaultDataLevel } from './policy.ts';

test('(8) a request without a level gets 內部, capped by the agent position (更外圈 → 公開)', () => {
  expect(staffRequest.parse({ body: '你好' }).data_level).toBeUndefined();
  expect(defaultDataLevel('guest')).toBe('public');
  expect(defaultDataLevel('outer')).toBe('internal');
  expect(defaultDataLevel('inner')).toBe('internal');
  expect(defaultDataLevel('core')).toBe('internal');
  expect(defaultDataLevel(null)).toBe('internal');
});

test('(1) a person promoted to core: from the tier now, to core; not from core, not to another tier', () => {
  const base = {
    id: 'tch_' + 'a'.repeat(32), kind: 'promote', subject: 'user', target_id: 'usr_bob', target_name: 'Bob',
    requested_by: 'usr_alice', requested_by_name: 'Alice', status: 'pending_confirmation',
    created_at: '2026-12-06T00:00:00Z', expires_at: '2026-12-13T00:00:00Z',
  } as const;
  expect(tierChangeRecord.safeParse({ ...base, from_tier: 'inner', to_tier: 'core' }).success).toBe(true);
  expect(tierChangeRecord.safeParse({ ...base, from_tier: 'core', to_tier: 'core' }).success).toBe(false);
  expect(tierChangeRecord.safeParse({ ...base, from_tier: 'outer', to_tier: 'inner' }).success).toBe(false);
  expect(tierChangeRecord.safeParse({ ...base, from_tier: null, to_tier: 'core' }).success).toBe(false);
  expect(tierChangeRecord.safeParse({ ...base, kind: 'downgrade', from_tier: 'core', to_tier: 'inner' }).success).toBe(true);
  expect(tierChangeRecord.safeParse({ ...base, kind: 'remove', from_tier: 'core', to_tier: null }).success).toBe(true);
});

test('(3) the member page table: inner creates channels, outer and guest do not', () => {
  expect(tierCapabilities.inner.create_channel).toBe(true);
  expect(tierCapabilities.outer.create_channel).toBe(false);
  expect(tierCapabilities.guest.create_channel).toBe(false);
});
