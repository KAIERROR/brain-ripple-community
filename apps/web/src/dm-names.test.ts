import { expect, test } from 'vitest';
import { dmGroupLeftMessage, groupPickRange, isGroupDm } from './dm-names.ts';
import { createMockChat } from './mock-chat.ts';

const pair = { member_ids: ['usr_alice', 'usr_bob'] };
const group = { kind: 'group' as const, member_ids: ['usr_alice', 'usr_bob', 'usr_carol'] };

test('a DM without kind is a pair; a group says so (names and headings are \'s, see s5b2-03-group-names)', () => {
  expect(isGroupDm(pair)).toBe(false);
  expect(isGroupDm({ ...pair, kind: 'pair' })).toBe(false);
  expect(isGroupDm(group)).toBe(true);
  expect(dmGroupLeftMessage).toContain('其他人都已離開');
});

test('you pick 2 to 8 others, so a group has 3 to 9 people with you', () => {
  expect(groupPickRange).toEqual({ min: 2, max: 8 });
});

test('the fake chat opens a group like the server: same people, same DM; wrong count or a stranger refused', async () => {
  const api = createMockChat({ id: 'usr_me', name: '我' });
  const first = await api.openGroupDm(['usr_mock_bob', 'usr_mock_alice']);
  expect(first.kind).toBe('group');
  expect(first.member_ids).toEqual(['usr_me', 'usr_mock_alice', 'usr_mock_bob']);
  expect((await api.openGroupDm(['usr_mock_alice', 'usr_mock_bob'])).id).toBe(first.id);
  expect(isGroupDm(await api.openDm('usr_mock_bob'))).toBe(false);
  await expect(api.openGroupDm(['usr_mock_bob'])).rejects.toMatchObject({ status: 400, message: '群組私訊要 3 到 9 人（含你）。' });
  await expect(api.openGroupDm(['usr_mock_bob', 'usr_gone'])).rejects.toMatchObject({ status: 404 });
});
