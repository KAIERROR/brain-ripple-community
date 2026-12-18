import { expect, test } from 'vitest';

import { accessRequestCreate, accessRequestDecision, accessRequestListQuery, accessRequestOwn } from './access-requests.ts';

const id = 'acr_' + 'a'.repeat(32);

test('a request names one channel or one document, and nothing else', () => {
  expect(accessRequestCreate.safeParse({ kind: 'channel', target_id: 'chn_fake' }).success).toBe(true);
  expect(accessRequestCreate.safeParse({ kind: 'doc', target_id: 'kbd_fake' }).success).toBe(true);
  expect(accessRequestCreate.safeParse({ kind: 'doc', target_id: 'chn_fake' }).success).toBe(false);
  expect(accessRequestCreate.safeParse({ kind: 'channel', target_id: 'kbd_fake' }).success).toBe(false);
  expect(accessRequestCreate.safeParse({ kind: 'space', target_id: 'spc_fake' }).success).toBe(false);
  expect(accessRequestCreate.safeParse({ kind: 'channel', target_id: 'chn_fake', requested_by: 'usr_other' }).success).toBe(false);
});

test('the person who asked sees no name and no way it was declined', () => {
  const own = { view: 'requester', id, kind: 'doc', target_id: 'kbd_fake', created_at: '2026-12-18T00:00:00Z', granted_at: null };
  for (const state of ['open', 'granted', 'withdrawn', 'closed']) {
    expect(accessRequestOwn.safeParse({ ...own, state }).success, state).toBe(true);
  }
  for (const state of ['declined', 'expired', 'void']) {
    expect(accessRequestOwn.safeParse({ ...own, state }).success, state).toBe(false);
  }
  expect(accessRequestOwn.safeParse({ ...own, state: 'open', target: { id: 'kbd_fake', name: 'FAKE' } }).success).toBe(false);
});

test('a list names its side; an answer is grant or decline', () => {
  expect(accessRequestListQuery.safeParse({ view: 'mine' }).success).toBe(true);
  expect(accessRequestListQuery.safeParse({ view: 'to_me', before: id }).success).toBe(true);
  expect(accessRequestListQuery.safeParse({}).success).toBe(false);
  expect(accessRequestListQuery.safeParse({ view: 'all' }).success).toBe(false);
  expect(accessRequestDecision.safeParse({ decision: 'grant' }).success).toBe(true);
  expect(accessRequestDecision.safeParse({ decision: 'void' }).success).toBe(false);
});
