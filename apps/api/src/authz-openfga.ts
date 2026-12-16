import { AsyncLocalStorage } from 'node:async_hooks';
import { createAuthz } from '@brain-ripple/authz';
import type { AuthzOptions, TenantRole } from '@brain-ripple/authz';
import type { UseGrant } from '@brain-ripple/contracts/agents';
import { AuthzUnavailable } from './authz.ts';
import type { Authz, GrantTuple } from './authz.ts';
import type { KbDoc, KbSpace } from './authz.ts';

const toUseGrant = (tuple: GrantTuple): UseGrant => {
  switch (tuple.subject) {
    case 'channel': return { subject: 'channel', channel_id: tuple.subject_id, level: tuple.level };
    case 'group': return { subject: 'group', group_id: tuple.subject_id, level: tuple.level };
    case 'role': return { subject: 'role', role: tuple.subject_id as TenantRole, level: tuple.level };
    case 'user': return { subject: 'user', user_id: tuple.subject_id, level: tuple.level };
  }
};

export function openFgaAuthz(options: AuthzOptions): Authz {
  // The client answers a failed check with null ("no access"). Running work must tell an outage apart from a
  // denial, so a check that hit an error is reported to its caller as AuthzUnavailable instead.
  const failures = new AsyncLocalStorage<{ failed: boolean }>();
  const client = createAuthz({
    ...options,
    onError: (operation, error) => {
      const call = failures.getStore();
      if (call) call.failed = true;
      options.onError?.(operation, error);
    },
  });
  const store = (tenantId: string) => client.ensureStore(tenantId);
  const confirmed = async <T>(operation: () => Promise<T>) => {
    const call = { failed: false };
    const value = await failures.run(call, operation);
    if (call.failed) throw new AuthzUnavailable();
    return value;
  };
  return {
    async ensureStore(tenantId) {
      await store(tenantId);
    },
    async writeAgentGrants(tenantId, agentId, ownerId, grants, policy) {
      const tenant = await store(tenantId);
      // Removals first: a failure part-way never leaves extra access behind.
      if (ownerId === null && !policy) {
        await tenant.writeAgentGrants(agentId, []);
        await tenant.writeAgentPosition(agentId, null);
        await tenant.setAgentOwner(agentId, null);
        await tenant.deleteLegacyAgentTuples(agentId);
        return;
      }
      if (policy) {
        const { position, ...settings } = policy;
        await tenant.writeAgentPolicy(agentId, settings);
        await tenant.writeAgentPosition(agentId, policy.team ? position : null);
      }
      await tenant.writeAgentGrants(agentId, grants.map(toUseGrant));
      await tenant.setAgentOwner(agentId, ownerId);
      await tenant.deleteLegacyAgentTuples(agentId);
    },
    async syncChannelMembers(tenantId, channelId, members) {
      await (await store(tenantId)).syncChannelMembers(channelId, members.map((member) => member.user_id),
        members.filter((member) => member.role === 'owner').map((member) => member.user_id));
    },
    async syncOrgUnit(tenantId, unitId, people) {
      await (await store(tenantId)).syncOrgUnit(unitId, people);
    },
    async syncGroupMembers(tenantId, groupId, userIds) {
      await (await store(tenantId)).syncGroupMembers(groupId, userIds);
    },
    async syncTenantTiers(tenantId, members) {
      await (await store(tenantId)).syncTenantTiers(members);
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
      } catch {
        throw new AuthzUnavailable();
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
    async syncKbSpace(tenantId, spaceId, space: KbSpace) {
      await (await store(tenantId)).syncKbSpace(spaceId, space);
    },
    async syncKbDoc(tenantId, docId, doc: KbDoc | null) {
      await (await store(tenantId)).syncKbDoc(docId, doc);
    },
    async syncDataTable(tenantId, tableId, snapshot) {
      await (await store(tenantId)).syncDataTable(tableId, snapshot);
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
  };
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
// Trial of the mutation check: the patches may only change files that this branch changes.
