import { expect, test } from 'vitest';

import {
  memberRequestApply, memberRequestCommentCreate, memberRequestCommentMax, memberRequestCreate, memberRequestListQuery, memberRequestOwn,
} from './member-requests.ts';

const id = 'mcr_' + 'a'.repeat(32);

test('a request names one person and a tier above guest, and nothing else', () => {
  for (const to_tier of ['core', 'inner', 'outer']) {
    expect(memberRequestCreate.safeParse({ subject_id: 'usr_fake', to_tier }).success, to_tier).toBe(true);
  }
  expect(memberRequestCreate.safeParse({ subject_id: 'usr_fake', to_tier: 'guest' }).success).toBe(false);
  expect(memberRequestCreate.safeParse({ subject_id: 'usr_fake', to_tier: 'inner', requested_by: 'usr_other' }).success).toBe(false);
});

test('a comment is trimmed, has text, and is at most 2,000 characters', () => {
  expect(memberRequestCommentCreate.parse({ body: '  FAKE  ' }).body).toBe('FAKE');
  expect(memberRequestCommentCreate.safeParse({ body: 'x'.repeat(memberRequestCommentMax) }).success).toBe(true);
  for (const body of ['', '   ', 'x'.repeat(memberRequestCommentMax + 1), 'a\0b']) {
    expect(memberRequestCommentCreate.safeParse({ body }).success).toBe(false);
  }
});

test('applying says what was on the screen: the tier, and for a channel the preview', () => {
  const channel = { choice: 'channel', expected_tier: 'outer', channel_id: 'chn_fake' };
  expect(memberRequestApply.safeParse({ choice: 'tier', expected_tier: 'guest', to_tier: 'outer' }).success).toBe(true);
  expect(memberRequestApply.safeParse({ choice: 'tier', to_tier: 'outer' }).success).toBe(false);
  expect(memberRequestApply.safeParse({ ...channel, preview_version: 'a'.repeat(64) }).success).toBe(true);
  expect(memberRequestApply.safeParse(channel).success).toBe(false);
  expect(memberRequestApply.safeParse({ ...channel, preview_version: 'a'.repeat(64), exception: true }).success).toBe(false);
});

test('what the person who asked gets has no place for a tier they were not told, an email or who decided', () => {
  const own = {
    view: 'requester', id, subject: { id: 'usr_fake', name: 'FAKE' }, to_tier: 'inner', state: 'closed',
    created_at: '2026-01-01T00:00:00.000Z', decided_at: '2026-01-02T00:00:00.000Z',
  };
  expect(memberRequestOwn.safeParse(own).success).toBe(true);
  for (const extra of [{ from_tier: 'guest' }, { current_tier: 'guest' }, { decided_by: 'usr_core' }, { outcome: 'channel' }]) {
    expect(memberRequestOwn.safeParse({ ...own, ...extra }).success).toBe(false);
  }
  expect(memberRequestOwn.safeParse({ ...own, subject: { ...own.subject, email: 'fake@example.test' } }).success).toBe(false);
});

test('the list takes a state and the last id of the page before', () => {
  expect(memberRequestListQuery.parse({ state: 'open', before: id })).toEqual({ state: 'open', before: id });
  expect(memberRequestListQuery.safeParse({ state: 'void' }).success).toBe(false);
  expect(memberRequestListQuery.safeParse({ before: 'mcr_1' }).success).toBe(false);
});
