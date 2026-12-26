import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { AgentId, ChannelId, GroupId, OrgUnitId, TenantId, UserId } from '@brain-ripple/contracts';
import type { UseExclusion, UseGrant } from '@brain-ripple/contracts/agents';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { Tier } from '@brain-ripple/contracts/members';
import { useAllows, type ActionLevel, type UseLevel } from '@brain-ripple/contracts/policy';
import { ConsistencyPreference, CredentialsMethod, OpenFgaApi, OpenFgaClient } from '@openfga/sdk';
import type { TupleKey } from '@openfga/sdk';
import { transformer } from '@openfga/syntax-transformer';

export const useLevels: readonly UseLevel[] = ['approve', 'assign', 'ask'];
export const defaultTimeoutMs = 2000;
const modelPath = new URL('../../../authz/model.fga', import.meta.url);
// OpenFGA accepts at most 100 tuple changes per write request; two are the mark's (SyncFence).
const maxChangesPerWrite = 98;
/** What OpenFGA accepts: contextual tuples in one check. More is refused as a whole. */
export const checkLimits = { contextualTuplesPerCheck: 100 } as const;
/** How many checks the previews of this process have in flight at most, all clients and workspaces together. */
const previewChecksInFlight = 5;

export class AuthzError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AuthzError';
  }
}
/** The caller ended the call. That says nothing about OpenFGA. */
class CallerGaveUp extends AuthzError {}
/** The AuthzError of withDeadline. */
export class AuthzTimeout extends AuthzError {}

export interface AuthzOptions {
  /** OpenFGA HTTP API, e.g. http://127.0.0.1:8089 (OPENFGA_API_URL). */
  apiUrl: string;
  /** Preshared key (OPENFGA_API_TOKEN). Omit only for an OpenFGA without authentication. */
  apiToken?: string;
  /** Deadline for each call. Default 2000 ms. */
  timeoutMs?: number;
  /** Deadline for each call that finds or creates a workspace's store and model (once per workspace and process).
   *  Default: timeoutMs. Tests set a short timeoutMs with a long setupTimeoutMs, so the setup never races the clock. */
  setupTimeoutMs?: number;
  /** Called when a check fails closed, a read or write fails, or a workspace's store or model cannot be opened.
   *  `operation` is a fixed name. Never receives the token. Not called for a preview that ends because its caller gave up. */
  onError?: (operation: string, error: unknown) => void;
  /** Override the model (tests only). Default: authz/model.fga. */
  modelDsl?: string;
  storeNamespace?: string;
}

export type TenantRole = 'owner' | 'admin' | 'member';
export type { Tier };

/** Tenant-level permissions derived from tiers (authz/model.fga). */
export const tenantPermissions = [
  'create_channel', 'manage_team_agents', 'manage_tiers', 'approve_high_risk',
  'read_public', 'read_internal', 'read_confidential', 'read_secret',
  'invite_core', 'invite_inner', 'invite_outer', 'invite_guest', 'manage_knowledge', 'manage_units',
] as const;
export type TenantPermission = (typeof tenantPermissions)[number];

export interface AgentPolicy {
  team: boolean;
  channelScopeId: string | null;
  guestAsk: boolean;
  excluded: readonly UseExclusion[];
}

/** Position tuples as stored: object side (agent#tier_*) and subject side (tenant#agent_* for agent:<id>). */
export interface AgentPositionTuples { object: Tier[]; subject: Tier[] }

export interface KbSpace {
  kind: 'tenant' | 'channel' | 'personal' | 'unit';
  channel_id: string | null;
  owner_id: string | null;
  unit_id?: string | null;
}
export interface OrgUnitPeople {
  leads: readonly string[];
  members: readonly string[];
  agents: readonly string[];
}
export interface KbShare { subject: 'user' | 'group' | 'channel'; subject_id: string }
export interface KbDoc {
  space_id: string;
  level: DataLevel;
  shares: readonly KbShare[];
}
/** Documents of a space that does not exist yet, all with this level and these shares. */
export type KbPreviewDocs = Pick<KbDoc, 'level' | 'shares'>;
export type DataTableSnapshot = {
  level: DataLevel;
} & (
  | { scope: 'channel'; channel_id: string; owner_id: string }
  | { scope: 'personal' | 'tenant'; channel_id: null; owner_id: string }
);
export type DataTablePermission = 'read' | 'write';
const grantRelation = { assign: 'extra_assign', ask: 'extra_ask' } as const;
const grantRelations = Object.values(grantRelation);
const agentPolicyRelations = ['tenant', 'team_of', 'channel_scope', 'guest_ask', 'excluded'];
export const legacyAgentRelations = ['open_to_outer', 'approve_grant', 'assign', 'ask', 'approve'] as const;
const tierRelations: readonly Tier[] = ['core', 'inner', 'outer', 'guest'];
const positionRelation = (tier: Tier) => `tier_${tier}`;
const agentTierRelation = (tier: Tier) => `agent_${tier}`;
const kbLevelRelations: Readonly<Record<DataLevel, string>> = {
  public: 'level_public', internal: 'level_internal', confidential: 'level_confidential', secret: 'level_secret',
};
const kbSpaceRelations = ['tenant', 'tenant_wide', 'channel', 'owner', 'unit'];
const orgUnitRelations = ['tenant', 'lead', 'member', 'user_member'];
const kbDocRelations = ['space', ...Object.values(kbLevelRelations), 'shared'];
const dataTableRelations = [
  'workspace', 'company_scope', 'channel_scope', 'personal_owner', 'company_creator', ...Object.values(kbLevelRelations),
];

/** The object types this package keeps in step with Postgres, one sync_mark each. */
export type SyncedType = 'tenant' | 'channel' | 'group' | 'agent' | 'kb_space' | 'kb_doc' | 'org_unit' | 'data_table';

/**
 * which state of an object a push starts from. Every Write of the push deletes this mark and writes a new one
 * in the same (atomic) Write. A Write that arrives after a newer push deletes a mark that is gone, so OpenFGA refuses
 * all of it, however late it lands. Take the fence before reading the state to push: then a push that stalls between
 * the two is refused as well. A refused push throws, and its object stays pending.
 */
export interface SyncFence {
  /** The object's current mark; null until its first push. */
  mark: string | null;
  /** Whether this push has written already: its first Write goes out even without a change, to shut out older ones. */
  moved: boolean;
}

export interface TenantAuthz {
  readonly tenantId: string;
  readonly storeId: string;
  readonly modelId: string;
  /** the object's fence. Pass it to the writes of one push; a write without one takes its own at its start. */
  syncFence(type: SyncedType, id: string): Promise<SyncFence>;
  setAgentOwner(agentId: string, ownerId: string | null, fence?: SyncFence): Promise<void>;
  /** Replaces the agent's exceptions (extra_assign / extra_ask) with `grants`. */
  writeAgentGrants(agentId: string, grants: readonly UseGrant[], fence?: SyncFence): Promise<void>;
  /** Replaces the agent's position: both tuples (agent#tier_* and tenant#agent_*) in ONE OpenFGA Write. null removes it. */
  writeAgentPosition(agentId: string, position: Tier | null, fence?: SyncFence): Promise<void>;
  readAgentPosition(agentId: string): Promise<AgentPositionTuples>;
  deleteLegacyAgentTuples(agentId: string, fence?: SyncFence): Promise<void>;
  /** Whether a company agent holds a tenant permission (read_* only; agents never hold abilities). Fails closed. */
  checkAgentTenant(agentId: string, permission: TenantPermission): Promise<boolean>;
  /** Replaces channel members (and owners, when given). */
  syncChannelMembers(channelId: string, memberIds: readonly string[], ownerIds?: readonly string[], fence?: SyncFence): Promise<void>;
  /** Replaces group members. */
  syncGroupMembers(groupId: string, memberIds: readonly string[], fence?: SyncFence): Promise<void>;
  syncOrgUnit(unitId: string, people: OrgUnitPeople, fence?: SyncFence): Promise<void>;
  /** Replaces the tenant's tiers: one direct tuple per person (core, inner, outer or guest). */
  syncTenantTiers(members: readonly { user_id: string; tier: Tier }[], fence?: SyncFence): Promise<void>;
  /** Replaces the agent's tenant, tier defaults and exclusion list. */
  writeAgentPolicy(agentId: string, policy: AgentPolicy, fence?: SyncFence): Promise<void>;
  /** Whether the user holds a tenant permission. Fails closed (false). */
  checkTenant(userId: string, permission: TenantPermission): Promise<boolean>;
  /** Whether the user may join the public channel on their own (guests may not). Fails closed. */
  canJoinPublic(userId: string, channelId: string): Promise<boolean>;
  /** Highest use level, or null (no access, or OpenFGA failed: fail closed). */
  useLevel(userId: string, agentId: string): Promise<UseLevel | null>;
  agentUseLevel(actingAgentId: string, agentId: string): Promise<UseLevel | null>;
  /** Whether `userId` may send work of `action` level to the agent. Fails closed. */
  canSend(userId: string, agentId: string, action: ActionLevel): Promise<boolean>;
  /** Agent ids the user can use at `minLevel` or higher. [] on failure (fail closed). */
  listUsableAgents(userId: string, minLevel: UseLevel): Promise<string[]>;
  syncKbSpace(spaceId: string, space: KbSpace, fence?: SyncFence): Promise<void>;
  /** Replaces the document's space, level_* and shared tuples; null removes them (deleted document). */
  syncKbDoc(docId: string, doc: KbDoc | null, fence?: SyncFence): Promise<void>;
  syncDataTable(tableId: string, snapshot: DataTableSnapshot | null, fence?: SyncFence): Promise<void>;
  checkDataTable(userId: string, tableId: string, permission: DataTablePermission): Promise<boolean>;
  /** Whether the user may read the document. Fails closed (false). */
  canReadKbDoc(userId: string, docId: string): Promise<boolean>;
  /** Document ids the user may read. [] on failure (fail closed). */
  listReadableKbDocs(userId: string): Promise<string[]>;
  /** Who of `userIds` could read each of `docs` if a space had this setting, in the order of `docs`. The space and the
   *  documents go with the question and are not stored. Throws unless every single answer is a clear yes or no.
   *  Waits its turn among the previews of this process, and asks nothing more once `signal` is aborted. */
  previewKbReaders(userIds: readonly string[], space: KbSpace, docs: readonly KbPreviewDocs[], signal?: AbortSignal): Promise<string[][]>;
}

export interface Authz {
  /** Creates or finds the tenant's store and makes sure it runs the current model. Cached per tenant. */
  ensureStore(tenantId: string): Promise<TenantAuthz>;
}

export function loadModel(dsl = readFileSync(modelPath, 'utf8')) {
  return transformer.transformDSLToJSONObject(dsl);
}

// ---- Tuple mapping (pure, unit tested) -----------------------------------
const userRef = (id: string) => `user:${UserId.parse(id)}`;
const agentRef = (id: string) => `agent:${AgentId.parse(id)}`;
const channelRef = (id: string) => `channel:${ChannelId.parse(id)}`;
const groupRef = (id: string) => `group:${GroupId.parse(id)}`;
const orgUnitRef = (id: string) => `org_unit:${OrgUnitId.parse(id)}`;
const tenantRef = (id: string) => `tenant:${TenantId.parse(id)}`;

export function grantSubject(tenantId: string, grant: UseGrant): string {
  switch (grant.subject) {
    case 'channel': return `${channelRef(grant.channel_id)}#member`;
    case 'group': return `${groupRef(grant.group_id)}#member`;
    case 'role': return `${tenantRef(tenantId)}#core`;
    case 'user': return userRef(grant.user_id);
  }
}

export function grantTuples(tenantId: string, agentId: string, grants: readonly UseGrant[]): TupleKey[] {
  const object = agentRef(agentId);
  const seen = new Set<string>();
  const tuples: TupleKey[] = [];
  for (const grant of grants) {
    if (!useLevels.includes(grant.level)) throw new AuthzError('Unknown use level ' + grant.level);
    // Fail closed: these wait for an administrator (d1_review) and grant nothing until then.
    if (grant.level === 'approve' || grant.subject === 'role' || grant.subject === 'channel') continue;
    const tuple = { user: grantSubject(tenantId, grant), relation: grantRelation[grant.level], object };
    const key = tupleKey(tuple);
    if (!seen.has(key)) {
      seen.add(key);
      tuples.push(tuple);
    }
  }
  return tuples;
}

export function agentPolicyTuples(tenantId: string, agentId: string, policy: AgentPolicy): TupleKey[] {
  const object = agentRef(agentId);
  const tenant = tenantRef(tenantId);
  const tuples: TupleKey[] = [{ user: tenant, relation: 'tenant', object }];
  if (policy.team) {
    // N-1: a channel scope replaces team_of; it never adds to it.
    if (policy.channelScopeId) tuples.push({ user: channelRef(policy.channelScopeId), relation: 'channel_scope', object });
    else tuples.push({ user: tenant, relation: 'team_of', object });
    if (policy.guestAsk && !policy.channelScopeId) tuples.push({ user: tenant, relation: 'guest_ask', object });
    for (const entry of policy.excluded) {
      tuples.push({ user: entry.subject === 'user' ? userRef(entry.user_id) : `${groupRef(entry.group_id)}#member`, relation: 'excluded', object });
    }
  }
  return dedupe(tuples);
}

export function agentPositionTuples(tenantId: string, agentId: string, position: Tier): TupleKey[] {
  if (!tierRelations.includes(position)) throw new AuthzError('Unknown tier ' + position);
  return [
    { user: tenantRef(tenantId), relation: positionRelation(position), object: agentRef(agentId) },
    { user: agentRef(agentId), relation: agentTierRelation(position), object: tenantRef(tenantId) },
  ];
}

export function kbSpaceTuples(tenantId: string, spaceId: string, space: KbSpace): TupleKey[] {
  const object = `kb_space:${spaceId}`;
  const tuples: TupleKey[] = [{ user: tenantRef(tenantId), relation: 'tenant', object }];
  if (space.kind === 'tenant') tuples.push({ user: tenantRef(tenantId), relation: 'tenant_wide', object });
  if (space.kind === 'channel' && space.channel_id) {
    tuples.push({ user: channelRef(space.channel_id), relation: 'channel', object });
  }
  if (space.kind === 'personal' && space.owner_id) {
    tuples.push({ user: userRef(space.owner_id), relation: 'owner', object });
  }
  if (space.kind === 'unit' && space.unit_id) {
    tuples.push({ user: orgUnitRef(space.unit_id), relation: 'unit', object });
  }
  return dedupe(tuples);
}

export function orgUnitTuples(tenantId: string, unitId: string, people: OrgUnitPeople): TupleKey[] {
  const object = orgUnitRef(unitId);
  return dedupe([
    { user: tenantRef(tenantId), relation: 'tenant', object },
    ...people.leads.flatMap(id => [
      { user: userRef(id), relation: 'lead', object },
      { user: userRef(id), relation: 'user_member', object },
    ]),
    ...people.members.flatMap(id => [
      { user: userRef(id), relation: 'member', object },
      { user: userRef(id), relation: 'user_member', object },
    ]),
    ...people.agents.map(id => ({ user: agentRef(id), relation: 'member', object })),
  ]);
}

export function kbDocTuples(tenantId: string, docId: string, doc: KbDoc): TupleKey[] {
  const object = `kb_doc:${docId}`;
  const tuples: TupleKey[] = [
    { user: `kb_space:${doc.space_id}`, relation: 'space', object },
    { user: tenantRef(tenantId), relation: kbLevelRelations[doc.level], object },
  ];
  for (const share of doc.shares) {
    const user = share.subject === 'user' ? userRef(share.subject_id)
      : share.subject === 'group' ? `${groupRef(share.subject_id)}#member`
        : `${channelRef(share.subject_id)}#member`;
    tuples.push({ user, relation: 'shared', object });
  }
  return dedupe(tuples);
}

/** The tuples one question about these documents carries, under ids that no stored object has. */
export function kbPreviewTuples(tenantId: string, previewId: string, space: KbSpace, docs: KbPreviewDocs): TupleKey[] {
  return [...kbSpaceTuples(tenantId, previewId, space), ...kbDocTuples(tenantId, previewId, { ...docs, space_id: previewId })];
}

export function dataTableTuples(tenantId: string, tableId: string, table: DataTableSnapshot): TupleKey[] {
  const object = `data_table:${tableId}`;
  const tenant = tenantRef(tenantId);
  const tuples: TupleKey[] = [
    { user: tenant, relation: 'workspace', object },
    { user: tenant, relation: kbLevelRelations[table.level], object },
  ];
  switch (table.scope) {
    case 'channel':
      tuples.push({ user: channelRef(table.channel_id), relation: 'channel_scope', object });
      break;
    case 'personal':
      tuples.push({ user: userRef(table.owner_id), relation: 'personal_owner', object });
      break;
    case 'tenant':
      tuples.push({ user: tenant, relation: 'company_scope', object });
      tuples.push({ user: userRef(table.owner_id), relation: 'company_creator', object });
      break;
  }
  return tuples;
}

export function tenantTierTuples(tenantId: string, members: readonly { user_id: string; tier: Tier }[]) {
  const object = tenantRef(tenantId);
  const seen = new Set<string>();
  return members.map(({ user_id, tier }) => {
    if (!tierRelations.includes(tier)) throw new AuthzError('Unknown tier ' + tier);
    // One direct tier per person: a duplicate would grant the higher of two tiers.
    if (seen.has(user_id)) throw new AuthzError('More than one tier for one person');
    seen.add(user_id);
    return { user: userRef(user_id), relation: tier, object };
  });
}

const markTuple = (mark: string, object: string): TupleKey => ({ user: mark, relation: 'sync_mark', object });
// Written with the first push and never deleted: two pushes that both found no mark both write it, and OpenFGA refuses
// the second (a tuple that already exists).
const firstMark = 'sync_mark:first';

function tupleKey(tuple: TupleKey) {
  return `${tuple.user}|${tuple.relation}|${tuple.object}`;
}

function dedupe(tuples: TupleKey[]) {
  return [...new Map(tuples.map(tuple => [tupleKey(tuple), tuple])).values()];
}

// OpenFGA store names: 3–64 chars of [A-Za-z0-9 ./-^_&@]. Long tenant ids fall back to a hash (of the namespace and
// the tenant id, when there is a namespace; without one, the names are as they always were).
export function storeName(tenantId: string, namespace?: string) {
  if (namespace !== undefined && !/^[a-z0-9-]{1,16}$/.test(namespace)) throw new Error('storeNamespace must be 1-16 of a-z0-9-');
  const prefix = namespace === undefined ? 'brain-ripple/' : `brain-ripple/${namespace}/`;
  const name = prefix + TenantId.parse(tenantId);
  if (name.length <= 64) return name;
  const key = namespace === undefined ? tenantId : `${namespace}/${tenantId}`;
  return `brain-ripple/h-${createHash('sha256').update(key).digest('hex').slice(0, 48)}`;
}

// ---- Client ------------------------------------------------------------------
let lastPreviewBatch = Promise.resolve();
/** Waits for the end of every batch that asked for a turn earlier. The answer says that the batch of this turn has ended.
 *  A batch may be as large as the limit, so one is out at a time, and previews that wait take turns batch by batch. */
async function previewTurn(): Promise<() => void> {
  const earlier = lastPreviewBatch;
  let end: () => void = () => undefined;
  lastPreviewBatch = new Promise<void>(resolve => { end = resolve; });
  await earlier;
  return end;
}

function withDeadline<T>(promise: Promise<T>, ms: number, operation: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new AuthzTimeout(`${operation} timed out after ${String(ms)} ms`)); }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => { clearTimeout(timer); });
}

export function createAuthz(options: AuthzOptions): Authz {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const setupTimeoutMs = options.setupTimeoutMs ?? timeoutMs;
  const report = options.onError ?? ignoreError;
  const model = loadModel(options.modelDsl);
  const connection = (ms: number) => ({
    apiUrl: options.apiUrl,
    ...(options.apiToken
      ? { credentials: { method: CredentialsMethod.ApiToken as const, config: { token: options.apiToken } } }
      : {}),
    // One attempt per call: the deadline is short and a failed check is a denial anyway.
    retryParams: { maxRetry: 0 },
    baseOptions: { timeout: ms },
  });
  const baseClient = (storeId?: string, authorizationModelId?: string, ms = timeoutMs) => new OpenFgaClient({
    ...connection(ms),
    ...(storeId ? { storeId } : {}),
    ...(authorizationModelId ? { authorizationModelId } : {}),
  });
  // The client above turns a check without an answer into a "no". This one returns what the service sent.
  const plainApi = new OpenFgaApi(connection(timeoutMs));
  const root = baseClient(undefined, undefined, setupTimeoutMs);
  const stores = new Map<string, Promise<TenantAuthz>>();

  function call<T>(operation: string, run: () => Promise<T>, ms = timeoutMs): Promise<T> {
    // The clock starts before the work: a request with a clock of its own does not end first.
    return withDeadline(Promise.resolve().then(run), ms, operation).catch((error: unknown) => {
      throw error instanceof AuthzError ? error : new AuthzError(`${operation} failed`, { cause: error });
    });
  }

  // A failed setup is reported under a fixed name, like every other failure: no tenant, store or model id goes along.
  async function findOrCreateStore(tenantId: string) {
    const name = storeName(tenantId, options.storeNamespace);
    try {
      const found = [];
      let continuationToken: string | undefined;
      do {
        const page = await call('listStores', () => root.listStores({ name, pageSize: 100, ...(continuationToken ? { continuationToken } : {}) }), setupTimeoutMs);
        found.push(...page.stores.filter(store => store.name === name && !store.deleted_at));
        continuationToken = page.continuation_token || undefined;
      } while (continuationToken);
      // If two processes raced, every process settles on the oldest store.
      found.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      if (found[0]) return found[0].id;
      return (await call('createStore', () => root.createStore({ name }), setupTimeoutMs)).id;
    } catch (error) {
      report('openStore', error);
      throw error;
    }
  }

  async function ensureModel(storeId: string) {
    try {
      const client = baseClient(storeId, undefined, setupTimeoutMs);
      const latest = await call('readLatestAuthorizationModel', () => client.readLatestAuthorizationModel(), setupTimeoutMs);
      const current = latest.authorization_model;
      if (current && sameModel(current, model)) return current.id;
      const written = await call('writeAuthorizationModel', () => client.writeAuthorizationModel(model), setupTimeoutMs);
      return written.authorization_model_id;
    } catch (error) {
      report('openModel', error);
      throw error;
    }
  }

  async function open(tenantId: string): Promise<TenantAuthz> {
    const storeId = await findOrCreateStore(tenantId);
    const modelId = await ensureModel(storeId);
    const client = baseClient(storeId, modelId);
    const consistency = ConsistencyPreference.HigherConsistency;

    async function readRelations(object: string, relations: readonly string[]) {
      const tuples: TupleKey[] = [];
      let continuationToken: string | undefined;
      do {
        const page = await call('read', () => client.read({ object }, { consistency, pageSize: 100, ...(continuationToken ? { continuationToken } : {}) }));
        for (const { key } of page.tuples) {
          if (relations.includes(key.relation)) tuples.push({ user: key.user, relation: key.relation, object: key.object });
        }
        continuationToken = page.continuation_token || undefined;
      } while (continuationToken);
      return tuples;
    }

    // Read on its own and before any other read of the push: what those return is then at least as new as the mark.
    async function readFence(object: string): Promise<SyncFence> {
      try {
        const page = await call('read', () => client.read({ object, relation: 'sync_mark' }, { consistency }));
        return { mark: page.tuples.map(({ key }) => key.user).find(mark => mark !== firstMark) ?? null, moved: false };
      } catch (error) {
        report('readFence', error);
        throw error;
      }
    }

    /** One atomic Write of `deletes` and `writes` that only applies while `fence` is still the object's current one. */
    async function fencedWrite(operation: string, object: string, fence: SyncFence, deletes: TupleKey[], writes: TupleKey[]) {
      const next = `sync_mark:${randomUUID()}`;
      const before = fence.mark;
      await call(operation, () => client.write({
        deletes: [...(before === null ? [] : [markTuple(before, object)]), ...deletes],
        writes: [markTuple(next, object), ...(before === null ? [markTuple(firstMark, object)] : []), ...writes],
      }));
      fence.mark = next;
      fence.moved = true;
    }

    // Deletes go first so a failure part-way never leaves extra access behind.
    async function replace(operation: string, object: string, relations: readonly string[], desired: TupleKey[], given?: SyncFence) {
      try {
        const fence = given ?? await readFence(object);
        const existing = await readRelations(object, relations);
        const want = new Set(desired.map(tupleKey));
        const have = new Set(existing.map(tupleKey));
        const deletes = existing.filter(tuple => !want.has(tupleKey(tuple)));
        const writes = desired.filter(tuple => !have.has(tupleKey(tuple)));
        const changes = [...deletes.map(tuple => ({ delete: tuple })), ...writes.map(tuple => ({ write: tuple }))];
        // Nothing to change still moves the mark once per push: an older Write may be on its way.
        for (let start = 0; start < changes.length || !fence.moved; start += maxChangesPerWrite) {
          const chunk = changes.slice(start, start + maxChangesPerWrite);
          await fencedWrite(operation, object, fence,
            chunk.flatMap(change => 'delete' in change ? [change.delete] : []),
            chunk.flatMap(change => 'write' in change ? [change.write] : []));
        }
      } catch (error) {
        report(operation, error);
        throw error instanceof AuthzError ? error : new AuthzError(`${operation} failed`, { cause: error });
      }
    }

    async function readAgentPosition(agentId: string): Promise<AgentPositionTuples & { tuples: TupleKey[] }> {
      const object = agentRef(agentId);
      const objectSide = await readRelations(object, tierRelations.map(positionRelation));
      const subjectSide: TupleKey[] = [];
      let continuationToken: string | undefined;
      do {
        const page = await call('read', () => client.read({ user: object, object: 'tenant:' }, { consistency, pageSize: 100, ...(continuationToken ? { continuationToken } : {}) }));
        for (const { key } of page.tuples) {
          if (key.object === tenantRef(tenantId) && tierRelations.some(tier => agentTierRelation(tier) === key.relation)) {
            subjectSide.push({ user: key.user, relation: key.relation, object: key.object });
          }
        }
        continuationToken = page.continuation_token || undefined;
      } while (continuationToken);
      return {
        object: objectSide.map(tuple => tuple.relation.slice('tier_'.length) as Tier).sort(),
        subject: subjectSide.map(tuple => tuple.relation.slice('agent_'.length) as Tier).sort(),
        tuples: [...objectSide, ...subjectSide],
      };
    }

    async function check(operation: string, user: string, relation: string, object: string) {
      try {
        const response = await call(operation, () => client.check({ user, relation, object }, { consistency }));
        return response.allowed === true;
      } catch (error) {
        report(operation, error);
        return false;
      }
    }

    async function useLevel(userId: string, agentId: string, user = userRef(userId)): Promise<UseLevel | null> {
      try {
        const object = agentRef(agentId);
        const response = await call('batchCheck', () => client.batchCheck({
          checks: useLevels.map(relation => ({ user, relation, object, correlationId: relation })),
        }, { consistency }));
        if (response.result.some((item) => item.error)) throw new AuthzError('OpenFGA could not resolve a use level');
        const allowed = new Set(response.result
          .filter(item => item.allowed && !item.error)
          .map(item => item.request.relation));
        return useLevels.find(level => allowed.has(level)) ?? null;
      } catch (error) {
        report('useLevel', error);
        return null;
      }
    }

    return {
      tenantId,
      storeId,
      modelId,
      async syncFence(type, id) {
        return readFence(`${type}:${id}`);
      },
      async setAgentOwner(agentId, ownerId, fence) {
        const object = agentRef(agentId);
        await replace('setAgentOwner', object, ['owner'],
          ownerId === null ? [] : [{ user: userRef(ownerId), relation: 'owner', object }], fence);
      },
      async writeAgentGrants(agentId, grants, fence) {
        await replace('writeAgentGrants', agentRef(agentId), grantRelations, grantTuples(tenantId, agentId, grants), fence);
      },
      async writeAgentPolicy(agentId, policy, fence) {
        await replace('writeAgentPolicy', agentRef(agentId), agentPolicyRelations, agentPolicyTuples(tenantId, agentId, policy), fence);
      },
      async writeAgentPosition(agentId, position, given) {
        try {
          const object = agentRef(agentId);
          const fence = given ?? await readFence(object);
          const existing = (await readAgentPosition(agentId)).tuples;
          const desired = position === null ? [] : agentPositionTuples(tenantId, agentId, position);
          const want = new Set(desired.map(tupleKey));
          const have = new Set(existing.map(tupleKey));
          const deletes = existing.filter(tuple => !want.has(tupleKey(tuple)));
          const writes = desired.filter(tuple => !have.has(tupleKey(tuple)));
          if (deletes.length + writes.length === 0 && fence.moved) return;
          // One Write: OpenFGA applies it atomically, so the two sides never disagree because of this change.
          await fencedWrite('writeAgentPosition', object, fence, deletes, writes);
        } catch (error) {
          report('writeAgentPosition', error);
          throw error instanceof AuthzError ? error : new AuthzError('writeAgentPosition failed', { cause: error });
        }
      },
      async readAgentPosition(agentId) {
        try {
          const { object, subject } = await readAgentPosition(agentId);
          return { object, subject };
        } catch (error) {
          report('readAgentPosition', error);
          throw error;
        }
      },
      async deleteLegacyAgentTuples(agentId, fence) {
        await replace('deleteLegacyAgentTuples', agentRef(agentId), legacyAgentRelations, [], fence);
      },
      async checkAgentTenant(agentId, permission) {
        if (!permission.startsWith('read_')) return false;
        return check('checkAgentTenant', agentRef(agentId), permission, tenantRef(tenantId));
      },
      async syncTenantTiers(members, fence) {
        await replace('syncTenantTiers', tenantRef(tenantId), [...tierRelations, 'member', 'admin'], tenantTierTuples(tenantId, members), fence);
      },
      async checkTenant(userId, permission) {
        return check('checkTenant', userRef(userId), permission, tenantRef(tenantId));
      },
      async canJoinPublic(userId, channelId) {
        return check('canJoinPublic', userRef(userId), 'join_public', channelRef(channelId));
      },
      async syncChannelMembers(channelId, memberIds, ownerIds, fence) {
        const object = channelRef(channelId);
        const relations = ownerIds ? ['member', 'owner', 'tenant'] : ['member', 'tenant'];
        await replace('syncChannelMembers', object, relations, dedupe([
          { user: tenantRef(tenantId), relation: 'tenant', object },
          ...memberIds.map(id => ({ user: userRef(id), relation: 'member', object })),
          ...(ownerIds ?? []).map(id => ({ user: userRef(id), relation: 'owner', object })),
        ]), fence);
      },
      async syncGroupMembers(groupId, memberIds, fence) {
        const object = groupRef(groupId);
        await replace('syncGroupMembers', object, ['member'],
          dedupe(memberIds.map(id => ({ user: userRef(id), relation: 'member', object }))), fence);
      },
      async syncOrgUnit(unitId, people, fence) {
        await replace('syncOrgUnit', orgUnitRef(unitId), orgUnitRelations, orgUnitTuples(tenantId, unitId, people), fence);
      },
      async useLevel(userId, agentId) {
        return useLevel(userId, agentId);
      },
      async agentUseLevel(actingAgentId, agentId) {
        return useLevel(actingAgentId, agentId, agentRef(actingAgentId));
      },
      async canSend(userId, agentId, action) {
        const level = await useLevel(userId, agentId);
        return level !== null && useAllows(level, action);
      },
      async syncKbSpace(spaceId, space, fence) {
        await replace('syncKbSpace', `kb_space:${spaceId}`, kbSpaceRelations,
          kbSpaceTuples(tenantId, spaceId, space), fence);
      },
      async syncKbDoc(docId, doc, fence) {
        await replace('syncKbDoc', `kb_doc:${docId}`, kbDocRelations,
          doc === null ? [] : kbDocTuples(tenantId, docId, doc), fence);
      },
      async syncDataTable(tableId, snapshot, fence) {
        await replace('syncDataTable', `data_table:${tableId}`, dataTableRelations,
          snapshot === null ? [] : dataTableTuples(tenantId, tableId, snapshot), fence);
      },
      async checkDataTable(userId, tableId, permission) {
        return check('checkDataTable', userRef(userId), permission, `data_table:${tableId}`);
      },
      async canReadKbDoc(userId, docId) {
        return check('canReadKbDoc', userRef(userId), 'read', `kb_doc:${docId}`);
      },
      async listReadableKbDocs(userId) {
        try {
          const response = await call('listReadableKbDocs', () => client.listObjects({
            user: userRef(userId), relation: 'read', type: 'kb_doc',
          }, { consistency }));
          return response.objects.map(object => object.slice('kb_doc:'.length)).sort();
        } catch (error) {
          report('listReadableKbDocs', error);
          return [];
        }
      },
      async previewKbReaders(userIds, space, docs, signal) {
        const questions = docs.flatMap((doc, index) => {
          const previewId = `preview_${randomUUID()}`;
          const tuples = kbPreviewTuples(tenantId, previewId, space, doc);
          return userIds.map(userId => ({ index, userId, item: {
            tuple_key: { user: userRef(userId), relation: 'read', object: `kb_doc:${previewId}` },
            contextual_tuples: { tuple_keys: tuples },
          } }));
        });
        const readers = docs.map((): string[] => []);
        const ask = async (batch: typeof questions) => {
          const end = await previewTurn();
          if (signal?.aborted) {
            end();
            throw new CallerGaveUp('previewKbReaders: the caller gave up');
          }
          const { result } = await call('previewKbReaders', async () => {
            // The turn ends with the request itself, which is cut off at the deadline however slowly an answer arrives.
            // It also ends when the request cannot be made.
            try {
              return await plainApi.batchCheck(storeId, {
                checks: batch.map(({ item }, at) => ({ ...item, correlation_id: String(at) })),
                authorization_model_id: modelId, consistency,
              }, { signal: AbortSignal.timeout(timeoutMs) });
            } finally {
              end();
            }
          });
          batch.forEach(({ index, userId }, at) => {
            const allowed = result?.[String(at)]?.allowed;
            if (typeof allowed !== 'boolean') throw new AuthzError('previewKbReaders: a check without an answer');
            if (allowed) readers[index]?.push(userId);
          });
        };
        try {
          for (let at = 0; at < questions.length; at += previewChecksInFlight) {
            await ask(questions.slice(at, at + previewChecksInFlight));
          }
        } catch (error) {
          if (!(error instanceof CallerGaveUp)) report('previewKbReaders', error);
          throw error;
        }
        return readers.map(ids => ids.sort());
      },
      async listUsableAgents(userId, minLevel) {
        try {
          const response = await call('listObjects', () => client.listObjects({
            user: userRef(userId), relation: minLevel, type: 'agent',
          }, { consistency }));
          return response.objects.map(object => object.slice('agent:'.length)).sort();
        } catch (error) {
          report('listUsableAgents', error);
          return [];
        }
      },
    };
  }

  return {
    ensureStore(tenantId) {
      let pending = stores.get(tenantId);
      if (!pending) {
        pending = open(tenantId);
        stores.set(tenantId, pending);
        pending.catch(() => stores.delete(tenantId));
      }
      return pending;
    },
  };
}

interface ModelShape { schema_version: string; type_definitions: unknown[]; conditions?: unknown }

function ignoreError() {
  // no reporter configured
}
function sameModel(a: ModelShape, b: ModelShape) {
  const shape = (model: ModelShape) => canonical({
    schema_version: model.schema_version, type_definitions: model.type_definitions, conditions: model.conditions ?? {},
  });
  return shape(a) === shape(b);
}

function canonical(value: unknown): string {
  // The server fills defaults ("" for object/condition); treat them as absent.
  return JSON.stringify(value, (_, item: unknown) => {
    if (item === '' || item === null) return undefined;
    if (typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}
