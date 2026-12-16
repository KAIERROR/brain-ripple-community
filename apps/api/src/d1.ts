import { tierAtLeast } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import type { UseLevel } from '@brain-ripple/contracts/policy';

export interface D1Grant { subject: 'channel' | 'group' | 'role' | 'user'; subject_id: string; level: UseLevel }
export interface D1Exclusion { subject: 'user' | 'group'; subject_id: string }

export interface D1People {
  tiers: ReadonlyMap<string, Tier>;
  channelMembers: ReadonlyMap<string, ReadonlySet<string>>;
  groupMembers: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface D1Agent {
  team: boolean;
  position: Tier | null;
  channelScopeId: string | null;
  guestAsk: boolean;
  /** Exceptions: only user and group subjects with ask or assign count (the rest are never written). */
  grants: readonly D1Grant[];
  excluded: readonly D1Exclusion[];
}

const inGroup = (people: D1People, groupId: string, userId: string) => people.groupMembers.get(groupId)?.has(userId) === true;

function holds(people: D1People, grant: D1Grant | D1Exclusion, userId: string) {
  return grant.subject === 'user' ? grant.subject_id === userId
    : grant.subject === 'group' ? inGroup(people, grant.subject_id, userId) : false;
}

/** authz/model.fga agent#approve / assign / ask for a person. */
export function d1Level(people: D1People, agent: D1Agent, userId: string): UseLevel | null {
  const tier = people.tiers.get(userId);
  if (!tier || !agent.team) return null;
  if (agent.excluded.some(entry => holds(people, entry, userId))) return null;
  const scopeMember = agent.channelScopeId !== null && people.channelMembers.get(agent.channelScopeId)?.has(userId) === true;
  const inScope = agent.channelScopeId === null ? true : scopeMember;
  const byTier = agent.position !== null && tierAtLeast(tier, agent.position);
  const exception = (level: UseLevel) => agent.grants.some(grant =>
    grant.level === level && (grant.subject === 'user' || grant.subject === 'group') && holds(people, grant, userId));
  const assign = (byTier && inScope) || (inScope && exception('assign'));
  const ask = assign || (inScope && exception('ask')) || (agent.channelScopeId === null && tierAtLeast(tier, 'outer'))
    || scopeMember || (agent.guestAsk && agent.channelScopeId === null);
  if (byTier && inScope && tierAtLeast(tier, 'inner')) return 'approve';
  return assign ? 'assign' : ask ? 'ask' : null;
}

export type D1Rule = 'approve_by_tier' | 'assign_by_tier' | 'extra_assign' | 'outer_ask' | 'scope_ask' | 'guest_ask' | 'extra_ask';

export function d1Rule(people: D1People, agent: D1Agent, userId: string): D1Rule | null {
  const level = d1Level(people, agent, userId);
  const tier = people.tiers.get(userId);
  if (level === null || !tier) return null;
  const scopeMember = agent.channelScopeId !== null && people.channelMembers.get(agent.channelScopeId)?.has(userId) === true;
  const inScope = agent.channelScopeId === null || scopeMember;
  const byTier = agent.position !== null && tierAtLeast(tier, agent.position) && inScope;
  if (level === 'approve') return 'approve_by_tier';
  if (level === 'assign') return byTier ? 'assign_by_tier' : 'extra_assign';
  const exception = inScope && agent.grants.some(grant => grant.level === 'ask' && holds(people, grant, userId));
  if (exception) return 'extra_ask';
  if (agent.channelScopeId === null && tierAtLeast(tier, 'outer')) return 'outer_ask';
  return scopeMember ? 'scope_ask' : 'guest_ask';
}

export interface LegacyAgent {
  team: boolean;
  ownerId: string | null;
  openToOuter: boolean;
  guestAsk: boolean;
  grants: readonly D1Grant[];
  excluded: readonly D1Exclusion[];
}
const rank: Readonly<Record<UseLevel, number>> = { ask: 0, assign: 1, approve: 2 };
const higher = (a: UseLevel | null, b: UseLevel | null) => a === null ? b : b === null ? a : rank[a] >= rank[b] ? a : b;

export function legacyLevel(people: D1People, agent: LegacyAgent, userId: string): UseLevel | null {
  const tier = people.tiers.get(userId);
  if (!tier || !agent.team) return null;
  if (agent.excluded.some(entry => holds(people, entry, userId))) return null;
  const inner = tierAtLeast(tier, 'inner');
  let level: UseLevel | null = agent.ownerId === userId ? 'approve'
    : inner || (agent.openToOuter && tier === 'outer') ? 'assign'
      : agent.guestAsk && tier === 'guest' ? 'ask' : null;
  for (const grant of agent.grants) {
    const ok = grant.subject === 'channel' ? people.channelMembers.get(grant.subject_id)?.has(userId) === true
      : grant.subject === 'role' ? (grant.subject_id === 'owner' || grant.subject_id === 'admin') && tier === 'core'
        : holds(people, grant, userId);
    if (ok) level = higher(level, grant.level);
  }
  return level === 'approve' && !inner ? 'assign' : level;
}

export type ReviewKind = 'approve_grant' | 'channel_grant' | 'role_grant';
export interface D1Mapping {
  position: Tier;
  /** Kept as exceptions (user / group, ask or assign). */
  grants: D1Grant[];
  /** Ask grants dropped because outer and above can ask anyway. */
  dropped: D1Grant[];
  /** Cannot be mapped: listed for an administrator, nothing is granted until confirmed (step 4). */
  review: (D1Grant & { kind: ReviewKind })[];
}

export function legacyMapping(people: D1People, agent: LegacyAgent): D1Mapping {
  const mapping: D1Mapping = { position: agent.openToOuter ? 'outer' : 'inner', grants: [], dropped: [], review: [] };
  for (const grant of agent.grants) {
    if (grant.subject === 'role') {
      if (grant.subject_id !== 'member') mapping.review.push({ ...grant, kind: 'role_grant' });
    } else if (grant.subject === 'channel') {
      mapping.review.push({ ...grant, kind: 'channel_grant' });
    } else if (grant.level === 'approve') {
      mapping.review.push({ ...grant, kind: 'approve_grant' });
    } else if (grant.level === 'assign') {
      mapping.grants.push(grant);
    } else {
      const reaches = grant.subject === 'user' ? [grant.subject_id] : [...people.groupMembers.get(grant.subject_id) ?? []];
      const belowOuter = reaches.some(userId => { const tier = people.tiers.get(userId); return !tier || !tierAtLeast(tier, 'outer'); });
      (belowOuter ? mapping.grants : mapping.dropped).push(grant);
    }
  }
  return mapping;
}
