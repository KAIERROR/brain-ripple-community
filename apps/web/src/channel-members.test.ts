import { expect, test } from 'vitest';

import { leavesAtOnce } from './channel-members.tsx';

const open = { visibility: 'public', my_role: 'member', data_level: 'internal' } as const;

test('leaving a public channel takes one press for a member, who can join it again; a private channel asks first', () => {
  expect(leavesAtOnce(open, 'outer')).toBe(true);
  expect(leavesAtOnce(open, 'core')).toBe(true);
  // Someone else has to add them again.
  expect(leavesAtOnce({ ...open, visibility: 'private' }, 'core')).toBe(false);
});

test('leaving a public channel asks its owner first, who would come back as a member', () => {
  expect(leavesAtOnce({ ...open, my_role: 'owner' }, 'core')).toBe(false);
});

test('leaving a public channel asks a guest first, who cannot join one, and anyone whose tier is not read yet', () => {
  expect(leavesAtOnce({ ...open, data_level: 'public' }, 'guest')).toBe(false);
  expect(leavesAtOnce(open, undefined)).toBe(false);
});

test('leaving a public channel above the level of the own tier asks first: only an admin can add them again', () => {
  expect(leavesAtOnce({ ...open, data_level: 'confidential' }, 'outer')).toBe(false);
  expect(leavesAtOnce({ ...open, data_level: 'secret' }, 'inner')).toBe(false);
  expect(leavesAtOnce({ ...open, data_level: 'confidential' }, 'inner')).toBe(true);
  expect(leavesAtOnce({ ...open, data_level: 'secret' }, 'core')).toBe(true);
});
