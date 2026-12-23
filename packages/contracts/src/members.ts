import { z } from 'zod';

import { desktopProof } from './desktop.ts';
import { AgentId, ChannelId, OrgUnitId, TenantId, UserId } from './ids.ts';
import { dataLevel, type DataLevel } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });

// Innermost first. A higher tier includes everything a lower tier may do.
// core  = 管理員, inner = 主管, outer = 同事, guest = 外部人員（外包、實習、來賓）
export const tier = z.enum(['core', 'inner', 'outer', 'guest']);
export type Tier = z.infer<typeof tier>;
export const tiers: readonly Tier[] = tier.options;
export const defaultTierLabels: Readonly<Record<Tier, string>> = {
  core: '管理員', inner: '主管', outer: '同事', guest: '外部人員',
};
/** The names a workspace chose itself: the only ones stored, so the others follow the defaults. */
export function ownTierLabels(labels: Readonly<Partial<Record<Tier, string>>>): Partial<Record<Tier, string>> {
  const own: Partial<Record<Tier, string>> = {};
  for (const name of tiers) {
    const label = labels[name];
    if (label !== undefined && label !== defaultTierLabels[name]) own[name] = label;
  }
  return own;
}
/** Shown when two tiers would carry the same name. */
export const tierNameTaken = '每個名稱只能用一次，請換一個不同的名稱。';
/** Whether two tiers would carry the same name, the defaults counted in. */
export function repeatsTierName(labels: Readonly<Partial<Record<Tier, string>>>): boolean {
  return new Set(Object.values({ ...defaultTierLabels, ...labels })).size < tiers.length;
}
/** New people join as outer unless the invitation says otherwise. */
/** What the sole workspace admin alone may do, told when the role reaches them; `core` is the core tier's name. */
export const soleAdminDuty = (core: string) => `只有你能調整誰是${core}，也可以再把主要管理員交給其他${core}。`;

export const defaultInviteTier: Tier = 'outer';

/** True when `a` is the same tier as `b` or closer to the core. */
export function tierAtLeast(a: Tier, b: Tier) {
  return tiers.indexOf(a) <= tiers.indexOf(b);
}

// What each tier may do, for the member page's table. The server decides through OpenFGA; this mirrors the
// model for display only. team_agents: 'all' = every company agent; 'opened' = agents opened to outer;
// 'ask_if_allowed' = only agents with guest_ask, and only to ask.
export const tierCapabilities: Readonly<Record<Tier, {
  create_channel: boolean; manage_team_agents: boolean; manage_tiers: boolean; approve_high_risk: boolean;
  join_public_channels: boolean; team_agents: 'all' | 'opened' | 'ask_if_allowed'; max_data_level: DataLevel;
  may_invite: readonly Tier[];
}>> = {
  core: { create_channel: true, manage_team_agents: true, manage_tiers: true, approve_high_risk: true,
    join_public_channels: true, team_agents: 'all', max_data_level: 'secret', may_invite: ['core', 'inner', 'outer', 'guest'] },
  inner: { create_channel: true, manage_team_agents: false, manage_tiers: false, approve_high_risk: true,
    join_public_channels: true, team_agents: 'all', max_data_level: 'confidential', may_invite: ['outer', 'guest'] },
  outer: { create_channel: false, manage_team_agents: false, manage_tiers: false, approve_high_risk: false,
    join_public_channels: true, team_agents: 'opened', max_data_level: 'internal', may_invite: [] },
  guest: { create_channel: false, manage_team_agents: false, manage_tiers: false, approve_high_risk: false,
    join_public_channels: false, team_agents: 'ask_if_allowed', max_data_level: 'public', may_invite: [] },
};

// The caller's own derived permissions (GET /api/me → meView.permissions). For showing or hiding controls only.
export const myPermissions = z.object({
  create_channel: z.boolean(),
  manage_team_agents: z.boolean(),
  manage_tiers: z.boolean(),
  approve_high_risk: z.boolean(),
  invite: tier.array(),
  workspace_admin: z.boolean().optional(),
  /** Claims, releases and is offered work to claim (inner and core). Missing: not offered. */
  claim_work: z.boolean().optional(),
});
export type MyPermissions = z.infer<typeof myPermissions>;

export const memberWithTier = z.object({
  id: UserId,
  name: z.string(),
  image: z.string().nullable(),
  tier: tier.optional(),
  /** Present with tier: when the person joined. */
  joined_at: timestamp.optional(),
  is_admin: z.boolean().optional(),
});
export const memberTierList = z.object({ items: memberWithTier.array() });
// GET /api/members/details (manage_tiers only, others 403). Kept out of memberWithTier, so the list every page reads
// never carries it.
export const memberDetail = memberWithTier.extend({
  tier,
  joined_at: timestamp,
  is_admin: z.boolean(),
  email: z.string(),
  /** Departments in use (not projects), by name. */
  departments: z.object({ id: OrgUnitId, name: z.string() }).array(),
  /** Guests only: the channels in use they are in, by name, as far as the reader may see those channels. */
  channels: z.object({ id: ChannelId, name: z.string() }).array().optional(),
});
export type MemberDetail = z.infer<typeof memberDetail>;
export const memberDetailList = z.object({ items: memberDetail.array() });

export const tierUpdate = z.strictObject({ tier });

// DELETE /api/members/:id (manage_tiers only) → 204. Removes the membership and, in the same step, every
// session, OpenFGA relation, channel membership and agent exception of that person. Written to the audit.
// Same guards as tierUpdate: a core member only by the admin, never the admin, not yourself (leave instead).

export const tierChangeKind = z.enum(['downgrade', 'remove', 'promote', 'scope']);
export const tierChangeStatus = z.enum([
  'pending_confirmation', 'cooling_down', 'confirmed', 'rejected', 'withdrawn', 'expired', 'void',
]);
export const tierChangeRecord = z.object({
  id: z.string().min(1).max(64),
  kind: tierChangeKind,
  subject: z.enum(['user', 'agent']).optional(),
  target_id: z.union([UserId, AgentId]),
  target_name: z.string(),
  from_tier: tier.nullable(),
  /** null with kind 'remove': the person leaves the workspace instead of moving to a tier; null with kind 'scope'. */
  to_tier: tier.nullable(),
  /** kind 'scope': the channel scope now and the one asked for (null = the whole workspace). */
  from_channel_scope_id: ChannelId.nullable().optional(),
  to_channel_scope_id: ChannelId.nullable().optional(),
  requested_by: UserId,
  requested_by_name: z.string(),
  status: tierChangeStatus,
  created_at: timestamp,
  /** pending_confirmation: when an unconfirmed request lapses (7 days). */
  expires_at: timestamp.optional(),
  /** cooling_down: when the request takes effect automatically (72 hours after entering cooldown). */
  effective_at: timestamp.optional(),
  eligible_confirmers: z.number().int().min(0).optional(),
}).refine(change => change.subject === 'agent'
  // A company agent: an agent id; a promotion to a tier, or a scope change (from a scope, no tiers).
  ? AgentId.safeParse(change.target_id).success && (change.kind === 'promote' ? change.to_tier !== null
    : change.kind === 'scope' && change.to_tier === null && change.from_tier === null && Boolean(change.from_channel_scope_id))
  : UserId.safeParse(change.target_id).success && (change.kind === 'promote'
    ? change.to_tier === 'core' && change.from_tier !== null && change.from_tier !== 'core'
    : change.kind !== 'scope' && change.from_tier === 'core' && change.to_tier !== 'core'),
  'subject, target, kind and tiers must match');
export type TierChange = z.infer<typeof tierChangeRecord>;
export const adminSuccessor = z.object({
  user_id: UserId, name: z.string(), tier: z.enum(['core', 'inner', 'outer']),
});
export type AdminSuccessor = z.infer<typeof adminSuccessor>;
export const tierChangeList = z.object({
  items: tierChangeRecord.array(),
  admin_user_id: UserId.nullable().optional(),
  admin_successor: adminSuccessor.nullable().optional(),
});

export const tierChangeConfirm = z.strictObject({ desktop_proof: desktopProof.optional() });

export const tierChangeApiPaths = {
  list: '/api/tier-changes', // GET → tierChangeList (manage_tiers; others 403)
  confirm: (changeId: string) => `/api/tier-changes/${changeId}/confirm`,
  reject: (changeId: string) => `/api/tier-changes/${changeId}/reject`, // POST, no body → tierChangeRecord
  withdraw: (changeId: string) => `/api/tier-changes/${changeId}/withdraw`, // POST, no body → tierChangeRecord
} as const;

// ---- Tier display settings (tenant_settings) -------------------------------
// GET /api/tier-settings (everyone) → tierSettings; PUT (manage_tiers only) tierSettingsUpdate → tierSettings.
// Names that would leave two tiers with the same one: 400 tierNameTaken.
// hidden_tiers: tiers this workspace does not use; the UI leaves them out of pickers. Hiding never changes
// anyone's permissions, and a tier that still has members cannot be hidden (409 CONFLICT). core cannot be hidden.
export const tierSettings = z.object({
  tier_labels: z.record(tier, z.string()),
  hidden_tiers: tier.array(),
  admin_user_id: z.string().nullable(),
});
export type TierSettings = z.infer<typeof tierSettings>;
export const tierSettingsUpdate = z.strictObject({
  tier_labels: z.partialRecord(tier, z.string().trim().min(1).max(20)).optional(),
  hidden_tiers: tier.exclude(['core']).array().max(3).optional(),
  admin_user_id: z.string().max(64).nullable().optional(),
});

export const invitationStatus = z.enum(['pending', 'accepted', 'canceled', 'rejected', 'expired']);
export const invitationCreate = z.strictObject({
  email: z.email().max(254),
  tier: tier.default(defaultInviteTier),
  /** Channels the person joins on acceptance. Required (≥1) for guest. */
  channel_ids: ChannelId.array().max(50).default([]),
  /** Omit for the default (7 days). Must be in the future and at most 30 days ahead. */
  expires_at: timestamp.optional(),
});
export const invitationRecord = z.object({
  id: z.string().min(1).max(64),
  tenant_id: TenantId,
  email: z.string(),
  tier,
  channel_ids: ChannelId.array(),
  status: invitationStatus,
  inviter_id: UserId,
  expires_at: timestamp,
  created_at: timestamp,
});
export type Invitation = z.infer<typeof invitationRecord>;
/** POST /api/invitations → 201. invite_url is returned only here, to the inviter. */
export const invitationCreated = invitationRecord.extend({ invite_url: z.url() });
export const invitationList = z.object({ items: invitationRecord.array() });

// The invitee opens invite_url (web route /invite/:id), signs in with Google, then the page calls
// POST /api/invitations/:id/accept (needs a signed-in session, not yet a membership) → 200 invitationAccepted.
// 403 when the signed-in email is not the invitation's; 404 when unknown, canceled, expired or already used.
export const invitationAccepted = z.object({ tenant_id: TenantId, tier });

export const workspaceAdminTransfer = z.strictObject({ user_id: UserId });
export const workspaceAdminResult = z.object({ admin_user_id: UserId });
export const workspaceLeave = z.strictObject({ expected_successor_id: UserId.optional() });
const sweepPerson = z.object({ id: UserId, name: z.string() });
export const aboveTierRow = z.object({
  channel_id: ChannelId,
  channel_name: z.string().nullable(),
  in_unit: z.boolean(),
  data_level: dataLevel,
  member: sweepPerson.extend({ tier, role: z.enum(['owner', 'member']) }),
  owners: sweepPerson.array(),
});
export type AboveTierRow = z.infer<typeof aboveTierRow>;
export const aboveTierRowList = z.object({ items: aboveTierRow.array() });
export const aboveTierResolve = z.strictObject({ channel_id: ChannelId, member_id: UserId, action: z.enum(['remove', 'keep']) });
export type AboveTierResolve = z.infer<typeof aboveTierResolve>;
/** Permission changes the permission service has not taken for more than five minutes; `since` is the oldest of them. */
export const lateChanges = z.object({ count: z.int().nonnegative(), since: timestamp.nullable() });
export type LateChanges = z.infer<typeof lateChanges>;
export const workspaceApiPaths = {
  admin: '/api/workspace/admin', leave: '/api/workspace/leave',
  aboveTierRows: '/api/workspace/above-tier-rows', aboveTierResolve: '/api/workspace/above-tier-rows/resolve',
  lateChanges: '/api/workspace/late-changes', // GET → lateChanges (the workspace admin only)
} as const;
export const workspaceLeaveRefusal = '要離開只能解散工作區。';

export const memberApiPaths = {
  members: '/api/members', // GET → memberTierList
  memberDetails: '/api/members/details', // GET → memberDetailList (manage_tiers)
  member: (userId: string) => `/api/members/${userId}`, // DELETE → 204 (manage_tiers)
  memberTier: (userId: string) => `/api/members/${userId}/tier`, // PUT tierUpdate → memberWithTier
  tierSettings: '/api/tier-settings', // GET → tierSettings; PUT tierSettingsUpdate → tierSettings
  // GET → invitationList: pending ones; core sees all, inner sees their own; outer/guest get [].
  // POST invitationCreate → 201 invitationCreated.
  invitations: '/api/invitations',
  // DELETE → 204: cancels a pending invitation. core: any; inner: their own; others 403. Not pending → 409.
  invitation: (id: string) => `/api/invitations/${id}`,
  acceptInvitation: (id: string) => `/api/invitations/${id}/accept`, // POST, no body → invitationAccepted
} as const;
