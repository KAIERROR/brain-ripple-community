import type { AppWritable } from '../app-writable-check.ts';

// core_tier_changes_access (FOR ALL, USING and WITH CHECK): tenant_id = br_tenant() AND (br_user() IS NULL OR
// br_is_admin()), so only a core member or the system sweep changes a row, and it stays in its company. Trigger
// core_tier_changes_target (BEFORE INSERT OR UPDATE OF target_id, subject) keeps the target a user or a company agent
// of the same company. The API writes status, resolved_at, resolved_by (members.ts:396).
const access = 'policy core_tier_changes_access (FOR ALL, USING and WITH CHECK tenant_id = br_tenant() AND (br_user() ' +
  'IS NULL OR br_is_admin())): only a core member or the system sweep changes a row, and it stays in its company';
// br_tier_change_agent returns a company agent's name, position_tier and channel_scope_id while an open change
// targets it; every signed-in member already reads company agents (policy agent_read: kind = 'team').
const agentLookup = 'br_tier_change_agent returns a company agent\'s name, position_tier and channel_scope_id while an ' +
  'open change targets it, for the sweep, which has no user (members.ts activeChanges, unusable); every signed-in member ' +
  'already reads company agents (policy agent_read, kind = team), so a changed row shows nobody anything new; the sweep ' +
  're-checks each open change and voids one that no longer fits (members.ts unusable)';

export default [
  {
    table: 'core_tier_changes', columns: ['id'],
    readBy: { br_tier_change_agent: 'only names agents.id (a.id = p_agent, c.target_id = a.id), not this table\'s id' },
    why: access + '; CHECK keeps the id format tch_ + 32 hex',
  },
  {
    table: 'core_tier_changes', columns: ['kind'],
    readBy: { br_tier_change_agent: 'only names agents.kind (a.kind = \'team\'), not this table\'s kind' },
    why: access + '; the sweep reads kind to know what to re-check (members.ts unusable)',
  },
  {
    table: 'core_tier_changes', columns: ['status'],
    readBy: {
      br_core_tier_change_tenants: 'lists companies with an open change (pending_confirmation, cooling_down) for the ' +
        '5-second sweep (members.ts sweep); a core member reopening a row only makes the sweep visit their own company, ' +
        'which re-checks it',
      br_tier_change_agent: agentLookup + '. status must be open for the lookup to return the agent',
    },
    why: access,
  },
  {
    table: 'core_tier_changes', columns: ['subject'],
    readBy: { br_tier_change_agent: agentLookup + '. subject must be agent; trigger core_tier_changes_target checks the target' },
    why: access + '; trigger core_tier_changes_target re-checks the target when subject changes',
  },
  {
    table: 'core_tier_changes', columns: ['target_id'],
    readBy: {
      br_tier_change_agent: agentLookup + '. Trigger core_tier_changes_target keeps target_id a company agent of the same ' +
        'company (kind team) when subject is agent',
    },
    why: access + '; trigger core_tier_changes_target re-checks target_id on every change of it',
  },
  {
    table: 'core_tier_changes', columns: ['tenant_id'],
    readBy: {
      br_core_tier_change_tenants: 'returns tenant_id to pick the companies the sweep visits; WITH CHECK pins it to ' +
        'br_tenant(), so a row lists only its own company',
      br_tier_change_agent: agentLookup + '. It joins c.tenant_id = a.tenant_id and a.tenant_id = br_tenant(), and WITH ' +
        'CHECK pins tenant_id to br_tenant()',
    },
    why: access,
  },
  {
    table: 'core_tier_changes', columns: ['created_at', 'effective_at', 'expires_at', 'from_channel_scope_id', 'from_tier',
      'requested_by', 'resolved_at', 'resolved_by', 'to_channel_scope_id', 'to_tier'], readBy: {},
    why: access + '; no definer mentions these columns (cross-check above); the sweep re-checks from_tier, ' +
      'from_channel_scope_id and requested_by against the current state and voids a change that no longer fits ' +
      '(members.ts unusable). trigger core_tier_changes_guard (080) lets the app open a request only as itself, ' +
      'confirm only another person\'s as itself, never rewrite what it is about, and sets resolved_at to the ' +
      'transaction time on confirming, whatever the app writes',
  },
] satisfies AppWritable[];
