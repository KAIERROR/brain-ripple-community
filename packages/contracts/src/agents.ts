import { z } from 'zod';

import { AgentId, ChannelId, GroupId, SpaceId, TenantId, UserId } from './ids.ts';
import { aiAccountKind, useAllows, useLevel } from './policy.ts';
import { tier } from './members.ts';
import { nameKey, readableText } from './sidebar.ts';
import type { UseLevel } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });
const groupName = z.string().trim().min(1).max(60);
const name = z.string().trim().min(1).max(60).regex(/^[^[\]\r\n]*$/u, 'Agent 名稱不能有「[」「]」或換行。')
  .refine((value) => value.toLowerCase() !== 'agent', 'Agent 名稱不能只叫「Agent」。')
  .refine(readableText, 'Agent 名稱要有看得見的字，而且不能有看不見的控制字元。');

/** The names of a person's own 幕僚. No personal or company Agent may have one; a longer name
 *  with 幕僚 in it is fine. Only for kinds other than staff, so not part of `name`. In the database: br_agent_name_reserved. */
const staffNames = ['我的幕僚', '幕僚agent', '幕僚'];
/** What of a name counts when it is compared with those: nameKey without any space, or character that shows as one (readableText lists them). */
export const agentNameKey = (value: string) => nameKey(value).replace(/[\s\u{16fe4}\u2800\u{13441}\u{13442}\u{1d159}]/gu, '');
export const agentNameReserved = (value: string) => staffNames.includes(agentNameKey(value));
export const agentNameReservedMessage = '這個名稱保留給「我的幕僚」，請換一個名稱。';

export const agentTitleMax = 40;
export const agentTitle = z.string().trim().min(1).max(agentTitleMax).regex(/^[^[\]\r\n]*$/u, '職稱不能有「[」「]」或換行。')
  .refine(readableText, '職稱要有看得見的字，而且不能有看不見的控制字元。');

export const agentKind = z.enum(['staff', 'personal', 'team']);
export type AgentKind = z.infer<typeof agentKind>;

export const agentRuntime = z.enum(['bridge', 'cloud']);

export const engineId = z.enum(['claude', 'codex', 'gemini', 'mock']);
export type EngineId = z.infer<typeof engineId>;
export const modelPreference = z.strictObject({
  engine: engineId,
  // "" = the account default. The model actually used is always written to the run record.
  model: z.string().regex(/^$|^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/),
});

export const reasoningEffort = z.enum(['low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof reasoningEffort>;
export const reasoningEffortLabels: Readonly<Record<ReasoningEffort, string>> = { low: '低', medium: '中', high: '高' };

// Up to two models the Bridge tries, in order, when the main model's quota runs out, it is rate limited (429), the
// provider is overloaded (529) or fails (5xx). The same step runs again with the same action limit, tools and data
// level; a model on another engine is used only when that engine can offer the step's tools (else the step fails as
// before). A failed sign-in or a policy refusal never switches. Local engines only (the person's own sign-in).
export const fallbackModel = z.strictObject({
  engine: z.enum(['claude', 'codex']),
  model: modelPreference.shape.model,
});
export type FallbackModel = z.infer<typeof fallbackModel>;
export const fallbackModels = fallbackModel.array().max(2).refine(
  (list) => new Set(list.map((item) => item.engine + '/' + item.model)).size === list.length,
  { message: 'fallback models must differ from each other' },
);

export const useGrant = z.discriminatedUnion('subject', [
  z.strictObject({ subject: z.literal('channel'), channel_id: ChannelId, level: useLevel }),
  z.strictObject({ subject: z.literal('group'), group_id: GroupId, level: useLevel }),
  z.strictObject({ subject: z.literal('role'), role: z.enum(['owner', 'admin', 'member']), level: useLevel }),
  z.strictObject({ subject: z.literal('user'), user_id: UserId, level: useLevel }),
]);
export type UseGrant = z.infer<typeof useGrant>;

// Exception list that removes access (排除). Wins over every grant, tier and owner-less default.
export const useExclusion = z.discriminatedUnion('subject', [
  z.strictObject({ subject: z.literal('group'), group_id: GroupId }),
  z.strictObject({ subject: z.literal('user'), user_id: UserId }),
]);
export type UseExclusion = z.infer<typeof useExclusion>;

// Where the agent may read and act. Effective access is always narrowed further by the asker (intersection).
export const agentScope = z.strictObject({
  space_ids: SpaceId.array().max(50).default([]),
  channel_ids: ChannelId.array().max(50).default([]),
  tools: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/).array().max(50).default([]),
});

// Capability card: what the agent is for, shown to people and used by 幕僚 routing.
export const capabilityCard = z.strictObject({
  summary: z.string().trim().min(1).max(280),
  skills: z.string().trim().min(1).max(40).array().max(20).default([]),
  examples: z.string().trim().min(1).max(200).array().max(5).default([]),
});

export const agentAvatars = ['av01', 'av02', 'av03', 'av04', 'av05', 'av06', 'av07', 'av08', 'av09', 'av10', 'av11', 'av12'] as const;
export const agentAvatar = z.enum(agentAvatars);
export type AgentAvatar = z.infer<typeof agentAvatar>;

export const sharedAvatars = ['av02', 'av03', 'av04', 'av05', 'av06', 'av07', 'av08', 'av09', 'av10', 'av11', 'av12'] as const;

export const templateAvatars: Readonly<Partial<Record<string, AgentAvatar>>> = {
  'agency-product-sprint-prioritizer': 'av05',
  'agency-engineering-code-reviewer': 'av04',
  'agency-marketing-content-creator': 'av08',
};

export function defaultAvatarFor(agentId: string, kind?: AgentKind, templateId?: string | null): AgentAvatar {
  if (kind === 'staff') return 'av01';
  // Own keys only: a template id like 'constructor' must not read Object.prototype.
  const role = templateId && Object.hasOwn(templateAvatars, templateId) ? templateAvatars[templateId] : undefined;
  if (role) return role;
  let hash = 0x811c9dc5;
  for (let i = 0; i < agentId.length; i += 1) {
    hash ^= agentId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return sharedAvatars[hash % sharedAvatars.length] ?? sharedAvatars[0];
}

export const agentCreate = z.strictObject({
  kind: z.enum(['personal', 'team']),
  name,
  avatar: agentAvatar.nullable().optional(),
  title: agentTitle.nullable().optional(),
  system_prompt: z.string().trim().min(1).max(20000),
  runtime: agentRuntime,
  model: modelPreference,
  reasoning_effort: reasoningEffort.nullable().optional(),
  fallback_models: fallbackModels.optional(),
  scope: agentScope,
  capability: capabilityCard,
  // team only: the home channel and use list. The creator must own that channel or be an admin.
  home_channel_id: ChannelId.optional(),
  grants: useGrant.array().max(50).optional(),
  open_to_outer: z.boolean().optional(),
  guest_ask: z.boolean().optional(),
  excluded: useExclusion.array().max(50).optional(),
  template_id: z.string().regex(/^[a-z0-9-]{1,64}$/).optional(),
  position: tier.optional(),
  channel_scope_id: ChannelId.optional(),
}).refine((a) => a.kind === 'team' ? Boolean(a.home_channel_id) && a.position !== undefined
  : !a.home_channel_id && !a.grants && a.open_to_outer === undefined && a.guest_ask === undefined && !a.excluded
    && a.position === undefined && a.channel_scope_id === undefined, {
  message: 'team agents need home_channel_id and position; personal agents have no home channel, grants or tier settings',
}).refine((a) => !agentNameReserved(a.name), { path: ['name'], message: agentNameReservedMessage });

export const grantRefusalMessages = {
  approve: '核准權由 Agent 職位和人的高風險核准權決定，不能用使用名單給。',
  channel: '頻道授權已改成「頻道專屬 Agent」：請設定 channel_scope_id。',
  role: '角色授權已改成 Agent 職位：請設定 position。',
  open_to_outer: 'open_to_outer 已改成 Agent 職位：請把 position 設為 outer。',
} as const;

export const agentStatus = z.enum(['idle', 'busy', 'waiting', 'stopped']);

export const agentRecord = z.object({
  id: AgentId,
  tenant_id: TenantId,
  kind: agentKind,
  name: z.string(),
  avatar: agentAvatar.nullable().catch(null),
  title: z.string().nullable().catch(null),
  owner_id: UserId,
  runtime: agentRuntime,
  model: modelPreference,
  reasoning_effort: reasoningEffort.nullable().optional(),
  fallback_models: fallbackModel.array().optional(),
  scope: agentScope,
  capability: capabilityCard,
  home_channel_id: ChannelId.nullable(),
  status: agentStatus,
  template_id: z.string().nullable(),
  created_at: timestamp,
  updated_at: timestamp,
  // The caller's own use level on this agent. Agents the caller cannot use are never returned
  // (no lock icon, 404 on direct access, absent from search).
  my_use: useLevel,
  position: tier.nullable().optional(),
  // Channel-only agent (頻道專屬): only members of this channel may ask it; its scope never widens past it.
  channel_scope_id: ChannelId.nullable().optional(),
});
export type Agent = z.infer<typeof agentRecord>;
export const agentList = z.object({ items: agentRecord.array() });

// The system prompt is visible only to the owner (and admins); others get the capability card.
export const agentDetail = agentRecord.extend({
  system_prompt: z.string().nullable(),
  grants: useGrant.array().nullable(),
  open_to_outer: z.boolean().nullable().optional(),
  guest_ask: z.boolean().nullable().optional(),
  excluded: useExclusion.array().nullable().optional(),
  // the stored choice about questions from other people's Agents. Only the owner of a personal Agent reads it; null
  // otherwise. Optional as above.
  accept_agent_questions: z.boolean().nullable().optional(),
});

export const mentionMode = z.enum(['assign', 'ask']);
export type MentionMode = z.infer<typeof mentionMode>;
export const mentionModeLabels: Readonly<Record<MentionMode, string>> = { assign: '可交辦', ask: '只能問' };
export function mentionModeFor(use: UseLevel): MentionMode {
  return useAllows(use, 'A1') ? 'assign' : 'ask';
}

export const agentPositionUpdate = z.strictObject({ position: tier });

export const agentUpdate = z.strictObject({
  channel_scope_id: ChannelId.nullable().optional(),
  name: name.optional(),
  avatar: agentAvatar.nullable().optional(),
  title: agentTitle.nullable().optional(),
  system_prompt: z.string().trim().min(1).max(20000).optional(),
  model: modelPreference.optional(),
  reasoning_effort: reasoningEffort.nullable().optional(),
  fallback_models: fallbackModels.optional(),
  scope: agentScope.optional(),
  capability: capabilityCard.optional(),
  grants: useGrant.array().max(50).optional(),
  open_to_outer: z.boolean().optional(),
  guest_ask: z.boolean().optional(),
  excluded: useExclusion.array().max(50).optional(),
  // the owner of a personal Agent only. Stores the choice (false: not accepting) and audits it.
  accept_agent_questions: z.boolean().optional(),
});

export const d1ReviewRule = z.enum(['approve_by_tier', 'assign_by_tier', 'extra_assign', 'outer_ask', 'scope_ask', 'guest_ask', 'extra_ask']);
export const d1ReviewRemedy = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('exclude') }),
  z.strictObject({ kind: z.literal('position'), position: tier }),
  z.strictObject({ kind: z.literal('channel_scope'), channel_id: ChannelId }),
]);
export type D1ReviewRemedy = z.infer<typeof d1ReviewRemedy>;
export const d1ReviewGroupKey = z.string().regex(/^(approve_by_tier|assign_by_tier|extra_assign|outer_ask|scope_ask|guest_ask|extra_ask):(core|inner|outer|guest)$/);
export const d1ReviewKind = z.enum(['approve_grant', 'channel_grant', 'role_grant', 'widened']);
export const d1ReviewRecord = z.object({
  id: z.string().regex(/^rvw_[a-f0-9]{32}$/),
  agent_id: AgentId,
  agent_name: z.string(),
  kind: d1ReviewKind,
  subject: z.enum(['user', 'group', 'channel', 'role']),
  subject_id: z.string(),
  level: useLevel,
  /** widened: what the old model allowed (null = nothing). */
  old_level: useLevel.nullable(),
  status: z.enum(['pending', 'confirmed', 'dropped']),
  created_at: timestamp,
  decided_at: timestamp.nullable(),
  rule: d1ReviewRule.nullable().optional(),
  tier: tier.nullable().optional(),
  /** widened, signed per group: `<rule>:<tier>`. null = signed one by one. */
  group_key: d1ReviewGroupKey.nullable().optional(),
  /** dropped widened rows: what --apply writes. */
  remedy: d1ReviewRemedy.nullable().optional(),
  /** Set when decided together with its group. */
  batch_id: z.string().regex(/^bat_[a-f0-9]{32}$/).nullable().optional(),
});
export type D1Review = z.infer<typeof d1ReviewRecord>;
export const d1ReviewList = z.object({ items: d1ReviewRecord.array() });
export const d1ReviewDecision = z.strictObject({ decision: z.enum(['confirm', 'drop']), remedy: d1ReviewRemedy.optional() });
export const d1ReviewPaths = {
  list: '/api/authz/d1-review',
  decide: (id: string) => `/api/authz/d1-review/${id}`,
  decideGroup: (key: string) => `/api/authz/d1-review/groups/${key}`,
} as const;

// ---- Templates (packaged from agency-agents, MIT; notice kept in packages/agent-templates) ----
export const agentTemplate = z.object({
  id: z.string(),
  name: z.string(),
  capability: capabilityCard,
  system_prompt: z.string(),
  suggested_runtime: agentRuntime,
  source: z.object({ repo: z.string(), path: z.string(), license: z.literal('MIT'), commit: z.string() }),
});
export type AgentTemplate = z.infer<typeof agentTemplate>;
export const agentTemplateList = z.object({ items: agentTemplate.array() });

// ---- Groups (for use lists) -----------------------------------------------
export const groupCreate = z.strictObject({ name: groupName, member_ids: UserId.array().max(500).default([]) });
export const groupRecord = z.object({
  id: GroupId, tenant_id: TenantId, name: z.string(), member_ids: UserId.array(), created_at: timestamp,
});
export const groupList = z.object({ items: groupRecord.array() });

export const accountSummary = z.strictObject({
  engine: engineId,
  account: aiAccountKind,
  models: z.string().max(64).array().max(50),
});

