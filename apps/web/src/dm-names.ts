import { dmGroupMaxPeople, dmGroupMinPeople } from '@brain-ripple/contracts/chat';
import type { Dm } from '@brain-ripple/contracts/chat';

type Names = ReadonlyMap<string, { name: string }>;

const othersOf = (dm: Dm, me: string) => dm.member_ids.filter(member => member !== me);

export function dmNames(dm: Dm, me: string, members: Names) {
  const names = othersOf(dm, me).map(member => members.get(member)?.name ?? '成員');
  if (dm.kind === 'group' || names.length > 1) return '（' + String(dm.member_ids.length) + ' 人）' + names.join('、');
  return names[0] ?? members.get(me)?.name ?? '成員';
}

/** The page title. A pair whose other person is not in the member list (loading, or left) stays 「私訊」. */
export function dmTitle(dm: Dm | undefined, me: string, members: Names) {
  if (!dm) return '私訊';
  const others = othersOf(dm, me);
  return others.length > 1 || others.some(member => members.has(member)) ? '私訊：' + dmNames(dm, me, members) : '私訊';
}

export { dmGroupMaxPeople, dmGroupMinPeople };

export const isGroupDm = (dm: Pick<Dm, 'kind' | 'member_ids'>) => dm.kind === 'group';

export const dmGroupLeftMessage = '其他人都已離開工作區，這則群組私訊只能讀，不能再發訊息。';

/** How many others I may pick for a group: 2 to 8 (3 to 9 people with me). */
export const groupPickRange = { min: dmGroupMinPeople - 1, max: dmGroupMaxPeople - 1 } as const;
