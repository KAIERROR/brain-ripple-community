import { z } from 'zod';

import { AgentId, ChannelId, OrgUnitId, TenantId, UserId } from './ids.ts';
import { dataLevel } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });
const day = z.iso.date();

export const orgUnitKind = z.enum(['department', 'project']);
export type OrgUnitKind = z.infer<typeof orgUnitKind>;
export const orgUnitKindLabels: Readonly<Record<OrgUnitKind, string>> = { department: '部門', project: '專案' };

export const orgUnitRole = z.enum(['lead', 'member']);
export type OrgUnitRole = z.infer<typeof orgUnitRole>;
export const orgUnitRoleLabels: Readonly<Record<OrgUnitRole, string>> = { lead: '負責人', member: '成員' };

const unitName = z.string().trim().min(1).max(60);
const unitDescription = z.string().max(2000);

export const orgUnitCreate = z.strictObject({
  kind: orgUnitKind,
  name: unitName,
  description: unitDescription.default(''),
  /** Projects only. */
  due_on: day.nullable().default(null),
  data_level: dataLevel.default('internal'),
  lead_user_id: UserId.optional(),
  member_ids: UserId.array().max(200).default([]),
  /** Core only; company agents (kind team). */
  agent_ids: AgentId.array().max(50).default([]),
}).refine(value => value.kind === 'project' || value.due_on === null, { message: '只有專案有截止日', path: ['due_on'] });

/** Core, a lead or a project's 督導: name, description and due date. Archiving (結案): core or the 督導. The level is not changed here. */
export const orgUnitPatch = z.strictObject({
  name: unitName.optional(),
  description: unitDescription.optional(),
  due_on: day.nullable().optional(),
  archived: z.boolean().optional(),
}).refine(value => Object.keys(value).length > 0, { message: '沒有要改的欄位' });

export const orgUnitMemberKind = z.enum(['user', 'agent']);
/**
 * Core, or a lead / 督導 for ordinary people who are not guests. role lead: core or the project's 督導. Agents (company
 * agents only, role member) and guests: core only. A role is never changed in place: remove the person and add them again.
 */
export const orgUnitMemberAdd = z.strictObject({
  member_kind: orgUnitMemberKind,
  /** A user id (usr_) or an agent id (agt_), by member_kind. */
  member_id: z.string().min(1).max(128),
  role: orgUnitRole.default('member'),
}).refine(value => value.member_kind === 'user' || value.role === 'member', { message: 'Agent 不能當負責人', path: ['role'] });

export const orgUnitMember = z.object({
  member_kind: orgUnitMemberKind,
  /** A user id (usr_) or an agent id (agt_), by member_kind. */
  member_id: z.string(),
  name: z.string(),
  role: orgUnitRole,
});
export type OrgUnitMember = z.infer<typeof orgUnitMember>;

export const orgUnitRecord = z.object({
  id: OrgUnitId,
  tenant_id: TenantId,
  kind: orgUnitKind,
  name: z.string(),
  description: z.string(),
  archived: z.boolean(),
  due_on: day.nullable(),
  data_level: dataLevel,
  /** The creator: a project's 督導. */
  created_by: UserId,
  /** The unit's private channel (null for a reader who is not in it and not core). */
  channel_id: ChannelId.nullable(),
  /** The unit's knowledge space (made by core in the knowledge settings), null until then. */
  space_id: z.string().nullable(),
  /** How many people and agents; lists show no names. */
  member_count: z.int(),
  /** False when every lead has left (core sees the unit as needing a lead). */
  has_lead: z.boolean(),
  /**
   * The caller's own role as it counts now: 'lead' only while they are an effective lead. A lead moved down to guest, or below
   * the unit's data level, reads 'member' (their row keeps the role). Null when they are not a member (core readers).
   */
  my_role: orgUnitRole.nullable(),
  created_at: timestamp,
  updated_at: timestamp,
});
export type OrgUnitRecord = z.infer<typeof orgUnitRecord>;
export const orgUnitNameOnly = z.object({
  id: OrgUnitId,
  tenant_id: TenantId,
  kind: z.literal('department'),
  name: z.string(),
  archived: z.boolean(),
  name_only: z.literal(true),
});
export type OrgUnitNameOnly = z.infer<typeof orgUnitNameOnly>;
export const orgUnitList = z.object({ items: z.union([orgUnitRecord, orgUnitNameOnly]).array() });

/** Members are listed to core and to the unit's own members, nobody else (an inner reader of a department gets orgUnitNameOnly). */
export const orgUnitDetail = orgUnitRecord.extend({ members: orgUnitMember.array() });
export const orgUnitDetailResponse = z.union([orgUnitDetail, orgUnitNameOnly]);
export type OrgUnitDetail = z.infer<typeof orgUnitDetail>;

export const orgUnitRoutes = {
  list: '/api/org-units', // GET → orgUnitList; POST orgUnitCreate → orgUnitDetail (core)
  unit: (id: string) => `/api/org-units/${id}`, // GET → orgUnitDetail; PATCH orgUnitPatch → orgUnitDetail
  members: (id: string) => `/api/org-units/${id}/members`, // POST orgUnitMemberAdd → orgUnitDetail
  member: (id: string, kind: string, memberId: string) => `/api/org-units/${id}/members/${kind}/${memberId}`, // DELETE → 204
} as const;
