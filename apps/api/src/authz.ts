import { randomUUID } from 'node:crypto';
import { tierAtLeast, tiers as allTiers } from '@brain-ripple/contracts/members';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { AuthzTimeout } from '@brain-ripple/authz';
import type {
  AgentPolicy, AgentPositionTuples, DataTablePermission, DataTableSnapshot, KbDoc, KbPreviewDocs, KbShare, KbSpace, OrgUnitPeople, SyncedType,
  SyncFence, TenantPermission, Tier,
} from '@brain-ripple/authz';

import { d1Level } from './d1.ts';

export interface AgentAuthzPolicy extends AgentPolicy { position: Tier | null }
export type { AgentPositionTuples, Tier };

export type { TenantPermission };
import type { UseLevel } from '@brain-ripple/contracts/policy';

export type { KbDoc, KbPreviewDocs, KbShare, KbSpace, OrgUnitPeople, SyncedType, SyncFence };
export type { DataLevel };

export type { UseLevel };
export const useLevels: readonly UseLevel[] = ['ask', 'assign', 'approve'];
const rank: Readonly<Record<UseLevel, number>> = { ask: 0, assign: 1, approve: 2 };
export const higherLevel = (a: UseLevel | null, b: UseLevel | null) =>
  a === null ? b : b === null ? a : rank[a] >= rank[b] ? a : b;
export const levelAtLeast = (level: UseLevel, min: UseLevel) => rank[level] >= rank[min];

// One row of a use list, in the Postgres agent_grants shape. role: 'owner' | 'admin' map to tenant#admin.
export interface GrantTuple { subject: 'channel' | 'group' | 'role' | 'user'; subject_id: string; level: UseLevel }
export interface TierTuple { user_id: string; tier: Tier }
export interface RoleTuple { user_id: string; role: string }

export interface Authz {
  ensureStore(tenantId: string): Promise<void>;
  /**
   * take it before reading the state to push and pass it to the write: the write is then refused when a newer
   * push of the object wrote in between, also when it only lands long after its caller gave up. Every write
   * asks for it, so a push that forgets it does not compile.
   */
  syncFence(tenantId: string, type: SyncedType, id: string): Promise<SyncFence>;
  writeAgentGrants(tenantId: string, agentId: string, ownerId: string | null, grants: readonly GrantTuple[], policy: AgentAuthzPolicy | undefined, fence: SyncFence): Promise<void>;
  agentPosition(tenantId: string, agentId: string): Promise<AgentPositionTuples>;
  checkAgentTenant(tenantId: string, agentId: string, permission: TenantPermission): Promise<boolean>;
  /** A company agent's use level on another agent (each hop of a chain). Throws when OpenFGA cannot answer. */
  agentUseLevel(tenantId: string, actingAgentId: string, agentId: string): Promise<UseLevel | null>;
  /** Replaces channel#member (every row) and channel#owner (role owner). */
  syncChannelMembers(tenantId: string, channelId: string, members: readonly RoleTuple[], fence: SyncFence): Promise<void>;
  syncGroupMembers(tenantId: string, groupId: string, userIds: readonly string[], fence: SyncFence): Promise<void>;
  syncOrgUnit(tenantId: string, unitId: string, people: OrgUnitPeople, fence: SyncFence): Promise<void>;
  /** Replaces tenant#member (everyone) and tenant#admin (Better Auth role owner or admin). */
  syncTenantTiers(tenantId: string, members: readonly TierTuple[], fence: SyncFence): Promise<void>;
  checkTenant(tenantId: string, userId: string, permission: TenantPermission): Promise<boolean>;
  canJoinPublic(tenantId: string, userId: string, channelId: string): Promise<boolean>;
  useLevel(tenantId: string, userId: string, agentId: string): Promise<UseLevel | null>;
  /** Agents on which the user has at least minLevel. */
  listUsableAgents(tenantId: string, userId: string, minLevel: UseLevel): Promise<string[]>;
  syncKbSpace(tenantId: string, spaceId: string, space: KbSpace, fence: SyncFence): Promise<void>;
  /** Replaces the kb_doc tuples; null removes them (deleted document). */
  syncKbDoc(tenantId: string, docId: string, doc: KbDoc | null, fence: SyncFence): Promise<void>;
  syncDataTable(tenantId: string, tableId: string, snapshot: DataTableSnapshot | null, fence: SyncFence): Promise<void>;
  checkDataTable(tenantId: string, userId: string, tableId: string, permission: DataTablePermission): Promise<boolean>;
  /** Whether the user may read the document (fail closed). */
  canReadKbDoc(tenantId: string, userId: string, docId: string): Promise<boolean>;
  listReadableKbDocs(tenantId: string, userId: string): Promise<string[]>;
  /** Who of `userIds` could read each of `docs` if a space had this setting. Nothing is stored. Throws when OpenFGA
   *  cannot answer every part of it: a reader that is missing here would be one nobody is asked to confirm.
   *  Once `signal` is aborted, nothing more is asked. */
  previewKbReaders(tenantId: string, userIds: readonly string[], space: KbSpace, docs: readonly KbPreviewDocs[],
    signal?: AbortSignal): Promise<string[][]>;
}

/**
 * Why there is no answer. Fixed words for the server log only, never part of a response or an audit entry.
 * mark_cleared is AgentMarkCleared (authz-sync.ts); unspecified: whoever threw it did not say.
 */
export type UnavailableReason =
  'timeout' | 'call_failed' | 'unsynced' | 'changed' | 'mark_cleared' | 'not_configured' | 'unspecified';

export class AuthzUnavailable extends Error {
  readonly reason: UnavailableReason;

  constructor(reason: UnavailableReason = 'unspecified') {
    super('Authorization service unavailable');
    this.reason = reason;
  }
}

/** The reason for a failed call: the one the error already has, or what kind of error it is. Nothing else of it is kept. */
export function unavailableReason(error: unknown): UnavailableReason {
  if (error instanceof AuthzUnavailable) return error.reason;
  return error instanceof AuthzTimeout ? 'timeout' : 'call_failed';
}

/** The work as it is, except that an AuthzUnavailable without a reason leaves with this one. */
export async function withReason<T>(work: Promise<T>, reason: () => UnavailableReason | undefined): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof AuthzUnavailable && error.reason === 'unspecified') throw new AuthzUnavailable(reason());
    throw error;
  }
}

export const isTenantAdminRole = (role: string) => role === 'owner' || role === 'admin';

// One question about a whole folder: many batches, each with the client's own short deadline.
const previewTimeoutMs = 20_000;

export function withTimeout(inner: Authz, timeoutMs = 2000): Authz {
  const bounded = <T>(operation: (gaveUp: AbortSignal) => Promise<T>, ms = timeoutMs) => new Promise<T>((resolve, reject) => {
    const givingUp = new AbortController();
    const timer = setTimeout(() => {
      givingUp.abort();
      reject(new AuthzUnavailable());
    }, ms);
    timer.unref();
    // Runs inside abort(), before the reject that follows it, so the deadline ends the call with its reason.
    givingUp.signal.addEventListener('abort', () => { reject(new AuthzUnavailable('timeout')); }, { once: true });
    operation(givingUp.signal).then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(new AuthzUnavailable(unavailableReason(error)));
    });
  });
  return {
    ensureStore: (...args) => bounded(() => inner.ensureStore(...args)),
    syncFence: (...args) => bounded(() => inner.syncFence(...args)),
    writeAgentGrants: (...args) => bounded(() => inner.writeAgentGrants(...args)),
    syncChannelMembers: (...args) => bounded(() => inner.syncChannelMembers(...args)),
    syncGroupMembers: (...args) => bounded(() => inner.syncGroupMembers(...args)),
    syncOrgUnit: (...args) => bounded(() => inner.syncOrgUnit(...args)),
    syncTenantTiers: (...args) => bounded(() => inner.syncTenantTiers(...args)),
    checkTenant: (...args) => bounded(() => inner.checkTenant(...args)),
    canJoinPublic: (...args) => bounded(() => inner.canJoinPublic(...args)),
    useLevel: (...args) => bounded(() => inner.useLevel(...args)),
    agentPosition: (...args) => bounded(() => inner.agentPosition(...args)),
    checkAgentTenant: (...args) => bounded(() => inner.checkAgentTenant(...args)),
    agentUseLevel: (...args) => bounded(() => inner.agentUseLevel(...args)),
    listUsableAgents: (...args) => bounded(() => inner.listUsableAgents(...args)),
    syncKbSpace: (...args) => bounded(() => inner.syncKbSpace(...args)),
    syncKbDoc: (...args) => bounded(() => inner.syncKbDoc(...args)),
    syncDataTable: (...args) => bounded(() => inner.syncDataTable(...args)),
    checkDataTable: (...args) => bounded(() => inner.checkDataTable(...args)),
    canReadKbDoc: (...args) => bounded(() => inner.canReadKbDoc(...args)),
    listReadableKbDocs: (...args) => bounded(() => inner.listReadableKbDocs(...args)),
    previewKbReaders: (tenantId, userIds, space, docs) =>
      bounded((gaveUp) => inner.previewKbReaders(tenantId, userIds, space, docs, gaveUp), previewTimeoutMs),
  };
}

// No authorisation service configured: every check fails, so only the caller's own 幕僚 and personal agents
// are visible (they are recognised from local ownership).
export const unavailableAuthz: Authz = {
  ensureStore: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncFence: () => Promise.reject(new AuthzUnavailable('not_configured')),
  writeAgentGrants: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncChannelMembers: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncGroupMembers: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncOrgUnit: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncTenantTiers: () => Promise.reject(new AuthzUnavailable('not_configured')),
  checkTenant: () => Promise.reject(new AuthzUnavailable('not_configured')),
  canJoinPublic: () => Promise.reject(new AuthzUnavailable('not_configured')),
  useLevel: () => Promise.reject(new AuthzUnavailable('not_configured')),
  agentPosition: () => Promise.reject(new AuthzUnavailable('not_configured')),
  checkAgentTenant: () => Promise.reject(new AuthzUnavailable('not_configured')),
  agentUseLevel: () => Promise.reject(new AuthzUnavailable('not_configured')),
  listUsableAgents: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncKbSpace: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncKbDoc: () => Promise.reject(new AuthzUnavailable('not_configured')),
  syncDataTable: () => Promise.reject(new AuthzUnavailable('not_configured')),
  checkDataTable: () => Promise.reject(new AuthzUnavailable('not_configured')),
  canReadKbDoc: () => Promise.reject(new AuthzUnavailable('not_configured')),
  listReadableKbDocs: () => Promise.reject(new AuthzUnavailable('not_configured')),
  previewKbReaders: () => Promise.reject(new AuthzUnavailable('not_configured')),
};

interface TenantState {
  owners: Map<string, string>;
  grants: Map<string, readonly GrantTuple[]>;
  channelMembers: Map<string, Set<string>>;
  groupMembers: Map<string, Set<string>>;
  orgUnits: Map<string, OrgUnitPeople>;
  tiers: Map<string, Tier>;
  policies: Map<string, AgentAuthzPolicy>;
  positions: Map<string, AgentPositionTuples>;
  kbSpaces: Map<string, KbSpace>;
  kbDocs: Map<string, KbDoc>;
  dataTables: Map<string, DataTableSnapshot>;
  /** 'type:id' → the current mark (SyncFence). */
  marks: Map<string, string>;
}

export const tenantPermissionMinimum: Readonly<Record<TenantPermission, Tier>> = {
  create_channel: 'inner', manage_team_agents: 'core', manage_tiers: 'core', manage_knowledge: 'core', manage_units: 'core',
  approve_high_risk: 'inner', read_secret: 'core', read_confidential: 'inner',
  read_internal: 'outer', read_public: 'guest', invite_core: 'core',
  invite_inner: 'core', invite_outer: 'inner', invite_guest: 'inner',
};
const kbLevelTier: Readonly<Record<DataLevel, Tier>> = {
  public: 'guest', internal: 'outer', confidential: 'inner', secret: 'core',
};
/** authz/model.fga org_unit#user_member: leads and members who are people. An agent in the unit is not one (A-2). */
function unitHasPerson(unit: OrgUnitPeople | undefined, userId: string) {
  return !!unit && (unit.leads.includes(userId) || unit.members.includes(userId));
}
function kbCanReadDoc(tenant: TenantState, userId: string, doc: KbDoc): boolean {
  const space = tenant.kbSpaces.get(doc.space_id);
  if (!space) return false;
  const member = space.kind === 'personal' ? space.owner_id === userId
    : space.kind === 'channel' ? tenant.channelMembers.get(space.channel_id ?? '')?.has(userId) === true
      : space.kind === 'unit' ? unitHasPerson(tenant.orgUnits.get(space.unit_id ?? ''), userId)
        : tenant.tiers.has(userId);
  const shared = doc.shares.some((share: KbShare) => share.subject === 'user' ? share.subject_id === userId
    : share.subject === 'group' ? tenant.groupMembers.get(share.subject_id)?.has(userId) === true
      : tenant.channelMembers.get(share.subject_id)?.has(userId) === true);
  if (space.kind === 'personal' && space.owner_id === userId) return true;
  if (!member && !shared) return false;
  const tier = tenant.tiers.get(userId);
  return !!tier && tierAtLeast(tier, kbLevelTier[doc.level]);
}

export interface MemoryAuthz extends Authz {
  /** Test control: every call fails (service down). */
  down: boolean;
  setPositionTuples?: (tenantId: string, agentId: string, tuples: AgentPositionTuples) => void;
  /** Test control: writes fail but reads still answer from the old tuples (stale allow). */
  failWrites: boolean;
  /** Test control: added latency per call. */
  delayMs: number;
  writeDelayMs?: number;
  /** Fixtures (memory only) may leave the fence out; AuthzSync gets an Authz, where it is required. */
  syncTenantTiers(tenantId: string, members: readonly TierTuple[], fence?: SyncFence): Promise<void>;
}

export function memoryAuthz(): MemoryAuthz {
  const tenants = new Map<string, TenantState>();
  const state = (tenantId: string) => {
    let tenant = tenants.get(tenantId);
    if (!tenant) {
      tenant = {
        owners: new Map(), grants: new Map(), channelMembers: new Map(), groupMembers: new Map(), orgUnits: new Map(),
        tiers: new Map(), policies: new Map(), positions: new Map(), kbSpaces: new Map(), kbDocs: new Map(),
        dataTables: new Map(), marks: new Map(),
      };
      tenants.set(tenantId, tenant);
    }
    return tenant;
  };
  const control = { down: false, failWrites: false, delayMs: 0 };
  const gate = async (write: boolean) => {
    if (control.delayMs > 0) await new Promise((resolve) => { setTimeout(resolve, control.delayMs); });
    if (control.down || (write && control.failWrites)) throw new AuthzUnavailable('call_failed');
  };
  // like a fenced Write in OpenFGA: refused unless the object's mark is still the one the push started from.
  const write = async (tenantId: string, type: SyncedType, id: string, given: SyncFence | undefined) => {
    await gate(true);
    const tenant = state(tenantId);
    const key = type + ':' + id;
    const fence = given ?? { mark: tenant.marks.get(key) ?? null, moved: false };
    if (fence.mark !== (tenant.marks.get(key) ?? null)) throw new AuthzUnavailable();
    fence.mark = randomUUID();
    fence.moved = true;
    tenant.marks.set(key, fence.mark);
    return tenant;
  };
  const strictest = (found: readonly Tier[]) => allTiers.find(tier => found.includes(tier)) ?? null;
  const loosest = (found: readonly Tier[]) => [...allTiers].reverse().find(tier => found.includes(tier)) ?? null;
  const levelOf = (tenant: TenantState, userId: string, agentId: string): UseLevel | null => {
    const policy = tenant.policies.get(agentId);
    if (!policy) return null;
    return d1Level({ tiers: tenant.tiers, channelMembers: tenant.channelMembers, groupMembers: tenant.groupMembers }, {
      ...policy, position: strictest(tenant.positions.get(agentId)?.object ?? []),
      grants: tenant.grants.get(agentId) ?? [],
      excluded: policy.excluded.map((entry) => entry.subject === 'user'
        ? { subject: 'user' as const, subject_id: entry.user_id } : { subject: 'group' as const, subject_id: entry.group_id }),
    }, userId);
  };
  const agentLevelOf = (tenant: TenantState, actingId: string, agentId: string): UseLevel | null => {
    const policy = tenant.policies.get(agentId);
    const acting = loosest(tenant.positions.get(actingId)?.subject ?? []);
    if (!policy?.team || !acting) return null;
    const position = strictest(tenant.positions.get(agentId)?.object ?? []);
    const assign = policy.channelScopeId === null && position !== null && tierAtLeast(acting, position);
    return assign ? 'assign' : policy.channelScopeId === null && tierAtLeast(acting, 'outer') ? 'ask' : null;
  };
  return Object.assign(control, {
    async ensureStore(tenantId: string) {
      await gate(true);
      state(tenantId);
    },
    async syncFence(tenantId: string, type: SyncedType, id: string) {
      await gate(false);
      return { mark: state(tenantId).marks.get(type + ':' + id) ?? null, moved: false };
    },
    async writeAgentGrants(tenantId: string, agentId: string, ownerId: string | null, grants: readonly GrantTuple[], policy?: AgentAuthzPolicy, fence?: SyncFence) {
      const tenant = await write(tenantId, 'agent', agentId, fence);
      if (ownerId === null && !policy) {
        tenant.owners.delete(agentId);
        tenant.grants.delete(agentId);
        tenant.policies.delete(agentId);
        tenant.positions.delete(agentId);
        return;
      }
      if (ownerId === null) tenant.owners.delete(agentId);
      else tenant.owners.set(agentId, ownerId);
      if (policy) {
        tenant.policies.set(agentId, policy);
        const tuples = policy.team && policy.position ? [policy.position] : [];
        tenant.positions.set(agentId, { object: tuples, subject: tuples });
      }
      // Only what OpenFGA would store: user / group exceptions at ask or assign.
      tenant.grants.set(agentId, grants.filter((grant) => (grant.subject === 'user' || grant.subject === 'group')
        && grant.level !== 'approve').map((grant) => ({ ...grant })));
    },
    async syncChannelMembers(tenantId: string, channelId: string, members: readonly RoleTuple[], fence?: SyncFence) {
      (await write(tenantId, 'channel', channelId, fence)).channelMembers.set(channelId, new Set(members.map((member) => member.user_id)));
    },
    async syncGroupMembers(tenantId: string, groupId: string, userIds: readonly string[], fence?: SyncFence) {
      (await write(tenantId, 'group', groupId, fence)).groupMembers.set(groupId, new Set(userIds));
    },
    async syncOrgUnit(tenantId: string, unitId: string, people: OrgUnitPeople, fence?: SyncFence) {
      (await write(tenantId, 'org_unit', unitId, fence)).orgUnits.set(unitId, { leads: [...people.leads], members: [...people.members], agents: [...people.agents] });
    },
    async syncTenantTiers(tenantId: string, members: readonly TierTuple[], fence?: SyncFence) {
      (await write(tenantId, 'tenant', tenantId, fence)).tiers = new Map(members.map((member) => [member.user_id, member.tier]));
    },
    async checkTenant(tenantId: string, userId: string, permission: TenantPermission) {
      await gate(false);
      const tier = state(tenantId).tiers.get(userId);
      return !!tier && tierAtLeast(tier, tenantPermissionMinimum[permission]);
    },
    async canJoinPublic(tenantId: string, userId: string, channelId: string) {
      await gate(false);
      const tenant = state(tenantId);
      const tier = tenant.tiers.get(userId);
      return tenant.channelMembers.has(channelId) && !!tier && tierAtLeast(tier, 'outer');
    },
    async useLevel(tenantId: string, userId: string, agentId: string) {
      await gate(false);
      return levelOf(state(tenantId), userId, agentId);
    },
    async agentPosition(tenantId: string, agentId: string) {
      await gate(false);
      const found = state(tenantId).positions.get(agentId);
      return { object: [...found?.object ?? []].sort(), subject: [...found?.subject ?? []].sort() };
    },
    async checkAgentTenant(tenantId: string, agentId: string, permission: TenantPermission) {
      await gate(false);
      const needed: Partial<Record<TenantPermission, Tier>> = {
        read_secret: 'core', read_confidential: 'inner', read_internal: 'outer', read_public: 'guest',
      };
      const minimum = needed[permission];
      const tier = loosest(state(tenantId).positions.get(agentId)?.subject ?? []);
      return !!minimum && !!tier && tierAtLeast(tier, minimum);
    },
    async agentUseLevel(tenantId: string, actingAgentId: string, agentId: string) {
      await gate(false);
      return agentLevelOf(state(tenantId), actingAgentId, agentId);
    },
    setPositionTuples(tenantId: string, agentId: string, tuples: AgentPositionTuples) {
      state(tenantId).positions.set(agentId, { object: [...tuples.object], subject: [...tuples.subject] });
    },
    async listUsableAgents(tenantId: string, userId: string, minLevel: UseLevel) {
      await gate(false);
      const tenant = state(tenantId);
      return [...tenant.grants.keys()].filter((agentId) => {
        const level = levelOf(tenant, userId, agentId);
        return level !== null && levelAtLeast(level, minLevel);
      });
    },
    async syncKbSpace(tenantId: string, spaceId: string, space: KbSpace, fence?: SyncFence) {
      (await write(tenantId, 'kb_space', spaceId, fence)).kbSpaces.set(spaceId, { ...space });
    },
    async syncKbDoc(tenantId: string, docId: string, doc: KbDoc | null, fence?: SyncFence) {
      const tenant = await write(tenantId, 'kb_doc', docId, fence);
      if (doc === null) {
        tenant.kbDocs.delete(docId);
        return;
      }
      tenant.kbDocs.set(docId, { ...doc, shares: [...doc.shares] });
    },
    async syncDataTable(tenantId: string, tableId: string, snapshot: DataTableSnapshot | null, fence?: SyncFence) {
      const tables = (await write(tenantId, 'data_table', tableId, fence)).dataTables;
      if (snapshot === null) tables.delete(tableId);
      else tables.set(tableId, { ...snapshot });
    },
    async checkDataTable(tenantId: string, userId: string, tableId: string, permission: DataTablePermission) {
      await gate(false);
      const tenant = state(tenantId);
      const table = tenant.dataTables.get(tableId);
      const tier = tenant.tiers.get(userId);
      if (!table || !tier || !tierAtLeast(tier, kbLevelTier[table.level])) return false;
      const inScope = table.scope === 'personal' ? table.owner_id === userId
        : table.scope === 'channel' ? tenant.channelMembers.get(table.channel_id)?.has(userId) === true
          : true;
      if (!inScope || permission === 'read') return inScope;
      return tier !== 'guest' && (table.scope !== 'tenant' || table.owner_id === userId || tier === 'core');
    },
    async canReadKbDoc(tenantId: string, userId: string, docId: string) {
      await gate(false);
      const tenant = state(tenantId);
      const doc = tenant.kbDocs.get(docId);
      return !!doc && kbCanReadDoc(tenant, userId, doc);
    },
    async listReadableKbDocs(tenantId: string, userId: string) {
      await gate(false);
      const tenant = state(tenantId);
      return [...tenant.kbDocs.entries()].filter(([, doc]) => kbCanReadDoc(tenant, userId, doc))
        .map(([docId]) => docId).sort();
    },
    // Only OpenFGA answers this one: the rules above are not a second place that decides who reads a new folder.
    previewKbReaders: () => Promise.reject(new AuthzUnavailable('not_configured')),
  });
}

export function withFaults(inner: Authz): MemoryAuthz {
  const control = { down: false, failWrites: false, delayMs: 0, writeDelayMs: 0 };
  const gate = async (write: boolean) => {
    if (control.delayMs > 0) await new Promise((resolve) => { setTimeout(resolve, control.delayMs); });
    if (write && control.writeDelayMs > 0) await new Promise((resolve) => { setTimeout(resolve, control.writeDelayMs); });
    if (control.down || (write && control.failWrites)) throw new AuthzUnavailable('call_failed');
  };
  return Object.assign(control, {
    ensureStore: async (...args: Parameters<Authz['ensureStore']>) => { await gate(true); await inner.ensureStore(...args); },
    syncFence: async (...args: Parameters<Authz['syncFence']>) => { await gate(false); return inner.syncFence(...args); },
    writeAgentGrants: async (...args: Parameters<Authz['writeAgentGrants']>) => { await gate(true); await inner.writeAgentGrants(...args); },
    syncChannelMembers: async (...args: Parameters<Authz['syncChannelMembers']>) => { await gate(true); await inner.syncChannelMembers(...args); },
    syncGroupMembers: async (...args: Parameters<Authz['syncGroupMembers']>) => { await gate(true); await inner.syncGroupMembers(...args); },
    syncOrgUnit: async (...args: Parameters<Authz['syncOrgUnit']>) => { await gate(true); await inner.syncOrgUnit(...args); },
    syncTenantTiers: async (...args: Parameters<Authz['syncTenantTiers']>) => { await gate(true); await inner.syncTenantTiers(...args); },
    checkTenant: async (...args: Parameters<Authz['checkTenant']>) => { await gate(false); return inner.checkTenant(...args); },
    canJoinPublic: async (...args: Parameters<Authz['canJoinPublic']>) => { await gate(false); return inner.canJoinPublic(...args); },
    useLevel: async (...args: Parameters<Authz['useLevel']>) => { await gate(false); return inner.useLevel(...args); },
    agentPosition: async (...args: Parameters<Authz['agentPosition']>) => { await gate(false); return inner.agentPosition(...args); },
    checkAgentTenant: async (...args: Parameters<Authz['checkAgentTenant']>) => { await gate(false); return inner.checkAgentTenant(...args); },
    agentUseLevel: async (...args: Parameters<Authz['agentUseLevel']>) => { await gate(false); return inner.agentUseLevel(...args); },
    listUsableAgents: async (...args: Parameters<Authz['listUsableAgents']>) => { await gate(false); return inner.listUsableAgents(...args); },
    syncKbSpace: async (...args: Parameters<Authz['syncKbSpace']>) => { await gate(true); return inner.syncKbSpace(...args); },
    syncKbDoc: async (...args: Parameters<Authz['syncKbDoc']>) => { await gate(true); return inner.syncKbDoc(...args); },
    syncDataTable: async (...args: Parameters<Authz['syncDataTable']>) => { await gate(true); return inner.syncDataTable(...args); },
    checkDataTable: async (...args: Parameters<Authz['checkDataTable']>) => { await gate(false); return inner.checkDataTable(...args); },
    canReadKbDoc: async (...args: Parameters<Authz['canReadKbDoc']>) => { await gate(false); return inner.canReadKbDoc(...args); },
    listReadableKbDocs: async (...args: Parameters<Authz['listReadableKbDocs']>) => { await gate(false); return inner.listReadableKbDocs(...args); },
    previewKbReaders: async (...args: Parameters<Authz['previewKbReaders']>) => { await gate(false); return inner.previewKbReaders(...args); },
  });
}
