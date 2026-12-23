import { AsyncLocalStorage } from 'node:async_hooks';
import { createAuthz } from '@brain-ripple/authz';
import type { AuthzOptions, TenantAuthz, TenantRole } from '@brain-ripple/authz';
import type { UseGrant } from '@brain-ripple/contracts/agents';
import { AuthzUnavailable, unavailableReason, withReason } from './authz.ts';
import type { Authz, GrantTuple, UnavailableReason } from './authz.ts';
import type { KbDoc, KbSpace } from './authz.ts';

const toUseGrant = (tuple: GrantTuple): UseGrant => {
  switch (tuple.subject) {
    case 'channel': return { subject: 'channel', channel_id: tuple.subject_id, level: tuple.level };
    case 'group': return { subject: 'group', group_id: tuple.subject_id, level: tuple.level };
    case 'role': return { subject: 'role', role: tuple.subject_id as TenantRole, level: tuple.level };
    case 'user': return { subject: 'user', user_id: tuple.subject_id, level: tuple.level };
  }
};

/**
 * the client also takes a write without a fence and then gives it one of its own (its own tests do). In the
 * middle of a push that would let the rest of an older push in after a newer one, so here such a call does not compile.
 */
type Fenced<T> = {
  [K in keyof T]: T[K] extends (...args: infer A extends unknown[]) => Promise<void> ? (...args: Required<A>) => Promise<void> : T[K];
};

export function openFgaAuthz(options: AuthzOptions): Authz {
  // The client answers a failed check with null ("no access"). Running work must tell an outage apart from a
  // denial, so a check that hit an error is reported to its caller as AuthzUnavailable instead.
  const failures = new AsyncLocalStorage<{ reason?: UnavailableReason }>();
  const client = createAuthz({
    ...options,
    onError: (operation, error) => {
      const call = failures.getStore();
      if (call) call.reason ??= unavailableReason(error);
      options.onError?.(operation, error);
    },
  });
  const store = (tenantId: string): Promise<Fenced<TenantAuthz>> => client.ensureStore(tenantId);
  const confirmed = async <T>(operation: () => Promise<T>) => {
    const call: { reason?: UnavailableReason } = failures.getStore() ?? {};
    try {
      const value = await failures.run(call, operation);
      if (call.reason === undefined) return value;
    } catch (error) {
      call.reason ??= unavailableReason(error);
      throw error;
    }
    throw new AuthzUnavailable(call.reason);
  };
  // For an answer that fails without a reason: the one its confirmed call ended with.
  // One confirmed call at most inside: a second one would start with the reason of the first.
  const explained = <T>(operation: () => Promise<T>) => {
    const call: { reason?: UnavailableReason } = {};
    return withReason(failures.run(call, operation), () => call.reason);
  };
  const answers: Authz = {
    async ensureStore(tenantId) {
      await store(tenantId);
    },
    async syncFence(tenantId, type, id) {
      return (await store(tenantId)).syncFence(type, id);
    },
    async writeAgentGrants(tenantId, agentId, ownerId, grants, policy, fence) {
      const tenant = await store(tenantId);
      // the caller's one fence goes with all the writes below, so a newer push stops the rest of an older one.
      // Removals first: a failure part-way never leaves extra access behind.
      if (ownerId === null && !policy) {
        await tenant.writeAgentGrants(agentId, [], fence);
        await tenant.writeAgentPosition(agentId, null, fence);
        await tenant.setAgentOwner(agentId, null, fence);
        await tenant.deleteLegacyAgentTuples(agentId, fence);
        return;
      }
      if (policy) {
        const { position, ...settings } = policy;
        await tenant.writeAgentPolicy(agentId, settings, fence);
        await tenant.writeAgentPosition(agentId, policy.team ? position : null, fence);
      }
      await tenant.writeAgentGrants(agentId, grants.map(toUseGrant), fence);
      await tenant.setAgentOwner(agentId, ownerId, fence);
      await tenant.deleteLegacyAgentTuples(agentId, fence);
    },
    async syncChannelMembers(tenantId, channelId, members, fence) {
      await (await store(tenantId)).syncChannelMembers(channelId, members.map((member) => member.user_id),
        members.filter((member) => member.role === 'owner').map((member) => member.user_id), fence);
    },
    async syncOrgUnit(tenantId, unitId, people, fence) {
      await (await store(tenantId)).syncOrgUnit(unitId, people, fence);
    },
    async syncGroupMembers(tenantId, groupId, userIds, fence) {
      await (await store(tenantId)).syncGroupMembers(groupId, userIds, fence);
    },
    async syncTenantTiers(tenantId, members, fence) {
      await (await store(tenantId)).syncTenantTiers(members, fence);
    },
    async checkTenant(tenantId, userId, permission) {
      return confirmed(async () => (await store(tenantId)).checkTenant(userId, permission));
    },
    async canJoinPublic(tenantId, userId, channelId) {
      return confirmed(async () => (await store(tenantId)).canJoinPublic(userId, channelId));
    },
    async useLevel(tenantId, userId, agentId) {
      return confirmed(async () => (await store(tenantId)).useLevel(userId, agentId));
    },
    async agentPosition(tenantId, agentId) {
      try {
        return await (await store(tenantId)).readAgentPosition(agentId);
      } catch (error) {
        throw new AuthzUnavailable(unavailableReason(error));
      }
    },
    async checkAgentTenant(tenantId, agentId, permission) {
      return confirmed(async () => (await store(tenantId)).checkAgentTenant(agentId, permission));
    },
    async agentUseLevel(tenantId, actingAgentId, agentId) {
      return confirmed(async () => (await store(tenantId)).agentUseLevel(actingAgentId, agentId));
    },
    async listUsableAgents(tenantId, userId, minLevel) {
      return (await store(tenantId)).listUsableAgents(userId, minLevel);
    },
    async syncKbSpace(tenantId, spaceId, space: KbSpace, fence) {
      await (await store(tenantId)).syncKbSpace(spaceId, space, fence);
    },
    async syncKbDoc(tenantId, docId, doc: KbDoc | null, fence) {
      await (await store(tenantId)).syncKbDoc(docId, doc, fence);
    },
    async syncDataTable(tenantId, tableId, snapshot, fence) {
      await (await store(tenantId)).syncDataTable(tableId, snapshot, fence);
    },
    async checkDataTable(tenantId, userId, tableId, permission) {
      return confirmed(async () => (await store(tenantId)).checkDataTable(userId, tableId, permission));
    },
    async canReadKbDoc(tenantId, userId, docId) {
      return confirmed(async () => (await store(tenantId)).canReadKbDoc(userId, docId));
    },
    async listReadableKbDocs(tenantId, userId) {
      return confirmed(async () => (await store(tenantId)).listReadableKbDocs(userId));
    },
    async previewKbReaders(tenantId, userIds, space, docs) {
      try {
        return await confirmed(async () => (await store(tenantId)).previewKbReaders(userIds, space, docs));
      } catch {
        throw new AuthzUnavailable();
      }
    },
  };
  return { ...answers, previewKbReaders: (...args) => explained(() => answers.previewKbReaders(...args)) };
}

/** OpenFGA from OPENFGA_API_URL / OPENFGA_API_TOKEN, or undefined when not configured. */
export function openFgaFromEnv(env: NodeJS.ProcessEnv, log: (message: string) => void): Authz | undefined {
  const apiUrl = env.OPENFGA_API_URL;
  if (!apiUrl) return undefined;
  return openFgaAuthz({
    apiUrl, apiToken: env.OPENFGA_API_TOKEN,
    // Operation names only: errors can carry request details.
    onError: (operation) => { log('[authz] OpenFGA ' + operation + ' failed; failing closed'); },
  });
}
