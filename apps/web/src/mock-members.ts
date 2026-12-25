import { defaultTierLabels, invitationList, repeatsTierName, tierNameTaken, tierSettings, workspaceLeaveRefusal } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';

import { ApiFailure } from './api.ts';
import type {
  InvitationCreateInput, InvitationCreated, MemberWithTier, MembersApi, TierChange, TierSettings,
} from './members-api.ts';

const tenant = 'tnt_demo';
let serial = 0;
const next = (prefix: string) => { serial += 1; return `${prefix}_mock${String(serial).padStart(5, '0')}`; };
const DAY = 24 * 3_600_000;

export function createMockMembers(me: { id: string; name: string }): MembersApi {
  const person = (id: string, name: string, tier: Tier, joinedDaysAgo: number): MemberWithTier => ({
    id, name, image: null, tier, joined_at: new Date(Date.now() - joinedDaysAgo * DAY).toISOString(),
  });
  let members: MemberWithTier[] = [
    person(me.id, me.name, 'core', 3),
    person('usr_mock_alice', 'Alice', 'core', 40),
    person('usr_mock_bob', 'Bob', 'inner', 40),
    person('usr_mock_carol', 'Carol', 'outer', 12),
    person('usr_mock_dave', 'Dave', 'guest', 5),
  ];
  const changes: TierChange[] = [
    {
      id: next('tch'), kind: 'promote', subject: 'agent', target_id: 'agt_mock_pm', target_name: '產品經理', from_tier: 'outer',
      to_tier: 'inner', requested_by: 'usr_mock_alice', requested_by_name: 'Alice',
      status: 'pending_confirmation', created_at: new Date(Date.now() - DAY / 24).toISOString(),
      expires_at: new Date(Date.now() + 7 * DAY).toISOString(),
    },
  ];
  let settings: TierSettings = tierSettings.parse({ tier_labels: { ...defaultTierLabels }, hidden_tiers: [], admin_user_id: me.id });
  let admin: string | null = me.id;
  let invitations: unknown[] = [];

  const find = (userId: string) => members.find(member => member.id === userId);
  const stamp = () => new Date().toISOString();
  const guard = (target: MemberWithTier | undefined, to: Tier | null) => {
    if (!target) throw new ApiFailure(404);
    if (target.id === me.id) throw new ApiFailure(400);
    if (target.id === admin || ((target.tier === 'core' || to === 'core') && admin !== me.id)) throw new ApiFailure(403);
    return target;
  };

  const heirOf = () => (['core', 'inner', 'outer'] as Tier[])
    .flatMap(tier => members.filter(member => member.id !== me.id && member.tier === tier))[0] ?? null;

  // The interface returns promises; nothing here is actually asynchronous, so plain values are wrapped.
  const kept = <T>(value: T): Promise<T> => Promise.resolve(value);

  return {
    members: () => kept(members.map(member => ({ ...member, is_admin: member.id === admin }))),
    details: () => kept(members.map(member => ({
      ...member, tier: member.tier ?? 'outer', joined_at: member.joined_at ?? stamp(), is_admin: member.id === admin,
      email: member.id + '@example.test', departments: [], ...(member.tier === 'guest' && { channels: [] }),
    }))),
    setTier: (userId, tierValue): Promise<MemberWithTier> => {
      const target = guard(find(userId), tierValue);
      target.tier = tierValue;
      return kept({ ...target, is_admin: false });
    },
    remove: (userId): Promise<void> => {
      const target = guard(find(userId), null);
      members = members.filter(member => member.id !== target.id);
      return kept(undefined);
    },
    settings: () => kept({ ...settings, admin_user_id: admin }),
    saveSettings: (input): Promise<TierSettings> => {
      if (input.admin_user_id !== undefined) throw new ApiFailure(400);
      if (repeatsTierName({ ...settings.tier_labels, ...input.tier_labels })) throw new ApiFailure(400, { 400: tierNameTaken });
      settings = tierSettings.parse({
        tier_labels: { ...settings.tier_labels, ...input.tier_labels },
        hidden_tiers: input.hidden_tiers ?? settings.hidden_tiers,
        admin_user_id: admin,
      });
      return kept(settings);
    },
    invitations: () => kept(invitationList.parse({ items: invitations }).items),
    invite: (input: InvitationCreateInput): Promise<InvitationCreated> => {
      if (input.tier === 'core' && admin !== me.id) throw new ApiFailure(403);
      const created = {
        id: next('inv'), tenant_id: tenant, email: input.email, tier: input.tier ?? 'outer',
        channel_ids: input.channel_ids ?? [], status: 'pending', inviter_id: me.id,
        expires_at: (input.expires_at ?? new Date(Date.now() + 7 * DAY).toISOString()),
        created_at: stamp(), invite_url: new URL(`/invite/${next('inv')}`, window.location.origin).href,
      };
      invitations.push(created);
      return kept(created as InvitationCreated);
    },
    cancelInvitation: (invitationId) => {
      invitations = invitations.filter(item => (item as { id: string }).id !== invitationId);
      return kept(undefined);
    },
    accept: (): Promise<never> => { throw new ApiFailure(404, { 404: '假資料環境不接受邀請。' }); },
    tierChanges: () => kept(changes),
    confirmTierChange: (): Promise<never> => { throw new ApiFailure(404); },
    rejectTierChange: (): Promise<never> => { throw new ApiFailure(404); },
    withdrawTierChange: (): Promise<never> => { throw new ApiFailure(404); },
    lateChanges: () => kept({ count: 0, since: null }),
    transferAdmin: (userId): Promise<string> => {
      if (admin !== me.id) throw new ApiFailure(403);
      if (userId === me.id || find(userId)?.tier !== 'core') throw new ApiFailure(400);
      admin = userId;
      return kept(userId);
    },
    successor: () => {
      if (admin !== me.id) return kept(undefined);
      const heir = heirOf();
      return kept(heir && { user_id: heir.id, name: heir.name, tier: heir.tier as 'core' | 'inner' | 'outer' });
    },
    leave: (expectedSuccessorId): Promise<void> => {
      if (admin === me.id) {
        const heir = heirOf();
        if (!heir) throw new ApiFailure(409, { 409: workspaceLeaveRefusal });
        if (expectedSuccessorId !== undefined && expectedSuccessorId !== heir.id) throw new ApiFailure(409);
        heir.tier = 'core';
        admin = heir.id;
      }
      members = members.filter(member => member.id !== me.id);
      return kept(undefined);
    },
  };
}
